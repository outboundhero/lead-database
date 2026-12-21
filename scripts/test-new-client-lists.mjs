#!/usr/bin/env node
// New clients join the pipeline lists (2026-12-16, no migration):
// scripts/lib/enrich/new-client-lists.mjs, the enrichment worker's sweep that
// puts every new Active client on the five pipeline client lists
// (enrich_settings company_pipeline, people_pipeline, personalisation,
// promotion and clay_search, at value.tags), and its wiring in
// scripts/enrich-worker.mjs.
//
// LOCAL DATABASE ONLY, under the shared lock, with the enrichment worker
// stopped (it refuses to run while a worker's heartbeat is fresh):
//
//   node --env-file=.env.local scripts/test-new-client-lists.mjs
//
// It makes made-up clients (NCLTEST_*, a prefix of its own: the never-contact
// suite uses nctest_) and sweeps with a setting key of its own,
// new_client_lists_ncltest, every sweep scoped (opts.tags) to its own clients,
// so none of the local roster's clients is ever touched and the real
// new_client_lists row is never read or written (it is checked unchanged at the
// end). It saves the five list rows and every row the settings sheet reads
// (value and updated_by) before it starts and puts them back at the end
// (updated_at can't be put back: its trigger moves it), and removes its client
// rows, its made-up pipeline tables (and their rows), its setting row and the
// audit rows its sweeps wrote. It never spawns the
// worker (scripts/test-companies.mjs checks that a draining worker never
// sweeps). Nothing reaches a network: fetch refuses every address and no paid
// key is read.
//
//   P1 the setting read (newClientListsFrom)          P2 the tag format against the sheet's copies
//   P3 the plan (planNewClients)                       P4 the audit texts and log lines
//   P5 stand-ins: a missing table, a lock wait, refused arguments
//   D1 Active by the same test as isActiveStatus; a tag the sheet can't take
//   D2 the first run (and one waiting for a client)    D3 a second run does nothing
//   D4 a join: only tags changed, appended, the cache cleared
//   D5 a removal sticks                                D6 a partial join          D7 a client already everywhere
//   D8 the hold and raising it                         D9 a narrowed lists        D10 off and bad settings
//   D11 unusable and full lists                        D12 seen by hand, a new first run
//   D13 a lock wait                                    D14 the sheet's save waits for a sweep
//   D15 a sweep waits for the sheet's save (no lost update)
//   D16 two sweeps at once                             D17 two first runs at once
//   D18 a failure before COMMIT                        D19 the settings route
//   D20 a held backlog waits (made-up Companies and People tables with held rows)
//   D20b a Non-Cleaning or OS client never joins personalisation (one with a held row: the plan made again with it)
//   D20c a client retyped after it joined (personalisation_skipped)
//   D21 only the made-up clients were touched          D22 the SQL in CLAUDE.md
//   W the worker's wiring and the module's text        Z everything put back

import pg from "pg";
import { readFileSync } from "node:fs";
import { checker, dropPaidKeys, localDatabaseUrl, routeLoader } from "./fixtures/test-support.mjs";
import { isActiveStatus } from "./lib/bison-groups.mjs";
import { normTag, readSettings } from "./lib/enrich/settings.mjs";
import {
  NEW_CLIENT_LIST_KEYS, NEW_CLIENT_LISTS, NEW_CLIENT_LISTS_CAPABILITY, NEW_CLIENT_LISTS_KEY, NEW_CLIENTS_APPEND_SQL, NEW_CLIENTS_AUDIT_SQL,
  NEW_CLIENTS_EVERY_MS, NEW_CLIENTS_HELD_DEFAULT, NEW_CLIENTS_HELD_RANGE, NEW_CLIENTS_HELD_SQL, NEW_CLIENTS_HELD_TEMPLATES, NEW_CLIENTS_INSERT_SQL,
  NEW_CLIENTS_LIST_MAX, NEW_CLIENTS_LOCK_SQL, NEW_CLIENTS_LOCK_TIMEOUT_MS, NEW_CLIENTS_MAX_DEFAULT, NEW_CLIENTS_MAX_RANGE, NEW_CLIENTS_MERGE_SQL,
  NEW_CLIENTS_RETRY_MS, NEW_CLIENTS_ROSTER_SQL, NEW_CLIENTS_STATEMENT_TIMEOUT_MS, SHEET_TAG,
  newClientListsFrom, newClientsAuditText, newClientsBaselineText, newClientsLogLines, planNewClients, sweepNewClients,
} from "./lib/enrich/new-client-lists.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
const net = { refused: 0 };
globalThis.fetch = async () => {
  net.refused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};
const USER = "7c1e0000-0000-4000-8000-000000000a11";
const { T: RT, route, srcModule, call } = routeLoader(USER);
const count = checker();
const { check, section } = count;

const source = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortKeys = (o) => (Array.isArray(o) ? o.map(sortKeys) : o && typeof o === "object" ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])])) : o);
const sameObj = (a, b) => same(sortKeys(a), sortKeys(b));
const sameSet = (a, b) => same([...new Set(a)].sort(), [...new Set(b)].sort());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what}: still waiting after ${ms} ms`); })]);

const FIVE = [...NEW_CLIENT_LIST_KEYS];
const LABELS = "company pulls, people runs, personalisation, promotion, Clay searches";
const JOINED = "Pipeline settings: new clients joined the pipeline lists automatically: ";
const TEST_KEY = "new_client_lists_ncltest";
const T = (s) => `NCLTEST_${s}`;
const [A, B, C, H, I, J, K, L, M, N, O, O2, O3, P, Q, R, S, U, V, W, Y] =
  ["A", "B", "C", "H", "I", "J", "K", "L", "M", "N", "O", "O2", "O3", "P", "Q", "R", "S", "U", "V", "W", "Y"].map(T);
// D20's clients: BK waits on its held rows (a paused table's too), BJ joins beside it, BO's held rows are all in
// paused tables and it waits as well, BL is already on company pulls, BM waits until max_held_rows is dropped, BN is
// added by an admin by hand.
const [BK, BJ, BL, BM, BN, BO] = ["BACKLOG_K", "BACKLOG_J", "BACKLOG_L", "BACKLOG_M", "BACKLOG_N", "BACKLOG_O"].map(T);
const BAD = "NCLTEST BAD"; // Active, but the sheet can't take a tag with a space
// D20b's clients: Non-Cleaning, " os ", a type not on the exempt list, and Non-Cleaning with a held Maps row (D20c retypes
// them). D20c's own: a Non-Cleaning client an admin puts on personalisation while it is churned, then takes off again.
const [TNC, TOS, TCC, TNH, TNA] = ["TYPE_NC", "TYPE_OS", "TYPE_CC", "TYPE_NC_HELD", "TYPE_NC_AWAY"].map(T);
const SCOPE = [A, B, C, H, I, J, K, L, M, N, O, O2, O3, P, Q, R, S, U, V, W, Y, BK, BJ, BL, BM, BN, BO, TNC, TOS, TCC, TNH, TNA, BAD];
const STATUSES = ["Active", " healthy ", "ACTIVE", "Paused", "", null, "Confirmed Churn", "Active\t", "Good terms", "Not Found"];
const STATUS_TAGS = STATUSES.map((_, i) => T(`ST${String(i + 1).padStart(2, "0")}`));

const pool = new pg.Pool({ connectionString: url, max: 8, application_name: "ncltest" });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null;
const all = async (sql, params) => (await pool.query(sql, params)).rows;

/** The settings sheet's rows (SETTING_KEYS, read from server.ts so it can't drift) and the five lists. */
const ROUTE_KEYS = [...(/const SETTING_KEYS = \[([\s\S]*?)\];/.exec(source("src/lib/companies/server.ts"))?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
const SNAP_KEYS = [...new Set([...FIVE, ...ROUTE_KEYS])];
let snapshot = null;
let realBefore;
let runStart = null;
const auditIds = new Set();
const openClients = new Set();
const gates = [];

// ── Helpers ─────────────────────────────────────────────────────────────────

async function setStatus(tag, status) {
  await pool.query(`INSERT INTO client_tags (tag, status) VALUES ($1, $2) ON CONFLICT (tag) DO UPDATE SET status = EXCLUDED.status`, [tag, status]);
}
/** The five list rows: key -> { value, tags, rest (value - tags), at, by }. */
async function lists() {
  const rows = await all(
    `SELECT key, value, CASE WHEN jsonb_typeof(value) = 'object' THEN value - 'tags' END AS rest, updated_at::text AS at, updated_by AS by
       FROM enrich_settings WHERE key = ANY($1::text[])`,
    [FIVE]
  );
  return Object.fromEntries(rows.map((r) => [r.key, { value: r.value, tags: r.value?.tags ?? null, rest: r.rest, at: r.at, by: r.by }]));
}
const listsSame = (a, b) => FIVE.every((k) => sameObj(a[k]?.value, b[k]?.value) && a[k]?.at === b[k]?.at);
/** The test row and the five lists as ORDER BY key gives them: the order the sweep and the sheet's save lock them in. */
const keyOrder = async () => (await all(`SELECT key FROM enrich_settings WHERE key = ANY($1::text[]) ORDER BY key`, [[TEST_KEY, ...FIVE]])).map((x) => x.key);
const testRow = () => one(`SELECT value, updated_at::text AS at, updated_by FROM enrich_settings WHERE key = $1`, [TEST_KEY]);
const realRow = () => one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = $1`, [NEW_CLIENT_LISTS_KEY]);
const audits = () =>
  all(
    `SELECT id::text AS id, details, performed_by FROM audit_logs
      WHERE action = 'enrich_settings' AND performed_by IS NULL AND details LIKE 'Pipeline settings: new clients%' AND created_at >= $1
      ORDER BY created_at, id`,
    [runStart]
  );
/** What a sweep must leave as it was when it writes nothing: the lists, the test row and the audit rows. */
async function state() {
  return { lists: await lists(), row: await testRow(), audits: (await audits()).length };
}
const unchanged = (a, b) => listsSame(a.lists, b.lists) && sameObj(a.row, b.row) && a.audits === b.audits;
async function sweep(extra = {}) {
  const r = await sweepNewClients(pool, { key: TEST_KEY, tags: SCOPE, ...extra });
  if (r.audit_id) auditIds.add(r.audit_id);
  return r;
}
const setTest = (patch) => pool.query(`UPDATE enrich_settings SET value = value || $2::jsonb WHERE key = $1`, [TEST_KEY, JSON.stringify(patch)]);
const dropTest = (k) => pool.query(`UPDATE enrich_settings SET value = value - $2 WHERE key = $1`, [TEST_KEY, k]);
const appendRaw = (key, entries) =>
  pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{tags}', (value -> 'tags') || $2::jsonb) WHERE key = $1`, [key, JSON.stringify(entries)]);
async function connect() {
  const c = await pool.connect();
  openClients.add(c);
  return c;
}
async function done(c, end = "ROLLBACK") {
  try {
    await c.query(end);
  } finally {
    openClients.delete(c);
    c.release();
  }
}
/** An admin's save of one list, as the sheet's save does it: every settings row locked in key order first. */
async function adminRemove(key, tag) {
  const c = await connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT key FROM enrich_settings WHERE key = ANY($1::text[]) ORDER BY key FOR UPDATE`, [SNAP_KEYS]);
    await c.query(
      `UPDATE enrich_settings
          SET value = jsonb_set(value, '{tags}', coalesce((SELECT jsonb_agg(e.t ORDER BY e.i) FROM jsonb_array_elements(value -> 'tags') WITH ORDINALITY AS e(t, i)
                                                            WHERE e.t <> to_jsonb($2::text)), '[]'::jsonb))
        WHERE key = $1`,
      [key, tag]
    );
    await done(c, "COMMIT");
  } catch (e) {
    await done(c).catch(() => {});
    throw e;
  }
}
/** A gate a hook waits on, opened by the test (or by the finally block, so nothing is left hanging). */
function gate() {
  let open;
  const p = new Promise((r) => (open = r));
  gates.push(open);
  return { wait: () => p, open };
}
/** Until one of this run's sessions waits on a row lock (a sweep or a save queued behind another's locks). */
async function lockWaitSeen(ms = 4000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const r = await one(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'ncltest' AND wait_event_type = 'Lock' AND state = 'active'`);
    if (r.n > 0) return true;
    await sleep(25);
  }
  return false;
}
/** The line every sweep in scope gives while the made-up unfit client is Active (the worker logs it once). */
const unfitLine = { kind: "unfit", line: `new client lists: "${BAD}" is Active but not a client tag the settings sheet takes, so never added`, once: true };
const tagsOf = (ls, k) => (ls[k]?.tags ?? []).filter((x) => typeof x === "string").map((x) => normTag(x));
const onEvery = (ls, tag, keys = FIVE) => keys.every((k) => tagsOf(ls, k).includes(tag));
const onNone = (ls, tag, keys = FIVE) => keys.every((k) => !tagsOf(ls, k).includes(tag));
const timesOn = (ls, k, tag) => tagsOf(ls, k).filter((x) => x === tag).length;

// ── P. Pure ─────────────────────────────────────────────────────────────────

