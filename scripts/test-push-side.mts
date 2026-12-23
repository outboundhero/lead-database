// The B2B/B2C routing guard. This is the test that would have caught the
// 2026-09-24 incident: 1,745,235 company addresses pushed into B2C campaigns,
// 271,587 freemail addresses into B2B campaigns, and 822,977 leads attached to
// BOTH workspaces at once.
//
//   npx tsx --env-file=.env.local scripts/test-push-side.mts
//
// The live pass asserts the worker's definition of a side is IDENTICAL to the
// one fn_lead_filter_conditions uses when the leads were selected — the two
// drifting apart is what caused the incident in the first place.
//
// Also the worker's ESP routing reader of TASK-5B Step 2, commit A (routeLead)
// and its stop for stale script batches (staleScriptBatchReason): a batch
// queued before commit B routes exactly as it did (against a copy of the
// worker's rule as it stood), commit B's routing stamps, a batch that names
// the per-provider campaigns without one, the bucket of the skip reason, the
// one-install fallback, and junk input. Everything before the live pass is
// pure, and runs without a database:
//
//   npx tsx scripts/test-push-side.mts
import { Client } from "pg";
import { installRole } from "./lib/bison-groups.mjs";
import { repushPushOptions } from "./lib/bounce-recovery-repush.mjs";
import { REPUSH_SOURCE } from "./lib/bounce-recovery-source.mjs";
import { REFILL_SOURCE, SWAP_SOURCE } from "./lib/cap-push-sources.mjs";
import { batchCampaign, refillPushOptions } from "./lib/campaign-refill.mjs";
import { swapPushOptions, undoPushOptions } from "./lib/campaign-swap.mjs";
import { isNewOnlyName, legacyBucketFromName, routingPlan, suggestBucketFromName } from "./lib/esp-bucket.mjs";
import {
  sideOfEmail, sideOfCampaign, campaignsForLead, savedSidesOf, routeLead, staleScriptBatchReason, SCRIPT_BATCH_SOURCES, STALE_SCRIPT_REASON,
} from "./lib/push-side.mjs";
import { overflowStamps } from "./lib/campaign-overflow.mjs";

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
};

const FREE = new Set(["gmail.com", "yahoo.com", "aol.com", "hotmail.com", "outlook.com"]);
const TAG = "CCOC";
const SIDES = new Map([
  [`${TAG}|app.facilityreach.com`, "b2b"],
  [`${TAG}|personal.outboundclean.com`, "b2c"],
]);
const b2bCamp = { id: 370, instance_url: "app.facilityreach.com", side: "b2b" };
const b2cCamp = { id: 334, instance_url: "personal.outboundclean.com", side: "b2c" };
const unstampedB2b = { id: 370, instance_url: "app.facilityreach.com" };
const unstampedB2c = { id: 334, instance_url: "personal.outboundclean.com" };
const orphan = { id: 999, instance_url: "app.unknown-install.com" };

console.log("a side is decided by the DOMAIN, never by the mailbox name");
eq("a person at a company is B2B", sideOfEmail("john.smith@acmecorp.com", FREE), "b2b");
eq("a role mailbox at a company is B2B", sideOfEmail("info@acmecorp.com", FREE), "b2b");
eq("a person on gmail is B2C", sideOfEmail("john.smith@gmail.com", FREE), "b2c");
eq("a role mailbox on gmail is B2C", sideOfEmail("info@gmail.com", FREE), "b2c");
eq("case and padding do not matter", sideOfEmail("  John@GMAIL.com ", FREE), "b2c");
eq("a malformed address is treated as B2B, not freemail", sideOfEmail("not-an-email", FREE), "b2b");

console.log("\nthe exact cases from the incident");
const run = (email: string, campaigns: unknown[]) =>
  campaignsForLead({ campaigns, email, clientTag: TAG, freemailDomains: FREE, instanceSide: SIDES });
eq("kimberly.wolff@arm.com goes ONLY to the B2B campaign",
  run("kimberly.wolff@arm.com", [b2bCamp, b2cCamp]).targets.map((c: { id: number }) => c.id), [370]);
eq("a gmail address goes ONLY to the B2C campaign",
  run("someone@gmail.com", [b2bCamp, b2cCamp]).targets.map((c: { id: number }) => c.id), [334]);
eq("no lead is ever attached to both",
  run("kimberly.wolff@arm.com", [b2bCamp, b2cCamp]).targets.length, 1);

console.log("\ncampaigns with no stamped side");
eq("resolved from the client's installs", sideOfCampaign(unstampedB2b, TAG, SIDES), "b2b");
eq("unstamped campaigns still route correctly",
  run("john@acmecorp.com", [unstampedB2b, unstampedB2c]).targets.map((c: { id: number }) => c.id), [370]);
eq("an unknown install has no side", sideOfCampaign(orphan, TAG, SIDES), null);

console.log("\nREFUSING is the fallback, never 'send it to both'");
const refused = run("john@acmecorp.com", [unstampedB2b, orphan]);
eq("two installs + an unresolvable side is refused", typeof refused.refuse, "string");
eq("and nothing is targeted", refused.targets, undefined);
eq("a single-install batch is never refused",
  typeof run("john@acmecorp.com", [unstampedB2c]).refuse, "undefined");

console.log("\none-install batches keep the split for a client with BOTH installs saved (2026-12-12)");
// A client's B2B campaigns were all archived in Bison, so the export popup could
// only tick its B2C set; a push from it sent business addresses into B2C.
const ids = (r: { targets?: Array<{ id: number }> }) => r.targets?.map((c) => c.id);
eq("a company address in a B2C-only batch gets no campaign", ids(run("john@acmecorp.com", [unstampedB2c])), []);
eq("... and is reported as a B2B lead (the worker's skip reason)", run("john@acmecorp.com", [unstampedB2c]).side, "b2b");
eq("a gmail address in a B2C-only batch goes to it", ids(run("someone@gmail.com", [unstampedB2c])), [334]);
eq("a gmail address in a B2B-only batch gets no campaign", ids(run("someone@gmail.com", [unstampedB2b])), []);
eq("a company address in a B2B-only batch goes to it", ids(run("john@acmecorp.com", [unstampedB2b])), [370]);
eq("stamped campaigns behave the same (B2C-only, company address)", ids(run("john@acmecorp.com", [b2cCamp])), []);
eq("three B2C campaigns on one install: a company address gets none of them",
  ids(run("john@acmecorp.com", [
    { id: 801, instance_url: "personal.outboundclean.com" },
    { id: 802, instance_url: "personal.outboundclean.com" },
    { id: 803, instance_url: "personal.outboundclean.com" },
  ])), []);
eq("never a target outside the batch", (ids(run("someone@gmail.com", [unstampedB2c])) ?? []).every((id) => id === 334), true);

console.log("\nthe old one-install rule stands where there is nothing to split against");
const runWith = (email: string, campaigns: unknown[], sides: Map<string, string>, tag: string | null = TAG) =>
  campaignsForLead({ campaigns, email, clientTag: tag, freemailDomains: FREE, instanceSide: sides });
const onlyB2b = new Map([[`${TAG}|app.facilityreach.com`, "b2b"]]);
eq("client with only its B2B install saved: a gmail address still goes to its B2B campaign",
  ids(runWith("someone@gmail.com", [unstampedB2b], onlyB2b)), [370]);
