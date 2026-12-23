// Bounce recovery, the put-back: the rules and the statements behind
// scripts/bounce-recovery-repush.mjs (see its head for a run), kept here so
// scripts/test-bounce-recovery-repush.mjs checks them one by one.
//
// After scripts/bounce-recovery-bison.mjs clears Bison's "bounced" mark on a
// contact (bounce_recovery_bison, outcome 'reset'), it may be loaded into
// campaigns again, but no push brings it back to its own client: pushes leave
// out leads already sent for the client. This step queues ordinary
// selected-ids push batches (one campaign each, as the refill's put-backs)
// that send each such contact into ITS client's other open campaign of the
// same kind on the install where it bounced, never into the campaign it
// bounced in ("X"):
//   - one batch per client and target campaign, naming only that campaign
//     with its side, its bucket (the campaign's role) and its routing stamp
//     { v: 2, side, covers }: the lead buckets it takes among the client's
//     campaigns on the install (TASK-5B Step 2, the per-provider routing).
//     No skipAlreadySent; push_options.source REPUSH_SOURCE and
//     push_options.routing 2 (the push worker's stale-script stop leaves a
//     batch with that mark alone). X is never a target and never named, and
//     the worker attaches a contact only to a campaign the batch names whose
//     covers hold the contact's bucket;
//   - the push worker runs the batches unchanged and still checks every lead
//     (the client's rules, never-contact, ReplyRouter's lists, the cap).
//
// The owner's rules (2026-12-12), and the checks before a contact goes back:
//   client    X's name tag ("TAG: …", read live from the install's campaign
//             list), else the client of our pushes that named X; both and
//             different, or two in our pushes: unclear; neither: unknown
//             (skipped). The tag goes on the batch exactly as stored.
//   install   one of the client's saved installs, and the address side
//             (freemail = B2C) must be that install's side (else skipped).
//   once      one entry per (client, lead) across installs.
//   target    by the per-provider routing (TASK-5B Step 2). The contact's
//             bucket is its ESP's on a B2B install and its address domain's
//             on a B2C one (espBucket, on the install's side). S is the
//             client's main campaigns on the install ("TAG: …", not Nurture,
//             not finished: paused, launching and unknown count) whose name
//             names a bucket on that side (a bespoke one never does), X
//             included. Of S, the campaigns that take the contact's bucket
//             by the receivers rule (its exact campaigns, else the old
//             catch-all that covers it), minus X, the one whose Bison status
//             is Active or Draft is the target. None, or two or more: the
//             contact waits. So a contact whose own campaign exists but
//             cannot take it (it bounced there, or it is paused under the
//             SEG hold) waits, and never falls through to an open catch-all.
//   skipped   no lead row; the push's base gate fails; never-contact; 'out' on
//             any install; bounced again after the reset; the client's
//             keep-out list (client_keep_out scope 'client', migration 173;
//             one kept out of the target campaign only waits); ReplyRouter's
//             lists for the client; a person removed it as a bad fit; replied or
//             interested anywhere (our copies or the live read); the client
//             already emailed it from another campaign (live on this install,
//             our copy elsewhere); in sequence in the client's own campaign;
//             Bison says bounced, unsubscribed or inactive, or another
//             address.
//   waiting   the client can't receive leads now (fn_client_receive_block);
//             its ReplyRouter hard reset is running; already on its way in
//             another push for the client; the target is full (the cap limit
//             minus Bison's count, what is on its way and repush_keep_free) or
//             still being gathered; the question variable not written yet;
//             the live read failed or could not confirm (fails closed).
// The live read (GET /api/leads/{id} on the install, one per contact) comes
// last, only for contacts with a target and room.
//
// Settle (start of every run): a contact whose push item was sent is placed,
// once a read-back finds it in the target (2 per batch, all of them when one
// is missing; read 10 minutes after the batch finished, as Bison adds to an
// active campaign in the background); held at the cap or a cancelled push:
// waiting again; refused by the push: dropped with its reason.

import { liveCheck } from "./bison/fit-removal.mjs";
import { installRole } from "./bison-groups.mjs";
import { REPUSH_SOURCE } from "./bounce-recovery-source.mjs";
import { CAP_REASON } from "./campaign-cap.mjs";
import { overflowWinner, rowFacts } from "./campaign-overflow.mjs";
import {
  IN_FLIGHT_SQL, TARGET_MARKET_COLUMNS, batchCampaign, campaignKey, chunks, insertBatchSql, isLiveMain, normInstall, roomOf, sidesOf,
} from "./campaign-refill.mjs";
import { ELIGIBLE } from "./enrich/fit-push.mjs";
import { bucketLabel, espBucket, receivers, routingPlan, suggestBucketFromName } from "./esp-bucket.mjs";
import { FINISHED_CAMPAIGN_STATUSES, campaignTag, inCampaign, verifyForced } from "./push-attach.mjs";
import { copyTag } from "./questions/names.mjs";

export { REPUSH_SOURCE };
/** worker_locks key: one put-back run (or undo) at a time. */
export const REPUSH_LEASE_KEY = "bounce-recovery-repush";
/** push_options.kind of the batches. */
export const REPUSH_KIND = "repush";
/** The most contacts one run may read live and queue. */
export const REPUSH_MAX = 20_000;
/** bison_campaign_removals.reason of the undo's rows. */
export const REMOVAL_REASON = "bounce_repush";
/** Bison campaign statuses that count as open (client decision 2026-09-29). isLiveMain also lets paused, launching and unknown through. */
export const OPEN_STATUSES = Object.freeze(new Set(["active", "draft"]));
/** Contact statuses in Bison that never go back. */
export const BAD_LEAD_STATUSES = Object.freeze(new Set(["bounced", "unsubscribed", "inactive"]));
/** Minutes after a batch finished before its contacts are read back (Bison adds to an active campaign in the background). */
export const SETTLE_AFTER_MIN = 10;
/** Minutes after the last item of an undone run's batches finished before removals are queued. */
export const UNDO_AFTER_MIN = 10;
/** Contacts read back per batch (all of them when one is missing). */
export const READ_BACK_SAMPLE = 2;
/** bounce_recovery_repush.why length. */
export const WHY_MAX = 300;
/** Batch statuses a cancel may still flip (the Exports page's cancel route). */
export const CANCELLABLE = Object.freeze(["pending", "gathering", "processing", "scoring"]);

