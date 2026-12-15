// Which workspace does a lead belong in, and which campaigns may it attach to?
//
// B2B vs B2C is decided by the ADDRESS DOMAIN: freemail (gmail/yahoo/aol/…) is
// B2C, a company domain is B2B. That is the definition the Leads filters and
// fn_lead_filter_conditions' emailSide branch use, and per the client
// (2026-09-24) it is the only correct one.
//
// Two defects this replaces, both found in the 2026-09-24 audit:
//
//  1. The worker chose the side with `lead.email_type === "personal"`, which
//     answers a different question — is this mailbox a PERSON (john@) or a ROLE
//     (info@)? Most business contacts are people, so 1,745,235 company
//     addresses were sent to B2C campaigns and 271,587 freemail addresses to
//     B2B campaigns (61.9% of everything pushed through a sided batch).
//
//  2. When a batch's campaigns carried no `side`, every campaign passed the
//     filter, so each lead attached on BOTH installs — 822,977 leads.
//
// ESP ROUTING (TASK-5B Step 2, commit A). Once campaignsForLead has chosen the
// campaigns of the lead's side, routeLead chooses among them the ones the
// lead's email provider sends it to. It is the worker's one routing reader
// (the swap's in-flight count follows it too), and it reads every stamp a
// queued batch can carry: none, today's buckets (routed exactly as before),
// commit B's routing stamps, and a batch that names a campaign of the
// per-provider set without such a stamp. staleScriptBatchReason is the
// worker's stop for a refill, swap or bounce re-push batch queued by a script
// from a checkout older than commit B.
//
// Kept as pure functions so they can be tested without a database or Bison:
// scripts/test-push-side.mts.

import { espBucket, isNewOnlyName, legacyEspBucket, routingPlan } from "./esp-bucket.mjs";

/** 'b2c' when the address is on a freemail provider, otherwise 'b2b'. */
export function sideOfEmail(email, freemailDomains) {
  const domain = String(email ?? "").toLowerCase().trim().split("@")[1] ?? "";
  return freemailDomains.has(domain) ? "b2c" : "b2b";
}

/**
 * A campaign's own side: the wizard stamps it, otherwise it is derived from
 * which of the client's two installs the campaign lives on. null when neither
 * is known.
 */
export function sideOfCampaign(campaign, clientTag, instanceSide) {
  if (campaign?.side === "b2b" || campaign?.side === "b2c") return campaign.side;
  return instanceSide.get(`${clientTag}|${campaign?.instance_url}`) ?? null;
}

/**
 * The sides ('b2b' / 'b2c') the client has an install saved for, read from the
 * worker's instanceSide map (`${tag}|${install}` -> side, from client_tags).
 */
export function savedSidesOf(clientTag, instanceSide) {
  const sides = new Set();
  if (!clientTag || !instanceSide) return sides;
  const prefix = `${clientTag}|`;
  for (const [key, side] of instanceSide) {
    if (key.startsWith(prefix) && (side === "b2b" || side === "b2c")) sides.add(side);
  }
  return sides;
}

/**
 * The campaigns a lead may attach to.
 *
 * Returns { targets } or { refuse } — and it REFUSES rather than guessing when
 * the campaigns span two installs and any of them has no resolvable side.
 * Attaching to both workspaces is never an acceptable fallback: it puts the
 * same person in the client's B2B and B2C sequences at once.
 *
 * ONE-INSTALL BATCHES (2026-12-12). A batch whose campaigns are all on one
 * install used to take EVERY lead, whatever its side. When a client's B2B
 * campaigns were all archived in Bison (five clients on 2026-12-07/08), the
 * export popup could only tick the B2C set, and a push from it sent the
 * business addresses into the B2C workspace. Now, when the client
 * has BOTH installs saved and every campaign's side is known, the batch keeps
 * the split: a lead of the other side gets no target, so the worker skips it
 * as "no B2B campaign on this batch" (or B2C) and it stays not-yet-pushed. The
 * old rule still holds when the client has one install saved or none, or when
 * a campaign's side cannot be resolved (nothing to split against). Never adds
 * a target: the result is always a subset of the batch's own campaigns.
 */