eq("client with no installs saved: every lead goes to the one install",
  ids(runWith("john@acmecorp.com", [unstampedB2c], new Map())), [334]);
eq("no client tag on the batch: every lead goes to the one install",
  ids(runWith("john@acmecorp.com", [unstampedB2c], SIDES, null)), [334]);
eq("a campaign on neither saved install (side unknown): every lead goes to it",
  ids(runWith("someone@gmail.com", [orphan], SIDES)), [999]);
eq("another client's saved installs never count (tag prefix is exact)",
  ids(runWith("john@acmecorp.com", [unstampedB2c], new Map([
    [`${TAG}X|app.facilityreach.com`, "b2b"], [`${TAG}|personal.outboundclean.com`, "b2c"],
  ]))), [334]);
eq("savedSidesOf reads both sides of the client", [...savedSidesOf(TAG, SIDES)].sort(), ["b2b", "b2c"]);
eq("savedSidesOf: no tag, no sides", [...savedSidesOf(null, SIDES)], []);

// ── ESP routing: routeLead (TASK-5B Step 2, commit A) ────────────────────────

type Camp = { id: number | string; instance_url?: string; name?: string; bucket?: unknown; side?: string; routing?: unknown };
type Ctx = { tag: string | null; sides: Map<string, string> };
type SideCall = { refuse?: string; targets: Camp[]; side: string };
type Lead = { email: string; esp: string | null; email_type: string | null };

const OH = "app.outboundhero.co";            // group 1's B2B install
const PC = "personal.cleaningoutbound.com";  // group 1's B2C install
const UNK = "mail.unknown-install.example";  // an install in no group, saved on no client
const NEWI = "mail.new-install.example";     // an install in no group, saved on the client in some cases below
const FREE2 = new Set(["gmail.com", "googlemail.com", "yahoo.com", "aol.com", "icloud.com", "hotmail.com", "hotmail.co.uk", "outlook.com", "live.com"]);
const BOTH: Map<string, string> = new Map([[`TAG|${OH}`, "b2b"], [`TAG|${PC}`, "b2c"]]);
const CTX: Ctx = { tag: "TAG", sides: BOTH };                                      // both installs saved
const CTX_B2B: Ctx = { tag: "TAG", sides: new Map([[`TAG|${OH}`, "b2b"]]) };      // only the B2B install saved
const CTX_NONE: Ctx = { tag: "TAG", sides: new Map() };                            // no install saved
const CTXS: Ctx[] = [CTX, CTX_B2B, CTX_NONE, { tag: null, sides: BOTH },
  { tag: "TAG", sides: new Map([["TAG|app.facilityreach.com", "b2b"], ["TAG|personal.outboundclean.com", "b2c"]]) }];
/** An install's fixed side, as the worker passes it to routeLead (scripts/lib/bison-groups.mjs). */
const installSideOf = (d: string) => installRole(d)?.side ?? null;
const keyOf = (c: Camp) => `${c.instance_url ?? ""}|${c.id}`;
const COMPANY = "owner@acmecleaning.example";
const lead = (email: string, esp: string | null): Lead => ({ email, esp, email_type: null });

// TODAY'S ROUTING, copied as a fixed reference: espBucket of
// scripts/lib/esp-bucket.mjs and the routing block of scripts/push-worker.mjs
// (1287-1328, and the skip reason at 1342-1355) as they stood before commit A
// (origin/main 46e71f4). Every batch queued before commit B must route so.
const TODAY_SEG_PATTERNS = [
  "mimecast", "proofpoint", "barracuda", "ironscales", "abnormal", "avanan",
  "sophos", "trend micro", "trendmicro", "cisco", "ironport", "messagelabs",
  "symantec", "broadcom", "fortinet", "fortimail", "trustwave", "mxlogic",
  "mx layer", "spamtitan", "mailguard", "perception point", "agari", "area 1",
  "greathorn", "zerospam", "libraesva", "hornetsecurity", "retarus", "vipre",
];
const TODAY_OUTLOOK_RE = /microsoft|outlook|office\s*365|o365|exchange/;
function todayEspBucket(esp: unknown) {
  const v = String(esp ?? "").toLowerCase();
  if (TODAY_OUTLOOK_RE.test(v)) return "outlook";
  if (TODAY_SEG_PATTERNS.some((s) => v.includes(s))) return "seg";
  return "default";
}
/** The worker's skip reason for a lead with no target, byte for byte; "(failed) …" where it fails the lead instead. */
function skipReason(allCampaigns: Camp[], sideCall: SideCall, routed: boolean, bucket: unknown, l: Lead) {
  const sideDropped = sideCall.targets.length === 0 && allCampaigns.length > 0;
  if (sideDropped || routed) {
    const why = [
      sideDropped ? `no ${String(sideCall.side).toUpperCase()} campaign on this batch` : null,
      routed ? `no campaign for the "${bucket}" bucket` : null,
    ].filter(Boolean).join("; ");
    return `${why} (email: ${l.email_type ?? "unknown"}, esp: ${l.esp ?? "unknown"})`;
  }
  return "(failed) batch has no campaigns";
}
/** Today's worker: the campaigns a lead attaches to (before the de-duplication), the bucket and the skip reason; null when refused. */
function todayRoute(allCampaigns: Camp[], l: Lead, ctx: Ctx) {
  const routed = allCampaigns.some((c) => c.bucket);
  const bucket = routed ? todayEspBucket(l.esp) : null;
  const sideCall = campaignsForLead({
    campaigns: allCampaigns, email: l.email, clientTag: ctx.tag, freemailDomains: FREE2, instanceSide: ctx.sides,
  }) as unknown as SideCall;
  if (sideCall.refuse) return null;
  const sideTargets = new Set(sideCall.targets.map((c) => `${c.instance_url ?? ""}|${c.id}`));
  const targets = allCampaigns
    .filter((c) => sideTargets.has(`${c.instance_url ?? ""}|${c.id}`))
    .filter((c) => !routed || (c.bucket ?? "default") === bucket);
  return { targets, bucket, reason: targets.length ? null : skipReason(allCampaigns, sideCall, routed, bucket, l) };
}

/** Faults route() notices on any lead: an undefined bucket, "undefined" in a reason, a target outside the side, keys and campaigns routing apart. */
const routeFaults: string[] = [];
/**
 * A lead through the worker's two steps from commit A on: campaignsForLead,
 * then routeLead, with the side's campaigns given as the worker's keys and
 * again as the campaigns themselves (the two must agree). The skip reason is
 * the worker's, with its per-batch `routed`. null when the batch is refused.
 */
