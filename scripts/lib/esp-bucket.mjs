// A lead's ESP bucket and a campaign's bucket (client req #9; TASK-5B Step 2,
// the per-provider buckets). The push-worker, the refill, the swap, the bounce
// re-push and the report read this file. src/lib/bison/esp-bucket.ts is its
// hand-kept TypeScript twin for the web app (browser code does not import from
// scripts/). Keep the two identical: scripts/test-esp-bucket.mts compares their
// lists, labels and answers on every fixture.
//
// Two sets of rules live here.
//
// THE LEGACY RULES: legacyEspBucket(esp) and legacyBucketFromName(name), the
// three buckets every push has used so far, the same on both sides:
//   outlook — Microsoft / Outlook / Office 365 mailboxes
//   seg     — recognized security email gateways (filtering appliances in
//             front of the real mailbox)
//   default — Google, Zoho, custom mail servers, unknown: everything else
// A campaign's bucket comes from words anywhere in its whole name ("TAG: SEGs
// (Cleaning Client)" is seg); a name with no bucket word gets none. A batch
// stamped by these rules is routed by them for as long as it exists.
//
// THE NEW RULES: espBucket(esp, side, email), suggestBucketFromName(name, side)
// and the receivers rule (campaignRole, receivers, routingPlan). The side is
// always the side of the campaign's install, never the lead's address.
//   B2B, from leads.esp: google_custom, outlook, proofpoint, mimecast,
//     barracuda, cisco and other_segs (every other gateway word). It refines
//     the legacy rule exactly: outlook stays outlook, seg splits into the five
//     gateway buckets and default becomes google_custom.
//   B2C, from the address domain (leads.esp is not read): gmail, outlook (the
//     Outlook family) and other.
// A campaign's bucket comes from the label of its name only (campaignLabel):
// the tag, every "(… Client)" group and every "[… Nurture …]" group are
// removed first. Old names become two catch-alls: seg on B2B takes each
// gateway bucket that has no campaign of its own on the install, and default
// on B2C takes gmail and other when they have none ("most specific wins").
//
// Commit A of TASK-5B Step 2 only READS the new rules: the worker (and the
// swap's in-flight count) routes a batch by them when the batch carries a
// routing stamp or names a campaign of the new set. Every writer (the push
// stamps, autopick, the refill, the swap, the bounce re-push, the report)
// still calls the legacy functions and writes today's stamps. Commit B moves
// the writers to the new rules.
//
// The leads.esp column holds Bison's labels (Barracuda, Custom, Google,
// Microsoft / Outlook, Mimecast, Proofpoint, Zoho, ...); both rules match
// generously so future enrichment values route without a code change.

// ── The lists (frozen; the TypeScript twin exports the same values) ──────────

/**
 * Words that name a security email gateway in an ESP value: the legacy rule
 * calls each of them seg, the new rule splits them (espBucket). Exported so the
 * refill (scripts/lib/campaign-refill.mjs) builds its SQL bucket test from the
 * same lists.
 */
export const SEG_PATTERNS = Object.freeze([
  "mimecast", "proofpoint", "barracuda", "ironscales", "abnormal", "avanan",
  "sophos", "trend micro", "trendmicro", "cisco", "ironport", "messagelabs",
  "symantec", "broadcom", "fortinet", "fortimail", "trustwave", "mxlogic",
  "mx layer", "spamtitan", "mailguard", "perception point", "agari", "area 1",
  "greathorn", "zerospam", "libraesva", "hornetsecurity", "retarus", "vipre",
]);

/** An ESP value that is Microsoft's; checked before the gateways. */
export const OUTLOOK_RE = /microsoft|outlook|office\s*365|o365|exchange/;

/**
 * The gateway words with no campaign of their own (the other_segs bucket):
 * SEG_PATTERNS without mimecast, proofpoint, barracuda, cisco and ironport.
 */
export const OTHER_SEG_PATTERNS = Object.freeze(
  SEG_PATTERNS.filter((s) => !["mimecast", "proofpoint", "barracuda", "cisco", "ironport"].includes(s)),
);