function partP() {
  section("P1. The setting read (newClientListsFrom)");
  const none = newClientListsFrom(undefined);
  check("no row: on, the five lists, 20 a sweep, 2,000 held rows, nothing seen, a first run due",
    none.ok && none.missing === true && none.enabled === true && same(none.lists, FIVE) && none.max_per_sweep === NEW_CLIENTS_MAX_DEFAULT &&
      NEW_CLIENTS_MAX_DEFAULT === 20 && none.max_held_rows === NEW_CLIENTS_HELD_DEFAULT && NEW_CLIENTS_HELD_DEFAULT === 2000 && same(none.seen, []) &&
      none.needsBaseline === true, JSON.stringify(none));
  const empty = newClientListsFrom({});
  check("{}: the same, but not missing", empty.ok && empty.missing === false && empty.enabled && same(empty.lists, FIVE) && empty.max_per_sweep === 20 &&
    empty.max_held_rows === 2000 && empty.needsBaseline);
  check("enabled false: off", newClientListsFrom({ enabled: false }).ok && newClientListsFrom({ enabled: false }).enabled === false);
  check("enabled 'false', 1 or null: not valid, with the reason",
    ["false", 1, null].every((v) => { const s = newClientListsFrom({ enabled: v }); return !s.ok && s.why === "enabled must be true or false"; }));
  const sub = newClientListsFrom({ lists: ["clay_search", "company_pipeline"] });
  check("a subset of lists comes back in the sheet's order", sub.ok && same(sub.lists, ["company_pipeline", "clay_search"]), JSON.stringify(sub));
  const listsWhy = "lists must name some of company_pipeline, people_pipeline, personalisation, promotion, clay_search, each once";
  check("lists empty, unknown, twice, or not a list: not valid",
    [[], ["promotions"], ["promotion", "promotion"], "promotion", [7], null].every((v) => { const s = newClientListsFrom({ lists: v }); return !s.ok && s.why === listsWhy; }));
  check("the Facebook emails switch (C8) is never one of the sweep's lists: a stored list naming it is refused, alone or with the others",
    !NEW_CLIENT_LIST_KEYS.includes("facebook_emails") && !NEW_CLIENT_LISTS.some((l) => l.key === "facebook_emails") &&
      [["facebook_emails"], [...FIVE, "facebook_emails"]].every((v) => { const s = newClientListsFrom({ lists: v }); return !s.ok && s.why === listsWhy; }));
  check("max_per_sweep 1 and 500 are taken", newClientListsFrom({ max_per_sweep: 1 }).max_per_sweep === 1 && newClientListsFrom({ max_per_sweep: 500 }).max_per_sweep === 500 &&
    NEW_CLIENTS_MAX_RANGE.min === 1 && NEW_CLIENTS_MAX_RANGE.max === 500);
  check("max_per_sweep 0, 501, 2.5 or '20': not valid",
    [0, 501, 2.5, "20", null].every((v) => { const s = newClientListsFrom({ max_per_sweep: v }); return !s.ok && s.why === "max_per_sweep must be a whole number from 1 to 500"; }));
  check("max_held_rows 0 and 10,000,000 are taken", newClientListsFrom({ max_held_rows: 0 }).max_held_rows === 0 &&
    newClientListsFrom({ max_held_rows: 10_000_000 }).max_held_rows === 10_000_000 && NEW_CLIENTS_HELD_RANGE.min === 0 && NEW_CLIENTS_HELD_RANGE.max === 10_000_000);
  check("max_held_rows -1, 10,000,001, 2.5, '2000' or null: not valid",
    [-1, 10_000_001, 2.5, "2000", null].every((v) => { const s = newClientListsFrom({ max_held_rows: v }); return !s.ok && s.why === "max_held_rows must be a whole number from 0 to 10,000,000"; }));
  const seen = newClientListsFrom({ seen: [" ncltest_a ", 7, "", "NCLTEST_A", "ncltest_b"] });
  check("seen: text only, trimmed, upper case, once each, sorted; a first run is not due", seen.ok && same(seen.seen, [A, B]) && seen.needsBaseline === false, JSON.stringify(seen));
  check("seen as [] is not a first run", newClientListsFrom({ seen: [] }).needsBaseline === false);
  check("seen not a list: not valid", ["x", null, {}].every((v) => { const s = newClientListsFrom({ seen: v }); return !s.ok && s.why === "seen must be a list of client tags"; }));
  const skippedRead = newClientListsFrom({ seen: [], personalisation_skipped: [" ncltest_b ", 7, "", "NCLTEST_A", "ncltest_b"] });
  check("personalisation_skipped: text only, trimmed, upper case, once each, sorted, as seen; absent (or no row): none",
    skippedRead.ok && same(skippedRead.personalisation_skipped, [A, B]) && same(newClientListsFrom({ seen: [] }).personalisation_skipped, []) &&
      same(none.personalisation_skipped, []), JSON.stringify(skippedRead));
  check("personalisation_skipped not a list: not valid",
    ["x", null, {}].every((v) => { const s = newClientListsFrom({ seen: [], personalisation_skipped: v }); return !s.ok && s.why === "personalisation_skipped must be a list of client tags"; }));
  check("a key it doesn't know is ignored", newClientListsFrom({ note: "kept", enabled: true, seen: [] }).ok);
  check("a value that is not an object: not valid",
    ["x", [], null, 3].every((v) => { const s = newClientListsFrom(v); return !s.ok && s.why === "the setting is not a JSON object"; }));

  section("P2. The tag format is the settings sheet's");
  const literal = (file) => /const TAG_TEXT = \/(.+)\/;/.exec(source(file))?.[1];
  check("SHEET_TAG's text is TAG_TEXT in src/lib/companies/server.ts and in scripts/lib/enrich/settings.mjs",
    SHEET_TAG.source === literal("src/lib/companies/server.ts") && SHEET_TAG.source === literal("scripts/lib/enrich/settings.mjs") && SHEET_TAG.flags === "",
    `${SHEET_TAG.source} / ${literal("src/lib/companies/server.ts")} / ${literal("scripts/lib/enrich/settings.mjs")}`);
  check("AB&CD, X-OS, A_B and 64 characters fit", ["AB&CD", "X-OS", "A_B", "9A", "A".repeat(64)].every((t) => SHEET_TAG.test(t)));
  check("'AB CD', 'A.B', '', '-AB' and 65 characters don't", ["AB CD", "A.B", "", "-AB", "A".repeat(65), "ab"].every((t) => !SHEET_TAG.test(t)));

  section("P3. The plan (planNewClients)");
  const rows = new Map([
    ["company_pipeline", { enabled: false, tags: ["NCLTEST_A", " ncltest_x ", 7, null] }],
    ["people_pipeline", { tags: [" ncltest_x "] }],
    ["personalisation", { tags: ["ncltest_x", "NCLTEST_Y"] }],
    ["promotion", { tags: ["NCLTEST_X"] }],
    ["clay_search", { tags: ["NCLTEST_X", "NCLTEST_Y"] }],
  ]);
  const p = planNewClients({
    setting: newClientListsFrom({ seen: [A] }),
    roster: ["NCLTEST_A", " ncltest_x ", "NCLTEST_Y", "NCLTEST_Z", "NCLTEST BAD", "ncltest_z", "", "A.B", 42],
    rows,
  });
  check("active: the tags the sheet takes, trimmed, upper case, once, sorted; unfit: the others",
    same(p.active, [A, T("X"), T("Y"), T("Z")]) && same(p.unfit, ["A.B", BAD]), JSON.stringify({ active: p.active, unfit: p.unfit }));
  check("candidates: active and not seen; an unfit tag never is one", same(p.candidates, [T("X"), T("Y"), T("Z")]));
  check("an entry counts by normTag (' ncltest_x ' is NCLTEST_X): on every list, so only marked", same(p.already, [T("X")]));
  check("a partial client joins only the lists missing it, in the sheet's order; a new one joins all five",
    same(p.joiners, [{ tag: T("Y"), lists: ["company_pipeline", "people_pipeline", "promotion"] }, { tag: T("Z"), lists: FIVE }]), JSON.stringify(p.joiners));
  check("appends per list, sorted",
    sameObj(p.appends, { company_pipeline: [T("Y"), T("Z")], people_pipeline: [T("Y"), T("Z")], personalisation: [T("Z")], promotion: [T("Y"), T("Z")], clay_search: [T("Z")] }),
    JSON.stringify(p.appends));
  check("entries that are not text are ignored; nothing is unusable", same(p.unusable, []));
  check("unlisted: active tags missing from a list (A is seen but only on company pulls)", same(p.unlisted, [A, T("Y"), T("Z")]), JSON.stringify(p.unlisted));
  const typed = planNewClients({
    setting: newClientListsFrom({ seen: [] }),
    roster: [T("TY_NC"), T("TY_OS"), T("TY_SP"), T("TY_CL"), T("TY_CC"), T("TY_NONE"), T("TY_ON")],
    rows: new Map(FIVE.map((k) => [k, { tags: k === "personalisation" ? [] : [T("TY_ON")] }])),
    types: new Map([[T("TY_NC"), "Non-Cleaning"], [T("TY_OS"), "OS"], [T("TY_SP"), " non cleaning "], [T("TY_CL"), "Cleaning"], [T("TY_CC"), "Commercial Cleaning"],
      [T("TY_NONE"), null], [T("TY_ON"), "Non-Cleaning"]]),
  });
  const listsOf = (tag) => typed.joiners.find((j) => j.tag === tag)?.lists ?? null;
  const FOUR = FIVE.filter((k) => k !== "personalisation");
  check("a Non-Cleaning or OS client (any case, spacing or hyphen) joins every list but personalisation; Cleaning, an unknown type and no type join all five",
    [T("TY_NC"), T("TY_OS"), T("TY_SP")].every((t) => same(listsOf(t), FOUR)) && [T("TY_CL"), T("TY_CC"), T("TY_NONE")].every((t) => same(listsOf(t), FIVE)),
    JSON.stringify(typed.joiners));
  check("... an exempt client already on the other four is only marked handled, and is not reported unlisted",
    typed.already.includes(T("TY_ON")) && !typed.unlisted.includes(T("TY_ON")) && !typed.appends.personalisation?.some((t) => [T("TY_NC"), T("TY_OS"), T("TY_SP")].includes(t)),
    JSON.stringify({ already: typed.already, unlisted: typed.unlisted, appends: typed.appends.personalisation }));
  check("... with no types given, every client counts as cleaning (all five)",
    same(planNewClients({ setting: newClientListsFrom({ seen: [] }), roster: [T("TY_NC")], rows: new Map(FIVE.map((k) => [k, { tags: [] }])) }).joiners[0]?.lists, FIVE));

  // A retype: the handled clients in personalisation_skipped are looked at again, with each one's type now.
  const RT = (s) => T(`RT_${s}`);
  const rtRows = new Map(FIVE.map((k) => [k, {
    tags: k === "personalisation" ? [RT("ON"), " ncltest_rt_new_all "] : [RT("CL"), RT("NC"), RT("ON"), RT("RM"), RT("NEW_ON"), RT("NEW_ALL")],
  }]));
  const rtSetting = (extra = {}) => newClientListsFrom({
    seen: [RT("CL"), RT("NC"), RT("ON"), RT("GONE"), RT("RM")], personalisation_skipped: [RT("CL"), RT("NC"), RT("ON"), RT("GONE")], ...extra,
  });
  const rtRoster = [RT("CL"), RT("NC"), RT("ON"), RT("RM"), RT("NEW_NC"), RT("NEW_ON"), RT("NEW_ALL")];
  const rtTypes = new Map([[RT("CL"), "Cleaning"], [RT("NC"), "Non-Cleaning"], [RT("ON"), "OS"], [RT("RM"), "Cleaning"], [RT("NEW_NC"), "Non-Cleaning"],
    [RT("NEW_ON"), " os "], [RT("NEW_ALL"), "Non-Cleaning"]]);
  const rt = planNewClients({ setting: rtSetting(), roster: rtRoster, rows: rtRows, types: rtTypes });
  check("retyped: a handled client in personalisation_skipped, Active, now Cleaning, not on personalisation, joins personalisation alone (sorted with the new joiners)",
    same(rt.retyped, [RT("CL")]) && same(rt.joiners, [{ tag: RT("CL"), lists: ["personalisation"] }, { tag: RT("NEW_NC"), lists: FOUR }]) &&
      same(rt.appends.personalisation, [RT("CL")]), JSON.stringify({ retyped: rt.retyped, joiners: rt.joiners }));
  check("... relisted: one found on personalisation (an admin added it), no joiner; one still Non-Cleaning and one not Active, both off " +
    "personalisation, stay, no joiner",
    same(rt.relisted, [RT("ON")]) && !rt.joiners.some((j) => [RT("ON"), RT("NC"), RT("GONE")].includes(j.tag)), JSON.stringify({ relisted: rt.relisted }));
  check("... a cleaning client an admin took off personalisation (never in personalisation_skipped) is not added back", !rt.joiners.some((j) => j.tag === RT("RM")));
  check("... the list after: the retyped and the relisted out, the still exempt and the not Active kept, the new exempt clients left off personalisation " +
    "in (a joiner, and one already on the other four), one already on all five not",
    same(rt.skipped, [RT("GONE"), RT("NC"), RT("NEW_NC"), RT("NEW_ON")]) && same(rt.already, [RT("NEW_ALL"), RT("NEW_ON")]),
    JSON.stringify({ skipped: rt.skipped, already: rt.already }));
  const rtOff = [
    planNewClients({ setting: rtSetting({ lists: FOUR }), roster: rtRoster, rows: rtRows, types: rtTypes }),
    planNewClients({ setting: rtSetting(), roster: rtRoster, rows: rtRows }),
    planNewClients({ setting: rtSetting(), roster: rtRoster, rows: new Map([...rtRows, ["personalisation", { enabled: true }]]), types: rtTypes }),
  ];
  check("... personalisation left out of lists, no types given, or personalisation not usable: nobody retyped or relisted, the list as it was",
    rtOff.every((x) => same(x.retyped, []) && same(x.relisted, []) && same(x.skipped, [RT("CL"), RT("GONE"), RT("NC"), RT("ON")]) && !x.joiners.some((j) => j.tag === RT("CL"))),
    JSON.stringify(rtOff.map((x) => ({ retyped: x.retyped, relisted: x.relisted, skipped: x.skipped }))));
  const rtGoneOn = planNewClients({
    setting: rtSetting(), roster: rtRoster, rows: new Map([...rtRows, ["personalisation", { tags: [...rtRows.get("personalisation").tags, RT("GONE")] }]]), types: rtTypes,
  });
  check("... one not Active found on personalisation (an admin added it while it was away) is relisted as well: out of the list, no joiner",
    same(rtGoneOn.relisted, [RT("GONE"), RT("ON")]) && same(rtGoneOn.retyped, [RT("CL")]) && same(rtGoneOn.skipped, [RT("NC"), RT("NEW_NC"), RT("NEW_ON")]) &&
      !rtGoneOn.joiners.some((j) => j.tag === RT("GONE")), JSON.stringify({ relisted: rtGoneOn.relisted, skipped: rtGoneOn.skipped }));
  const fill = Array.from({ length: 1999 }, (_, i) => T(`FILL_${i}`));
  const bad = planNewClients({
    setting: newClientListsFrom({ seen: [] }),
    roster: [T("M"), T("N")],
    rows: new Map([["company_pipeline", []], ["people_pipeline", { enabled: true }], ["promotion", { tags: fill }], ["clay_search", { tags: [] }]]),
  });
  check("unusable lists, each with its reason, in the sheet's order",
    same(bad.unusable, [
      { key: "company_pipeline", why: "not a setting object" }, { key: "people_pipeline", why: "no client list (tags)" },
      { key: "personalisation", why: "no settings row" }, { key: "promotion", why: "full: 1999 + 2 would pass 2,000 clients" },
    ]), JSON.stringify(bad.unusable));
  check("... and a JSON null value is not a setting object", planNewClients({ setting: newClientListsFrom({ seen: [] }), roster: [], rows: new Map([["company_pipeline", null]]) })
    .unusable.some((u) => u.key === "company_pipeline" && u.why === "not a setting object"));
  check("a list at 2,000 with nobody to add is not full", !planNewClients({
    setting: newClientListsFrom({ seen: [] }), roster: [], rows: new Map(FIVE.map((k) => [k, { tags: k === "promotion" ? [...fill, T("FILL_X")] : [] }])),
  }).unusable.length && NEW_CLIENTS_LIST_MAX === 2000);
  const narrow = planNewClients({
    setting: newClientListsFrom({ seen: [], lists: ["company_pipeline", "clay_search"] }),
    roster: [T("M")],
    rows: new Map([["company_pipeline", { tags: [] }], ["clay_search", { tags: [] }]]),
  });
  check("a list left out of lists is neither checked (no row: fine) nor appended",
    same(narrow.unusable, []) && sameObj(narrow.appends, { company_pipeline: [T("M")], clay_search: [T("M")] }) && same(narrow.joiners, [{ tag: T("M"), lists: ["company_pipeline", "clay_search"] }]));

  // Held rows (S3b): a join may set at most max_held_rows of them to work.
  const heldLists = (extra = {}) => new Map(FIVE.map((k) => [k, { tags: [], ...(extra[k] ?? {}) }]));
  const heldMap = new Map([
    [T("HELD_A"), { company_pipeline: 11 }],
    [T("HELD_B"), { company_pipeline: 10 }],
    [T("HELD_C"), { company_pipeline: 6, people_pipeline: 5 }],
    [T("HELD_D"), { company_pipeline: 50, people_pipeline: 3 }],
  ]);
  const hp = planNewClients({
    setting: newClientListsFrom({ seen: [], max_held_rows: 10 }),
    roster: [T("HELD_A"), T("HELD_B"), T("HELD_C"), T("HELD_D"), T("HELD_E")],
    rows: heldLists({ company_pipeline: { tags: [T("HELD_D")] } }),
    held: heldMap,
  });
  check("held rows: over max_held_rows (11 on company pulls; 6 + 5 on company pulls and people runs) waits; at the limit (10) joins",
    same(hp.backlog, [{ tag: T("HELD_A"), rows: 11, lists: FIVE }, { tag: T("HELD_C"), rows: 11, lists: FIVE }]) &&
      same(hp.joiners.map((j) => j.tag), [T("HELD_B"), T("HELD_D"), T("HELD_E")]), JSON.stringify({ backlog: hp.backlog, joiners: hp.joiners }));
  check("... only the lists it would join count: HELD_D, already on company pulls, counts its 3 people rows, not its 50, and joins the other four",
    same(hp.joiners.find((j) => j.tag === T("HELD_D"))?.lists, ["people_pipeline", "personalisation", "promotion", "clay_search"]));
  check("... the waiting are neither appended nor 'already': appends hold only the joiners",
    FIVE.every((k) => !(hp.appends[k] ?? []).includes(T("HELD_A")) && !(hp.appends[k] ?? []).includes(T("HELD_C"))) && same(hp.already, []) &&
      same(hp.appends.company_pipeline, [T("HELD_B"), T("HELD_E")]) && same(hp.appends.people_pipeline, [T("HELD_B"), T("HELD_D"), T("HELD_E")]), JSON.stringify(hp.appends));
  const hpNarrow = planNewClients({
    setting: newClientListsFrom({ seen: [], max_held_rows: 10, lists: ["people_pipeline", "promotion"] }),
    roster: [T("HELD_A"), T("HELD_C")],
    rows: heldLists(),
    held: heldMap,
  });
  check("lists without company_pipeline: HELD_A's 11 company rows don't count (joins); HELD_C's 5 people rows are within 10 (joins)",
    same(hpNarrow.backlog, []) && same(hpNarrow.joiners.map((j) => j.tag), [T("HELD_A"), T("HELD_C")]), JSON.stringify(hpNarrow));
  const hpZero = planNewClients({ setting: newClientListsFrom({ seen: [], max_held_rows: 0 }), roster: [T("HELD_B"), T("HELD_E")], rows: heldLists(), held: heldMap });
  check("max_held_rows 0: any held row waits, none joins",
    same(hpZero.backlog, [{ tag: T("HELD_B"), rows: 10, lists: FIVE }]) && same(hpZero.joiners.map((j) => j.tag), [T("HELD_E")]));
  check("no held counts given: nobody waits", same(planNewClients({ setting: newClientListsFrom({ seen: [] }), roster: [T("HELD_A")], rows: heldLists() }).backlog, []));
  const hpFull = planNewClients({
    setting: newClientListsFrom({ seen: [], max_held_rows: 10 }), roster: [T("HELD_A"), T("HELD_E")], rows: heldLists({ promotion: { tags: fill } }), held: heldMap,
  });
  check("a list's room counts only those that join: 1,999 + HELD_E fits, HELD_A waiting",
    same(hpFull.unusable, []) && same(hpFull.appends.promotion, [T("HELD_E")]) && same(hpFull.backlog.map((b) => b.tag), [T("HELD_A")]), JSON.stringify(hpFull.unusable));

  section("P4. The audit texts and the log lines");
  check("one client on all five", newClientsAuditText([{ tag: A, lists: FIVE }]) === `${JOINED}${A} (${LABELS})`);
  check("two groups, in the order they first appear, the lists in the sheet's order",
    newClientsAuditText([{ tag: A, lists: FIVE }, { tag: B, lists: ["clay_search", "promotion"] }, { tag: C, lists: FIVE }]) ===
      `${JOINED}${A}, ${C} (${LABELS}); ${B} (promotion, Clay searches)`);
  check("the first run's text",
    newClientsBaselineText({ seen: 91, unlisted: [] }) ===
      `Pipeline settings: new clients join the pipeline lists automatically from now on (${LABELS}); first run: 91 Active clients counted as already handled, none added`);
  check("... with clients not on every list, and one client",
    newClientsBaselineText({ seen: 1, unlisted: [A], lists: ["clay_search", "company_pipeline"] }) ===
      `Pipeline settings: new clients join the pipeline lists automatically from now on (company pulls, Clay searches); first run: 1 Active client counted as already handled, none added; not on every list, left as they are: ${A}`);
  const base = {
    why: null, key: TEST_KEY, added: [], marked_seen: [], held: [], backlog: [], unfit: [], unusable: [], baseline: null, audit: null, audit_id: null, lists: FIVE,
    max_per_sweep: 20, max_held_rows: 2000,
  };
  const linesOf = (r) => newClientsLogLines({ ...base, ...r });
  const joined = linesOf({ outcome: "joined", added: [{ tag: A, lists: FIVE }, { tag: B, lists: ["promotion"] }], marked_seen: [A, B, C] });
  check("joined: every time, the groups, and those only marked (on every list they would join: a Non-Cleaning or OS client is not on personalisation)",
    same(joined, [{ kind: "joined", line: `new client lists: 2 joined: ${A} (${LABELS}); ${B} (promotion); 1 already on every list it would join, marked handled`, once: false }]),
    JSON.stringify(joined));
  const withRetyped = linesOf({ outcome: "joined", added: [{ tag: A, lists: ["personalisation"] }, { tag: B, lists: FIVE }], marked_seen: [B, C, H] });
  check("... a retyped client (handled before, so not marked) named with personalisation alone; two only marked",
    withRetyped[0]?.line === `new client lists: 2 joined: ${A} (personalisation); ${B} (${LABELS}); 2 already on every list they would join, marked handled`,
    withRetyped[0]?.line);
  const first = linesOf({ outcome: "baseline", baseline: { seen: 2, unlisted: [A] } });
  check("baseline: every time",
    same(first, [{ kind: "baseline", line: `new client lists: first run: 2 Active clients counted as already handled, none added; from now on a new Active client joins ${LABELS}; not on every list, left as they are: ${A}`, once: false }]),
    JSON.stringify(first));
  const many = Array.from({ length: 25 }, (_, i) => T(`H${String(i).padStart(2, "0")}`));
  const held = linesOf({ outcome: "held", held: many });
  check("held: once, the first 20 named and the rest counted",
    held.length === 1 && held[0].kind === "held" && held[0].once === true &&
      held[0].line === `new client lists: 25 new Active clients at once, more than 20 a sweep, so none was added: ${many.slice(0, 20).join(", ")} and 5 more. ` +
        "Check the client list; to let them join, raise max_per_sweep (CLAUDE.md, New clients join the pipeline lists)", held[0]?.line);
  const unusable = linesOf({ outcome: "lists_unusable", unusable: [{ key: "personalisation", why: "no client list (tags)" }, { key: "promotion", why: "no settings row" }] });
  check("a list unusable: once, so no new client was added",
    same(unusable, [{ kind: "unusable", line: "new client lists: personalisation: no client list (tags); promotion: no settings row, so no new client was added (a list is never made or repaired here)", once: true }]),
    JSON.stringify(unusable));
  check("... with nobody waiting: so a new client could not join",
    linesOf({ outcome: "nothing", unusable: [{ key: "clay_search", why: "no settings row" }] })[0]?.line ===
      "new client lists: clay_search: no settings row, so a new client could not join (a list is never made or repaired here)");
  check("unfit: once, quoted", same(linesOf({ outcome: "nothing", unfit: [BAD] }), [{ kind: "unfit", line: `new client lists: "${BAD}" is Active but not a client tag the settings sheet takes, so never added`, once: true }]) &&
    linesOf({ outcome: "nothing", unfit: ["A B", "C.D"] })[0]?.line.includes('"A B", "C.D" are Active'));
  check("bad_setting, off, no_clients and unready: once, each in its words",
    same(linesOf({ outcome: "bad_setting", why: "enabled must be true or false" }), [{ kind: "bad_setting", line: "new client lists: the setting is not valid (enabled must be true or false): nothing is done until it is fixed", once: true }]) &&
      same(linesOf({ outcome: "off", key: NEW_CLIENT_LISTS_KEY }), [{ kind: "off", line: "new client lists: switched off (enrich_settings.new_client_lists.enabled is false)", once: true }]) &&
      same(linesOf({ outcome: "no_clients" }), [{ kind: "no_clients", line: "new client lists: the first run waits: no Active client yet", once: true }]) &&
      same(linesOf({ outcome: "unready" }), [{ kind: "unready", line: "new client lists: idle: enrich_settings is missing (migration 124)", once: true }]));
  check("nothing, seen, backlog, locked and raced: no line of their own", ["nothing", "seen", "backlog", "locked", "raced"].every((o) => linesOf({ outcome: o }).length === 0));
  check("locked and raced stay quiet even with an unfit tag, an unusable list or a held backlog in the result",
    ["locked", "raced"].every((o) => linesOf({ outcome: o, unfit: [BAD], unusable: [{ key: "promotion", why: "no settings row" }], backlog: [{ tag: A, rows: 9, lists: FIVE }] }).length === 0) &&
      linesOf({ outcome: "nothing", unfit: [BAD] }).length === 1);
  const waits = linesOf({ outcome: "backlog", backlog: [{ tag: A, rows: 33863, lists: FIVE }] });
  check("a held backlog: once, the rows with thousands commas, the limit, and what an admin can do",
    same(waits, [{ kind: "backlog", line: `new client lists: ${A} (33,863 held rows) waits: joining would set more than 2,000 held rows to work (max_held_rows), ` +
      "so an admin decides: add it on the settings sheet (its held rows then run) or mark it handled (CLAUDE.md, New clients join the pipeline lists)", once: true }]),
    JSON.stringify(waits));
  const joinedAndWaiting = linesOf({
    outcome: "joined", added: [{ tag: B, lists: FIVE }], marked_seen: [B], max_held_rows: 2,
    backlog: [{ tag: A, rows: 3, lists: FIVE }, { tag: C, rows: 1234567, lists: ["company_pipeline"] }],
  });
  check("... beside a join: the join's line every time, then the waiting clients' line, once, 'for each'",
    same(joinedAndWaiting.map((l) => [l.kind, l.once]), [["joined", false], ["backlog", true]]) &&
      joinedAndWaiting[1].line === `new client lists: ${A} (3 held rows), ${C} (1,234,567 held rows) wait: joining would set more than 2 held rows to work ` +
        "(max_held_rows), so an admin decides for each: add it on the settings sheet (its held rows then run) or mark it handled (CLAUDE.md, New clients join the pipeline lists)",
    JSON.stringify(joinedAndWaiting));
}