const lower = (v) => String(v ?? "").trim().toLowerCase();
const upper = (v) => String(v ?? "").trim().toUpperCase();
const isCount = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const ids = (list) => [...list].map(Number).sort((a, b) => a - b).map((i) => `#${i}`).join(", ");

/** A reason cut to the log's length. */
export const clip = (s, n = WHY_MAX) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** A decision: { status, key, why }. key is the short phrase counted in the run's tallies. */
const decide = (status, key, why = key) => ({ status, key, why: clip(why) });
export const skip = (key, why) => decide("skipped", key, why);
export const wait = (key, why) => decide("waiting", key, why);

// ── Pure rules ────────────────────────────────────────────────────────────────

/**
 * Which client a campaign on an install belongs to: its name's tag (from the
 * install's live campaign list), else the client of our own pushes that named
 * it; both and different, or two clients in our pushes, is unclear; neither is
 * unknown. Pure.
 *
 * @param {{ install: string, campaignId: string | number, byKey: Map<string, any>, history: Map<string, Set<string>>,
 *           clients: Map<string, { tag: string, b2b_instance?: string | null, b2c_instance?: string | null, block?: string | null }> }} p
 * @returns {{ tag: string, client: any, via: "name" | "history" } | { why: string, key: string }}
 */
export function clientOf({ install, campaignId, byKey, history, clients }) {
  const k = campaignKey(install, campaignId);
  const live = byKey.get(k);
  const nameTag = live ? campaignTag(live.name) : null;
  const hist = [...(history.get(k) ?? [])].sort();
  if (hist.length > 1) return { key: "client unclear", why: `client unclear: our pushes named #${campaignId} for ${hist.join(" and ")}` };
  if (nameTag && hist.length === 1 && hist[0] !== nameTag) {
    return { key: "client unclear", why: `client unclear: #${campaignId} is named for ${nameTag}, our pushes sent it ${hist[0]}` };
  }
  const tag = nameTag ?? hist[0] ?? null;
  if (!tag) {
    return {
      key: "client unknown",
      why: live ? `client unknown: #${campaignId}'s name names no client` : `client unknown: #${campaignId} is not in the install's campaign list and no push of ours named it`,
    };
  }
  const client = clients.get(tag);
  if (!client) return { key: "client unknown", why: `client unknown: no client ${tag}` };
  return { tag: client.tag, client, via: nameTag ? "name" : "history" };
}

/**
 * The install rules: the install must be one of the client's saved installs,
 * and the address side (freemail = B2C) must be that install's side. Pure.
 *
 * @param {{ install: string, client: { tag: string, b2b_instance?: string | null, b2c_instance?: string | null }, freemail: boolean }} p
 * @returns {{ side: "b2b" | "b2c" } | { why: string, key: string }}
 */
export function installRuleOf({ install, client, freemail }) {
  const dom = normInstall(install);
  const side = sidesOf({ b2b: client.b2b_instance, b2c: client.b2c_instance }).get(dom);
  if (!side) return { key: "not one of the client's saved installs", why: `the install is not one of ${client.tag}'s saved installs` };
  const fixed = installRole(dom)?.side;
  if (fixed && fixed !== side) {
    return { key: "saved installs name the install for the other side", why: `${client.tag}'s saved installs name this ${fixed.toUpperCase()} install as ${side.toUpperCase()}` };
  }
  const address = freemail ? "b2c" : "b2b";
  if (address !== side) return { key: "address side is not the install's side", why: `a ${address.toUpperCase()} address on ${client.tag}'s ${side.toUpperCase()} install` };
  return { side };
}

/** One of the client's main campaigns that counts as open: "TAG: …", not Nurture, Active or Draft in Bison. */
export function isOpenMain(c, tag) {
  return isLiveMain(c, tag) && OPEN_STATUSES.has(lower(c?.status));
}

/**
 * The set S a contact's target is chosen from, on one install: the client's
 * main campaigns there ("TAG: …", not Nurture) that are not finished
 * (isLiveMain: paused, launching and unknown count) and whose name names a
 * bucket on the install's side (suggestBucketFromName: a bespoke campaign
 * never qualifies). The campaign the contact bounced in is not left out.
 * Pure.
 *
 * @param {{ install: string, tag: string, side: string, campaigns: any[] }} p
 * @returns {any[]} the caller's campaign objects, in their order
 */
export function repushSet({ install, tag, side, campaigns }) {
  const dom = normInstall(install);
  return (campaigns ?? []).filter((c) => normInstall(c?.instance_url) === dom && isLiveMain(c, tag)
    && suggestBucketFromName(c.name, side) !== null);
}

