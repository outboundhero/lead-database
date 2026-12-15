// The 50K cap, step 3: the refill on the 1st and 15th. The rules and the
// statements behind scripts/campaign-refill.mjs (see its head for a run), kept
// here so scripts/test-campaign-refill.mjs checks them one by one.
//
// What goes into a campaign with room, in this order: new first (Spencer,
// 2026-12-10, replacing the 2026-12-02 order "previously removed contacts
// first, then new ones"; the swap, step 2b, needs it, or the refill would put
// the reused contacts the swap took out straight back in front of new leads):
//   1. new leads a push held back from it at the cap (a push item 'skipped'
//      with CAP_REASON that is still the lead's latest item for the client,
//      marked 'new' or in a new-lead push: heldIsNew), oldest first;
//   2. only with "new_leads" on: new pulls never pushed to the client (A3's
//      rule: not the Email Bison copy, in the database under 30 days);
//   3. contacts the trim or the swap took out of it (campaign_cap_backlog
//      'waiting', reason 'trimmed' or 'swapped'), oldest removal first;
//   4. reused leads a push held back from it at the cap (ours, and
//      ReplyRouter's hard-reset import's), oldest first;
//   5. only with "new_leads" on: the client's other database leads.
// New leads (2 and 5) are of the campaign's side (B2B/B2C install) and ESP
// bucket, by the client's rules, never sent to the client, not tried for it in
// the last RETRY_DAYS, not held. A contact whose campaign is archived or
// finished goes to the client's one live campaign of the same install and
// bucket instead; with none, or two, it waits. New leads only ever go to a
// slot's single live campaign.

import { REPUSH_SOURCE } from "./bounce-recovery-source.mjs";
import { CAP_REASON } from "./campaign-cap.mjs";
import { isNurtureName } from "./campaign-cap-trim.mjs";
import { NEW_LEAD_SOURCES, REFILL_SOURCE } from "./cap-push-sources.mjs";
import { GMAIL_DOMAINS, OTHER_SEG_PATTERNS, OUTLOOK_DOMAIN_RE, OUTLOOK_RE, SEG_PATTERNS, legacyBucketFromName } from "./esp-bucket.mjs";
import { ELIGIBLE } from "./enrich/fit-push.mjs";
import { campaignTag, FINISHED_CAMPAIGN_STATUSES } from "./push-attach.mjs";
import { loadQuestionSettings, questionSwitchOn } from "./questions/settings.mjs";

/** The switch's enrich_settings key. */
export const REFILL_SETTING_KEY = "campaign_refill";
export const REFILL_SETTINGS_SQL = `SELECT value FROM enrich_settings WHERE key = '${REFILL_SETTING_KEY}'`;
/**
 * worker_locks key: one live refill at a time. The swap (step 2b) holds it
 * too while it runs, so the swap and the refill never size a campaign's room
 * at the same time.
 */
export const REFILL_LEASE_KEY = "campaign-refill";
/** push_options.source of a refill's push batches (cap-push-sources.mjs, which the push route reads too). */
export { REFILL_SOURCE };
/** campaign_cap_backlog reasons the refill puts back: the trim's and the swap's. */
export const BACKLOG_REASONS = Object.freeze(["trimmed", "swapped"]);
/** A lead entered the database this many days ago or less is a new pull (A3's rule, migration 152). */
export const NEW_PULL_DAYS = 30;
/** The cycle days of the month (UTC) when the switch names none. */
export const DEFAULT_DAYS = Object.freeze([1, 15]);
/** Lead ids per push batch. */
export const BATCH_MAX = 25_000;
/** A lead the client's pushes tried in this many days is not "new" (a skip is not retried at once). */
export const RETRY_DAYS = 30;
/** New leads read per statement. */
export const NEW_CHUNK = 5_000;
/** As src/types/filters.ts DEFAULT_ESP_EXCLUDE: what the Leads page leaves out unless an operator adds it. */
export const DEFAULT_ESP_EXCLUDE = Object.freeze(["Mimecast"]);
/** As src/lib/bison/push-batch-core.ts TARGET_MARKET_COLUMNS: the client's rules kept on each batch. */
export const TARGET_MARKET_COLUMNS =
  "countries, include_locations, exclude_locations, exclude_industries, exclude_keywords, require_location, allow_inferred_location, commercial_cleaning";