async function partP5() {
  section("P5. Stand-ins: a missing table, a lock wait, refused arguments");
  const stand = (code) => {
    const s = { sql: [], full: [], released: [] };
    const client = {
      query: async (sql) => {
        s.full.push(String(sql));
        s.sql.push(String(sql).trim().split(/\s+/).slice(0, 2).join(" "));
        if (/FOR UPDATE/.test(sql)) throw Object.assign(new Error(`made up (${code})`), { code });
        return { rows: [], rowCount: 0 };
      },
      release: (e) => s.released.push(e ?? null),
      on() {},
      removeListener() {},
    };
    s.pool = { totalCount: 0, connect: async () => client };
    s.client = client;
    return s;
  };
  const miss = stand("42P01");
  const r1 = await sweepNewClients(miss.pool, { key: TEST_KEY });
  check("a missing table (42P01): unready, rolled back, the client released", r1.outcome === "unready" && miss.sql.includes("ROLLBACK") && !miss.sql.includes("COMMIT") &&
    same(miss.released, [null]), JSON.stringify({ r1, sql: miss.sql }));
  check("... the timeouts set first: SET LOCAL lock_timeout = 5000 and statement_timeout = 15000",
    NEW_CLIENTS_LOCK_TIMEOUT_MS === 5000 && NEW_CLIENTS_STATEMENT_TIMEOUT_MS === 15000 &&
      same(miss.full.slice(0, 3), ["BEGIN", "SET LOCAL lock_timeout = 5000", "SET LOCAL statement_timeout = 15000"]), JSON.stringify(miss.full.slice(0, 3)));
  const odd = stand("42P01");
  await sweepNewClients(odd.pool, { key: TEST_KEY, lockTimeoutMs: 2.5, statementTimeoutMs: -1 });
  const set = stand("42P01");
  await sweepNewClients(set.pool, { key: TEST_KEY, lockTimeoutMs: 300, statementTimeoutMs: 1000 });
  check("... timeouts that are not whole numbers from 1 take the defaults; whole ones are used",
    same(odd.full.slice(1, 3), ["SET LOCAL lock_timeout = 5000", "SET LOCAL statement_timeout = 15000"]) &&
      same(set.full.slice(1, 3), ["SET LOCAL lock_timeout = 300", "SET LOCAL statement_timeout = 1000"]));
  const lockedStand = stand("55P03");
  const r2 = await sweepNewClients(lockedStand.pool, { key: TEST_KEY });
  check("a lock wait past lock_timeout (55P03): locked, rolled back", r2.outcome === "locked" && lockedStand.sql.includes("ROLLBACK"));
  const other = stand("57014");
  const r3 = await sweepNewClients(other.pool, { key: TEST_KEY }).then(() => null, (e) => e);
  check("any other failure: rolled back, then thrown", r3?.code === "57014" && other.sql.includes("ROLLBACK"));
  const refuses = async (f) => f().then(() => false, () => true);
  check("not a pool (a client, an object, nothing): refused",
    (await refuses(() => sweepNewClients(miss.client))) && (await refuses(() => sweepNewClients({}))) && (await refuses(() => sweepNewClients(null))));
  check("a key that is one of the five lists, or not a settings key: refused",
    (await refuses(() => sweepNewClients(miss.pool, { key: "company_pipeline" }))) && (await refuses(() => sweepNewClients(miss.pool, { key: "Bad-Key" }))) &&
      (await refuses(() => sweepNewClients(miss.pool, { key: "" }))));
  check("tags that are not a list of text: refused",
    (await refuses(() => sweepNewClients(miss.pool, { key: TEST_KEY, tags: A }))) && (await refuses(() => sweepNewClients(miss.pool, { key: TEST_KEY, tags: [A, 7] }))));
  check("hooks that are not functions: refused", await refuses(() => sweepNewClients(miss.pool, { key: TEST_KEY, onLocked: "x" })));
}