/**
 * The campaign a contact goes back into, with the stamp of its batch (the
 * per-provider routing, TASK-5B Step 2):
 *   1. S is repushSet: the client's live main campaigns on the install whose
 *      name names a bucket on `side`, the one it bounced in (X) included;
 *   2. R is the campaigns of S that take the contact's bucket by the
 *      receivers rule: its exact campaigns, else the old catch-all that
 *      covers it (seg on B2B for the gateway buckets, default on B2C for
 *      gmail and other);
 *   3. the candidates are R without X, and the target is the single one that
 *      is Active or Draft in Bison (OPEN_STATUSES). None: the contact waits
 *      ("no other open campaign of its kind", naming any candidate that is
 *      not open); two or more: it waits ("two campaigns could take it").
 * As R is worked out with X and the paused campaigns in S, a contact whose
 * own campaign exists but cannot take it now (it bounced there, or it is
 * paused under the SEG hold) waits: it never falls through to an open
 * catch-all. The target comes with its role and its covers over S (the lead
 * buckets it takes there), which its batch is stamped with (repushCampaign).
 * A campaign's role comes from its name only. With `overflow` (the overflow
 * rule on for the client, overflowFor of scripts/lib/campaign-overflow.mjs),
 * two or more open candidates are no tie: the one overflowWinner picks by
 * their Bison rows (under the cap's limit, else the newest) is the target,
 * with overflow = its why; one it cannot decide waits as above, its why
 * saying so. Pure.
 *
 * @param {{ install: string, tag: string, bounced: string | number, bucket: string, side: string, campaigns: any[],
 *           overflow?: { limit: number } | null }} p
 *   bucket  the contact's lead bucket on `side` (bucketOf)
 *   side    the install's side, "b2b" or "b2c" (installRuleOf's); any other value reads as B2B
 * @returns {{ campaign: any, role: string, covers: string[], overflow?: string } | { why: string, key: string }}
 */
export function targetFor({ install, tag, bounced, bucket, side, campaigns, overflow = null }) {
  const set = repushSet({ install, tag, side, campaigns });
  // Copies with the name only: the role comes from the name, never from a field the campaign list carries.
  const copies = set.map((c) => ({ name: c.name }));
  const at = new Map(copies.map((x, i) => [x, i]));
  const candidates = receivers(copies, bucket, side).map((x) => at.get(x)).filter((i) => String(set[i].id) !== String(bounced));
  const open = candidates.filter((i) => isOpenMain(set[i], tag));
  if (open.length === 1) {
    const { role, covers } = routingPlan(copies, side).entries[open[0]];
    return { campaign: set[open[0]], role, covers: [...covers] };
  }
  if (open.length > 1 && overflow) {
    const r = overflowWinner(open.map((i) => rowFacts(set[i])), overflow.limit);
    if (r.winner !== null) {
      const { role, covers } = routingPlan(copies, side).entries[open[r.winner]];
      return { campaign: set[open[r.winner]], role, covers: [...covers], overflow: r.why };
    }
    return { key: "two campaigns could take it", why: `two campaigns could take it (${ids(open.map((i) => set[i].id))}) (the overflow rule could not decide: ${r.why})` };
  }
  if (open.length > 1) return { key: "two campaigns could take it", why: `two campaigns could take it (${ids(open.map((i) => set[i].id))})` };
  const shut = candidates.map((i) => set[i]).sort((a, b) => Number(a.id) - Number(b.id)).map((c) => `#${c.id} ${lower(c.status) || "no status"}`);
  return {
    key: "no other open campaign of its kind",
    why: `no other open ${tag} campaign of its kind (${bucketLabel(bucket, side)}) on this install${shut.length ? ` (${shut.join(", ")})` : ""}`,
  };
}

/**
 * Whose campaign is #id on this install: "client" (its name names the client,
 * or our pushes named it for the client), "other" (another client's, by name
 * or our pushes), or "unknown" (neither shows it). Pure.
 *
 * @param {{ install: string, campaignId: string | number, tag: string, byKey: Map<string, any>, history: Map<string, Set<string>> }} p
 */
export function ownerOf({ install, campaignId, tag, byKey, history }) {
  const k = campaignKey(install, campaignId);
  const nameTag = byKey.has(k) ? campaignTag(byKey.get(k).name) : null;
  const hist = history.get(k) ?? new Set();
  const t = upper(tag);
  if (nameTag === t || hist.has(t)) return "client";
  if (nameTag || hist.size) return "other";
  return "unknown";
}

/**
 * The campaign entries of one Bison contact (lead_campaign_data) against the
 * owner's rule: the client must not have emailed it from any campaign but X,
 * nor have it in sequence in a campaign of its own that can still send. An
 * entry the data can't place (no emails-sent count on the client's campaign,
 * or a campaign no one can name that emailed it) fails closed: the contact
 * waits. null when nothing stands in the way. Pure.
 *
 * @param {{ entries: any[], install: string, tag: string, bounced?: string | number | null, byKey: Map<string, any>,
 *           history: Map<string, Set<string>>, where?: string }} p
 * @returns {null | { status: "skipped" | "waiting", key: string, why: string }}
 */
export function clientEntriesVerdict({ entries, install, tag, bounced = null, byKey, history, where = "" }) {
  const at = where ? ` ${where}` : "";
  for (const e of entries ?? []) {
    if (!e || typeof e !== "object") return wait("cannot confirm the client has not emailed it", `cannot confirm the client has not emailed it: a campaign entry is not an object${at}`);
    const id = String(e.campaign_id ?? "");
    if (!/^\d+$/.test(id)) return wait("cannot confirm the client has not emailed it", `cannot confirm the client has not emailed it: an entry has no campaign id${at}`);
    if (bounced != null && id === String(bounced)) continue;
    const owner = ownerOf({ install, campaignId: id, tag, byKey, history });
    if (owner === "other") continue;
    const sent = e.emails_sent;
    if (owner === "unknown") {
      if (sent === 0) continue;
      return wait("cannot tell whose campaign emailed it", `cannot tell whose campaign #${id} is${at}, and it ${isCount(sent) ? "emailed this contact" : "has no emails-sent count"}`);
    }
    if (!isCount(sent)) return wait("cannot confirm the client has not emailed it", `cannot confirm the client has not emailed it: #${id} has no emails-sent count${at}`);
    if (sent > 0) return skip("the client already emailed it from another campaign", `${tag} already emailed it from #${id}${at}`);
    const c = byKey.get(campaignKey(install, id));
    if (lower(e.status) === "in_sequence" && !FINISHED_CAMPAIGN_STATUSES.has(lower(c?.status))) {
      return skip("in sequence in the client's own campaign", `already in sequence in ${tag}'s campaign #${id}${at}`);
    }
  }
  return null;
}

