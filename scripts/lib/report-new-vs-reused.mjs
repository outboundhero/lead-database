// A8 v1, the new vs reused report: the rules, the statements and the
// arithmetic behind scripts/report-new-vs-reused.mjs (see its head for a run),
// kept here so scripts/test-report-new-vs-reused.mjs checks them one by one.
// The database and Bison come in as arguments; nothing here writes to either.
//
// THE QUESTION. Within the same campaign, do leads new to the database get
// more replies (and fewer bounces) than leads already in it?
//
// WHO IS NEW. A lead is new for a client when its FIRST push item for that
// client (earliest batch, any status) says so: the item is marked 'new' by
// 152's trigger, or its batch is a new-lead batch (promotion since 11-25,
// a client run's push, A6's swap), or it is unmarked (before 152) and 152's
// rule worked out again at that batch's time says new. Everything else is
// reused. The first item, not the latest: 152 marks every insert again with a
// 30-day clock, so a held new lead pushed again after 30 days is marked
// 'reused', and must not change group. A lead shared to a second client is
// reused there (it was pushed before). New leads are split by the kind of
// that first item's batch (client_run, promote, rr_reset, ...), so a
// ReplyRouter reset's new rows and a client run's pulls are reported apart.
//
// WHO IS READ. Every new lead placed (a 'sent' item with the campaign in
// attached_ids), plus a sample of up to 1,000 reused contacts placed in each
// campaign that has new placements. The sample is drawn once per campaign,
// recorded in a local file and never drawn again (a swap removes the newest
// never-emailed reused contacts; a fresh draw would follow it). New leads
// held at the cap are counted as "waiting for room", never as placed.
//
// THE OUTCOME. Bison's entry for the campaign (GET /api/leads/{id}:
// lead_campaign_data). A placement Bison never lists is "not in the
// campaign"; one it listed before and lists no more is "gone after
// placement" (or swapped out / trimmed out, by our own records), and keeps
// its last-seen entry, so a reply seen before it went is never lost.
//
// THE MEASURES. Headline: any reply among contacts whose sequence is over
// (finished, replied or unsubscribed; bounces left out). Beside it: bounced
// among contacted. Interested is left out of v1. Each is compared new minus
// reused within a campaign, and pooled per client and overall with
// Mantel-Haenszel weights over campaigns with at least MIN_STRATUM contacts
// in the measure's denominator in both groups. Never a raw pool.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { installRole } from "./bison-groups.mjs";
import { REPUSH_SOURCE } from "./bounce-recovery-source.mjs";
import { heldTargets, normInstall, REFILL_SOURCE } from "./campaign-refill.mjs";
import { campaignRole } from "./esp-bucket.mjs";

// ── Settings that are the design's defaults (decisions D15-D20) ──────────────

/** push_options.source of promotion's pushes (= PROMOTE_PUSH_SOURCE, scripts/lib/enrich/promote-push.mjs). A client run's push uses it too, with push_options.client_run. */
export const PROMOTE_SOURCE = "promote";
/** push_options.source of A6's swap batches (the waiting new leads put into a full campaign). */
export const SWAP_SOURCE = "swap";
/** push_options.source of the batches ReplyRouter's hard-reset import writes itself. */
export const RR_RESET_SOURCE = "reply-router-hard-reset";
/** Promotion's batches from this day on are new by construction (D18). */
export const PROMOTE_SINCE = Date.parse("2026-11-25T00:00:00Z");
/** 152 was applied at about 15:30 UTC that day: batches from here on carry marks. */
export const MARKS_SINCE = Date.parse("2026-12-11T15:00:00Z");
/** 152's rule: a lead entered in the last 30 days. */
export const NEW_DAYS = 30;
/** Reused contacts kept per campaign (D20). */
export const SAMPLE_PER_CAMPAIGN = 1000;
/** Candidates looked at per step of a draw. */
export const SAMPLE_PAGE = 2000;
/** A campaign joins a pooled comparison with at least this many in the measure's denominator in both groups. */
export const MIN_STRATUM = 30;
/** A cell under this is flagged small. */
export const SMALL_CELL = 100;
/** A contact whose sequence is over (or that is gone) is read again only after this many days. */
export const REREAD_DAYS = 28;
/** A batch whose rows can no longer change: finished, and created more than this many days ago. */
export const SETTLED_DAYS = 3;
/** Bison reads per second per install (the push workers share the tokens). */
export const DEFAULT_RPS = 2;
export const MAX_RPS = 4;
/** Batch ids and lead ids per statement. */
export const BATCH_CHUNK = 200;
export const LEAD_CHUNK = 1000;
/** A batch at least this big (by its counters) is read on its own. */
export const BIG_BATCH = 10_000;

const DAY = 86_400_000;
const Z = 1.96;
const FINAL_BATCH_STATUSES = new Set(["complete", "cancelled", "error"]);
/** Bison's per-campaign statuses (seen in the mirror, 2026-12-14). */
export const SEQUENCE_OVER = new Set(["sequence_finished", "replied", "bounced", "unsubscribed"]);
export const STILL_SENDING = new Set(["in_sequence", "sending_paused"]);

const lower = (v) => String(v ?? "").trim().toLowerCase();
const isCount = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const iso = (ms) => new Date(ms).toISOString();

/** Splits a list into parts of at most `size`. */
export function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ── The statements (read-only; each EXPLAINed on production before the first run) ──

/**
 * Every push batch, read whole: about 5K rows and 8 MB of heap, the one
 * table read without an index (the design's step 1). Its campaign names are
 * the names at push time.
 */
export const BATCHES_SQL = `
  SELECT id::text AS id, upper(btrim(coalesce(client_tag, ''))) AS tag, status, created_at,
         coalesce(total, 0) AS total,
         lower(btrim(coalesce(push_options->>'source', ''))) AS source,
         coalesce(jsonb_typeof(push_options->'client_run') = 'object', false) AS client_run,
         campaigns
    FROM push_batches`;

/** The lead ids of these batches: push_items_pkey alone (an index-only scan). */
export const BATCH_LEADS_SQL = `
  SELECT batch_id::text AS batch_id, lead_id::text AS lead_id
    FROM push_items
   WHERE batch_id = ANY($1::uuid[])`;

/** The rows of these batches that 152 marked new: by batch through the index, the mark read from the row. */
export const BATCH_NEW_SQL = `
  SELECT batch_id::text AS batch_id, lead_id::text AS lead_id
    FROM push_items
   WHERE batch_id = ANY($1::uuid[]) AND origin = 'new'`;

/** Every push item of these leads, for any client: idx_push_items_lead. */
export const LEAD_ITEMS_SQL = `
  SELECT batch_id::text AS batch_id, lead_id::text AS lead_id, email, status, origin, origin_source,
         bison_ids, target_campaigns, attached_ids, error
    FROM push_items
   WHERE lead_id = ANY($1::uuid[])`;

/** These leads' rows of one batch: push_items_pkey on both its columns. */
export const PAIR_ITEMS_SQL = `
  SELECT batch_id::text AS batch_id, lead_id::text AS lead_id, status, bison_ids, target_campaigns, attached_ids
    FROM push_items
   WHERE batch_id = $1::uuid AND lead_id = ANY($2::uuid[])`;

/** The leads, by primary key: their source (152's rule) and address type (a split). */
export const LEADS_SQL = `
  SELECT id::text AS id, source, email_type
    FROM leads
   WHERE id = ANY($1::uuid[])`;