/** A line in one of these needs nothing more this cycle; 'busy' and 'failed' are tried again on the next run. */
export const FINAL_LINE_STATUSES = new Set(["queued", "full", "nothing", "skipped"]);
const BUCKET_NAMES = { seg: "SEG", outlook: "Outlook", default: "Google + Custom" };

/**
 * The switch as the refill uses it. Off unless "enabled" is exactly true; new
 * leads only with "new_leads" exactly true; the cycle days 1 to 28 (every
 * month has them), else the 1st and 15th; max_new_per_campaign a whole number
 * of at least 1, else no limit but the room. Pure.
 *
 * @param {unknown} value
 * @returns {{ enabled: boolean, newLeads: boolean, days: number[], maxNewPerCampaign: number | null }}
 */
export function refillSettings(value) {
  const v = value && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {};
  const days = Array.isArray(v.days)
    ? [...new Set(v.days.filter((x) => Number.isInteger(x) && x >= 1 && x <= 28))].sort((a, b) => a - b)
    : [];
  const max = v.max_new_per_campaign;
  return {
    enabled: v.enabled === true,
    newLeads: v.new_leads === true,
    days: days.length ? days : [...DEFAULT_DAYS],
    maxNewPerCampaign: Number.isSafeInteger(max) && max >= 1 ? max : null,
  };
}

/** The switch, read. A database without enrich_settings is off. */
export async function readRefillSettings(db) {
  try {
    const { rows } = await db.query(REFILL_SETTINGS_SQL);
    return refillSettings(rows[0]?.value ?? null);
  } catch (e) {
    if (e?.code === "42P01") return refillSettings(null);
    throw e;
  }
}

/**
 * The cycle a day belongs to: the latest cycle day (UTC) on or before it, as
 * YYYY-MM-DD. Pure.
 *
 * @param {string | Date} today
 * @param {number[]} [days]
 */
export function cycleDate(today, days = DEFAULT_DAYS) {
  const d = typeof today === "string" ? new Date(`${today.slice(0, 10)}T00:00:00Z`) : new Date(today);
  if (Number.isNaN(d.getTime())) throw new Error("cycleDate: not a date");
  const list = [...days].sort((a, b) => a - b);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const inMonth = list.filter((x) => x <= d.getUTCDate());
  const at = inMonth.length ? Date.UTC(y, m, inMonth[inMonth.length - 1]) : Date.UTC(y, m - 1, list[list.length - 1]);
  return new Date(at).toISOString().slice(0, 10);
}

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sqlText = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * A lead's ESP bucket in SQL, exactly as legacyEspBucket() decides it:
 * Microsoft's first, then the security gateways, else default.
 *
 * @param {string} [col]
 */
export function bucketSql(col = "l.esp") {
  const v = `lower(coalesce(${col}, ''))`;
  return `(CASE WHEN ${v} ~ ${sqlText(OUTLOOK_RE.source)} THEN 'outlook' ` +
         `WHEN ${v} ~ ${sqlText(SEG_PATTERNS.map(reEscape).join("|"))} THEN 'seg' ELSE 'default' END)`;
}

/**
 * The B2B gateways that get campaigns of their own, in the order espBucket()
 * tests them, each with the words of an ESP value that name it. Every other
 * gateway word (OTHER_SEG_PATTERNS) is other_segs.
 */
const NAMED_GATEWAYS = Object.freeze([
  ["mimecast", Object.freeze(["mimecast"])],
  ["proofpoint", Object.freeze(["proofpoint"])],
  ["barracuda", Object.freeze(["barracuda"])],
  ["cisco", Object.freeze(["cisco", "ironport"])],
]);

/** "WHEN <v> holds one of the words THEN '<bucket>' ", or nothing for no words (an empty pattern would match every value). */
const whenAnyOf = (v, words, bucket) => (words.length ? `WHEN ${v} ~ ${sqlText(words.map(reEscape).join("|"))} THEN '${bucket}' ` : "");