/**
 * What our copies of Bison (bison_leads, by address, every install) say:
 * replied or interested anywhere (skipped), and on installs other than the
 * one it bounced on, the client's campaigns (clientEntriesVerdict). null when
 * nothing stands in the way. Pure.
 *
 * @param {{ copies: any[], install: string, tag: string, byKey: Map<string, any>, history: Map<string, Set<string>> }} p
 */
export function copyVerdict({ copies, install, tag, byKey, history }) {
  const dom = normInstall(install);
  for (const r of copies ?? []) {
    const entries = Array.isArray(r?.campaigns) ? r.campaigns : [];
    if ((Number(r?.replies) || 0) > 0 || entries.some((e) => (Number(e?.replies) || 0) > 0)) {
      return skip("replied or interested", `replied (our copy of ${normInstall(r.instance_url)})`);
    }
    if (entries.some((e) => e?.interested === true)) return skip("replied or interested", `interested (our copy of ${normInstall(r.instance_url)})`);
  }
  for (const r of copies ?? []) {
    const inst = normInstall(r?.instance_url);
    if (!inst || inst === dom) continue; // the live read covers the install it bounced on
    if (r.campaigns != null && !Array.isArray(r.campaigns)) {
      return wait("cannot confirm the client has not emailed it", `cannot confirm the client has not emailed it: our copy of ${inst} has no campaign list`);
    }
    const v = clientEntriesVerdict({ entries: r.campaigns ?? [], install: inst, tag, byKey, history, where: `on ${inst} (our copy)` });
    if (v) return v;
  }
  return null;
}

/**
 * The live read of the contact on the install it bounced on (GET
 * /api/leads/{id}), against every rule Bison's answer can settle. Fails
 * closed. { status: "queue" } when it may go back into the target; else a
 * skip or a wait. Pure.
 *
 * @param {{ http: number, json: any, email: string, install: string, tag: string, bounced: string | number,
 *           targetId: string | number, byKey: Map<string, any>, history: Map<string, Set<string>> }} p
 */
export function liveVerdict({ http, json, email, install, tag, bounced, targetId, byKey, history }) {
  if (http === 404) return skip("Bison has no such contact now");
  const L = json && typeof json === "object" && json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : null;
  if (http !== 200 || !L) return wait("the live read failed", `the live read failed (http ${http || "no answer"})`);
  if (lower(L.email) !== lower(email)) return skip("the Bison contact is another address");
  const status = lower(L.status);
  if (BAD_LEAD_STATUSES.has(status)) return skip(`Bison: the contact is ${status}`);
  const reply = liveCheck(L, null);
  if (!reply.remove) {
    return reply.confirmed
      ? skip("replied or interested", `${reply.why} (live)`)
      : wait("the live read could not confirm no reply", `${reply.why} (live)`);
  }
  const v = clientEntriesVerdict({ entries: L.lead_campaign_data, install, tag, bounced, byKey, history });
  if (v) return v;
  if (inCampaign(L, targetId)) {
    const e = L.lead_campaign_data.find((x) => String(x?.campaign_id) === String(targetId));
    return wait("it already has a row in the target", `it already has a row in the target #${targetId} (${lower(e?.status) || "no status"})`);
  }
  return { status: "queue", key: "queue", why: null };
}

/**
 * Where a queued contact stands by its batch and its push item (the refill's
 * queuedOutcome, with the item first: a sent item is in the target whatever
 * happened to the batch after). { status: 'placed' | 'waiting' | 'dropped',
 * why } or { status: null } while the push is not done with it. 'placed' is
 * confirmed by the read-back. Pure.
 *
 * @param {{ batchStatus: string | null, item: { status: string, error?: string | null } | null }} p
 */
export function settleOutcome({ batchStatus, item }) {
  const open = batchStatus === "pending" || batchStatus === "scoring" || batchStatus === "gathering" || batchStatus === "processing";
  if (item?.status === "sent") return { status: "placed", why: null };
  if (item && (item.status === "pending" || item.status === "pushing")) {
    return open || batchStatus === "cancelled" ? { status: null, why: null } : { status: "waiting", why: `its push ended (${batchStatus ?? "gone"})` };
  }
  if (item) {
    const err = String(item.error ?? "");
    if (item.status === "skipped" && (err.includes(CAP_REASON) || err === "batch cancelled")) return { status: "waiting", why: err.includes(CAP_REASON) ? "held at the cap" : "its push was cancelled" };
    return { status: "dropped", why: clip(err || (item.status === "failed" ? "the push failed" : "the push skipped it")) };
  }
  if (batchStatus === "processing" || batchStatus === "complete") return { status: "dropped", why: "the push left it out (bounced, not valid or no email now)" };
  if (open) return { status: null, why: null };
  return { status: "waiting", why: batchStatus === "cancelled" ? "its push was cancelled" : `its push ended (${batchStatus ?? "gone"})` };
}

/**
 * The read-back of a finished batch's sent contacts (verifyForced: READ_BACK_SAMPLE
 * of them, all when one is missing). getLead(bisonId) gives the contact, null
 * when Bison has none, undefined when it could not be read. { landed, missing,
 * unreadable } as Sets of the rows' ids; with anything unreadable the batch is
 * read again on the next run.
 *
 * @param {{ rows: Array<{ id: string, bisonId: string | null }>, targetId: string | number, getLead: (id: string) => Promise<any> }} p
 */
export async function readBack({ rows, targetId, getLead }) {
  const noId = rows.filter((r) => !r.bisonId);
  const byBison = new Map(rows.filter((r) => r.bisonId).map((r) => [String(r.bisonId), r.id]));
  const unreadable = new Set();
  const v = await verifyForced({
    leadIds: [...byBison.keys()], campaignId: targetId, sample: READ_BACK_SAMPLE,
    getLead: async (bid) => {
      const lead = await getLead(bid);
      if (lead === undefined) unreadable.add(byBison.get(String(bid)));
      return lead;
    },
  });
  const landed = new Set([...v.landed].map((b) => byBison.get(b)).filter((id) => !unreadable.has(id)));
  const missing = new Set([...v.missing].map((b) => byBison.get(b)));
  for (const r of noId) missing.add(r.id);
  return { landed, missing, unreadable };
}