function route(batch: Camp[], l: Lead, ctx: Ctx = CTX) {
  const sideCall = campaignsForLead({
    campaigns: batch, email: l.email, clientTag: ctx.tag, freemailDomains: FREE2, instanceSide: ctx.sides,
  }) as unknown as SideCall;
  if (sideCall.refuse) return null;
  const keys = new Set(sideCall.targets.map(keyOf));
  const input = { campaigns: batch, esp: l.esp, email: l.email, clientTag: ctx.tag, instanceSide: ctx.sides, addressSide: sideCall.side, installSideOf };
  const r = routeLead({ ...input, sideTargets: keys });
  const again = routeLead({ ...input, sideTargets: sideCall.targets });
  const targets: Camp[] = r.targets;
  // The worker's `routed` is routeLead's reading of the batch: anything but unrouted (scripts/push-worker.mjs).
  const reason = targets.length ? null : skipReason(batch, sideCall, r.mode !== "unrouted", r.bucket, l);
  const fault = (what: string) => routeFaults.push(`${JSON.stringify(batch.map((c) => c.id))} ${l.email}/${l.esp}: ${what}`);
  if (r.bucket === undefined || reason?.includes("undefined")) fault(`bucket ${r.bucket}, reason ${reason}`);
  if (!targets.every((t) => keys.has(keyOf(t)) && batch.includes(t))) fault("a target outside the side's campaigns");
  if (again.targets.length !== targets.length || again.targets.some((t: Camp, i: number) => t !== targets[i]) ||
      again.bucket !== r.bucket || again.mode !== r.mode) fault("the side's keys and the side's campaigns route apart");
  return { targets, ids: targets.map((c) => c.id), bucket: r.bucket, mode: r.mode, reason };
}
const go = (batch: Camp[], email: string, esp: string | null, ctx: Ctx = CTX) => route(batch, lead(email, esp), ctx)!;
const ids2 = (batch: Camp[], email: string, esp: string | null, ctx: Ctx = CTX) => go(batch, email, esp, ctx).ids;
const todayIds = (batch: Camp[], email: string, esp: string | null, ctx: Ctx = CTX) => todayRoute(batch, lead(email, esp), ctx)!.targets.map((c) => c.id);

console.log("\nrouteLead: a batch queued before commit B routes exactly as today");
// Old names only: none gives a role of the new set on its own install's side
// ("TAG: Gmail" and "TAG: Others" do on B2C, never on B2B).
const OLD_POOL: Camp[] = [
  { id: 101, instance_url: OH, side: "b2b", name: "TAG: SEGs (Cleaning Client)", bucket: "seg" },
  { id: 102, instance_url: OH, side: "b2b", name: "TAG: Outlook (Cleaning Client)", bucket: "outlook" },
  { id: 103, instance_url: OH, side: "b2b", name: "TAG: Google + Custom (Cleaning Client)", bucket: "default" },
  { id: 104, instance_url: OH, side: "b2b", name: "TAG: Spring Event Ask" },
  { id: 105, instance_url: OH, side: "b2b", name: "TAG: Gateways", bucket: "seg" },
  { id: 106, instance_url: OH, side: "b2b", name: "TAG: Gmail", bucket: "default" },
  { id: 107, instance_url: OH, side: "b2b", name: "TAG: Others" },
  { id: 201, instance_url: PC, side: "b2c", name: "TAG: Gmail + Others", bucket: "default" },
  { id: 202, instance_url: PC, side: "b2c", name: "TAG: Outlook", bucket: "outlook" },
  { id: 203, instance_url: PC, side: "b2c", name: "TAG: SEGs", bucket: "seg" },
  { id: 204, instance_url: PC, side: "b2c", name: "TAG: Spring Other Ask" },
  { id: 205, instance_url: PC, side: "b2c", name: "TAG: Google + Custom", bucket: "default" },
  { id: 301, instance_url: UNK, name: "TAG: Google + Custom", bucket: "default" },
  { id: 302, instance_url: UNK, name: "TAG: Outlook", bucket: "outlook" },
  { id: 303, instance_url: UNK, name: "TAG: Spring Event Ask" },
  { id: 304, instance_url: UNK, name: "TAG: SEGs", bucket: "seg" },
];
eq("the fixtures' names give no role of the new set on their own install's side",
  OLD_POOL.filter((c) => isNewOnlyName(c.name, installSideOf(c.instance_url ?? "") ?? undefined)).map((c) => c.id), []);
const SWEEP_LEADS = [COMPANY, "x@gmail.com", " X@GMAIL.com ", "x@hotmail.co.uk", "x@yahoo.com", "no-at-sign", ""].flatMap((email) =>
  ["Google", "Microsoft / Outlook", "Office 365", "Mimecast", "Proofpoint", "Barracuda", "Cisco IronPort", "Sophos", "trend micro", "Zoho", "Custom",
    "Yahoo", null, ""].map((esp) => lead(email, esp)));
const oldSample: string[] = [];
const oldModes = new Set<string>();
let oldCompared = 0, oldRefused = 0, oldBad = 0;
function compareOld(batch: Camp[], l: Lead, ctx: Ctx) {
  const want = todayRoute(batch, l, ctx);
  const got = route(batch, l, ctx);
  if (want === null || got === null) {
    if ((want === null) !== (got === null)) { oldBad++; oldSample.push(`refused by one only: ${JSON.stringify(batch)}`); }
    else oldRefused++;
    return;
  }
  oldCompared++;
  oldModes.add(got.mode);
  const same = got.targets.length === want.targets.length && got.targets.every((c, i) => c === want.targets[i]);
  if (same && got.bucket === want.bucket && got.reason === want.reason) return;
  oldBad++;
  if (oldSample.length < 3) {
    oldSample.push(JSON.stringify({ batch, lead: l, tag: ctx.tag, want: { ids: want.targets.map((c) => c.id), bucket: want.bucket, reason: want.reason },
      got: { ids: got.ids, bucket: got.bucket, reason: got.reason, mode: got.mode } }));
  }
}
// Every campaign alone and every ordered pair (one campaign twice included), for every lead and every client setting.
for (const a of OLD_POOL) {
  for (const b of [null, ...OLD_POOL]) {
    const batch = b ? [{ ...a }, { ...b }] : [{ ...a }];
    for (const ctx of CTXS) for (const l of SWEEP_LEADS) compareOld(batch, l, ctx);
  }
}
// Then larger batches with the stamps varied: a side stamp missing, odd buckets
// (an API caller's, "", 0, true), string ids, an install spelled with its scheme
// or missing, and duplicates.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261216);
function pick<T>(xs: readonly T[]): T {
  return xs[Math.floor(rnd() * xs.length)];
}
const ODD_BUCKETS: unknown[] = [undefined, null, "", "seg", "outlook", "default", "zzz", 0, true];
function vary(c: Camp): Camp {
  const v: Camp = { ...c };
  if (rnd() < 0.3) delete v.side;
  if (rnd() < 0.35) v.bucket = pick(ODD_BUCKETS);
  if (rnd() < 0.5) v.id = String(c.id);
  const r = rnd();
  if (r < 0.08) v.instance_url = `https://${c.instance_url}/`;
  else if (r < 0.12 && !isNewOnlyName(c.name)) delete v.instance_url; // a name new on B2C keeps the install that makes it B2B
  return v;
}
for (let n = 0; n < 4000; n++) {
  const batch = Array.from({ length: 1 + Math.floor(rnd() * 7) }, () => vary(pick(OLD_POOL)));
  for (let k = 0; k < 8; k++) compareOld(batch, pick(SWEEP_LEADS), pick(CTXS));
}
eq(`${oldCompared} leads route exactly as today: the same campaign objects in the same order, the same bucket and the same skip reason`,
  { bad: oldBad, sample: oldSample }, { bad: 0, sample: [] });
eq("... each batch read as unrouted or by today's rule (v1), never another way", [...oldModes].sort(), ["unrouted", "v1"]);
eq(`... and the ${oldRefused} refused ones stay refused (campaignsForLead decides them, before routeLead)`, oldRefused > 0, true);