/**
 * A lead's bucket in SQL under the per-provider rules (TASK-5B Step 2),
 * exactly as espBucket(esp, side, email) decides it, built from the same lists
 * (scripts/lib/esp-bucket.mjs). It reads the lead as `l`.
 *   B2B, from l.esp, lower-cased: Microsoft's first (OUTLOOK_RE), then
 *     mimecast, proofpoint, barracuda and cisco (or ironport), then the other
 *     gateway words (other_segs), else google_custom.
 *   B2C, from the address domain (l.esp is not read), split with the emailSide
 *     split's own expression, split_part(lower(l.email), '@', 2), as
 *     fn_lead_filter_conditions writes it (migration 141): a GMAIL_DOMAINS
 *     domain is gmail, an OUTLOOK_DOMAIN_RE one outlook, anything else other
 *     (also no address).
 * espBucket also trims the address, and lower-cases it in JavaScript. The two
 * still read the same domain for every lead the emailSide split calls B2C:
 * freemail_domains holds bare domains, so a domain with trailing spaces is
 * never B2C, and on a database with an ICU locale (the local one) lower()
 * turns "İ" into "i" plus a combining dot, as JavaScript does.
 * scripts/test-campaign-refill.mjs checks both against the database. Any side
 * but "b2c" reads as B2B, as in espBucket. In commit A only that test calls
 * it; commit B's new-lead statement filters on it.
 *
 * @param {string} side  "b2b" or "b2c"
 */
export function leadBucketSql(side) {
  if (side === "b2c") {
    const d = "split_part(lower(l.email), '@', 2)";
    return `(CASE WHEN ${d} IN (${GMAIL_DOMAINS.map(sqlText).join(", ") || "NULL"}) THEN 'gmail' ` +
           `WHEN ${d} ~ ${sqlText(OUTLOOK_DOMAIN_RE.source)} THEN 'outlook' ELSE 'other' END)`;
  }
  const v = "lower(coalesce(l.esp, ''))";
  return `(CASE WHEN ${v} ~ ${sqlText(OUTLOOK_RE.source)} THEN 'outlook' ` +
         NAMED_GATEWAYS.map(([bucket, words]) => whenAnyOf(v, words, bucket)).join("") +
         `${whenAnyOf(v, OTHER_SEG_PATTERNS, "other_segs")}ELSE 'google_custom' END)`;
}

/** An install as push batches store it: the bare domain, lower case. */
export const normInstall = (v) => String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
export const slotKey = (install, bucket) => `${install}|${bucket}`;
export const campaignKey = (install, id) => `${normInstall(install)}#${String(id)}`;

/** One of the client's main campaigns that can still take leads: "TAG: …", not Nurture, not finished or archived. */
export function isLiveMain(c, tag) {
  if (!c || campaignTag(c.name) !== String(tag ?? "").trim().toUpperCase()) return false;
  if (isNurtureName(c.name)) return false;
  return !FINISHED_CAMPAIGN_STATUSES.has(String(c.status ?? "").trim().toLowerCase());
}

/** The client's installs: install -> side. */
export function sidesOf({ b2b, b2c }) {
  const out = new Map();
  if (normInstall(b2b)) out.set(normInstall(b2b), "b2b");
  if (normInstall(b2c) && !out.has(normInstall(b2c))) out.set(normInstall(b2c), "b2c");
  return out;
}

/**
 * The client's current campaign per install and ESP bucket (a "slot"): its
 * one live main campaign there, or, with two or more, none (which one is meant
 * is the team's call, as the export popup leaves it). A campaign whose name
 * names no bucket counts as Google + Custom, as the push worker routes it.
 * Pure.
 *
 * @param {any[]} campaigns  every campaign read from Bison, each with instance_url
 * @param {{ tag: string, b2b?: string | null, b2c?: string | null }} client
 * @returns {Map<string, { install: string, side: string, bucket: string, campaign: any | null, ambiguous?: any[] }>}
 */