/**
 * When an undo may queue its removals: every item of the run's batches has
 * left 'pending' and 'pushing' (measured from the items, never completed_at,
 * which a cancel stamps at once), and UNDO_AFTER_MIN minutes have passed since.
 * With a cancelled or failed batch the time is the first undo that saw them all
 * finished (recordedQuietAt); with only completed batches, the latest
 * completed_at. Pure.
 *
 * @param {{ batches: Array<{ status: string, completed_at: Date | string | null, open: number }>, recordedQuietAt: Date | string | null, now: number }} p
 * @returns {{ ready: boolean, why: string | null, record: boolean, quietAt: string | null }}
 */
export function undoWait({ batches, recordedQuietAt, now }) {
  const at = (v) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
  if (!batches.length) return { ready: true, why: null, record: false, quietAt: null }; // nothing was pushed
  const open = batches.reduce((n, b) => n + (Number(b.open) || 0) + (["pending", "scoring", "gathering"].includes(b.status) ? 1 : 0), 0);
  if (open) return { ready: false, why: `${open} of the run's push items (or batches) are still on their way: run the undo again once they have finished`, record: false, quietAt: null };
  const cut = batches.some((b) => b.status !== "complete");
  let quiet = null;
  if (cut) quiet = recordedQuietAt ? at(recordedQuietAt) : null;
  else {
    const done = batches.map((b) => at(b.completed_at)).filter(Number.isFinite);
    quiet = done.length === batches.length && done.length ? Math.max(...done) : recordedQuietAt ? at(recordedQuietAt) : null;
  }
  if (quiet == null) {
    return { ready: false, why: `every item has finished; Bison may still be adding contacts: run the undo again in ${UNDO_AFTER_MIN} minutes`, record: true, quietAt: new Date(now).toISOString() };
  }
  const due = quiet + UNDO_AFTER_MIN * 60_000;
  if (now < due) return { ready: false, why: `Bison may still be adding contacts: run the undo again after ${new Date(due).toISOString()}`, record: false, quietAt: new Date(quiet).toISOString() };
  return { ready: true, why: null, record: false, quietAt: new Date(quiet).toISOString() };
}

/**
 * The push options of a put-back batch: no skipAlreadySent (every contact was
 * sent to the client before), and routing 2, the mark of a script that
 * routes by the per-provider rules (TASK-5B commit B): the push worker
 * cancels a put-back batch without it that names a per-provider campaign, as
 * queued from a checkout older than that (staleScriptBatchReason,
 * scripts/lib/push-side.mjs).
 */
export function repushPushOptions(runId) {
  return {
    includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false,
    source: REPUSH_SOURCE, kind: REPUSH_KIND, run: runId, force: true, routing: 2,
  };
}

/**
 * The one campaign a put-back batch names: the bare install, its side, its
 * bucket (the campaign's role) and its routing stamp { v: 2, side, covers }
 * (the lead buckets it takes among the client's campaigns on the install:
 * targetFor's). The push worker attaches a contact only when its bucket on
 * that side is in the covers (routeLead, scripts/lib/push-side.mjs). Throws
 * without a side or covers: a batch with a bucket and no routing stamp would
 * be routed by the legacy rules.
 *
 * @param {any} c
 * @param {{ side: string, bucket: string, covers: string[] }} stamp
 */
export function repushCampaign(c, { side, bucket, covers }) {
  if (side !== "b2b" && side !== "b2c") throw new Error(`#${c?.id}: a put-back batch needs its campaign's side, not ${JSON.stringify(side)}`);
  if (!Array.isArray(covers) || !covers.length) throw new Error(`#${c?.id}: a put-back batch needs the lead buckets its campaign takes`);
  return { ...batchCampaign(c, { side }), ...(bucket ? { bucket } : {}), routing: { v: 2, side, covers: [...covers] } };
}

/**
 * A contact's lead bucket on the side of the install it goes back on, by the
 * push worker's own rule (espBucket): from its ESP on a B2B install, from its
 * address domain on a B2C one.
 *
 * @param {{ esp?: unknown, email?: unknown } | null | undefined} lead
 * @param {string} side
 */
export const bucketOf = (lead, side) => espBucket(lead?.esp, side, lead?.email);

/**
 * Takes contacts for the targets with room, oldest reset first, at most `max`
 * in all. contacts: [{ ..., targetKey }] already in order; room: Map targetKey
 * -> places. Returns { taken, full, overMax }. Pure.
 *
 * @param {Array<{ targetKey: string }>} contacts
 * @param {Map<string, number>} room
 * @param {number | null} max
 */
export function allocate(contacts, room, max) {
  const left = new Map(room);
  const taken = [];
  const full = [];
  const overMax = [];
  for (const c of contacts) {
    if ((left.get(c.targetKey) ?? 0) <= 0) { full.push(c); continue; }
    if (max != null && taken.length >= max) { overMax.push(c); continue; }
    taken.push(c);
    left.set(c.targetKey, left.get(c.targetKey) - 1);
  }
  return { taken, full, overMax };
}

// ── Statements ───────────────────────────────────────────────────────────────

/**
 * The reset contacts to look at: outcome 'reset', not undone, from a
 * bison_reset run that has finished; with no put-back row yet, or one still
 * waiting and not undone. With what the database knows of each. $1 = one
 * install or null. kept_out: the keep-out list's rows of the address, any
 * client (migration 173), read with each contact because its client is known
 * only once its campaign is: the run skips a contact kept out for its client
 * and holds one kept out of its target (scripts/lib/keep-out.mjs).
 */
