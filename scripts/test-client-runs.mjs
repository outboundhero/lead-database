#!/usr/bin/env node
// Checks for client runs, step 1: the record and the plumbing (P4, migrations
// 155 and 156). LOCAL DATABASE ONLY: it makes made-up clients (tags starting
// CRTEST_) with their rules and the made-up Clay originals as their own
// variant, demo company pulls with their tables and rows, and client run rows
// inside transactions it rolls back, and removes all of it at the end. The
// company_pipeline and linkedin_sources settings are changed for the checks
// and put back as they were.
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-client-runs.mjs
//
// Migrations 155 and 156 must be in the local database. Stop the enrichment
// worker first: it would race this script for the pulls.
//
// Nothing here reaches a network. AI Ark answers through the demo transport;
// fetch is replaced for the whole run and refuses every address. No paid key
// is read from the environment.
//
// What it checks:
//   A. no database: the client_runs setting as read and as a save checks it,
//      the money read from the new-lead batches (A4) through its own module,
//      the split, the client list, the triggers, the link an engine run keeps,
//      the LinkedIn refusal words exactly as the routes always answered them
//   B. migrations 155 and 156: server-only tables (RLS on, nothing for anon or
//      authenticated), one open run per client, one scheduled run per client
//      per batch day and mode, one onboarding run per client and mode, steps
//      and issues, the column and its index, the settings row seeded off and
//      equal to settings.mjs's defaults
//   C. a company pull started the worker's way (startCompanyPull with no
//      versions and no count): each refusal with its code and nothing written;
//      a pull a client run starts keeps the run and every row it writes
//      carries it, its next part too; a pull no client run started stamps
//      nothing; a bad link starts nothing; people runs refuse a bad link
//   D. the wiring: the route starts its pulls through the shared start, the
//      tab's company filters are the start's, no new module writes leads

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createAiArk } from "./lib/aiark/client.mjs";
import { createDemoTransport, DEMO_TOKEN } from "./lib/aiark/demo.mjs";
import { loadGeo } from "./lib/aiark/filters.mjs";
import { advanceOneCompanyRun } from "./lib/aiark/company-runs.mjs";
import { createPeopleRun } from "./lib/aiark/people-runs.mjs";
import { linkedinChangedText, linkedinSwitchRefusal } from "./lib/aiark/linkedin-refusals.mjs";
import { companyPullFilters, enrichWorkerNow, startCompanyPull } from "./lib/aiark/start-company-pull.mjs";
import { CLIENT_RUN_FILTER_KEY, clientRunIdOf, clientRunLink, isClientRunId } from "./lib/client-runs/link.mjs";
import {
  BUDGET_GROUPS, CLIENT_RUN_STEPS, CLIENT_RUNS_DEFAULTS, CLIENT_RUNS_SETTING_KEY, cleanClientRuns, clientRunBudget, clientRunsFrom,
  onBatchList, readClientRunSettings, splitCredits, STEP_BUDGET_GROUP, SWITCHED_STEPS, triggerRefusal,
} from "./lib/client-runs/settings.mjs";
import { newLeadBatchesFrom } from "./lib/new-leads/settings.mjs";
import { resetClientChecks } from "./lib/enrich/client-checks.mjs";
import { settingsFrom } from "./lib/enrich/settings.mjs";
import { dropPaidKeys, localDatabaseUrl, routeLoader, seedFixtureVariant } from "./fixtures/test-support.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
process.env.AIARK_DEMO = "1";
process.env.AIARK_DEMO_LATENCY_MS = "0";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${String(detail).slice(0, 600)}` : ""}`);
}
const section = (s) => console.log(`\n${s}`);
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
const threw = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e;
  }
};

