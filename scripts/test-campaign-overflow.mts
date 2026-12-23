// The overflow rule (scripts/lib/campaign-overflow.mjs): when one client has
// two or more main campaigns of one role on one install, new leads go to the
// one under the cap's limit (tie, or none under it: the newest). Its pure
// rule, its use over a routing plan and over a stamped batch, its switch, and
// the full-campaign case ("ZZO1: Google + Custom" holding 53,120 leads next to
// a new "ZZO1: Google + Custom 2" with none) through every pure flow that
// meets a duplicate: autopick (the export popup, promotion, client runs), the
// share pick, the refill's slots and put-backs, the bounce re-push target, and
// the push stamp read by the push worker's own routing reader. With the
// switch off, and for clients without a duplicate, every answer is today's.
//
//   npx tsx scripts/test-campaign-overflow.mts
//
// Pure: no database, no Bison, no network. Made-up clients (ZZO1, ZZO2, …).
import {
  OVERFLOW_OFF, OVERFLOW_SETTING_KEY, applyOverflow, overflowFor, overflowSettings, overflowStamps, overflowWinner,
  readOverflowSettings, readOverflowSettingsSafely, rowFacts, statusTier,
} from "./lib/campaign-overflow.mjs";
import { routingPlan } from "./lib/esp-bucket.mjs";
import { BISON_GROUPS, installRole } from "./lib/bison-groups.mjs";
import { campaignsForLead, routeLead } from "./lib/push-side.mjs";
import { campaignKey, campaignSlots, putBackLookup, putBackTarget } from "./lib/campaign-refill.mjs";
import { targetFor } from "./lib/bounce-recovery-repush.mjs";
import { autoPickCampaigns, leftOutText, type AutoPick } from "../src/lib/bison/campaign-autopick";
import { stampCampaigns, type StampableCampaign } from "../src/lib/bison/push-stamp";
import { pickShareCampaigns } from "../src/lib/sharing/pick";

