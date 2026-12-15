// The 50K cap, step 2b: the swap. The rules and the statements behind
// scripts/campaign-cap-trim.mjs --swap (see its head for a run), kept here so
// scripts/test-campaign-swap.mjs checks them one by one.
//
// When new leads wait at the cap for a full campaign, the swap takes out as
// many never-emailed reused contacts as there are new leads waiting (plus any
// excess over the cap), newest Bison contact first, records each one in
// campaign_cap_backlog with reason 'swapped' (so it can go back later), and
// queues the waiting new leads into that campaign as ONE ordinary push batch
// (push_options.source 'swap'), so the push worker still checks every lead.
//
// A WAITING NEW LEAD of client K for campaign C (WAITING_NEW_SQL, then the
// filters a push applies, then putBackTarget):
//   - held at the cap for C: an item of K's 'skipped' with CAP_REASON (alone or
//     "#C: CAP_REASON"), in a batch that is not a bounce-recovery put-back;
//   - new: the item is marked 'new' (A3, migration 152), or its batch's source
//     is a new-lead source (NEW_LEAD_SOURCES: promotion's push, which the client
//     runs' push of AI Ark pull leads uses too, and the swap's own);
//   - still current: no item of K's for the lead in a later batch, except a
//     'batch cancelled' skip in a swap batch; and not on its way in an open
//     push of K's (an unfinished item, or an id not gathered yet);
//   - a push would take it now: the base gate (ELIGIBLE), the client's rules and
//     never-contact (the worker's per-client statement), the fit gate's check
//     when it applies, ReplyRouter's lists while their check is on, and a
//     written question value when the client's pushes send one;
//   - C, or the one live campaign that takes its place (putBackTarget), is one
//     of K's live main campaigns on K's installs.
//
// HOW MANY LEAVE (swapNeed): need = max(0, T + F + W - cap), T Bison's live
// total_leads, F what open new-lead pushes already bring to C (counted per
// lead and per the campaign each lead will really go to, inFlightTargets), W
// the waiting new leads. A campaign is left alone this run when it is busy (an
// open push of any other kind names it: the worker serves older batches first,
// so it would take the room), its count still trails the last removal
// (countTrailing), the trim or the swap worked it in the last hour, it is
// paused, or its need is over max_per_campaign (then only a person's
// --confirm takes it out).
//
// WHO MAY LEAVE: the trim's pickVerdict (never emailed in C, in_sequence there,
// no reply or interest anywhere, not bounced, unsubscribed or inactive), and
// swapKeepWhy: ours (we hold the lead), not a new lead by our records, in no
// Nurture campaign (and in no campaign the install's list does not know), a
// 'sent' push item of K's with C attached (so an ordinary export can never take
// it straight back), not a bounce-recovery put-back, not put back into C in
// the last RESTORED_DAYS, not placed in C by any push in the last placed_days,
// no open backlog row for it in C.
//
// placed_days defaults to 14: a fresh ReplyRouter reset set (its import is
// 'complete' at once, so our in-flight count never sees it) and our own
// recent placements are left to settle for two weeks, which is also one
// refill cycle (1st/15th). It is short enough that campaigns filled by the
// 11-18 and 11-20 loads (24+ days before the swap ships) can make room now. The
// reset feed and the leave_out list guard a reset while it runs; this guards
// the days after.
//
// THE PER-PROVIDER ROUTING (TASK-5B Step 2, commit A). The in-flight count
// follows the push worker's routing reader (routeLead), so it reads every
// stamp a queued batch can carry. The swap itself still picks a lead's
// campaign by today's buckets (putBackTarget) and queues batches with no
// routing stamp. So it leaves alone a client with a live main campaign named
// for the per-provider routing (newSetWhy: Proofpoint, Mimecast, Barracuda,
// Cisco or Other SEGs on B2B, Gmail or Other (Legacy) on B2C): run the swap
// from commit B for such a client. The guard acts before anything is taken
// out. The worker's own stop (staleScriptBatchReason) cancels a swap batch
// that names such a campaign, but only once the swap has made its removals.