// ── D. The database ─────────────────────────────────────────────────────────

async function partD1() {
  section("D1. Active by the same test as isActiveStatus; a tag the sheet can't take");
  for (const [i, t] of STATUS_TAGS.entries()) await setStatus(t, STATUSES[i]);
  const viaSql = (await all(NEW_CLIENTS_ROSTER_SQL)).map((r) => r.tag).filter((t) => STATUS_TAGS.includes(t));
  const viaJs = STATUS_TAGS.filter((_, i) => isActiveStatus(STATUSES[i]));
  check("the sweep's Active roster is isActiveStatus's on Active, ' healthy ', ACTIVE, Paused, '', none, Confirmed Churn, 'Active<tab>', Good terms, Not Found",
    sameSet(viaSql, viaJs) && same(viaJs, STATUS_TAGS.slice(0, 3)), JSON.stringify({ viaSql, viaJs }));
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY($1::text[])`, [STATUS_TAGS]);
}

async function partD2() {
  section("D2. The first run");
  for (const t of [A, B, C]) await setStatus(t, "Paused");
  await setStatus(BAD, "Active");
  const before = await state();
  const r0 = await sweep();
  check("no Active client the sheet can take: the first run waits (no_clients), nothing written, the unfit tag reported",
    r0.outcome === "no_clients" && unchanged(before, await state()) && before.row === null && same(r0.unfit, [BAD]) &&
      newClientsLogLines(r0).map((l) => l.kind).join() === "no_clients,unfit", JSON.stringify(r0));
  await setStatus(A, "Active");
  await setStatus(B, " healthy ");
  const NOW1 = new Date("2026-12-16T10:00:00.000Z");
  let shown = null;
  const listsBefore = await lists();
  const firstOrder = await keyOrder();
  const r1 = await sweep({
    now: () => NOW1,
    onLocked: async ({ client, rows }) => {
      shown = {
        lock: (await client.query("SHOW lock_timeout")).rows[0].lock_timeout,
        statement: (await client.query("SHOW statement_timeout")).rows[0].statement_timeout,
        keys: rows.map((x) => x.key),
      };
    },
  });
  const row = await testRow();
  check("A and B Active (B as ' healthy '): the first run counts them and adds nobody",
    r1.outcome === "baseline" && sameObj(r1.baseline, { seen: 2, unlisted: [A, B] }) && same(r1.marked_seen, [A, B]) && same(r1.added, []) && same(r1.unfit, [BAD]),
    JSON.stringify(r1));
  check("... the row in full: on, the five lists, 20, 2,000 held rows, seen A and B, baseline_at, both unlisted, no join yet; updated_by NULL",
    row && sameObj(row.value, {
      enabled: true, lists: FIVE, max_per_sweep: 20, max_held_rows: 2000, seen: [A, B], baseline_at: NOW1.toISOString(), baseline_unlisted: [A, B], last_joined_at: null,
    }) &&
      row.updated_by === null, JSON.stringify(row));
  check("... the unfit tag is never seen", !row.value.seen.includes(BAD));
  check("... nobody added: the five rows' value and updated_at as before", listsSame(listsBefore, await lists()));
  const au = await audits();
  check("... one audit row, the first run's text, performed_by NULL; result.audit_id is that row",
    au.length === 1 && au[0].id === r1.audit_id && au[0].performed_by === null && r1.audit === au[0].details &&
      au[0].details === `Pipeline settings: new clients join the pipeline lists automatically from now on (${LABELS}); first run: 2 Active clients counted as already handled, none added; not on every list, left as they are: ${A}, ${B}`,
    JSON.stringify(au));
  check("... in the sweep's transaction: lock_timeout 5s, statement_timeout 15s, the five list rows locked in key order (no setting row yet)",
    shown?.lock === "5s" && shown?.statement === "15s" && firstOrder.length === 5 && same(shown?.keys, firstOrder), JSON.stringify({ shown, firstOrder }));
  check("... one log line, every time", same(newClientsLogLines(r1).map((l) => [l.kind, l.once]), [["baseline", false], ["unfit", true]]));
  check("... the real new_client_lists row is untouched", sameObj(await realRow(), realBefore));
}

async function partD3() {
  section("D3. A second run does nothing");
  const before = await state();
  let keys = null;
  const r = await sweep({ onLocked: ({ rows }) => { keys = rows.map((x) => x.key); } });
  check("nothing: the test row (and its updated_at), the five rows and the audit rows as before", r.outcome === "nothing" && unchanged(before, await state()) && r.audit_id === null,
    JSON.stringify(r));
  const sixOrder = await keyOrder();
  check("... the setting row and the five lists locked, in key order (ORDER BY key, as the sheet's save)", sixOrder.length === 6 && same(keys, sixOrder), JSON.stringify({ keys, sixOrder }));
}

async function partD4() {
  section("D4. A join (C Paused, then Active)");
  await setStatus(C, "Active");
  const before = await lists();
  const auditsBefore = (await audits()).length;
  const warm = await readSettings(pool); // this process's 30 s settings cache, warmed before the join
  const NOW2 = new Date("2026-12-16T10:15:00.000Z");
  const r = await sweep({ now: () => NOW2 });
  const after = await lists();
  check("joined: C on all five", r.outcome === "joined" && same(r.added, [{ tag: C, lists: FIVE }]) && same(r.marked_seen, [C]), JSON.stringify(r));
  check("... each list's tags are what they were with C appended at the end, and nothing else of the row changed",
    FIVE.every((k) => same(after[k].tags, [...before[k].tags, C]) && sameObj(after[k].rest, before[k].rest)), JSON.stringify(FIVE.map((k) => after[k].tags)));
  check("... each row's updated_at moved and updated_by is NULL", FIVE.every((k) => after[k].at !== before[k].at && after[k].by === null));
  const row = await testRow();
  check("... C marked seen, last_joined_at set", same(row.value.seen, [A, B, C]) && row.value.last_joined_at === NOW2.toISOString(), JSON.stringify(row.value));
  const au = await audits();
  check("... exactly one audit row, with the text", au.length === auditsBefore + 1 && au.at(-1).id === r.audit_id && au.at(-1).details === `${JOINED}${C} (${LABELS})`, JSON.stringify(au.at(-1)));
  const fresh = await readSettings(pool);
  check("... this process's settings cache was cleared: C is on every list's tags at once, not after 30 s",
    !warm.company_pipeline.tags.includes(C) && fresh !== warm && fresh.company_pipeline.tags.includes(C) && fresh.people_pipeline.tags.includes(C) &&
      fresh.personalisation.tags.includes(C) && fresh.promotion.tags.includes(C) && fresh.clay_search.tags.includes(C));
  check("... one log line (and the unfit tag's, logged once by the worker)",
    same(newClientsLogLines(r), [{ kind: "joined", line: `new client lists: 1 joined: ${C} (${LABELS})`, once: false }, unfitLine]), JSON.stringify(newClientsLogLines(r)));
  const again = await sweep();
  check("a third run: nothing", again.outcome === "nothing");
}

async function partD5() {
  section("D5. A removal sticks");
  await adminRemove("promotion", C);
  const r = await sweep();
  const ls = await lists();
  check("C taken off promotion (a save locking in key order): the next sweep does nothing, and C stays off",
    r.outcome === "nothing" && !tagsOf(ls, "promotion").includes(C) && onEvery(ls, C, ["company_pipeline", "people_pipeline", "personalisation", "clay_search"]));
}

async function partD6() {
  section("D6. A partial join");
  for (const k of ["company_pipeline", "people_pipeline", "personalisation"]) await appendRaw(k, [" ncltest_h "]);
  await setStatus(H, "Active");
  const before = await lists();
  const r = await sweep();
  const after = await lists();
  check("H already on three lists as ' ncltest_h ': it joins promotion and Clay searches only",
    r.outcome === "joined" && same(r.added, [{ tag: H, lists: ["promotion", "clay_search"] }]) &&
      same(after.promotion.tags, [...before.promotion.tags, H]) && same(after.clay_search.tags, [...before.clay_search.tags, H]), JSON.stringify(r.added));
  check("... no duplicate on the other three, which were not written (updated_at as before)",
    ["company_pipeline", "people_pipeline", "personalisation"].every((k) => timesOn(after, k, H) === 1 && sameObj(after[k].value, before[k].value) && after[k].at === before[k].at));
  check("... the audit row names just those", r.audit === `${JOINED}${H} (promotion, Clay searches)`);
}

async function partD7() {
  section("D7. A client already on every list");
  for (const k of FIVE) await appendRaw(k, [I]);
  await setStatus(I, "Active");
  const before = await state();
  const r = await sweep();
  const after = await state();
  check("seen: I marked only; no list written, no audit row, no log line",
    r.outcome === "seen" && same(r.marked_seen, [I]) && same(r.added, []) && r.audit === null && listsSame(before.lists, after.lists) && after.audits === before.audits &&
      after.row.value.seen.includes(I) && after.row.value.last_joined_at === before.row.value.last_joined_at && same(newClientsLogLines(r), [unfitLine]), JSON.stringify(r));
}

async function partD8() {
  section("D8. The hold, and raising it");
  await setTest({ max_per_sweep: 2 });
  for (const t of [J, K, L]) await setStatus(t, "Active");
  const before = await state();
  const r = await sweep();
  check("three clients to add, two a sweep: held, all three named, nothing written (no list, no seen, no audit row)",
    r.outcome === "held" && same(r.held, [J, K, L]) && r.max_per_sweep === 2 && same(r.added, []) && unchanged(before, await state()), JSON.stringify(r));
  const lines = newClientsLogLines(r);
  check("... the held line, logged once", lines.length === 2 && same(lines[1], unfitLine) && lines[0].kind === "held" && lines[0].once &&
    lines[0].line === `new client lists: 3 new Active clients at once, more than 2 a sweep, so none was added: ${J}, ${K}, ${L}. Check the client list; to let them join, raise max_per_sweep (CLAUDE.md, New clients join the pipeline lists)`,
    lines[0]?.line);
  check("... held again at the next sweep", (await sweep()).outcome === "held");
  await setTest({ max_per_sweep: 3 });
  const auditsBefore = (await audits()).length;
  const r2 = await sweep();
  const ls = await lists();
  check("max_per_sweep raised to 3 (exactly the number waiting): all three join in one sweep, one audit row naming them",
    r2.outcome === "joined" && same(r2.added.map((a) => a.tag), [J, K, L]) && [J, K, L].every((t) => onEvery(ls, t)) && (await audits()).length === auditsBefore + 1 &&
      r2.audit === `${JOINED}${J}, ${K}, ${L} (${LABELS})`, JSON.stringify(r2));
  await dropTest("max_per_sweep");
}

async function partD9() {
  section("D9. A narrowed lists");
  await setTest({ lists: ["clay_search", "company_pipeline"] });
  await setStatus(M, "Active");
  const r = await sweep();
  const ls = await lists();
  check("lists company_pipeline and clay_search: M joins those two only, and is seen",
    r.outcome === "joined" && same(r.added, [{ tag: M, lists: ["company_pipeline", "clay_search"] }]) && same(r.lists, ["company_pipeline", "clay_search"]) &&
      onEvery(ls, M, ["company_pipeline", "clay_search"]) && onNone(ls, M, ["people_pipeline", "personalisation", "promotion"]) && (await testRow()).value.seen.includes(M),
    JSON.stringify(r));
  check("... the audit row", r.audit === `${JOINED}${M} (company pulls, Clay searches)`);
  await dropTest("lists");
  check("lists put back: M, seen, is not added to the other three", (await sweep()).outcome === "nothing" && onNone(await lists(), M, ["people_pipeline", "personalisation", "promotion"]));
}

async function partD10() {
  section("D10. Off, and settings that can't be read");
  await setTest({ enabled: false });
  await setStatus(N, "Active");
  let before = await state();
  const off = await sweep();
  check("enabled false: off, nothing at all written", off.outcome === "off" && unchanged(before, await state()) && same(off.added, []), JSON.stringify(off));
  check("... its line, once", same(newClientsLogLines(off), [{ kind: "off", line: `new client lists: switched off (enrich_settings.${TEST_KEY}.enabled is false)`, once: true }]));
  await setTest({ enabled: "no" });
  before = await state();
  const bad1 = await sweep();
  check("enabled 'no': bad_setting with the reason, nothing written", bad1.outcome === "bad_setting" && bad1.why === "enabled must be true or false" && unchanged(before, await state()));
  check("... its line", newClientsLogLines(bad1)[0]?.line === "new client lists: the setting is not valid (enabled must be true or false): nothing is done until it is fixed");
  await setTest({ enabled: true, lists: ["promotions"] });
  before = await state();
  const bad2 = await sweep();
  check("lists ['promotions']: bad_setting, nothing written", bad2.outcome === "bad_setting" && /^lists must name some of/.test(bad2.why ?? "") && unchanged(before, await state()));
  await dropTest("lists");
  const r = await sweep();
  check("on again: N, waiting all along, joins all five", r.outcome === "joined" && same(r.added, [{ tag: N, lists: FIVE }]) && onEvery(await lists(), N));
}

async function partD11() {
  section("D11. Unusable and full lists");
  const persBefore = (await one(`SELECT value FROM enrich_settings WHERE key = 'personalisation'`)).value;
  await pool.query(`UPDATE enrich_settings SET value = value - 'tags' WHERE key = 'personalisation'`);
  try {
    const idle = await sweep();
    check("personalisation without tags and nobody waiting: nothing, but the list is reported",
      idle.outcome === "nothing" && same(idle.unusable, [{ key: "personalisation", why: "no client list (tags)" }]) &&
        newClientsLogLines(idle)[0]?.line === "new client lists: personalisation: no client list (tags), so a new client could not join (a list is never made or repaired here)",
      JSON.stringify(idle));
    await setStatus(O, "Active");
    const before = await state();
    const r = await sweep();
    check("O waiting: lists_unusable, nothing written (O not seen, no list changed, no audit row)",
      r.outcome === "lists_unusable" && same(r.unusable, [{ key: "personalisation", why: "no client list (tags)" }]) && unchanged(before, await state()) &&
        !(await testRow()).value.seen.includes(O), JSON.stringify(r));
    check("... its line", newClientsLogLines(r)[0]?.line === "new client lists: personalisation: no client list (tags), so no new client was added (a list is never made or repaired here)");
    await setStatus(O3, "Active");
    await setTest({ max_per_sweep: 1 });
    const before2 = await state();
    const r4 = await sweep();
    check("... with more waiting than max_per_sweep as well: the list is named first (lists_unusable), not held; nothing written",
      r4.outcome === "lists_unusable" && same(r4.held, []) && same(r4.unusable, [{ key: "personalisation", why: "no client list (tags)" }]) && unchanged(before2, await state()),
      JSON.stringify(r4));
    await dropTest("max_per_sweep");
  } finally {
    await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'personalisation'`, [JSON.stringify(persBefore)]);
  }
  const r2 = await sweep();
  check("the list put back: O and O3, waiting all along, join all five", r2.outcome === "joined" && same(r2.added, [{ tag: O, lists: FIVE }, { tag: O3, lists: FIVE }]) &&
    onEvery(await lists(), O) && onEvery(await lists(), O3), JSON.stringify(r2.added));

  const clayBefore = (await one(`SELECT value FROM enrich_settings WHERE key = 'clay_search'`)).value;
  const room = NEW_CLIENTS_LIST_MAX - clayBefore.tags.length;
  await appendRaw("clay_search", Array.from({ length: room }, (_, i) => T(`FILL_${String(i).padStart(4, "0")}`)));
  try {
    await setStatus(O2, "Active");
    const before = await state();
    const r = await sweep();
    check("clay_search holding 2,000 entries: lists_unusable (full), nothing written",
      r.outcome === "lists_unusable" && same(r.unusable, [{ key: "clay_search", why: "full: 2000 + 1 would pass 2,000 clients" }]) && unchanged(before, await state()),
      JSON.stringify(r.unusable));
  } finally {
    await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'clay_search'`, [JSON.stringify(clayBefore)]);
  }
  const r3 = await sweep();
  check("the list put back: O2 joins all five", r3.outcome === "joined" && same(r3.added, [{ tag: O2, lists: FIVE }]));
}

async function partD12() {
  section("D12. seen by hand, and a new first run");
  await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{seen}', (value -> 'seen') || $2::jsonb) WHERE key = $1`, [TEST_KEY, JSON.stringify([P])]);
  await setStatus(P, "Active");
  const r1 = await sweep();
  check("P marked seen by hand before it became Active: never added", r1.outcome === "nothing" && onNone(await lists(), P));
  await pool.query(
    `UPDATE enrich_settings SET value = jsonb_set(value, '{seen}', coalesce((SELECT jsonb_agg(t ORDER BY t) FROM jsonb_array_elements_text(value -> 'seen') t WHERE t <> $2), '[]'))
      WHERE key = $1`,
    [TEST_KEY, C]
  );
  const r2 = await sweep();
  const ls = await lists();
  check("C taken out of seen: it joins every list it is missing from (promotion, where an admin took it off)",
    r2.outcome === "joined" && same(r2.added, [{ tag: C, lists: ["promotion"] }]) && FIVE.every((k) => timesOn(ls, k, C) === 1), JSON.stringify(r2.added));
  await setTest({ note: "ncltest: kept by every write", lists: FIVE, max_per_sweep: 30 });
  await dropTest("seen");
  await setStatus(Q, "Active");
  const before = await lists();
  const NOW3 = new Date("2026-12-16T11:00:00.000Z");
  const r3 = await sweep({ now: () => NOW3 });
  const row = await testRow();
  check("seen dropped with Q Active and on no list: a new first run, nobody added, Q in baseline_unlisted",
    r3.outcome === "baseline" && same(r3.added, []) && listsSame(before, await lists()) && r3.baseline.unlisted.includes(Q) && row.value.baseline_unlisted.includes(Q) &&
      row.value.baseline_at === NOW3.toISOString(), JSON.stringify(r3.baseline));
  check("... seen is every Active client in scope; enabled, lists, max_per_sweep and an unknown key kept",
    sameSet(row.value.seen, [A, B, C, H, I, J, K, L, M, N, O, O2, O3, P, Q]) && row.value.enabled === true && row.value.note === "ncltest: kept by every write" &&
      same(row.value.lists, FIVE) && row.value.max_per_sweep === 30 && row.value.last_joined_at !== null, JSON.stringify(row.value));
}

