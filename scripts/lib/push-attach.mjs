// What Bison will do with one lead for one target campaign, decided BEFORE the
// attach call; the attach body; the spot check after it; the item's outcome.
// Used by scripts/push-worker.mjs, tested by scripts/test-push-attach.mts.
//
// Why (2026-11-20). POST /api/campaigns/{id}/leads/attach-leads answers 2xx for
// a chunk even when Bison quietly leaves leads out, and the worker marked the
// whole chunk attached. Measured on the 18 Nov pushes of nine new clients:
// ~284k of ~694k "sent" leads were not in their campaigns. Every missing lead
// in the live samples was either "in_sequence" in another campaign on the same
// install (Bison skips those unless the call sets allow_parallel_sending) or
// bounced. The Clay tables this push replaced send
// `"allow_parallel_sending": true` on this same call; the worker never did, and
// the client confirmed that clients sharing a service area must be able to mail
// the same leads. So the worker now:
//   - reads what Bison already holds for the lead (the per-lead lookup it does
//     anyway returns status and lead_campaign_data) and decides per campaign:
//       present  already in the target campaign: nothing to attach;
//       blocked  Bison will not add it, recorded with the reason;
//       attach   send it, `force` when it relies on parallel sending;
//   - sends allow_parallel_sending on the attach while it is on;
//   - spot-checks forced leads after a 2xx, and records what did not land.
//
// THE SAME-CLIENT GUARD (2026-12-24, sameClientGuard below). planTarget also
// blocks a lead the target's client has already run, or still holds, in
// another of its campaigns on the install: a lead whose sequence finished,
// stopped or was answered in "TAG: Google + Custom" is never attached to
// "TAG: Google + Custom 2" (the overflow rule's duplicate) or any other
// campaign of that client. Every push ends here, so the guard holds on every
// path. A bounced entry with no reply and no interest is bounce recovery's
// (never blocked), and other clients' campaigns never count.

import { nameStartsWithTag } from "./keep-out.mjs";

// A lead with one of these statuses in the workspace is never added to any
// campaign (Bison's own 422: "previously bounced, or unsubscribed").
export const BLOCKING_LEAD_STATUSES = new Set(["bounced", "unsubscribed"]);

// A campaign in one of these states sends nothing more, so a lead "in_sequence"
// there is no live conflict, even for the same client. Anything else (draft,
// active, paused, launching, unknown…) may still send.
export const FINISHED_CAMPAIGN_STATUSES = new Set(["archived", "completed", "stopped", "deleted"]);

// A lead's entry in a campaign (lead_campaign_data[].status) in one of these
// states means that campaign already ran its sequence for the lead (or the
// lead answered or left it): the same-client guard never lets the client
// start it again elsewhere.
export const RAN_ENTRY_STATUSES = new Set(["stopped", "completed", "sequence_finished", "finished", "replied", "unsubscribed"]);

// An entry in one of these states is still enrolled: the campaign may still
// send to it unless the campaign itself is finished. Any status not in these
// two sets and not "bounced" (none at all included) is unknown, and the guard
// fails closed on it.
export const ENROLLED_ENTRY_STATUSES = new Set(["in_sequence", "sending_paused", "pending", "paused"]);

/** The client tag a campaign name starts with: "ABC: SEGs (Cleaning Client)" -> "ABC". null when there is none. */
export function campaignTag(name) {
  const m = /^\s*([^:]+?)\s*:/.exec(String(name ?? ""));
  return m ? m[1].trim().toUpperCase() : null;
}

const entriesOf = (bisonLead) =>
  Array.isArray(bisonLead?.lead_campaign_data) ? bisonLead.lead_campaign_data.filter((e) => e && typeof e === "object") : [];

/** Is the lead in this campaign, in any status? */
export function inCampaign(bisonLead, campaignId) {
  return entriesOf(bisonLead).some((e) => String(e.campaign_id) === String(campaignId));
}

/** Ids of the OTHER campaigns where the lead is "in_sequence" — the ones Bison checks before adding it. */
export function inSequenceElsewhere(bisonLead, campaignId) {
  return [...new Set(
    entriesOf(bisonLead)
      .filter((e) => e.status === "in_sequence" && String(e.campaign_id) !== String(campaignId))
      .map((e) => String(e.campaign_id))
  )];
}

/** Ids of every OTHER campaign the lead has an entry in, any status: the ones the same-client guard reads. */
export function otherCampaignIds(bisonLead, campaignId) {
  return [...new Set(
    entriesOf(bisonLead)
      .map((e) => String(e.campaign_id ?? "").trim())
      .filter((id) => id && id !== String(campaignId))
  )];
}