let passed = 0, failed = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}\n       got  ${g}\n       want ${w}`); }
};

const L = 50_000;
// Group 1's two installs (scripts/lib/bison-groups.mjs): B2B, then B2C.
const OH = BISON_GROUPS[1].b2b, CO = BISON_GROUPS[1].b2c;
const group1 = { b2b_instance: OH, b2c_instance: CO };
const ON = { limit: L };
type F = { id: unknown; status: unknown; leads: unknown };
const f = (id: unknown, status: unknown, leads: unknown): F => ({ id, status, leads });
const win = (cs: F[], limit: unknown = L) => overflowWinner(cs, limit);

// ── A. The rule ──────────────────────────────────────────────────────────────

console.log("A. the rule: under the cap, then the newest");
eq("two under the cap: the newest (highest id) wins", win([f(10, "active", 100), f(20, "active", 200)]), { winner: 1, why: "the newest under the 50,000 cap" });
eq("... whatever their order", win([f(20, "active", 200), f(10, "active", 100)]), { winner: 0, why: "the newest under the 50,000 cap" });
eq("one over, one under: the under-cap one wins, even when older", win([f(10, "active", 100), f(20, "active", 60_000)]), { winner: 0, why: "under the 50,000 cap" });
eq("the full campaign and its empty 2: the 2", win([f(7101, "active", 53_120), f(7201, "draft", 0)]), { winner: 1, why: "under the 50,000 cap" });
eq("both over: the newest", win([f(10, "active", 70_000), f(20, "active", 55_000)]), { winner: 1, why: "none is under the 50,000 cap, so the newest" });
eq("a count equal to the limit is full (as the cap guard counts it)", win([f(10, "active", 1), f(20, "active", 50_000)]), { winner: 0, why: "under the 50,000 cap" });
eq("... and 49,999 is under", win([f(10, "active", 1), f(20, "active", 49_999)]), { winner: 1, why: "the newest under the 50,000 cap" });
eq("the limit given is the one used (a cap of 40)", win([f(10, "active", 39), f(20, "active", 40)], 40), { winner: 0, why: "under the 40 cap" });
eq("three candidates, mixed: the newest of those under", win([f(5, "active", 10), f(9, "active", 51_000), f(7, "draft", 0)]),
  { winner: 2, why: "the newest under the 50,000 cap" });
eq("three, all full: the newest", win([f(5, "active", 50_001), f(9, "active", 60_000), f(7, "draft", 50_000)]),
  { winner: 1, why: "none is under the 50,000 cap, so the newest" });
eq("ids compared as numbers, never as text (9 < 10)", win([f(9, "active", 1), f(10, "active", 1)]), { winner: 1, why: "the newest under the 50,000 cap" });
eq("digit-string ids and counts are read", win([f("7101", "active", "53120"), f("7201", "draft", "0")]), { winner: 1, why: "under the 50,000 cap" });
eq("big digit-string ids are never rounded", win([f("90071992547409930", "active", 1), f("90071992547409931", "active", 1)]),
  { winner: 1, why: "the newest under the 50,000 cap" });
eq("status case and spaces do not matter", win([f(1, " ACTIVE ", 60_000), f(2, "Draft", 0)]), { winner: 1, why: "under the 50,000 cap" });

console.log("\nA. a campaign that cannot send never wins over one that can");
for (const done of ["completed", "stopped", "archived", "deleted"]) {
  eq(`${done} (empty) never beats active (full)`, win([f(20, done, 0), f(10, "active", 60_000)]), { winner: 1, why: "the only one open (Active, Launching or Draft)" });
  eq(`${done} never beats draft or paused`, [win([f(20, done, 0), f(10, "draft", 0)]).winner, win([f(20, done, 0), f(10, "paused", 0)]).winner], [1, 1]);
}
eq("launching counts as open", win([f(20, "paused", 0), f(10, "launching", 60_000)]), { winner: 1, why: "the only one open (Active, Launching or Draft)" });
eq("an active campaign with room beats a newer paused one", win([f(10, "active", 100), f(20, "paused", 0)]), { winner: 0, why: "the only one open (Active, Launching or Draft)" });
eq("a FULL active campaign still beats a paused one (open beats paused)", win([f(10, "active", 60_000), f(20, "paused", 0)]).winner, 0);
eq("paused beats finished", win([f(10, "completed", 0), f(20, "paused", 60_000)]), { winner: 1, why: "the only one not finished" });
eq("all paused: the rule within them", win([f(10, "paused", 60_000), f(20, "paused", 51_000), f(15, "paused", 3)]), { winner: 2, why: "under the 50,000 cap" });
eq("all finished: the rule within them", win([f(10, "completed", 10), f(20, "stopped", 20)]), { winner: 1, why: "the newest under the 50,000 cap" });
eq("the open one alone wins without its count", win([f(10, "active", null), f(20, "paused", 0)]), { winner: 0, why: "the only one open (Active, Launching or Draft)" });

console.log("\nA. never a guess: undecided (today's clash), with why");
const U = (why: string, transient = false) => ({ winner: null, why, transient });
eq("a count missing in the pool", win([f(10, "active", undefined), f(20, "draft", 0)]), U("#10's lead count is not known", true));
eq("... a count that is not a whole number", [win([f(10, "active", 1.5), f(20, "draft", 0)]).winner, win([f(10, "active", -1), f(20, "draft", 0)]).winner,
  win([f(10, "active", "12a"), f(20, "draft", 0)]).winner, win([f(10, "active", NaN), f(20, "draft", 0)]).winner], [null, null, null, null]);
eq("a lower tier's count missing: still decided", win([f(10, "active", 3), f(20, "draft", 9), f(30, "paused", undefined)]).winner, 1);
eq("a status missing", win([f(10, undefined, 0), f(20, "draft", 0)]), U("#10's status is not known", true));
eq("a status unknown", win([f(10, "active", 0), f(20, "sending", 0)]), U("#20's status is not known", true));
eq("an id that is not a Bison id", [win([f("new-1", "active", 0), f(20, "draft", 0)]), win([f(0, "active", 0), f(20, "draft", 0)]).winner,
  win([f(-3, "active", 0), f(20, "draft", 0)]).winner, win([f(1.5, "active", 0), f(20, "draft", 0)]).winner, win([f(null, "active", 0), f(20, "draft", 0)]).winner],
  [U("a campaign id is not a Bison id"), null, null, null, null]);
eq("two of the same id", [win([f(10, "active", 0), f(10, "draft", 0)]), win([f(10, "active", 0), f("010", "draft", 0)]).winner],
  [U("a campaign id is not a Bison id"), null]);
eq("the limit missing, 0, negative or not a whole number", [undefined, null, 0, -5, 1.5, "50000", NaN].map((l) => overflowWinner([f(1, "active", 0), f(2, "active", 0)], l)),
  Array(7).fill(U("the cap's limit is not known")));
eq("fewer than two is not a duplicate", [win([f(1, "active", 0)]).winner, win([]).winner], [null, null]);
eq("statusTier: open 0, paused 1, finished 2, else null", ["active", "launching", "draft", "paused", "completed", "stopped", "archived", "deleted", "", "x", null, 7].map(statusTier),
  [0, 0, 0, 1, 2, 2, 2, 2, null, null, null, null]);

console.log("\nB. junk never throws");
const JUNK: unknown[] = [undefined, null, 0, 1, -1, NaN, Infinity, true, "", " ", "x", {}, [], [null], [{}], { id: {} }, Symbol("j"), () => 1, new Date(0),
  BigInt(7), Object.create(null), [f(1, "active", 0), null], [f(1, "active", 0), "x", 5], [{ toString: () => { throw new Error("no"); } }, f(2, "draft", 0)]];
const faults: string[] = [];
const plan2 = routingPlan([{ name: "ZZO2: Outlook" }, { name: "ZZO2: Outlook (2)" }], "b2b");
for (const a of JUNK) {
  for (const b of JUNK) {
    try {
      const r = overflowWinner(a, b);
      if (r.winner !== null && (typeof r.winner !== "number" || typeof r.why !== "string")) faults.push(`overflowWinner answered ${JSON.stringify(r)}`);
    } catch (e) { faults.push(`overflowWinner: ${e}`); }
    try { applyOverflow(a as never, b as never, L); } catch (e) { faults.push(`applyOverflow: ${e}`); }
    try { applyOverflow(plan2, (() => a) as never, b); } catch (e) { faults.push(`applyOverflow facts: ${e}`); }
    try { overflowStamps(a as never, b as never, L); } catch (e) { faults.push(`overflowStamps: ${e}`); }
    try { overflowSettings(a, b); } catch (e) { faults.push(`overflowSettings: ${e}`); }
    try { overflowFor(a as never, b); } catch (e) { faults.push(`overflowFor: ${e}`); }
    try { rowFacts(a); } catch (e) { faults.push(`rowFacts: ${e}`); }
  }
}
eq(`no throw in ${JUNK.length * JUNK.length * 7} calls`, faults.slice(0, 5), []);
eq("a factsOf that throws reads as no facts", applyOverflow(plan2, () => { throw new Error("x"); }, L).clashes.map((k) => k.why),
  ["their lead counts and statuses are not known here"]);

// ── C. Over a routing plan (applyOverflow) ───────────────────────────────────

console.log("\nC. over one install's routing plan (applyOverflow)");
type Row = { id: number | string; name: string; status: string; total_leads?: unknown };
const planOf = (rows: Row[], side: "b2b" | "b2c") => {
  const copies = rows.map((r) => ({ name: r.name }));
  return applyOverflow(routingPlan(copies, side), (_c, i) => rowFacts(rows[i]), L);
};
const coversOf = (p: { entries: Array<{ covers: string[] }> }) => p.entries.map((e) => e.covers);
const gcPair = [
  { id: 7101, name: "ZZO1: Google + Custom (Cleaning Client)", status: "active", total_leads: 53_120 },
  { id: 7201, name: "ZZO1: Google + Custom 2 (Cleaning Client)", status: "draft", total_leads: 0 },
  { id: 7103, name: "ZZO1: Outlook (Cleaning Client)", status: "active", total_leads: 20_000 },
];
const gc = planOf(gcPair, "b2b");
eq("a Google + Custom pair: the 2 keeps google_custom, the full one takes nothing, Outlook as before",
  [coversOf(gc), gc.clashes, gc.entries[0].lost, gc.overflow],
  [[[], ["google_custom"], ["outlook"]], [], { winner: 1, why: "under the 50,000 cap" },
    [{ role: "google_custom", buckets: ["google_custom"], winner: 1, losers: [0], why: "under the 50,000 cap" }]]);
const segPair = [
  { id: 30, name: "ZZO2: SEGs (Cleaning Client)", status: "active", total_leads: 51_000 },
  { id: 31, name: "ZZO2: SEGs (Cleaning Client) v2", status: "active", total_leads: 10 },
  { id: 32, name: "ZZO2: Mimecast (Cleaning Client)", status: "draft", total_leads: 0 },
];
const seg = planOf(segPair, "b2b");
eq("an old SEGs pair next to a Mimecast campaign: ONE clash over the other four gateway buckets, decided for the one with room",
  [coversOf(seg), seg.overflow?.map((d) => [d.role, d.buckets, d.winner, d.losers])],
  [[[], ["proofpoint", "barracuda", "cisco", "other_segs"], ["mimecast"]], [["seg", ["proofpoint", "barracuda", "cisco", "other_segs"], 1, [0]]]]);
const b2cPair = [
  { id: 40, name: "ZZO2: Google + Custom (Cleaning Client)", status: "active", total_leads: 3 },
  { id: 41, name: "ZZO2: Gmail + Others (Cleaning Client)", status: "active", total_leads: 9 },
  { id: 42, name: "ZZO2: Outlook (Cleaning Client)", status: "active", total_leads: 9 },
];
const b2c = planOf(b2cPair, "b2c");
eq("a B2C pair of old catch-alls: decided like any duplicate (both under: the newest)", [coversOf(b2c), b2c.overflow?.[0].why],
  [[[], ["gmail", "other"], ["outlook"]], "the newest under the 50,000 cap"]);
const b2cSegs = planOf([{ id: 50, name: "ZZO2: SEGs (Cleaning Client)", status: "active", total_leads: 1 },
  { id: 51, name: "ZZO2: SEGs 2 (Cleaning Client)", status: "active", total_leads: 1 }], "b2c");
eq("a B2C SEGs pair takes no lead, so it is no clash and nothing changes", [b2cSegs.clashes, b2cSegs.overflow ?? null], [[], null]);
const bespoke = planOf([{ id: 60, name: "ZZO2: Google + Custom (Cleaning Client)", status: "active", total_leads: 60_000 },
  { id: 61, name: "ZZO2: Spring Event Ask", status: "draft", total_leads: 0 }], "b2b");
eq("a bespoke member (B2B: Google + Custom only by default): stays a clash, with why", [bespoke.clashes.map((k) => k.why), coversOf(bespoke)],
  [["one of them names no bucket (a bespoke campaign)"], [["google_custom"], ["google_custom"]]]);
const twoClients = planOf([{ id: 70, name: "ZZO2: Outlook", status: "active", total_leads: 60_000 }, { id: 71, name: "ZZO3: Outlook", status: "draft", total_leads: 0 }], "b2b");
eq("two clients' campaigns (a hand-made list): stays a clash", twoClients.clashes.map((k) => k.why), ["they are two clients' campaigns"]);
const noTag = planOf([{ id: 72, name: "Outlook March", status: "active", total_leads: 60_000 }, { id: 73, name: "Outlook June", status: "draft", total_leads: 0 }], "b2b");
eq("campaigns with no client tag: stays a clash", noTag.clashes.map((k) => k.why), ["a campaign has no client tag"]);
const noCount = planOf([{ id: 74, name: "ZZO2: Outlook", status: "active" }, { id: 75, name: "ZZO2: Outlook (2)", status: "draft", total_leads: 0 }], "b2b");
eq("a missing count: stays a clash, transient (the next read may have it)", noCount.clashes.map((k) => [k.why, k.transient]), [["#74's lead count is not known", true]]);
const noFacts = applyOverflow(routingPlan([{ name: "ZZO2: Outlook" }, { name: "ZZO2: Outlook (2)" }], "b2b"), () => null, L);
eq("no facts at all: stays a clash", noFacts.clashes.map((k) => [k.why, k.transient]), [["their lead counts and statuses are not known here", true]]);
const givenBucket = applyOverflow(routingPlan([{ name: "ZZO2: Spring Ask", bucket: "outlook" }, { name: "ZZO2: Outlook" }], "b2b"),
  (_c, i) => [f(80, "active", 60_000), f(81, "active", 0)][i], L);
eq("a valid bucket a campaign carries names its role", givenBucket.overflow?.[0].winner, 1);

console.log("\nC. a plan with no clash comes back exactly as it was");
const NAMES_B2B = ["ZZO4: Google + Custom (Cleaning Client)", "ZZO4: Outlook (Cleaning Client)", "ZZO4: SEGs (Cleaning Client)",
  "ZZO4: Proofpoint (Cleaning Client)", "ZZO4: Mimecast", "ZZO4: Barracuda", "ZZO4: Cisco", "ZZO4: Other SEGs", "ZZO4: Spring Event Ask", "ZZO4: Gmail"];
const NAMES_B2C = ["ZZO4: Gmail (Cleaning Client)", "ZZO4: Outlook (Cleaning Client)", "ZZO4: Other (Legacy) (Cleaning Client)",
  "ZZO4: Google + Custom (Cleaning Client)", "ZZO4: SEGs (Cleaning Client)", "ZZO4: Mimecast", "ZZO4: Spring Event Ask"];
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
let sweepFaults = 0, sweepRuns = 0, sweepClashes = 0;
for (let n = 0; n < 4000; n++) {
  const side = rnd() < 0.5 ? "b2b" : "b2c";
  const pool = side === "b2b" ? NAMES_B2B : NAMES_B2C;
  const copies = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => ({ name: pool[Math.floor(rnd() * pool.length)] }));
  const plain = routingPlan(copies, side);
  if (plain.clashes.length) { sweepClashes++; continue; }
  sweepRuns++;
  const facts = copies.map((_, i) => f(i + 1, ["active", "draft", "paused", "completed"][Math.floor(rnd() * 4)], Math.floor(rnd() * 80_000)));
  const over = applyOverflow(plain, (_c, i) => facts[i], L);
  if (JSON.stringify(over) !== JSON.stringify(plain) || over !== plain) sweepFaults++;
}
eq(`${sweepRuns} random sets with no clash: identical (and the same object); ${sweepClashes} sets with a clash left to the cases above`, sweepFaults, 0);

// ── D. Over a stamped batch (overflowStamps) ─────────────────────────────────

console.log("\nD. over a stamped batch: the operator ticked both (overflowStamps)");
type Batch = StampableCampaign & { id: number | string; status?: string; total_leads?: number };
const fullAndTwo = (gc2Status = "draft") => [
  { id: 7101, name: "ZZO1: Google + Custom (Cleaning Client)", instance_url: OH, status: "active", total_leads: 53_120 },
  { id: 7201, name: "ZZO1: Google + Custom 2 (Cleaning Client)", instance_url: OH, status: gc2Status, total_leads: 0 },
  { id: 7103, name: "ZZO1: Outlook (Cleaning Client)", instance_url: OH, status: "active", total_leads: 20_000 },
  { id: 7105, name: "ZZO1: SEGs (Cleaning Client)", instance_url: OH, status: "draft", total_leads: 12_500 },
];
const factsMap = (rows: Array<{ id: number | string; instance_url: string; status: string; total_leads: number }>) =>
  new Map(rows.map((r) => [`${r.instance_url}|${String(r.id)}`, { id: r.id, status: r.status, leads: r.total_leads }]));
const stampBatch = (rows: Array<{ id: number | string; name: string; instance_url: string }>, installs = group1) => {
  const b: Batch[] = rows.map((r) => ({ id: r.id, name: r.name, instance_url: r.instance_url }));
  stampCampaigns(b, installs);
  return b;
};
const covers = (b: Batch[]) => b.map((c) => [c.id, c.routing?.covers ?? null]);
{
  const rows = fullAndTwo();
  const b = stampBatch(rows);
  eq("today's stamp: both Google + Custom campaigns cover google_custom", covers(b),
    [[7101, ["google_custom"]], [7201, ["google_custom"]], [7103, ["outlook"]], [7105, ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]]]);
  const facts = factsMap(rows);
  const res = overflowStamps(b, (c) => facts.get(`${c.instance_url}|${String(c.id)}`) ?? null, L);
  eq("with the overflow: the 2 keeps google_custom, the full one covers nothing, the rest untouched", covers(b),
    [[7101, []], [7201, ["google_custom"]], [7103, ["outlook"]], [7105, ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]]]);
  eq("... and says what it decided", res,
    { decided: [{ install: OH, side: "b2b", buckets: ["google_custom"], winner: "7201", losers: ["7101"], why: "under the 50,000 cap" }], undecided: [] });
  eq("... the loser keeps its bucket and side; only its covers changed", [b[0].bucket, b[0].side, b[0].routing?.v, b[0].routing?.side], ["google_custom", "b2b", 2, "b2b"]);
}
{
  const rows = fullAndTwo();
  const b = stampBatch(rows);
  const before = JSON.stringify(b);
  const res = overflowStamps(b, () => null, L);
  eq("no facts sent (an API caller): the stamps stay as they are, with why", [JSON.stringify(b) === before, res.decided, res.undecided.map((u) => u.why)],
    [true, [], ["their lead counts and statuses were not sent with the push"]]);
}
{
  const rows = [{ id: 90, name: "ZZO2: Outlook", instance_url: OH, status: "active", total_leads: 60_000 },
    { id: 91, name: "ZZO3: Outlook", instance_url: OH, status: "draft", total_leads: 0 }];
  const b = stampBatch(rows, { b2b_instance: OH, b2c_instance: CO });
  const facts = factsMap(rows);
  const before = JSON.stringify(b);
  const res = overflowStamps(b, (c) => facts.get(`${c.instance_url}|${String(c.id)}`) ?? null, L);
  eq("two clients' campaigns in one batch: untouched, with why", [JSON.stringify(b) === before, res.undecided.map((u) => u.why)], [true, ["they are two clients' campaigns"]]);
}
{
  const rows = [{ id: 92, name: "ZZO2: Google + Custom", instance_url: OH, status: "active", total_leads: 60_000 },
    { id: 93, name: "ZZO2: Spring Event Ask", instance_url: OH, status: "draft", total_leads: 0 }];
  const b = stampBatch(rows);
  const facts = factsMap(rows);
  const before = JSON.stringify(b);
  const res = overflowStamps(b, (c) => facts.get(`${c.instance_url}|${String(c.id)}`) ?? null, L);
  eq("a bespoke campaign beside a Google + Custom one: untouched, with why", [JSON.stringify(b) === before, res.undecided.map((u) => u.why)],
    [true, ["one of them names no bucket (a bespoke campaign)"]]);
}
{
  const rows = fullAndTwo();
  const b = stampBatch([rows[1], rows[1], rows[2]]);
  const facts = factsMap(rows);
  const before = JSON.stringify(b);
  const res = overflowStamps(b, (c) => facts.get(`${c.instance_url}|${String(c.id)}`) ?? null, L);
  eq("a campaign named twice is no duplicate", [JSON.stringify(b) === before, res], [true, { decided: [], undecided: [] }]);
}
{
  let runs = 0, changed = 0;
  for (let n = 0; n < 1500; n++) {
    const pool = NAMES_B2B.slice(0, 8);
    const picked = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => pool[Math.floor(rnd() * pool.length)]))];
    const rows = picked.map((name, i) => ({ id: 100 + i, name, instance_url: OH, status: "active", total_leads: Math.floor(rnd() * 80_000) }));
    const b = stampBatch(rows);
    if (b.some((c, i) => b.some((d, j) => i !== j && (c.routing?.covers ?? []).some((x) => (d.routing?.covers ?? []).includes(x))))) continue;
    runs++;
    const before = JSON.stringify(b);
    const facts = factsMap(rows);
    const res = overflowStamps(b, (c) => facts.get(`${c.instance_url}|${String(c.id)}`) ?? null, L);
    if (JSON.stringify(b) !== before || res.decided.length || res.undecided.length) changed++;
  }
  eq(`${runs} random batches with no duplicate: identical stamps, nothing reported`, changed, 0);
}

// ── E. The switch ────────────────────────────────────────────────────────────

console.log("\nE. the switch (enrich_settings.campaign_overflow)");
eq("the key", OVERFLOW_SETTING_KEY, "campaign_overflow");
eq("no row: off, the cap's default limit", overflowSettings(null, null), { enabled: false, tags: [], limit: 50_000, moveHeldNew: false });
eq("OVERFLOW_OFF is that", OVERFLOW_OFF, { enabled: false, tags: [], limit: 50_000, moveHeldNew: false });
eq("enabled without tags: off", [overflowSettings({ enabled: true }, null).enabled, overflowSettings({ enabled: true, tags: [] }, null).enabled], [false, false]);
eq("tags not a list, or holding junk: off", [overflowSettings({ enabled: true, tags: "ZZO1" }, null).enabled, overflowSettings({ enabled: true, tags: ["ZZO1", 7] }, null).enabled,
  overflowSettings({ enabled: true, tags: { a: 1 } }, null).enabled], [false, false, false]);
eq("enabled anything but true: off", ["true", 1, "yes", null].map((enabled) => overflowSettings({ enabled, tags: ["ZZO1"] }, null).enabled), [false, false, false, false]);
const onZ = overflowSettings({ enabled: true, tags: [" zzo1 "] }, { enabled: true, limit: 40 });
eq("tags ['zzo1']: on for ZZO1 only (upper-cased, trimmed)", [onZ.tags, overflowFor(onZ, "ZZO1"), overflowFor(onZ, "zzo1"), overflowFor(onZ, "ZZO2"), overflowFor(onZ, "")],
  [["ZZO1"], { limit: 40, moveHeldNew: false }, { limit: 40, moveHeldNew: false }, null, null]);
eq("the limit is the cap's whether the cap is on or off", [overflowSettings({ enabled: true, tags: ["*"] }, { enabled: false, limit: 45_000 }).limit,
  overflowSettings({ enabled: true, tags: ["*"] }, { enabled: true, limit: 45_000 }).limit, overflowSettings({ enabled: true, tags: ["*"] }, { limit: -1 }).limit], [45_000, 45_000, 50_000]);
const star = overflowSettings({ enabled: true, tags: ["*"] }, null);
eq("['*']: every client", [overflowFor(star, "ZZO1"), overflowFor(star, "ANY")], [{ limit: 50_000, moveHeldNew: false }, { limit: 50_000, moveHeldNew: false }]);
eq("move_held_new only with exactly true, and only while the switch is on",
  [overflowSettings({ enabled: true, tags: ["*"], move_held_new: true }, null).moveHeldNew, overflowSettings({ enabled: true, tags: ["*"], move_held_new: "true" }, null).moveHeldNew,
    overflowSettings({ enabled: false, tags: ["*"], move_held_new: true }, null).moveHeldNew, overflowFor(overflowSettings({ enabled: true, tags: ["*"], move_held_new: true }, null), "X")],
  [true, false, false, { limit: 50_000, moveHeldNew: true }]);
eq("overflowFor of nothing, or of the switch off: null", [overflowFor(null, "ZZO1"), overflowFor(undefined, "ZZO1"), overflowFor(OVERFLOW_OFF, "ZZO1")], [null, null, null]);
{
  const calls: string[] = [];
  const db = (rows: unknown[]) => ({ query: async (sql: string) => { calls.push(sql); return { rows: rows as never[] }; } });
  const read1 = await readOverflowSettings(db([{ key: "campaign_overflow", value: { enabled: true, tags: ["ZZO1"] } }, { key: "campaign_cap", value: { enabled: false, limit: 30_000 } }]));
  eq("readOverflowSettings: both rows in one statement", [read1, calls.length, /campaign_overflow/.test(calls[0]) && /campaign_cap/.test(calls[0])],
    [{ enabled: true, tags: ["ZZO1"], limit: 30_000, moveHeldNew: false }, 1, true]);
  eq("... no rows: off", await readOverflowSettings(db([])), { enabled: false, tags: [], limit: 50_000, moveHeldNew: false });
  const missing = { query: async () => { throw Object.assign(new Error("no table"), { code: "42P01" }); } };
  eq("... a database without enrich_settings: off", await readOverflowSettings(missing), { enabled: false, tags: [], limit: 50_000, moveHeldNew: false });
  const broken = { query: async () => { throw Object.assign(new Error("boom"), { code: "57014" }); } };
  let threw = false;
  try { await readOverflowSettings(broken); } catch { threw = true; }
  eq("... any other failure throws (as readCapSettings does)", threw, true);
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
  const safe = await readOverflowSettingsSafely(broken, { label: "t" });
  const slow = await readOverflowSettingsSafely({ query: () => new Promise<{ rows: never[] }>(() => {}) }, { label: "t", timeoutMs: 20 });
  console.warn = realWarn;
  eq("readOverflowSettingsSafely: a failure or no answer reads as off, with a warning",
    [safe.enabled, slow.enabled, warned.length, warned.every((w) => w.startsWith("[t] the campaign_overflow switch could not be read, so it counts as off"))],
    [false, false, 2, true]);
}

// ── F. The full-campaign case through every pure flow ────────────────────────

console.log("\nF. the full Google + Custom and its 2, through every flow (made-up client ZZO1)");
// The B2B mains as they stand once the 2 exists, and a B2C set; Nurture campaigns are never mains.
type Camp = { id: number; name: string; instance_url: string; status: string; total_leads: number };
const zzo1 = (gc2Status = "draft"): Camp[] => [
  { id: 7101, name: "ZZO1: Google + Custom (Cleaning Client)", instance_url: OH, status: "active", total_leads: 53_120 },
  { id: 7102, name: "ZZO1: Google + Custom [Nurture] (Cleaning Client)", instance_url: OH, status: "active", total_leads: 900 },
  { id: 7103, name: "ZZO1: Outlook (Cleaning Client)", instance_url: OH, status: "active", total_leads: 20_000 },
  { id: 7104, name: "ZZO1: Outlook [Nurture] (Cleaning Client)", instance_url: OH, status: "active", total_leads: 50 },
  { id: 7105, name: "ZZO1: SEGs (Cleaning Client)", instance_url: OH, status: "draft", total_leads: 12_500 },
  { id: 7106, name: "ZZO1: SEGs [Nurture] (Cleaning Client)", instance_url: OH, status: "draft", total_leads: 0 },
  { id: 7201, name: "ZZO1: Google + Custom 2 (Cleaning Client)", instance_url: OH, status: gc2Status, total_leads: 0 },
  { id: 7301, name: "ZZO1: Google + Custom (Cleaning Client)", instance_url: CO, status: "active", total_leads: 8_000 },
  { id: 7302, name: "ZZO1: Outlook (Cleaning Client)", instance_url: CO, status: "active", total_leads: 7_000 },
  { id: 7303, name: "ZZO1: SEGs (Cleaning Client)", instance_url: CO, status: "active", total_leads: 10 },
];
const ids = (r: { picked: Array<{ id: number | string }> }) => r.picked.map((c) => c.id);
for (const status of ["draft", "active"]) {
  const list = zzo1(status);
  const today = autoPickCampaigns(list, "ZZO1", group1);
  eq(`autopick today (GC2 ${status}): nothing ticked on either install`, [today.picked, today.blocked],
    [[], `2 Google + Custom campaigns on ${OH}, so tick the ones to use`]);
  const over = autoPickCampaigns(list, "ZZO1", group1, ON);
  eq(`autopick with the overflow (GC2 ${status}): the 2, Outlook, SEGs and the B2C set`, [ids(over), over.blocked], [[7103, 7105, 7201, 7301, 7302], null]);
  eq("... the full one is left out with why, and the B2C SEGs as always", over.left.map((l) => [l.campaign.id, l.why, l.lostTo?.id ?? null]),
    [[7101, "Google + Custom leads go to #7201: under the 50,000 cap", 7201], [7303, "takes no lead on a B2C install", null]]);
  eq("... the popup note's text", leftOutText(over.left),
    `ZZO1: Google + Custom (Cleaning Client) on ${OH} (Google + Custom leads go to #7201: under the 50,000 cap); ZZO1: SEGs (Cleaning Client) on ${CO} (takes no lead on a B2C install)`);
}
{
  const paused = autoPickCampaigns(zzo1("paused"), "ZZO1", group1, ON);
  eq("GC2 paused: the active full one is picked (open beats paused), the cap holds its leads as today",
    [ids(paused).includes(7101), ids(paused).includes(7201), paused.left[0].why], [true, false, "Google + Custom leads go to #7101: the only one open (Active, Launching or Draft)"]);
  const noCount = zzo1().map((c) => (c.id === 7201 ? { ...c, total_leads: undefined as unknown as number } : c));
  const u = autoPickCampaigns(noCount, "ZZO1", group1, ON);
  eq("GC2 with no lead count: today's clash, the reason added, transient (promotion and client runs ask again)",
    [u.picked, u.blocked, u.undecided],
    [[], `2 Google + Custom campaigns on ${OH} (the overflow rule could not decide: #7201's lead count is not known), so tick the ones to use`,
      [{ install: OH, role: "google_custom", why: "#7201's lead count is not known", transient: true }]]);
  eq("without the overflow there is no undecided field at all", "undecided" in autoPickCampaigns(noCount, "ZZO1", group1), false);
}