import { REPUSH_SOURCE } from "./bounce-recovery-source.mjs";
import { installRole } from "./bison-groups.mjs";
import { CAP_REASON } from "./campaign-cap.mjs";
import { isNurtureName } from "./campaign-cap-trim.mjs";
import { campaignKey, isLiveMain, normInstall, sidesOf } from "./campaign-refill.mjs";
import { NEW_LEAD_SOURCES, REFILL_SOURCE, SWAP_SOURCE } from "./cap-push-sources.mjs";
import { ELIGIBLE } from "./enrich/fit-push.mjs";
import { isNewOnlyName } from "./esp-bucket.mjs";
import { FINISHED_CAMPAIGN_STATUSES } from "./push-attach.mjs";
import { campaignsForLead, routeLead } from "./push-side.mjs";

export { NEW_LEAD_SOURCES, SWAP_SOURCE };

/** The switch's enrich_settings key. */
export const SWAP_SETTING_KEY = "campaign_swap";
export const SWAP_SETTINGS_SQL = `SELECT value FROM enrich_settings WHERE key = '${SWAP_SETTING_KEY}'`;
/** The switch's defaults (D4: 5,000 a campaign, 20,000 a UTC day). */
export const SWAP_DEFAULTS = Object.freeze({ max_per_campaign: 5_000, max_per_day: 20_000, new_days: 30, placed_days: 14 });
/** A contact put back into a campaign (backlog 'restored', or a refill or bounce-recovery put-back) this recently stays. */
export const RESTORED_DAYS = 30;
/** Push sources that put contacts back into a campaign they had left. */
export const PUT_BACK_SOURCES = Object.freeze([REFILL_SOURCE, REPUSH_SOURCE]);
/** A count above the last removal's expected count by more than this means Bison's count still trails it. */
export const TRAIL_SLACK = 100;
/** The walk gives up on a campaign after this many pages in a row with nothing that may go ("short"). */
export const IDLE_PAGES = 100;
/** ... and after this many pages in one run (a full 50K campaign at 15 a page). */
export const MAX_PAGES = 3_500;
/** After the walk, the live count is read up to this many times until it shows the removals. */
export const RECOUNT_TRIES = 3;
/** Campaign statuses the swap leaves alone: finished ones, and paused (its contacts read sending_paused: none may go). */
export const SWAP_SKIP_STATUSES = Object.freeze(new Set([...FINISHED_CAMPAIGN_STATUSES, "paused"]));

/** Why the swap keeps a contact pickVerdict let through (tallied in kept, so fixed phrases). */
export const KEEP = Object.freeze({
  notOurs: "not in our database",
  markedNew: "a new lead (marked new)",
  newSource: "a new lead (pushed by promotion or a swap)",
  enteredRecently: "a new lead (entered the database in the last 30 days)",
  nurture: "in a Nurture campaign",
  unknownCampaign: "in a campaign the install's list does not know",
  noSent: "no sent push of the client into this campaign",
  repush: "a bounce-recovery put-back",
  putBack: `put back in the last ${RESTORED_DAYS} days`,
  placed: "placed by a push in the last days",
  openRow: "already recorded as taken out",
});

const posInt = (v, d) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : d);

/**
 * The switch as the swap uses it. Off unless "enabled" is exactly true; a
 * leave_out that is there but not a list of tags turns it off too (the hard-
 * reset clients must never be swapped by a typo). The limits are whole numbers
 * of at least 1, else their defaults. Pure.
 *
 * @param {unknown} value
 * @returns {{ enabled: boolean, maxPerCampaign: number, maxPerDay: number, leaveOut: string[], newDays: number, placedDays: number, why: string | null }}
 */
export function swapSettings(value) {
  const v = value && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {};
  let why = null;
  let leaveOut = [];
  if (v.leave_out !== undefined && v.leave_out !== null) {
    if (Array.isArray(v.leave_out) && v.leave_out.every((t) => typeof t === "string" && t.trim())) {
      leaveOut = [...new Set(v.leave_out.map((t) => t.trim().toUpperCase()))].sort();
    } else {
      why = "leave_out is not a list of client tags";
    }
  }
  return {
    enabled: v.enabled === true && !why,
    maxPerCampaign: posInt(v.max_per_campaign, SWAP_DEFAULTS.max_per_campaign),
    maxPerDay: posInt(v.max_per_day, SWAP_DEFAULTS.max_per_day),
    leaveOut,
    newDays: posInt(v.new_days, SWAP_DEFAULTS.new_days),
    placedDays: posInt(v.placed_days, SWAP_DEFAULTS.placed_days),
    why,
  };
}