export const CANDIDATES_SQL =
  `WITH fit AS MATERIALIZED (
     SELECT lower(email) AS email, instance_url, bison_lead_id FROM bison_campaign_removals WHERE reason = 'fit')
   SELECT b.id::text AS reset_id, b.instance_url, b.email, b.bison_lead_id::text AS bison_lead_id, b.changed_at,
          p.id::text AS row_id, p.status AS row_status, p.why AS row_why, p.client_tag AS row_tag, p.bounced_campaign_id AS row_bounced,
          r.campaign_id::text AS bounced_now, r.last_bounced_at,
          l.id::text AS lead_id, l.esp,
          coalesce(${ELIGIBLE}, false) AS eligible,
          (coalesce(l.is_suppressed, false) OR EXISTS (SELECT 1 FROM suppressed_emails s WHERE s.email = b.email)) AS never_contact,
          EXISTS (SELECT 1 FROM bounce_recovery o WHERE o.email = b.email AND o.address_class = 'out') AS is_out,
          (coalesce(l.replies, 0) > 0 OR coalesce(l.unique_replies, 0) > 0) AS replied,
          split_part(lower(b.email), '@', 2) IN (SELECT lower(domain) FROM freemail_domains) AS freemail,
          coalesce(b.email IN (SELECT f.email FROM fit f WHERE f.email IS NOT NULL)
                   OR (b.instance_url, b.bison_lead_id) IN (SELECT f.instance_url, f.bison_lead_id FROM fit f), false) AS fit_removed,
          (SELECT coalesce(jsonb_agg(jsonb_build_object('client_tag', ko.client_tag, 'scope', ko.scope,
                                                        'instance_url', ko.instance_url, 'campaign_id', ko.campaign_id)), '[]'::jsonb)
             FROM client_keep_out ko WHERE ko.email = lower(btrim(b.email))) AS kept_out
     FROM bounce_recovery_bison b
     JOIN bounce_recovery_runs ru ON ru.id = b.run_id AND ru.kind = 'bison_reset' AND ru.status <> 'running'
     LEFT JOIN bounce_recovery r ON r.instance_url = b.instance_url AND r.email = b.email
     LEFT JOIN leads l ON l.email = b.email
     LEFT JOIN bounce_recovery_repush p ON p.instance_url = b.instance_url AND p.email = b.email
    WHERE b.outcome = 'reset' AND b.undone_at IS NULL
      AND (p.id IS NULL OR (p.status = 'waiting' AND p.undone_at IS NULL))
      AND ($1::text IS NULL OR b.instance_url = $1)
    ORDER BY b.changed_at, b.id`;

/** Every client as stored, its saved installs and why it cannot receive leads now (null = it can). */
export const CLIENTS_SQL =
  `SELECT ct.tag, upper(btrim(ct.tag)) AS key, ct.b2b_instance, ct.b2c_instance, public.fn_client_receive_block(ct.tag) AS block
     FROM client_tags ct
    WHERE ct.tag IS NOT NULL AND btrim(ct.tag) <> ''`;

/** Our pushes' campaigns: install#id -> the clients they were pushed for. */
export const HISTORY_SQL =
  `SELECT lower(regexp_replace(regexp_replace(coalesce(c->>'instance_url', ''), '^https?://', ''), '/.*$', '')) AS install,
          c->>'id' AS campaign_id, array_agg(DISTINCT upper(btrim(b.client_tag))) AS tags
     FROM push_batches b
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(b.campaigns) = 'array' THEN b.campaigns ELSE '[]'::jsonb END) c
    WHERE b.client_tag IS NOT NULL AND btrim(b.client_tag) <> '' AND c->>'id' IS NOT NULL
    GROUP BY 1, 2`;

/** Rows that hold a (client, lead) place (anything but 'skipped'), for these leads. $1 = lead ids. */
export const PLACES_SQL =
  `SELECT id::text AS id, upper(btrim(client_tag)) AS tag, lead_id::text AS lead_id, instance_url, email, status, undone_at
     FROM bounce_recovery_repush WHERE status <> 'skipped' AND lead_id = ANY ($1::uuid[])`;

/** Our copies of Bison for these addresses, every install. $1 = addresses. */
export const COPIES_SQL =
  `SELECT lower(email) AS email, instance_url, bison_id::text AS bison_id, status, campaigns, replies
     FROM bison_leads WHERE lower(email) = ANY ($1::text[])`;

/** The queued contacts and their push items, with the batch's unfinished item count. */
export const SETTLE_SQL =
  `SELECT p.id::text AS id, p.instance_url, p.email, p.lead_id::text AS lead_id, p.client_tag, p.target_campaign_id, p.batch_id::text AS batch_id,
          pb.status AS batch_status, pb.completed_at,
          (pb.completed_at IS NOT NULL AND pb.completed_at <= now() - make_interval(mins => $1::int)) AS settled_long_enough,
          (SELECT count(*) FROM push_items x WHERE x.batch_id = p.batch_id AND x.status IN ('pending', 'pushing'))::int AS batch_open,
          pi.status AS item_status, pi.error AS item_error, pi.bison_ids->>p.instance_url AS bison_id
     FROM bounce_recovery_repush p
     LEFT JOIN push_batches pb ON pb.id = p.batch_id
     LEFT JOIN push_items pi ON pi.batch_id = p.batch_id AND pi.lead_id = p.lead_id
    WHERE p.status = 'queued' AND p.undone_at IS NULL
    ORDER BY p.batch_id, p.id`;

/** Waiting rows whose reset was undone since (or is gone): never put back. $1 = run. */
export const STALE_WAITING_SQL =
  `UPDATE bounce_recovery_repush p SET status = 'skipped', why = 'its reset was undone', run_id = $1, updated_at = now()
    WHERE p.status = 'waiting' AND p.undone_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM bounce_recovery_bison b WHERE b.id = p.reset_id AND b.outcome = 'reset' AND b.undone_at IS NULL)
   RETURNING p.id`;