export function campaignsForLead({ campaigns, email, clientTag, freemailDomains, instanceSide }) {
  const all = campaigns ?? [];
  const instances = new Set(all.map((c) => c.instance_url ?? ""));
  const unresolved = all.filter((c) => sideOfCampaign(c, clientTag, instanceSide) === null);
  if (unresolved.length > 0 && instances.size > 1) {
    return {
      refuse:
        "campaigns span both workspaces but their B2B/B2C side cannot be determined " +
        `(${unresolved.map((c) => `${c.id}@${c.instance_url}`).join(", ")})`,
    };
  }
  const side = sideOfEmail(email, freemailDomains);
  const bySide = () => all.filter((c) => sideOfCampaign(c, clientTag, instanceSide) === side);
  if (instances.size > 1) return { targets: bySide(), side };
  // One install: split only against a client with both installs saved, and
  // only when every campaign here has a known side.
  const saved = savedSidesOf(clientTag, instanceSide);
  if (unresolved.length === 0 && saved.has("b2b") && saved.has("b2c")) {
    return { targets: bySide(), side };
  }
  return { targets: all, side };
}

// ── ESP routing (TASK-5B Step 2, commit A) ──────────────────────────────────

/** "b2b" or "b2c", else null. */
const sideOrNull = (v) => (v === "b2b" || v === "b2c" ? v : null);

/** A value as text: "" for null, undefined or anything String() refuses. */
const text = (v) => {
  try {
    return String(v ?? "");
  } catch {
    return "";
  }
};

/** A campaign's key in the worker's set of the side's targets (scripts/push-worker.mjs builds it the same way). */
const targetKey = (c) => `${c.instance_url ?? ""}|${c.id}`;

/** A campaign's install as a bare domain, spelled as normInstall (scripts/lib/campaign-refill.mjs) spells it. */
const installOf = (c) => text(c.instance_url).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");

/** The keys of the side's campaigns, from the worker's set of keys or from the campaigns themselves. */
function sideKeysOf(sideTargets) {
  const keys = new Set();
  if (sideTargets === null || typeof sideTargets !== "object" || typeof sideTargets[Symbol.iterator] !== "function") return keys;
  for (const t of sideTargets) {
    if (typeof t === "string") keys.add(t);
    else if (t !== null && typeof t === "object") keys.add(targetKey(t));
  }
  return keys;
}

/** The fixed side of a campaign's install (installSideOf, given the bare domain), else null. */
function installSideOfCampaign(c, installSideOf) {
  if (typeof installSideOf !== "function") return null;
  try {
    return sideOrNull(installSideOf(installOf(c)));
  } catch {
    return null;
  }
}

/**
 * A campaign's side when it can be known: its own (its stamp, else the
 * client's saved installs, as sideOfCampaign reads them), else its install's
 * fixed side (installSideOf). null when neither knows it.
 */
function knownSideOf(c, { clientTag, instanceSide, installSideOf }) {
  let own = null;
  try {
    own = sideOrNull(sideOfCampaign(c, clientTag, instanceSide));
  } catch {
    own = null; // no map of saved installs to read
  }
  return own ?? installSideOfCampaign(c, installSideOf);
}

/** A campaign's routing stamp when it is one commit B writes, { v: 2, side, covers }; else null. */
function stampOf(c) {
  const r = c.routing;
  return r !== null && typeof r === "object" && r.v === 2 && sideOrNull(r.side) !== null && Array.isArray(r.covers) ? r : null;
}

/**
 * Each campaign's covers, worked out per install from the batch's own campaign
 * names: routingPlan over copies that carry only the name, so a bucket stored
 * by the legacy rules is not read ("TAG: Gmail" stamped default is Gmail, not
 * the B2C catch-all). Campaigns of one install whose sides differ are planned
 * apart. `sides` holds each campaign's side, in the order of `all`.
 */
function coversByName(all, sides) {
  const groups = new Map();
  all.forEach((c, i) => {
    const key = `${installOf(c)}|${sides[i]}`;
    if (!groups.has(key)) groups.set(key, { side: sides[i], members: [] });
    groups.get(key).members.push(i);
  });
  const covers = all.map(() => []);
  for (const { side, members } of groups.values()) {
    const copies = members.map((i) => ({ name: all[i].name }));
    const indexOf = new Map(copies.map((copy, j) => [copy, members[j]]));
    for (const e of routingPlan(copies, side).entries) covers[indexOf.get(e.campaign)] = e.covers;
  }
  return covers;
}