const lower = (v) => String(v ?? "").trim().toLowerCase();
const countOf = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * What one campaign entry shows already ran, whoever's campaign it is: a
 * finished status (RAN_ENTRY_STATUSES), emails sent with a status other than
 * bounced, a reply, or interest. The reasons joined ("sequence_finished,
 * 3 emails sent"), or null. A missing count reads as none. Pure.
 */
export function ranWhy(entry) {
  const status = lower(entry?.status);
  const sent = countOf(entry?.emails_sent);
  const replies = countOf(entry?.replies);
  const why = [];
  if (RAN_ENTRY_STATUSES.has(status)) why.push(status);
  if (sent > 0 && status !== "bounced") why.push(`${sent} email${sent === 1 ? "" : "s"} sent`);
  if (replies > 0) why.push(`${replies} repl${replies === 1 ? "y" : "ies"}`);
  if (entry?.interested === true) why.push("interested");
  return why.length ? why.join(", ") : null;
}

/**
 * THE SAME-CLIENT GUARD. Does the client already have this lead, in another
 * of its campaigns on the install? Pure.
 *   client        the target campaign's client tag (planTarget: the tag of
 *                 the target's name, else the batch's); null: no guard
 *   campaignInfo  id -> { name, status } | null, as for planTarget
 * Every entry of another campaign is read. An entry counts when its
 * campaign's name names the client (nameStartsWithTag: "TAG: …", and "TAG …"
 * as the export popup and the keep-out list read it). A counted entry blocks:
 *   - "already ran" (ranWhy): `already ran in this client's campaign "<name>"
 *     (#<id>): <why>`;
 *   - "still enrolled": an ENROLLED_ENTRY_STATUSES status in a campaign that
 *     is not finished (FINISHED_CAMPAIGN_STATUSES; an unknown campaign status
 *     counts as live): `already in this client's campaign "<name>" (#<id>)
 *     (<status>)`;
 *   - an unknown entry status: `cannot confirm this client's campaign #<id>
 *     (…)` (fails closed).
 * Never blocks: a bounced entry with no reply and no interest (bounce
 * recovery puts those back), an entry of a campaign whose name names another
 * client or none (contacts shared across clients are allowed), and the target
 * itself (planTarget's "present").
 * A campaign whose name is not known might be the client's, so it fails
 * closed with `cannot confirm this client's campaign #<id> (…)`:
 *   - Bison no longer has it (campaignInfo null, the worker's 404): it can
 *     send nothing more, so only what already ran there (ranWhy) blocks;
 *   - it has no name, or the entry has no campaign id: whatever would block a
 *     counted entry blocks (its campaign's status unknown: live).
 * When several entries block, "already ran" is named first, then "still
 * enrolled", then "cannot confirm". Returns { reason } or null.
 *
 * @param {{ bisonLead: any, campaignId: string | number, client: string | null,
 *           campaignInfo?: (id: string) => ({ name?: string | null, status?: string | null } | null | undefined) }} p
 */
export function sameClientGuard({ bisonLead, campaignId, client, campaignInfo }) {
  if (!client) return null;
  let ran = null;
  let enrolled = null;
  let unsure = null;
  for (const e of entriesOf(bisonLead)) {
    const id = String(e.campaign_id ?? "").trim();
    if (id && id === String(campaignId)) continue; // the target itself: "present"
    const status = lower(e.status);
    const already = ranWhy(e);
    if (status === "bounced" && !already) continue; // bounce recovery's
    // Bounced with a reply or interest is "already ran" above; any other status outside the two sets is unknown.
    const known = RAN_ENTRY_STATUSES.has(status) || ENROLLED_ENTRY_STATUSES.has(status);
    const info = id ? campaignInfo?.(id) : undefined;
    const name = info && typeof info.name === "string" && info.name.trim() ? info.name : null;
    const live = !FINISHED_CAMPAIGN_STATUSES.has(lower(info?.status));
    if (name) {
      if (!nameStartsWithTag(name, client)) continue; // another client's campaign, or no client's
      if (already) ran ??= `already ran in this client's campaign "${name}" (#${id}): ${already}`;
      else if (!known) unsure ??= `cannot confirm this client's campaign #${id} (entry status "${status || "none"}")`;
      else if (ENROLLED_ENTRY_STATUSES.has(status) && live) enrolled ??= `already in this client's campaign "${name}" (#${id}) (${status})`;
      continue;
    }
    if (id && info === null) {
      // Bison no longer has the campaign: it sends nothing more, so only what already ran there counts.
      if (already) unsure ??= `cannot confirm this client's campaign #${id} (Bison no longer has it; the entry shows ${already})`;
      continue;
    }
    const where = id ? `#${id}` : "#?";
    const what = id ? "Bison gives no name for it" : "the entry has no campaign id";
    if (already || !known || (ENROLLED_ENTRY_STATUSES.has(status) && live)) {
      unsure ??= `cannot confirm this client's campaign ${where} (${what}; the entry shows ${already ?? (status || "no status")})`;
    }
  }
  const reason = ran ?? enrolled ?? unsure;
  return reason ? { reason } : null;
}

const holderTags = (holders) =>
  [...new Set(holders.map((h) => campaignTag(h.name) ?? `#${h.id}`))].join(", ");

/**
 * One lead, one target campaign.
 *   bisonLead     the lead as Bison returned it (GET /api/leads/{id|email}),
 *                 or null for a lead this push has just created (no campaigns)
 *   campaignId    the target campaign
 *   clientTag     the batch's client tag
 *   campaignInfo  id -> { name, status } of a campaign on the same install, or
 *                 null when Bison no longer has it; called for the ids
 *                 otherCampaignIds() returns (every other campaign the lead
 *                 has an entry in)
 *   force         allow_parallel_sending is on
 *   targetName    the target campaign's name (the worker: the batch's entry
 *                 when it gives a "TAG: …" tag, else Bison's); its tag is the
 *                 client the same-client guard reads, else the batch's tag
 * Order: present; bounced or unsubscribed in the workspace; in sequence in
 * the batch client's own live campaign (as since 2026-11-20); the same-client
 * guard (sameClientGuard); then parallel sending decides.
 * Returns { action: "present" } | { action: "blocked", reason } |
 *         { action: "attach", force, holders? }.
 *
 * @param {{ bisonLead: any, campaignId: string | number, clientTag?: string | null,
 *           campaignInfo?: (id: string) => ({ name?: string | null, status?: string | null } | null | undefined),
 *           force?: boolean, targetName?: string | null }} p
 */
export function planTarget({ bisonLead, campaignId, clientTag, campaignInfo, force, targetName = null }) {
  if (!bisonLead) return { action: "attach", force: false };
  if (inCampaign(bisonLead, campaignId)) return { action: "present" };
  const status = String(bisonLead.status ?? "").trim().toLowerCase();
  if (BLOCKING_LEAD_STATUSES.has(status)) {
    return { action: "blocked", reason: `Bison: the lead is ${status} in this workspace` };
  }
  const busy = inSequenceElsewhere(bisonLead, campaignId);
  const tag = String(clientTag ?? "").trim().toUpperCase() || null;
  const holders = busy.map((id) => ({ id, ...(campaignInfo?.(id) ?? { name: null, status: null }) }));
  // Never force past the client's OWN campaign that can still send: that would
  // put one person in two of the same client's sequences (main and nurture, or
  // two ESP buckets) at once.
  const ownLive = tag
    ? holders.filter((h) => campaignTag(h.name) === tag
        && !FINISHED_CAMPAIGN_STATUSES.has(String(h.status ?? "").trim().toLowerCase()))
    : [];
  if (ownLive.length) {
    return { action: "blocked", reason: `already in sequence in this client's campaign "${ownLive[0].name}" (#${ownLive[0].id})` };
  }
  // The same-client guard: the target's client (its name's tag, else the batch's) already ran or holds the lead.
  const guard = sameClientGuard({ bisonLead, campaignId, client: campaignTag(targetName) ?? tag, campaignInfo });
  if (guard) return { action: "blocked", reason: guard.reason };
  if (busy.length === 0) return { action: "attach", force: false };
  if (!force) {
    return { action: "blocked", reason: `Bison: in sequence in another campaign (${holderTags(holders)}) and parallel sending is off` };
  }
  return { action: "attach", force: true, holders: holderTags(holders) };
}

/** The attach-leads body (ids passed through as the worker has always sent them). */
export function attachBody(leadIds, force) {
  return force ? { lead_ids: leadIds, allow_parallel_sending: true } : { lead_ids: leadIds };
}

/**
 * After a 2xx attach: did the leads that relied on parallel sending land?
 * Reads `sample` of them; only when one of those is missing are the rest read.
 *   getLead(id) -> the Bison lead, null when Bison has no such lead, or
 *                  undefined when it could not be read (counted as landed: the
 *                  attach answered 2xx, and an unreadable lead is no evidence)
 * Returns { landed: Set, missing: Set, read, unreadable }.
 */
export async function verifyForced({ leadIds, campaignId, getLead, sample = 2 }) {
  const landed = new Set();
  const missing = new Set();
  let read = 0;
  let unreadable = 0;
  const check = async (id) => {
    const lead = await getLead(id);
    read++;
    if (lead === undefined) { unreadable++; landed.add(String(id)); return; }
    (lead && inCampaign(lead, campaignId) ? landed : missing).add(String(id));
  };
  const ids = leadIds.map(String);
  for (const id of ids.slice(0, sample)) await check(id);
  const rest = ids.slice(sample);
  if (missing.size === 0) {
    for (const id of rest) landed.add(id);
  } else {
    for (const id of rest) await check(id);
  }
  return { landed, missing, read, unreadable };
}

/**
 * The item's outcome once every target was attached, found present, or blocked.
 *   targets   [{ id }] the item's target campaigns
 *   attached  Set of campaign ids (string) in which the lead now is
 *   blocked   Map campaign id (string) -> reason
 * Returns { status: "sent" | "skipped", error } or null when a target is still
 * open (the caller retries the item).
 */
export function itemOutcome({ targets, attached, blocked }) {
  const ids = (targets ?? []).map((t) => String(t.id));
  if (ids.length === 0) return null;
  if (!ids.every((id) => attached.has(id) || blocked.has(id))) return null;
  const refused = ids.filter((id) => !attached.has(id) && blocked.has(id));
  const why = refused.map((id) => `#${id}: ${blocked.get(id)}`).join("; ");
  if (refused.length < ids.length) {
    return { status: "sent", error: refused.length ? `partial: not added to ${why}` : null };
  }
  return { status: "skipped", error: refused.length === 1 ? blocked.get(refused[0]) : why };
}
