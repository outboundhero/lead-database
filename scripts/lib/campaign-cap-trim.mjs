// The 50K cap, step 2: taking the excess out of campaigns over the cap. The
// rules behind scripts/campaign-cap-trim.mjs (see its head for the run), kept
// here and pure so scripts/test-campaign-cap-trim.mjs checks them one by one.
//
// What a contact must be to be taken out of a campaign (pickVerdict). Fails
// closed: anything missing, null or of another type keeps the contact in.
//   - never emailed in THIS campaign: its entry for the campaign is
//     "in_sequence" with emails_sent 0 (a contact emailed by another campaign
//     but not this one may go: a reply to that email belongs to that campaign);
//   - no reply and no interest anywhere (every campaign entry, and the lead's
//     own reply count);
//   - not bounced, unsubscribed or inactive in the workspace (Bison would never
//     let it back in, so it is no use to the refill).
// Bison's campaign lead list gives all of this on each row (checked live
// 2026-12-04 on an over-cap campaign: entry keys campaign_id, status, status_reason,
// emails_sent, replies, opens, interested; overall_stats emails_sent, opens,
// replies, unique_replies, unique_opens).

import { campaignTag, FINISHED_CAMPAIGN_STATUSES } from "./push-attach.mjs";

/** worker_locks key: one real run at a time. */
export const TRIM_LEASE_KEY = "campaign-cap-trim";
/** A plan must be confirmed within this many hours of the dry run. */
export const PLAN_HOURS = 24;
/** A confirmed run may be resumed for this many days. */
export const RESUME_DAYS = 7;
/** A campaign the trim touched this recently is not planned again (Bison's count may still trail it). */
export const RECENT_MINUTES = 60;
/** Bison's DELETE /api/campaigns/{id}/leads takes at most this many lead ids here (removals are split into calls of at most this). */
export const PER_CALL_MAX = 100;
/**
 * A picked contact is removed within this long of the read that picked it (the
 * window in which Bison could still email it), or not at all: a pick older than
 * this when its DELETE would go (a 429 wait, retries, a slow page read) is
 * dropped and its page read again. Picks are sent once they are half this old.
 */
export const FLUSH_AFTER_MS = 10_000;

const BAD_LEAD_STATUSES = new Set(["bounced", "unsubscribed", "inactive"]);

/** As src/lib/bison/campaigns.ts isNurtureCampaign: "nurture" anywhere in the name, any case. */
export const isNurtureName = (name) => /nurture/i.test(String(name ?? ""));

/** The cursor for Bison's campaign lead list: the leads below this id, newest first. */
export const leadCursor = (id) =>
  Buffer.from(JSON.stringify({ "leads.id": Number(id), _pointsToNextItems: true })).toString("base64url");

const isCount = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * Take this contact out of this campaign? { pick: true }, or { pick: false, why }
 * with why one of a few fixed phrases (they are tallied).
 *
 * @param {any} row  one row of GET /api/campaigns/{id}/leads
 * @param {string | number} campaignId
 * @returns {{ pick: true } | { pick: false, why: string }}
 */
export function pickVerdict(row, campaignId) {
  const keep = (why) => ({ pick: false, why });
  if (!row || typeof row !== "object" || Array.isArray(row)) return keep("cannot confirm: not a lead");
  if (!(typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id > 0)) return keep("cannot confirm: no lead id");
  if (typeof row.email !== "string" || !row.email.includes("@")) return keep("cannot confirm: no address");
  const camps = row.lead_campaign_data;
  if (!Array.isArray(camps)) return keep("cannot confirm: no campaign list");
  for (const c of camps) {
    if (!c || typeof c !== "object") return keep("cannot confirm: a campaign entry is not an object");
    if (!isCount(c.replies)) return keep("cannot confirm: a campaign entry has no reply count");
    if (typeof c.interested !== "boolean") return keep("cannot confirm: a campaign entry has no interested flag");
  }
  const mine = camps.filter((c) => String(c.campaign_id) === String(campaignId));
  if (mine.length !== 1) return keep(mine.length ? "cannot confirm: listed twice for this campaign" : "cannot confirm: not listed for this campaign");
  const e = mine[0];
  if (!isCount(e.emails_sent)) return keep("cannot confirm: no emails-sent count for this campaign");
  if (e.emails_sent > 0) return keep("emailed in this campaign");
  if (camps.some((c) => c.replies > 0)) return keep("replied");
  if (camps.some((c) => c.interested === true)) return keep("interested");
  const own = row.overall_stats?.replies;
  if (!isCount(own)) return keep("cannot confirm: no reply count for the lead");
  if (own > 0) return keep("replied");
  const status = String(row.status ?? "").trim().toLowerCase();
  if (BAD_LEAD_STATUSES.has(status)) return keep(`lead is ${status}`);
  if (e.status !== "in_sequence") return keep(`${typeof e.status === "string" && e.status ? e.status : "no status"} in this campaign`);
  return { pick: true };
}