/** The switch, read. A database without enrich_settings is off. */
export async function readSwapSettings(db) {
  try {
    const { rows } = await db.query(SWAP_SETTINGS_SQL);
    return swapSettings(rows[0]?.value ?? null);
  } catch (e) {
    if (e?.code === "42P01") return swapSettings(null);
    throw e;
  }
}

/** How many contacts leave a campaign: its live count, what is on its way and what waits, over the cap. Pure. */
export const swapNeed = ({ total, inFlight, waiting, limit }) => Math.max(0, total + inFlight + waiting - limit);

/**
 * Does Bison's count still trail the last removal from this campaign? true
 * when the live total is above what the last removal should have left (its
 * count before, minus what it took out, plus what our pushes attached since)
 * by more than TRAIL_SLACK. Without an earlier removal: false. Pure.
 *
 * @param {{ total: number, last: { total_before?: number | null, removed?: number | null } | null, attachedSince: number }} p
 */
export function countTrailing({ total, last, attachedSince }) {
  if (!last || !(Number(last.removed) > 0) || !Number.isSafeInteger(Number(last.total_before))) return false;
  return total > Number(last.total_before) - Number(last.removed) + attachedSince + TRAIL_SLACK;
}

/**
 * Why a contact in a Nurture campaign, or in one the install's list does not
 * know, stays; null when neither. nameOf(id) is { name } for a campaign on the
 * install, null for one it does not know. Pure.
 *
 * @param {any} row  one row of Bison's campaign lead list (pickVerdict already let it through)
 * @param {string | number} campaignId
 * @param {(id: string) => { name?: string | null } | null | undefined} nameOf
 */
export function nurtureWhy(row, campaignId, nameOf) {
  for (const e of Array.isArray(row?.lead_campaign_data) ? row.lead_campaign_data : []) {
    const id = String(e?.campaign_id ?? "");
    if (id === String(campaignId)) continue;
    const c = nameOf(id);
    if (!c) return KEEP.unknownCampaign;
    if (isNurtureName(c.name)) return KEEP.nurture;
  }
  return null;
}

/**
 * Our records of a contact as OUR_RECORDS_SQL reads them (one row per Bison row
 * of the page), or undefined when the statement gave none.
 * @typedef {{ lead_id: string | null, marked_new: boolean, new_source: boolean, entered_recently: boolean, open_row: boolean,
 *             sent_here?: boolean, placed_recently?: boolean, repush?: boolean, put_back?: boolean }} OurRecord
 */

/** The new-lead part of the rules, shared by the trim (D9) and the swap. Pure. */
function newLeadWhy(ours) {
  if (ours.marked_new === true) return KEEP.markedNew;
  if (ours.new_source === true) return KEEP.newSource;
  if (ours.entered_recently === true) return KEEP.enteredRecently;
  return null;
}

/**
 * Why the swap keeps a contact pickVerdict let through, or null when it may
 * go. Fails closed: a record that is missing, or a flag that is not exactly
 * false, keeps the contact. Pure.
 *
 * @param {any} row
 * @param {{ ours: OurRecord | undefined, campaignId: string | number, nameOf: (id: string) => any }} p
 */
export function swapKeepWhy(row, { ours, campaignId, nameOf }) {
  if (!ours || !ours.lead_id) return KEEP.notOurs;
  const isNew = newLeadWhy(ours);
  if (isNew) return isNew;
  const nurture = nurtureWhy(row, campaignId, nameOf);
  if (nurture) return nurture;
  if (ours.sent_here !== true) return KEEP.noSent;
  if (ours.repush !== false) return KEEP.repush;
  if (ours.put_back !== false) return KEEP.putBack;
  if (ours.placed_recently !== false) return KEEP.placed;
  if (ours.open_row !== false) return KEEP.openRow;
  return null;
}