/** Placed or queued contacts whose address is 'out' now (a hard bounce on any install): reported. */
export const OUT_NOW_SQL =
  `SELECT p.id::text AS id, p.status, p.instance_url, p.email, p.client_tag, p.target_campaign_id
     FROM bounce_recovery_repush p
    WHERE p.status IN ('placed', 'queued') AND p.undone_at IS NULL
      AND EXISTS (SELECT 1 FROM bounce_recovery o WHERE o.email = p.email AND o.address_class = 'out')
    ORDER BY p.id`;

/** New rows (never written over: ON CONFLICT DO NOTHING). $1 = rows, $2 = run. */
export const INSERT_ROWS_SQL =
  `INSERT INTO bounce_recovery_repush (reset_id, instance_url, email, lead_id, client_tag, bounced_campaign_id,
                                      target_campaign_id, target_campaign_name, status, why, run_id)
   SELECT x.reset_id, x.instance_url, x.email, x.lead_id, x.client_tag, x.bounced_campaign_id,
          x.target_campaign_id, x.target_campaign_name, x.status, x.why, $2
     FROM jsonb_to_recordset($1::jsonb) AS x(reset_id bigint, instance_url text, email text, lead_id uuid, client_tag text,
                                           bounced_campaign_id text, target_campaign_id text, target_campaign_name text, status text, why text)
   ON CONFLICT DO NOTHING
   RETURNING id::text AS id, instance_url, email`;

/** Waiting rows decided again (only while still waiting and not undone). $1 = rows, $2 = run. */
export const UPDATE_WAITING_SQL =
  `UPDATE bounce_recovery_repush p
      SET status = x.status, why = x.why, target_campaign_id = coalesce(x.target_campaign_id, p.target_campaign_id),
          target_campaign_name = coalesce(x.target_campaign_name, p.target_campaign_name), run_id = $2, updated_at = now()
     FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, status text, why text, target_campaign_id text, target_campaign_name text)
    WHERE p.id = x.id AND p.status = 'waiting' AND p.undone_at IS NULL`;

/** What is already on its way to one campaign ($1 install, $2 campaign id): IN_FLIGHT_SQL for it. */
export const IN_FLIGHT_ONE_SQL = `SELECT coalesce(sum(f.n), 0)::int AS n, coalesce(bool_or(f.unknown), false) AS unknown
                                    FROM (${IN_FLIGHT_SQL}) f WHERE f.install = $1 AND f.campaign_id = $2`;

/**
 * A run's batches, by push_options, with the items still on their way (in a
 * batch that ended in error the worker pushes nothing more: only its 'pushing'
 * items count). $1 = run id.
 */
export const RUN_BATCHES_SQL =
  `SELECT b.id::text AS id, b.status, b.completed_at, b.client_tag, b.campaigns,
          (SELECT count(*) FROM push_items i
            WHERE i.batch_id = b.id AND (i.status = 'pushing' OR (i.status = 'pending' AND b.status <> 'error')))::int AS open
     FROM push_batches b
    WHERE coalesce(b.push_options->>'source', '') = '${REPUSH_SOURCE}' AND b.push_options->>'run' = $1::text
    ORDER BY b.created_at, b.id`;

/** The undo's cancel, fenced on the statuses a cancel may still flip (as the Exports page's). $1 = batches, $2 = reason. */
export const CANCEL_SQL =
  `UPDATE push_batches SET status = 'cancelled', completed_at = now(), error = $2
    WHERE id = ANY ($1::uuid[]) AND status IN (${CANCELLABLE.map((s) => `'${s}'`).join(", ")})
   RETURNING id::text AS id`;

/**
 * The contacts a run's batches put in their target: the rows whose batch is
 * the run's and whose push item was sent, with the contact's Bison id on the
 * install. $1 = batches.
 */
export const PLACED_BY_RUN_SQL =
  `SELECT p.id::text AS id, p.client_tag, p.instance_url, p.email, p.target_campaign_id AS campaign_id, p.lead_id::text AS lead_id,
          p.batch_id::text AS batch_id, (pi.bison_ids->>p.instance_url) AS bison_lead_id, p.status,
          CASE WHEN split_part(lower(p.email), '@', 2) IN (SELECT lower(domain) FROM freemail_domains) THEN 'b2c' ELSE 'b2b' END AS address_side
     FROM bounce_recovery_repush p
     JOIN push_items pi ON pi.batch_id = p.batch_id AND pi.lead_id = p.lead_id AND pi.status = 'sent'
    WHERE p.batch_id = ANY ($1::uuid[]) AND p.undone_at IS NULL
    ORDER BY p.id`;

/** One removal row per placed contact, target campaign only. $1 = rows. Returns what went in (a clash goes in as nothing). */
export const QUEUE_REMOVALS_SQL =
  `INSERT INTO bison_campaign_removals (client_tag, instance_url, campaign_id, bison_lead_id, email, address_side, campaign_side, reason, status)
   SELECT x.client_tag, x.instance_url, x.campaign_id, x.bison_lead_id, x.email, x.address_side, x.campaign_side, '${REMOVAL_REASON}', 'pending'
     FROM jsonb_to_recordset($1::jsonb) AS x(client_tag text, instance_url text, campaign_id text, bison_lead_id bigint, email text,
                                           address_side text, campaign_side text)
   ON CONFLICT (instance_url, campaign_id, bison_lead_id) DO NOTHING
   RETURNING instance_url, campaign_id, bison_lead_id::text AS bison_lead_id`;

/** The rows already on the removal queue for these (install, campaign, Bison id). $1 = rows. */
export const REMOVALS_THERE_SQL =
  `SELECT r.instance_url, r.campaign_id, r.bison_lead_id::text AS bison_lead_id, r.reason, r.status
     FROM bison_campaign_removals r
     JOIN jsonb_to_recordset($1::jsonb) AS x(instance_url text, campaign_id text, bison_lead_id bigint)
       ON r.instance_url = x.instance_url AND r.campaign_id = x.campaign_id AND r.bison_lead_id = x.bison_lead_id`;