// The campaigns of one client's two installs under their new names, and some old ones.
const N = {
  gc: { id: 11, instance_url: OH, side: "b2b", name: "TAG: Google + Custom (Cleaning Client)" },
  ol: { id: 12, instance_url: OH, side: "b2b", name: "TAG: Outlook (Cleaning Client)" },
  pp: { id: 13, instance_url: OH, side: "b2b", name: "TAG: Proofpoint (Cleaning Client)" },
  mc: { id: 14, instance_url: OH, side: "b2b", name: "TAG: Mimecast (Cleaning Client)" },
  bc: { id: 15, instance_url: OH, side: "b2b", name: "TAG: Barracuda (Cleaning Client)" },
  ci: { id: 16, instance_url: OH, side: "b2b", name: "TAG: Cisco (Cleaning Client)" },
  os: { id: 17, instance_url: OH, side: "b2b", name: "TAG: Other SEGs (Cleaning Client)" },
  seg: { id: 18, instance_url: OH, side: "b2b", name: "TAG: SEGs (Cleaning Client)" },
  ask: { id: 19, instance_url: OH, side: "b2b", name: "TAG: Spring Event Ask" },
  gm: { id: 21, instance_url: PC, side: "b2c", name: "TAG: Gmail (Cleaning Client)" },
  ol2: { id: 22, instance_url: PC, side: "b2c", name: "TAG: Outlook (Cleaning Client)" },
  oth: { id: 23, instance_url: PC, side: "b2c", name: "TAG: Other (Legacy) (Cleaning Client)" },
  gmo: { id: 24, instance_url: PC, side: "b2c", name: "TAG: Gmail + Others" },
  others: { id: 25, instance_url: PC, side: "b2c", name: "TAG: Others" },
} satisfies Record<string, Camp>;
const B2B_NEW: Camp[] = [N.gc, N.ol, N.pp, N.mc, N.bc, N.ci, N.os];
const B2C_NEW: Camp[] = [N.gm, N.ol2, N.oth];
/**
 * Commit B's stamp, made as the design says B makes it: each campaign's role
 * and covers over S, its install's campaigns (the batch, unless given), and
 * the role as its bucket when the name names one.
 */
function v2(batch: Camp[], S: Camp[] = batch): Camp[] {
  return batch.map((c) => {
    const side = c.side;
    const e = routingPlan(S.filter((s) => s.instance_url === c.instance_url), side).entries.find((x) => x.campaign === c);
    if (!e) throw new Error(`fixture: campaign ${c.id} is not in S`);
    return { ...c, ...(suggestBucketFromName(c.name, side) ? { bucket: e.role } : {}), routing: { v: 2, side, covers: e.covers } };
  });
}
/** Today's stamp, and a reverted commit B's: the bucket legacyBucketFromName reads in the whole name; none when it reads none. */
function v1(batch: Camp[]): Camp[] {
  return batch.map((c) => {
    const b = legacyBucketFromName(c.name);
    return b ? { ...c, bucket: b } : { ...c };
  });
}
/** Copies of the campaigns without their side stamp: each side then has to come from the saved installs or the install. */
function withoutSide(batch: Camp[]): Camp[] {
  return batch.map((c) => {
    const copy = { ...c };
    delete copy.side;
    return copy;
  });
}

console.log("\nrouteLead: commit B's routing stamps (v2)");
const full = [...v2(B2B_NEW), ...v2(B2C_NEW)];
const B2B_ESPS: Array<[string | null, number]> = [["Google", 11], ["Zoho", 11], ["Yahoo", 11], ["Custom", 11], [null, 11], ["Microsoft / Outlook", 12],
  ["Office 365", 12], ["Proofpoint", 13], ["Mimecast", 14], ["Barracuda", 15], ["Cisco IronPort", 16], ["IronPort", 16], ["Sophos", 17], ["trend micro", 17]];
eq("a company lead goes to the campaign of its own bucket only, read from its esp",
  B2B_ESPS.map(([esp]) => [esp, ids2(full, COMPANY, esp)]), B2B_ESPS.map(([esp, id]) => [esp, [id]]));
eq("... and reports that bucket, read as v2",
  [go(full, COMPANY, "Cisco IronPort").bucket, go(full, COMPANY, "Sophos").bucket, go(full, COMPANY, null).bucket, go(full, COMPANY, null).mode],
  ["cisco", "other_segs", "google_custom", "v2"]);
const B2C_LEADS: Array<[string, string | null, number]> = [["x@gmail.com", "Google", 21], ["x@googlemail.com", null, 21], [" X@GMAIL.com ", "Google", 21],
  ["x@gmail.com", "Microsoft / Outlook", 21], ["x@hotmail.co.uk", "Microsoft / Outlook", 22], ["x@hotmail.com", "Google", 22], ["x@live.com", null, 22],
  ["x@yahoo.com", "Yahoo", 23], ["x@aol.com", "Mimecast", 23], ["x@icloud.com", null, 23]];
eq("a freemail lead goes by its address on the B2C install, whatever its esp says",
  B2C_LEADS.map(([email, esp]) => [email, esp, ids2(full, email, esp)]), B2C_LEADS.map(([email, esp, id]) => [email, esp, [id]]));
// The hold: a share picks Active and Draft campaigns only, so a paused
// Proofpoint is left out of the batch, but the covers were worked out over
// every campaign of the install (S), Proofpoint included.
const S = [N.seg, N.gc, N.ol, N.pp];
const share = v2([N.seg, N.gc, N.ol], S);
eq("the hold: the old SEGs' covers leave out proofpoint, whose own campaign exists but is not in the batch",
  (share[0].routing as { covers: string[] }).covers, ["mimecast", "barracuda", "cisco", "other_segs"]);
eq("... so a Proofpoint lead gets no campaign and is skipped with its own bucket (a share holds it and retries)",
  [ids2(share, COMPANY, "Proofpoint"), go(share, COMPANY, "Proofpoint").reason],
  [[], 'no campaign for the "proofpoint" bucket (email: unknown, esp: Proofpoint)']);
eq("... a Mimecast lead still goes to the old SEGs", ids2(share, COMPANY, "Mimecast"), [18]);
eq("... where today's stamps on the same campaigns send the Proofpoint lead to the old SEGs", todayIds(v1([N.seg, N.gc, N.ol]), COMPANY, "Proofpoint"), [18]);
eq("nothing is inferred: a campaign without a routing stamp in a stamped batch takes no lead",
  [ids2([...v2([N.gc, N.ol]), N.ask], COMPANY, "Google"), ids2([...v2([N.ol]), { ...N.gc, bucket: "default" }], COMPANY, "Google")], [[11], []]);
const BAD_STAMPS: unknown[] = [{ v: 1, side: "b2b", covers: ["google_custom"] }, { v: "2", side: "b2b", covers: ["google_custom"] },
  { v: 2, covers: ["google_custom"] }, { v: 2, side: "B2B", covers: ["google_custom"] }, { v: 2, side: "b2b", covers: "google_custom" },
  { v: 2, side: "b2b", covers: null }, { v: 2, side: "b2b" }, [], {}];
eq("a stamp that is not { v: 2, side, covers } takes no lead either, and is not guessed at",
  BAD_STAMPS.map((routing) => ids2([{ ...N.gc, bucket: "google_custom", routing }], COMPANY, "Google")), BAD_STAMPS.map(() => []));