/**
 * Which of the campaigns of the lead's side its email provider sends it to,
 * and the lead's bucket for the worker's skip reason. Call campaignsForLead
 * first (and stop on its refuse): routeLead only narrows the campaigns of the
 * lead's side, and never adds one. A batch is read one of four ways (mode):
 *
 *   unrouted  no campaign carries a bucket or a routing stamp: every campaign
 *             of the lead's side, as always.
 *   v2        a campaign carries a routing stamp, { v: 2, side, covers }
 *             (commit B): the campaigns whose covers hold the lead's bucket
 *             on the stamp's side, espBucket(esp, routing.side, email).
 *             Nothing is inferred: a campaign without such a stamp takes no
 *             lead, so a catch-all never takes a bucket whose own campaign
 *             was left out of the batch (the hold).
 *   v1-names  buckets but no routing stamp, and a campaign whose name gives a
 *             role of the new set (isNewOnlyName: Proofpoint, Mimecast,
 *             Barracuda, Cisco, Other SEGs, Gmail, Other (Legacy)): a batch
 *             from a reverted commit B or a script run from an old checkout.
 *             Covers are worked out per install from the batch's own campaign
 *             names (routingPlan), then the v2 rule applies, so "default"
 *             never goes into a gateway campaign. A campaign's side is its
 *             own (sideOfCampaign), else its install's (installSideOf), else
 *             the lead's address side. Whether a batch reads this way does
 *             not depend on the lead: a name whose side is not known counts
 *             when either side reads it as a role of the new set.
 *   v1        every other batch with buckets, which is every batch queued
 *             before commit B: today's rule exactly, legacyEspBucket(esp)
 *             against (c.bucket ?? "default"), on both sides.
 *
 * bucket, for `no campaign for the "…" bucket`: in v2 and v1-names, the lead's
 * bucket on the side of the first campaign of the lead's side, or on its
 * address side when its side has no campaign (the worker's sideDropped); in
 * v1, legacyEspBucket(esp), as before; null for an unrouted batch, as before
 * (the worker prints no bucket for one). Never undefined.
 *
 * Pure, and it never throws: the worker routes outside its per-item
 * try/catch. Should anything inside fail all the same, the lead gets no
 * campaign (mode "error"), never a wrong one.
 *
 * @param {{ campaigns: any, sideTargets: Iterable<any> | null | undefined, esp: unknown, email: unknown,
 *           clientTag?: string | null, instanceSide?: Map<string, string> | null, addressSide?: unknown,
 *           installSideOf?: ((install: string) => unknown) | null }} p
 *   campaigns      the batch's campaigns (push_batches.campaigns)
 *   sideTargets    campaignsForLead's targets, or their keys `${instance_url ?? ""}|${id}`
 *                  (the worker's sideTargets set)
 *   esp, email     the lead's leads.esp and leads.email
 *   clientTag, instanceSide  as campaignsForLead takes them
 *   addressSide    the lead's address side: campaignsForLead's side
 *   installSideOf  an install's fixed side, "b2b" or "b2c" (anything else is
 *                  unknown), given its bare domain ("" for a campaign that
 *                  names none). The worker passes installRole's
 *                  (scripts/lib/bison-groups.mjs), so this file imports only
 *                  esp-bucket.mjs.
 * @returns {{ targets: any[], bucket: string | null, mode: "unrouted" | "v2" | "v1-names" | "v1" | "error" }}
 *   targets are the batch's own campaign objects, in its order; the caller
 *   reuses an item's saved targets and drops duplicates as before.
 */
export function routeLead(p) {
  const o = p !== null && typeof p === "object" ? p : {};
  try {
    return routeOf(o);
  } catch {
    let bucket = "google_custom";
    try {
      bucket = espBucket(o.esp, o.addressSide, o.email);
    } catch {
      // keep google_custom
    }
    return { targets: [], bucket, mode: "error" };
  }
}