/**
 * A campaign from Bison's list or GET /api/campaigns/{id}: over the cap? Then
 * planned (its excess) or skipped (why). null when it is not over the cap or
 * its count is not a number (nothing to plan).
 *
 * @param {any} c  { id, name, status, total_leads }
 * @param {{ limit: number, install: string, clients: Map<string, { b2b_instance?: string | null, b2c_instance?: string | null }> }} p
 * @returns {null | { plan: true, tag: string, excess: number } | { plan: false, tag: string | null, why: string }}
 */
export function campaignPlan(c, { limit, install, clients }) {
  const total = Number(c?.total_leads);
  if (!Number.isSafeInteger(total) || total <= limit) return null;
  const status = String(c?.status ?? "").trim().toLowerCase();
  const tag = campaignTag(c?.name);
  if (FINISHED_CAMPAIGN_STATUSES.has(status)) return { plan: false, tag, why: `campaign is ${status}` };
  if (isNurtureName(c?.name)) return { plan: false, tag, why: "a Nurture campaign (ReplyRouter's)" };
  if (!tag) return { plan: false, tag: null, why: "its name names no client" };
  const client = clients.get(tag);
  if (!client) return { plan: false, tag, why: `no client ${tag}` };
  const domain = (v) => String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const own = [client.b2b_instance, client.b2c_instance].map(domain).filter(Boolean);
  if (own.length && !own.includes(domain(install))) return { plan: false, tag, why: `not on ${tag}'s installs` };
  return { plan: true, tag, excess: total - limit };
}

/** How many to take out of a campaign now: never past the plan, never past the live excess. */
export const trimTarget = ({ planned, removed, total, limit }) =>
  Math.max(0, Math.min(planned - removed, total - limit));

/**
 * Why a real run may not carry out this plan, or null when it may.
 *
 * @param {any} run  the campaign_cap_trim_runs row (or null)
 * @param {{ now: number, enabled: boolean, limit: number, feedOk: boolean, kind?: "trim" | "swap" }} p
 * @returns {string | null}
 */
export function confirmRefusal(run, { now, enabled, limit, feedOk, kind = "trim" }) {
  if (!run) return "No such plan";
  // A run of the other kind (migration 160's kind; none before it is a trim).
  const runKind = run.kind ?? "trim";
  if (runKind !== kind) return runKind === "swap" ? "That plan is a swap's: carry it out with --swap --confirm" : "That plan is a trim's: carry it out without --swap";
  if (run.finished_at) return "That plan is finished: make a new one";
  if (!enabled) {
    return "The cap is off. Switch it on first (enrich_settings.campaign_cap), so no push fills a trimmed campaign past the cap again";
  }
  if (Number(run.cap_limit) !== limit) return `That plan was made for a limit of ${run.cap_limit}, and the switch now says ${limit}: make a new plan`;
  if (!feedOk) {
    return "ReplyRouter's hard-reset status is not configured (REPLYROUTER_URL, HARD_RESET_FEED_KEY): the trim leaves a client alone while its reset runs";
  }
  const at = (v) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
  if (!run.confirmed_at && now - at(run.created_at) > PLAN_HOURS * 3600_000) {
    return `That plan is over ${PLAN_HOURS} hours old: make a new one`;
  }
  if (run.confirmed_at && now - at(run.confirmed_at) > RESUME_DAYS * 86400_000) {
    return `That plan was first run over ${RESUME_DAYS} days ago: make a new one`;
  }
  return null;
}