export function campaignSlots(campaigns, { tag, b2b, b2c }) {
  const sides = sidesOf({ b2b, b2c });
  const found = new Map();
  for (const c of campaigns) {
    const install = normInstall(c?.instance_url);
    const side = sides.get(install);
    if (!side || !isLiveMain(c, tag)) continue;
    const bucket = legacyBucketFromName(c.name) ?? "default";
    const k = slotKey(install, bucket);
    if (!found.has(k)) found.set(k, { install, side, bucket, list: [] });
    found.get(k).list.push(c);
  }
  const out = new Map();
  for (const [k, s] of found) {
    out.set(k, s.list.length === 1
      ? { install: s.install, side: s.side, bucket: s.bucket, campaign: s.list[0] }
      : { install: s.install, side: s.side, bucket: s.bucket, campaign: null, ambiguous: [...s.list].sort((a, b) => Number(a.id) - Number(b.id)) });
  }
  return out;
}

/**
 * Where a contact taken out of (or held back from) a campaign goes back: the
 * campaign itself while it is one of the client's live main campaigns on one
 * of its installs; else the one live campaign of the same install and bucket;
 * else { why } (it waits). Pure.
 *
 * @param {{ instance_url: string, campaign_id: string | number }} ref
 * @param {{ byKey: Map<string, any>, slots: Map<string, any>, sides: Map<string, string>, tag: string }} ctx
 */