eq("the stamp is read, not the bucket next to it", ids2([{ ...N.gc, bucket: "seg", routing: { v: 2, side: "b2b", covers: ["google_custom"] } }], COMPANY, "Google"), [11]);
const stampsOnly = [{ ...N.ask, routing: { v: 2, side: "b2b", covers: ["google_custom"] } }, { ...N.ol, routing: { v: 2, side: "b2b", covers: ["outlook"] } }];
eq("a batch is read by its stamps even where no campaign carries a bucket", [ids2(stampsOnly, COMPANY, "Google"), go(stampsOnly, COMPANY, "Google").mode], [[19], "v2"]);
// One install nobody knows, a client with none saved: only the stamp says the side.
const unknownStamped = [{ id: 61, instance_url: UNK, name: "TAG: Google + Custom", bucket: "google_custom", routing: { v: 2, side: "b2b", covers: ["google_custom"] } }];
eq("the stamp's side is the one read, even where nothing else knows the install: a gmail lead with esp Google is a B2B google_custom lead there",
  [ids2(unknownStamped, "x@gmail.com", "Google", CTX_NONE), ids2(unknownStamped, "x@gmail.com", "Mimecast", CTX_NONE)], [[61], []]);

console.log("\nrouteLead: a batch with no bucket and no stamp stays unrouted, whatever its campaigns are called");
// Commit B's put-back and swap batches name one campaign with no bucket (the
// campaign was chosen per contact): every lead of the side goes to it.
eq("a put-back into a new Proofpoint campaign: every lead of the side goes there, as today",
  [go([N.pp], COMPANY, "Google").ids, go([N.pp], COMPANY, "Google").mode, go([N.pp], COMPANY, "Google").bucket, todayIds([N.pp], COMPANY, "Google")],
  [[13], "unrouted", null, [13]]);
eq("... and into a new Gmail campaign", [ids2([N.gm], "x@yahoo.com", "Yahoo"), ids2([N.gm, N.oth], "x@gmail.com", null)], [[21], [21, 23]]);

console.log("\nrouteLead: a batch that names the new set without a routing stamp (a reverted commit B, a script from an old checkout)");
const revertedB2b = v1(B2B_NEW);
eq("today's rules stamp the new B2B names: no bucket for Proofpoint, Mimecast, Barracuda and Cisco, seg for Other SEGs",
  revertedB2b.map((c) => c.bucket ?? null), ["default", "outlook", null, null, null, null, "seg"]);
eq("... so today's rule would send a Google lead into all four gateway campaigns as default", todayIds(revertedB2b, COMPANY, "Google"), [11, 13, 14, 15, 16]);
eq("routeLead reads the names instead: each company lead to its own campaign only",
  B2B_ESPS.map(([esp]) => [esp, ids2(revertedB2b, COMPANY, esp)]), B2B_ESPS.map(([esp, id]) => [esp, [id]]));
eq("... read as v1-names", go(revertedB2b, COMPANY, "Google").mode, "v1-names");
const revertedB2c = v1(B2C_NEW);
eq("on B2C today's rule would send a gmail lead to Gmail and to Other (Legacy), both read as default", todayIds(revertedB2c, "x@gmail.com", "Google"), [21, 23]);
eq("routeLead sends each freemail lead by its address",
  B2C_LEADS.map(([email, esp]) => [email, esp, ids2(revertedB2c, email, esp)]), B2C_LEADS.map(([email, esp, id]) => [email, esp, [id]]));
const gmailAndOld = v1([N.gm, N.gmo]);
eq("the buckets the old rules stored are not read: Gmail (stamped default) is Gmail, the old Gmail + Others takes the rest",
  [ids2(gmailAndOld, "x@gmail.com", "Google"), ids2(gmailAndOld, "x@yahoo.com", "Yahoo"), ids2(gmailAndOld, "x@hotmail.com", null)], [[21], [24], []]);
const segAndMimecast = v1([N.seg, N.mc, N.gc]);
eq("an old SEGs next to a new Mimecast: Mimecast to Mimecast, other gateways to the old SEGs, Google to Google + Custom",
  [ids2(segAndMimecast, COMPANY, "Mimecast"), ids2(segAndMimecast, COMPANY, "Proofpoint"), ids2(segAndMimecast, COMPANY, "Google")], [[14], [18], [11]]);
eq("... where today's rule put Google leads into the Mimecast campaign too", todayIds(segAndMimecast, COMPANY, "Google"), [14, 11]);
// routeLead only narrows the side's campaigns it is given; the covers come from
// every campaign of the batch on the install, so a Proofpoint campaign that is
// not among them still keeps the old SEGs from taking its leads (the hold).
const segPp = v1([N.seg, N.pp, N.gc]);
const notGiven = routeLead({ campaigns: segPp, sideTargets: new Set([keyOf(segPp[0]), keyOf(segPp[2])]), esp: "Proofpoint", email: COMPANY,
  clientTag: "TAG", instanceSide: BOTH, addressSide: "b2b", installSideOf });
eq("covers come from all of the batch's campaigns on the install, not only those given as the lead's side",
  [notGiven.targets.map((c: Camp) => c.id), notGiven.bucket, notGiven.mode], [[], "proofpoint", "v1-names"]);
// The side a campaign's name is read on: its own (its stamp, else the client's
// saved installs), else its install's fixed side, else the lead's address. A
// company lead with esp Mimecast shows it: on B2B it is a mimecast lead and
// goes to Mimecast; on B2C it is an "other" lead that neither campaign takes.
const sided = (over: Partial<Camp>) => [{ id: 41, name: "TAG: Gmail", bucket: "default", ...over }, { id: 43, name: "TAG: Mimecast", ...over }] as Camp[];
const readOn = (batch: Camp[], ctx: Ctx) => { const r = go(batch, COMPANY, "Mimecast", ctx); return [r.ids, r.bucket, r.mode]; };
const ON_B2B = [[43], "mimecast", "v1-names"], ON_B2C = [[], "other", "v1-names"];
eq("the campaign's side stamp comes first", [readOn(sided({ instance_url: UNK, side: "b2c" }), CTX_B2B), readOn(sided({ instance_url: OH, side: "b2c" }), CTX_NONE)],
  [ON_B2C, ON_B2C]);
eq("... then the client's saved installs", [readOn(sided({ instance_url: NEWI }), { tag: "TAG", sides: new Map([[`TAG|${NEWI}`, "b2c"]]) }),
  readOn(sided({ instance_url: NEWI }), { tag: "TAG", sides: new Map([[`TAG|${NEWI}`, "b2b"]]) })], [ON_B2C, ON_B2B]);
eq("... then the install's fixed side", [readOn(sided({ instance_url: PC }), CTX_NONE), readOn(sided({ instance_url: OH }), CTX_NONE),
  readOn(sided({ instance_url: `https://${PC.toUpperCase()}/` }), CTX_NONE)], [ON_B2C, ON_B2B, ON_B2C]);
eq("... else the lead's address side", [readOn(sided({ instance_url: UNK }), CTX_NONE), go(sided({ instance_url: UNK }), "x@gmail.com", "Google", CTX_NONE).ids],
  [ON_B2B, [41]]);