/** routeLead's work; it may throw on junk, which routeLead turns into "no campaign". */
function routeOf({ campaigns, sideTargets, esp, email, clientTag, instanceSide, addressSide, installSideOf }) {
  const all = Array.isArray(campaigns) ? campaigns.filter((c) => c !== null && typeof c === "object") : [];
  const keys = sideKeysOf(sideTargets);
  const onSide = all.map((c) => keys.has(targetKey(c)));
  const first = onSide.indexOf(true);
  const ctx = { clientTag, instanceSide, installSideOf };
  const leadSide = sideOrNull(addressSide) ?? "b2b";
  // The lead's bucket on each side, worked out once.
  const memo = new Map();
  const bucketOn = (side) => {
    if (!memo.has(side)) memo.set(side, espBucket(esp, side, email));
    return memo.get(side);
  };

  if (all.some((c) => c.routing !== null && typeof c.routing === "object")) {
    const targets = all.filter((c, i) => {
      const r = onSide[i] ? stampOf(c) : null;
      return r !== null && r.covers.includes(bucketOn(r.side));
    });
    const side = first < 0 ? leadSide : (stampOf(all[first])?.side ?? knownSideOf(all[first], ctx) ?? leadSide);
    return { targets, bucket: bucketOn(side), mode: "v2" };
  }

  if (!all.some((c) => c.bucket)) return { targets: all.filter((_, i) => onSide[i]), bucket: null, mode: "unrouted" };

  const known = all.map((c) => knownSideOf(c, ctx));
  if (all.some((c, i) => isNewOnlyName(c.name, known[i] ?? undefined))) {
    const sides = known.map((s) => s ?? leadSide);
    const covers = coversByName(all, sides);
    const targets = all.filter((_, i) => onSide[i] && covers[i].includes(bucketOn(sides[i])));
    return { targets, bucket: bucketOn(first < 0 ? leadSide : sides[first]), mode: "v1-names" };
  }

  // Today's rule, exactly as scripts/push-worker.mjs applied it before commit A.
  const bucket = legacyEspBucket(esp);
  return { targets: all.filter((c, i) => onSide[i] && (c.bucket ?? "default") === bucket), bucket, mode: "v1" };
}

/** push_options.source of the batches the stale-script stop reads: the refill's (the swap undo's put-backs too), the swap's, the bounce re-push's. */
export const SCRIPT_BATCH_SOURCES = Object.freeze(["refill", "swap", "bounce_recovery"]);

/** The error a batch is cancelled with by the stale-script stop. */
export const STALE_SCRIPT_REASON =
  "Cancelled: queued by a script older than the per-provider routing (TASK-5B commit B): run it from an up-to-date checkout";

/**
 * Why the worker cancels a batch before gathering it, or null. Non-null for a
 * refill, swap or bounce re-push batch (push_options.source refill, swap or
 * bounce_recovery) that lacks commit B's mark (push_options.routing === 2)
 * and names a campaign of the new set: isNewOnlyName on the name stored in
 * the batch, read on the campaign's side (its stamp, else
 * installSideOf(install), else either side). Such a batch was queued by a
 * script run from a checkout older than commit B, which picked the campaign
 * by today's rules. Nothing is lost by the cancel: a held lead keeps its
 * hold, a trimmed or re-push contact waits again, and a swap's new leads
 * count as held again. Pure, and it never throws.
 *
 * @param {any} batch                                              a push_batches row
 * @param {((install: string) => unknown) | null} [installSideOf]  as routeLead takes it
 * @returns {string | null}
 */
export function staleScriptBatchReason(batch, installSideOf) {
  let campaigns;
  try {
    const opts = batch !== null && typeof batch === "object" ? batch.push_options : null;
    if (opts === null || typeof opts !== "object" || !SCRIPT_BATCH_SOURCES.includes(opts.source) || opts.routing === 2) return null;
    campaigns = batch.campaigns;
  } catch {
    return null; // nothing says it is a script batch
  }
  try {
    const list = Array.isArray(campaigns) ? campaigns : [];
    const named = list.some((c) => {
      if (c === null || typeof c !== "object") return false;
      const side = sideOrNull(c.side) ?? installSideOfCampaign(c, installSideOf);
      return isNewOnlyName(c.name, side ?? undefined);
    });
    return named ? STALE_SCRIPT_REASON : null;
  } catch {
    return STALE_SCRIPT_REASON; // a script batch whose campaigns cannot be read: cancelling loses nothing
  }
}