async function partD13() {
  section("D13. A lock wait gives up quietly");
  await setStatus(U, "Active");
  const c2 = await connect();
  await c2.query("BEGIN");
  await c2.query(`SELECT 1 FROM enrich_settings WHERE key = 'clay_search' FOR UPDATE`);
  const before = await state();
  const t0 = Date.now();
  let r;
  try {
    r = await sweep({ lockTimeoutMs: 300 });
  } finally {
    await done(c2);
  }
  const took = Date.now() - t0;
  check("clay_search held by another session: locked in under 2 s, nothing written, no line",
    r.outcome === "locked" && took < 2000 && unchanged(before, await state()) && newClientsLogLines(r).length === 0, JSON.stringify({ outcome: r.outcome, took }));
  const r2 = await sweep();
  check("released: the next sweep joins U", r2.outcome === "joined" && same(r2.added, [{ tag: U, lists: FIVE }]));
}

async function partD14() {
  section("D14. The sheet's save waits for a sweep");
  const { readPipelineSettings } = await srcModule("lib/companies/server.ts");
  await setStatus(V, "Active");
  const g = gate();
  const atLock = gate();
  const sweepP = sweep({ onLocked: async () => { atLock.open(); await g.wait(); } });
  await withTimeout(atLock.wait(), 5000, "the sweep's lock");
  const c2 = await connect();
  await c2.query("BEGIN");
  let read = null;
  const readP = readPipelineSettings(c2, { lock: true }).then((x) => (read = x));
  try {
    await sleep(300);
    const waiting = read === null && (await lockWaitSeen(1000));
    check("the save's locked read (readPipelineSettings with lock) waits while a sweep holds the rows", waiting);
    g.open();
    const t0 = Date.now();
    const [r] = await withTimeout(Promise.all([sweepP, readP]), 5000, "the sweep and the save");
    check("released: both finish (no deadlock) and the save reads the rows with V on all five",
      r.outcome === "joined" && Date.now() - t0 < 5000 && ["company_pipeline", "people_pipeline", "personalisation", "promotion", "clay_search"].every((k) => read.value[k].tags.includes(V)),
      JSON.stringify(r));
  } finally {
    g.open();
    await readP.catch(() => {});
    await done(c2);
  }
}

async function partD15() {
  section("D15. A sweep waits for the sheet's save (no lost update)");
  const { readPipelineSettings } = await srcModule("lib/companies/server.ts");
  await setStatus(R, "Active");
  const c2 = await connect();
  let sweepP = null;
  try {
    await c2.query("BEGIN");
    await readPipelineSettings(c2, { lock: true });
    await c2.query(`UPDATE enrich_settings SET value = value || '{"ncltest_note": "saved while the sweep waited"}'::jsonb WHERE key = 'promotion'`);
    sweepP = sweep();
    const waited = await lockWaitSeen();
    await sleep(300);
    await done(c2, "COMMIT");
    const r = await withTimeout(sweepP, 5000, "the sweep");
    const promo = (await lists()).promotion;
    check("the sweep waited on the save's locks, then read the saved row: R joined and promotion keeps the save's key",
      waited && r.outcome === "joined" && same(r.added, [{ tag: R, lists: FIVE }]) && promo.value.ncltest_note === "saved while the sweep waited" && tagsOf({ promotion: promo }, "promotion").includes(R),
      JSON.stringify({ waited, outcome: r.outcome, note: promo.value.ncltest_note }));
  } finally {
    if (openClients.has(c2)) await done(c2);
    await sweepP?.catch(() => {});
    await pool.query(`UPDATE enrich_settings SET value = value - 'ncltest_note' WHERE key = 'promotion'`);
  }
}

async function partD16() {
  section("D16. Two sweeps at once");
  await setStatus(W, "Active");
  const auditsBefore = (await audits()).length;
  const [r1, r2] = await withTimeout(Promise.all([sweep(), sweep()]), 10000, "two sweeps");
  const ls = await lists();
  check("one joins, the other waits and then finds W handled: W once on each list, one audit row",
    same([r1.outcome, r2.outcome].sort(), ["joined", "nothing"]) && FIVE.every((k) => timesOn(ls, k, W) === 1) && (await audits()).length === auditsBefore + 1,
    JSON.stringify([r1.outcome, r2.outcome]));
}