const gatewayUnknown = v1([{ id: 51, instance_url: UNK, name: "TAG: Mimecast" }, { id: 52, instance_url: UNK, name: "TAG: Outlook" }]);
eq("on an install whose side nobody knows, today's rule sends a gmail lead into the Mimecast campaign as default",
  todayIds(gatewayUnknown, "x@gmail.com", "Google", CTX_NONE), [51]);
eq("... routeLead never sends default into a gateway campaign: the gmail lead gets none, a Mimecast lead goes there",
  [go(gatewayUnknown, "x@gmail.com", "Google", CTX_NONE).ids, go(gatewayUnknown, "x@gmail.com", "Google", CTX_NONE).mode,
    ids2(gatewayUnknown, COMPANY, "Mimecast", CTX_NONE), ids2(gatewayUnknown, COMPANY, "Microsoft / Outlook", CTX_NONE)], [[], "v1-names", [51], [52]]);
const mixed = [...v1([N.seg, N.gc, N.ol]), ...v1([N.gm, N.ol2])];
eq("the reading is decided per batch: a new Gmail on the B2C install puts the whole batch on its names", go(mixed, COMPANY, "Google").mode, "v1-names");
eq("... and the company leads on the old B2B names go where today's rule sends them",
  B2B_ESPS.map(([esp]) => ids2(mixed, COMPANY, esp)), B2B_ESPS.map(([esp]) => todayIds(mixed, COMPANY, esp)));
const othersOld = v1([N.gmo, N.others]);
eq("an old B2C \"TAG: Others\" gives Other, a role of the new set (the step-0 name audit lists such names before commit A ships)",
  [isNewOnlyName(N.others.name, "b2c"), go(othersOld, "x@yahoo.com", "Yahoo").mode], [true, "v1-names"]);
eq("... so a yahoo lead goes to it alone, where today's rule sent it to both, each read as default",
  [ids2(othersOld, "x@yahoo.com", "Yahoo"), todayIds(othersOld, "x@yahoo.com", "Yahoo"), ids2(othersOld, "x@gmail.com", "Google")], [[25], [24, 25], [24]]);

console.log("\nrouteLead: the bucket of the skip reason when the lead's side has no campaign (sideDropped)");
eq("v2: a gmail lead in a batch of B2B campaigns only reports its B2C bucket",
  go(v2(B2B_NEW), "x@gmail.com", "Google").reason, 'no B2C campaign on this batch; no campaign for the "gmail" bucket (email: unknown, esp: Google)');
eq("v2: a company lead in a batch of B2C campaigns only reports its B2B bucket",
  go(v2(B2C_NEW), COMPANY, "Mimecast").reason, 'no B2B campaign on this batch; no campaign for the "mimecast" bucket (email: unknown, esp: Mimecast)');
eq("v1-names: the same, in the address side's words",
  [go(revertedB2c, COMPANY, "Proofpoint").mode, go(revertedB2c, COMPANY, "Proofpoint").reason],
  ["v1-names", 'no B2B campaign on this batch; no campaign for the "proofpoint" bucket (email: unknown, esp: Proofpoint)']);
eq("v1: today's bucket, as today", [go(v1([N.gmo, N.ol2]), COMPANY, "Proofpoint").reason, todayRoute(v1([N.gmo, N.ol2]), lead(COMPANY, "Proofpoint"), CTX)!.reason],
  Array(2).fill('no B2B campaign on this batch; no campaign for the "seg" bucket (email: unknown, esp: Proofpoint)'));
eq("unrouted: no bucket and no bucket in the reason, as today",
  [go([N.ask], "x@gmail.com", "Google").bucket, go([N.ask], "x@gmail.com", "Google").reason], [null, "no B2C campaign on this batch (email: unknown, esp: Google)"]);

console.log("\nrouteLead: the one-install fallback (the client has only its B2B install saved)");
eq("today's stamps: a gmail lead with esp Google goes to Google + Custom", ids2(v1([N.seg, N.gc, N.ol]), "x@gmail.com", "Google", CTX_B2B), [11]);
eq("v2: the stamp's side decides, not the address: Google + Custom, in B2B words",
  [ids2(v2(B2B_NEW), "x@gmail.com", "Google", CTX_B2B), go(v2(B2B_NEW), "x@gmail.com", "Google", CTX_B2B).bucket], [[11], "google_custom"]);
const unstampedB2bNew = withoutSide(revertedB2b);
eq("v1-names: the install's side decides, stamped or read from the saved install",
  [ids2(revertedB2b, "x@gmail.com", "Google", CTX_B2B), ids2(unstampedB2bNew, "x@gmail.com", "Google", CTX_B2B),
    go(unstampedB2bNew, "x@gmail.com", "Google", CTX_B2B).bucket, ids2(unstampedB2bNew, "x@gmail.com", "Mimecast", CTX_B2B)],
  [[11], [11], "google_custom", [14]]);

console.log("\nrouteLead: never a target outside the side's campaigns, never an undefined bucket");
// Random batches of old and new campaigns, stamped every way, through every client setting.
const MIXED_POOL: Camp[] = [...OLD_POOL, ...B2B_NEW, ...B2C_NEW, N.seg, N.gmo, N.ask, ...v2(B2B_NEW), ...v2(B2C_NEW), ...v1(B2B_NEW), ...v1(B2C_NEW)];
const mixedModes = new Set<string>();
for (let n = 0; n < 3000; n++) {
  const batch = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => vary(pick(MIXED_POOL)));
  for (let k = 0; k < 6; k++) {
    const r = route(batch, pick(SWEEP_LEADS), pick(CTXS));
    if (r) mixedModes.add(r.mode);
  }
}
eq("random batches were read every way but error", [...mixedModes].sort(), ["unrouted", "v1", "v1-names", "v2"]);
eq("no lead routed in this test got an undefined bucket, a target outside its side's campaigns, or a different answer for keys and campaigns",
  { faults: routeFaults.length, sample: routeFaults.slice(0, 3) }, { faults: 0, sample: [] });

console.log("\nrouteLead: junk never throws");
const boom = () => new Proxy({}, { get() { throw new Error("boom"); } });
const JUNK: unknown[] = [undefined, null, 0, 1, NaN, true, "", " ", "b2c", "TAG: Mimecast", {}, [], [null], [{}], Object.create(null), Symbol("junk"),
  () => 1, new Map(), new Set(["|1"]), new Date(0), BigInt(10), { id: Symbol("id") }, [{ id: Symbol("id"), bucket: "seg" }],
  [{ id: 1, name: Object.create(null), bucket: "seg" }], [{ id: 1, routing: { v: 2, side: "b2b", covers: null } }], [{ id: 1, routing: [] }], boom(), [boom()],
  [{ id: 1, bucket: "seg", name: "TAG: Mimecast", instance_url: Object.create(null) }]];
const callRoute = routeLead as unknown as (p: unknown) => { targets: unknown; bucket: unknown; mode: unknown };
const BASE = { campaigns: full, sideTargets: new Set(full.map(keyOf)), esp: "Mimecast", email: COMPANY, clientTag: "TAG", instanceSide: BOTH,
  addressSide: "b2b", installSideOf } as Record<string, unknown>;