/** Marks a run's rows undone. $1 = batches, $2 = the undo run. */
export const MARK_UNDONE_SQL =
  `UPDATE bounce_recovery_repush SET undone_at = now(), undo_run_id = $2, updated_at = now()
    WHERE batch_id = ANY ($1::uuid[]) AND undone_at IS NULL
   RETURNING id`;

// ── The queue: one client, one transaction ───────────────────────────────────

/**
 * Queues one client's contacts, a batch per target campaign, inside the
 * transaction `db` is in: under the client's own advisory lock and the
 * refill's (so the two never size one campaign's room at once). Per target:
 * the room is read again under the locks (contacts beyond it are handed back
 * as full); each contact's row is written 'waiting' if new, the batch is
 * inserted (never with no ids), and the rows go 'waiting' -> 'queued' in the
 * same transaction, every one of them or the whole client is rolled back. One
 * audit line per batch.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} db
 * @param {{ tag: string, runId: number, limit: number, keepFree: number, status: string,
 *           qv: { id: string, name: string } | null,
 *           targets: Array<{ campaign: any, side: string, bucket: string, covers: string[], total: number,
 *                            contacts: Array<{ reset_id: string, instance_url: string, email: string, lead_id: string, bounced: string }> }> }} p
 *   targets[].bucket and .covers are the target's role and covers (targetFor), its batch's stamp
 * @returns {Promise<Array<{ campaign: any, batchIds: string[], queued: any[], full: any[] }>>}
 */
export async function queueClient(db, { tag, runId, limit, keepFree, status, qv, targets }) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('campaign-refill:' || $1))`, [tag]);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('bounce-repush:' || $1))`, [tag]);
  const { rows: [tm] } = await db.query(`SELECT ${TARGET_MARKET_COLUMNS} FROM client_targeting WHERE client_tag = $1`, [tag]);
  const out = [];
  for (const t of targets) {
    const c = t.campaign;
    const named = repushCampaign(c, { side: t.side, bucket: t.bucket, covers: t.covers }); // before anything is written
    const install = normInstall(c.instance_url);
    const { rows: [fl] } = await db.query(IN_FLIGHT_ONE_SQL, [install, String(c.id)]);
    const busy = fl?.unknown === true;
    const room = busy ? 0 : Math.max(0, roomOf({ limit, total: t.total, inFlight: Number(fl?.n) || 0 }) - keepFree);
    const go = t.contacts.slice(0, room);
    const full = t.contacts.slice(room);
    const batchIds = [];
    for (const part of chunks(go)) {
      if (!part.length) continue;
      // New contacts get their row first ('waiting'), so every contact goes to 'queued' from 'waiting'.
      await db.query(INSERT_ROWS_SQL, [JSON.stringify(part.map((x) => ({
        reset_id: Number(x.reset_id), instance_url: x.instance_url, email: x.email, lead_id: x.lead_id, client_tag: tag,
        bounced_campaign_id: String(x.bounced), target_campaign_id: String(c.id), target_campaign_name: String(c.name ?? ""), status: "waiting", why: null,
      }))), runId]);
      const { rows: mine } = await db.query(
        `SELECT p.id::text AS id, x.lead_id::text AS lead_id FROM bounce_recovery_repush p
           JOIN jsonb_to_recordset($1::jsonb) AS x(instance_url text, email text, lead_id uuid) ON p.instance_url = x.instance_url AND p.email = x.email
          WHERE p.status = 'waiting' AND p.undone_at IS NULL AND p.client_tag = $2`,
        [JSON.stringify(part.map((x) => ({ instance_url: x.instance_url, email: x.email, lead_id: x.lead_id }))), tag]);
      if (mine.length !== part.length) throw new Error(`${tag} #${c.id}: ${part.length - mine.length} of ${part.length} contact(s) are no longer waiting`);
      const leadIds = [...new Set(part.map((x) => x.lead_id))];
      const { rows: [b] } = await db.query(insertBatchSql({ withVar: Boolean(qv) }), [
        JSON.stringify([named]), tm ? JSON.stringify(tm) : null, leadIds, tag,
        JSON.stringify(repushPushOptions(runId)), status, ...(qv ? [qv.id, qv.name] : []),
      ]);
      if (!b?.id) throw new Error(`${tag} #${c.id}: the push batch was not inserted`);
      const { rowCount } = await db.query(
        `UPDATE bounce_recovery_repush p SET status = 'queued', lead_id = x.lead_id, batch_id = $2::uuid, target_campaign_id = $3,
                target_campaign_name = $4, why = NULL, queued_at = now(), settled_at = NULL, run_id = $5, updated_at = now()
           FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, lead_id uuid)
          WHERE p.id = x.id AND p.status = 'waiting' AND p.undone_at IS NULL`,
        [JSON.stringify(mine.map((r) => ({ id: Number(r.id), lead_id: r.lead_id }))), b.id, String(c.id), String(c.name ?? ""), runId]);
      if (rowCount !== part.length) throw new Error(`${tag} #${c.id}: ${rowCount} of ${part.length} row(s) went to queued`);
      await db.query(`INSERT INTO audit_logs (action, performed_by, details) VALUES ('bison_push_batch_queued', NULL, $1)`, [
        `Queued Bison push batch ${b.id} to ${c.name || `#${c.id}`} (#${c.id}): bounce recovery put-back (run ${runId}), ` +
        `${part.length} contact${part.length === 1 ? "" : "s"} whose "bounced" mark was cleared, back to ${tag} from another campaign` +
        `${status === "scoring" ? ", waiting for fit scoring" : ""}${qv ? `, sending ${copyTag(qv.name)}` : ""}`,
      ]);
      batchIds.push(b.id);
    }
    out.push({ campaign: c, batchIds, queued: go, full, room, busy });
  }
  return out;
}