// No network: nothing here should fetch at all.
let refused = 0;
globalThis.fetch = async () => {
  refused++;
  throw Object.assign(new TypeError("fetch failed: test-client-runs allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 6 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const quiet = () => {};
const fastWait = async () => {};

const PREFIX = "CRTEST_";
const tag = (s) => `${PREFIX}${s}`;
const A = tag("A"); // a client run's pull: refusals, then one pull to its size
const B = tag("B"); // a client run's pull in parts
const C = tag("C"); // a manager's pull: no client run
const IL = (city) => ({ city, state: "IL", country: "US" });
const ON_LIST = [A, B, C];
const WORKER_ALL = { online: true, capabilities: ["company_runs", "pipeline_v2", "company_parts", "linkedin_sources"] };
const workerIs = (w) => async () => w;
let GEO;

/** Runs fn on a client of its own inside a transaction, committed. */
async function inTx(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
/** Runs fn on a client of its own inside a transaction that is always rolled back. */
async function rolledBack(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}
/** The SQLSTATE a statement fails with inside a savepoint (null when it succeeds). */
async function codeOf(c, sql, params = []) {
  await c.query("SAVEPOINT x");
  try {
    await c.query(sql, params);
    await c.query("RELEASE SAVEPOINT x");
    return null;
  } catch (e) {
    await c.query("ROLLBACK TO SAVEPOINT x");
    return e.code ?? "?";
  }
}

async function addClient(t, places) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, NULL)`, [t, `Client runs test ${t.slice(PREFIX.length)}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', '{}', false, now())`,
    [t, JSON.stringify(places)]
  );
  await seedFixtureVariant(pool, t);
}
async function setCompanyPipeline(patch) {
  await pool.query(`UPDATE enrich_settings SET value = value || $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(patch)]);
}
async function setLinkedin(patch) {
  await pool.query(
    `INSERT INTO enrich_settings (key, value) VALUES ('linkedin_sources', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = enrich_settings.value || EXCLUDED.value`,
    [JSON.stringify(patch)]
  );
}

const demoClient = (tx) => async () => ({ client: createAiArk({ token: DEMO_TOKEN, transport: tx, wait: fastWait, rps: 5 }) });
const pullOf = (id) => one(`SELECT * FROM aiark_company_runs WHERE id = $1`, [id]);
/** Works the client's pulls (a pull in parts: every part) until none is queued or running. */
async function driveClient(t, clientFor, limit = 400) {
  for (let i = 0; i < limit; i++) {
    const open = await one(`SELECT id FROM aiark_company_runs WHERE client_tag = $1 AND status IN ('queued', 'running') ORDER BY created_at LIMIT 1`, [t]);
    if (!open) return all(`SELECT * FROM aiark_company_runs WHERE client_tag = $1 ORDER BY created_at`, [t]);
    if (!(await advanceOneCompanyRun({ pool, env: { AIARK_DEMO: "1" }, clientFor, log: quiet }))) {
      await pool.query(`UPDATE aiark_company_runs SET next_run_at = now() WHERE id = $1`, [open.id]);
    }
  }
  throw new Error(`${t}'s pulls did not finish`);
}
/** The rows a pull wrote (bought or copied free), with the client run each carries. */
const rowsOfPull = (run) =>
  all(`SELECT id, client_run_id::text AS client_run_id FROM enrich_rows WHERE source_id = ANY($1::uuid[])`, [[run.source_id, run.registry_source_id].filter(Boolean)]);
const pullsOf = async (t) => (await one(`SELECT count(*)::int AS n FROM aiark_company_runs WHERE client_tag = $1`, [t])).n;

// ── A. No database ──────────────────────────────────────────────────────────

function partA() {
  section("A1. The client_runs setting as read (defaults: everything off)");
  const D = JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS));
  check("nothing stored, or something not a setting: the defaults", [undefined, null, [], "on", 5, [{ key: "other", value: { enabled: true } }]].every((x) => same(clientRunsFrom(x), D)));
  check("the defaults: off, every trigger and step off, 40/30/30 with unused credits passed on, waves and prices not set",
    D.enabled === false && Object.values(D.triggers).every((v) => v === false) && Object.values(D.steps).every((v) => v === false) &&
      same(D.budget_split, { people: 40, companies: 30, decision_makers: 30 }) && D.pass_unused === true && D.waves.runs_per_hour === null &&
      Object.values(D.vendor_prices).every((v) => v === null) && same(D.second_chance, { delays_minutes: [60, 360], recheck_minutes: 15 }) &&
      same(D.time_limits, { finishing_days: 5, maps_days: 3, onboarding_campaign_days: 7, placement_wait_hours: 3 }));
  check("a switch reads on only as true", clientRunsFrom({ enabled: "yes", triggers: { run_now: 1, scheduled: true }, steps: { push: "true", people_aiark: true } }).enabled === false &&
    same(clientRunsFrom({ triggers: { run_now: 1, scheduled: true } }).triggers, { run_now: false, scheduled: true, onboarding: false }) &&
    same(clientRunsFrom({ steps: { push: "true", people_aiark: true } }).steps, { ...D.steps, people_aiark: true }));
  const odd = clientRunsFrom({
    budget_split: { people: 50, companies: 30, decision_makers: 30 }, pass_unused: "no", waves: { runs_per_hour: 0 },
    time_limits: { finishing_days: 99, maps_days: 2, onboarding_campaign_days: 1.5 }, second_chance: { delays_minutes: [360, 60], recheck_minutes: 1 },
    vendor_prices: { findymail: 0.0123456789, prospeo: 0.05, enrichley: -1, anyapi: 101, reoon: 3 },
  });
  check("a value out of range, of the wrong type or not adding up reads as its default, field by field",
    same(odd.budget_split, D.budget_split) && odd.pass_unused === true && odd.waves.runs_per_hour === null && odd.time_limits.finishing_days === 5 &&
      odd.time_limits.maps_days === 2 && odd.time_limits.onboarding_campaign_days === 7 && same(odd.second_chance, D.second_chance) &&
      same(odd.vendor_prices, { findymail: null, prospeo: 0.05, anymail_finder: null, enrichley: null, anyapi: null }), JSON.stringify(odd));
  check("the steps a setting switches are every step but general emails, in the client's order",
    SWITCHED_STEPS.join() === CLIENT_RUN_STEPS.filter((s) => s !== "general_emails").join() && CLIENT_RUN_STEPS[0] === "people_aiark" && CLIENT_RUN_STEPS.at(-1) === "push");
  check("each paid step draws on one share of the budget", Object.values(STEP_BUDGET_GROUP).every((g) => BUDGET_GROUPS.includes(g)) &&
    Object.keys(STEP_BUDGET_GROUP).every((s) => CLIENT_RUN_STEPS.includes(s)) && !("companies_maps" in STEP_BUDGET_GROUP) && !("push" in STEP_BUDGET_GROUP));

  section("A2. A save of client_runs checked (cleanClientRuns)");
  const empty = cleanClientRuns({});
  check("an empty save keeps the defaults", empty.error === null && same(empty.value, D), empty.error);
  const prev = cleanClientRuns({ enabled: true, triggers: { run_now: true }, steps: { companies_aiark: true }, vendor_prices: { findymail: 0.02 } }).value;
  const next = cleanClientRuns({ steps: { push: true }, second_chance: { delays_minutes: [30] } }, { previous: prev });
  check("a save changes only what it names; switches, times and prices merge key by key",
    next.error === null && next.value.enabled === true && next.value.triggers.run_now === true && next.value.steps.companies_aiark === true && next.value.steps.push === true &&
      next.value.vendor_prices.findymail === 0.02 && same(next.value.second_chance, { delays_minutes: [30], recheck_minutes: 15 }), JSON.stringify(next));
  const bad = (input, re) => {
    const r = cleanClientRuns(input);
    return r.value === null && re.test(r.error ?? "");
  };
  check("refused, each with its reason: not a setting, a switch not on or off, an unknown trigger or step",
    bad(null, /must be the switch/) && bad({ enabled: "yes" }, /on or off/) && bad({ triggers: { weekly: true } }, /"weekly" is not one of the triggers/) &&
      bad({ steps: { people_aiark: "on" } }, /steps must each be on or off/) && bad({ steps: { general_emails: true } }, /"general_emails" is not one of the steps/));
  check("refused: a split not adding up to 100, a wait not longer than the one before, a time out of range",
    bad({ budget_split: { people: 40, companies: 40, decision_makers: 30 } }, /adding up to 100/) && bad({ second_chance: { delays_minutes: [60, 60] } }, /each longer than the one before/) &&
      bad({ second_chance: { recheck_minutes: 2 } }, /from 5 to 1,440/) && bad({ time_limits: { finishing_days: 0 } }, /from 1 to 30/) && bad({ waves: { runs_per_hour: 2.5 } }, /or empty/));
  check("refused: a price below 0, over 100 or with more than 6 decimals, and a vendor with no price",
    bad({ vendor_prices: { prospeo: -1 } }, /dollars per paid unit/) && bad({ vendor_prices: { prospeo: 0.0000001 } }, /6 decimals/) && bad({ vendor_prices: { reoon: 1 } }, /"reoon" is not a vendor/));
  check("the 1st and 15th runs can't be switched on without the runs to start each hour; with them they can",
    bad({ enabled: true, triggers: { scheduled: true } }, /each hour/) && cleanClientRuns({ enabled: true, triggers: { scheduled: true }, waves: { runs_per_hour: 10 } }).error === null);
  check("a price can be emptied again", cleanClientRuns({ vendor_prices: { findymail: null } }, { previous: prev }).value?.vendor_prices.findymail === null);

  section("A3. The money: the new-lead batches' fields, read through their own module");
  const off = newLeadBatchesFrom(null);
  const noPrice = clientRunBudget(off, clientRunsFrom(null));
  check("no price per credit: a live run is refused with the reason in plain words, a preview still works",
    noPrice.ok === false && noPrice.code === "no_price" && /price per credit isn't set/.test(noPrice.reason) && /A preview still works/.test(noPrice.reason), JSON.stringify(noPrice));
  const priced = newLeadBatchesFrom({ usd_per_credit: 0.03 });
  const b = clientRunBudget(priced, clientRunsFrom(null));
  check("$100 at $0.03: 3,333 credits, split 40/30/30 rounded down with the rest to the biggest share; a batch's 300,000; the 10,000 floor",
    b.ok && b.credits === 3333 && same(b.split, { people: 1335, companies: 999, decision_makers: 999 }) && b.batchCredits === 300_000 && b.minBalance === 10_000 && b.usd === 100 &&
      b.usdPerCredit === 0.03 && b.passUnused === true, JSON.stringify(b));
  const half = clientRunBudget(newLeadBatchesFrom({ usd_per_credit: 0.01, usd_per_client: 50 }), clientRunsFrom({ budget_split: { people: 0, companies: 50, decision_makers: 50 } }));
  check("a share of 0 gets nothing; the split always adds up to the run's credits",
    half.ok && same(half.split, { people: 0, companies: 2500, decision_makers: 2500 }) &&
      Array.from({ length: 400 }, (_, i) => i * 37 + 1).every((n) => BUDGET_GROUPS.reduce((a, g) => a + splitCredits(n, { people: 33, companies: 33, decision_makers: 34 })[g], 0) === n) &&
      same(splitCredits(0, { people: 40, companies: 30, decision_makers: 30 }), { people: 0, companies: 0, decision_makers: 0 }));
  check("the client list as A4 has it: every client but those left out, or only those listed",
    onBatchList(newLeadBatchesFrom({ exclude_tags: ["X1"] }), "x2") && !onBatchList(newLeadBatchesFrom({ exclude_tags: ["X1"] }), " x1 ") &&
      onBatchList(newLeadBatchesFrom({ clients: "listed", tags: ["X1"] }), "X1") && !onBatchList(newLeadBatchesFrom({ clients: "listed", tags: ["X1"] }), "X2") &&
      !onBatchList(newLeadBatchesFrom({ clients: "listed", tags: ["X1"], exclude_tags: ["X1"] }), "X1") && !onBatchList(off, ""));
  const runsOn = clientRunsFrom({ enabled: true, triggers: { run_now: true } });
  check("the triggers: off while lead runs are off, then each its own switch, each with its words",
    triggerRefusal(clientRunsFrom(null), "run_now")?.code === "runs_off" && /Lead runs are off/.test(triggerRefusal(clientRunsFrom(null), "run_now").reason) &&
      triggerRefusal(runsOn, "run_now") === null && triggerRefusal(runsOn, "scheduled")?.code === "trigger_off" &&
      /^The 1st and 15th runs are off/.test(triggerRefusal(runsOn, "scheduled").reason) && /^Onboarding runs are off/.test(triggerRefusal(runsOn, "onboarding").reason) &&
      threw(() => triggerRefusal(runsOn, "weekly")) instanceof Error);

  section("A4. The link an engine run keeps (filters.client_run)");
  const id = randomUUID();
  check("none is none; a link is { id, step }, the id lower case",
    clientRunLink(null) === null && clientRunLink(undefined) === null && same(clientRunLink({ id: id.toUpperCase(), step: "companies_aiark" }), { id, step: "companies_aiark" }));
  check("anything else throws, so a bad link starts nothing",
    [{ id: "nope", step: "push" }, { id, step: "nope" }, { id }, "x", [id], { id: 5, step: "push" }].every((x) => threw(() => clientRunLink(x)) instanceof Error));
  check("an engine run's client run is read from its filters; nothing, or something else, reads as none",
    clientRunIdOf({ filters: { [CLIENT_RUN_FILTER_KEY]: { id: id.toUpperCase(), step: "push" } } }) === id && clientRunIdOf({ filters: {} }) === null &&
      clientRunIdOf({ filters: { client_run: { id: "x" } } }) === null && clientRunIdOf(null) === null && clientRunIdOf({ filters: "x" }) === null && isClientRunId(id));

  section("A5. The LinkedIn refusals, word for word as the routes have always answered them");
  const S = (o) => settingsFrom([
    { key: "company_pipeline", value: { enabled: o.cp ?? true, tags: o.cpTags ?? ["X1"] } },
    { key: "people_pipeline", value: { enabled: o.pp ?? true, tags: o.ppTags ?? ["X1"] } },
    { key: "linkedin_sources", value: { enabled: o.ls ?? true, tags: o.lsTags ?? ["X1"] } },
  ]);
  const said = (o, kind, what) => linkedinSwitchRefusal(S(o), "x1", kind, what);
  check("company pulls off, the client off their list",
    said({ cp: false }, "companies", "started")?.error === "Company pulls are off, so nothing was started. An admin can switch them on in the settings." &&
      said({ cpTags: [] }, "companies", "counted")?.error === "X1 is not on the company pipeline's client list, so nothing was counted. An admin adds it in the settings.");
  check("people runs off, the client off their list",
    said({ pp: false }, "people", "started")?.error === "People runs are off, so nothing was started. An admin can switch them on in the settings." &&
      said({ ppTags: [] }, "people", "started")?.error === "X1 is not on the people runs' client list, so nothing was started. An admin can add it in the settings.");
  check("LinkedIn searches off, the client off their list, each with its code; else nothing",
    same(said({ ls: false }, "companies", "started"), { code: "linkedin_off", error: "LinkedIn searches are off, so nothing was started. An admin can switch them on in the settings." }) &&
      same(said({ lsTags: [] }, "people", "started"), { code: "linkedin_not_listed", error: "X1 is not on the LinkedIn searches' client list, so nothing was started. An admin adds it in the settings." }) &&
      said({}, "companies", "started") === null && said({}, "people", "counted") === null);
  check("a changed LinkedIn search",
    linkedinChangedText("x1", "companies", "started") === "X1's LinkedIn company search changed since this page loaded it (its LinkedIn settings, its rules or its AI Ark people filters), so nothing was started. Reload to see it." &&
      linkedinChangedText("x1", "people", "counted").startsWith("X1's LinkedIn people search changed"));
}

/** The worker's heartbeat read through a stand-in database (enrichWorkerNow). */
async function partA6() {
  section("A6. The worker as its heartbeat says (enrichWorkerNow, the rule the app reads)");
  const db = (rows) => ({ query: async () => ({ rows }) });
  const caps = ["company_runs"];
  const fresh = await enrichWorkerNow(db([{ seconds_ago: 5, info: { capabilities: caps } }]));
  const stale = await enrichWorkerNow(db([{ seconds_ago: 46, info: { capabilities: caps } }]));
  const stopping = await enrichWorkerNow(db([{ seconds_ago: 1, info: { stopped: true, capabilities: caps } }]));
  check("online within 45 s and not stopping, with what it can do; no heartbeat at all is null",
    fresh.online === true && same(fresh.capabilities, caps) && stale.online === false && stopping.online === false && (await enrichWorkerNow(db([]))) === null);
}

// ── B. Migrations 155 and 156 ───────────────────────────────────────────────

async function partB() {
  section("B1. Server-only tables, the column and its index");
  const rls = await all(`SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY($1::text[]) AND relkind = 'r' ORDER BY relname`, [["client_runs", "client_run_steps", "client_run_issues"]]);
  check("client_runs, client_run_steps and client_run_issues exist, RLS on", rls.length === 3 && rls.every((r) => r.relrowsecurity === true), JSON.stringify(rls));
  const grants = await one(
    `SELECT bool_or(has_table_privilege(r, t, p)) AS any_table
       FROM unnest(ARRAY['anon', 'authenticated']) AS r, unnest(ARRAY['client_runs', 'client_run_steps', 'client_run_issues']) AS t,
            unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p
      WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`
  );
  const seqs = await one(
    `SELECT bool_or(has_sequence_privilege(r, s, 'USAGE') OR has_sequence_privilege(r, s, 'SELECT')) AS any_seq
       FROM unnest(ARRAY['anon', 'authenticated']) AS r, unnest(ARRAY['client_run_steps_id_seq', 'client_run_issues_id_seq']) AS s
      WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`
  );
  check("nothing granted to anon or authenticated: no table, no sequence", grants.any_table !== true && seqs.any_seq !== true, JSON.stringify({ grants, seqs }));
  const col = await one(
    `SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'enrich_rows' AND column_name = 'client_run_id'`
  );
  check("enrich_rows.client_run_id: a uuid, nullable, no default (a catalog change only)", col?.data_type === "uuid" && col.is_nullable === "YES" && col.column_default === null, JSON.stringify(col));
  const fk = await one(
    `SELECT count(*)::int AS n FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'enrich_rows'::regclass AND c.contype = 'f' AND a.attname = 'client_run_id'`
  );
  check("... and no foreign key", fk.n === 0);
  const idx = await one(
    `SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass('public.enrich_rows_client_run_idx')`
  );
  check("156: the index on (client_run_id, run_status), only the rows a client run wrote, valid",
    idx?.indisvalid === true && idx.indisready === true && /\(client_run_id, run_status\) WHERE \(client_run_id IS NOT NULL\)/.test(idx.def), JSON.stringify(idx));

  section("B2. The settings row: seeded off, as settings.mjs's defaults");
  const stored = await one(`SELECT value FROM enrich_settings WHERE key = $1`, [CLIENT_RUNS_SETTING_KEY]);
  const seed = /\('client_runs', '([\s\S]*?)'::jsonb\)/.exec(source("supabase/migrations/155_client_runs.sql"))?.[1];
  check("155's seed is exactly CLIENT_RUNS_DEFAULTS", Boolean(seed) && same(JSON.parse(seed), JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS))));
  check("the stored row reads as the defaults", Boolean(stored) && same(clientRunsFrom(stored.value), JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS))), JSON.stringify(stored?.value));
  const steps155 = /step\s+text NOT NULL CHECK \(step IN \(([^)]*)\)\)/.exec(source("supabase/migrations/155_client_runs.sql"))?.[1];
  check("155's steps are settings.mjs's, in the same order", (steps155 ?? "").replace(/[\s']/g, "") === CLIENT_RUN_STEPS.join(","), steps155);
  const read = await readClientRunSettings(pool);
  const a4 = await one(`SELECT value FROM enrich_settings WHERE key = 'new_lead_batches'`);
  check("readClientRunSettings: both rows in one read, the batches' as their own module reads them",
    same(read.runs, clientRunsFrom(stored?.value)) && same(read.batches, newLeadBatchesFrom(a4?.value ?? null)));

  section("B3. One open run per client, one scheduled run per day and mode, one onboarding run per mode");
  const T1 = tag("U1");
  const T2 = tag("U2");
  const ins = (t, { trigger = "run_now", mode = "live", status = "queued", day = null, finished = status !== "queued" && !["running", "waiting", "finishing"].includes(status) } = {}) => [
    `INSERT INTO client_runs (client_tag, trigger, mode, status, cycle_date, finished_at) VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() END) RETURNING id`,
    [t, trigger, mode, status, day, finished],
  ];
  await rolledBack(async (c) => {
    const r = {};
    r.first = await codeOf(c, ...ins(T1));
    r.secondOpen = await codeOf(c, ...ins(T1, { status: "running" }));
    r.finishing = await codeOf(c, ...ins(T1, { status: "finishing" }));
    r.closed = await codeOf(c, ...ins(T1, { status: "done" }));
    r.otherClient = await codeOf(c, ...ins(T2, { status: "waiting" }));
    check("one open run per client (queued, running, waiting or finishing); closed ones and other clients' runs don't count",
      r.first === null && r.secondOpen === "23505" && r.finishing === "23505" && r.closed === null && r.otherClient === null, JSON.stringify(r));
    r.closedNoEnd = await codeOf(c, ...ins(T1, { status: "cancelled", finished: false }));
    r.noDay = await codeOf(c, ...ins(T1, { trigger: "scheduled", status: "done" }));
    r.badTrigger = await codeOf(c, ...ins(T1, { trigger: "weekly", status: "done" }));
    r.badMode = await codeOf(c, ...ins(T1, { mode: "demo", status: "done" }));
    r.badStatus = await codeOf(c, ...ins(T1, { status: "paused", finished: true }));
    r.badTag = await codeOf(c, ...ins(" crtest_u1", { status: "done" }));
    check("refused: a closed run with no end time, a scheduled run with no batch day, an unknown trigger, mode or status, a tag not as client_tags holds it",
      r.closedNoEnd === "23514" && r.noDay === "23514" && r.badTrigger === "23514" && r.badMode === "23514" && r.badStatus === "23514" && r.badTag === "23514", JSON.stringify(r));
    const day = "2027-01-01";
    r.s1 = await codeOf(c, ...ins(T1, { trigger: "scheduled", status: "done", day }));
    r.s2 = await codeOf(c, ...ins(T1, { trigger: "scheduled", status: "stopped", day }));
    r.sPreview = await codeOf(c, ...ins(T1, { trigger: "scheduled", mode: "preview", status: "done", day }));
    r.sNextDay = await codeOf(c, ...ins(T1, { trigger: "scheduled", status: "done", day: "2027-01-15" }));
    r.sOther = await codeOf(c, ...ins(T2, { trigger: "scheduled", status: "done", day }));
    check("one scheduled run per client per batch day and mode, whatever its status",
      r.s1 === null && r.s2 === "23505" && r.sPreview === null && r.sNextDay === null && r.sOther === null, JSON.stringify(r));
    r.o1 = await codeOf(c, ...ins(T1, { trigger: "onboarding", status: "skipped" }));
    r.o2 = await codeOf(c, ...ins(T1, { trigger: "onboarding", status: "done" }));
    r.oPreview = await codeOf(c, ...ins(T1, { trigger: "onboarding", mode: "preview", status: "done" }));
    check("one onboarding run per client and mode: a skipped one (switch-on) counts", r.o1 === null && r.o2 === "23505" && r.oPreview === null, JSON.stringify(r));

    section("B4. A run's steps and its needs-attention lines");
    const { rows: [run] } = await c.query(...ins(T2, { status: "done" }));
    const step = (s, over = "") => [`INSERT INTO client_run_steps (run_id, step, position${over ? `, ${over.split("=")[0]}` : ""}) VALUES ($1, $2, 1${over ? `, ${over.split("=")[1]}` : ""})`, [run.id, s]];
    r.step = await codeOf(c, ...step("people_aiark"));
    r.stepTwice = await codeOf(c, ...step("people_aiark"));
    r.stepUnknown = await codeOf(c, ...step("facebook"));
    r.stepBadLane = await codeOf(c, ...step("push", "lane=5"));
    r.stepBadEngine = await codeOf(c, ...step("decision_makers", "engine='leads'"));
    r.stepEveryKey = [];
    for (const s of CLIENT_RUN_STEPS.filter((x) => x !== "people_aiark")) r.stepEveryKey.push(await codeOf(c, ...step(s)));
    check("a step once per run, only the known steps, lanes 1 to 4 and the known engine tables",
      r.step === null && r.stepTwice === "23505" && r.stepUnknown === "23514" && r.stepBadLane === "23514" && r.stepBadEngine === "23514" && r.stepEveryKey.every((x) => x === null), JSON.stringify(r));
    const issue = (cols, vals, params = []) => [`INSERT INTO client_run_issues (run_id, client_tag, ${cols}) VALUES ($1, $2, ${vals})`, [run.id, T2, ...params]];
    const base = `step, code, owner, severity, message`;
    r.i1 = await codeOf(c, ...issue(base, `NULL, 'no_campaign', 'you', 'blocking', 'No campaign could be picked.'`));
    r.i1Again = await codeOf(c, ...issue(base, `NULL, 'no_campaign', 'you', 'blocking', 'Again.'`));
    r.iStep = await codeOf(c, ...issue(base, `'push', 'no_campaign', 'you', 'blocking', 'For the push.'`));
    r.iLink = await codeOf(c, ...issue(`${base}, fix_link`, `'push', 'x_link', 'you', 'info', 'm', 'https://example.test/x'`));
    r.iPath = await codeOf(c, ...issue(`${base}, fix_link`, `'push', 'x_path', 'you', 'info', 'm', '/leads/companies'`));
    r.iSamples = await codeOf(c, ...issue(`${base}, samples`, `NULL, 'x_samples', 'our_team', 'partial', 'm', '[1,2,3,4,5,6]'`));
    r.iOwner = await codeOf(c, ...issue(base, `NULL, 'x_owner', 'client', 'info', 'm'`));
    r.iCode = await codeOf(c, ...issue(base, `NULL, 'Bad Code', 'vendor', 'info', 'm'`));
    check("an issue once per run, step and kind; an app path, never a full URL; at most 5 examples; the three owners; a code in lower case",
      r.i1 === null && r.i1Again === "23505" && r.iStep === null && r.iLink === "23514" && r.iPath === null && r.iSamples === "23514" && r.iOwner === "23514" && r.iCode === "23514", JSON.stringify(r));
    await c.query(`DELETE FROM client_runs WHERE id = $1`, [run.id]);
    const left = (await c.query(`SELECT (SELECT count(*)::int FROM client_run_steps WHERE run_id = $1) + (SELECT count(*)::int FROM client_run_issues WHERE run_id = $1) AS n`, [run.id])).rows[0];
    check("deleting a run takes its steps and issues with it", left.n === 0);
  });
  check("... and every one of these rows was rolled back", (await one(`SELECT count(*)::int AS n FROM client_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).n === 0);
}

// ── C. A company pull started the worker's way ──────────────────────────────

async function partC() {
  await addClient(A, [IL("Freeport"), IL("Sterling")]);
  await addClient(B, [IL("Dixon")]);
  await addClient(C, [IL("Mattoon")]);
  resetClientChecks();
  await setCompanyPipeline({ enabled: true, tags: ON_LIST, max_pull_size: 1000 });
  await setLinkedin({ enabled: false });
  const start = (t, opts = {}) => inTx((c) => startCompanyPull(c, { tag: t, mode: "demo", size: 30, geo: GEO, worker: workerIs(WORKER_ALL), ...opts }));
  const link = { id: randomUUID(), step: "companies_aiark" };

  section("C1. Refusals, each with its code, and nothing written");
  const r = {};
  r.size = await start(A, { size: 0 });
  r.source = await start(A, { source: "clay" });
  await setCompanyPipeline({ enabled: false });
  r.off = await start(A);
  await setCompanyPipeline({ enabled: true, tags: [B, C] });
  r.notListed = await start(A);
  await setCompanyPipeline({ tags: ON_LIST });
  r.linkedinOff = await start(A, { source: "linkedin" });
  await setLinkedin({ enabled: true, tags: [] });
  r.linkedinNotListed = await start(A, { source: "linkedin" });
  await setLinkedin({ enabled: false });
  r.offline = await start(A, { worker: workerIs({ online: false, capabilities: WORKER_ALL.capabilities }) });
  r.noWorker = await start(A, { worker: workerIs(null) });
  r.old = await start(A, { worker: workerIs({ online: true, capabilities: ["pipeline_v2"] }) });
  r.noParts = await start(A, { size: 1001, worker: workerIs({ online: true, capabilities: ["company_runs", "pipeline_v2"] }) });
  r.changed = await start(A, { versions: { rules: "an older version", filters: null } });
  const codes = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, `${v.status}:${v.code}${v.changed ? ":changed" : ""}`]));
  check("size, source, pulls off, the client off their list, LinkedIn off or the client off its list, the worker offline, missing or too old, a pull in parts it can't make, the rules changed",
    same(codes, {
      size: "400:size", source: "400:source", off: "409:pulls_off", notListed: "409:not_listed", linkedinOff: "409:linkedin_off", linkedinNotListed: "409:linkedin_not_listed",
      offline: "409:worker_offline", noWorker: "409:worker_offline", old: "409:worker_old", noParts: "409:worker_old", changed: "409:changed:changed",
    }), JSON.stringify(codes));
  check("... in the route's own words", r.off.error === "Company pulls are off, so nothing was started. An admin can switch them on in the settings." &&
    r.notListed.error === `${A} is not on the company pipeline's client list, so nothing was started. An admin adds it in the settings.` &&
    r.noParts.error === "The worker that is running can't pull in parts yet, so nothing was started. Pull at most 1,000 companies, or deploy the latest worker first." &&
    r.changed.error === `${A}'s rules (locations and exclusions) changed since this page loaded them, so nothing was started.`);
  check("... and nothing was written for any of them", (await pullsOf(A)) === 0 && (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE client_tag = $1`, [A])).n === 0);
  const badLink = await (async () => {
    try {
      await start(A, { clientRun: { id: link.id, step: "nope" } });
      return null;
    } catch (e) {
      return e;
    }
  })();
  check("a bad link throws inside the transaction: nothing is queued", badLink instanceof Error && (await pullsOf(A)) === 0, String(badLink?.message ?? badLink));

  section("C2. A pull a client run starts: the run kept, every row stamped");
  const t0 = await one(`SELECT updated_at::text AS v FROM client_targeting WHERE client_tag = $1`, [A]);
  const got = await start(A, { clientRun: { id: link.id.toUpperCase(), step: link.step } });
  const run = got.run;
  check("queued, with no count and no one who clicked, the run in filters.client_run, the versions it read, one part",
    got.partSize === 1000 && run?.status === "queued" && run.match_count === null && run.created_by === null && same(run.filters[CLIENT_RUN_FILTER_KEY], link) &&
      run.filters.rules_version === t0.v && run.filters.filters_version === null && run.size_requested === 30 && !run.progress?.series,
    JSON.stringify({ partSize: got.partSize, status: run?.status, link: run?.filters?.client_run, rv: run?.filters?.rules_version }));
  r.active = await start(A);
  check("a second pull while it is queued: 409, pull_active", r.active.status === 409 && r.active.code === "pull_active", JSON.stringify(r.active));
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  await driveClient(A, demoClient(tx));
  const done = await pullOf(run.id);
  const rows = await rowsOfPull(done);
  check("worked to done: every row it wrote carries the client run", done.status === "done" && done.pulled === 30 && rows.length === 30 && rows.every((x) => x.client_run_id === link.id),
    JSON.stringify({ status: done.status, pulled: done.pulled, err: done.last_error, rows: rows.length, stamped: rows.filter((x) => x.client_run_id === link.id).length }));

  section("C3. A pull in parts: each part keeps the run, and so do its rows");
  await setCompanyPipeline({ max_pull_size: 20 });
  const link2 = { id: randomUUID(), step: "companies_aiark" };
  const part1 = await start(B, { clientRun: link2 });
  check("a pull of 30 with the largest pull at 20: part 1 of 20, the run kept", part1.partSize === 20 && part1.run?.size_requested === 20 && part1.run.progress?.series?.total === 30 &&
    same(part1.run.filters.client_run, link2), JSON.stringify({ partSize: part1.partSize, size: part1.run?.size_requested, series: part1.run?.progress?.series }));
  const chain = await driveClient(B, demoClient(createDemoTransport({ companiesPerPlace: 60 })));
  const chainRows = (await Promise.all(chain.map(rowsOfPull))).flat();
  check("its next part copies the run from part 1's filters, and every row of both parts carries it",
    chain.length === 2 && chain.every((x) => x.status === "done" && same(x.filters.client_run, link2)) && chain.map((x) => x.pulled).join() === "20,10" &&
      chainRows.length === 30 && chainRows.every((x) => x.client_run_id === link2.id),
    JSON.stringify(chain.map((x) => ({ s: x.status, p: x.pulled, link: x.filters?.client_run?.id === link2.id, stop: x.stop_reason }))));
  await setCompanyPipeline({ max_pull_size: 1000 });

  section("C4. A pull no client run started: nothing stamped");
  // No geo given: the start reads the copy the row checks keep (geoFor).
  const manual = await start(C, { createdBy: null, matchCount: 120, geo: null });
  await driveClient(C, demoClient(createDemoTransport({ companiesPerPlace: 40 })));
  const mDone = await pullOf(manual.run.id);
  const mRows = await rowsOfPull(mDone);
  check("no client_run in its filters, and its rows carry none", mDone.status === "done" && Number(mDone.match_count) === 120 && !(CLIENT_RUN_FILTER_KEY in mDone.filters) &&
    mRows.length === mDone.pulled && mRows.length > 0 && mRows.every((x) => x.client_run_id === null), JSON.stringify({ status: mDone.status, rows: mRows.length }));

  section("C5. People runs: a bad link starts nothing");
  const peopleSettings = settingsFrom([{ key: "people_pipeline", value: { enabled: true, tags: [A] } }]);
  const bad = await rolledBack(async (c) => {
    try {
      await createPeopleRun(c, { tag: A, mode: "demo", settings: peopleSettings, clientRun: { id: "not-a-run", step: "decision_makers" } });
      return null;
    } catch (e) {
      return e;
    }
  });
  check("createPeopleRun throws on a bad link (not a refusal the route would answer), before anything is read or written",
    bad instanceof Error && bad.name !== "PeopleRunRefused" && /client run link/.test(bad.message), String(bad?.message ?? bad));
}

// ── D. The wiring ───────────────────────────────────────────────────────────

async function partD() {
  section("D1. The route starts its pulls through the shared start");
  const route = source("src/app/api/companies/runs/route.ts");
  check("POST /api/companies/runs calls startCompanyPull and no longer makes the checks itself",
    /startCompanyPull\(c, \{/.test(route) && !/createCompanyRun|hasRetiredV1|originalsSummary|pg_advisory_xact_lock|switchRefusal/.test(route));
  const li = source("src/lib/linkedin/server.ts");
  check("the LinkedIn pull's filters and refusal live only in the shared start", !/createLinkedinCompanyRun|linkedinPullFilters|class LinkedinPullRefused/.test(li) &&
    /linkedinSwitchRefusal\(s, tag, kind, what\)/.test(li) && /linkedinChangedText\(tag, kind, what\)/.test(li));

  section("D2. The tab's company filters are the start's");
  const { srcModule } = routeLoader(randomUUID());
  const server = await srcModule("lib/companies/server.ts");
  const saved = { employee_bands: [{ start: 11, end: 50 }], industries: ["Dental"], exclude_industries: [], titles: ["Owner"], updated_at: new Date(0), version: "v1" };
  const cases = [[null, "Cleaning"], [null, null], [saved, "Cleaning"], [saved, null]];
  check("companyFiltersFor (the setup and count routes) answers what companyPullFilters (the pull) does",
    cases.every(([s, t]) => same(server.companyFiltersFor(s, t), companyPullFilters(s, t))) && companyPullFilters(null, "Cleaning").defaultsFrom === "cleaning" &&
      companyPullFilters(null, null).defaultsFrom === null && companyPullFilters(saved, null).saved === true && !("titles" in companyPullFilters(saved, null).value));
  const view = await srcModule("lib/linkedin/server.ts");
  const S = settingsFrom([{ key: "company_pipeline", value: { enabled: true, tags: [] } }]);
  check("the routes' switchRefusal and changedText are the shared words",
    view.switchRefusal(S, "x1", "companies", "counted") === linkedinSwitchRefusal(S, "x1", "companies", "counted").error &&
      view.changedText("x1", "people", "started") === linkedinChangedText("x1", "people", "started"));

  section("D3. Nothing new writes leads");
  const files = [
    "scripts/lib/aiark/start-company-pull.mjs", "scripts/lib/aiark/linkedin-refusals.mjs", "scripts/lib/client-runs/settings.mjs", "scripts/lib/client-runs/link.mjs",
  ];
  const writers = files.filter((f) => /\b(INSERT INTO|UPDATE|DELETE FROM)\s+leads\b|from\(["']leads["']\)/i.test(source(f)));
  check("no new module writes leads", writers.length === 0, writers.join(", "));
}

// ── Run ─────────────────────────────────────────────────────────────────────

let originalSettings = null;

async function cleanup() {
  const runs = (await all(`SELECT id, source_id, registry_source_id FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]));
  await pool.query(`DELETE FROM aiark_companies WHERE run_id = ANY($1::uuid[])`, [runs.map((r) => r.id)]);
  await pool.query(`DELETE FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const tables = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tables]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
  await pool.query(`DELETE FROM client_people_filters WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM enrich_originals WHERE starts_with(variant, 'crtest')`);
  if (originalSettings) {
    for (const r of originalSettings) {
      if (r.value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [r.key]);
      else await pool.query(`UPDATE enrich_settings SET value = $2 WHERE key = $1`, [r.key, JSON.stringify(r.value)]);
    }
  }
}

const ready = await one(
  `SELECT to_regclass('public.client_runs') IS NOT NULL AND to_regclass('public.enrich_rows_client_run_idx') IS NOT NULL
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'enrich_rows' AND column_name = 'client_run_id') AS ok`
);
if (!ready.ok) {
  console.error("Refusing to run: migrations 155 and 156 are not in this database.");
  await pool.end();
  process.exit(1);
}
const busy = await one(`SELECT count(*)::int AS n FROM aiark_company_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1)`, [PREFIX]);
if (busy.n) {
  console.error(`Refusing to run: ${busy.n} company pull(s) are queued or running in this database. Let them finish or cancel them first.`);
  await pool.end();
  process.exit(1);
}
const t0 = Date.now();
const SETTING_KEYS = ["company_pipeline", "linkedin_sources"];
try {
  await cleanup(); // anything an interrupted run left behind
  originalSettings = SETTING_KEYS.map((key) => ({ key, value: null }));
  for (const r of await all(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [SETTING_KEYS])) {
    originalSettings.find((x) => x.key === r.key).value = r.value;
  }
  GEO = await loadGeo(pool);
  partA();
  await partA6();
  await partB();
  await partC();
  await partD();
  check("nothing tried to reach a network", refused === 0, `${refused} refused`);
} catch (e) {
  failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const leftover = await one(
    `SELECT (SELECT count(*)::int FROM client_tags WHERE starts_with(tag, $1)) AS clients,
            (SELECT count(*)::int FROM client_targeting WHERE starts_with(client_tag, $1)) AS rules,
            (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, $1)) AS tables,
            (SELECT count(*)::int FROM aiark_company_runs WHERE starts_with(client_tag, $1)) AS pulls,
            (SELECT count(*)::int FROM client_runs WHERE starts_with(client_tag, $1)) AS client_runs,
            (SELECT count(*)::int FROM enrich_originals WHERE starts_with(variant, 'crtest')) AS originals`,
    [PREFIX]
  );
  const settingsBack = originalSettings
    ? (await all(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [SETTING_KEYS])).every((r) =>
        same(r.value, originalSettings.find((x) => x.key === r.key)?.value))
    : true;
  const clean = Object.values(leftover).every((n) => n === 0) && settingsBack;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...leftover, settingsBack })}`}`);
  console.log(`${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await pool.end();
  process.exit(failed || !clean ? 1 : 0);
}