const FIELDS = Object.keys(BASE);
const MODES = ["unrouted", "v2", "v1-names", "v1", "error"];
const junkFaults: string[] = [];
let junkCalls = 0;
const tryRoute = (p: unknown, what: () => string) => {
  junkCalls++;
  try {
    const r = callRoute(p);
    if (!Array.isArray(r.targets) || !(r.bucket === null || typeof r.bucket === "string") || !MODES.includes(String(r.mode))) junkFaults.push(`${what()}: shape`);
  } catch (e) {
    junkFaults.push(`${what()}: ${e}`);
  }
};
for (const j of JUNK) tryRoute(j, () => "routeLead(junk)");
for (const f of FIELDS) for (const j of JUNK) tryRoute({ ...BASE, [f]: j }, () => `${f} junk`);
for (let n = 0; n < 5000; n++) {
  const p: Record<string, unknown> = {};
  for (const f of FIELDS) p[f] = rnd() < 0.5 ? BASE[f] : pick(JUNK);
  tryRoute(p, () => "a mix");
}
eq(`no throw, and { targets, bucket, mode } every time, in ${junkCalls} calls`, junkFaults.slice(0, 3), []);
// A reverted commit B's batch with no side stamps: each campaign's side has to come from the saved installs or the install.
const unstampedFull = withoutSide([...revertedB2b, ...revertedB2c]);
const plain = { campaigns: unstampedFull, sideTargets: new Set(unstampedFull.filter((c) => c.instance_url === OH).map(keyOf)), esp: "Mimecast",
  email: COMPANY, clientTag: "TAG", instanceSide: BOTH, addressSide: "b2b", installSideOf };
const odd = (over: Record<string, unknown>) => { const r = callRoute({ ...plain, ...over }); return [(r.targets as Camp[]).map((c) => c.id), r.mode]; };
const thrower = () => { throw new Error("x"); };
eq("odd but harmless input is read, not turned into an error: no map of saved installs, an installSideOf that throws or answers oddly, the side as a list",
  [odd({ instanceSide: null }), odd({ instanceSide: {} }), odd({ instanceSide: new Map(), installSideOf: thrower }),
    odd({ instanceSide: new Map(), installSideOf: () => "B2B" }), odd({ instanceSide: new Map(), installSideOf: undefined }),
    odd({ sideTargets: [...plain.sideTargets] }), odd({ addressSide: undefined })],
  Array(7).fill([[14], "v1-names"]));
eq("... and a side given as nothing means no campaign of the lead's side", [odd({ sideTargets: null }), odd({ sideTargets: "x" })], [[[], "v1-names"], [[], "v1-names"]]);

console.log("\nstaleScriptBatchReason: a script batch queued from a checkout older than commit B");
eq("the reason, word for word", STALE_SCRIPT_REASON,
  "Cancelled: queued by a script older than the per-provider routing (TASK-5B commit B): run it from an up-to-date checkout");
eq("the sources it reads are the refill's (the swap undo's too), the swap's and the bounce re-push's",
  [...SCRIPT_BATCH_SOURCES].sort(), [REFILL_SOURCE, SWAP_SOURCE, REPUSH_SOURCE].sort());
const stale = (opts: unknown, campaigns: unknown, how: ((d: string) => unknown) | null = installSideOf) =>
  staleScriptBatchReason({ id: "b1", status: "gathering", push_options: opts, campaigns }, how);
const R = STALE_SCRIPT_REASON;
const ppCampaign = batchCampaign({ id: 13, name: N.pp.name, instance_url: OH }, { side: "b2b" });
const segCampaign = { ...batchCampaign({ id: 18, name: N.seg.name, instance_url: OH }, { side: "b2b" }), bucket: "seg" }; // a new-lead batch's slot bucket
const WRITERS: Array<[string, Record<string, unknown>]> = [
  ["the refill's new leads", refillPushOptions({ kind: "new", cycle: "2026-12-15", runId: "r" })],
  ["the refill's put-backs", refillPushOptions({ kind: "putback", cycle: "2026-12-15", runId: "r" })],
  ["the swap's new leads", swapPushOptions({ runId: "r", trimId: 9 })],
  ["the swap undo's put-backs", undoPushOptions({ runId: "r" })],
  ["the bounce re-push", repushPushOptions("r")],
];
for (const [what, opts] of WRITERS) {
  const unmarked: Record<string, unknown> = { ...opts };
  delete unmarked.routing;
  eq(`${what}: a batch naming a new campaign without commit B's mark is cancelled; with the mark, or naming old campaigns only, it is not`,
    [stale(unmarked, [ppCampaign]), stale({ ...unmarked, routing: 2 }, [ppCampaign]), stale(unmarked, [segCampaign]), stale(unmarked, [segCampaign, ppCampaign])],
    [R, null, null, R]);
}
eq("the mark is push_options.routing === 2, exactly",
  [2, "2", 1, true, null, undefined, { v: 2 }].map((routing) => stale({ source: "refill", routing }, [ppCampaign])), [null, R, R, R, R, R, R]);
eq("other batches are never stopped: promote, share, top-up, a hard reset, the popup's (no source), and sources spelled otherwise",
  ["promote", "share", "topup", "reply-router-hard-reset", undefined, "", "REFILL", "refill ", "bounce-recovery"].map((source) => stale({ source }, [ppCampaign])),
  Array(9).fill(null));
const named = (side: string, names: string[], instance_url = side === "b2b" ? OH : PC) =>
  names.map((name) => stale({ source: "swap" }, [{ id: 1, name, instance_url, side }]));
eq("the new campaigns on their own side are new-set names",
  [named("b2b", ["TAG: Proofpoint (Cleaning Client)", "TAG: Mimecast", "TAG: Barracuda (June)", "TAG: Cisco (Cleaning Client)", "TAG: Other SEGs (Cleaning Client)",
    "TAG: Proofpoint [Nurture 1] (Cleaning Client)"]), named("b2c", ["TAG: Gmail (Cleaning Client)", "TAG: Other (Legacy) (Cleaning Client) v2"])],
  [Array(6).fill(R), Array(2).fill(R)]);
eq("names without a new-set role on their side are not: old names, bespoke ones, B2C-only words on B2B, gateway words on B2C",
  [named("b2b", ["TAG: SEGs (Cleaning Client)", "TAG: Outlook", "TAG: Google + Custom", "TAG: Gmail + Others", "TAG: Spring Event Ask", "TAG: Gateways",
    "TAG: Gmail (Cleaning Client)", "TAG: Others", "TAG: Other (Legacy) (Cleaning Client)", "TAG: Outlook (San Francisco Client)"]),
  named("b2c", ["TAG: SEGs", "TAG: Outlook", "TAG: Google + Custom", "TAG: Gmail + Others", "TAG: Spring Other Ask", "TAG: Mimecast", "TAG: Other SEGs"])],
  [Array(10).fill(null), Array(7).fill(null)]);
eq("a campaign with no side stamp is read on its install's side, else on either side",
  [stale({ source: "refill" }, [{ id: 1, name: "TAG: Gmail", instance_url: OH }]), stale({ source: "refill" }, [{ id: 1, name: "TAG: Gmail", instance_url: PC }]),
    stale({ source: "refill" }, [{ id: 1, name: "TAG: Gmail", instance_url: UNK }]), stale({ source: "refill" }, [{ id: 1, name: "TAG: Mimecast", instance_url: PC }]),
    stale({ source: "refill" }, [{ id: 1, name: "TAG: Mimecast", instance_url: PC }], null)],
  [null, R, R, null, R]);