/** The positions Bison's 422 names ("The selected lead_ids.22 is invalid"): those leads are not in the campaign. */
export const deletePositions = (text) => new Set([...String(text ?? "").matchAll(/lead_ids\.(\d+)/g)].map((m) => Number(m[1])));

/**
 * Where a contact stands in a campaign by GET /api/leads/{id}: "absent" (not
 * in it), its status there ("in_sequence", "stopped", …), or "unreadable".
 *
 * @param {any} answer  the answer (or its data)
 * @param {string | number} campaignId
 */
export function standing(answer, campaignId) {
  const lead = answer && typeof answer === "object" && answer.data && typeof answer.data === "object" ? answer.data : answer;
  if (!lead || typeof lead !== "object" || !Array.isArray(lead.lead_campaign_data)) return "unreadable";
  const e = lead.lead_campaign_data.find((x) => x && String(x.campaign_id) === String(campaignId));
  if (!e) return "absent";
  return typeof e.status === "string" && e.status ? e.status : "unreadable";
}

/**
 * REPLYROUTER_URL + HARD_RESET_FEED_KEY, as the trim reads ReplyRouter's
 * GET /api/hard-reset/status. Pure.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, base: string, key: string } | { ok: false, missing: string[] }}
 */
export function resetFeedConfig(env) {
  const raw = String(env.REPLYROUTER_URL ?? "").trim();
  const key = String(env.HARD_RESET_FEED_KEY ?? "").trim();
  const missing = [];
  if (!raw) missing.push("REPLYROUTER_URL");
  if (!key) missing.push("HARD_RESET_FEED_KEY");
  if (missing.length) return { ok: false, missing };
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return { ok: true, base: `${u.protocol}//${u.host}`, key };
  } catch {
    return { ok: false, missing: ["REPLYROUTER_URL (not an address)"] };
  }
}

/** How far back the hard-reset status is read: a reset still running is updated as it goes, so this is generous. */
export const RESET_LOOKBACK_DAYS = 120;

/**
 * The client's hard resets still running, by ReplyRouter's feed (state
 * "in-progress", or its lead import still loading). Throws when the feed can't
 * be read, never with the key in the message.
 *
 * @param {{ base: string, key: string }} cfg
 * @param {string} tag
 * @param {{ fetchFn?: typeof fetch, now?: number }} [opts]
 * @returns {Promise<Array<{ resetId: number, state: string, step: string | null }>>}
 */
export async function openResets(cfg, tag, { fetchFn = globalThis.fetch, now = Date.now() } = {}) {
  const open = [];
  let since = new Date(now - RESET_LOOKBACK_DAYS * 86400_000).toISOString();
  let after = null;
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ tag, since });
    if (after != null) q.set("after_id", String(after));
    let res;
    try {
      res = await fetchFn(`${cfg.base}/api/hard-reset/status?${q}`, {
        headers: { Authorization: `Bearer ${cfg.key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new Error(`ReplyRouter's hard-reset status: ${e instanceof Error ? e.message : "network error"}`);
    }
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || !Array.isArray(json.resets)) {
      throw new Error(`ReplyRouter's hard-reset status -> ${res.status}${json?.error ? `: ${String(json.error).slice(0, 160)}` : ""}`);
    }
    for (const r of json.resets) {
      if (!r || typeof r !== "object") continue;
      if (r.state === "in-progress" || r.leads?.status === "loading") {
        open.push({ resetId: Number(r.resetId), state: String(r.state), step: r.step ?? null });
      }
    }
    if (!json.next_since) return open;
    since = String(json.next_since);
    after = json.next_after_id ?? null;
  }
  throw new Error("ReplyRouter's hard-reset status: more pages than expected");
}