async function partD17() {
  section("D17. Two first runs at once");
  await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [TEST_KEY]);
  const auditsBefore = (await audits()).length;
  const T1 = new Date("2026-12-16T12:00:00.000Z");
  const T2 = new Date("2026-12-16T12:00:05.000Z");
  const g = gate();
  const atCommit = gate();
  const s1 = sweep({ now: () => T1, beforeCommit: async () => { atCommit.open(); await g.wait(); } });
  let s2 = null;
  try {
    await withTimeout(atCommit.wait(), 5000, "the first sweep's insert");
    s2 = sweep({ now: () => T2 });
    const waiting = await lockWaitSeen();
    g.open();
    const [a, b] = await withTimeout(Promise.all([s1, s2]), 8000, "the two first runs");
    const row = await testRow();
    check("the second waits on the first's locks; the first makes the first run, the second finds the row made (raced)",
      waiting && a.outcome === "baseline" && b.outcome === "raced" && newClientsLogLines(b).length === 0, JSON.stringify([a.outcome, b.outcome]));
    check("... one row, the first's (its baseline_at), and one first-run audit row",
      row?.value.baseline_at === T1.toISOString() && (await audits()).length === auditsBefore + 1, JSON.stringify(row?.value?.baseline_at));
  } finally {
    g.open();
    await s1.catch(() => {});
    await s2?.catch(() => {});
  }
}

async function partD18() {
  section("D18. A failure before COMMIT");
  await setStatus(Y, "Active");
  const before = await state();
  let thrown = null;
  try {
    await sweep({ beforeCommit: async () => { throw new Error("ncltest: a made-up failure before COMMIT"); } });
  } catch (e) {
    thrown = e;
  }
  check("the sweep throws, and nothing it did stays: the lists, seen and the audit rows as before",
    thrown?.message === "ncltest: a made-up failure before COMMIT" && unchanged(before, await state()));
  const r = await sweep();
  check("the next sweep joins Y", r.outcome === "joined" && same(r.added, [{ tag: Y, lists: FIVE }]));
}

async function partD19() {
  section("D19. The settings route");
  const settings = await route("companies/settings");
  const { settingsInputOf } = await srcModule("lib/companies/server.ts");
  RT.role = "admin";
  RT.audits = [];
  const edit = (loaded, f = () => {}) => {
    const x = structuredClone(settingsInputOf(loaded.body.value));
    f(x);
    return { version: loaded.body.version, ...x };
  };
  const g1 = await call(settings.GET);
  check("the sheet loads (version V1)", g1.status === 200 && typeof g1.body?.version === "string", JSON.stringify(g1.body?.error ?? null));
  await setStatus(S, "Active");
  const r = await sweep();
  check("then a sweep joins S", r.outcome === "joined" && same(r.added, [{ tag: S, lists: FIVE }]));
  const stale = await call(settings.PUT, { body: edit(g1, (x) => { x.spend_caps.reoon_checks_per_day = (x.spend_caps.reoon_checks_per_day + 1) % 100_000; }) });
  check("a save from the sheet loaded before the join answers 409 (changed), and the five rows still hold S",
    stale.status === 409 && stale.body?.changed === true && onEvery(await lists(), S), JSON.stringify({ status: stale.status, body: stale.body }));
  const g2 = await call(settings.GET);
  check("reloaded (V2), the sheet shows S on all five",
    g2.status === 200 && g2.body.version !== g1.body.version && ["company_pipeline", "people_pipeline", "personalisation", "promotion", "clay_search"].every((k) => g2.body.value[k].tags.includes(S)));
  const removed = await call(settings.PUT, { body: edit(g2, (x) => { x.promotion.tags = x.promotion.tags.filter((t) => t !== S); }) });
  check("a save that takes S off promotion goes through (200)", removed.status === 200 && !removed.body.value.promotion.tags.includes(S), JSON.stringify(removed.body?.error ?? removed.body?.errors ?? null));
  const after = await sweep();
  const ls = await lists();
  check("the next sweep leaves S off promotion", after.outcome === "nothing" && !tagsOf(ls, "promotion").includes(S) && onEvery(ls, S, ["company_pipeline", "people_pipeline", "personalisation", "clay_search"]));
  RT.role = null;
}

/** A made-up pipeline table of a client, with `held` held rows and `done` rows done (never claimed). */
async function tableWith(tag, template, { held = 0, done = 0, paused = false } = {}) {
  const kind = template === NEW_CLIENTS_HELD_TEMPLATES.company_pipeline ? "companies" : "people";
  const { id } = await one(
    `INSERT INTO enrich_tables (client_tag, kind, name, template, is_paused) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [tag, kind, `ncltest ${template}`, template, paused]
  );
  for (const [status, n] of [["held", held], ["done", done]]) {
    if (n) await pool.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) SELECT $1, 'ncltest:' || $2 || ':' || g, $2 FROM generate_series(1, $3::int) g`, [id, status, n]);
  }
  return id;
}
/** A client's rows by status, over its made-up tables. */
const rowsByStatus = async (tag) =>
  Object.fromEntries((await all(
    `SELECT r.run_status AS s, count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id WHERE t.client_tag = $1 GROUP BY 1`, [tag]
  )).map((x) => [x.s, x.n]));
const dropTables = () => pool.query(`DELETE FROM enrich_tables WHERE starts_with(client_tag, 'NCLTEST')`);

async function partD20() {
  section("D20. A held backlog waits");
  const COMPANIES = NEW_CLIENTS_HELD_TEMPLATES.company_pipeline;
  const PEOPLE = NEW_CLIENTS_HELD_TEMPLATES.people_pipeline;
  check("the held rows' tables: companies_v2 under company pulls, people_v1 under people runs (as held.mjs releases them)",
    sameObj(NEW_CLIENTS_HELD_TEMPLATES, { company_pipeline: "companies_v2", people_pipeline: "people_v1" }) && Object.isFrozen(NEW_CLIENTS_HELD_TEMPLATES));
  try {
    await setTest({ max_held_rows: 2, max_per_sweep: 1 });
    const bkCompanies = await tableWith(BK, COMPANIES, { held: 3, done: 2 });
    await setStatus(BK, "Active");
    await setStatus(BJ, "Active");
    const auditsBefore = (await audits()).length;
    const r1 = await sweep();
    const ls1 = await lists();
    const row1 = await testRow();
    check("BK (3 held rows, 2 done) and BJ (none), max_held_rows 2: BJ joins all five, BK waits with its 3 rows and its lists",
      r1.outcome === "joined" && same(r1.added, [{ tag: BJ, lists: FIVE }]) && same(r1.backlog, [{ tag: BK, rows: 3, lists: FIVE }]) && r1.max_held_rows === 2 &&
        onEvery(ls1, BJ) && onNone(ls1, BK), JSON.stringify(r1));
    check("... BK is not marked (BJ is), the audit row names BJ only, and BK's rows are as they were (the sweep releases nothing)",
      row1.value.seen.includes(BJ) && !row1.value.seen.includes(BK) && (await audits()).length === auditsBefore + 1 && r1.audit === `${JOINED}${BJ} (${LABELS})` &&
        sameObj(await rowsByStatus(BK), { held: 3, done: 2 }));
    check("... max_per_sweep 1 with two clients to look at: not held, as BK, waiting, is never added here", same(r1.held, []));
    check("... the join's line, then the wait's (once)",
      same(newClientsLogLines(r1).map((l) => l.kind), ["joined", "backlog", "unfit"]) && newClientsLogLines(r1)[1].line.startsWith(`new client lists: ${BK} (3 held rows) waits:`));
    const before2 = await state();
    const r2 = await sweep();
    check("the next sweep: backlog (only BK waiting), nothing written", r2.outcome === "backlog" && same(r2.backlog, [{ tag: BK, rows: 3, lists: FIVE }]) &&
      same(r2.added, []) && unchanged(before2, await state()) && same(newClientsLogLines(r2).map((l) => l.kind), ["backlog", "unfit"]), JSON.stringify(r2));
    await tableWith(BK, PEOPLE, { held: 2 });
    const r3 = await sweep();
    check("a People table with 2 held rows as well: BK waits with 5 (both lists it would join count)", r3.outcome === "backlog" && same(r3.backlog, [{ tag: BK, rows: 5, lists: FIVE }]),
      JSON.stringify(r3.backlog));
    await pool.query(`UPDATE enrich_tables SET is_paused = true WHERE id = $1`, [bkCompanies]);
    const before4 = await state();
    const r4 = await sweep();
    check("its Companies table paused: its 3 rows still count (the release queues a paused table's held rows too, and they run once it is " +
      "unpaused), so BK still waits with 5 and nothing is written",
      r4.outcome === "backlog" && same(r4.backlog, [{ tag: BK, rows: 5, lists: FIVE }]) && same(r4.added, []) && unchanged(before4, await state()) &&
        onNone(await lists(), BK) && !(await testRow()).value.seen.includes(BK), JSON.stringify(r4));
    check("... its rows still as they were: 5 held, 2 done", sameObj(await rowsByStatus(BK), { held: 5, done: 2 }));
    await tableWith(BO, COMPANIES, { held: 2, paused: true });
    await tableWith(BO, PEOPLE, { held: 1, paused: true });
    await setStatus(BO, "Active");
    const before4b = await state();
    const r4b = await sweep();
    check("BO, whose only held rows are in paused tables (2 Maps rows, 1 People row): it waits with 3 beside BK, not added, not marked",
      r4b.outcome === "backlog" && same(r4b.backlog, [{ tag: BK, rows: 5, lists: FIVE }, { tag: BO, rows: 3, lists: FIVE }]) && same(r4b.added, []) &&
        unchanged(before4b, await state()) && onNone(await lists(), BO) && !(await testRow()).value.seen.includes(BO), JSON.stringify(r4b));
    check("... the wait's line names both, with their rows",
      newClientsLogLines(r4b).find((l) => l.kind === "backlog")?.line.startsWith(`new client lists: ${BK} (5 held rows), ${BO} (3 held rows) wait:`) === true,
      JSON.stringify(newClientsLogLines(r4b)));
    // BK and BO churn: no longer Active, so the sweeps below never look at them again (never marked, never added).
    await setStatus(BK, "Confirmed Churn");
    await setStatus(BO, "Confirmed Churn");

    await appendRaw("company_pipeline", [BL]);
    await tableWith(BL, COMPANIES, { held: 10 });
    await setStatus(BL, "Active");
    const r5 = await sweep();
    check("BL, already on company pulls, with 10 held Maps rows: they don't count (this join doesn't release them); it joins the other four",
      r5.outcome === "joined" && same(r5.added, [{ tag: BL, lists: ["people_pipeline", "personalisation", "promotion", "clay_search"] }]) && same(r5.backlog, []), JSON.stringify(r5));

    await tableWith(BM, COMPANIES, { held: 3 });
    await setStatus(BM, "Active");
    const r6 = await sweep();
    check("BM, 3 held rows, waits", r6.outcome === "backlog" && same(r6.backlog, [{ tag: BM, rows: 3, lists: FIVE }]));
    await dropTest("max_held_rows");
    const r7 = await sweep();
    check("max_held_rows dropped (2,000 again): BM joins", r7.outcome === "joined" && same(r7.added, [{ tag: BM, lists: FIVE }]) && r7.max_held_rows === 2000);

    await setTest({ max_held_rows: 2 });
    await tableWith(BN, COMPANIES, { held: 3 });
    await setStatus(BN, "Active");
    const r8 = await sweep();
    check("BN, 3 held rows, waits", r8.outcome === "backlog" && same(r8.backlog.map((b) => b.tag), [BN]));
    for (const k of FIVE) await appendRaw(k, [BN]);
    const before9 = await lists();
    const r9 = await sweep();
    check("an admin adds BN on all five by hand: the next sweep only marks it handled (seen), no list written, nobody waiting",
      r9.outcome === "seen" && same(r9.marked_seen, [BN]) && same(r9.backlog, []) && listsSame(before9, await lists()) && (await testRow()).value.seen.includes(BN),
      JSON.stringify(r9));
    const held = await all(NEW_CLIENTS_HELD_SQL, [[BK, BL, BM, BN, BJ, BO], [COMPANIES, PEOPLE]]);
    check("the held count itself (S3b): per client and template, held rows only, paused tables counted too, no row for a client without held rows",
      sameSet(held.map((x) => `${x.tag}:${x.template}:${x.n}`), [`${BK}:${COMPANIES}:3`, `${BK}:${PEOPLE}:2`, `${BL}:${COMPANIES}:10`, `${BM}:${COMPANIES}:3`,
        `${BN}:${COMPANIES}:3`, `${BO}:${COMPANIES}:2`, `${BO}:${PEOPLE}:1`]),
      JSON.stringify(held));
  } finally {
    await dropTest("max_held_rows");
    await dropTest("max_per_sweep");
    await dropTables();
  }
  check("the made-up tables and their rows are gone", (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE starts_with(client_tag, 'NCLTEST')`)).n === 0);
}

async function partD20b() {
  section("D20b. A Non-Cleaning or OS client never joins personalisation (client-types.mjs)");
  const flushed = await sweep(); // whatever D20 left waiting joins first, so this part's sweep adds only its own four
  check("anything pending joined or did nothing", ["joined", "nothing", "seen"].includes(flushed.outcome), JSON.stringify(flushed));
  const typedClient = (tag, type) => pool.query(
    `INSERT INTO client_tags (tag, status, client_type) VALUES ($1, 'Active', $2) ON CONFLICT (tag) DO UPDATE SET status = EXCLUDED.status, client_type = EXCLUDED.client_type`,
    [tag, type]
  );
  await typedClient(TNC, "Non-Cleaning");
  await typedClient(TOS, " os ");
  await typedClient(TCC, "Commercial Cleaning");
  // TNH has 1 held Maps row: its join is counted (S3b), so the sweep makes its plan again with the held rows (the second
  // planNewClients call), and the clients' types must reach that plan too.
  await typedClient(TNH, "Non-Cleaning");
  const FOUR = FIVE.filter((k) => k !== "personalisation");
  try {
    await tableWith(TNH, NEW_CLIENTS_HELD_TEMPLATES.company_pipeline, { held: 1 });
    const r = await sweep();
    const ls = await lists();
    const addedOf = (tag) => r.added?.find((a) => a.tag === tag)?.lists ?? null;
    check("joined: the Non-Cleaning and the OS client on every list but personalisation; a type not on the exempt list on all five (fail closed)",
      r.outcome === "joined" && same(addedOf(TNC), FOUR) && same(addedOf(TOS), FOUR) && same(addedOf(TCC), FIVE) && r.added.length === 4, JSON.stringify(r));
    check("... the lists hold exactly that", onEvery(ls, TNC, FOUR) && onNone(ls, TNC, ["personalisation"]) && onEvery(ls, TOS, FOUR) && onNone(ls, TOS, ["personalisation"]) &&
      onEvery(ls, TCC, FIVE));
    check("... the Non-Cleaning client with a held Maps row went through the plan made again with the held rows: the four lists only, nobody waiting, its row still held",
      same(addedOf(TNH), FOUR) && onEvery(ls, TNH, FOUR) && onNone(ls, TNH, ["personalisation"]) && same(r.backlog, []) && sameObj(await rowsByStatus(TNH), { held: 1 }),
      JSON.stringify({ added: addedOf(TNH), backlog: r.backlog }));
    check("... the three left off personalisation for their type are kept in personalisation_skipped (sorted), the other is not",
      same((await testRow()).value.personalisation_skipped ?? null, [TNC, TNH, TOS]), JSON.stringify((await testRow()).value.personalisation_skipped ?? null));
  } finally {
    await dropTables();
  }
  const seenNow = (await testRow()).value.seen;
  check("... all four marked handled, so the next sweep does nothing (its table dropped)",
    [TNC, TOS, TCC, TNH].every((t) => seenNow.includes(t)) && (await sweep()).outcome === "nothing" &&
      (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE starts_with(client_tag, 'NCLTEST')`)).n === 0);
}