/** When each lead entered the database: its first 'created' history entry (idx_lead_history_lead_id), as 152 reads it. */
export const CREATED_SQL = `
  SELECT lead_id::text AS lead_id, min(created_at) AS created
    FROM lead_history
   WHERE lead_id = ANY($1::uuid[]) AND event_type = 'created'
   GROUP BY lead_id`;

/**
 * Contacts the trim or A6's swap took out of these campaigns: the trim's
 * campaign rows by campaign (campaign_cap_trims_campaign_idx), then their
 * backlog rows by trim (campaign_cap_backlog_trim_idx).
 */
export const REMOVED_SQL = `
  SELECT t.instance_url, t.campaign_id, b.bison_lead_id::text AS bison_lead_id, b.reason, b.created_at
    FROM campaign_cap_trims t
    JOIN campaign_cap_backlog b ON b.trim_id = t.id
   WHERE t.instance_url = ANY($1::text[]) AND t.campaign_id = ANY($2::text[])`;

/** ReplyRouter's exclusions of these addresses (rr_exclusions_pkey): a gone contact's likely negative reply. */
export const EXCLUDED_SQL = `
  SELECT email, blocked, changed_at
    FROM rr_exclusions
   WHERE email = ANY($1::text[])`;

/** Every statement above with a name, for --explain (EXPLAIN (GENERIC_PLAN), never ANALYZE). */
export const STATEMENTS = Object.freeze({
  batches: BATCHES_SQL,
  batch_leads: BATCH_LEADS_SQL,
  batch_new: BATCH_NEW_SQL,
  lead_items: LEAD_ITEMS_SQL,
  pair_items: PAIR_ITEMS_SQL,
  leads: LEADS_SQL,
  created: CREATED_SQL,
  removed: REMOVED_SQL,
  excluded: EXCLUDED_SQL,
});

// ── Batches ──────────────────────────────────────────────────────────────────

/** What made a batch: client_run, promote, rr_reset, swap, refill, bounce_recovery, share, topup, export (no source) or other. */
export function batchKind({ source, client_run }) {
  if (client_run) return "client_run";
  switch (lower(source)) {
    case PROMOTE_SOURCE: return "promote";
    case RR_RESET_SOURCE: return "rr_reset";
    case SWAP_SOURCE: return "swap";
    case REFILL_SOURCE: return "refill";
    case REPUSH_SOURCE: return "bounce_recovery";
    case "share": return "share";
    case "topup": return "topup";
    case "": return "export";
    default: return "other";
  }
}

/** Words for each kind, for the summary. */
export const KIND_WORDS = Object.freeze({
  client_run: "client-run pulls",
  promote: "promotion (companies pipeline)",
  rr_reset: "ReplyRouter hard resets",
  swap: "A6 swaps",
  refill: "refills",
  bounce_recovery: "bounce put-backs",
  share: "shares",
  topup: "top-ups",
  export: "exports from the Leads page",
  other: "other pushes",
  reused: "reused",
});

/**
 * One push_batches row as the report uses it: client, time, kind, whether it
 * is a new-lead batch, and its campaigns ("install#id" -> name at push time).
 */
export function batchOf(row) {
  const source = lower(row.source);
  const createdMs = new Date(row.created_at).getTime();
  const kind = batchKind({ source, client_run: row.client_run === true });
  const campaigns = new Map();
  for (const c of Array.isArray(row.campaigns) ? row.campaigns : []) {
    if (!c || typeof c !== "object" || c.id == null || !/^\d+$/.test(String(c.id))) continue;
    const inst = normInstall(c.instance_url);
    if (inst) campaigns.set(`${inst}#${c.id}`, String(c.name ?? ""));
  }
  return {
    id: String(row.id),
    tag: String(row.tag ?? "").trim().toUpperCase(),
    status: String(row.status ?? ""),
    createdMs,
    total: Number(row.total) || 0,
    source,
    kind,
    // New by construction: promotion (since PROMOTE_SINCE) and a client run's
    // push only queue leads their own round created; a swap only queues new leads.
    newSource: kind === "client_run" || kind === "swap" || (kind === "promote" && createdMs >= PROMOTE_SINCE),
    campaigns,
  };
}

/** Rows of BATCHES_SQL -> Map id -> batch. */
export const batchMap = (rows) => new Map(rows.map((r) => [String(r.id), batchOf(r)]));

/** A batch whose rows can no longer change (a cache of its read is good for ever). */
export const isSettled = (b, now) => FINAL_BATCH_STATUSES.has(b.status) && now - b.createdMs > SETTLED_DAYS * DAY;

/** Batches in statements: big ones (or a reset import, whose counters trail) on their own, the rest BATCH_CHUNK at a time. */
export function batchParts(list) {
  const big = list.filter((b) => b.total >= BIG_BATCH || b.kind === "rr_reset");
  const small = list.filter((b) => !(b.total >= BIG_BATCH || b.kind === "rr_reset"));
  return [...big.map((b) => [b]), ...chunks(small, BATCH_CHUNK)];
}

// ── Items: where a push put a lead ───────────────────────────────────────────

/** An item's target campaigns: [{ inst, cid, key: "inst#cid" }]. A target with no install takes the item's one Bison install. */
export function itemTargets(item) {
  const list = Array.isArray(item?.target_campaigns) ? item.target_campaigns : [];
  const installs = item?.bison_ids && typeof item.bison_ids === "object" ? Object.keys(item.bison_ids) : [];
  const out = [];
  for (const t of list) {
    if (!t || typeof t !== "object" || t.id == null || !/^\d+$/.test(String(t.id))) continue;
    const inst = normInstall(t.instance_url) || (installs.length === 1 ? normInstall(installs[0]) : "");
    if (inst) out.push({ inst, cid: String(t.id), key: `${inst}#${t.id}` });
  }
  return out;
}

/** The campaigns a 'sent' item put the lead in: its targets whose id is in attached_ids. */
export function placedIn(item) {
  if (item?.status !== "sent") return [];
  const attached = new Set((Array.isArray(item.attached_ids) ? item.attached_ids : []).map(String));
  return itemTargets(item).filter((t) => attached.has(t.cid));
}

/** The campaigns an item was held back from at the 50K cap (heldTargets, the refill's own reading of the reason). */
export function heldIn(item) {
  const held = new Set(heldTargets(item).map((t) => String(t.id)));
  return itemTargets(item).filter((t) => held.has(t.cid));
}

/** Items in batch order: the batch's creation time, then its id. Items of an unknown batch go last. */
export function byBatchTime(batches) {
  return (a, b) => {
    const A = batches.get(a.batch_id)?.createdMs ?? Number.POSITIVE_INFINITY;
    const B = batches.get(b.batch_id)?.createdMs ?? Number.POSITIVE_INFINITY;
    return A - B || String(a.batch_id).localeCompare(String(b.batch_id));
  };
}

/**
 * A lead's items per client, each client's in batch order, with what they
 * add up to: the first and the latest item, the campaigns it was placed in
 * (the earliest item that placed it, per campaign) and those it waits for
 * (its latest item is a cap hold for them, and nothing placed it there).
 *
 * @param {any[]} items  every item of the lead (LEAD_ITEMS_SQL)
 * @param {Map<string, any>} batches
 * @param {Set<string> | null} tags  only these clients (null: all)
 */