console.log("\nF. the share pick (Active and Draft only)");
{
  const rows = zzo1() as unknown as Array<Record<string, unknown>>;
  const today = pickShareCampaigns(rows, "ZZO1", group1);
  eq("today: blocked by the duplicate", [today.blocked, today.bySide.b2b.length], [`2 Google + Custom campaigns on ${OH}, so tick the ones to use`, 0]);
  const over = pickShareCampaigns(rows, "ZZO1", group1, ON);
  eq("with the overflow: B2B names the 2, Outlook and SEGs; the full one is a loser whose contacts the push leaves alone",
    [over.blocked, over.bySide.b2b.map((c) => [c.id, c.routing?.covers]), over.bySide.b2c.map((c) => c.id), over.overflowLosers],
    [null, [[7103, ["outlook"]], [7105, ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]], [7201, ["google_custom"]]], [7301, 7302],
      [{ id: 7101, instance_url: OH }]]);
  const noDup = pickShareCampaigns(zzo1().filter((c) => c.id !== 7201) as unknown as Array<Record<string, unknown>>, "ZZO1", group1, ON);
  eq("no duplicate: identical to the pick without the overflow, and no losers field",
    JSON.stringify(noDup) === JSON.stringify(pickShareCampaigns(zzo1().filter((c) => c.id !== 7201) as unknown as Array<Record<string, unknown>>, "ZZO1", group1)) && !("overflowLosers" in noDup), true);
}