/**
 * Why the trim keeps a contact pickVerdict let through (D9: never a new lead,
 * never a Nurture member), or null. A contact we don't hold is not one of our
 * new leads (every new lead is pushed from our database), so the trim may take
 * it, as it always could. Pure.
 *
 * @param {any} row
 * @param {{ ours: OurRecord | undefined, campaignId: string | number, nameOf: (id: string) => any }} p
 */
export function trimKeepWhy(row, { ours, campaignId, nameOf }) {
  if (ours?.lead_id) {
    const isNew = newLeadWhy(ours);
    if (isNew) return isNew;
  }
  if (ours?.open_row === true) return KEEP.openRow;
  return nurtureWhy(row, campaignId, nameOf);
}

/** An install's fixed side ("b2b" / "b2c") from its bare domain, else null: what the worker gives routeLead. */
const installSideOf = (install) => installRole(install)?.side ?? null;

/**
 * The campaigns (as campaignKey) one lead of an open push will go to: its
 * item's target_campaigns once the worker decided them, else the worker's own
 * rule (scripts/push-worker.mjs): the batch's campaigns on the lead's side
 * (campaignsForLead: a freemail address is B2C), narrowed by the worker's
 * routing reader (routeLead, scripts/lib/push-side.mjs). A batch with no
 * bucket sends the lead to every one of them; a batch queued before commit B
 * to those of its ESP bucket, by today's rule; a batch with routing stamps to
 * those whose covers hold its bucket; and a batch that names the per-provider
 * campaigns without stamps, by the covers their names give. A batch the
 * worker would refuse goes nowhere. Pure.
 *
 * @param {{ batchCampaigns: any, targetCampaigns: any, email: string | null, esp: string | null, tag: string | null,
 *           freemail: Set<string>, instanceSide: Map<string, string> }} p
 * @returns {string[]}
 */
export function inFlightTargets({ batchCampaigns, targetCampaigns, email, esp, tag, freemail, instanceSide }) {
  if (Array.isArray(targetCampaigns) && targetCampaigns.length) {
    return [...new Set(targetCampaigns.filter((t) => t && t.id != null).map((t) => campaignKey(t.instance_url, t.id)))];
  }
  const all = Array.isArray(batchCampaigns) ? batchCampaigns.filter((c) => c && typeof c === "object") : [];
  if (!email || !all.length) return [];
  const call = campaignsForLead({ campaigns: all, email, clientTag: tag, freemailDomains: freemail, instanceSide });
  if (call.refuse) return [];
  const { targets } = routeLead({
    campaigns: all, sideTargets: call.targets, esp, email, clientTag: tag, instanceSide, addressSide: call.side, installSideOf,
  });
  return [...new Set(targets.map((c) => campaignKey(c.instance_url, c.id)))];
}

/**
 * Why the swap leaves a client alone in commit A of TASK-5B Step 2, or null.
 * It does when one of the client's live main campaigns on its installs
 * (isLiveMain: "TAG: …", not Nurture, not finished or archived; paused
 * counts) is named for the per-provider routing: isNewOnlyName read on that
 * install's side, so Proofpoint, Mimecast, Barracuda, Cisco or Other SEGs on
 * B2B, and Gmail or Other (Legacy) on B2C. This swap picks each lead's
 * campaign by today's buckets and queues batches with no routing stamp, so
 * next to such a campaign it could put a lead into the wrong one; and the
 * worker cancels a script batch that names one only after the swap has taken
 * contacts out of Bison. Commit B's swap routes per contact and drops this
 * guard. Pure.
 *
 * @param {any[]} campaigns  the client's campaigns read from Bison, each with instance_url
 * @param {{ tag: string, b2b?: string | null, b2c?: string | null }} client
 * @returns {string | null}
 */