export function leadClients(items, batches, tags = null) {
  const byTag = new Map();
  for (const it of items) {
    const b = batches.get(it.batch_id);
    if (!b?.tag || (tags && !tags.has(b.tag))) continue;
    if (!byTag.has(b.tag)) byTag.set(b.tag, []);
    byTag.get(b.tag).push(it);
  }
  const out = [];
  for (const [tag, list] of byTag) {
    list.sort(byBatchTime(batches));
    const placements = new Map();
    for (const it of list) {
      for (const t of placedIn(it)) if (!placements.has(t.key)) placements.set(t.key, { item: it, target: t });
    }
    const last = list[list.length - 1];
    const waiting = heldIn(last).filter((t) => !placements.has(t.key));
    out.push({ tag, items: list, first: list[0], last, placements, waiting });
  }
  return out;
}

// ── The group rule ───────────────────────────────────────────────────────────

/** A 'sent' item of the lead (any client) in a batch made before this time. */
export function sentBefore(items, ms, batches) {
  return items.some((it) => it.status === "sent" && (batches.get(it.batch_id)?.createdMs ?? Number.POSITIVE_INFINITY) < ms);
}

/**
 * 152's rule, worked out again at a batch's time for a row written before
 * 152: not the Email Bison copy, entered the database (first 'created'
 * history entry) in the 30 days before the batch, and never sent before.
 * A lead with no 'created' entry predates the history trigger: reused.
 */
export function newByRule({ source, created, batchMs, sentEarlier }) {
  if (lower(source) === "email bison") return false;
  const c = created == null ? Number.NaN : new Date(created).getTime();
  if (!Number.isFinite(c) || c < batchMs - NEW_DAYS * DAY) return false;
  return !sentEarlier;
}

/** Does this client's first item need 152's rule (unmarked, and not in a new-lead batch)? */
export function needsRule(rec, batches) {
  return rec.first.origin == null && !batches.get(rec.first.batch_id)?.newSource;
}

/**
 * New or reused for one client, by the lead's FIRST item for that client.
 *
 * @param {{ first: any }} rec  one client of leadClients()
 * @param {{ items: any[], batches: Map<string, any>, lead?: any, created?: any }} ctx
 * @returns {{ group: "new" | "reused", why: string, kind: string }}
 */
export function groupOf(rec, { items, batches, lead = null, created = null }) {
  const b = batches.get(rec.first.batch_id);
  const kind = b?.kind ?? "other";
  if (rec.first.origin === "new") return { group: "new", why: "first push marked new", kind };
  if (b?.newSource) return { group: "new", why: `first push in a ${kind} batch`, kind };
  if (rec.first.origin === "reused") return { group: "reused", why: "first push marked reused", kind };
  const isNew = newByRule({ source: lead?.source, created, batchMs: b?.createdMs ?? 0, sentEarlier: sentBefore(items, b?.createdMs ?? 0, batches) });
  return { group: isNew ? "new" : "reused", why: `first push unmarked: 152's rule says ${isNew ? "new" : "reused"}`, kind };
}

// ── Reading our records ──────────────────────────────────────────────────────

/** Rows of a statement run over parts of a list (each part one statement). */
async function rowsOver(db, sql, parts, args) {
  const out = [];
  for (const part of parts) {
    const { rows } = await db.query(sql, args(part));
    for (const r of rows) out.push(r); // no spread: a part can return more rows than a call takes arguments
  }
  return out;
}

/** Every item of these leads: lead id -> items. */
export async function readLeadItems(db, leadIds) {
  const by = new Map(leadIds.map((id) => [id, []]));
  for (const r of await rowsOver(db, LEAD_ITEMS_SQL, chunks(leadIds, LEAD_CHUNK), (p) => [p])) by.get(r.lead_id)?.push(r);
  return by;
}

/** The leads: id -> { source, email_type }. */
export async function readLeads(db, leadIds) {
  const rows = await rowsOver(db, LEADS_SQL, chunks(leadIds, LEAD_CHUNK), (p) => [p]);
  return new Map(rows.map((r) => [r.id, r]));
}

/** First 'created' entry per lead: id -> timestamp. */
export async function readCreated(db, leadIds) {
  const rows = await rowsOver(db, CREATED_SQL, chunks(leadIds, LEAD_CHUNK), (p) => [p]);
  return new Map(rows.map((r) => [r.lead_id, r.created]));
}

/**
 * New or reused, per lead and client, with each client's placements and
 * waits. Reads the leads' items, the leads, and the history only of leads
 * whose first item for a client is unmarked.
 *
 * @returns {Promise<{ byLead: Map<string, any[]>, leads: Map<string, any>, items: Map<string, any[]> }>}
 */
export async function classify(db, leadIds, { batches, tagsOf }) {
  const items = await readLeadItems(db, leadIds);
  const leads = await readLeads(db, leadIds);
  const recs = new Map(leadIds.map((id) => [id, leadClients(items.get(id) ?? [], batches, tagsOf(id))]));
  const need = leadIds.filter((id) => recs.get(id).some((r) => needsRule(r, batches)));
  const created = need.length ? await readCreated(db, need) : new Map();
  const byLead = new Map();
  for (const id of leadIds) {
    byLead.set(id, recs.get(id).map((rec) => ({
      ...rec,
      ...groupOf(rec, { items: items.get(id) ?? [], batches, lead: leads.get(id) ?? null, created: created.get(id) ?? null }),
    })));
  }
  return { byLead, leads, items };
}

/**
 * The leads that may be new, per client: every lead of a new-lead batch, and
 * every row 152 marked new in the other batches since MARKS_SINCE. A settled
 * batch's marked rows are kept in `cache` and never read again.
 *
 * @returns {Promise<{ candidates: Map<string, Set<string>>, scans: Record<string, any>, read: number }>}
 */
export async function collectCandidates(db, batches, { tags = null, cache = {}, now = Date.now() } = {}) {
  const inScope = (b) => b.tag && (!tags || tags.has(b.tag));
  const all = [...batches.values()].filter(inScope);
  const candidates = new Map();
  const add = (leadId, tag) => {
    if (!candidates.has(leadId)) candidates.set(leadId, new Set());
    candidates.get(leadId).add(tag);
  };
  const newSource = all.filter((b) => b.newSource);
  for (const r of await rowsOver(db, BATCH_LEADS_SQL, batchParts(newSource), (p) => [p.map((b) => b.id)])) add(r.lead_id, batches.get(r.batch_id).tag);

  const scans = {};
  const toRead = [];
  for (const b of all.filter((x) => !x.newSource && x.createdMs >= MARKS_SINCE)) {
    const c = cache[b.id];
    if (c?.settled && Array.isArray(c.leads)) {
      scans[b.id] = c;
      for (const id of c.leads) add(id, b.tag);
    } else {
      toRead.push(b);
    }
  }
  for (const part of batchParts(toRead)) {
    const { rows } = await db.query(BATCH_NEW_SQL, [part.map((b) => b.id)]);
    const found = new Map(part.map((b) => [b.id, []]));
    for (const r of rows) found.get(r.batch_id)?.push(r.lead_id);
    for (const b of part) {
      const leads = found.get(b.id);
      for (const id of leads) add(id, b.tag);
      scans[b.id] = { at: iso(now), settled: isSettled(b, now), leads };
    }
  }
  return { candidates, scans, read: toRead.length };
}