console.log("\nF. the refill's slots and put-backs");
{
  const client = { tag: "ZZO1", b2b: OH, b2c: CO };
  const list = zzo1();
  const slotsToday = campaignSlots(list, client);
  const gcToday = slotsToday.get(`${OH}|google_custom`);
  eq("slots today: Google + Custom has no campaign (ambiguous)", [gcToday?.campaign ?? null, gcToday?.ambiguous?.map((c: Camp) => c.id)], [null, [7101, 7201]]);
  const slots = campaignSlots(list, client, ON);
  const gcSlot = slots.get(`${OH}|google_custom`);
  eq("with the overflow: the Google + Custom slot is the 2, with the loser and why",
    [gcSlot?.campaign?.id, gcSlot?.covers, gcSlot?.overflow?.losers.map((c: Camp) => c.id), gcSlot?.overflow?.why], [7201, ["google_custom"], [7101], "under the 50,000 cap"]);
  const strip = (m: Map<string, { campaign: { id: unknown } | null; covers: string[] }>) =>
    [...m].filter(([k]) => k !== `${OH}|google_custom`).map(([k, v]) => [k, v.campaign?.id ?? null, v.covers]);
  eq("... the other slots exactly as without it", strip(slots), strip(slotsToday));
  const undecidedSlots = campaignSlots(list.map((c) => (c.id === 7201 ? { ...c, status: "sending" } : c)), client, ON).get(`${OH}|google_custom`);
  eq("an unknown status: still ambiguous, with why", [undecidedSlots?.campaign ?? null, undecidedSlots?.undecided], [null, "#7201's status is not known"]);
  const byKey = new Map(list.map((c) => [campaignKey(c.instance_url, c.id), c]));
  const gLead = { esp: "Google", email: "a@zzo1-made-up.example.test" };
  const ref = { instance_url: OH, campaign_id: 7101 };
  const today = putBackLookup(list, byKey, client);
  const moveOff = putBackLookup(list, byKey, client, { limit: L, moveHeldNew: false });
  const moveOn = putBackLookup(list, byKey, client, { limit: L, moveHeldNew: true });
  const brief = (t: ReturnType<typeof putBackTarget>) => ("why" in t ? { why: t.why } : { to: t.campaign.id, instead: t.instead, overflow: t.overflow ?? null });
  eq("a held NEW lead of the full campaign: today, back to its own campaign (it waits for room there)", brief(putBackTarget(ref, gLead, today, { newLead: true })),
    { to: 7101, instead: false, overflow: null });
  eq("... with the overflow but move_held_new off: the same", brief(putBackTarget(ref, gLead, moveOff, { newLead: true })), { to: 7101, instead: false, overflow: null });
  eq("... with move_held_new on: to the 2 instead", brief(putBackTarget(ref, gLead, moveOn, { newLead: true })), { to: 7201, instead: true, overflow: "under the 50,000 cap" });
  eq("trimmed, swapped and held reused contacts (not new): their own campaign, as today", brief(putBackTarget(ref, gLead, moveOn)), { to: 7101, instead: false, overflow: null });
  eq("an Outlook lead held for Outlook: its own campaign whatever the switch", brief(putBackTarget({ instance_url: OH, campaign_id: 7103 }, { esp: "Microsoft", email: "b@zzo1-made-up.example.test" }, moveOn, { newLead: true })),
    { to: 7103, instead: false, overflow: null });
}