export function newSetWhy(campaigns, { tag, b2b, b2c }) {
  const sides = sidesOf({ b2b, b2c });
  const named = (Array.isArray(campaigns) ? campaigns : []).filter((c) => {
    const side = sides.get(normInstall(c?.instance_url));
    return side !== undefined && isLiveMain(c, tag) && isNewOnlyName(c.name, side);
  }).sort((a, b) => normInstall(a.instance_url).localeCompare(normInstall(b.instance_url)) || Number(a.id) - Number(b.id));
  if (!named.length) return null;
  const shown = named.slice(0, 3).map((c) => `#${c.id} "${String(c.name).trim()}"`).join(", ");
  const more = named.length > 3 ? ` and ${named.length - 3} more` : "";
  return `${tag} has ${named.length === 1 ? "a campaign" : `${named.length} campaigns`} named for the per-provider routing ` +
         `(${shown}${more}), which this swap cannot route: run the swap from commit B`;
}

/**
 * What a swap batch did, once it is finished (complete, cancelled or errored)
 * and nothing of it is mid-push: { placed, heldAgain, refused }, else null.
 * Held at the cap again, or left by a cancel or an error (an item still
 * pending, an id never gathered): waits again. Left out by a finished gather,
 * or skipped for any other reason: refused. Pure.
 *
 * @param {{ status: string, selected: number, items: number, sent: number, held: number, pending: number, pushing: number }} b
 */
export function batchOutcome(b) {
  if (!["complete", "cancelled", "error"].includes(b.status) || b.pushing > 0) return null;
  if (b.status === "complete" && b.pending > 0) return null;
  const ungathered = Math.max(0, b.selected - b.items);
  const heldAgain = b.held + (b.status === "complete" ? 0 : ungathered + b.pending);
  return { placed: b.sent, heldAgain, refused: Math.max(0, b.selected - b.sent - heldAgain) };
}

/** The push options of a swap batch: forced, new leads only, never a lead already sent to the client. */
export function swapPushOptions({ runId, trimId }) {
  return {
    includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false,
    source: SWAP_SOURCE, kind: "new", run: runId, trim_id: trimId, force: true, skipAlreadySent: true,
  };
}

/** The push options of the swap undo's put-backs: the refill's put-back shape (no skipAlreadySent: they were sent before). */
export function undoPushOptions({ runId }) {
  return {
    includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false,
    source: REFILL_SOURCE, kind: "putback", swap_undo: runId, force: true,
  };
}

// ── Statements ───────────────────────────────────────────────────────────────

const NORM_INSTALL_SQL = (col) => `lower(regexp_replace(regexp_replace(coalesce(${col}, ''), '^https?://', ''), '/.*$', ''))`;
const CAMPAIGNS_OF = (col) => `jsonb_array_elements(CASE WHEN jsonb_typeof(${col}) = 'array' THEN ${col} ELSE '[]'::jsonb END)`;

/**
 * A client's new leads held at the cap whose hold is still current, read batch
 * by batch (one index probe per batch on idx_push_items_claim, never a plain
 * join of push_batches and push_items), oldest hold first, with the base gate.
 * $1 tag, $2 CAP_REASON, $3 NEW_LEAD_SOURCES.
 */