async function partD20c() {
  section("D20c. A client retyped after it joined (personalisation_skipped)");
  const FOUR = FIVE.filter((k) => k !== "personalisation");
  const skippedNow = async () => (await testRow())?.value?.personalisation_skipped ?? null;
  const retype = (tag, type) => pool.query(`UPDATE client_tags SET client_type = $2 WHERE tag = $1`, [tag, type]);
  // Two retyped to cleaning types at once, with max_per_sweep 1: a retyped client counts toward it.
  await setTest({ max_per_sweep: 1 });
  await retype(TNC, "Cleaning");
  await retype(TOS, "Canada Cleaning");
  const before1 = await state();
  const r1 = await sweep();
  check("TNC and TOS retyped to cleaning types, max_per_sweep 1: held (each counts), both named, nothing written",
    r1.outcome === "held" && same(r1.held, [TNC, TOS]) && unchanged(before1, await state()), JSON.stringify(r1));
  await dropTest("max_per_sweep");
  const before2 = await lists();
  const seen2 = (await testRow()).value.seen;
  const auditsBefore = (await audits()).length;
  const r2 = await sweep();
  const after2 = await lists();
  check("max_per_sweep back to 20: both join personalisation alone, appended at its end; the other four lists not written",
    r2.outcome === "joined" && same(r2.added, [{ tag: TNC, lists: ["personalisation"] }, { tag: TOS, lists: ["personalisation"] }]) &&
      same(after2.personalisation.tags, [...before2.personalisation.tags, TNC, TOS]) &&
      FOUR.every((k) => sameObj(after2[k].value, before2[k].value) && after2[k].at === before2[k].at), JSON.stringify(r2));
  check("... both leave personalisation_skipped (TNH stays); seen as it was, nobody newly marked; one audit row and one log line naming them as joiners",
    same(await skippedNow(), [TNH]) && same((await testRow()).value.seen, seen2) && same(r2.marked_seen, []) && (await audits()).length === auditsBefore + 1 &&
      r2.audit === `${JOINED}${TNC}, ${TOS} (personalisation)` &&
      same(newClientsLogLines(r2), [{ kind: "joined", line: `new client lists: 2 joined: ${TNC}, ${TOS} (personalisation)`, once: false }, unfitLine]),
    JSON.stringify({ skipped: await skippedNow(), audit: r2.audit, lines: newClientsLogLines(r2) }));
  check("... the next sweep does nothing", (await sweep()).outcome === "nothing");

  // Not Active: it stays in personalisation_skipped, whatever its type.
  await setStatus(TNH, "Confirmed Churn");
  await retype(TNH, "Cleaning");
  const before3 = await state();
  const r3 = await sweep();
  check("TNH churned and retyped Cleaning: not Active, so it stays in personalisation_skipped and joins nothing; nothing written",
    r3.outcome === "nothing" && unchanged(before3, await state()) && same(await skippedNow(), [TNH]) && onNone(await lists(), TNH, ["personalisation"]), JSON.stringify(r3));

  // Active and Non-Cleaning again, and an admin adds it to personalisation by hand: it only leaves the list.
  await setStatus(TNH, "Active");
  await retype(TNH, "Non-Cleaning");
  await appendRaw("personalisation", [TNH]);
  const before4 = await state();
  const r4 = await sweep();
  const after4 = await state();
  check("Active and Non-Cleaning again, put on personalisation by an admin: it leaves personalisation_skipped (seen), no list written, no audit row, " +
    "no line of its own",
    r4.outcome === "seen" && same(r4.added, []) && same(r4.marked_seen, []) && listsSame(before4.lists, after4.lists) && after4.audits === before4.audits &&
      same(after4.row?.value?.personalisation_skipped ?? null, []) && same(after4.row?.value?.seen, before4.row?.value?.seen) &&
      after4.row?.value?.last_joined_at === before4.row?.value?.last_joined_at && same(newClientsLogLines(r4), [unfitLine]), JSON.stringify(r4));
  check("... the next sweep does nothing", (await sweep()).outcome === "nothing");

  // An admin's own removal from personalisation is never undone.
  await adminRemove("personalisation", TCC);
  await adminRemove("personalisation", TNC);
  const r5 = await sweep();
  const ls5 = await lists();
  check("an admin takes TCC (a cleaning type, joined all five) and TNC (joined personalisation after its retype) off personalisation: the next sweep " +
    "does nothing, both stay off",
    r5.outcome === "nothing" && onNone(ls5, TCC, ["personalisation"]) && onNone(ls5, TNC, ["personalisation"]) && onEvery(ls5, TCC, FOUR) &&
      same(await skippedNow(), []), JSON.stringify(r5));

  // One an admin put on personalisation while it was not Active leaves personalisation_skipped all the same, so taking it
  // off again sticks through a later retype.
  await pool.query(
    `INSERT INTO client_tags (tag, status, client_type) VALUES ($1, 'Active', 'Non-Cleaning') ON CONFLICT (tag) DO UPDATE SET status = EXCLUDED.status, client_type = EXCLUDED.client_type`,
    [TNA]
  );
  const r6 = await sweep();
  check("a new Non-Cleaning client (TNA) joins the four lists and is kept in personalisation_skipped",
    r6.outcome === "joined" && same(r6.added, [{ tag: TNA, lists: FOUR }]) && same(await skippedNow(), [TNA]), JSON.stringify({ r6, skipped: await skippedNow() }));
  await setStatus(TNA, "Confirmed Churn");
  await appendRaw("personalisation", [TNA]);
  const before7 = await state();
  const r7 = await sweep();
  const after7 = await state();
  check("TNA churned, then put on personalisation by an admin: the next sweep takes it out of personalisation_skipped all the same (seen), no list " +
    "written, no audit row, no line of its own",
    r7.outcome === "seen" && same(r7.added, []) && same(r7.marked_seen, []) && listsSame(before7.lists, after7.lists) && after7.audits === before7.audits &&
      same(after7.row?.value?.personalisation_skipped ?? null, []) && same(after7.row?.value?.seen, before7.row?.value?.seen) &&
      same(newClientsLogLines(r7), [unfitLine]), JSON.stringify({ r7, skipped: after7.row?.value?.personalisation_skipped ?? null }));
  await adminRemove("personalisation", TNA);
  await retype(TNA, "Cleaning");
  await setStatus(TNA, "Active");
  const before8 = await state();
  const r8 = await sweep();
  const ls8 = await lists();
  check("... the admin takes it off personalisation again, then it is retyped Cleaning and Active: the next sweep does nothing, the removal sticks",
    r8.outcome === "nothing" && unchanged(before8, await state()) && onNone(ls8, TNA, ["personalisation"]) && onEvery(ls8, TNA, FOUR) &&
      same(await skippedNow(), []), JSON.stringify(r8));
}

async function partD21() {
  section("D21. Only the made-up clients were touched");
  const ls = await lists();
  const realActive = new Set((await all(NEW_CLIENTS_ROSTER_SQL)).map((x) => normTag(x.tag)).filter((t) => !t.startsWith("NCLTEST")));
  const counts = (xs) => xs.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map());
  let onlyOurs = true;
  let kept = true;
  for (const k of FIVE) {
    const was = counts((snapshot.find((x) => x.key === k)?.value?.tags ?? []).filter((x) => typeof x === "string").map((x) => normTag(x)));
    const now = counts(tagsOf(ls, k));
    for (const [t, n] of now) if (n > (was.get(t) ?? 0) && (!t.startsWith("NCLTEST_") || realActive.has(t))) onlyOurs = false;
    for (const t of was.keys()) if (!now.has(t)) kept = false;
  }
  check("every entry the lists gained is a made-up NCLTEST_ client; none of the local roster's Active clients", onlyOurs, `${realActive.size} real Active clients`);
  check("... and no entry they held before was lost", kept);
  const row = await testRow();
  check("the test row's seen holds made-up clients only", row.value.seen.every((t) => t.startsWith("NCLTEST_")), JSON.stringify(row.value.seen));
  check("the real new_client_lists row is as before", sameObj(await realRow(), realBefore), JSON.stringify(await realRow()));
}

async function partD22() {
  section("D22. The SQL in CLAUDE.md, each statement in a rolled-back transaction");
  const docs = source("CLAUDE.md");
  const start = docs.indexOf("### New clients join the pipeline lists (2026-12-16, no migration)");
  const part = start < 0 ? "" : docs.slice(start, docs.indexOf("\n### ", start + 10));
  const block = /```sql\n([\s\S]*?)```/.exec(part)?.[1] ?? "";
  const statements = block.split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("--"));
  const find = (f) => statements.find(f) ?? null;
  const sql = {
    off: find((x) => x.startsWith("INSERT INTO enrich_settings")),
    on: find((x) => x.includes(`'{"enabled": true}'`)),
    state: find((x) => x.startsWith("SELECT value->'enabled'")),
    beat: find((x) => x.includes("FROM enrich_worker_state")),
    who: find((x) => x.includes("FROM audit_logs")),
    raise: find((x) => x.includes(`'{"max_per_sweep": 60}'`)),
    keepOff: find((x) => x.includes(`|| '["TAG"]'`)),
    again: find((x) => x.includes("jsonb_array_elements_text")),
    leaveOut: find((x) => x.includes(`'{"lists": [`)),
    restart: find((x) => x.includes("value - 'seen'")),
    held: find((x) => x.includes("FROM enrich_tables")),
  };
  const onSettings = statements.filter((x) => /\b(?:FROM|INTO|UPDATE) enrich_settings\b/.test(x));
  check("the section has its eleven statements, each once; the eight on enrich_settings name the real key", statements.length === 11 && Object.values(sql).every(Boolean) &&
    new Set(Object.values(sql)).size === 11 && onSettings.length === 8 && onSettings.every((x) => x.includes("'new_client_lists'")), JSON.stringify(statements).slice(0, 300));
  if (!Object.values(sql).every(Boolean)) return;
  const ours = (x) => x.replaceAll("'new_client_lists'", `'${TEST_KEY}'`);
  const c = await connect();
  const row = async () => (await c.query(`SELECT value FROM enrich_settings WHERE key = $1`, [TEST_KEY])).rows[0]?.value ?? null;
  const fresh = async (f) => {
    await c.query("BEGIN");
    try {
      return await f();
    } finally {
      await c.query("ROLLBACK");
    }
  };
  try {
    const stored = (await testRow()).value;
    const offMissing = await fresh(async () => {
      await c.query(`DELETE FROM enrich_settings WHERE key = $1`, [TEST_KEY]);
      await c.query(ours(sql.off));
      return row();
    });
    check("switch off with no row: the row {enabled: false}, which reads as off", sameObj(offMissing, { enabled: false }) && newClientListsFrom(offMissing).enabled === false);
    const offOn = await fresh(async () => {
      await c.query(ours(sql.off));
      const off = await row();
      await c.query(ours(sql.on));
      return { off, on: await row() };
    });
    check("switch off with the row: enabled false, everything else kept; on again: enabled true",
      offOn.off.enabled === false && sameObj({ ...offOn.off, enabled: true }, { ...stored, enabled: true }) && offOn.on.enabled === true && newClientListsFrom(offOn.on).ok);
    const st = await fresh(async () => (await c.query(ours(sql.state))).rows);
    check("its state: one row, seen counted, personalisation_skipped shown", st.length === 1 && st[0].seen === stored.seen.length && st[0].enabled === true &&
      "personalisation_skipped" in st[0] && same(st[0].personalisation_skipped, stored.personalisation_skipped ?? null), JSON.stringify(st));
    const beat = await fresh(async () => (await c.query(sql.beat)).rows);
    check("the worker's side reads (no worker is running here)", Array.isArray(beat) && beat.length <= 1);
    const who = await fresh(async () => (await c.query(sql.who)).rows);
    check("who joined: this run's audit rows among them", who.length > 0 && who.every((x) => x.details.startsWith("Pipeline settings: new clients")) &&
      who.some((x) => x.details.includes(`${JOINED}${A}`) || x.details.includes(T("Y"))), String(who.length));
    const raised = await fresh(async () => { await c.query(ours(sql.raise)); return row(); });
    check("let a held batch join: max_per_sweep 60", raised.max_per_sweep === 60 && newClientListsFrom(raised).ok);
    const kept = await fresh(async () => { await c.query(ours(sql.keepOff).replaceAll('"TAG"', `"${T("ZZ")}"`)); return row(); });
    check("keep one client off before it joins: seen gains it", kept.seen.includes(T("ZZ")) && newClientListsFrom(kept).seen.includes(T("ZZ")));
    const again = await fresh(async () => { await c.query(ours(sql.again).replaceAll("'TAG'", `'${C}'`)); return row(); });
    check("have a handled client added again: seen loses it, nothing else",
      !again.seen.includes(C) && sameSet(again.seen, stored.seen.filter((t) => t !== C)) && sameObj({ ...again, seen: null }, { ...stored, seen: null }));
    const left = await fresh(async () => { await c.query(ours(sql.leaveOut)); return row(); });
    check("leave a list out: the four others", same(newClientListsFrom(left).lists, ["company_pipeline", "people_pipeline", "personalisation", "clay_search"]));
    const restart = await fresh(async () => { await c.query(ours(sql.restart)); return row(); });
    check("start again from now: no seen, so the next sweep is a first run", !("seen" in restart) && newClientListsFrom(restart).needsBaseline === true);
    const heldRows = await fresh(async () => {
      const tbl = async (kind, template, paused) =>
        (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template, is_paused) VALUES ($1, $2, 'ncltest docs', $3, $4) RETURNING id`, [T("DOCS_HELD"), kind, template, paused])).rows[0].id;
      const companies = await tbl("companies", "companies_v2", false);
      const people = await tbl("people", "people_v1", true);
      await c.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, 'ncltest:1', 'held'), ($1, 'ncltest:2', 'held'), ($1, 'ncltest:3', 'done'), ($2, 'ncltest:4', 'held')`,
        [companies, people]);
      return (await c.query(sql.held.replaceAll("'TAG'", `'${T("DOCS_HELD")}'`))).rows;
    });
    check("a client's held rows, per table: held only, and whether the table is paused",
      same(heldRows.map((x) => [x.template, x.is_paused, Number(x.held)]), [["companies_v2", false, 2], ["people_v1", true, 1]]), JSON.stringify(heldRows));
    check("... every transaction rolled back: the test row as it was", sameObj((await testRow()).value, stored));
  } finally {
    await done(c);
  }
}