console.log("\nF. the bounce re-push target");
{
  const campaigns = zzo1();
  const base = { install: OH, tag: "ZZO1", bucket: "google_custom", side: "b2b", campaigns };
  const t = (bounced: number, overflow: { limit: number } | null) => {
    const r = targetFor({ ...base, bounced, overflow });
    return "campaign" in r ? { to: r.campaign.id, covers: r.covers, overflow: r.overflow ?? null } : { key: r.key, why: r.why };
  };
  eq("bounced in another campaign (#99): today it waits, two campaigns could take it", t(99, null), { key: "two campaigns could take it", why: "two campaigns could take it (#7101, #7201)" });
  eq("... with the overflow: the 2", t(99, ON), { to: 7201, covers: ["google_custom"], overflow: "under the 50,000 cap" });
  eq("bounced in the 2: the full one, the only other open one, as today (its room check holds it)", [t(7201, ON), t(7201, null)],
    [{ to: 7101, covers: ["google_custom"], overflow: null }, { to: 7101, covers: ["google_custom"], overflow: null }]);
  const r = targetFor({ ...base, bounced: 99, overflow: ON, campaigns: campaigns.map((c) => (c.id === 7201 ? { ...c, total_leads: undefined as unknown as number } : c)) });
  eq("undecided: today's key, the reason added", "key" in r ? [r.key, r.why] : r,
    ["two campaigns could take it", "two campaigns could take it (#7101, #7201) (the overflow rule could not decide: #7201's lead count is not known)"]);
}