export const WAITING_NEW_SQL =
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
   SELECT h.lead_id::text AS lead_id, h.batch_id::text AS batch_id, h.target_campaigns, h.error, h.created_at, h.origin, h.src,
          l.email, l.esp
     FROM h JOIN leads l ON l.id = h.lead_id
    WHERE (h.origin = 'new' OR h.src = ANY ($3::text[])) AND ${ELIGIBLE}
      AND NOT EXISTS (
            SELECT 1 FROM push_items i2 JOIN push_batches b2 ON b2.id = i2.batch_id
             WHERE i2.lead_id = h.lead_id AND b2.client_tag = $1 AND b2.id <> h.batch_id AND b2.created_at >= h.created_at
               AND NOT (coalesce(b2.push_options->>'source', '') = '${SWAP_SOURCE}' AND i2.status = 'skipped' AND i2.error = 'batch cancelled'))
    ORDER BY h.created_at, h.lead_id`;

/**
 * Every lead of a client's open pushes, with the batch's source and campaigns
 * and, for a gathered one, its item's targets: what is on its way. $1 tag.
 */
export const OPEN_LEADS_SQL =
  `SELECT b.id::text AS batch_id, b.status, coalesce(b.push_options->>'source', '') AS src, b.campaigns,
          x.lead_id::text AS lead_id, x.target_campaigns, l.email, l.esp
     FROM push_batches b
     CROSS JOIN LATERAL (
       SELECT p.lead_id, p.target_campaigns FROM push_items p
        WHERE b.status = 'processing' AND p.batch_id = b.id AND p.status IN ('pending', 'pushing')
       UNION ALL
       SELECT u.lead_id, NULL::jsonb FROM unnest(CASE WHEN b.status <> 'processing' THEN b.selected_ids END) AS u(lead_id)
     ) x
     LEFT JOIN leads l ON l.id = x.lead_id
    WHERE b.client_tag = $1 AND b.status IN ('pending', 'scoring', 'gathering', 'processing')`;

/**
 * The campaigns an open push of any kind but a new-lead push names (any
 * client's, or none): busy for the swap. $1 NEW_LEAD_SOURCES.
 */
export const BUSY_SQL =
  `SELECT DISTINCT ${NORM_INSTALL_SQL("c->>'instance_url'")} AS install, c->>'id' AS campaign_id
     FROM push_batches b CROSS JOIN LATERAL ${CAMPAIGNS_OF("b.campaigns")} c
    WHERE b.status IN ('pending', 'scoring', 'gathering', 'processing')
      AND NOT (coalesce(b.push_options->>'source', '') = ANY ($1::text[]))`;

/** Is one campaign busy? $1 NEW_LEAD_SOURCES, $2 install, $3 campaign id. */
export const BUSY_ONE_SQL = `SELECT EXISTS (SELECT 1 FROM (${BUSY_SQL}) x WHERE x.install = $2 AND x.campaign_id = $3) AS busy`;

/**
 * Our records of the contacts on one page of Bison's campaign lead list, one
 * row per contact (k = its place in $1), index-backed: leads by address
 * (leads_email_key), push items by lead (idx_push_items_lead) and their
 * batches by key, lead_history by lead. The trim's form (swap false) reads only
 * what its rules need.
 *   trim: $1 addresses (lower case), $2 Bison ids, $3 tag, $4 NEW_LEAD_SOURCES, $5 new_days, $6 install, $7 campaign id
 *   swap: the same, then $8 placed_days, $9 RESTORED_DAYS, $10 PUT_BACK_SOURCES
 *
 * @param {{ swap?: boolean }} [opts]
 */
export function ourRecordsSql({ swap = false } = {}) {
  const items = (extra) =>
    `EXISTS (SELECT 1 FROM push_items p JOIN push_batches b ON b.id = p.batch_id WHERE p.lead_id = l.id AND ${extra})`;
  const namesC = `EXISTS (SELECT 1 FROM ${CAMPAIGNS_OF("b.campaigns")} c WHERE c->>'id' = $7 AND ${NORM_INSTALL_SQL("c->>'instance_url'")} = $6)`;
  return `SELECT x.k::int AS k, l.id::text AS lead_id,
       coalesce(${items(`b.client_tag = $3 AND p.origin = 'new'`)}, false) AS marked_new,
       coalesce(${items(`b.client_tag = $3 AND coalesce(b.push_options->>'source', '') = ANY ($4::text[])`)}, false) AS new_source,
       coalesce(lower(btrim(coalesce(l.source, ''))) <> 'email bison'
         AND (SELECT min(h.created_at) FROM lead_history h WHERE h.lead_id = l.id AND h.event_type = 'created') >= now() - make_interval(days => $5::int),
         false) AS entered_recently,
       EXISTS (SELECT 1 FROM campaign_cap_backlog k
                WHERE k.instance_url = $6 AND k.campaign_id = $7 AND k.bison_lead_id = x.bid AND k.status IN ('removing', 'waiting', 'queued')) AS open_row${swap ? `,
       coalesce(${items(`b.client_tag = $3 AND p.status = 'sent' AND $7 = ANY (p.attached_ids) AND ${namesC}`)}, false) AS sent_here,
       coalesce(${items(`p.status = 'sent' AND $7 = ANY (p.attached_ids) AND b.created_at > now() - make_interval(days => $8::int)`)}, false) AS placed_recently,
       coalesce(EXISTS (SELECT 1 FROM bounce_recovery_repush r
                         WHERE r.lead_id = l.id AND r.client_tag = $3 AND r.status IN ('queued', 'placed') AND r.undone_at IS NULL), false) AS repush,
       (EXISTS (SELECT 1 FROM campaign_cap_backlog k
                 WHERE k.instance_url = $6 AND k.campaign_id = $7 AND k.bison_lead_id = x.bid AND k.status = 'restored'
                   AND k.restored_at > now() - make_interval(days => $9::int))
        OR coalesce(${items(`b.client_tag = $3 AND p.status = 'sent' AND $7 = ANY (p.attached_ids)
                   AND coalesce(b.push_options->>'source', '') = ANY ($10::text[]) AND b.created_at > now() - make_interval(days => $9::int)`)}, false)) AS put_back` : ""}
  FROM unnest($1::text[], $2::bigint[]) WITH ORDINALITY AS x(email, bid, k)
  LEFT JOIN leads l ON l.email = x.email`;
}

/** The last removal from a campaign by the trim or the swap (another run): count trailing. $1 install, $2 campaign id, $3 this run. */
export const LAST_REMOVAL_SQL =
  `SELECT t.total_before, t.removed, coalesce(t.started_at, t.updated_at) AS at
     FROM campaign_cap_trims t
    WHERE t.instance_url = $1 AND t.campaign_id = $2 AND t.removed > 0 AND t.total_before IS NOT NULL AND t.run_id <> $3
    ORDER BY coalesce(t.started_at, t.updated_at) DESC LIMIT 1`;

/**
 * What a client's pushes attached to a campaign since a time (sent items with
 * it attached, in batches naming it on its install), batch by batch.
 * $1 tag, $2 since, $3 campaign id, $4 install.
 */
export const ATTACHED_SINCE_SQL =
  `SELECT coalesce(sum(x.n), 0)::int AS n
     FROM push_batches b
     CROSS JOIN LATERAL (SELECT count(*) AS n FROM push_items p
                          WHERE p.batch_id = b.id AND p.status = 'sent' AND $3 = ANY (p.attached_ids)) x
    WHERE b.client_tag = $1 AND b.created_at >= $2
      AND EXISTS (SELECT 1 FROM ${CAMPAIGNS_OF("b.campaigns")} c WHERE c->>'id' = $3 AND ${NORM_INSTALL_SQL("c->>'instance_url'")} = $4)`;

/** Worked by the trim or the swap in the last minutes (another run). $1 install, $2 campaign id, $3 minutes, $4 this run. */
export const RECENT_WORK_SQL =
  `SELECT EXISTS (SELECT 1 FROM campaign_cap_trims
                   WHERE instance_url = $1 AND campaign_id = $2 AND updated_at > now() - make_interval(mins => $3::int)
                     AND (status = 'running' OR removed > 0) AND run_id <> $4) AS recent`;

/** Removals by swaps from campaigns first worked this UTC day (the daily limit), from their campaign rows. */
export const REMOVED_TODAY_SQL =
  `SELECT coalesce(sum(t.removed), 0)::int AS n
     FROM campaign_cap_trim_runs r JOIN campaign_cap_trims t ON t.run_id = r.id
    WHERE r.kind = 'swap' AND coalesce(t.started_at, t.updated_at) >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

/** A swap batch's numbers, to settle it. $1 batch ids, $2 CAP_REASON. */
export const SWAP_BATCHES_SQL =
  `SELECT b.id::text AS id, b.status, coalesce(cardinality(b.selected_ids), 0)::int AS selected,
          count(i.lead_id)::int AS items,
          count(*) FILTER (WHERE i.status = 'sent')::int AS sent,
          count(*) FILTER (WHERE i.status = 'skipped' AND (strpos(coalesce(i.error, ''), $2) > 0 OR i.error = 'batch cancelled'))::int AS held,
          count(*) FILTER (WHERE i.status = 'pending')::int AS pending,
          count(*) FILTER (WHERE i.status = 'pushing')::int AS pushing
     FROM push_batches b LEFT JOIN push_items i ON i.batch_id = b.id
    WHERE b.id = ANY ($1::uuid[])
    GROUP BY b.id, b.status, b.selected_ids`;

export { CAP_REASON, normInstall };