/** A lead's Bison id on an install: from this item, else from any of its items (one contact per install). */
export function bisonIdOn(inst, item, items = []) {
  for (const it of [item, ...items]) {
    const ids = it?.bison_ids && typeof it.bison_ids === "object" ? it.bison_ids : null;
    if (!ids) continue;
    for (const [k, v] of Object.entries(ids)) if (normInstall(k) === inst && v != null && /^\d+$/.test(String(v))) return String(v);
  }
  return null;
}

/**
 * A campaign's bucket in the report: its role under the per-provider routing
 * (TASK-5B Step 2, campaignRole in esp-bucket.mjs), read from its name on the
 * side of its install (installRole). An install in no Bison group reads as
 * B2B, as the routing reads an unknown side. A name that names no bucket gets
 * the side's default: google_custom on B2B, the old catch-all default on B2C.
 * So "TAG: Gmail + Others" is google_custom on a B2B install and default on a
 * B2C one, and "TAG: Gmail" is gmail on B2C.
 *
 * @param {string} name     the campaign's name at push time
 * @param {string} inst     its install (any form normInstall reads)
 * @returns {string}
 */
export function campaignBucket(name, inst) {
  return campaignRole({ name }, installRole(normInstall(inst))?.side ?? "b2b");
}

/** The install of a campaign key ("inst#cid"). */
const installOfKey = (key) => {
  const s = String(key ?? "");
  const at = s.lastIndexOf("#");
  return at < 0 ? s : s.slice(0, at);
};

/** The campaign's name at push time: from this batch, else any batch of the client naming it. */
function campaignName(key, batch, recItems, batches) {
  if (batch?.campaigns.has(key)) return batch.campaigns.get(key);
  for (const it of recItems) {
    const b = batches.get(it.batch_id);
    if (b?.campaigns.has(key)) return b.campaigns.get(key);
  }
  return "";
}

/**
 * One unit of the report: a lead, a client, a campaign. state 'placed' (read
 * from Bison) or 'waiting' (held at the cap, never placed there).
 */
export function makeUnit({ leadId, rec, lead, batches, target, item, state, sample = false }) {
  const b = batches.get(item.batch_id);
  const name = campaignName(target.key, b, rec.items, batches);
  return {
    key: `${leadId}|${rec.tag}|${target.key}`,
    lead_id: leadId,
    tag: rec.tag,
    campaign: target.key,
    inst: target.inst,
    cid: target.cid,
    name,
    bucket: campaignBucket(name, target.inst),
    group: rec.group,
    kind: rec.group === "new" ? rec.kind : "reused",
    placed_by: b?.kind ?? "other",
    state,
    sample,
    batch_id: item.batch_id,
    at: iso(b?.createdMs ?? 0),
    bison_id: state === "placed" ? bisonIdOn(target.inst, item, rec.items) : null,
    email: lower(item.email),
    origin_source: rec.first.origin_source ?? lead?.source ?? null,
    email_type: lead?.email_type ?? null,
  };
}

/** A new lead's units for one client: every campaign it was placed in, and every campaign it waits for. */
export function newUnits(leadId, rec, lead, batches) {
  if (rec.group !== "new") return [];
  const out = [];
  for (const p of rec.placements.values()) out.push(makeUnit({ leadId, rec, lead, batches, target: p.target, item: p.item, state: "placed" }));
  for (const t of rec.waiting) out.push(makeUnit({ leadId, rec, lead, batches, target: t, item: rec.last, state: "waiting" }));
  return out;
}

const scrub = (s) => String(s ?? "").replace(/\S+@\S+/g, "<address>").replace(/#\d+/g, "#N").replace(/\s+/g, " ").trim().slice(0, 120);

/**
 * Where a new lead stands for one client, for the funnel (our records only):
 * placed, waiting at the cap, in flight, skipped (why) or failed (why).
 */
export function funnelStage(rec) {
  if (rec.placements.size) return { stage: "placed", reason: "" };
  if (rec.waiting.length) return { stage: "waiting at the cap", reason: "" };
  const s = rec.last.status;
  if (s === "pending" || s === "pushing") return { stage: "in flight", reason: "" };
  if (s === "failed") return { stage: "failed", reason: scrub(rec.last.error) || "no reason" };
  if (s === "skipped") return { stage: "skipped", reason: scrub(rec.last.error) || "no reason" };
  return { stage: "sent, in no campaign", reason: scrub(rec.last.error) };
}

// ── The reused sample, drawn once per campaign ───────────────────────────────

/** A lead's place in a campaign's draw: a hash of the campaign and the lead, so every campaign's order is its own and repeatable. */
export const sampleRank = (campaignKey, leadId) => createHash("sha256").update(`${campaignKey}|${leadId}`).digest("hex");

/**
 * Draws one campaign's reused sample from our push records: the client's
 * batches that name the campaign (not new-lead batches), their lead ids
 * (index-only), in hash order; a lead is kept when one of those rows put it
 * in the campaign and its group for the client is reused. Up to `size`.
 * The caller records the result and never draws this campaign again.
 */
export async function drawSample(db, { tag, campaign, batches, now = Date.now(), size = SAMPLE_PER_CAMPAIGN, page = SAMPLE_PAGE }) {
  const frame = [...batches.values()].filter((b) => b.tag === tag && !b.newSource && b.campaigns.has(campaign) && b.createdMs <= now);
  const pairs = new Map();
  for (const r of await rowsOver(db, BATCH_LEADS_SQL, batchParts(frame), (p) => [p.map((b) => b.id)])) {
    if (!pairs.has(r.lead_id)) pairs.set(r.lead_id, []);
    pairs.get(r.lead_id).push(r.batch_id);
  }
  const order = [...pairs.keys()].map((id) => [sampleRank(campaign, id), id]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((x) => x[1]);
  const members = [];
  let looked = 0;
  let i = 0;
  while (members.length < size && i < order.length) {
    const ids = order.slice(i, i + page);
    i += ids.length;
    looked += ids.length;
    const perBatch = new Map();
    for (const id of ids) {
      for (const b of pairs.get(id)) {
        if (!perBatch.has(b)) perBatch.set(b, []);
        perBatch.get(b).push(id);
      }
    }
    const rows = [];
    for (const [b, leadIds] of perBatch) for (const r of await rowsOver(db, PAIR_ITEMS_SQL, chunks(leadIds, LEAD_CHUNK), (p) => [b, p])) rows.push(r);
    const hit = new Set(rows.filter((r) => placedIn(r).some((t) => t.key === campaign)).map((r) => r.lead_id));
    const cand = ids.filter((id) => hit.has(id));
    if (!cand.length) continue;
    const { byLead, leads } = await classify(db, cand, { batches, tagsOf: () => new Set([tag]) });
    for (const id of cand) {
      if (members.length >= size) break;
      const rec = byLead.get(id)?.find((r) => r.tag === tag);
      const p = rec?.placements.get(campaign);
      if (!rec || rec.group !== "reused" || !p) continue;
      members.push(makeUnit({ leadId: id, rec, lead: leads.get(id) ?? null, batches, target: p.target, item: p.item, state: "placed", sample: true }));
    }
  }
  return {
    header: {
      type: "campaign", campaign, tag, drawn_at: iso(now), size,
      frame_batches: frame.length, frame_leads: order.length, looked_at: looked, members: members.length, exhausted: i >= order.length,
    },
    members,
  };
}

/** The recorded samples: campaign -> { header, members }. A campaign with a header is frozen. */
export function parseSamples(text) {
  const out = new Map();
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r?.type === "campaign" && r.campaign) out.set(r.campaign, { header: r, members: [] });
    else if (r?.type === "member" && out.has(r.campaign)) {
      const m = { ...r };
      delete m.type;
      out.get(r.campaign).members.push(m);
    }
  }
  return out;
}