export function putBackTarget(ref, { byKey, slots, sides, tag }) {
  const install = normInstall(ref.instance_url);
  const c = byKey.get(campaignKey(install, ref.campaign_id));
  if (!c) return { why: "its campaign is no longer in Bison" };
  const side = sides.get(install);
  if (!side) return { why: `its campaign is not on ${tag}'s installs` };
  if (isLiveMain(c, tag)) return { campaign: c, side, instead: false };
  if (campaignTag(c.name) !== tag || isNurtureName(c.name)) return { why: "its campaign is not one of the client's main campaigns now" };
  const bucket = legacyBucketFromName(c.name) ?? "default";
  const status = String(c.status ?? "").trim().toLowerCase() || "finished";
  const s = slots.get(slotKey(install, bucket));
  if (s?.campaign) return { campaign: s.campaign, side: s.side, instead: true };
  if (s?.ambiguous) return { why: `its campaign is ${status}, and two campaigns could take its place (${s.ambiguous.map((x) => `#${x.id}`).join(", ")})` };
  return { why: `its campaign is ${status}, and ${tag} has no live ${BUCKET_NAMES[bucket]} campaign on that install` };
}

/**
 * The campaigns a held push item was held back from: every target when its
 * error is CAP_REASON; with several targets ("#1: …; #2: …") the ones whose
 * reason is CAP_REASON. Pure.
 *
 * @param {{ target_campaigns?: any, error?: string | null }} item
 * @returns {Array<{ id: string, instance_url: string }>}
 */
export function heldTargets(item) {
  const list = Array.isArray(item?.target_campaigns) ? item.target_campaigns : [];
  const targets = list.filter((t) => t && typeof t === "object" && t.id != null && /^\d+$/.test(String(t.id)))
    .map((t) => ({ id: String(t.id), instance_url: normInstall(t.instance_url) }));
  const err = String(item?.error ?? "");
  if (err === CAP_REASON) return targets;
  const held = new Set();
  for (const m of err.matchAll(/#(\d+): ([^;]*)/g)) if (m[2].trim() === CAP_REASON) held.add(m[1]);
  return targets.filter((t) => held.has(t.id));
}

/** Room left in a campaign: the cap minus its count and what is already on its way to it. */
export const roomOf = ({ limit, total, inFlight }) => Math.max(0, limit - total - inFlight);

/**
 * What became of a trimmed contact queued back, by its refill batch and its
 * push item there: { status: 'restored' | 'waiting' | 'dropped', why } or
 * { status: null } while the push has not finished with it. Pure.
 *
 * @param {{ batchStatus: string | null, item: { status: string, error?: string | null } | null }} p
 */
export function queuedOutcome({ batchStatus, item }) {
  if (batchStatus == null || batchStatus === "cancelled" || batchStatus === "error") return { status: "waiting", why: null };
  if (!item) {
    return batchStatus === "processing" || batchStatus === "complete"
      ? { status: "dropped", why: "the push left it out (bounced, not valid or no email now)" }
      : { status: null, why: null };
  }
  if (item.status === "sent") return { status: "restored", why: null };
  if (item.status === "pending" || item.status === "pushing") return { status: null, why: null };
  const err = String(item.error ?? "");
  if (item.status === "skipped" && (err.includes(CAP_REASON) || err === "batch cancelled")) return { status: "waiting", why: null };
  return { status: "dropped", why: err || (item.status === "failed" ? "the push failed" : "the push skipped it") };
}

/** The push options of a refill batch. A put-back must not leave out a lead sent to the client before (a trimmed contact was). */
export function refillPushOptions({ kind, cycle, runId }) {
  return {
    includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false,
    source: REFILL_SOURCE, kind, cycle, run: runId, force: true,
    ...(kind === "new" ? { skipAlreadySent: true } : {}),
  };
}

/**
 * A campaign as a refill batch names it. A put-back names no bucket, so the
 * worker routes no lead elsewhere by its ESP; new leads name the slot's bucket.
 */
export function batchCampaign(c, { side, bucket = null }) {
  return { id: String(c.id), name: String(c.name ?? ""), instance_url: normInstall(c.instance_url), side, ...(bucket ? { bucket } : {}) };
}

/** Splits ids into batches of at most BATCH_MAX. */
export function chunks(ids, size = BATCH_MAX) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

// ── Statements ───────────────────────────────────────────────────────────────

/** Every client, its installs, and why it cannot receive leads now (null = it can). $1 = tags to keep, or null for all. */
export const CLIENTS_SQL =
  `SELECT upper(btrim(ct.tag)) AS tag, ct.b2b_instance, ct.b2c_instance, public.fn_client_receive_block(ct.tag) AS block
     FROM client_tags ct
    WHERE ct.tag IS NOT NULL AND btrim(ct.tag) <> '' AND ($1::text[] IS NULL OR upper(btrim(ct.tag)) = ANY ($1::text[]))
    ORDER BY 1`;

/**
 * A client's contacts the trim or the swap took out, waiting to go back
 * (reason one of $2, BACKLOG_REASONS: a reason added later is never put back by
 * accident), oldest removal first, with our lead id (found by address when the
 * trim had none).
 */
export const TRIMMED_SQL =
  `SELECT b.id::text AS id, b.instance_url, b.campaign_id, b.bison_lead_id::text AS bison_lead_id, b.email, b.reason,
          coalesce(b.lead_id, l.id)::text AS lead_id
     FROM campaign_cap_backlog b
     LEFT JOIN leads l ON b.lead_id IS NULL AND l.email = lower(b.email)
    WHERE b.client_tag = $1 AND b.status = 'waiting' AND b.reason = ANY ($2::text[])
    ORDER BY b.id`;

/**
 * A client's leads held back at the cap, whose latest item for the client is
 * still that hold, and that a push would still take (the worker's base gate:
 * an address, not bounced, valid or unchecked); oldest first, with the hold's
 * A3 mark (origin) and its batch's source (src), so new leads go first. $2 =
 * CAP_REASON. A hold in a bounce-recovery put-back (push_options.source
 * REPUSH_SOURCE) is never taken: that step settles its own holds, and the
 * slot's one live campaign could be the campaign the contact bounced in.
 *
 * Read batch by batch (2026-12-14): the client's batches, then each one's
 * skipped items through idx_push_items_claim (batch_id, status), the LATERAL
 * kept apart by OFFSET 0. The plain join it replaces planned as one parallel
 * scan of the whole 263 MB index (its only condition status = 'skipped': the
 * index's second column, and PostgreSQL 17 has no skip scan) and read about
 * 0.86M skipped items of every client, for each client. Same rows.
 */
export const HELD_SQL =
  `WITH b AS (
     SELECT pb.id, pb.created_at, coalesce(pb.push_options->>'source', '') AS src
       FROM push_batches pb
      WHERE pb.client_tag = $1 AND coalesce(pb.push_options->>'source', '') <> '${REPUSH_SOURCE}'
   ), h AS (
     SELECT DISTINCT ON (i.lead_id) i.lead_id, i.batch_id, i.target_campaigns, i.error, i.origin, b.src, b.created_at
       FROM b CROSS JOIN LATERAL (
              SELECT p.lead_id, p.batch_id, p.target_campaigns, p.error, p.origin
                FROM push_items p WHERE p.batch_id = b.id AND p.status = 'skipped' OFFSET 0) i
      WHERE strpos(coalesce(i.error, ''), $2) > 0
      ORDER BY i.lead_id, b.created_at DESC
   )
   SELECT h.lead_id::text AS lead_id, h.batch_id::text AS batch_id, h.target_campaigns, h.error, h.created_at, h.origin, h.src
     FROM h JOIN leads l ON l.id = h.lead_id
    WHERE ${ELIGIBLE}
      AND NOT EXISTS (SELECT 1 FROM push_items i2 JOIN push_batches b2 ON b2.id = i2.batch_id
                       WHERE i2.lead_id = h.lead_id AND b2.client_tag = $1 AND b2.id <> h.batch_id AND b2.created_at >= h.created_at)
    ORDER BY h.created_at, h.lead_id`;

/** Is a held lead (a row of HELD_SQL) a new lead? Marked new by A3, or held in a push that pushes only new leads. Pure. */
export const heldIsNew = (h) => h?.origin === "new" || NEW_LEAD_SOURCES.includes(String(h?.src ?? ""));

/**
 * What is already on its way to each campaign: the unfinished items of open
 * batches naming it, and the ids of those not gathered yet. A filters batch
 * not gathered yet has no known size (unknown = true).
 */
export const IN_FLIGHT_SQL =
  `SELECT lower(regexp_replace(regexp_replace(coalesce(c->>'instance_url', ''), '^https?://', ''), '/.*$', '')) AS install,
          c->>'id' AS campaign_id,
          sum(CASE WHEN o.status = 'processing' THEN o.unfinished ELSE coalesce(cardinality(o.selected_ids), 0) END)::int AS n,
          bool_or(o.status <> 'processing' AND coalesce(cardinality(o.selected_ids), 0) = 0) AS unknown
     FROM (SELECT b.id, b.status, b.campaigns, b.selected_ids,
                  CASE WHEN b.status = 'processing'
                       THEN (SELECT count(*) FROM push_items i WHERE i.batch_id = b.id AND i.status IN ('pending', 'pushing'))
                       ELSE 0 END AS unfinished
             FROM push_batches b WHERE b.status IN ('pending', 'scoring', 'gathering', 'processing')) o
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.campaigns) = 'array' THEN o.campaigns ELSE '[]'::jsonb END) c
    GROUP BY 1, 2`;

/** The client's leads already on their way in an open push (an unfinished item, or an id not gathered yet). */
export const IN_FLIGHT_LEADS_SQL =
  `SELECT DISTINCT s.lead_id::text AS lead_id FROM (
     SELECT i.lead_id FROM push_items i JOIN push_batches b ON b.id = i.batch_id
      WHERE b.client_tag = $1 AND i.status IN ('pending', 'pushing') AND b.status IN ('pending', 'scoring', 'gathering', 'processing')
     UNION ALL
     SELECT t.lead_id FROM push_batches b CROSS JOIN LATERAL unnest(b.selected_ids) AS t(lead_id)
      WHERE b.client_tag = $1 AND b.status IN ('pending', 'scoring', 'gathering')
   ) s`;

/**
 * A3's "new pull" (migration 152): not the Email Bison copy, and its first
 * 'created' history entry is under NEW_PULL_DAYS old. NULL when it has none.
 */
export const NEW_PULL_SQL =
  `(lower(btrim(coalesce(l.source, ''))) <> 'email bison'
    AND (SELECT min(h.created_at) FROM lead_history h WHERE h.lead_id = l.id AND h.event_type = 'created') >= now() - interval '${NEW_PULL_DAYS} days')`;

/**
 * New leads for one client, side and bucket. conds: fn_lead_filter_conditions
 * of {applyClientTargeting, emailSide, esp exclude} (trusted SQL, as the push
 * worker's gather joins them). $1 tag, $2 bucket, $3 RETRY_DAYS, $4 CAP_REASON,
 * $5 the last id read (or null), $6 how many, $7 the question variable's id.
 * fresh true: only new pulls (NEW_PULL_SQL), the refill's second lane; false:
 * only the others, its last lane; unset: both.
 *
 * @param {string[]} conds
 * @param {{ withVar?: boolean, fresh?: boolean }} [opts]
 */
export function newLeadsSql(conds, { withVar = false, fresh } = {}) {
  const where = conds.length ? conds.join(" AND ") : "TRUE";
  const pull = fresh === true ? ` AND ${NEW_PULL_SQL}` : fresh === false ? ` AND NOT coalesce(${NEW_PULL_SQL}, false)` : "";
  return `WITH pend AS (
      SELECT DISTINCT t.id FROM push_batches pb CROSS JOIN LATERAL unnest(pb.selected_ids) AS t(id)
       WHERE pb.client_tag = $1 AND pb.status IN ('pending', 'scoring', 'gathering'))
    SELECT l.id::text AS id FROM leads l
     WHERE ${where} AND ${ELIGIBLE} AND ${bucketSql("l.esp")} = $2${pull}
       AND NOT EXISTS (SELECT 1 FROM push_items pi JOIN push_batches pb ON pb.id = pi.batch_id
                        WHERE pi.lead_id = l.id AND pb.client_tag = $1
                          AND (pi.status IN ('sent', 'pending', 'pushing')
                               OR pb.created_at > now() - make_interval(days => $3::int)
                               OR (pi.status = 'skipped' AND strpos(coalesce(pi.error, ''), $4) > 0)))
       AND NOT EXISTS (SELECT 1 FROM pend WHERE pend.id = l.id)${withVar ? `
       AND EXISTS (SELECT 1 FROM lead_question_values v
                    WHERE v.variable_id = $7::uuid AND v.lead_id = l.id AND v.status = 'done' AND btrim(coalesce(v.value, '')) <> '')` : ""}
       AND ($5::uuid IS NULL OR l.id > $5::uuid)
     ORDER BY l.id LIMIT $6`;
}

/** Of these leads, the ones with a written value of the question variable ($1 variable, $2 ids). */
export const WRITTEN_SQL =
  `SELECT v.lead_id::text AS lead_id FROM lead_question_values v
    WHERE v.variable_id = $1::uuid AND v.lead_id = ANY ($2::uuid[]) AND v.status = 'done' AND btrim(coalesce(v.value, '')) <> ''`;

/** A push batch as a refill queues it (never with an empty id list: the worker would gather the whole table). */
export function insertBatchSql({ withVar = false } = {}) {
  return `INSERT INTO push_batches (created_by, campaigns, filters, target_market, selected_ids, range_from, range_to, max_leads,
                                   client_tag, email_side, push_options, status${withVar ? ", question_variable_id, question_variable_name" : ""})
          SELECT NULL, $1::jsonb, NULL, $2::jsonb, $3::uuid[], NULL, NULL, NULL, $4, NULL, $5::jsonb, $6${withVar ? ", $7::uuid, $8" : ""}
           WHERE cardinality($3::uuid[]) > 0
          RETURNING id::text AS id`;
}

/** Trimmed contacts queued back and their refill items (reconcile). */
export const RECONCILE_SQL =
  `SELECT b.id::text AS id, pb.status AS batch_status, pi.status AS item_status, pi.error AS item_error
     FROM campaign_cap_backlog b
     LEFT JOIN push_batches pb ON pb.id = b.refill_batch_id
     LEFT JOIN push_items pi ON pi.batch_id = b.refill_batch_id AND pi.lead_id = b.lead_id
    WHERE b.status = 'queued'`;

/**
 * Settles every contact queued back (by the refill, or the swap's undo) by its
 * put-back's push item: restored, waiting again, dropped (queuedOutcome), or
 * left queued while the push still has it. One transaction; each update fenced
 * on status = 'queued', so two settles never clash. The refill's daily run and
 * the swap's run both call it.
 *
 * @param {{ query: Function, connect: () => Promise<any> }} pool
 * @returns {Promise<{ restored: number, waiting: number, dropped: number, open: number }>}
 */
export async function settleQueued(pool) {
  const { rows } = await pool.query(RECONCILE_SQL);
  const out = { restored: [], waiting: [], dropped: [] };
  for (const r of rows) {
    const o = queuedOutcome({ batchStatus: r.batch_status, item: r.item_status ? { status: r.item_status, error: r.item_error } : null });
    if (o.status) out[o.status].push({ id: Number(r.id), why: o.why });
  }
  if (out.restored.length + out.waiting.length + out.dropped.length) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL statement_timeout = '120s'");
      if (out.restored.length) {
        await c.query(`UPDATE campaign_cap_backlog SET status = 'restored', restored_at = now(), restored_batch_id = refill_batch_id
                        WHERE id = ANY ($1::bigint[]) AND status = 'queued'`, [out.restored.map((x) => x.id)]);
      }
      if (out.waiting.length) {
        await c.query(`UPDATE campaign_cap_backlog SET status = 'waiting', refill_batch_id = NULL, queued_at = NULL
                        WHERE id = ANY ($1::bigint[]) AND status = 'queued'`, [out.waiting.map((x) => x.id)]);
      }
      if (out.dropped.length) {
        await c.query(`UPDATE campaign_cap_backlog b SET status = 'dropped', dropped_at = now(), dropped_why = x.why
                         FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, why text)
                        WHERE b.id = x.id AND b.status = 'queued'`, [JSON.stringify(out.dropped)]);
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  const settled = out.restored.length + out.waiting.length + out.dropped.length;
  return { restored: out.restored.length, waiting: out.waiting.length, dropped: out.dropped.length, open: rows.length - settled };
}

/**
 * The question variable the client's pushes send (139), when its switch is on
 * and a live one is chosen for the client; else null. As
 * src/lib/companies/promote-push.ts questionVariableOf.
 */
export async function questionVariableOf(db, tag) {
  if (!questionSwitchOn(await loadQuestionSettings(db), tag)) return null;
  const { rows: [ready] } = await db.query(
    `SELECT to_regclass('public.client_question_settings') IS NOT NULL AND to_regclass('public.question_variables') IS NOT NULL AS ok`);
  if (!ready?.ok) return null;
  const { rows: [v] } = await db.query(
    `SELECT v.id::text AS id, v.name FROM client_question_settings s JOIN question_variables v ON v.id = s.variable_id
      WHERE s.client_tag = $1 AND v.archived_at IS NULL`, [tag]);
  return v?.name ? { id: v.id, name: String(v.name) } : null;
}

/**
 * Every campaign on one install, every page, or a throw (a short list must
 * never look complete). Waits out a 429; a network error or 5xx is tried
 * three times. Each row gets its instance_url.
 *
 * @param {string} install
 * @param {string} key
 * @param {{ fetchFn?: typeof fetch, gapMs?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 */
export async function listInstallCampaigns(install, key, { fetchFn = globalThis.fetch, gapMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const get = async (page) => {
    for (let a = 1, waits = 0; ; ) {
      let res;
      try {
        res = await fetchFn(`https://${install}/api/campaigns?page=${page}`, {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
          signal: AbortSignal.timeout(45_000),
        });
      } catch (e) {
        if (a++ >= 3) throw new Error(`${install}: campaigns page ${page}: ${e instanceof Error ? e.message : "network error"}`);
        await sleep(2000 * a);
        continue;
      }
      if (res.status === 429 && waits++ < 12) {
        const ra = Number(res.headers?.get?.("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 45_000);
        continue;
      }
      const json = await res.json().catch(() => null);
      if (res.ok && json && Array.isArray(json.data)) return json;
      if (res.status < 500 || a++ >= 3) throw new Error(`${install}: campaigns page ${page}: HTTP ${res.status}`);
      await sleep(2000 * a);
    }
  };
  const first = await get(1);
  const last = Math.max(1, Number(first.meta?.last_page ?? 1) || 1);
  const rows = [...first.data];
  for (let p = 2; p <= last; p++) {
    if (gapMs > 0) await sleep(gapMs);
    rows.push(...(await get(p)).data);
  }
  return rows.map((c) => ({ ...c, instance_url: install }));
}