/** B2C address domains that are Gmail's. */
export const GMAIL_DOMAINS = Object.freeze(["gmail.com", "googlemail.com"]);

/**
 * A B2C address domain of the Outlook family, by its first label:
 * hotmail.co.uk and live.ca count, windowslive.com does not.
 */
export const OUTLOOK_DOMAIN_RE = /^(outlook|hotmail|live|msn)\./;

/** The buckets a lead can have, per side, in the order of the campaign sets. */
export const LEAD_BUCKETS = Object.freeze({
  b2b: Object.freeze(["google_custom", "outlook", "proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]),
  b2c: Object.freeze(["gmail", "outlook", "other"]),
});

/** The two old catch-alls. A campaign can have one as its role; no lead ever has one as its bucket. */
export const LEGACY_BUCKETS = Object.freeze(["seg", "default"]);

/** Every bucket id: the lead buckets of both sides, then the old catch-alls. */
export const ALL_BUCKETS = Object.freeze([...new Set([...LEAD_BUCKETS.b2b, ...LEAD_BUCKETS.b2c, ...LEGACY_BUCKETS])]);

/** The B2B gateway buckets: what the old seg catch-all takes when they have no campaign of their own. */
export const GATEWAY_BUCKETS = Object.freeze(["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]);

/**
 * The roles that exist only in the new set. A campaign whose name gives one was
 * named for the per-provider routing (isNewOnlyName).
 */
export const NEW_ONLY_BUCKETS = Object.freeze(["proofpoint", "mimecast", "barracuda", "cisco", "other_segs", "gmail", "other"]);

/** The roles a campaign can have on each side: the side's lead buckets and the two old catch-alls. */
const ROLES = Object.freeze({
  b2b: Object.freeze([...LEAD_BUCKETS.b2b, ...LEGACY_BUCKETS]),
  b2c: Object.freeze([...LEAD_BUCKETS.b2c, ...LEGACY_BUCKETS]),
});

/** What each old catch-all takes on each side, for the lead buckets with no campaign of their own. */
const CATCH_ALL_TAKES = Object.freeze({
  b2b: Object.freeze({ seg: GATEWAY_BUCKETS }),
  b2c: Object.freeze({ default: Object.freeze(["gmail", "other"]) }),
});

/** Each bucket as operators name its campaigns; default depends on the side (bucketLabel). */
const LABELS = Object.freeze({
  google_custom: "Google + Custom",
  outlook: "Outlook",
  proofpoint: "Proofpoint",
  mimecast: "Mimecast",
  barracuda: "Barracuda",
  cisco: "Cisco",
  other_segs: "Other SEGs",
  gmail: "Gmail",
  other: "Other (Legacy)",
  seg: "SEG",
});

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** A value as text: "" for null, undefined or anything that cannot be turned into text. Never throws. */
const text = (v) => {
  try {
    return String(v ?? "");
  } catch {
    return "";
  }
};
/** "b2c", else "b2b": the B2B rules are what any other side value gets, as in espBucket. */
const sideKey = (side) => (side === "b2c" ? "b2c" : "b2b");
/** The campaigns in a list; anything that is not an object is left out. */
const campaignsOf = (list) => (Array.isArray(list) ? list.filter((c) => c !== null && typeof c === "object") : []);

// ── The legacy rules (today's; every writer still uses them in commit A) ─────

/** A lead's bucket under the legacy rules: outlook, seg or default, whatever the side. */
export function legacyEspBucket(esp) {
  const v = String(esp ?? "").toLowerCase();
  if (OUTLOOK_RE.test(v)) return "outlook";
  if (SEG_PATTERNS.some((s) => v.includes(s))) return "seg";
  return "default";
}

/**
 * A campaign's bucket from its whole name under the legacy rules, for stamping
 * and pre-filling routing UIs ("TAG: SEGs (Cleaning Client)" -> seg); null
 * when the name names no bucket. Unlike the TypeScript twin, its seg test also
 * spells out "seg s"; that changes no answer.
 */
export function legacyBucketFromName(name) {
  const n = String(name ?? "").toLowerCase();
  if (/\bseg s?\b|\bsegs?\b|gateway/.test(n)) return "seg";
  if (/outlook|microsoft|o365/.test(n)) return "outlook";
  // "Gmail + Others" is the OLDER naming for the default bucket and was being
  // missed entirely: across all four installs it left 165 of 1,158 main
  // campaigns unlabelled (measured 2026-08-26). Adding it drops that to 34,
  // and those 34 are genuinely bespoke campaigns with no ESP split
  // ("JMCC: Golf Tournament Ask", "SSP: Deans") which correctly get none.
  if (/google|gmail|custom|gsuite|workspace/.test(n)) return "default";
  return null;
}

// ── The new rules (side-aware; commit A only reads them) ─────────────────────

/**
 * A lead's bucket under the new rules, in the vocabulary of `side`: the side
 * of the campaign's install, never the lead's address.
 *   B2B, from the ESP value: Microsoft first (as the legacy rule), then
 *     mimecast, proofpoint, barracuda, cisco (or ironport), then the other
 *     gateway words (other_segs), else google_custom.
 *   B2C, from the address domain (the esp is not read), split as sideOfEmail
 *     (push-side.mjs) splits it: gmail, outlook (the Outlook family), else other.
 * Never throws: a null esp or email is fine.
 *
 * @param {unknown} esp       leads.esp
 * @param {unknown} side      "b2b" or "b2c"; any other value reads as B2B
 * @param {unknown} [email]   leads.email, read on B2C only
 * @returns {string} one of LEAD_BUCKETS[side]
 */
export function espBucket(esp, side, email) {
  if (side === "b2c") {
    const d = text(email).toLowerCase().trim().split("@")[1] ?? "";
    if (GMAIL_DOMAINS.includes(d)) return "gmail";
    if (OUTLOOK_DOMAIN_RE.test(d)) return "outlook";
    return "other";
  }
  const v = text(esp).toLowerCase();
  if (OUTLOOK_RE.test(v)) return "outlook";
  if (v.includes("mimecast")) return "mimecast";
  if (v.includes("proofpoint")) return "proofpoint";
  if (v.includes("barracuda")) return "barracuda";
  if (v.includes("cisco") || v.includes("ironport")) return "cisco";
  if (OTHER_SEG_PATTERNS.some((s) => v.includes(s))) return "other_segs";
  return "google_custom";
}

/** A "(… Client)" group: round brackets whose last word is Client. */
const CLIENT_GROUP_RE = /\([^()]*\bclient\s*\)/gi;
/** A "[… Nurture …]" group: square brackets with Nurture in them. */
const NURTURE_GROUP_RE = /\[[^[\]]*nurture[^[\]]*\]/gi;

/**
 * The label of a campaign name: the only part the new name rules read. It is
 * the text after the first ":" (the tag stands before it, as campaignTag in
 * push-attach.mjs splits it), or the whole name when there is no colon. Every
 * "(… Client)" group and every "[… Nurture …]" group is removed wherever it
 * stands, until nothing changes; then it is lower-cased with its spaces
 * collapsed. Other groups stay: "(Legacy)", "(June)", "(2)", "v2".
 *   "TAG: Gmail (Custom Homes Client) (2)"         -> "gmail (2)"
 *   "TAG: Mimecast [Nurture 1] (Cleaning Client)"  -> "mimecast"
 * Never throws.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function campaignLabel(name) {
  const n = text(name);
  const colon = n.indexOf(":");
  let label = colon >= 0 ? n.slice(colon + 1) : n;
  for (let before = ""; before !== label; ) {
    before = label;
    label = label.replace(CLIENT_GROUP_RE, " ").replace(NURTURE_GROUP_RE, " ");
  }
  return label.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * A campaign's bucket from its name under the new rules, on `side` (the side
 * of the campaign's install). Only the label is read (campaignLabel). The
 * first rule that matches wins:
 *   #  the label                                    B2B            B2C
 *   1  mimecast, proofpoint, barracuda, cisco or    that gateway   seg (takes nothing)
 *      ironport, as whole words
 *   2  "other seg(s)" or "other gateway(s)"         other_segs     seg
 *   3  a bare "seg(s)" or "gateway(s)"              seg (old)      seg
 *   4  outlook, microsoft or o365                   outlook        outlook
 *   5  the word gmail, with none of google,         google_custom  gmail
 *      custom, other(s), gsuite, workspace
 *   6  google, gmail, custom, gsuite or workspace   google_custom  default (old catch-all)
 *   7  starts with the word other(s), or has        null           other
 *      "(legacy)"
 *   8  anything else                                null           null
 * null: the name names no bucket, and campaignRole gives the campaign
 * defaultBucket(side). These are the design's deviations D1-D6 from the brief:
 * an old B2C "Google + Custom" or "Gmail + Others" is the B2C catch-all, not
 * gmail (D1); a bare "Gateway(s)" is the old catch-all, like "SEGs" (D2); a B2C
 * name with no bucket word is the catch-all (D3); rule 7 holds on B2C only (D4);
 * gateway words on B2C give seg, which no B2C lead has (D5); rule 7 needs the
 * label to start with other(s), or "(legacy)" (D6). Never throws.
 *
 * @param {unknown} name
 * @param {unknown} side   "b2b" or "b2c"; any other value reads as B2B
 * @returns {string | null}
 */
export function suggestBucketFromName(name, side) {
  const b2c = side === "b2c";
  const l = campaignLabel(name);
  if (/\bmimecast\b/.test(l)) return b2c ? "seg" : "mimecast";
  if (/\bproofpoint\b/.test(l)) return b2c ? "seg" : "proofpoint";
  if (/\bbarracuda\b/.test(l)) return b2c ? "seg" : "barracuda";
  if (/\b(cisco|ironport)\b/.test(l)) return b2c ? "seg" : "cisco";
  if (/\bother\s+(segs?|gateways?)\b/.test(l)) return b2c ? "seg" : "other_segs";
  if (/\bsegs?\b|\bgateways?\b/.test(l)) return "seg";
  if (/outlook|microsoft|o365/.test(l)) return "outlook";
  if (/\bgmail\b/.test(l) && !/google|custom|\bothers?\b|gsuite|workspace/.test(l)) return b2c ? "gmail" : "google_custom";
  if (/google|gmail|custom|gsuite|workspace/.test(l)) return b2c ? "default" : "google_custom";
  if (b2c && (/^others?\b/.test(l) || l.includes("(legacy)"))) return "other";
  return null;
}

/**
 * The role of a campaign whose name names no bucket: google_custom on B2B,
 * the old catch-all default on B2C.
 *
 * @param {unknown} side
 * @returns {string}
 */
export function defaultBucket(side) {
  return side === "b2c" ? "default" : "google_custom";
}

/**
 * A campaign's role on `side`: the bucket it carries when that bucket is valid
 * there (one of the side's lead buckets, seg or default), else its name's
 * (suggestBucketFromName), else defaultBucket(side). A default on B2B counts
 * as google_custom. Never throws.
 *
 * @param {{ name?: unknown, bucket?: unknown } | null | undefined} campaign
 * @param {unknown} side
 * @returns {string}
 */
export function campaignRole(campaign, side) {
  const s = sideKey(side);
  const c = campaign !== null && typeof campaign === "object" ? campaign : {};
  const given = typeof c.bucket === "string" && ROLES[s].includes(c.bucket) ? c.bucket : null;
  const role = given ?? suggestBucketFromName(c.name, s) ?? defaultBucket(s);
  return s === "b2b" && role === "default" ? "google_custom" : role;
}

/** The positions in `roles` of the campaigns that take `bucket`: its exact receivers, else the catch-alls that cover it. */
function takersOf(roles, bucket, s) {
  if (!LEAD_BUCKETS[s].includes(bucket)) return [];
  const exact = roles.flatMap((r, i) => (r === bucket ? [i] : []));
  if (exact.length > 0) return exact;
  const takes = CATCH_ALL_TAKES[s];
  return roles.flatMap((r, i) => (has(takes, r) && takes[r].includes(bucket) ? [i] : []));
}

/**
 * The receivers rule. The campaigns of one install (S) that take lead bucket
 * `bucket` on `side`:
 *   1. the exact receivers, the campaigns whose role is that bucket;
 *   2. if there are none, the old catch-alls that cover it: seg on B2B for the
 *      gateway buckets, default on B2C for gmail and other;
 *   3. if there are none either, nothing.
 * Which campaigns S holds (paused ones, archived ones) is the caller's choice.
 * Returns the caller's own campaign objects, in their order; a bucket that is
 * not one of the side's lead buckets has no receivers. Never throws.
 *
 * @template C
 * @param {C[] | null | undefined} campaigns  one install's campaigns ({ name, bucket? })
 * @param {unknown} bucket                    a lead bucket of the side
 * @param {unknown} side
 * @returns {C[]}
 */
export function receivers(campaigns, bucket, side) {
  const s = sideKey(side);
  const list = campaignsOf(campaigns);
  return takersOf(list.map((c) => campaignRole(c, s)), bucket, s).map((i) => list[i]);
}

/**
 * The routing of one install's campaigns S on `side`, by the receivers rule:
 *   entries     each campaign with its role and its covers (the lead buckets
 *               it receives), in the caller's order;
 *   clashes     the lead buckets with two or more receivers, grouped by the set
 *               of receivers: two old SEGs and no gateway campaign are one
 *               clash with five buckets, not five clashes. The receivers of a
 *               clash share one role;
 *   unreceived  the lead buckets that no campaign receives.
 * Entries of the list that are not objects are left out. Never throws.
 *
 * @template C
 * @param {C[] | null | undefined} campaigns  one install's campaigns ({ name, bucket? })
 * @param {unknown} side
 * @returns {{ side: string, entries: Array<{ campaign: C, role: string, covers: string[] }>,
 *             clashes: Array<{ role: string, buckets: string[], campaigns: C[] }>, unreceived: string[] }}
 */
export function routingPlan(campaigns, side) {
  const s = sideKey(side);
  const list = campaignsOf(campaigns);
  const roles = list.map((c) => campaignRole(c, s));
  const covers = list.map(() => []);
  const clashes = new Map();
  const unreceived = [];
  for (const b of LEAD_BUCKETS[s]) {
    const takers = takersOf(roles, b, s);
    if (takers.length === 0) unreceived.push(b);
    for (const i of takers) covers[i].push(b);
    if (takers.length < 2) continue;
    const key = takers.join(",");
    if (!clashes.has(key)) clashes.set(key, { role: roles[takers[0]], buckets: [], campaigns: takers.map((i) => list[i]) });
    clashes.get(key).buckets.push(b);
  }
  return {
    side: s,
    entries: list.map((campaign, i) => ({ campaign, role: roles[i], covers: covers[i] })),
    clashes: [...clashes.values()],
    unreceived,
  };
}

/**
 * Does the name give, on `side`, a role that exists only in the new set
 * (NEW_ONLY_BUCKETS)? Such a campaign was named for the per-provider routing,
 * so a batch naming one without a routing stamp came from a reverted commit B
 * or a script run from an old checkout. With no side ("b2b" or "b2c"), true
 * when either side reads the name so: the cautious answer. Never throws.
 *
 * @param {unknown} name
 * @param {unknown} [side]
 * @returns {boolean}
 */
export function isNewOnlyName(name, side) {
  const sides = side === "b2b" || side === "b2c" ? [side] : ["b2b", "b2c"];
  return sides.some((s) => NEW_ONLY_BUCKETS.includes(suggestBucketFromName(name, s)));
}

/**
 * A bucket as operators name its campaigns: "Google + Custom", "Outlook",
 * "Proofpoint", "Mimecast", "Barracuda", "Cisco", "Other SEGs", "Gmail",
 * "Other (Legacy)", and "SEG" for the old B2B catch-all. default reads
 * "Google + Custom" on B2B and with no side (as every label did before the
 * sides), "old catch-all" on B2C. Anything else comes back as text. Never throws.
 *
 * @param {unknown} bucket
 * @param {unknown} [side]
 * @returns {string}
 */
export function bucketLabel(bucket, side) {
  if (bucket === "default") return side === "b2c" ? "old catch-all" : "Google + Custom";
  return typeof bucket === "string" && has(LABELS, bucket) ? LABELS[bucket] : text(bucket);
}