/** One drawn campaign as lines for the record (header first). */
export const sampleLines = ({ header, members }) =>
  [header, ...members.map((m) => ({ type: "member", ...m }))].map((x) => JSON.stringify(x)).join("\n") + "\n";

/**
 * The campaigns that need a draw now: those with a new lead placed in them or
 * waiting for room there (so the sample of a full campaign is fixed before a
 * swap makes room in it), and no recorded sample. A recorded campaign is never
 * drawn again.
 */
export function campaignsToDraw(newUnitsList, samples) {
  const want = new Map();
  for (const u of newUnitsList) if (!samples.has(u.campaign)) want.set(u.campaign, u.tag);
  return [...want].map(([campaign, tag]) => ({ campaign, tag })).sort((a, b) => a.campaign.localeCompare(b.campaign));
}

// ── Bison: one read per contact and install ─────────────────────────────────

/** The contact's entry for this campaign: { status, sent, replies }, or null when it has none. */
export function entryFor(lead, cid) {
  const list = Array.isArray(lead?.lead_campaign_data) ? lead.lead_campaign_data : [];
  const e = list.find((x) => x && typeof x === "object" && String(x.campaign_id) === String(cid));
  if (!e) return null;
  return { status: lower(e.status) || null, sent: isCount(e.emails_sent) ? e.emails_sent : null, replies: isCount(e.replies) ? e.replies : null };
}

/** What is kept of one read: the entries of the campaigns asked about, the address check, the HTTP status. */
export function compactRead(job, res, at) {
  const base = { inst: job.inst, id: String(job.id), at, http: Number(res?.status) || 0 };
  if (base.http === 404) return { ...base, same: true, entries: {} };
  const L = base.http === 200 ? res?.json?.data : null;
  if (!L || typeof L !== "object" || !Array.isArray(L.lead_campaign_data)) {
    return { ...base, http: base.http === 200 ? 0 : base.http, error: String(res?.error ?? (base.http === 200 ? "an answer with no campaign list" : "no answer")).slice(0, 160) };
  }
  const same = !L.email || !job.email || lower(L.email) === lower(job.email);
  const entries = {};
  for (const cid of job.cids) {
    const e = entryFor(L, cid);
    if (e) entries[cid] = e;
  }
  return { ...base, same, lead_status: lower(L.status) || null, asked: [...job.cids], entries };
}

/** A read that says where the contact stands (a 404 says it is gone); anything else changes nothing. */
export const readCounts = (read) => read?.http === 200 || read?.http === 404;

/** The reads this run needs: one per (install, Bison id), with the campaigns its units ask about. */
export function readJobs(units, seen, { now = Date.now(), full = false } = {}) {
  const jobs = new Map();
  for (const u of units) {
    if (u.state !== "placed" || !u.bison_id) continue;
    const k = `${u.inst}#${u.bison_id}`;
    if (!jobs.has(k)) jobs.set(k, { key: k, inst: u.inst, id: u.bison_id, email: u.email, cids: new Set(), units: [] });
    jobs.get(k).cids.add(u.cid);
    jobs.get(k).units.push(u.key);
  }
  const out = [];
  for (const j of jobs.values()) {
    if (!full && j.units.every((k) => settledFresh(seen[k], now))) continue;
    out.push({ ...j, cids: [...j.cids].sort() });
  }
  return out.sort((a, b) => a.inst.localeCompare(b.inst) || Number(a.id) - Number(b.id));
}

/** Read within REREAD_DAYS, and its sequence over (or stopped), or gone: no need to read it this week. */
export function settledFresh(row, now) {
  if (!row?.last_read_at || now - Date.parse(row.last_read_at) >= REREAD_DAYS * DAY) return false;
  if (!row.in_now) return row.ever === true;
  const s = row.entry?.status;
  return SEQUENCE_OVER.has(s) || s === "stopped";
}

/**
 * One read applied to one unit's record. Present: the entry is kept as last
 * seen. Absent (no entry for the campaign, no such contact, another address):
 * a unit seen before is gone, and KEEPS its last-seen entry; one never seen
 * was never in the campaign. A read older than the record changes nothing.
 */
export function applyRead(row, read, cid) {
  const prev = row ?? { ever: false };
  if (!readCounts(read)) return prev;
  if (read.http === 200 && Array.isArray(read.asked) && !read.asked.includes(String(cid))) return prev; // not asked about: says nothing
  if (prev.last_read_at && Date.parse(read.at) < Date.parse(prev.last_read_at)) return prev;
  const e = read.http === 200 && read.same !== false ? read.entries?.[cid] ?? null : null;
  const next = { ...prev, last_read_at: read.at };
  if (e) {
    next.in_now = true;
    next.ever = true;
    next.entry = e;
    next.gone_at = null;
    next.absent = null;
    next.first_seen_at = prev.first_seen_at ?? read.at;
    if (!prev.first_emailed_at && e.sent > 0) next.first_emailed_at = read.at;
  } else {
    next.in_now = false;
    next.absent = read.http === 404 ? "no such contact" : read.same === false ? "another address" : "no entry for the campaign";
    if (prev.ever && !prev.gone_at) next.gone_at = read.at;
  }
  return next;
}