eq("odd batches are let through, never thrown on",
  [staleScriptBatchReason(null), staleScriptBatchReason(undefined), staleScriptBatchReason("refill"), staleScriptBatchReason({ push_options: null }),
    stale("refill", [ppCampaign]), stale('{"source":"refill"}', [ppCampaign]), stale([], [ppCampaign]), stale({ source: "refill" }, null),
    stale({ source: "refill" }, "TAG: Proofpoint"), stale({ source: "refill" }, [null, 5, "TAG: Proofpoint", { name: null }]), staleScriptBatchReason(boom())],
  Array(11).fill(null));
eq("a script batch whose campaigns cannot be read is cancelled: the cancel loses nothing", stale({ source: "refill" }, [boom()]), R);
const staleFaults: string[] = [];
for (const b of [...JUNK, ...JUNK.map((j) => ({ push_options: { source: "refill" }, campaigns: j })), ...JUNK.map((j) => ({ push_options: j, campaigns: [ppCampaign] }))]) {
  for (const how of [installSideOf, null, () => { throw new Error("x"); }, ...JUNK]) {
    try {
      const r = staleScriptBatchReason(b, how as (d: string) => unknown);
      if (r !== null && r !== R) staleFaults.push(`answered ${String(r)}`);
    } catch (e) {
      staleFaults.push(String(e));
    }
  }
}
eq("no throw on junk, and only ever null or the reason", staleFaults.slice(0, 3), []);

console.log("\nthe worker's per-batch `routed`, read off routeLead's answer (scripts/push-worker.mjs)");
// The worker reads `routed` off routeLead's answer for each lead, which keeps it
// a property of the batch only because the reading (mode) never depends on the
// lead: it is decided by the batch, its client and the installs.
const modeFaults: string[] = [];
for (let n = 0; n < 1000; n++) {
  const batch = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => vary(pick(MIXED_POOL)));
  const ctx = pick(CTXS);
  const modes = new Set(SWEEP_LEADS.map((l) => route(batch, l, ctx)?.mode).filter(Boolean));
  if (modes.size > 1) modeFaults.push(`${JSON.stringify(batch.map((c) => c.id))}: ${[...modes].join(", ")}`);
}
eq("routeLead reads every lead of a batch the same way, so the worker's `routed` is decided per batch, as before", modeFaults.slice(0, 3), []);
eq("routing stamps with no bucket on any campaign (commit B always names one) still count as routed: a lead they do not cover is skipped with its bucket",
  go(stampsOnly, COMPANY, "Mimecast").reason, 'no campaign for the "mimecast" bucket (email: unknown, esp: Mimecast)');
eq("... and still no lead routed in this test met a fault (an undefined bucket, a target off its side, keys and campaigns routing apart)",
  routeFaults.slice(0, 3), []);

console.log("\nthe overflow rule's stamps (scripts/lib/campaign-overflow.mjs, overflowStamps): the worker reads them as it reads every v2 stamp");
{
  // A batch whose operator ticked a full "Google + Custom" and its "2" (made-up client ZZO1), stamped by the push route.
  const OHI = OH;
  const both = () => [
    { id: 7101, name: "ZZO1: Google + Custom (Cleaning Client)", instance_url: OHI, side: "b2b", bucket: "google_custom", routing: { v: 2, side: "b2b", covers: ["google_custom"] } },
    { id: 7201, name: "ZZO1: Google + Custom 2 (Cleaning Client)", instance_url: OHI, side: "b2b", bucket: "google_custom", routing: { v: 2, side: "b2b", covers: ["google_custom"] } },
    { id: 7103, name: "ZZO1: Outlook (Cleaning Client)", instance_url: OHI, side: "b2b", bucket: "outlook", routing: { v: 2, side: "b2b", covers: ["outlook"] } },
  ];
  const facts = new Map([["7101", { id: 7101, status: "active", leads: 53_120 }], ["7201", { id: 7201, status: "draft", leads: 0 }], ["7103", { id: 7103, status: "active", leads: 9 }]]);
  const to = (batch: Array<Record<string, unknown>>, esp: string) => routeLead({
    campaigns: batch, sideTargets: batch.map((c) => `${c.instance_url}|${c.id}`), esp, email: "a@zzo1-made-up.example.test",
    clientTag: "ZZO1", instanceSide: new Map([[`ZZO1|${OHI}`, "b2b"]]), addressSide: "b2b", installSideOf: installSideOf,
  });
  const unresolved = both();
  eq("unresolved stamps (today, or no counts sent): a Google lead to both campaigns", to(unresolved, "Google").targets.map((c: { id: number }) => c.id), [7101, 7201]);
  const resolved = both();
  overflowStamps(resolved, (c) => facts.get(String(c.id)) ?? null, 50_000);
  eq("resolved stamps: a Google lead to the 2 only (v2), an Outlook lead to Outlook",
    [to(resolved, "Google").targets.map((c: { id: number }) => c.id), to(resolved, "Google").mode, to(resolved, "Microsoft").targets.map((c: { id: number }) => c.id)],
    [[7201], "v2", [7103]]);
  eq("... the full campaign's stamp covers nothing, so no lead of any bucket goes to it",
    ["Google", "Microsoft", "Mimecast", "Proofpoint", "Sophos", null].flatMap((esp) => to(resolved, esp as string).targets.map((c: { id: number }) => c.id)).includes(7101), false);
}

if (process.env.DATABASE_URL) {
  console.log("\nthe worker and the SQL selection must agree on what a side IS");
  // The Supabase pooler wants SSL; a local database has none.
  const local = ["127.0.0.1", "localhost"].includes(new URL(process.env.DATABASE_URL).hostname);
  const db = new Client({ connectionString: process.env.DATABASE_URL, ...(local ? {} : { ssl: { rejectUnauthorized: false } }) });
  await db.connect();
  try {
    await db.query("begin");
    await db.query("set local statement_timeout = '120s'");
    const { rows: fm } = await db.query("select domain from freemail_domains");
    const live = new Set(fm.map((r) => String(r.domain).toLowerCase()));
    // Take real addresses and compare the worker's verdict with the SQL branch
    // the Leads page uses to SELECT b2b/b2c.
    const { rows } = await db.query(
      `select email,
              case when split_part(lower(email),'@',2) in (select domain from freemail_domains)
                   then 'b2c' else 'b2b' end as sql_side
         from leads where email is not null order by id limit 5000`);
    const disagree = rows.filter((r) => sideOfEmail(r.email, live) !== r.sql_side);
    eq(`worker agrees with fn_lead_filter_conditions on ${rows.length} real addresses`, disagree.length, 0);
    if (disagree.length) console.log("   e.g.", disagree.slice(0, 3).map((r) => r.email));
    // And the definition that caused the incident must NOT be used any more.
    const { rows: [m] } = await db.query(
      `select count(*)::int as n from leads
        where email is not null and email_type = 'personal'
          and split_part(lower(email),'@',2) not in (select domain from freemail_domains)`);
    console.log(`   (for scale: ${Number(m.n).toLocaleString()} leads are 'personal' mailboxes at company domains —`);
    console.log(`    every one of them would be misrouted to B2C by the old email_type rule)`);
    await db.query("rollback");
  } finally { await db.end(); }
} else {
  console.log("\nSKIP live pass (no DATABASE_URL)");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