console.log("\nF. the push stamp, read by the push worker's own routing reader");
{
  const FREEMAIL = new Set(["gmail.com", "hotmail.com", "outlook.com", "yahoo.com"]);
  const worker = (batch: Batch[], esp: string, email: string) => {
    const instanceSide = new Map<string, string>([[`ZZO1|${OH}`, "b2b"], [`ZZO1|${CO}`, "b2c"]]);
    const pick = campaignsForLead({ campaigns: batch, email, clientTag: "ZZO1", freemailDomains: FREEMAIL, instanceSide });
    if (pick.refuse !== undefined) return { refuse: pick.refuse };
    const r = routeLead({ campaigns: batch, sideTargets: pick.targets, esp, email, clientTag: "ZZO1", instanceSide, addressSide: pick.side,
      installSideOf: (d: string) => installRole(d)?.side ?? null });
    return r.targets.map((c: Batch) => c.id);
  };
  const rows = zzo1().filter((c) => !/Nurture/.test(c.name) && c.instance_url === OH);
  const facts = factsMap(rows);
  const ticked = () => stampBatch(rows);
  const plain = ticked();
  eq("ticked both, today: a Google lead to both (the cap then holds the full one, with a partial note)", worker(plain, "Google", "a@zzo1-made-up.example.test"), [7101, 7201]);
  const resolved = ticked();
  overflowStamps(resolved, (c) => facts.get(`${c.instance_url}|${String(c.id)}`) ?? null, L);
  eq("with the overflow's stamps: a Google lead to the 2 only, an Outlook lead to Outlook, a Mimecast lead to SEGs",
    [worker(resolved, "Google", "a@zzo1-made-up.example.test"), worker(resolved, "Microsoft / Outlook", "a@zzo1-made-up.example.test"),
      worker(resolved, "Mimecast", "a@zzo1-made-up.example.test")], [[7201], [7103], [7105]]);
  // The automated writers stamp their pick with the pick and its left-out campaigns as the shadow.
  const pick: AutoPick<Camp> = autoPickCampaigns(zzo1(), "ZZO1", group1, ON);
  const batch: Batch[] = pick.picked.map((c) => ({ id: c.id, name: c.name, instance_url: c.instance_url }));
  stampCampaigns(batch, group1, [...pick.picked, ...pick.left.map((l) => l.campaign)]);
  eq("promotion and client runs: the pick's batch names the 2 for google_custom; a Google lead goes to the 2",
    [batch.map((c) => [c.id, c.routing?.covers]), worker(batch, "Google", "a@zzo1-made-up.example.test")],
    [[[7103, ["outlook"]], [7105, ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"]], [7201, ["google_custom"]], [7301, ["gmail", "other"]], [7302, ["outlook"]]], [7201]]);
}

console.log("\nF. clients without a duplicate: the overflow changes nothing anywhere");
{
  const list = zzo1().filter((c) => c.id !== 7201);
  const client = { tag: "ZZO1", b2b: OH, b2c: CO };
  eq("autopick", JSON.stringify(autoPickCampaigns(list, "ZZO1", group1, ON)) === JSON.stringify(autoPickCampaigns(list, "ZZO1", group1)), true);
  eq("the refill's slots", JSON.stringify([...campaignSlots(list, client, ON)]) === JSON.stringify([...campaignSlots(list, client)]), true);
  const byKey = new Map(list.map((c) => [campaignKey(c.instance_url, c.id), c]));
  const leads = [{ esp: "Google", email: "a@x.example.test" }, { esp: "Mimecast", email: "a@x.example.test" }, { esp: "Microsoft", email: "a@x.example.test" }];
  const refs = list.map((c) => ({ instance_url: c.instance_url, campaign_id: c.id }));
  const all = (lookup: ReturnType<typeof putBackLookup>) => refs.flatMap((r) => leads.map((l) => putBackTarget(r, l, lookup, { newLead: true })));
  eq("put-backs", JSON.stringify(all(putBackLookup(list, byKey, client, { limit: L, moveHeldNew: true }))) === JSON.stringify(all(putBackLookup(list, byKey, client))), true);
  const rt = (overflow: { limit: number } | null) => [7101, 7103, 7105, 99].map((bounced) => targetFor({ install: OH, tag: "ZZO1", bounced, bucket: "google_custom", side: "b2b", campaigns: list, overflow }));
  eq("the bounce re-push", JSON.stringify(rt(ON)) === JSON.stringify(rt(null)), true);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