/** Spaces the calls to one install at `rps` a second. */
export class Gate {
  constructor(rps, { now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.gap = 1000 / rps;
    this.next = 0;
    this.now = now;
    this.sleep = sleep;
  }
  async take() {
    const t = Math.max(this.now(), this.next);
    this.next = t + this.gap;
    const wait = t - this.now();
    if (wait > 0) await this.sleep(wait);
  }
}

/**
 * Reads the contacts from Bison through the repo's client
 * (scripts/lib/bounce-recovery-bison.mjs bisonClient: a 429 waits, a 5xx or a
 * dropped connection is tried again): the installs side by side, each at
 * `rps` a second, one call at a time. Jobs in `done` are skipped (a resumed
 * run). Each read goes to onRead as soon as it is made. A 401/403 stops that
 * install. Stops at maxReads reads, or when shouldStop() says so.
 */
export async function readContacts(jobs, { client, rps = DEFAULT_RPS, maxReads = Number.POSITIVE_INFINITY, done = new Set(), onRead, shouldStop = () => false, now = Date.now, sleep } = {}) {
  const byInst = new Map();
  for (const j of jobs) {
    if (done.has(j.key)) continue;
    if (!byInst.has(j.inst)) byInst.set(j.inst, []);
    byInst.get(j.inst).push(j);
  }
  const stats = { asked: [...byInst.values()].reduce((n, l) => n + l.length, 0), read: 0, ok: 0, gone: 0, failed: 0, refused: [], stopped: false };
  let started = 0;
  await Promise.all([...byInst].map(async ([inst, list]) => {
    const gate = new Gate(rps, { now, ...(sleep ? { sleep } : {}) });
    for (const j of list) {
      if (shouldStop() || started >= maxReads) { stats.stopped = true; return; }
      started++;
      await gate.take();
      let res;
      try {
        res = await client.lead(inst, j.id);
      } catch (e) {
        res = { status: 0, json: null, error: String(e?.message ?? e) };
      }
      const read = compactRead(j, res, iso(now()));
      await onRead(read);
      stats.read++;
      if (read.http === 200) stats.ok++;
      else if (read.http === 404) stats.gone++;
      else stats.failed++;
      if (read.http === 401 || read.http === 403) {
        stats.refused.push(inst);
        return;
      }
    }
  }));
  return stats;
}

// ── Outcomes and measures ────────────────────────────────────────────────────

/** The trim's or the swap's removal of this unit's contact from its campaign after it was placed, or null. */
export function removalOf(unit, removals) {
  const list = removals?.get(`${unit.campaign}#${unit.bison_id}`) ?? [];
  const after = list.filter((r) => Date.parse(r.at) >= Date.parse(unit.at)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return after[0] ?? null;
}

/**
 * Where a unit stands, and the entry its measures come from:
 *   waiting          held at the cap, never placed (no entry)
 *   no_bison_id      our record has no Bison id for the install
 *   not_read         never read yet
 *   in_campaign      Bison lists it (the entry as read)
 *   not_in_campaign  our record says sent, Bison never listed it (left out of the rates)
 *   swapped_out / trimmed_out / gone   listed before, not now; the last-seen entry is KEPT
 */
export function outcomeOf(unit, row, removal = null) {
  if (unit.state === "waiting") return { outcome: "waiting", entry: null };
  if (!unit.bison_id) return { outcome: "no_bison_id", entry: null };
  if (!row?.last_read_at) return { outcome: "not_read", entry: null };
  if (row.in_now) return { outcome: "in_campaign", entry: row.entry ?? null };
  if (!row.ever) return { outcome: "not_in_campaign", entry: null };
  if (removal?.reason === "swapped") return { outcome: "swapped_out", entry: row.entry ?? null };
  if (removal) return { outcome: "trimmed_out", entry: row.entry ?? null };
  return { outcome: "gone", entry: row.entry ?? null };
}

/** The measures of one entry (null: no entry, not measured). */
export function measuresOf(entry) {
  if (!entry) return null;
  const status = lower(entry.status);
  const sent = isCount(entry.sent) ? entry.sent : 0;
  const replies = isCount(entry.replies) ? entry.replies : 0;
  const over = SEQUENCE_OVER.has(status);
  const still = STILL_SENDING.has(status);
  const stopped = status === "stopped";
  return {
    status,
    contacted: sent >= 1,
    over,
    still,
    stopped,
    other: !over && !still && !stopped,
    // The headline's denominator: the sequence is over, bounces left out.
    headline: over && status !== "bounced",
    // Any reply: a reply counted, or Bison's own 'replied' status.
    replied: replies >= 1 || status === "replied",
    bounced: status === "bounced",
    unsubscribed: status === "unsubscribed",
  };
}

/** The two measures compared: the headline and the bounce rate. Each says its numerator and denominator for one unit's measures. */
export const MEASURES = Object.freeze({
  headline: { label: "any reply, sequence over", num: (m) => m.headline && m.replied, den: (m) => m.headline },
  bounce: { label: "bounced, of contacted", num: (m) => m.contacted && m.bounced, den: (m) => m.contacted },
});

// ── Statistics ───────────────────────────────────────────────────────────────

/** Wilson score interval (95%) for x of n. */
export function wilson(x, n, z = Z) {
  if (!n) return { p: null, lo: null, hi: null };
  const p = x / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { p, lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

/** Newcombe's hybrid score interval (method 10) for p1 - p0, from the two Wilson intervals. */
export function newcombe(x1, n1, x0, n0, z = Z) {
  if (!n1 || !n0) return { d: null, lo: null, hi: null };
  const a = wilson(x1, n1, z);
  const b = wilson(x0, n0, z);
  const d = a.p - b.p;
  return {
    d,
    lo: d - Math.sqrt((a.p - a.lo) ** 2 + (b.hi - b.p) ** 2),
    hi: d + Math.sqrt((a.hi - a.p) ** 2 + (b.p - b.lo) ** 2),
  };
}

/**
 * The Mantel-Haenszel risk difference over strata (one per campaign), with
 * Sato's (1989) variance, which holds for few large strata and many small
 * ones alike. Group 1 = new, group 0 = reused. Strata where a group is empty
 * add nothing. null when no stratum is left.
 *
 * @param {Array<{ x1: number, n1: number, x0: number, n0: number }>} strata
 */
export function mantelHaenszel(strata, z = Z) {
  const used = strata.filter((s) => s.n1 > 0 && s.n0 > 0);
  if (!used.length) return null;
  let W = 0;
  let num = 0;
  for (const s of used) {
    const N = s.n1 + s.n0;
    W += (s.n1 * s.n0) / N;
    num += (s.x1 * s.n0 - s.x0 * s.n1) / N;
  }
  const rd = num / W;
  let P = 0;
  let Q = 0;
  for (const s of used) {
    const N = s.n1 + s.n0;
    P += (s.n1 * s.n1 * s.x0 - s.n0 * s.n0 * s.x1 + (s.n1 * s.n0 * (s.n0 - s.n1)) / 2) / (N * N);
    Q += (s.x1 * (s.n0 - s.x0) + s.x0 * (s.n1 - s.x1)) / (2 * N);
  }
  const variance = Math.max(0, (rd * P + Q) / (W * W));
  const se = Math.sqrt(variance);
  const sum = (f) => used.reduce((n, s) => n + f(s), 0);
  return {
    rd, se, lo: rd - z * se, hi: rd + z * se, strata: used.length,
    x1: sum((s) => s.x1), n1: sum((s) => s.n1), x0: sum((s) => s.x0), n0: sum((s) => s.n0),
  };
}

/** The strata of a comparison: one per campaign, each group's x and n for the measure. Campaigns under MIN_STRATUM in either group are left out. */
export function strataOf(units, measure, { isOne, isZero, min = MIN_STRATUM }) {
  const by = new Map();
  for (const u of units) {
    if (!u.m) continue;
    const g = isOne(u) ? 1 : isZero(u) ? 0 : null;
    if (g === null || !measure.den(u.m)) continue;
    if (!by.has(u.campaign)) by.set(u.campaign, { campaign: u.campaign, x1: 0, n1: 0, x0: 0, n0: 0 });
    const s = by.get(u.campaign);
    s[`n${g}`]++;
    if (measure.num(u.m)) s[`x${g}`]++;
  }
  return [...by.values()].filter((s) => s.n1 >= min && s.n0 >= min);
}

// ── The report ───────────────────────────────────────────────────────────────

const OUTCOMES = ["waiting", "no_bison_id", "not_read", "not_in_campaign", "in_campaign", "gone", "swapped_out", "trimmed_out"];

/**
 * Each unit with its outcome, its measures (from its current entry, or its
 * last-seen one when it is gone) and whether it was read in this run.
 */
export function annotate(units, seen, { removals = new Map(), excluded = new Map(), runStart = 0 } = {}) {
  return units.map((u) => {
    const row = seen[u.key];
    const { outcome, entry } = outcomeOf(u, row, u.state === "placed" ? removalOf(u, removals) : null);
    const ex = excluded.get(u.email);
    const gone = outcome === "gone" || outcome === "swapped_out" || outcome === "trimmed_out";
    return {
      ...u,
      outcome,
      entry,
      m: measuresOf(entry),
      read_this_run: !!row?.last_read_at && Date.parse(row.last_read_at) >= runStart,
      first_emailed_at: row?.first_emailed_at ?? null,
      gone_at: gone ? row?.gone_at ?? null : null,
      excluded_since: gone && ex?.blocked && Date.parse(ex.changed_at) >= Date.parse(u.at) ? ex.changed_at : null,
    };
  });
}

/** Counts and rates of one cell (a set of annotated units). */
export function cellOf(list) {
  const c = { units: list.length };
  for (const o of OUTCOMES) c[o] = 0;
  Object.assign(c, { measured: 0, read_this_run: 0, contacted: 0, still_sending: 0, stopped: 0, other_status: 0, over: 0, headline_n: 0, headline_x: 0, bounced: 0, bounce_x: 0, unsubscribed: 0, gone_excluded: 0 });
  const days = [];
  for (const u of list) {
    c[u.outcome]++;
    if (u.read_this_run) c.read_this_run++;
    if (u.excluded_since) c.gone_excluded++;
    if (u.first_emailed_at) days.push((Date.parse(u.first_emailed_at) - Date.parse(u.at)) / DAY);
    const m = u.m;
    if (!m) continue;
    c.measured++;
    if (m.contacted) c.contacted++;
    if (m.still) c.still_sending++;
    if (m.stopped) c.stopped++;
    if (m.other) c.other_status++;
    if (m.over) c.over++;
    if (m.headline) c.headline_n++;
    if (m.headline && m.replied) c.headline_x++;
    if (m.bounced) c.bounced++;
    if (m.contacted && m.bounced) c.bounce_x++;
    if (m.unsubscribed) c.unsubscribed++;
  }
  c.placed = c.units - c.waiting;
  c.headline = wilson(c.headline_x, c.headline_n);
  c.bounce = wilson(c.bounce_x, c.contacted);
  c.small = c.headline_n < SMALL_CELL;
  days.sort((a, b) => a - b);
  c.days_to_first_email = days.length ? Math.round(days[Math.floor((days.length - 1) / 2)] * 10) / 10 : null;
  return c;
}

const groupBy = (list, f) => {
  const m = new Map();
  for (const x of list) {
    const k = f(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
};

/** The comparisons pooled per client and overall: all new, then each kind of new, each against reused. */
export function comparisons(units) {
  const kinds = [...new Set(units.filter((u) => u.group === "new").map((u) => u.kind))].sort();
  const sets = [
    { compare: "new", isOne: (u) => u.group === "new" },
    ...kinds.map((k) => ({ compare: `new:${k}`, isOne: (u) => u.group === "new" && u.kind === k })),
  ];
  const isZero = (u) => u.group === "reused";
  const scopes = [["all clients", units], ...[...groupBy(units, (u) => u.tag)].sort((a, b) => a[0].localeCompare(b[0]))];
  const splits = [["all", () => true]];
  for (const t of [...new Set(units.map((u) => u.email_type ?? "unknown"))].sort()) splits.push([`email_type=${t}`, (u) => (u.email_type ?? "unknown") === t]);
  for (const b of [...new Set(units.map((u) => u.bucket))].sort()) splits.push([`bucket=${b}`, (u) => u.bucket === b]);
  const rows = [];
  for (const [scope, list] of scopes) {
    for (const s of sets) {
      for (const [split, keep] of scope === "all clients" ? splits : splits.slice(0, 1)) {
        const part = list.filter(keep);
        for (const [measure, def] of Object.entries(MEASURES)) {
          const strata = strataOf(part, def, { isOne: s.isOne, isZero });
          const mh = mantelHaenszel(strata);
          rows.push({ scope, compare: s.compare, split, measure, ...(mh ?? { rd: null, se: null, lo: null, hi: null, strata: 0, x1: 0, n1: 0, x0: 0, n0: 0 }) });
        }
      }
    }
  }
  return rows;
}

/** One row per client x campaign x group (and per kind of new), with the per-campaign difference beside the group rows. */
export function campaignRows(units) {
  const rows = [];
  for (const [campaign, list] of [...groupBy(units, (u) => `${u.tag}|${u.campaign}`)].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [tag, key] = campaign.split("|");
    const name = list.find((u) => u.name)?.name ?? "";
    const reused = cellOf(list.filter((u) => u.group === "reused"));
    const neu = cellOf(list.filter((u) => u.group === "new"));
    const diff = {
      headline: newcombe(neu.headline_x, neu.headline_n, reused.headline_x, reused.headline_n),
      bounce: newcombe(neu.bounce_x, neu.contacted, reused.bounce_x, reused.contacted),
    };
    const base = { tag, campaign: key, name, bucket: campaignBucket(name, list.find((u) => u.inst)?.inst ?? installOfKey(key)) };
    rows.push({ ...base, group: "new", kind: "all", ...neu, diff });
    for (const [kind, part] of [...groupBy(list.filter((u) => u.group === "new"), (u) => u.kind)].sort()) rows.push({ ...base, group: "new", kind, ...cellOf(part) });
    rows.push({ ...base, group: "reused", kind: "sample", ...reused });
  }
  return rows;
}

// ── Files ────────────────────────────────────────────────────────────────────

/** RFC 4180 CSV with a header row. */
export function toCsv(columns, rows) {
  const esc = (v) => {
    if (v == null) return "";
    const s = typeof v === "number" ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6)) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
}

/**
 * Is `child` inside `parent` (the same folder or below)? Decided by folder
 * identity (device + inode), not path text, as bounce-folder-scan does: macOS
 * reaches one folder by several spellings. The folder must exist.
 */
export function isInside(child, parent) {
  const p = fs.statSync(parent);
  let cur = fs.realpathSync(child);
  for (;;) {
    const s = fs.statSync(cur);
    if (s.dev === p.dev && s.ino === p.ino) return true;
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

/** Writes a file whole: a temporary file, then a rename (a run cut off never leaves half a file). */
export function writeWhole(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** The funnel of the new leads (our records only): leads per client, kind and stage. */
export function funnelRows(recs) {
  const by = new Map();
  for (const r of recs) {
    const { stage, reason } = funnelStage(r);
    for (const s of [["pushed", ""], [stage, reason]]) {
      const k = `${r.tag}|${r.kind}|${s[0]}|${s[1]}`;
      by.set(k, (by.get(k) ?? 0) + 1);
    }
  }
  return [...by].map(([k, leads]) => {
    const [client, kind, stage, reason] = k.split("|");
    return { client, kind, stage, reason, leads };
  }).sort((a, b) => a.client.localeCompare(b.client) || a.kind.localeCompare(b.kind) || b.leads - a.leads);
}

const rate = (r) => (r?.p == null ? null : r.p);
export const BY_CAMPAIGN_COLUMNS = [
  "client", "campaign", "name", "bucket", "group", "kind", "units", "placed", "waiting", "not_read", "no_bison_id", "not_in_campaign",
  "in_campaign", "gone", "swapped_out", "trimmed_out", "gone_excluded", "read_this_run", "measured", "contacted", "still_sending",
  "stopped", "other_status", "over", "headline_x", "headline_n", "headline_rate", "headline_lo", "headline_hi", "small",
  "bounce_x", "bounce_rate", "bounce_lo", "bounce_hi", "unsubscribed", "days_to_first_email",
  "diff_headline", "diff_headline_lo", "diff_headline_hi", "diff_bounce", "diff_bounce_lo", "diff_bounce_hi",
];
export function byCampaignCsv(rows) {
  return toCsv(BY_CAMPAIGN_COLUMNS, rows.map((r) => ({
    ...r, client: r.tag,
    headline_rate: rate(r.headline), headline_lo: r.headline?.lo, headline_hi: r.headline?.hi,
    bounce_rate: rate(r.bounce), bounce_lo: r.bounce?.lo, bounce_hi: r.bounce?.hi,
    small: r.small ? "small" : "",
    diff_headline: r.diff?.headline.d, diff_headline_lo: r.diff?.headline.lo, diff_headline_hi: r.diff?.headline.hi,
    diff_bounce: r.diff?.bounce.d, diff_bounce_lo: r.diff?.bounce.lo, diff_bounce_hi: r.diff?.bounce.hi,
  })));
}

export const POOLED_COLUMNS = ["scope", "compare", "split", "measure", "strata", "new_x", "new_n", "reused_x", "reused_n", "difference", "lo", "hi", "se"];
export const pooledCsv = (rows) =>
  toCsv(POOLED_COLUMNS, rows.map((r) => ({ ...r, new_x: r.x1, new_n: r.n1, reused_x: r.x0, reused_n: r.n0, difference: r.rd })));

export const UNITS_COLUMNS = [
  "client", "campaign", "name", "bucket", "group", "kind", "placed_by", "state", "sample", "lead_id", "batch_id", "placed_at",
  "install", "bison_id", "outcome", "status", "emails_sent", "replies", "contacted", "sequence_over", "replied", "bounced",
  "read_this_run", "first_emailed_at", "gone_at", "excluded_since", "origin_source", "email_type",
];
export const unitsCsv = (units) =>
  toCsv(UNITS_COLUMNS, units.map((u) => ({
    ...u, client: u.tag, sample: u.sample ? "yes" : "", placed_at: u.at, install: u.inst,
    status: u.entry?.status ?? "", emails_sent: u.entry?.sent, replies: u.entry?.replies,
    contacted: u.m ? (u.m.contacted ? 1 : 0) : "", sequence_over: u.m ? (u.m.over ? 1 : 0) : "",
    replied: u.m ? (u.m.replied ? 1 : 0) : "", bounced: u.m ? (u.m.bounced ? 1 : 0) : "",
    read_this_run: u.read_this_run ? 1 : 0,
  })));

export const FUNNEL_COLUMNS = ["client", "kind", "stage", "reason", "leads"];
export const funnelCsv = (rows) => toCsv(FUNNEL_COLUMNS, rows);

const pts = (d) => (d == null ? "–" : `${d >= 0 ? "+" : "−"}${Math.abs(d * 100).toFixed(1)}`);
const fmt = (n) => Number(n ?? 0).toLocaleString("en-US");
const diffWords = (r) => (r.rd == null ? "too few to compare" : `${pts(r.rd)} points (${pts(r.lo)} to ${pts(r.hi)})`);

/** summary.md: the headline and the bounce rate, pooled, then where the contacts stand, then how to read it. */
export function summaryMd({ run, pooled, units, samples }) {
  const L = [];
  const find = (scope, compare, measure) => pooled.find((r) => r.scope === scope && r.compare === compare && r.split === "all" && r.measure === measure);
  const scopes = [...new Set(pooled.map((r) => r.scope))];
  const kinds = [...new Set(pooled.filter((r) => r.compare.startsWith("new:")).map((r) => r.compare))];
  L.push(`# New vs reused leads: the weekly report`, "");
  L.push(`Run ${run.date} (UTC), ${run.scope}. Read-only: our push records and a read of each contact in Bison.`, "");
  for (const [measure, title, words] of [
    ["headline", "Headline: any reply among contacts whose sequence is over", "Replied, of contacts whose sequence is finished, replied or unsubscribed (bounces left out)."],
    ["bounce", "Beside it: the bounce rate", "Bounced, of contacts emailed at least once in the campaign."],
  ]) {
    L.push(`## ${title}`, "", `${words} New minus reused, compared inside each campaign and pooled with Mantel-Haenszel weights over the campaigns with at least ${MIN_STRATUM} such contacts in both groups; 95% interval in brackets.`, "");
    L.push("| Clients | Campaigns pooled | New | Reused | New minus reused |", "|---|---|---|---|---|");
    for (const s of scopes) {
      const r = find(s, "new", measure);
      if (r) L.push(`| ${s} | ${r.strata} | ${fmt(r.x1)} / ${fmt(r.n1)} | ${fmt(r.x0)} / ${fmt(r.n0)} | ${diffWords(r)} |`);
    }
    if (kinds.length) {
      L.push("", "By kind of new lead (the batch of its first push), all clients:", "", "| Kind | Campaigns pooled | New | Reused | New minus reused |", "|---|---|---|---|---|");
      for (const k of kinds) {
        const r = find("all clients", k, measure);
        if (r) L.push(`| ${KIND_WORDS[k.slice(4)] ?? k.slice(4)} | ${r.strata} | ${fmt(r.x1)} / ${fmt(r.n1)} | ${fmt(r.x0)} / ${fmt(r.n0)} | ${diffWords(r)} |`);
      }
    }
    L.push("");
  }
  L.push("## Where the contacts stand", "", "| Group | Placed | Waiting for room | Not in the campaign | Gone after placement | Swapped out | Trimmed out | Still sending | Stopped | Sequence over | Not read yet | Read this run |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const [g, label] of [["new", "New"], ["reused", "Reused (sample)"]]) {
    const c = cellOf(units.filter((u) => u.group === g));
    L.push(`| ${label} | ${fmt(c.placed)} | ${fmt(c.waiting)} | ${fmt(c.not_in_campaign)} | ${fmt(c.gone)} | ${fmt(c.swapped_out)} | ${fmt(c.trimmed_out)} | ${fmt(c.still_sending)} | ${fmt(c.stopped)} | ${fmt(c.over)} | ${fmt(c.not_read + c.no_bison_id)} | ${fmt(c.read_this_run)} |`);
  }
  const gone = units.filter((u) => u.gone_at);
  const drawn = [...samples.values()].map((s) => s.header.drawn_at).sort();
  L.push("", "## How to read it", "");
  L.push("- Compared only inside a campaign: new and reused leads mostly sit in different campaigns, and a raw pool would mostly compare campaigns. Draw no conclusion from one campaign (see by-campaign.csv; cells under 100 are flagged).");
  L.push(`- New: the lead's first push for the client was marked new, or came from promotion (since 11-25), a client run's push or a swap. The kinds are reported apart (pooled.csv), so ReplyRouter resets' new rows and client-run pulls never mix.`);
  L.push(`- Reused: a fixed sample of up to ${fmt(SAMPLE_PER_CAMPAIGN)} per campaign, drawn once from our push records and never drawn again${drawn.length ? ` (${drawn.length} campaign${drawn.length === 1 ? "" : "s"}, first drawn ${drawn[0].slice(0, 10)})` : ""}. Members a swap or the trim took out are counted apart.`);
  L.push(`- A contact Bison no longer lists keeps its last-seen entry ("gone after placement"): ${fmt(gone.length)} so far, ${fmt(gone.filter((u) => u.excluded_since).length)} of them on ReplyRouter's exclusion list since their placement (a likely negative reply).`);
  L.push("- A contact whose sequence is over, or that is gone, is read again every 4 weeks; the rest every week.");
  L.push("- Interested is left out of v1: Bison's flag rarely matches ReplyRouter's interest.");
  L.push(`- Not read yet or not read in this run: ${fmt(units.filter((u) => u.state === "placed" && !u.read_this_run).length)} placed contacts (their last read is used where there is one).`);
  return L.join("\n") + "\n";
}