// ── W. The worker's wiring and the module's text ────────────────────────────

function partW() {
  section("W. The worker's wiring and the module's text");
  const ws = source("scripts/enrich-worker.mjs");
  const mod = source("scripts/lib/enrich/new-client-lists.mjs");
  check("the worker imports the sweep",
    ws.includes(`import {\n  NEW_CLIENT_LISTS_CAPABILITY, NEW_CLIENTS_EVERY_MS, NEW_CLIENTS_RETRY_MS, newClientsLogLines, sweepNewClients,\n} from "./lib/enrich/new-client-lists.mjs";`));
  check("it says it can (new_client_lists), pushed beside the other steps; the CAPABILITIES literal unchanged",
    ws.includes("CAPABILITIES.push(NEW_CLIENT_LISTS_CAPABILITY);") && NEW_CLIENT_LISTS_CAPABILITY === "new_client_lists" &&
      ws.includes(`const CAPABILITIES = ["company_runs", "pipeline_v2", "people_runs", "linkedin_sources", "held_release", UPLOAD_CAPABILITY];`));
  check("a pool of its own, one connection, with its idle-error handler",
    /const newClientsPool = new pg\.Pool\(\{[^}]*\n {2}max: 1,\n[^}]*\}\);\nnewClientsPool\.on\("error", \(e\) => log\(/.test(ws));
  check("the sweep runs with no scope, on the real key: 'const r = await sweepNewClients(newClientsPool);'",
    ws.includes("const r = await sweepNewClients(newClientsPool);") && (ws.match(/sweepNewClients\(/g) ?? []).length === 1);
  check("the heartbeat carries new_client_lists", ws.includes("new_client_lists: { ...newClientsState },"));
  check("... with the clients waiting on their held rows: how many now, and who in last_run",
    ws.includes("newClientsState.backlog = r.backlog.length;") && ws.includes("backlog: r.backlog.slice(0, 50),") &&
      ws.includes("const newClientsState = { last_run: null, last_look: null, added: 0, held: 0, backlog: 0, last_error: null };"));
  const heldSource = source("scripts/lib/enrich/held.mjs");
  check("the held count reads a client as the release does (fn_enrich_norm_tag), held rows only, paused tables counted too (held.mjs, which " +
    "has no pause test, queues a paused table's held rows as well); held.mjs releases companies_v2 rows under company pulls and people_v1 rows " +
    "under people runs",
    NEW_CLIENTS_HELD_SQL.includes("public.fn_enrich_norm_tag(t.client_tag) = ANY($1::text[])") && NEW_CLIENTS_HELD_SQL.includes("r.run_status = 'held'") &&
      !NEW_CLIENTS_HELD_SQL.includes("is_paused") && !heldSource.includes("is_paused") && heldSource.includes("public.fn_enrich_company_switch_on(t.client_tag)") &&
      heldSource.includes("db.query(TABLES, [COMPANY_TEMPLATE_V2])") && heldSource.includes("public.fn_enrich_people_switch_on(t.client_tag)") &&
      heldSource.includes("db.query(PEOPLE_TABLES, [PEOPLE_TEMPLATE])"));
  check("the main loop starts a sweep when due, never in a draining run, a sweep in flight keeping its promise",
    ws.includes("if (!ONCE && !newClientsBusy && Date.now() >= newClientsDueAt) newClientsInFlight = newClientsStep();"));
  check("every 15 minutes, a minute after a lock wait or a raced first run",
    NEW_CLIENTS_EVERY_MS === 900_000 && NEW_CLIENTS_RETRY_MS === 60_000 && ws.includes("wait = NEW_CLIENTS_RETRY_MS;") && ws.includes("let wait = NEW_CLIENTS_EVERY_MS;") &&
      ws.includes("newClientsDueAt = Date.now() + wait;"));
  const at = (s) => ws.indexOf(s);
  check("a stopping worker waits for the sweep in flight, then closes its pool, before the stopping heartbeat and the main pool",
    at("await newClientsInFlight;") > at("while (inFlight > 0 && Date.now() < deadline)") && at("await newClientsInFlight;") < at("await newClientsPool.end()") &&
      at("await newClientsPool.end()") < at("await heartbeat({ stopping: true })") && at("await newClientsPool.end()") < at("await pool.end();"));
  check("the draining worker's exit condition is unchanged",
    ws.includes("if (ONCE && !claimed.length && inFlight === 0 && !housekeepingBusy && housekept === blocksBefore &&\n        aiark.idle && fitState.idle && !questionBusy && questionState.idle && clayState.idle &&\n" +
      "        !(await runDue(pool)) && !(await companyRunDue(pool)) && !(await peopleRunDue(pool)) && !(await clayRunDue(clayPool))) break;"));
  check("the module writes no console line and imports no pg", !/console\./.test(mod) && !/from "pg"|require\("pg"\)/.test(mod));
  check("its lock is the sheet's: ORDER BY key FOR UPDATE, and server.ts still locks that way",
    NEW_CLIENTS_LOCK_SQL.includes("ORDER BY key") && NEW_CLIENTS_LOCK_SQL.includes("FOR UPDATE") &&
      source("src/lib/companies/server.ts").includes('ORDER BY key${lock ? " FOR UPDATE" : ""}'));
  const targets = [...mod.matchAll(/(?<!FOR )\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/g)].map((m) => m[1]);
  check("it writes enrich_settings and audit_logs only, and deletes nothing",
    sameSet(targets, ["enrich_settings", "audit_logs"]) && !/DELETE FROM/.test(mod) &&
      [NEW_CLIENTS_INSERT_SQL, NEW_CLIENTS_MERGE_SQL, NEW_CLIENTS_APPEND_SQL].every((s) => /enrich_settings/.test(s)) && /INSERT INTO audit_logs/.test(NEW_CLIENTS_AUDIT_SQL),
    JSON.stringify(targets));
  check("the five lists in the sheet's order with their labels",
    same(NEW_CLIENT_LISTS.map((l) => [l.key, l.label]), [["company_pipeline", "company pulls"], ["people_pipeline", "people runs"], ["personalisation", "personalisation"],
      ["promotion", "promotion"], ["clay_search", "Clay searches"]]) && Object.isFrozen(NEW_CLIENT_LISTS) && Object.isFrozen(NEW_CLIENT_LIST_KEYS));
  check("new_client_lists is not one of the sheet's rows (SETTING_KEYS)", ROUTE_KEYS.length >= 10 && !ROUTE_KEYS.includes(NEW_CLIENT_LISTS_KEY) && FIVE.every((k) => ROUTE_KEYS.includes(k)),
    JSON.stringify(ROUTE_KEYS));
}

// ── Setup, cleanup and the run ──────────────────────────────────────────────

async function cleanup() {
  await dropTables();
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, 'NCLTEST')`);
  await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [TEST_KEY]);
  if (auditIds.size) await pool.query(`DELETE FROM audit_logs WHERE id = ANY($1::uuid[])`, [[...auditIds]]);
  if (runStart) {
    await pool.query(
      `DELETE FROM audit_logs WHERE action = 'enrich_settings' AND performed_by IS NULL AND details LIKE 'Pipeline settings: new clients%' AND created_at >= $1`,
      [runStart]
    );
  }
}

async function restoreSnapshot() {
  if (!snapshot) return;
  for (const r of snapshot) {
    await pool.query(`UPDATE enrich_settings SET value = $2::jsonb, updated_by = $3 WHERE key = $1`, [r.key, JSON.stringify(r.value), r.updated_by]);
  }
  await pool.query(`DELETE FROM enrich_settings WHERE key = ANY($1::text[]) AND NOT (key = ANY($2::text[]))`, [SNAP_KEYS, snapshot.map((r) => r.key)]);
}

const started = Date.now();
try {
  partW();
  partP();
  await partP5();
  const ready = await one(
    `SELECT to_regclass('public.enrich_settings') IS NOT NULL AS settings,
            (SELECT count(*)::int FROM enrich_settings WHERE key = ANY($1::text[]) AND jsonb_typeof(value) = 'object' AND jsonb_typeof(value -> 'tags') = 'array') AS lists`,
    [FIVE]
  );
  if (!ready.settings || ready.lists !== 5) throw new Error("the local database lacks enrich_settings or one of the five list rows ({tags: [...]})");
  const live = await one(
    `SELECT count(*)::int AS n FROM enrich_worker_state WHERE last_seen > now() - interval '60 seconds' AND coalesce(info->>'stopped', 'false') <> 'true'`
  );
  if (live.n) throw new Error("an enrichment worker is running: stop it first");
  await dropTables();
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, 'NCLTEST')`);
  await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [TEST_KEY]);
  snapshot = await all(`SELECT key, value, updated_by FROM enrich_settings WHERE key = ANY($1::text[]) ORDER BY key`, [SNAP_KEYS]);
  realBefore = await realRow();
  runStart = (await one(`SELECT now() AS t`)).t;
  await partD1();
  await partD2();
  await partD3();
  await partD4();
  await partD5();
  await partD6();
  await partD7();
  await partD8();
  await partD9();
  await partD10();
  await partD11();
  await partD12();
  await partD13();
  await partD14();
  await partD15();
  await partD16();
  await partD17();
  await partD18();
  await partD19();
  await partD20();
  await partD20b();
  await partD20c();
  await partD21();
  await partD22();
} catch (e) {
  count.failed++;
  console.log(`  FAIL the run stopped: ${e?.stack ?? e}`);
} finally {
  for (const open of gates) open();
  for (const c of [...openClients]) await done(c).catch(() => {});
  await cleanup().catch((e) => console.log(`  FAIL cleanup: ${e?.message ?? e}`));
  await restoreSnapshot().catch((e) => console.log(`  FAIL putting the settings back: ${e?.message ?? e}`));
  if (snapshot) {
    section("Z. Everything put back");
    const back = await all(`SELECT key, value, updated_by FROM enrich_settings WHERE key = ANY($1::text[]) ORDER BY key`, [SNAP_KEYS]);
    check("the five lists and every row the sheet reads hold their values (and updated_by) as before",
      back.length === snapshot.length && snapshot.every((r) => { const b = back.find((x) => x.key === r.key); return b && sameObj(b.value, r.value) && b.updated_by === r.updated_by; }));
    const left = await one(
      `SELECT (SELECT count(*)::int FROM client_tags WHERE starts_with(tag, 'NCLTEST')) AS clients,
              (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, 'NCLTEST')) AS tables,
              (SELECT count(*)::int FROM enrich_settings WHERE key = $1) AS rows,
              (SELECT count(*)::int FROM audit_logs WHERE id = ANY($2::uuid[])
                  OR (action = 'enrich_settings' AND performed_by IS NULL AND details LIKE 'Pipeline settings: new clients%' AND created_at >= $3)) AS audits`,
      [TEST_KEY, [...auditIds], runStart ?? new Date()]
    );
    check("no made-up client, no made-up table, no test setting row and none of this run's audit rows left",
      left.clients === 0 && left.tables === 0 && left.rows === 0 && left.audits === 0, JSON.stringify(left));
    check("the real new_client_lists row is as before", sameObj(await realRow(), realBefore));
  }
  check("nothing tried to reach a network", net.refused === 0, JSON.stringify(net));
  await pool.end();
}
console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - started) / 1000).toFixed(1)} s)`);
process.exit(count.failed ? 1 : 0);
