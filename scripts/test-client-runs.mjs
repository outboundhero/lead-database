#!/usr/bin/env node
// Checks for client runs (P4, migrations 155 and 156): step 1, the record and
// the plumbing; step 2, the run engine; step 3, the routes and the pages; and
// step 4's checks of what was not yet covered. LOCAL DATABASE ONLY: it makes
// made-up clients (tags starting CRTEST_) with their rules, the made-up
// Clay originals as their own variant and made-up Clay lists (migration 147's
// client_linkedin_settings rows), demo AI Ark pulls, company pulls and
// people runs with their tables and rows, client runs, made-up leads under
// crtest.example with an upload batch and push batches, and removes all of it
// at the end. The company_pipeline, linkedin_sources, people_pipeline,
// people_tracks (made-up phrases), promotion, client_runs, new_lead_batches
// and aiark_clay_lists settings are changed for the checks and put back as
// they were. Run it under the shared local-database lock.
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-client-runs.mjs
//
// Migrations 155 and 156 must be in the local database. Stop the enrichment
// worker first: it would race this script for the pulls.
//
// Nothing here reaches a network. AI Ark answers through the demo transport;
// fetch is replaced for the whole run: it answers a made-up Email Bison
// install (b2b.crtest.example) with made-up campaigns and refuses every other
// address. No paid key is read from the environment. The web app's two asks
// (the campaign check and the push) are stand-ins in the engine's checks, and
// the push's own TypeScript runs against the local database.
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
//      tab's company filters are the start's (with the client's Clay lists
//      too, P3), no new module writes leads
//   E. no database: the batch day a run counts toward, the budget over the
//      paid steps (40/30/30, a share with no step passed on), each engine's
//      size inside its credits, the web app's address
//   F. Run now (createClientRun): every refusal with its words and nothing
//      written, the run and its steps in the client's order with their
//      budgets, a second click getting the open run
//   G. a preview plans every step and starts nothing; a client on "Clay
//      lists in AI Ark searches" (P3) is planned and its steps' pulls start on
//      its own Clay lists, as a manual pull's do, and a page that loaded the
//      lists before the switch starts nothing
//   H. a live run through its lanes on the demo AI Ark: each engine started
//      in one transaction with its step and held inside its budget, never a
//      second time, its end recorded with the credits it spent, unused
//      credits passed on, decision makers only after the company searches and
//      their first pass and only at the run's own companies, the push of a
//      demo pull skipped, the run closed with its numbers; two looks at once
//      start one engine each; a step write that fails after its engine
//      started takes the engine with it, and 3 such failures need our team;
//      what the page counts for the company outcomes, the Maps deliveries
//      during the run and the general emails at the run's own companies
//   J. full campaigns: nothing bought, a needs-attention line, then room and
//      the steps start; no campaign named for the client (the same, then a
//      campaign named); the campaign check unreachable or failing (a line for
//      our team, asked again); a preview of a client whose campaigns are full
//      (every paid step would wait, saying why)
//   K. refusals through the run: no people filters (needs a person),
//      switched off for the client (skipped, credits passed on), AI Ark under
//      the floor, the batch's credits, another pull of the client going
//   W. refusals while a run is going: the price per credit emptied and the
//      receive rule broken after Run now (each waits with a line for you, then
//      carries on by itself), a worker without company pulls (needs our team,
//      its credits passed on), the client's own switches for Maps, decision
//      makers and the push (skipped; the run still ends), lead runs switched
//      off (nothing more starts; the run closes stopped)
//   S. how a run ends: an engine that ends in an error and one that stops
//      (the step so, a line naming who can fix it, the rest of its credits
//      passed on), finishing while a row is still in work, closed past its
//      days to finish
//   L. the floor on a pull a client run started (runs.mjs), and none on a
//      pull started by hand
//   P. one person a company in the client's order, stopping at the first
//      good email, sized by the budget, buying with no Buy click; the
//      decision makers' numbers read from their people run
//   M. the push of a run's AI Ark leads (src/lib/client-runs/push.ts) through
//      its stand-in campaigns: one forced batch of the new leads, held and
//      dropped ones, never twice; the campaign room check; the two routes'
//      key; the worker's push step, refused once (a line), then to done
//   N. the worker: the lease, the Lead runs step and its capability; a look
//      that moves a due run on, and one that fails (kept, tried again)
//   R. step 3, the routes and pages: who may call each route; Run now
//      (POST /api/client-runs) with its refusals, its 409 for a run already
//      going and its audit line; the list (open runs, then history, paged) and
//      Run now's state in words; one run with its steps, plans, lines and
//      engines; cancel (POST /api/client-runs/cancel): every engine stopped
//      with its own tab's statement, the steps and the run closed, nothing
//      held, never reopened by the worker, even by a look under way when it
//      lands; the run page's words for every count, plan and status; the nav,
//      the buttons and the middleware; a cancel while decision makers are
//      going (their people run stopped with its own cancel)

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createAiArk } from "./lib/aiark/client.mjs";
import { createDemoTransport, DEMO_TOKEN } from "./lib/aiark/demo.mjs";
import { loadGeo } from "./lib/aiark/filters.mjs";
import { advanceOneCompanyRun } from "./lib/aiark/company-runs.mjs";
import { companySpendCeiling } from "./lib/aiark/company-filters.mjs";
import { makeCompanyPerson, peopleCountAt } from "./lib/aiark/demo-people.mjs";
import { condensePhrases } from "./lib/aiark/filters.mjs";
import { trackOf, trackPhrases } from "./lib/aiark/people-requests.mjs";
import {
  advanceOnePeopleRun, cancelPeopleRun, CLIENT_RUN_ROLE_ORDER, createPeopleRun, eligibleCompanies, peopleForBudget, peopleSpendCeiling,
} from "./lib/aiark/people-runs.mjs";
import { advanceOneRun, brakeFor, createRun, PART_MAX } from "./lib/aiark/runs.mjs";
import { peopleFor, planFor, startRun, targetingOf } from "./lib/aiark/start-run.mjs";
import { clayFiltersOf } from "./lib/aiark/clay-lists.mjs";
import { ADD_COLUMN } from "./lib/aiark/add.mjs";
import { ensureTable } from "./lib/enrich/templates.mjs";
import { projectContact } from "./lib/enrich/project-contacts.mjs";
import {
  advanceClientRun, advanceClientRuns, aiarkPullSize, CLIENT_RUNS_CAPABILITY, clientRunsWebConfig, companyChainBrake, companyPullSize, createClientRun,
  cycleDay, LEASE_KEY, lookContext, OPEN_STATUSES, PAID_STEPS, releaseLease, STEP_LANES, stepBudgets, stepRef, takeLease,
} from "./lib/client-runs/advance.mjs";
import { runTotals, tallyRun, tallyStep } from "./lib/client-runs/tally.mjs";
import { COMPANY_OUTCOMES, LISTED_OUTCOMES_V2 } from "./lib/enrich/company-template-v2.mjs";
import { linkedinChangedText, linkedinSwitchRefusal } from "./lib/aiark/linkedin-refusals.mjs";
import { companyPullFilters, companyPullPlan, enrichWorkerNow, startCompanyPull } from "./lib/aiark/start-company-pull.mjs";
import { CLIENT_RUN_FILTER_KEY, clientRunIdOf, clientRunLink, isClientRunId } from "./lib/client-runs/link.mjs";
import {
  BUDGET_GROUPS, CLIENT_RUN_STEPS, CLIENT_RUNS_DEFAULTS, CLIENT_RUNS_SETTING_KEY, cleanClientRuns, clientRunBudget, clientRunsFrom,
  onBatchList, readClientRunSettings, splitCredits, STEP_BUDGET_GROUP, SWITCHED_STEPS, triggerRefusal,
} from "./lib/client-runs/settings.mjs";
import { newLeadBatchesFrom } from "./lib/new-leads/settings.mjs";
import { resetClientChecks } from "./lib/enrich/client-checks.mjs";
import { settingsFrom } from "./lib/enrich/settings.mjs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { dropPaidKeys, localDatabaseUrl, ROUTE_STUBS, routeLoader, seedFixtureVariant } from "./fixtures/test-support.mjs";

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

// No network: a made-up Email Bison install answers its campaign search from `net.plan`; every other address is refused.
let refused = 0;
const BISON_HOST = "b2b.crtest.example";
const net = { plan: {}, searches: 0 };
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];
globalThis.fetch = async (input) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (u.hostname === BISON_HOST && u.pathname === "/api/campaigns") {
    net.searches++;
    const term = (u.searchParams.get("search") ?? "").toLowerCase();
    const rows = Object.values(net.plan).flat().filter((c) => String(c.name).toLowerCase().includes(term));
    return new Response(JSON.stringify({ data: rows, links: { next: null } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  refused++;
  throw Object.assign(new TypeError("fetch failed: test-client-runs allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// The routes' and the push's TypeScript, loaded once: the stand-ins test-support gives, plus the real Bearer key check
// and a pool on the local database (the web app's own pool insists on TLS).
const require = createRequire(import.meta.url);
const authTsUrl = new URL("../src/lib/enrich/auth.ts", import.meta.url).href;
ROUTE_STUBS["@/lib/enrich/auth"] = `import { NextResponse } from "next/server";
import { hasPermission } from "@/types/auth";
export { intakeKeyStatus } from "${authTsUrl}";
export async function requireRole(min) {
  const t = globalThis.__routeTest;
  if (!t.role) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!hasPermission(t.role, min)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { user: { id: t.userId }, role: t.role };
}`;
ROUTE_STUBS["@/lib/supabase/server"] = `export async function createClient() { return { auth: { getUser: async () => ({ data: { user: null } }) } }; }`;
ROUTE_STUBS["@/lib/supabase/admin"] = `export function createAdminClient() { throw new Error("test-client-runs has no admin client"); }`;
ROUTE_STUBS["@/lib/db/pool"] = `import pg from "${pathToFileURL(require.resolve("pg")).href}";
let p = null;
export function getPool() {
  if (!p) { p = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 }); (globalThis.__crPools ??= []).push(p); }
  return p;
}`;
// The run page's parts are rendered once (R9): next/link as a plain link, React from this checkout.
ROUTE_STUBS["next/link"] = `import { createElement } from "${pathToFileURL(require.resolve("react")).href}";
export default function Link({ href, children, prefetch, replace, scroll, ...rest }) { void prefetch; void replace; void scroll; return createElement("a", { href: String(href), ...rest }, children); }`;
const LOADER = routeLoader(randomUUID());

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
/** Made-up Clay lists in the stored shape (client_linkedin_settings.clay_filters, migration 147): people, then companies. */
const CLAY_PEOPLE_FIX = Object.freeze({
  titles: ["Widget Wrangler"], title_mode: "WORD", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 11, end: 50 }],
  employee_size_unknown: false, industries: [], exclude_industries: [], people_per_company: 3,
  not_sent: [{ field: "job_functions", value: "Widget Function", why: "Clay's job functions are not carried over" }], renamed: [],
});
const CLAY_COMPANIES_FIX = Object.freeze({
  titles: [], title_mode: "SMART", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 51, end: 500 }], employee_size_unknown: false,
  industries: ["widget services"], exclude_industries: ["legal services"], people_per_company: null, not_sent: [], renamed: [],
});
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
  const { srcModule } = LOADER;
  const server = await srcModule("lib/companies/server.ts");
  const saved = { employee_bands: [{ start: 11, end: 50 }], industries: ["Dental"], exclude_industries: [], titles: ["Owner"], updated_at: new Date(0), version: "v1" };
  const cases = [[null, "Cleaning"], [null, null], [saved, "Cleaning"], [saved, null]];
  check("companyFiltersFor (the setup and count routes) answers what companyPullFilters (the pull) does",
    cases.every(([s, t]) => same(server.companyFiltersFor(s, t), companyPullFilters(s, t))) && companyPullFilters(null, "Cleaning").defaultsFrom === "cleaning" &&
      companyPullFilters(null, null).defaultsFrom === null && companyPullFilters(saved, null).saved === true && !("titles" in companyPullFilters(saved, null).value));
  // The one list order (P3): the company Clay lists of a client on "Clay lists in AI Ark searches" come after a save.
  const clay = clayFiltersOf(CLAY_COMPANIES_FIX);
  const onClay = companyPullFilters(null, null, { clay });
  check("with the client's company Clay lists (P3): the same answer for the tab and the pull, their version as clay:<version>, a save still first",
    cases.every(([s, t]) => same(server.companyFiltersFor(s, t, clay), companyPullFilters(s, t, { clay }))) && onClay.defaultsFrom === "clay" && onClay.saved === false &&
      onClay.version === `clay:${clay.version}` && same(onClay.value, { employee_bands: [{ start: 51, end: 500 }], industries: ["widget services"], exclude_industries: ["legal services"] }) &&
      companyPullFilters(saved, null, { clay }).saved === true && companyPullFilters(saved, null, { clay }).version === "v1" && !companyPullFilters(saved, null, { clay }).clay,
    JSON.stringify(onClay));
  const view = await srcModule("lib/linkedin/server.ts");
  const S = settingsFrom([{ key: "company_pipeline", value: { enabled: true, tags: [] } }]);
  check("the routes' switchRefusal and changedText are the shared words",
    view.switchRefusal(S, "x1", "companies", "counted") === linkedinSwitchRefusal(S, "x1", "companies", "counted").error &&
      view.changedText("x1", "people", "started") === linkedinChangedText("x1", "people", "started"));

  section("D3. Nothing new writes leads");
  const files = [
    "scripts/lib/aiark/start-company-pull.mjs", "scripts/lib/aiark/linkedin-refusals.mjs", "scripts/lib/client-runs/settings.mjs", "scripts/lib/client-runs/link.mjs",
    "scripts/lib/client-runs/advance.mjs", "scripts/lib/client-runs/tally.mjs", "scripts/lib/client-runs/cancel.mjs", "src/lib/client-runs/push.ts",
    "src/lib/client-runs/server.ts", "src/app/api/client-runs/route.ts", "src/app/api/client-runs/[id]/route.ts", "src/app/api/client-runs/cancel/route.ts",
    "src/app/api/client-runs/auto/push/route.ts", "src/app/api/client-runs/auto/campaigns/route.ts",
  ];
  const writers = files.filter((f) => /\b(INSERT INTO|UPDATE|DELETE FROM)\s+leads\b|from\(["']leads["']\)/i.test(source(f)));
  check("no new module writes leads", writers.length === 0, writers.join(", "));
}

// ── E. No database: the engine's sums ───────────────────────────────────────

function partE() {
  section("E1. The batch day a run counts toward (A4's days and start hour)");
  check("after a batch day's start hour: that day; before it: the batch before; across a month and a year",
    cycleDay("2027-01-15T14:00:00Z") === "2027-01-15" && cycleDay("2027-01-15T13:59:59Z") === "2027-01-01" && cycleDay("2027-01-01T10:00:00Z") === "2026-12-15" &&
      cycleDay("2027-03-05T00:00:00Z") === "2027-03-01" && cycleDay("2027-02-20T09:00:00Z", [10], 8) === "2027-02-10" && cycleDay("2027-02-09T09:00:00Z", [10], 8) === "2027-01-10");

  section("E2. The run's credits over its paid steps (40/30/30, unused passed on)");
  const split = { people: 40, companies: 30, decision_makers: 30 };
  const all = Object.fromEntries(PAID_STEPS.map((s) => [s, true]));
  const sum = (b) => Object.values(b).reduce((x, y) => x + y, 0);
  const b = stepBudgets(3333, split, all);
  check("each share split evenly among its steps that are on, the first taking what the division leaves; every credit placed",
    same(b, { people_aiark: 668, people_linkedin: 667, companies_aiark: 500, companies_linkedin: 499, decision_makers: 999 }) && sum(b) === 3333, JSON.stringify(b));
  check("a step off: its share goes to the other step of the share",
    same(stepBudgets(3333, split, { ...all, people_linkedin: false }), { people_aiark: 1335, people_linkedin: 0, companies_aiark: 500, companies_linkedin: 499, decision_makers: 999 }));
  check("a share with no step on passes to the next share; with unused credits kept, it is left unused",
    same(stepBudgets(3333, split, { ...all, people_aiark: false, people_linkedin: false }), { people_aiark: 0, people_linkedin: 0, companies_aiark: 1167, companies_linkedin: 1167, decision_makers: 999 }) &&
      same(stepBudgets(3333, split, { ...all, people_aiark: false, people_linkedin: false }, false), { people_aiark: 0, people_linkedin: 0, companies_aiark: 500, companies_linkedin: 499, decision_makers: 999 }) &&
      sum(stepBudgets(3333, split, { ...all, decision_makers: false })) === 3333 - 999);
  check("the steps a budget covers are the paid ones, in the client's order", PAID_STEPS.join() === "people_aiark,people_linkedin,companies_aiark,companies_linkedin,decision_makers");

  section("E3. Each engine's size inside its credits: its own brake held, never more");
  const aiarkOk = [[68, 1], [500, 3], [12_345, 7], [17, 1], [16, 1], [40_000, 2]].every(([bud, s]) => {
    const n = aiarkPullSize(bud, s);
    return n === 0 ? brakeFor(1, s) > bud : brakeFor(n, s) <= bud && (n === PART_MAX || brakeFor(n + 1, s) > bud);
  });
  check("the AI Ark pull: the largest size whose brake (people x 1.25 + 5 a search + 10) fits, at most 10,000", aiarkOk && aiarkPullSize(68, 1) === 42 && brakeFor(42, 1) === 68 && aiarkPullSize(40_000, 2) === PART_MAX);
  check("a company pull's brake over its parts: each part's ceiling", companyChainBrake(2500, 2, 1000) === 2 * companySpendCeiling(1000, 2) + companySpendCeiling(500, 2) &&
    companyChainBrake(0, 1, 1000) === 0 && companyChainBrake(999, 1, 1000) === companySpendCeiling(999, 1));
  const coOk = [[50, 1, 1000], [1000, 4, 1000], [3, 1, 1000], [9_999, 2, 250]].every(([bud, s, p]) => {
    const n = companyPullSize(bud, s, p);
    return companyChainBrake(n, s, p) <= bud && companyChainBrake(n + 1, s, p) > bud;
  });
  check("the company pull: the largest size whose brake over its parts fits", coOk && companyPullSize(50, 1, 1000) === 376);
  check("a people run: the most people whose brake (searches x pages + people x 1.25 + 10) fits; none when the searches alone take it",
    peopleForBudget(100, 1, 5) === 68 && peopleSpendCeiling({ batches: 1, max_people: 68, filters: { pages_per_search: 5, bodies_per_batch: 1 } }) === 100 &&
      peopleForBudget(15, 1, 5) === 0 && peopleForBudget(1e9, 1, 5) === 10_000);

  section("E4. Where the worker asks the web app");
  const key = "k".repeat(32);
  const cfg = clientRunsWebConfig({ AIARK_AUTO_ADD_URL: "https://app.example.test/api/aiark/add/auto", AIARK_AUTO_ADD_KEY: key });
  check("the auto-add address's origin and its key; nothing without either, or with a key under 32 characters",
    cfg?.campaigns === "https://app.example.test/api/client-runs/auto/campaigns" && cfg.push === "https://app.example.test/api/client-runs/auto/push" && cfg.key === key &&
      clientRunsWebConfig({ AIARK_AUTO_ADD_KEY: key }) === null && clientRunsWebConfig({ AIARK_AUTO_ADD_URL: "https://app.example.test", AIARK_AUTO_ADD_KEY: "short" }) === null);
}

// ── The run engine's fixtures ───────────────────────────────────────────────

const USER = randomUUID();
const WORKER_RUNS = { online: true, capabilities: ["company_runs", "pipeline_v2", "company_parts", "people_runs", CLIENT_RUNS_CAPABILITY] };
const WORKER_CAPS = WORKER_RUNS.capabilities;
/** What the stand-in web app answers the campaign check (a function of the tag), and the pushes it was asked for. */
const webState = { campaigns: () => ({ ok: true, code: "ok", reason: null, room: 40_000 }), pushes: [], push: null };
const web = {
  campaigns: async (t) => ({ ok: true, status: 200, body: { tag: t, ...webState.campaigns(t) }, why: null }),
  push: async (id) => {
    webState.pushes.push(id);
    return webState.push ? webState.push(id) : { ok: true, status: 200, body: { pushed: 0 }, why: null };
  },
};
const ctxFor = (tx, over = {}) => lookContext(pool, { engineMode: "demo", clientFor: demoClient(tx), web, geo: async () => GEO, capabilities: WORKER_CAPS, recheckS: 60, ...over });
const runRow = (id) => one(`SELECT * FROM client_runs WHERE id = $1`, [id]);
const stepsOf = async (id) => Object.fromEntries((await all(`SELECT * FROM client_run_steps WHERE run_id = $1 ORDER BY position`, [id])).map((s) => [s.step, s]));
const issuesOf = (id) => all(`SELECT * FROM client_run_issues WHERE run_id = $1 ORDER BY id`, [id]);
/** Every waiting step of a run due now, and the run looked at now. */
const dueNow = async (id) => {
  await pool.query(`UPDATE client_run_steps SET next_try_at = now() WHERE run_id = $1 AND next_try_at IS NOT NULL`, [id]);
  await pool.query(`UPDATE client_runs SET next_check_at = now() WHERE id = $1`, [id]);
};
const enginesOf = async (t) => ({
  pulls: (await one(`SELECT count(*)::int AS n FROM aiark_runs WHERE client_tag = $1`, [t])).n,
  companies: (await one(`SELECT count(*)::int AS n FROM aiark_company_runs WHERE client_tag = $1`, [t])).n,
  people: (await one(`SELECT count(*)::int AS n FROM aiark_people_runs WHERE client_tag = $1`, [t])).n,
});
/** Ends every engine run of a client still going, so the next checks' slices never pick it up. */
async function cancelEngines(t) {
  await pool.query(`UPDATE aiark_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now()), claim_token = NULL WHERE client_tag = $1 AND status IN ('queued', 'running')`, [t]);
  await pool.query(`UPDATE aiark_company_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now()), claim_token = NULL WHERE client_tag = $1 AND status IN ('queued', 'running')`, [t]);
  await pool.query(`UPDATE aiark_people_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now()), claim_token = NULL WHERE client_tag = $1 AND status IN ('queued', 'running', 'looked')`, [t]);
}
/** A client that can receive leads (fn_client_receive_block clears): Active, a group, on the Groups tab, a readable churn cell, places. */
async function addReceiver(t, places, { type = "Cleaning", group = 1, b2b = null, originals = true } = {}) {
  await pool.query(
    `INSERT INTO client_tags (tag, name, client_type, status, group_no, on_groups_tab, churn_cell_state, groups_tab_read_at, b2b_instance)
     VALUES ($1, $2, $3, 'Active', $4, true, 'empty', now(), $5)`,
    [t, `Client runs test ${t.slice(PREFIX.length)}`, type, group, b2b]
  );
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', '{}', false, now())`,
    [t, JSON.stringify(places)]
  );
  if (originals) await seedFixtureVariant(pool, t);
}
async function setSetting(key, patch) {
  await pool.query(
    `INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = enrich_settings.value || EXCLUDED.value`,
    [key, JSON.stringify(patch)]
  );
}
async function putSetting(key, value) {
  await pool.query(`INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);
}
/** Adds clients to a setting's client list (company_pipeline, people_pipeline, promotion), keeping those already on it. */
async function addToList(key, tags) {
  await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{tags}', coalesce(value->'tags', '[]'::jsonb) || $2::jsonb) WHERE key = $1`, [
    key,
    JSON.stringify(tags),
  ]);
}
/** A line of a step's log, on any step of the run (passOn writes it on the step that took the credits). */
const logged = (steps, text) => Object.values(steps).some((s) => (Array.isArray(s.log) ? s.log : []).some((l) => l.text === text));
/** Run now, the route's way: inside a transaction, committed. */
const runNow = (t, mode = "live", over = {}) => inTx((c) => createClientRun(c, { tag: t, mode, requestedBy: USER, worker: workerIs(WORKER_RUNS), ...over }));
/** Works a client's AI Ark tab pulls until none is going. */
async function driveAiark(t, clientFor, limit = 400) {
  for (let i = 0; i < limit; i++) {
    const open = await one(
      `SELECT id FROM aiark_runs WHERE client_tag = $1 AND (status IN ('queued', 'running') OR (status = 'cancelled' AND finished_at IS NULL)) ORDER BY created_at LIMIT 1`,
      [t]
    );
    if (!open) return;
    if (!(await advanceOneRun({ pool, env: { AIARK_DEMO: "1" }, clientFor, log: quiet }))) await pool.query(`UPDATE aiark_runs SET next_run_at = now() WHERE id = $1`, [open.id]);
  }
  throw new Error(`${t}'s AI Ark pull did not finish`);
}

// The tracks, made up: real phrases come from the originals through the database.
const TRACKS_FIX = {
  order: ["operations", "facility_office", "ceo"],
  operations: { phrases: ["Chief Widget Officer", "Head of Widget Operations"], from: ["C#37", "C#41"] },
  facility_office: { phrases: ["Widget Room Manager", "Widget Desk Coordinator"], from: ["C#44", "C#48"] },
  ceo: { phrases: ["Widget Founder", "Widget Owner"], from: ["C#52", "C#56"] },
};
const TITLES = condensePhrases(trackPhrases(TRACKS_FIX));
const H = tag("H"); // a live run through its lanes
const H2 = tag("H2"); // two looks at once
const T1 = tag("T1"); // a step write that fails after its engine started
const J = tag("J"); // full campaigns, then room
const K = tag("K"); // no people filters, off the company pulls' list
const K2 = tag("K2"); // the floor, the batch's credits, another pull going
const F = tag("F"); // Run now's refusals
const NOGROUP = tag("NG"); // can't receive: no group
const PV = tag("PV"); // a preview
const PC = tag("PC"); // a preview and the starts on the client's own Clay lists (P3)
const P = tag("P"); // one person a company
const L = tag("L"); // the floor on a pull a client run started
const L2 = tag("L2"); // no floor on a pull started by hand
const M = tag("M"); // the push of a run's AI Ark leads
const JN = tag("JN"); // no campaign named for the client; then a preview with full campaigns
const JW = tag("JW"); // the campaign check can't be made
const WR = tag("WR"); // the price per credit and the receive rule in the middle of a run
const WC = tag("WC"); // a worker without company pulls
const WS = tag("WS"); // the client's own switches: Maps, decision makers, the push
const WO = tag("WO"); // lead runs switched off in the middle of a run
const SE = tag("SE"); // engines that end in an error or stop; finishing and the time limit
const NW = tag("NW"); // the worker's look: a due run moved on, a look that fails
/** What the parts below made that the tags alone don't find, removed at the end. */
const createdPersons = new Set();
const createdLeads = [];
const createdBatches = [];

/** The switches the run engine's checks work with: everything on for the made-up clients, LinkedIn off, $10 a run at $0.03 a credit. */
async function engineSettings() {
  await setCompanyPipeline({ enabled: true, tags: [...ON_LIST, H, H2, T1, J, K2, F, PV], max_pull_size: 1000, min_balance: 500 });
  await setLinkedin({ enabled: false, tags: [] });
  await putSetting("people_pipeline", {
    enabled: true, tags: [H, H2, T1, J, K, K2, F, PV, P], auto_buy: false, ai_searches: false, ids_per_search: 50, pages_per_search: 5, tries_per_track: 1,
    max_people_per_run: 300, recheck_days: 90, skip_company_when_held: true, min_balance: 500,
  });
  await putSetting("people_tracks", TRACKS_FIX);
  await setSetting("promotion", { promote_to_leads: true, tags: [H, M, PV], auto_push: true });
  await putSetting(CLIENT_RUNS_SETTING_KEY, {
    ...JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS)), enabled: true, triggers: { run_now: true, scheduled: false, onboarding: false },
    steps: Object.fromEntries(SWITCHED_STEPS.map((s) => [s, true])),
  });
  await setSetting("new_lead_batches", { usd_per_credit: 0.03, usd_per_client: 10, usd_batch_cap: 9000, min_balance: 10_000, exclude_tags: [], clients: "receivers" });
}

// ── F. Run now ──────────────────────────────────────────────────────────────

async function partF() {
  await addReceiver(F, [IL("Galesburg")]);
  await addReceiver(NOGROUP, [IL("Macomb")], { group: null, originals: false });
  section("F1. Run now refused, each with its words and its code, and nothing written");
  const r = {};
  await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: false });
  r.off = await runNow(F);
  await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: true, triggers: { run_now: false, scheduled: false, onboarding: false } });
  r.trigger = await runNow(F);
  await setSetting(CLIENT_RUNS_SETTING_KEY, { triggers: { run_now: true, scheduled: false, onboarding: false }, steps: Object.fromEntries(SWITCHED_STEPS.map((s) => [s, false])) });
  r.noSteps = await runNow(F);
  await setSetting(CLIENT_RUNS_SETTING_KEY, { steps: Object.fromEntries(SWITCHED_STEPS.map((s) => [s, true])) });
  r.notClient = await runNow(tag("NOPE"));
  await setSetting("new_lead_batches", { exclude_tags: [F] });
  r.leftOut = await runNow(F);
  await setSetting("new_lead_batches", { exclude_tags: [] });
  r.noGroup = await runNow(NOGROUP);
  await setSetting("new_lead_batches", { usd_per_credit: null });
  r.noPrice = await runNow(F);
  await setSetting("new_lead_batches", { usd_per_credit: 0.03 });
  r.offline = await runNow(F, "live", { worker: workerIs({ online: false, capabilities: WORKER_CAPS }) });
  r.old = await runNow(F, "live", { worker: workerIs({ online: true, capabilities: ["company_runs"] }) });
  r.badMode = await runNow(F, "demo");
  const codes = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, `${v.status}:${v.code}`]));
  check("lead runs off, Run now off, no step on, not a client, left out of the new-lead batches, can't receive, no price for a live run, the worker offline or too old, a bad mode",
    same(codes, {
      off: "409:runs_off", trigger: "409:trigger_off", noSteps: "409:no_steps", notClient: "404:not_client", leftOut: "409:not_on_list", noGroup: "409:cannot_receive",
      noPrice: "409:no_price", offline: "409:worker_offline", old: "409:worker_old", badMode: "400:mode",
    }), JSON.stringify(codes));
  check("... in plain words", r.off.error === "Lead runs are off, so nothing was started. An admin can switch them on in the settings." &&
    r.noGroup.error === `${NOGROUP} can't receive leads (no group), so nothing was started.` && /price per credit isn't set/.test(r.noPrice.error) && /A preview still works/.test(r.noPrice.error) &&
    r.old.error === "The worker that is running doesn't do lead runs yet, so nothing was started. Deploy the latest worker first.");
  check("... and nothing was written", (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = ANY($1::text[])`, [[F, NOGROUP]])).n === 0);

  section("F2. A live run: the record, its steps in the client's order, its budget");
  await setSetting(CLIENT_RUNS_SETTING_KEY, { steps: { ...Object.fromEntries(SWITCHED_STEPS.map((s) => [s, true])), companies_maps: false } });
  const made = await runNow(F);
  const run = made.run;
  const steps = await all(`SELECT * FROM client_run_steps WHERE run_id = $1 ORDER BY position`, [run.id]);
  const day = (await one(`SELECT cycle_date::text AS d FROM client_runs WHERE id = $1`, [run.id])).d;
  check("queued, live, Run now, who clicked, the batch day it counts toward, $10 at $0.03 = 333 credits",
    made.created === true && run.status === "queued" && run.mode === "live" && run.trigger === "run_now" && run.requested_by === USER && Number(run.budget_credits) === 333 &&
      run.budget.ok === true && run.budget.usdPerCredit === 0.03 && run.settings.client_runs.enabled === true && day === cycleDay(new Date(), [1, 15], 14),
    JSON.stringify({ created: made.created, status: run.status, credits: run.budget_credits, day }));
  check("one line per step in the client's order, each in its lane", steps.map((s) => s.step).join() === CLIENT_RUN_STEPS.join() &&
    steps.every((s, i) => s.position === i + 1 && (s.lane ?? null) === (STEP_LANES[s.step] ?? null)));
  const bud = Object.fromEntries(steps.map((s) => [s.step, s.budget_credits == null ? null : Number(s.budget_credits)]));
  check("the paid steps' credits: 40/30/30 of 333, each share over its steps; none for the rest",
    same(bud, { people_aiark: 68, people_linkedin: 67, companies_aiark: 50, companies_linkedin: 49, companies_maps: null, decision_makers: 99, general_emails: null, push: null }), JSON.stringify(bud));
  const maps = steps.find((s) => s.step === "companies_maps");
  check("a step switched off in the lead run settings is skipped at once, with the reason", maps.status === "skipped" && maps.reason === "Skipped: this step is switched off in the lead run settings." && maps.finished_at);
  const again = await runNow(F, "preview");
  check("a second click (even for a preview) gets the run already open, and makes nothing", again.created === false && again.run.id === run.id &&
    (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = $1`, [F])).n === 1);
  const both = await Promise.all([runNow(F), runNow(F)]);
  check("two clicks at once: both get the open run", both.every((x) => x.created === false && x.run.id === run.id));
  await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [run.id]);
  const next = await runNow(F, "preview");
  check("once it has closed, a new run can be made", next.created === true && next.run.id !== run.id && next.run.mode === "preview");
  await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [next.run.id]);
  await setSetting(CLIENT_RUNS_SETTING_KEY, { steps: Object.fromEntries(SWITCHED_STEPS.map((s) => [s, true])) });
}

// ── G. A preview ────────────────────────────────────────────────────────────

async function partG() {
  await addReceiver(PV, [IL("Peoria"), IL("Pekin")]);
  section("G1. A preview plans every step and starts nothing");
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  const { run } = await runNow(PV, "preview");
  const out = await advanceClientRun(pool, run.id, await ctxFor(tx));
  const st = await stepsOf(run.id);
  check("closed at once, done, saying nothing was started", out.status === "done" && /^Preview: nothing was started\. \d+ steps? would start\.$/.test(out.note) && out.finished_at, out.note);
  check("no AI Ark pull, company pull or people run was made, and AI Ark was asked nothing but its balance",
    same(await enginesOf(PV), { pulls: 0, companies: 0, people: 0 }) && tx.state.previewCalls === 0 && tx.state.companyCalls === 0 && tx.state.charged === 0, JSON.stringify(await enginesOf(PV)));
  const pa = st.people_aiark.plan;
  check("the AI Ark people search: its searches, the size its credits pay for, the most it could spend (inside its 68 credits)",
    pa.would === "start" && pa.budget === 68 && pa.size === aiarkPullSize(68, pa.searches) && pa.most_credits === brakeFor(pa.size, pa.searches) && pa.most_credits <= 68, JSON.stringify(pa));
  const ca = st.companies_aiark.plan;
  check("the AI Ark company search: its size in parts, the most it could spend; the don't-pay-twice skips not known yet",
    ca.would === "start" && ca.size === companyPullSize(50, ca.searches, 1000) && ca.most_credits === companyChainBrake(ca.size, ca.searches, 1000) && ca.ledger_skips === null, JSON.stringify(ca));
  check("LinkedIn off: its two steps would be skipped, with the reason", st.people_linkedin.plan.would === "skip" && /LinkedIn searches are off/.test(st.people_linkedin.plan.reason) && st.companies_linkedin.plan.would === "skip");
  check("decision makers after the company searches, in the client's order; Maps watched; the push after the people search",
    st.decision_makers.plan.would === "start" && /facility or office manager, then operations/.test(st.decision_makers.plan.order) && st.companies_maps.plan.would === "watch" && st.push.plan.would === "start");
  check("every step marked preview only; the checks recorded on the run", Object.values(st).every((s) => s.status === "skipped" && s.reason) &&
    Object.values(out.totals.preview.checks).every((c) => c.ok === true), JSON.stringify(out.totals.preview?.checks));
  await setSetting("new_lead_batches", { usd_per_credit: null });
  const { run: run2 } = await runNow(PV, "preview");
  const out2 = await advanceClientRun(pool, run2.id, await ctxFor(tx));
  const st2 = await stepsOf(run2.id);
  check("with no price per credit a preview still plans, says the sizes need it, and says what would wait", out2.status === "done" && run2.budget?.ok === false &&
    st2.people_aiark.plan.size === null && /price per credit/.test(st2.people_aiark.plan.sizes) && st2.people_aiark.plan.would === "wait" && out2.totals.preview.checks.price.ok === false, JSON.stringify(st2.people_aiark.plan));
  await setSetting("new_lead_batches", { usd_per_credit: 0.03 });

  section("G2. The one list order (P3): a client on \"Clay lists in AI Ark searches\" is planned and started on its own Clay lists, as a manual pull is");
  // Not a cleaning client and nothing saved: off the switch it has no people lists at all.
  await addReceiver(PC, [IL("Peoria"), IL("Pekin")], { type: null });
  await addToList("company_pipeline", [PC]);
  for (const [kind, value] of [["people", CLAY_PEOPLE_FIX], ["companies", CLAY_COMPANIES_FIX]]) {
    await pool.query(`INSERT INTO client_linkedin_settings (client_tag, kind, source, seeded_at, clay_filters) VALUES ($1, $2, 'clay', now(), $3)`, [PC, kind, JSON.stringify(value)]);
  }
  const clay = { people: clayFiltersOf(CLAY_PEOPLE_FIX), companies: clayFiltersOf(CLAY_COMPANIES_FIX) };
  const preview = async () => {
    const { run: pr } = await runNow(PC, "preview");
    await advanceClientRun(pool, pr.id, await ctxFor(tx));
    return stepsOf(pr.id);
  };
  const off = await preview();
  check("off the switch (as shipped): no people lists, so the AI Ark people search would need a person, as before P3",
    off.people_aiark.plan.would === "needs_person" && off.people_aiark.plan.code === "no_people_filters", JSON.stringify(off.people_aiark.plan));
  await putSetting("aiark_clay_lists", { enabled: true, tags: [PC] });
  const on = await preview();
  const targeting = await targetingOf(pool, PC);
  const manualPeople = planFor(targeting, peopleFor(null, null, { clay: clay.people }).value, GEO, null, undefined);
  const coFilters = companyPullFilters(null, null, { clay: clay.companies });
  const manualCompanies = companyPullPlan(targeting, coFilters.value, GEO, null, undefined);
  const words = await LOADER.srcModule("lib/client-runs/words.ts");
  check("on the switch: the AI Ark people search would start on its Clay people lists, with the searches a manual pull on them asks, and says so",
    on.people_aiark.plan.would === "start" && on.people_aiark.plan.filters_from === "clay" && manualPeople.requests.length > 0 &&
      on.people_aiark.plan.searches === manualPeople.requests.length &&
      words.planLines("people_aiark", on.people_aiark.plan).includes("Uses the client's own Clay people lists (it is on “Clay lists in AI Ark searches”)."),
    JSON.stringify(on.people_aiark.plan));
  check("... and the AI Ark company search on its company Clay lists, with the searches a manual pull asks",
    on.companies_aiark.plan.would === "start" && manualCompanies.blockers.length === 0 && on.companies_aiark.plan.searches === Math.max(1, manualCompanies.requests.length),
    JSON.stringify(on.companies_aiark.plan));
  // The starts a run's steps make (engineStart: no versions, no count).
  const stale = await inTx((c) =>
    startCompanyPull(c, { tag: PC, mode: "demo", size: 30, geo: GEO, worker: workerIs(WORKER_ALL), versions: { rules: targeting.version, filters: null } }));
  check("a page that loaded the lists before the switch: 409 changed, in the words of P3's route",
    stale.status === 409 && stale.code === "changed" && stale.changed === true &&
      stale.error === `${PC}'s company filters (size and industries: saved on the AI Ark tab, or its Clay lists) changed since this page loaded them, so nothing was started.`,
    JSON.stringify(stale));
  const coLink = { id: randomUUID(), step: "companies_aiark" };
  const co = await inTx((c) => startCompanyPull(c, { tag: PC, mode: "demo", size: 30, geo: GEO, worker: workerIs(WORKER_ALL), clientRun: coLink }));
  const range = co.run?.requests?.[0]?.account?.employeeSize;
  check("the company pull a run's step starts: on the company Clay lists, keeping where they came from and their version, with the run",
    co.run?.filters?.defaults_from === "clay" && same(co.run.filters.company, coFilters.value) && co.run.filters.filters_version === `clay:${clay.companies.version}` &&
      same(range, { type: "RANGE", range: [{ start: 51, end: 500 }] }) && same(co.run.filters[CLIENT_RUN_FILTER_KEY], coLink),
    JSON.stringify({ filters: co.run?.filters?.company, from: co.run?.filters?.defaults_from, v: co.run?.filters?.filters_version, range, err: co.error }));
  const paLink = { id: randomUUID(), step: "people_aiark" };
  const pull = await inTx((c) =>
    startRun(c, { tag: PC, mode: "demo", strategy: "single", size: 10, versions: null, geo: GEO, workerOnline: async () => true, workerChecksSize: async () => true, clientRun: paLink }));
  check("the AI Ark pull a run's step starts: on the people Clay lists (lists_from clay, their version), with the run",
    pull.run?.filters?.lists_from === "clay" && pull.run.filters.lists_version === `clay:${clay.people.version}` && same(pull.run.filters.people?.titles, ["Widget Wrangler"]) &&
      same(pull.run.filters[CLIENT_RUN_FILTER_KEY], paLink),
    JSON.stringify({ from: pull.run?.filters?.lists_from, v: pull.run?.filters?.lists_version, titles: pull.run?.filters?.people?.titles, err: pull.error }));
  await cancelEngines(PC);
  await putSetting("aiark_clay_lists", { enabled: false, tags: [] });
}

// ── H. A live run through its lanes ─────────────────────────────────────────

async function partH() {
  await addReceiver(H, [IL("Freeport"), IL("Sterling")]);
  resetClientChecks();
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  const cf = demoClient(tx);
  const { run } = await runNow(H);
  section("H1. The first look: each lane's first step, its engine started with the step and held inside its credits");
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  let st = await stepsOf(run.id);
  let r = await runRow(run.id);
  const pull = await one(`SELECT * FROM aiark_runs WHERE client_tag = $1`, [H]);
  const cpull = await one(`SELECT * FROM aiark_company_runs WHERE client_tag = $1`, [H]);
  check("lane 1: an AI Ark tab pull, one at a time, the run and step in its filters, who clicked as its maker",
    st.people_aiark.status === "running" && st.people_aiark.engine === "aiark_runs" && same(st.people_aiark.engine_ids, [pull?.id]) && pull.strategy === "single" &&
      same(pull.filters.client_run, { id: run.id, step: "people_aiark" }) && pull.created_by === USER, JSON.stringify({ s: st.people_aiark.status, r: st.people_aiark.reason }));
  check("... sized so its brake is what is held, inside the step's 68 credits",
    Number(st.people_aiark.credits_held) === brakeFor(pull.size_requested, pull.requests.length) && Number(st.people_aiark.credits_held) <= 68 &&
      pull.size_requested === aiarkPullSize(68, pull.requests.length) && st.people_aiark.size_requested === pull.size_requested);
  check("lane 2: a company pull with the run and step in its filters, held inside the step's 50 credits",
    st.companies_aiark.status === "running" && same(st.companies_aiark.engine_ids, [cpull?.id]) && same(cpull.filters.client_run, { id: run.id, step: "companies_aiark" }) &&
      Number(st.companies_aiark.credits_held) === companyChainBrake(cpull.size_requested, cpull.requests.length, 1000) && Number(st.companies_aiark.credits_held) <= 50);
  check("lane 3: LinkedIn off, so its people search is skipped, and its 67 credits pass to the next paid step still to start",
    st.people_linkedin.status === "skipped" && /LinkedIn searches are off/.test(st.people_linkedin.reason) && Number(st.companies_linkedin.budget_credits) === 49 + 67 &&
      st.companies_linkedin.log.some((l) => l.text === "Took 67 credits the {people_linkedin} left unused."));
  check("lane 4: Maps can't be started yet, so it watches and asks a person to start the scrape (a needs-attention line, for information)",
    st.companies_maps.status === "running" && /start the scrape in the scraper app/.test(st.companies_maps.reason) &&
      (await issuesOf(run.id)).some((i) => i.code === "maps_not_connected" && i.owner === "you" && i.severity === "info" && i.step === "companies_maps"));
  check("the run holds both engines' brakes, and says it is running", r.status === "running" && Number(r.held_credits) === Number(st.people_aiark.credits_held) + Number(st.companies_aiark.credits_held) &&
    Number(r.used_credits) === 0 && /^Running: /.test(r.note), r.note);

  section("H2. A second look starts nothing twice; decision makers wait for the company searches");
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  st = await stepsOf(run.id);
  check("still one pull and one company pull, each step with one engine", same(await enginesOf(H), { pulls: 1, companies: 1, people: 0 }) &&
    st.people_aiark.engine_ids.length === 1 && st.companies_aiark.engine_ids.length === 1 && Number((await runRow(run.id)).held_credits) === Number(r.held_credits));
  check("decision makers wait, saying why", st.decision_makers.status === "waiting" && st.decision_makers.reason_code === "after_companies" && st.push.status === "pending");

  section("H3. The engines end: their credits recorded, the holds let go, unused credits passed on");
  await driveAiark(H, cf);
  await driveClient(H, cf);
  const pullDone = await one(`SELECT * FROM aiark_runs WHERE id = $1`, [pull.id]);
  const cDone = await one(`SELECT * FROM aiark_company_runs WHERE id = $1`, [cpull.id]);
  await dueNow(run.id);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  st = await stepsOf(run.id);
  r = await runRow(run.id);
  const paUsed = Number(pullDone.credits_used);
  const caUsed = Number(cDone.credits_used);
  check("the pull ran under the floor check (the demo balance is above 10,000) and ended done", pullDone.status === "done" && pullDone.pulled > 0 && paUsed > 0, `${pullDone.status} ${pullDone.stop_reason ?? ""} ${pullDone.last_error ?? ""}`);
  check("each step ended with its engine: done, the credits it spent, nothing held",
    st.people_aiark.status === "done" && Number(st.people_aiark.credits_used) === paUsed && Number(st.people_aiark.credits_held) === 0 &&
      st.companies_aiark.status === "done" && Number(st.companies_aiark.credits_used) === caUsed && Number(st.companies_aiark.credits_held) === 0 && /No more matches/.test(st.companies_aiark.reason),
    JSON.stringify({ pa: [st.people_aiark.status, st.people_aiark.credits_used], ca: [st.companies_aiark.status, st.companies_aiark.reason] }));
  check("the run: what they spent is used, nothing held", Math.abs(Number(r.used_credits) - (paUsed + caUsed)) < 0.001 && Number(r.held_credits) === 0, JSON.stringify({ used: r.used_credits, held: r.held_credits }));
  check("the LinkedIn company search (off) skipped, and every credit left unused passed on to decision makers",
    st.companies_linkedin.status === "skipped" &&
      Number(st.decision_makers.budget_credits) === 99 + 49 + 67 + Math.floor(50 - caUsed) + Math.floor(68 - paUsed), JSON.stringify({ dm: st.decision_makers.budget_credits, paUsed, caUsed }));
  check("the push of the people search's leads starts once the search has ended", st.push.status === "running" && st.push.engine === "push_batches");
  check("decision makers wait for the run's companies' first pass, counting them", st.decision_makers.status === "waiting" && st.decision_makers.reason_code === "first_pass" &&
    new RegExp(`${cDone.pulled} of ${cDone.pulled} still in work`).test(st.decision_makers.reason), st.decision_makers.reason);

  section("H4. Decision makers: after the first pass, at the run's own companies only, one person a company, sized by the budget");
  const rows = await all(
    `SELECT r.id, r.table_id, r.row_key FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id WHERE r.client_run_id = $1 AND t.template = 'companies_v2' ORDER BY r.id`,
    [run.id]
  );
  // The first pass, as the worker leaves it: five companies pass the rules with nobody held; the rest are outside the area.
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = ANY($1::bigint[])`, [rows.map((x) => x.id)]);
  for (const [i, x] of rows.entries()) {
    await pool.query(
      `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, outcome, template, passes, never_contact)
       VALUES ($1, $2, $3, 'AI Ark', $4, $5, 'companies_v2', $6, false)
       ON CONFLICT (row_id) DO UPDATE SET passes = EXCLUDED.passes, outcome = EXCLUDED.outcome`,
      [x.id, x.table_id, H, `Company ${i}`, i < 5 ? "No general email found" : "Outside the client's area", i < 5]
    );
    await pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) VALUES ($1, 'held_people', $2, 'done', '{"count": 0, "titles": []}', 'None held')
       ON CONFLICT (row_id, column_key) DO UPDATE SET status = 'done', value = EXCLUDED.value`,
      [x.id, x.table_id]
    );
  }
  // An eligible company of the client that this run did not bring.
  const { rows: [other] } = await pool.query(
    `INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, 'aiark:crtest-not-this-run', 'done') RETURNING id`,
    [rows[0].table_id]
  );
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, outcome, template, passes, never_contact)
     VALUES ($1, $2, $3, 'AI Ark', 'Not this run', 'No general email found', 'companies_v2', true, false)`,
    [other.id, rows[0].table_id, H]
  );
  await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) VALUES ($1, 'held_people', $2, 'done', '{"count": 0}', 'None held')`, [other.id, rows[0].table_id]);
  check("the client has an eligible company the run did not bring", (await eligibleCompanies(pool, { tag: H })).some((x) => x.company_row_id === Number(other.id)) &&
    (await eligibleCompanies(pool, { tag: H, runId: run.id })).length === 5);
  await dueNow(run.id);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  st = await stepsOf(run.id);
  const pr = await one(`SELECT * FROM aiark_people_runs WHERE client_tag = $1`, [H]);
  const prCompanies = (await all(`SELECT company_row_id::bigint AS id FROM aiark_people_run_companies WHERE run_id = $1`, [pr?.id ?? randomUUID()])).map((x) => Number(x.id)).sort((a, b) => a - b);
  const dmBudget = Number(st.decision_makers.budget_credits);
  check("a people run over exactly the run's five passing companies, not the one the run didn't bring",
    st.decision_makers.status === "running" && pr && same(prCompanies, rows.slice(0, 5).map((x) => Number(x.id)).sort((a, b) => a - b)),
    JSON.stringify({ s: st.decision_makers.status, r: st.decision_makers.reason, n: prCompanies.length }));
  check("one person a company, in the client's order, the run and step kept, the step's credits as its budget, bought with no click",
    pr.filters.one_per_company === true && same(pr.filters.role_order, [...CLIENT_RUN_ROLE_ORDER]) && pr.filters.run_companies === true &&
      same(pr.filters.client_run, { id: run.id, step: "decision_makers" }) && pr.filters.budget_credits === dmBudget && pr.filters.buy_without_click === true);
  check("sized by its budget, not the 300 a manager's run may buy, and its brake held inside the budget",
    pr.max_people === peopleForBudget(dmBudget, pr.batches * pr.filters.bodies_per_batch, pr.filters.pages_per_search) && pr.max_people !== 300 &&
      Number(st.decision_makers.credits_held) === peopleSpendCeiling(pr) && peopleSpendCeiling(pr) <= dmBudget, JSON.stringify({ max: pr.max_people, dmBudget }));

  section("H5. The push of a demo pull, the end, the numbers");
  await cancelPeopleRun(pool, { runId: pr.id });
  await dueNow(run.id);
  const closed = await advanceClientRun(pool, run.id, await ctxFor(tx));
  st = await stepsOf(run.id);
  check("a demo pull's people are never added, so its push is skipped with the reason", st.push.status === "skipped" && /demo pulls/.test(st.push.reason) && webState.pushes.length === 0);
  check("a people run cancelled on its own tab ends its step as cancelled", st.decision_makers.status === "cancelled" && /cancelled on its own tab/.test(st.decision_makers.reason));
  check("every paid step ended and nothing in work: the run closes done, its holds at 0, the watched steps ended",
    closed.status === "done" && closed.finished_at && Number(closed.held_credits) === 0 && st.companies_maps.status === "done" && st.general_emails.status === "done" &&
      /^Done\b/.test(closed.note) && /AI Ark credits spent\.$/.test(closed.note), `${closed.status}: ${closed.note}`);
  const t = closed.totals;
  check("its numbers: the people pulled, the companies, the credits", t.people_pulled === pullDone.pulled && t.companies === cDone.pulled &&
    Math.abs(t.credits - (paUsed + caUsed)) < 0.01 && st.companies_aiark.counts.pulled === cDone.pulled && st.companies_aiark.counts.rows === cDone.pulled &&
    st.people_aiark.counts.pulled === pullDone.pulled && st.companies_maps.counts.deliveries === 0, JSON.stringify(t));
  check("the run's totals are its steps' counts added up (runTotals), frozen as it closed", same(t, runTotals(Object.values(st).map((s) => ({ step: s.step, counts: s.counts })))) && t.pushed === 0,
    JSON.stringify(t));
  const co = st.companies_aiark.counts;
  check("the company search's rows by what their first pass made of them: the 5 passing the client's rules, each outcome counted, none in work or in error",
    co.passing === 5 && co.outcomes["No general email found"] === 5 && co.outcomes["Outside the client's area"] === co.rows - 5 &&
      Object.values(co.outcomes).reduce((a, b) => a + b, 0) === co.rows && co.in_work === 0 && co.errors === 0, JSON.stringify(co));
  check("a closed run is never moved on again", (await advanceClientRun(pool, run.id, await ctxFor(tx))) === null);

  section("H6. Two looks at once start each engine once");
  await addReceiver(H2, [IL("Dixon")]);
  const { run: run2 } = await runNow(H2);
  const ctx2 = await ctxFor(tx);
  await Promise.all([advanceClientRun(pool, run2.id, ctx2), advanceClientRun(pool, run2.id, ctx2), advanceClientRun(pool, run2.id, ctx2)]);
  const st2 = await stepsOf(run2.id);
  const r2 = await runRow(run2.id);
  check("one pull and one company pull, each step with one engine, the holds counted once",
    same(await enginesOf(H2), { pulls: 1, companies: 1, people: 0 }) && st2.people_aiark.engine_ids.length === 1 && st2.companies_aiark.engine_ids.length === 1 &&
      Number(r2.held_credits) === Number(st2.people_aiark.credits_held) + Number(st2.companies_aiark.credits_held), JSON.stringify(await enginesOf(H2)));
  await cancelEngines(H2);

  section("H7. An engine start and its step's write commit together, or not at all");
  await addReceiver(T1, [IL("Ottawa")]);
  const { run: run3 } = await runNow(T1);
  // A made-up failure of the step's own write, after the engine's start in the same transaction (dropped again below).
  await pool.query(`CREATE OR REPLACE FUNCTION crtest_fail_step_start() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF NEW.status = 'running' AND OLD.status <> 'running' AND NEW.step = 'people_aiark'
         AND EXISTS (SELECT 1 FROM client_runs r WHERE r.id = NEW.run_id AND r.client_tag = '${T1}') THEN
        RAISE EXCEPTION 'crtest: the step write failed';
      END IF;
      RETURN NEW;
    END $f$`);
  await pool.query(`DROP TRIGGER IF EXISTS crtest_fail_step_start ON client_run_steps`);
  await pool.query(`CREATE TRIGGER crtest_fail_step_start BEFORE UPDATE ON client_run_steps FOR EACH ROW EXECUTE FUNCTION crtest_fail_step_start()`);
  const tries = [];
  try {
    for (let i = 0; i < 3; i++) {
      await dueNow(run3.id);
      await advanceClientRun(pool, run3.id, await ctxFor(tx));
      const s3 = (await stepsOf(run3.id)).people_aiark;
      tries.push({ status: s3.status, code: s3.reason_code, attempts: s3.attempts, err: s3.last_error, pulls: (await enginesOf(T1)).pulls });
    }
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS crtest_fail_step_start ON client_run_steps`);
    await pool.query(`DROP FUNCTION IF EXISTS crtest_fail_step_start()`);
  }
  check("the pull it started is rolled back with the step's write: no pull, no table, the step waits to try again",
    tries[0]?.status === "waiting" && tries[0].code === "start_error" && tries[0].attempts === 1 && /the step write failed/.test(tries[0].err ?? "") && tries.every((x) => x.pulls === 0) &&
      (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE client_tag = $1 AND kind = 'ai_ark'`, [T1])).n === 0, JSON.stringify(tries));
  check("after 3 failed starts it needs our team, with the error, and still nothing was bought",
    tries[2]?.status === "needs_person" && tries[2].code === "start_failed" && (await issuesOf(run3.id)).some((i) => i.code === "start_failed" && i.owner === "our_team") &&
      Number((await runRow(run3.id)).held_credits) === Number((await stepsOf(run3.id)).companies_aiark.credits_held), JSON.stringify(tries[2]));
  await cancelEngines(T1);

  section("H8. What the run's page counts for Maps and for general emails (tallyStep, read from their records)");
  const hRun = await runRow(run.id);
  const hCompanies = rows[0].table_id;
  const h2Companies = (await one(`SELECT id FROM enrich_tables WHERE client_tag = $1 AND template = 'companies_v2'`, [H2]))?.id ?? (await ensureTable(pool, H2, "companies")).id;
  // Three made-up Maps deliveries: one into H's Companies table while the run was open, one after it closed, one into another client's table.
  await pool.query(
    `INSERT INTO enrich_sources (table_id, kind, label, received, created, duplicates, created_at)
     SELECT x.table_id, 'maps', 'crtest delivery', x.received, x.created, x.duplicates,
            CASE WHEN x.after THEN r.finished_at + interval '1 minute' ELSE r.started_at + (r.finished_at - r.started_at) / 2 END
       FROM client_runs r,
            (VALUES ($2::uuid, 7, 5, 2, false), ($2::uuid, 11, 11, 0, true), ($3::uuid, 13, 13, 0, false)) AS x(table_id, received, created, duplicates, after)
      WHERE r.id = $1`,
    [run.id, hCompanies, h2Companies]
  );
  const maps = await tallyStep(pool, hRun, { step: "companies_maps", engine_ids: [] });
  check("Maps: the deliveries into the client's Companies table while the run was open (places, new rows, already in the table); not one after it closed, not another client's",
    same(maps, { deliveries: 1, places: 7, new_rows: 5, already_in_table: 2 }), JSON.stringify(maps));
  // General inboxes found at two of the run's companies' rows (one usable, one rejected) and at the company the run did not bring.
  const inbox = (await ensureTable(pool, H, "inboxes")).id;
  const inboxRow = async (k) => (await one(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [inbox, `crtest:inbox:${k}`])).id;
  const [g1, g2, g3] = [await inboxRow(1), await inboxRow(2), await inboxRow(3)];
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, email, verdict, usable, outcome)
     VALUES ($1, $4, $6, $7, 'general', $8, 'approved', true, 'Approved email'),
            ($2, $4, $6, $7, 'general', $9, 'rejected', false, 'Rejected by Reoon'),
            ($3, $5, $6, $7, 'general', $10, 'approved', true, 'Approved email')`,
    [g1, g2, g3, rows[0].id, other.id, inbox, H, `info@h1.${TEST_HOST}`, `office@h1.${TEST_HOST}`, `hello@other.${TEST_HOST}`]
  );
  const ge = await tallyStep(pool, hRun, { step: "general_emails", engine_ids: [] });
  check("general emails: the inboxes found at the run's own companies and how many are usable; not one at a company the run didn't bring",
    same(ge, { found: 2, usable: 1 }), JSON.stringify(ge));
  check("... the run's totals add them up: Maps' new rows to its companies, usable inboxes to its good emails, rows already in the table to what we already had",
    same(runTotals([{ step: "companies_aiark", counts: { pulled: 10, copied_free: 2, credits: 3 } }, { step: "companies_maps", counts: maps }, { step: "general_emails", counts: ge }]),
      { credits: 3, people_pulled: 0, leads_added: 0, companies: 15, people_bought: 0, good_emails: 1, pushed: 0, held: 0, already_had: 4 }));
}

// ── J. Full campaigns ───────────────────────────────────────────────────────

async function partJ() {
  await addReceiver(J, [IL("Rockford")]);
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  section("J1. Full campaigns: nothing is bought, and the run says why");
  webState.campaigns = () => ({ ok: false, code: "full", reason: `${J}: Google + Custom holds 50,000 leads or more (the campaign cap), so nothing is bought.` });
  const { run } = await runNow(J);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  let st = await stepsOf(run.id);
  let iss = await issuesOf(run.id);
  check("the paid steps wait with the campaigns' reason, and no engine was started", st.people_aiark.status === "waiting" && st.people_aiark.reason_code === "campaigns_full" &&
    st.companies_aiark.status === "waiting" && same(await enginesOf(J), { pulls: 0, companies: 0, people: 0 }) && tx.state.charged === 0, JSON.stringify(st.people_aiark.reason));
  check("a needs-attention line for you, saying what to do", iss.some((i) => i.code === "campaigns_full" && i.owner === "you" && i.state === "open" && i.step === null && /Add a campaign/.test(i.fix)));
  const r = await runRow(run.id);
  check("the run waits, nothing held, and its note says so", r.status === "waiting" && Number(r.held_credits) === 0 && /^Waiting: /.test(r.note) && r.open_issues >= 1, r.note);
  section("J2. Room again: the steps start, the line is marked fixed");
  webState.campaigns = () => ({ ok: true, code: "ok", reason: null, room: 12_000 });
  await dueNow(run.id);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  st = await stepsOf(run.id);
  iss = await issuesOf(run.id);
  check("both engines start", st.people_aiark.status === "running" && st.companies_aiark.status === "running" && same(await enginesOf(J), { pulls: 1, companies: 1, people: 0 }));
  check("the line is marked fixed", iss.find((i) => i.code === "campaigns_full")?.state === "fixed");
  await cancelEngines(J);
  const room = () => ({ ok: true, code: "ok", reason: null, room: 40_000 });
  webState.campaigns = room;

  section("J3. No campaign named for the client: nothing is bought, a line for you saying what to name; then a campaign, and the steps start");
  await addReceiver(JN, [IL("Elgin")]);
  await addToList("company_pipeline", [JN]);
  await addToList("people_pipeline", [JN]);
  const noCampaign = `${JN} has no live campaign named "${JN}: …" to push into, so nothing is bought.`;
  webState.campaigns = (t) => (t === JN ? { ok: false, code: "no_campaign", reason: noCampaign } : room());
  const charged = tx.state.charged;
  const { run: jn } = await runNow(JN);
  await advanceClientRun(pool, jn.id, await ctxFor(tx));
  let sn = await stepsOf(jn.id);
  let ino = await issuesOf(jn.id);
  check("both paid steps wait with the campaigns' own reason, and no engine was started or charged",
    ["people_aiark", "companies_aiark"].every((k) => sn[k].status === "waiting" && sn[k].reason_code === "no_campaign" && sn[k].reason === noCampaign) &&
      same(await enginesOf(JN), { pulls: 0, companies: 0, people: 0 }) && tx.state.charged === charged, JSON.stringify([sn.people_aiark.status, sn.people_aiark.reason]));
  check("a needs-attention line for you: name a campaign, checked again by itself; the run waits holding nothing",
    ino.some((i) => i.code === "no_campaign" && i.owner === "you" && i.state === "open" && i.step === null && i.auto_retry === true && /^Name a campaign "/.test(i.fix ?? "")) &&
      (await runRow(jn.id)).status === "waiting" && Number((await runRow(jn.id)).held_credits) === 0, JSON.stringify(ino.map((i) => [i.code, i.owner, i.fix])));
  webState.campaigns = room;
  await dueNow(jn.id);
  await advanceClientRun(pool, jn.id, await ctxFor(tx));
  sn = await stepsOf(jn.id);
  ino = await issuesOf(jn.id);
  check("a campaign named: both searches start by themselves, the line marked fixed",
    sn.people_aiark.status === "running" && sn.companies_aiark.status === "running" && ino.find((i) => i.code === "no_campaign")?.state === "fixed");
  await cancelEngines(JN);
  await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [jn.id]);

  section("J4. The campaign check can't be made: nothing is bought, a line for our team, asked again");
  await addReceiver(JW, [IL("Waukegan")]);
  const { run: jw } = await runNow(JW);
  await advanceClientRun(pool, jw.id, await ctxFor(tx, { web: null }));
  let sw = await stepsOf(jw.id);
  let iw = (await issuesOf(jw.id)).find((i) => i.code === "campaign_check");
  check("the worker without the web app's address: the people search waits, naming the two settings; a line for our team; nothing bought",
    sw.people_aiark.status === "waiting" && sw.people_aiark.reason_code === "campaign_check" && /AIARK_AUTO_ADD_URL and AIARK_AUTO_ADD_KEY are not set/.test(sw.people_aiark.reason) &&
      iw?.owner === "our_team" && iw.state === "open" && iw.message === sw.people_aiark.reason && same(await enginesOf(JW), { pulls: 0, companies: 0, people: 0 }),
    JSON.stringify([sw.people_aiark.status, sw.people_aiark.reason]));
  const down = { campaigns: async () => ({ ok: false, status: 500, body: null, why: "a made-up outage" }), push: web.push };
  await dueNow(jw.id);
  await advanceClientRun(pool, jw.id, await ctxFor(tx, { web: down }));
  sw = await stepsOf(jw.id);
  iw = (await issuesOf(jw.id)).find((i) => i.code === "campaign_check");
  check("the web app answering an error: still waiting, saying what it answered and that it is asked again; the line says so too; nothing bought or held",
    sw.people_aiark.status === "waiting" && /^The campaign check didn't answer \(500: a made-up outage\), so nothing is bought yet\. It is asked again\.$/.test(sw.people_aiark.reason) &&
      iw?.message === sw.people_aiark.reason && iw.owner === "our_team" && same(await enginesOf(JW), { pulls: 0, companies: 0, people: 0 }) &&
      Number((await runRow(jw.id)).held_credits) === 0, sw.people_aiark.reason);

  section("J5. A preview of a client whose campaigns are full: every paid step would wait, saying why, and nothing starts");
  const fullReason = `${JN}: Main holds 50,000 leads or more (the campaign cap), so nothing is bought.`;
  webState.campaigns = (t) => (t === JN ? { ok: false, code: "full", reason: fullReason } : room());
  const before = await enginesOf(JN);
  const { run: jp } = await runNow(JN, "preview");
  const pv = await advanceClientRun(pool, jp.id, await ctxFor(tx));
  const sp = await stepsOf(jp.id);
  check("planned and closed, nothing started; its campaign check failed with the campaigns' reason",
    pv.status === "done" && pv.totals.preview.checks.campaigns.ok === false && pv.totals.preview.checks.campaigns.code === "campaigns_full" &&
      pv.totals.preview.checks.campaigns.reason === fullReason && same(await enginesOf(JN), before), JSON.stringify(pv.totals.preview?.checks));
  check("the paid steps it would start wait for that check, each still sized; the note says what has to clear",
    ["people_aiark", "companies_aiark", "decision_makers"].every((k) => sp[k].plan.would === "wait" && sp[k].plan.reason === fullReason) && sp.people_aiark.plan.size > 0 &&
      /^Preview: nothing was started\./.test(pv.note) && pv.note.includes(`once this clears: ${fullReason.replace(/\.$/, "")}`), pv.note);
  webState.campaigns = room;
}

// ── K. Refusals through the run ─────────────────────────────────────────────

async function partK() {
  await addReceiver(K, [IL("Quincy")], { type: null });
  await addReceiver(K2, [IL("Normal")]);
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  section("K1. No people filters saved: needs a person; off the company pulls' list: skipped");
  const { run } = await runNow(K);
  let r = await advanceClientRun(pool, run.id, await ctxFor(tx));
  for (let i = 0; i < 3 && r.status !== "done"; i++) {
    await dueNow(run.id);
    r = await advanceClientRun(pool, run.id, await ctxFor(tx));
  }
  const st = await stepsOf(run.id);
  const iss = await issuesOf(run.id);
  check("the AI Ark people search needs a person: no people filters are saved for a client that isn't a cleaning one",
    st.people_aiark.status === "needs_person" && st.people_aiark.reason_code === "no_people_filters" &&
      iss.some((i) => i.code === "no_people_filters" && i.step === "people_aiark" && i.owner === "you" && i.fix_link === "/leads/ai-ark"), JSON.stringify([st.people_aiark.status, st.people_aiark.reason]));
  check("not on the company pulls' list: the company search is skipped with the reason", st.companies_aiark.status === "skipped" && new RegExp(`${K} is not on the company pulls' client list`).test(st.companies_aiark.reason));
  check("no companies came, so decision makers are skipped; nothing pulled, so nothing to push",
    st.decision_makers.status === "skipped" && st.decision_makers.reason_code === "no_companies" && st.push.status === "skipped" && /didn't run/.test(st.push.reason));
  check("every paid step ended: the run closes, the line that needs you named in its note", r.status === "done" && /1 thing needs you/.test(r.note) && same(await enginesOf(K), { pulls: 0, companies: 0, people: 0 }), r.note);

  section("K2. AI Ark under the floor, the batch's credits, another pull of the client going: each waits");
  const low = createDemoTransport({ companiesPerPlace: 40, balance: 5_000 });
  const { run: k2 } = await runNow(K2);
  await advanceClientRun(pool, k2.id, await ctxFor(low));
  let s2 = await stepsOf(k2.id);
  check("under the new-lead batches' floor (10,000): the paid steps wait, a line for you, nothing bought",
    s2.people_aiark.status === "waiting" && s2.people_aiark.reason_code === "balance_low" && /5,000 credits\) is under the lead runs' minimum of 10,000/.test(s2.people_aiark.reason) &&
      (await issuesOf(k2.id)).some((i) => i.code === "balance_low" && i.owner === "you") && same(await enginesOf(K2), { pulls: 0, companies: 0, people: 0 }), s2.people_aiark.reason);
  await setSetting("new_lead_batches", { usd_batch_cap: 1 });
  await dueNow(k2.id);
  await advanceClientRun(pool, k2.id, await ctxFor(tx));
  s2 = await stepsOf(k2.id);
  check("the batch's credits ($1: 33 credits) can't hold the step's worst case: it waits, nothing started",
    s2.people_aiark.status === "waiting" && s2.people_aiark.reason_code === "batch_budget" && /the new-lead batches' most a batch/.test(s2.people_aiark.reason) &&
      same(await enginesOf(K2), { pulls: 0, companies: 0, people: 0 }) && (await issuesOf(k2.id)).find((i) => i.code === "balance_low")?.state === "fixed", s2.people_aiark.reason);
  await setSetting("new_lead_batches", { usd_batch_cap: 9000 });
  const manual = await inTx((c) => startCompanyPull(c, { tag: K2, mode: "demo", size: 20, geo: GEO, worker: workerIs(WORKER_ALL) }));
  await dueNow(k2.id);
  await advanceClientRun(pool, k2.id, await ctxFor(tx));
  s2 = await stepsOf(k2.id);
  check("another company pull of the client going: the company search waits, saying so; the people search starts",
    s2.companies_aiark.status === "waiting" && s2.companies_aiark.reason_code === "pull_active" && /already has a company pull going/.test(s2.companies_aiark.reason) &&
      s2.people_aiark.status === "running" && Boolean(manual.run), JSON.stringify([s2.companies_aiark.status, s2.companies_aiark.reason]));
  await cancelEngines(K2);
}

// ── W. Refusals while a run is going ────────────────────────────────────────

async function partW() {
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  const cf = demoClient(tx);
  await addReceiver(WR, [IL("Aurora")]);
  await addReceiver(WC, [IL("Naperville")]);
  await addReceiver(WS, [IL("Champaign")]);
  await addReceiver(WO, [IL("Urbana")]);
  await addToList("company_pipeline", [WC, WO]);

  section("W1. The price per credit and the receive rule, checked again before a paid step: each makes it wait with a line for you, then it carries on by itself");
  const { run } = await runNow(WR);
  await setSetting("new_lead_batches", { usd_per_credit: null });
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  let s = (await stepsOf(run.id)).people_aiark;
  let iss = await issuesOf(run.id);
  check("AI Ark's price per credit emptied after Run now: the people search waits with the reason, a line for you saying where to set it, nothing bought",
    s.status === "waiting" && s.reason_code === "no_price" && /price per credit isn't set/.test(s.reason) &&
      iss.some((i) => i.code === "no_price" && i.owner === "you" && i.state === "open" && /New-lead batches/.test(i.fix ?? "")) && same(await enginesOf(WR), { pulls: 0, companies: 0, people: 0 }),
    JSON.stringify([s.status, s.reason_code, s.reason]));
  await setSetting("new_lead_batches", { usd_per_credit: 0.03 });
  await pool.query(`UPDATE client_tags SET group_no = NULL WHERE tag = $1`, [WR]);
  await dueNow(run.id);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  s = (await stepsOf(run.id)).people_aiark;
  iss = await issuesOf(run.id);
  check("the price set again, but the client can't receive leads now (no group): it waits, the price line marked fixed, a line for you linking to the Clients page",
    s.status === "waiting" && s.reason_code === "cannot_receive" && s.reason === `${WR} can't receive leads now (no group), so nothing is bought until it can.` &&
      iss.find((i) => i.code === "no_price")?.state === "fixed" && iss.some((i) => i.code === "cannot_receive" && i.owner === "you" && i.state === "open" && i.fix_link === "/clients") &&
      same(await enginesOf(WR), { pulls: 0, companies: 0, people: 0 }) && Number((await runRow(run.id)).held_credits) === 0, JSON.stringify([s.status, s.reason]));
  await pool.query(`UPDATE client_tags SET group_no = 1 WHERE tag = $1`, [WR]);
  await dueNow(run.id);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  s = (await stepsOf(run.id)).people_aiark;
  iss = await issuesOf(run.id);
  check("able to receive again: the people search starts by itself, the line is marked fixed, nothing is left open",
    s.status === "running" && (await enginesOf(WR)).pulls === 1 && iss.find((i) => i.code === "cannot_receive")?.state === "fixed" && (await runRow(run.id)).open_issues === 0,
    JSON.stringify([s.status, s.reason, iss.map((i) => [i.code, i.state])]));
  await cancelEngines(WR);

  section("W2. A worker without company pulls: the company search needs our team, its credits pass on; the people search still starts");
  const { run: wcRun } = await runNow(WC);
  await advanceClientRun(pool, wcRun.id, await ctxFor(tx, { capabilities: WORKER_CAPS.filter((c) => c !== "company_runs") }));
  const sc = await stepsOf(wcRun.id);
  const ic = await issuesOf(wcRun.id);
  check("the company search needs a person, in the start's own words, with a line for our team saying what to do; nothing of it started",
    sc.companies_aiark.status === "needs_person" && sc.companies_aiark.reason_code === "worker_old" && /doesn't do company pulls yet/.test(sc.companies_aiark.reason) &&
      ic.some((i) => i.code === "worker_old" && i.step === "companies_aiark" && i.owner === "our_team" && i.severity === "blocking" && i.fix === "Deploy the latest enrichment worker.") &&
      (await enginesOf(WC)).companies === 0, JSON.stringify([sc.companies_aiark.status, sc.companies_aiark.reason]));
  check("... its 50 credits passed to the next paid step still to start; the people search started",
    logged(sc, "Took 50 credits the {companies_aiark} left unused.") && sc.people_aiark.status === "running" && (await enginesOf(WC)).pulls === 1);
  await cancelEngines(WC);

  section("W3. The client's own switches: off company pulls (Maps), off the people runs' list (decision makers), the push off; the run still ends with what it found");
  const pushes = webState.pushes.length;
  const { run: wsRun } = await runNow(WS);
  await advanceClientRun(pool, wsRun.id, await ctxFor(tx));
  await dueNow(wsRun.id);
  await advanceClientRun(pool, wsRun.id, await ctxFor(tx));
  let ss = await stepsOf(wsRun.id);
  check("Maps skipped (its places wait, held), decision makers skipped (not on the people runs' list), general emails skipped (no company search runs), each saying so",
    ss.companies_maps.status === "skipped" && ss.companies_maps.reason === `Skipped: ${WS} is not on company pulls, so its Maps places wait, held.` &&
      ss.decision_makers.status === "skipped" && ss.decision_makers.reason === `Skipped: ${WS} is not on the people runs' client list.` &&
      ss.general_emails.status === "skipped" && ss.general_emails.reason === "Skipped: no company search runs in this run." &&
      ss.people_aiark.status === "running" && ss.push.status === "pending", JSON.stringify(Object.fromEntries(Object.values(ss).map((x) => [x.step, [x.status, x.reason]]))));
  await driveAiark(WS, cf);
  await dueNow(wsRun.id);
  const closedWs = await advanceClientRun(pool, wsRun.id, await ctxFor(tx));
  ss = await stepsOf(wsRun.id);
  check("the people search ended; the push is skipped, off for the client, so its leads stay in the database, and the web app is never asked",
    ss.people_aiark.status === "done" && ss.push.status === "skipped" && ss.push.reason_code === "switched_off" && /the push into campaigns is off for/.test(ss.push.reason) &&
      webState.pushes.length === pushes, JSON.stringify([ss.push.status, ss.push.reason]));
  check("every step ended: the run closes done with what the search pulled",
    closedWs.status === "done" && /^Done\. /.test(closedWs.note) && closedWs.totals.people_pulled > 0 && closedWs.totals.people_pulled === ss.people_aiark.counts.pulled, closedWs.note);

  section("W4. Lead runs switched off in the middle of a run: nothing more starts, the searches going finish, the run closes stopped");
  const { run: woRun } = await runNow(WO);
  await advanceClientRun(pool, woRun.id, await ctxFor(tx));
  try {
    await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: false });
    await dueNow(woRun.id);
    const mid = await advanceClientRun(pool, woRun.id, await ctxFor(tx));
    let so = await stepsOf(woRun.id);
    const off = "Skipped: lead runs were switched off before this step started.";
    check("the steps not started are skipped, saying so; the two searches going are left to finish; the run stays open",
      ["companies_linkedin", "decision_makers", "push"].every((k) => so[k].status === "skipped" && so[k].reason === off) && so.people_aiark.status === "running" &&
        so.companies_aiark.status === "running" && mid.status === "running" && same(await enginesOf(WO), { pulls: 1, companies: 1, people: 0 }),
      JSON.stringify(Object.fromEntries(Object.values(so).map((x) => [x.step, x.status]))));
    await driveAiark(WO, cf);
    await driveClient(WO, cf);
    // Their rows worked, as the worker leaves them.
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE client_run_id = $1`, [woRun.id]);
    await dueNow(woRun.id);
    const end = await advanceClientRun(pool, woRun.id, await ctxFor(tx));
    so = await stepsOf(woRun.id);
    check("once they end, the run closes stopped, saying lead runs were switched off, with what was spent and nothing held",
      end.status === "stopped" && /^Stopped: lead runs were switched off\. [\d,]+ AI Ark credits spent\.$/.test(end.note) && end.finished_at && Number(end.held_credits) === 0 &&
        so.people_aiark.status === "done" && so.companies_aiark.status === "done" && so.companies_maps.status === "done" && Number(end.used_credits) > 0, end.note);
  } finally {
    await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: true });
  }
}

// ── S. How a run ends ───────────────────────────────────────────────────────

async function partS() {
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  await addReceiver(SE, [IL("Decatur")]);
  await addToList("company_pipeline", [SE]);
  section("S1. An engine that ends in an error, one that stops: each step ends so, with a line naming who can fix it; what they spent is used, the rest passed on");
  const { run } = await runNow(SE);
  await advanceClientRun(pool, run.id, await ctxFor(tx));
  const pull = await one(`SELECT id FROM aiark_runs WHERE client_tag = $1`, [SE]);
  const cpull = await one(`SELECT id FROM aiark_company_runs WHERE client_tag = $1`, [SE]);
  // A People row this run wrote, still in work (as one whose email finders are still going).
  const people = (await ensureTable(pool, SE, "people")).id;
  await pool.query(`INSERT INTO enrich_rows (table_id, row_key, run_status, client_run_id) VALUES ($1, 'crtest:still-in-work', 'queued', $2)`, [people, run.id]);
  const floorStop = "AI Ark's balance (5,000 credits) is under the lead runs' minimum of 10,000, so nothing more was bought.";
  await pool.query(`UPDATE aiark_runs SET status = 'stopped', stop_reason = $2, credits_used = 2, finished_at = now() WHERE id = $1`, [pull.id, floorStop]);
  await pool.query(`UPDATE aiark_company_runs SET status = 'error', last_error = 'crtest: a made-up failure', credits_used = 3, finished_at = now() WHERE id = $1`, [cpull.id]);
  await dueNow(run.id);
  const r1 = await advanceClientRun(pool, run.id, await ctxFor(tx));
  const st = await stepsOf(run.id);
  const iss = await issuesOf(run.id);
  check("the company search: error, with its engine's error, what it spent, nothing held; a line for our team",
    st.companies_aiark.status === "error" && st.companies_aiark.reason === "It ended in an error: crtest: a made-up failure" && st.companies_aiark.last_error === "crtest: a made-up failure" &&
      Number(st.companies_aiark.credits_used) === 3 && Number(st.companies_aiark.credits_held) === 0 &&
      iss.some((i) => i.code === "engine_error" && i.step === "companies_aiark" && i.owner === "our_team" && i.severity === "partial" && i.message === st.companies_aiark.reason),
    JSON.stringify([st.companies_aiark.status, st.companies_aiark.reason]));
  check("the people search: stopped under the floor, with its reason, what it spent; a line for you (a top-up is yours)",
    st.people_aiark.status === "stopped" && st.people_aiark.reason === `It stopped: ${floorStop}` && Number(st.people_aiark.credits_used) === 2 && Number(st.people_aiark.credits_held) === 0 &&
      iss.some((i) => i.code === "engine_stopped" && i.step === "people_aiark" && i.owner === "you" && i.severity === "partial"), JSON.stringify([st.people_aiark.status, st.people_aiark.reason]));
  check("the run: their 5 credits used, nothing held; the credits each left unused passed on",
    Number(r1.used_credits) === 5 && Number(r1.held_credits) === 0 && logged(st, "Took 66 credits the {people_aiark} left unused.") &&
      logged(st, "Took 47 credits the {companies_aiark} left unused."), JSON.stringify({ used: r1.used_credits, held: r1.held_credits }));

  section("S2. Every paid step ended but a row is still in work: finishing; past its days to finish it closes, saying what carries on");
  check("finishing, naming what is still going; not closed", r1.status === "finishing" && /^Finishing: the paid steps are done; still going: /.test(r1.note) && r1.paid_done_at && !r1.finished_at,
    `${r1.status}: ${r1.note}`);
  const still = await advanceClientRun(pool, run.id, await ctxFor(tx));
  check("a look inside its days to finish keeps it finishing", still.status === "finishing" && !still.finished_at);
  await pool.query(`UPDATE client_runs SET paid_done_at = now() - interval '6 days' WHERE id = $1`, [run.id]);
  const closed = await advanceClientRun(pool, run.id, await ctxFor(tx));
  const st2 = await stepsOf(run.id);
  check("past its 5 days: closed done, its note naming who has something to do, the row that carries on in the background and the credits",
    closed.status === "done" && closed.finished_at &&
      closed.note.startsWith("Done: 1 thing needs you; 1 thing with our team; 1 row still in work") && closed.note.includes("in the background") &&
      closed.note.endsWith(" 5 AI Ark credits spent.") &&
      st2.companies_maps.status === "done" && st2.general_emails.status === "done" && Number(closed.held_credits) === 0, closed.note);
}

// ── L. The floor on a pull a client run started (runs.mjs) ──────────────────

async function partL() {
  await addReceiver(L, [IL("Kewanee")], { originals: false });
  await addReceiver(L2, [IL("Princeton")], { originals: false });
  section("L1. A pull a client run started stops under the new-lead batches' floor; one started by hand has none");
  const low = createDemoTransport({ balance: 5_000 });
  const link = { id: randomUUID(), step: "people_aiark" };
  const start = (t, clientRun) => inTx((c) => startRun(c, { tag: t, mode: "demo", strategy: "single", size: 5, versions: null, geo: GEO, workerOnline: async () => true, workerChecksSize: async () => true, clientRun }));
  const a = await start(L, link);
  check("startRun keeps the client run in the pull's filters", same(a.run?.filters?.client_run, link), JSON.stringify(a.run?.filters?.client_run ?? a));
  const refusedExport = await inTx((c) => startRun(c, { tag: L, mode: "demo", strategy: "export", size: 5, geo: GEO, workerOnline: async () => true, clientRun: link })).catch((e) => e);
  check("... a one-at-a-time pull only: an export pull with a client run throws", refusedExport instanceof Error && /one-at-a-time pulls only/.test(refusedExport.message));
  await advanceOneRun({ pool, env: { AIARK_DEMO: "1" }, clientFor: demoClient(low), log: quiet });
  const ra = await one(`SELECT * FROM aiark_runs WHERE id = $1`, [a.run.id]);
  check("under 10,000: stopped before any paid call, with the reason", ra.status === "stopped" && /AI Ark's balance \(5,000 credits\) is under the lead runs' minimum of 10,000/.test(ra.stop_reason ?? "") &&
    Number(ra.credits_used) === 0 && low.state.previewCalls === 0, `${ra.status} ${ra.stop_reason}`);
  const b = await start(L2, null);
  check("a pull started by hand keeps no client run", !("client_run" in b.run.filters));
  await advanceOneRun({ pool, env: { AIARK_DEMO: "1" }, clientFor: demoClient(low), log: quiet });
  const rb = await one(`SELECT * FROM aiark_runs WHERE id = $1`, [b.run.id]);
  check("... and pays for its page whatever the balance (no floor of its own, as before)", low.state.previewCalls === 1 && Number(rb.credits_used) >= 1 && rb.status !== "stopped", `${rb.status} ${rb.credits_used}`);
  await cancelEngines(L2);
}

// ── P. One person a company ─────────────────────────────────────────────────

const TEST_HOST = "crtest.example";
const companyRecord = (id, name) => ({
  id,
  summary: { name, industry: "widget services", description: `${name} is a made-up business for the client run tests.` },
  location: { headquarter: { city: "Springfield", state: "Illinois", country: "United States" } },
  link: { domain: `${id.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.${TEST_HOST}` },
});
const peopleAt = (record) => {
  const f = createDemoTransport({ companies: [record] }).companyFacts(record.id);
  return Array.from({ length: peopleCountAt(record.id) }, (_, i) => makeCompanyPerson(f, i, { titles: TITLES }));
};
const inside = (p) => p.city === "Springfield" && p.state === "Illinois";
const bestOf = (ps, track) =>
  ps.map((p) => ({ p, t: trackOf(p.title, TRACKS_FIX) })).filter((x) => x.t?.track === track).sort((a, b) => a.t.rank - b.t.rank || (a.p.id < b.p.id ? -1 : 1))[0]?.p ?? null;
function findCompany(label, name, ok) {
  const run = randomUUID().slice(0, 6);
  for (let k = 0; k < 20_000; k++) {
    const rec = companyRecord(`crtest-${run}-${label}-${k}`, name);
    const people = peopleAt(rec);
    if (ok(people)) return { record: rec, people };
  }
  throw new Error(`No made-up company fits "${label}"`);
}
/** Everyone inside the client's area, in a role, and every role there. */
const threeRoles = (ps) => ps.length >= 3 && ps.every(inside) && ps.every((p) => trackOf(p.title, TRACKS_FIX)) &&
  new Set(ps.map((p) => trackOf(p.title, TRACKS_FIX).track)).size === 3;
const testTables = async (db, t) => ({
  companies: (await ensureTable(db, t, "companies")).id,
  inboxes: (await ensureTable(db, t, "inboxes")).id,
  people: (await ensureTable(db, t, "people")).id,
  variant: "default",
});
async function addCompanyRow(t, tableId, record, stamp) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status, client_run_id) VALUES ($1, $2, $3, 'done', $4) RETURNING id`,
    [tableId, `aiark:${record.id}`, record.summary.name.toLowerCase(), stamp]
  );
  const rowId = Number(r.id);
  await pool.query(
    `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
     SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
    [rowId, tableId, JSON.stringify({ company: record.summary.name, use_domain: record.link.domain, use_website: `https://${record.link.domain}`, aiark_id: record.id })]
  );
  await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) VALUES ($1, 'held_people', $2, 'done', '{"count": 0, "titles": []}', 'None held')`, [rowId, tableId]);
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, aiark_id, company, domain, website, city, state, country, outcome, template, passes, never_contact)
     VALUES ($1, $2, $3, 'AI Ark', $4, $5, $6, $7, 'Springfield', 'IL', 'US', 'No general email found', 'companies_v2', true, false)`,
    [rowId, tableId, t, record.id, record.summary.name, record.link.domain, `https://${record.link.domain}`]
  );
  return rowId;
}
/** A People row worked as the template would: its outcome into enrich_contacts, the row done. */
async function finishPersonRow(rowId, t, outcome) {
  const { rows: [r] } = await pool.query(
    `UPDATE enrich_rows SET run_status = 'running', claim_token = gen_random_uuid(), claimed_at = now() WHERE id = $1 RETURNING claim_token, table_id`,
    [rowId]
  );
  const v = Object.fromEntries((await all(`SELECT column_key, value FROM enrich_cells WHERE row_id = $1`, [rowId])).map((c) => [c.column_key, c.value]));
  const values = {
    ...v, person_outcome: outcome, use_work_email: outcome === "Approved email" ? v.email : "",
    full_name: v.find_people_from_linkedin_company_url?.name ?? "", title: v.find_people_from_linkedin_company_url?.latest_experience_title ?? "",
    city: v.written_city ?? "", state: v.written_state ?? "",
  };
  await projectContact(pool, { rowId, claimToken: r.claim_token, tableId: r.table_id, clientTag: t, kind: "person", values });
  await pool.query(`UPDATE enrich_rows SET run_status = 'done', claim_token = NULL, claimed_at = NULL, finished_at = now() WHERE id = $1`, [rowId]);
  return v;
}

async function partP() {
  await addReceiver(P, [{ city: "Springfield", state: "IL", country: "US" }], { type: null, originals: false });
  resetClientChecks();
  section("P1. A client run's decision makers: one person a company, sized by its budget, only the run's companies");
  const tP = await testTables(pool, P);
  const link = { id: randomUUID(), step: "decision_makers" };
  const coA = findCompany("a", "Alphawidget Co", (ps) => threeRoles(ps) && bestOf(ps, "facility_office")?.email?.found === true);
  const coB = findCompany("b", "Betawidget Co", (ps) => threeRoles(ps) && bestOf(ps, "facility_office")?.email?.found === true && bestOf(ps, "operations")?.email?.found === true);
  const coC = findCompany("c", "Gammawidget Co", threeRoles);
  const coX = findCompany("x", "Otherwidget Co", threeRoles);
  const rowA = await addCompanyRow(P, tP.companies, coA.record, link.id);
  const rowB = await addCompanyRow(P, tP.companies, coB.record, link.id);
  const rowC = await addCompanyRow(P, tP.companies, coC.record, link.id);
  const rowX = await addCompanyRow(P, tP.companies, coX.record, null);
  const S = settingsFrom([
    { key: "people_pipeline", value: { enabled: true, tags: [P], auto_buy: false, ids_per_search: 50, pages_per_search: 5, tries_per_track: 1, max_people_per_run: 300, recheck_days: 90, skip_company_when_held: true, min_balance: 500 } },
    { key: "people_tracks", value: TRACKS_FIX },
  ]);
  const badLink = await rolledBack((c) => createPeopleRun(c, { tag: P, mode: "demo", settings: S, ensureTables: testTables, budgetCredits: 100 })).catch((e) => e);
  check("a budget, the run's own companies or one person a company without a client run: refused before anything is read", badLink instanceof Error && /client run starts only/.test(badLink.message));
  const tiny = await rolledBack((c) => createPeopleRun(c, { tag: P, mode: "demo", settings: S, ensureTables: testTables, clientRun: { id: randomUUID(), step: "decision_makers" }, budgetCredits: 12, onlyRunCompanies: false, onePerCompany: true }).catch((e) => e));
  check("a budget the searches alone take: refused with code budget, nothing started", tiny?.name === "PeopleRunRefused" && tiny.code === "budget" && /doesn't cover the searches/.test(tiny.message), String(tiny?.message ?? tiny));
  const run = await inTx((c) => createPeopleRun(c, {
    tag: P, mode: "demo", settings: S, ensureTables: testTables, clientRun: link, budgetCredits: 120, onlyRunCompanies: true, onePerCompany: true, buyWithoutClick: true,
  }));
  const companies = (await all(`SELECT company_row_id::bigint AS id FROM aiark_people_run_companies WHERE run_id = $1`, [run.id])).map((x) => Number(x.id)).sort((a, b) => a - b);
  check("only the three companies the client run brought, not the fourth", same(companies, [rowA, rowB, rowC].sort((a, b) => a - b)), JSON.stringify({ companies, rowX }));
  check("its most people what 120 credits pay for (84), not the 300 a manager's run may buy; the order, the run and buying with no click kept",
    run.max_people === peopleForBudget(120, 1, 5) && run.max_people === 84 && run.filters.one_per_company === true && same(run.filters.role_order, ["facility_office", "operations", "ceo"]) &&
      run.filters.budget_credits === 120 && same(run.filters.client_run, link) && run.filters.buy_without_click === true);

  section("P2. Bought in the client's order, stopping at the first good email, with no Buy click");
  const tx = createDemoTransport({ companies: [coA.record, coB.record, coC.record, coX.record], balance: 5_000 });
  const cf = demoClient(tx);
  // A: a good email at once. B: none from the facility manager, then a good one. C: none anywhere.
  const outcomeFor = (v) => {
    const row = Number(v.company_row);
    if (!v.email) return "No email (AI Ark found none)";
    if (row === rowA) return "Approved email";
    if (row === rowB) return v.track === "facility_office" ? "No email yet" : "Approved email";
    return "No email yet";
  };
  let status = null;
  for (let i = 0; i < 200; i++) {
    const r = await one(`SELECT status FROM aiark_people_runs WHERE id = $1`, [run.id]);
    status = r.status;
    if (["done", "stopped", "error", "cancelled", "looked"].includes(status)) break;
    const worked = await advanceOnePeopleRun({ pool, env: { AIARK_DEMO: "1" }, clientFor: cf, log: quiet, settings: S });
    if (!worked) {
      for (const q of await all(`SELECT id FROM enrich_rows WHERE table_id = $1 AND run_status = 'queued' ORDER BY id`, [tP.people])) {
        const cells = Object.fromEntries((await all(`SELECT column_key, value FROM enrich_cells WHERE row_id = $1`, [q.id])).map((c) => [c.column_key, c.value]));
        await finishPersonRow(Number(q.id), P, outcomeFor(cells));
      }
      await pool.query(`UPDATE aiark_people_runs SET next_run_at = now() WHERE id = $1 AND status IN ('queued', 'running')`, [run.id]);
    }
  }
  const after = await one(`SELECT * FROM aiark_people_runs WHERE id = $1`, [run.id]);
  check("auto_buy off, and still no pause for a Buy click: the run bought and finished", status === "done" && !after.buy_approved_at, `${status} ${after.last_error ?? ""} ${after.stop_reason ?? ""}`);
  const cands = await all(`SELECT * FROM aiark_people_candidates WHERE run_id = $1`, [run.id]);
  const boughtAt = (row) => cands.filter((c) => Number(c.company_row_id) === row && ["bought", "no_email", "lost"].includes(c.pick));
  // In the order they were bought: each buy writes its People row, so the rows' ids follow the buys.
  const tracksAt = (row) => boughtAt(row).sort((x, y) => Number(x.row_id) - Number(y.row_id)).map((c) => c.track);
  check("a company whose facility or office manager has a good email: just that one person, the best-ranked of the role",
    same(tracksAt(rowA), ["facility_office"]) && boughtAt(rowA)[0].person_id === bestOf(coA.people, "facility_office").id, JSON.stringify(tracksAt(rowA)));
  check("no good email from the facility manager: operations next, and that good email ends it (no CEO bought)", same(tracksAt(rowB), ["facility_office", "operations"]), JSON.stringify(tracksAt(rowB)));
  check("no good email anywhere: each role tried once, in the client's order", same(tracksAt(rowC), ["facility_office", "operations", "ceo"]), JSON.stringify(tracksAt(rowC)));
  check("one person at a time: no company ever had two picks waiting", cands.every((c) => c.pick !== "picked") && Number(after.picked) === 3);
  const settled = await all(`SELECT company_row_id::bigint AS id, state FROM aiark_people_run_companies WHERE run_id = $1`, [run.id]);
  check("every company settled", settled.length === 3 && settled.every((x) => x.state === "settled"));
  const stamps = await all(`SELECT DISTINCT client_run_id::text AS id FROM enrich_rows WHERE table_id = $1`, [tP.people]);
  check("every People row carries the client run", stamps.length === 1 && stamps[0].id === link.id, JSON.stringify(stamps));
  for (const x of await all(`SELECT person_id FROM aiark_people WHERE people_run_id = $1`, [run.id])) createdPersons.add(x.person_id);

  section("P3. What a run's page shows for decision makers: read from their people run and the People rows it wrote (tallyStep)");
  const dm = await tallyStep(pool, { id: link.id, client_tag: P }, { step: "decision_makers", engine_ids: [run.id] });
  const peopleRows = (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1`, [tP.people])).n;
  check("its companies, the people looked at, picked and bought, its credits, its People rows, and the 2 good emails (the first company's facility manager, the second's operations)",
    dm.runs === 1 && dm.companies === 3 && dm.looked === Number(after.looked) && dm.picked === Number(after.picked) && dm.bought === Number(after.bought) &&
      dm.credits === Math.round(Number(after.credits_used) * 100) / 100 && dm.people_rows === peopleRows && peopleRows > 0 && dm.good_emails === 2 && dm.in_work === 0 && dm.going === 0,
    JSON.stringify(dm));
}

// ── M. The push of a run's AI Ark leads ─────────────────────────────────────

async function partM() {
  section("M1. The campaign room check (campaignRoom)");
  process.env.EMAILBISON_KEYS = JSON.stringify({ [BISON_HOST]: "crtest-made-up-key" });
  await putSetting("campaign_cap", { enabled: true, limit: 50_000 });
  await addReceiver(M, [IL("Joliet")], { b2b: BISON_HOST, originals: false });
  const camp = (id, name, total) => ({ id, name, status: "active", created_at: "2026-11-01T00:00:00Z", ...(total === undefined ? {} : { total_leads: total }) });
  net.plan = { [M]: [camp(951, `${M}: Google + Custom`, 12_000), camp(952, `${M}: Outlook`, 49_000)] };
  const push = await LOADER.srcModule("lib/client-runs/push.ts");
  const room = await push.campaignRoom(pool, { tag: M });
  check("the client's campaigns as the export popup picks them, each with its room under the 50,000 cap",
    room.ok === true && room.code === "ok" && room.campaigns.length === 2 && room.room === 1_000 && room.limit === 50_000, JSON.stringify(room));
  net.plan = { [M]: [camp(951, `${M}: Google + Custom`, 50_000), camp(952, `${M}: Outlook`, 3)] };
  const full = await push.campaignRoom(pool, { tag: M });
  check("a campaign at the cap: full, naming it, saying what to do", full.ok === false && full.code === "full" && new RegExp(`${M}: Google \\+ Custom holds 50,000 leads`).test(full.reason) && /Add a campaign named/.test(full.reason));
  net.plan = { [M]: [camp(953, `${M}X: Main`, 10)] };
  const none = await push.campaignRoom(pool, { tag: M });
  check("no campaign named for the client: no_campaign", none.ok === false && none.code === "no_campaign" && new RegExp(`Name one "${M}: …"`).test(none.reason));
  net.plan = { [M]: [camp(954, `${M}: Main`)] };
  const noSize = await push.campaignRoom(pool, { tag: M });
  const broken = await push.campaignRoom(pool, { tag: M, readCampaigns: async () => ({ data: [], errors: ["made-up outage"] }) });
  check("no lead count, or a search error: checked again later", noSize.code === "no_size" && broken.code === "search_error" && /made-up outage/.test(broken.reason));

  section("M2. A run's new AI Ark leads into the client's campaigns: one forced batch, never twice");
  net.plan = { [M]: [camp(951, `${M}: Google + Custom`, 12_000)] };
  const id = randomUUID().slice(0, 6);
  const leadIds = {};
  for (const [k, email, esp] of [["a", `a-${id}@acme-${id}.${TEST_HOST}`, "Google"], ["b", `b-${id}@acme-${id}.${TEST_HOST}`, "Google"], ["mime", `m-${id}@mimecast-${id}.${TEST_HOST}`, "Mimecast"],
    ["free", `crtest-free-${id}@gmail.com`, "Google"], ["taken", `t-${id}@acme-${id}.${TEST_HOST}`, "Google"]]) {
    leadIds[k] = (await one(`INSERT INTO leads (email, first_name, last_name, company, esp, source) VALUES ($1, 'Made', 'Up', 'Acme', $2, 'AI Ark') RETURNING id::text AS id`, [email, esp])).id;
  }
  createdLeads.push(...Object.values(leadIds));
  const crun = await one(
    `INSERT INTO client_runs (client_tag, trigger, mode, status, requested_by, started_at) VALUES ($1, 'run_now', 'live', 'running', $2, now()) RETURNING *`,
    [M, USER]
  );
  const pull = await inTx((c) => createRun(c, { tag: M, mode: "live", strategy: "single", size: 5, filters: { client_run: { id: crun.id, step: "people_aiark" } }, requests: [{}] }));
  await pool.query(`UPDATE aiark_runs SET status = 'done', pulled = 5, finished_at = now() WHERE id = $1`, [pull.id]);
  const batch = (await one(
    `INSERT INTO upload_batches (filename, total_rows, status, duplicate_strategy, batch_type, source_label, add_tags, aiark_run_id, completed_at)
     VALUES ('crtest add', 5, 'complete', 'skip', 'leads', 'AI Ark', $1, $2, now()) RETURNING id::text AS id`,
    [[M], pull.id]
  )).id;
  createdBatches.push(batch);
  for (const [k, leadId] of Object.entries(leadIds)) {
    const { rows: [row] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [pull.table_id, `crtest:${k}:${id}`]);
    await pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
       VALUES ($1, 'outcome', $2, 'done', '"Ready to add"', 'Ready to add'),
              ($1, $3, $2, 'done', jsonb_build_object('added', true, 'lead_id', $4::text, 'batch_id', $5::text), 'Added')`,
      [row.id, pull.table_id, ADD_COLUMN, leadId, batch]
    );
  }
  // The lead already in one of the client's pushes.
  const { rows: [prior] } = await pool.query(
    `INSERT INTO push_batches (campaigns, selected_ids, client_tag, push_options, status) VALUES ('[]', ARRAY[$1::uuid], $2, '{"source": "crtest"}', 'pending') RETURNING id::text AS id`,
    [leadIds.taken, M]
  );
  await pool.query(
    `INSERT INTO client_run_steps (run_id, step, position, lane, status, engine, engine_ids, started_at, finished_at)
     VALUES ($1, 'people_aiark', 1, 1, 'done', 'aiark_runs', $2::jsonb, now(), now()), ($1, 'push', 8, 1, 'running', 'push_batches', '[]', now(), NULL)`,
    [crun.id, JSON.stringify([pull.id])]
  );
  const out = await push.pushRunLeads(pool, { runId: crun.id });
  const pb = out.body.batch ? await one(`SELECT * FROM push_batches WHERE id = $1`, [out.body.batch]) : null;
  check("one push batch of exactly the two business leads, forced, leaving out leads already sent, naming the run",
    out.status === 200 && pb && same([...pb.selected_ids].map(String).sort(), [leadIds.a, leadIds.b].sort()) && pb.client_tag === M && pb.push_options.force === true &&
      pb.push_options.skipAlreadySent === true && pb.push_options.source === "promote" && same(pb.push_options.client_run, { id: crun.id, step: "push" }) && pb.status === "pending" &&
      out.body.pushed === 2 && out.body.campaigns === 1, JSON.stringify(out.body));
  check("the Mimecast address and the free-mail lead (no B2C campaign) held, the lead already in a push dropped", out.body.held === 2 && out.body.dropped === 1 &&
    /Mimecast/.test(out.body.held_why) && /no B2C campaign/.test(out.body.held_why), JSON.stringify(out.body));
  const step = (await one(`SELECT links FROM client_run_steps WHERE run_id = $1 AND step = 'push'`, [crun.id])).links.push;
  check("the push step keeps the add handled, the batch, what was pushed, held (with examples) and dropped", same(step.rounds, [batch]) && same(step.batches, [out.body.batch]) &&
    step.pushed === 2 && step.dropped === 1 && Object.values(step.held).reduce((a, b) => a + b, 0) === 2 && Object.values(step.samples).flat().includes(leadIds.mime), JSON.stringify(step));
  check("its audit lines", (await one(`SELECT count(*)::int AS n FROM audit_logs WHERE details LIKE $1`, [`%lead run ${crun.id}%`])).n >= 3);
  const again = await push.pushRunLeads(pool, { runId: crun.id });
  check("a second ask: nothing to push, no second batch", again.status === 200 && again.body.pushed === 0 && again.body.batch === null &&
    (await one(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = $1`, [M])).n === 2, JSON.stringify(again.body));
  await setSetting("promotion", { auto_push: false });
  const off = await push.pushRunLeads(pool, { runId: crun.id });
  await setSetting("promotion", { auto_push: true });
  await pool.query(`UPDATE client_runs SET mode = 'preview' WHERE id = $1`, [crun.id]);
  const preview = await push.pushRunLeads(pool, { runId: crun.id });
  await pool.query(`UPDATE client_runs SET mode = 'live' WHERE id = $1`, [crun.id]);
  check("refused, changing nothing: the push off for the client, a preview run, no such run",
    off.status === 409 && /off for/.test(off.body.error) && preview.status === 409 && (await push.pushRunLeads(pool, { runId: randomUUID() })).status === 404);

  section("M3. The two routes: the worker's key, checked as every worker route checks it");
  const campaignsRoute = (await LOADER.route("client-runs/auto/campaigns")).POST;
  const pushRoute = (await LOADER.route("client-runs/auto/push")).POST;
  const KEY = "crtest-made-up-auto-add-key-0123456789abcdef";
  delete process.env.AIARK_AUTO_ADD_KEY;
  const r503 = await LOADER.call(campaignsRoute, { body: { tag: M }, headers: { authorization: `Bearer ${KEY}` } });
  process.env.AIARK_AUTO_ADD_KEY = KEY;
  const r401 = await LOADER.call(pushRoute, { body: { run: crun.id }, headers: { authorization: "Bearer wrong-key-wrong-key-wrong-key-wrong" } });
  const r400 = await LOADER.call(pushRoute, { body: { run: "nope" }, headers: { authorization: `Bearer ${KEY}` } });
  const r200 = await LOADER.call(campaignsRoute, { body: { tag: M }, headers: { authorization: `Bearer ${KEY}` } });
  const rPush = await LOADER.call(pushRoute, { body: { run: crun.id }, headers: { authorization: `Bearer ${KEY}` } });
  delete process.env.AIARK_AUTO_ADD_KEY;
  check("no key set: off (503); a wrong key: 401; a bad body: 400; with the key: the campaign check and the push answer",
    r503.status === 503 && r401.status === 401 && r400.status === 400 && r200.status === 200 && r200.body.ok === true && rPush.status === 200 && rPush.body.pushed === 0,
    JSON.stringify([r503.status, r401.status, r400.status, r200.status, rPush.status]));
  const matcher = /"(\/\(\(\?![^"]+)"/.exec(source("src/middleware.ts"))?.[1]?.replace(/\\\\/g, "\\");
  const mw = new RegExp(`^${matcher}$`);
  check("the two worker routes are outside the session middleware, as every worker route; a person's own lead run routes and pages are not",
    ["/api/client-runs/auto/campaigns", "/api/client-runs/auto/push", "/api/companies/promote/auto/push"].every((x) => !mw.test(x)) &&
      ["/api/client-runs", "/api/client-runs/run-now", "/leads/runs"].every((x) => mw.test(x)), matcher);

  section("M4. The worker's push step: refused once (a line), then asks again, lists what was held, ends once every add is handled");
  await pool.query(`UPDATE client_run_steps SET links = '{}'::jsonb WHERE run_id = $1 AND step = 'push'`, [crun.id]);
  // The batch made above is the one this ask would make: it is taken back so the step's own ask makes it again.
  await pool.query(`DELETE FROM push_batches WHERE client_tag = $1 AND id <> $2::uuid`, [M, prior.id]);
  await pool.query(`UPDATE client_runs SET next_check_at = now() WHERE id = $1`, [crun.id]);
  const ctx = await ctxFor(createDemoTransport({}));
  // First the web app refuses, as the push route answers a client whose push is off.
  const offWhy = `The push into campaigns is off for ${M}, so nothing was pushed.`;
  webState.push = async () => ({ ok: false, status: 409, body: { error: offWhy }, why: offWhy });
  const asks = webState.pushes.length;
  await advanceClientRun(pool, crun.id, ctx);
  const refusedStep = (await stepsOf(crun.id)).push;
  const refusedLine = (await issuesOf(crun.id)).find((i) => i.code === "push_refused");
  check("a push the web app refused: the step keeps going, the add not handled, a line for you with its words, asked again by itself",
    webState.pushes.length === asks + 1 && refusedStep.status === "running" && !refusedStep.links?.push?.rounds && Boolean(refusedStep.links?.push_asked_at) &&
      refusedLine?.owner === "you" && refusedLine.state === "open" && refusedLine.auto_retry === true && refusedLine.message.includes(offWhy) &&
      (await one(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = $1`, [M])).n === 1, JSON.stringify([refusedStep.status, refusedStep.links, refusedLine?.message]));
  // Its next ask, past the 2 minutes between asks.
  await pool.query(`UPDATE client_run_steps SET links = links - 'push_asked_at' WHERE run_id = $1 AND step = 'push'`, [crun.id]);
  webState.push = async (runId) => {
    const r = await push.pushRunLeads(pool, { runId });
    return { ok: r.status === 200, status: r.status, body: r.body, why: r.body.error ?? null };
  };
  await advanceClientRun(pool, crun.id, ctx);
  const st = await stepsOf(crun.id);
  const iss = await issuesOf(crun.id);
  check("asked again, pushed, the refusal's line marked fixed, the held leads listed as needing you, the push step done",
    webState.pushes.includes(crun.id) && st.push.status === "done" && /2 new leads handed to the push in 1 push batch/.test(st.push.reason) &&
      iss.find((i) => i.code === "push_refused")?.state === "fixed" &&
      iss.some((i) => i.code === "push_held" && i.owner === "you" && i.count === 2 && i.samples.length >= 1), JSON.stringify([st.push.status, st.push.reason, iss.map((i) => i.code)]));
  check("the run's numbers count the push", st.push.counts.handed_over === 2 && st.push.counts.batches === 1 && st.push.counts.held === 2 && st.push.counts.dropped === 1, JSON.stringify(st.push.counts));
  webState.push = null;
  delete process.env.EMAILBISON_KEYS;
}

// ── N. The worker ───────────────────────────────────────────────────────────

async function partN() {
  section("N1. The lease: one worker at a time moves the runs");
  const a = randomUUID();
  const b = randomUUID();
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [LEASE_KEY]);
  const first = await takeLease(pool, a);
  const second = await takeLease(pool, b);
  const renew = await takeLease(pool, a);
  await pool.query(`UPDATE worker_locks SET locked_until = now() - interval '1 second' WHERE key = $1`, [LEASE_KEY]);
  const taken = await takeLease(pool, b);
  await releaseLease(pool, a);
  const stillB = (await one(`SELECT owner::text FROM worker_locks WHERE key = $1`, [LEASE_KEY]))?.owner;
  await releaseLease(pool, b);
  check("taken, refused to another, renewed by its owner, taken over once it lapses; only its owner gives it back",
    first === true && second === false && renew === true && taken === true && stillB === b && !(await one(`SELECT 1 FROM worker_locks WHERE key = $1`, [LEASE_KEY])));
  const quiet0 = await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1`, [LEASE_KEY]);
  await pool.query(`UPDATE client_runs SET next_check_at = now() + interval '1 hour' WHERE starts_with(client_tag, $1) AND status = ANY($2::text[])`, [PREFIX, ["queued", "running", "waiting", "finishing"]]);
  const idle = await advanceClientRuns(pool, { owner: a, web, engineMode: "demo", clientFor: demoClient(createDemoTransport({})), geo: async () => GEO });
  check("with no run due a look writes nothing, not even the lease", idle.leased === null && idle.due === 0 && quiet0.n === 0 &&
    (await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1`, [LEASE_KEY])).n === 0);
  const held = randomUUID();
  await takeLease(pool, held);
  await pool.query(`UPDATE client_runs SET next_check_at = now() WHERE client_tag = $1 AND status = ANY($2::text[])`, [K2, ["queued", "running", "waiting", "finishing"]]);
  const before = await runRow((await one(`SELECT id FROM client_runs WHERE client_tag = $1 ORDER BY created_at DESC LIMIT 1`, [K2])).id);
  const look = await advanceClientRuns(pool, { owner: randomUUID(), web, engineMode: "demo", clientFor: demoClient(createDemoTransport({})), geo: async () => GEO });
  const after = await runRow(before.id);
  await releaseLease(pool, held);
  check("a look while another worker holds the lease moves nothing", look.leased === false && look.moved === 0 && String(after.updated_at) === String(before.updated_at));

  section("N2. The Lead runs step in the enrichment worker");
  const ws = source("scripts/enrich-worker.mjs");
  check("its capability in the heartbeat; Run now refuses without it", /CAPABILITIES\.push\(CLIENT_RUNS_CAPABILITY\)/.test(ws) && CLIENT_RUNS_CAPABILITY === "client_runs" && /client_runs: \{ \.\.\.clientRunsState \}/.test(ws));
  check("a look every minute, not awaited, with a busy flag and a pool of its own",
    /if \(Date\.now\(\) - lastClientRuns > CLIENT_RUNS_LOOK_MS\) \{\s*lastClientRuns = Date\.now\(\);[\s\S]{0,120}if \(!clientRunsBusy\) clientRunsInFlight = clientRunsStep\(\);/.test(ws) &&
      /async function clientRunsStep\(\) \{\s*if \(clientRunsBusy\) return;\s*clientRunsBusy = true;/.test(ws) && /const clientRunsPool = new pg\.Pool\(/.test(ws));
  check("a stopping worker waits for the look in flight, then gives the lease back", /await clientRunsInFlight;\s*await releaseLease\(clientRunsPool, CLIENT_RUNS_OWNER\)/.test(ws));
  check("a database without 155 leaves it idle, said once", /CLIENT_RUNS_UNREADY = new Set\(\["42P01", "42703"\]\)/.test(ws));

  section("N3. The worker's look: a look that fails keeps the run's error and tries it again in 5 minutes; the next look moves it on");
  await addReceiver(NW, [IL("Galena")]);
  // Only this client's run is due.
  await pool.query(`UPDATE client_runs SET next_check_at = now() + interval '1 hour' WHERE starts_with(client_tag, $1) AND status = ANY($2::text[])`, [PREFIX, [...OPEN_STATUSES]]);
  const { run: nw } = await runNow(NW);
  const owner = randomUUID();
  const lookWith = (w) => ({ owner, web: w, engineMode: "demo", clientFor: demoClient(createDemoTransport({})), geo: async () => GEO, capabilities: WORKER_CAPS });
  const broken = {
    campaigns: async () => {
      throw new Error("crtest: the campaign check broke");
    },
    push: web.push,
  };
  const bad = await advanceClientRuns(pool, lookWith(broken));
  const nwBad = await one(`SELECT status, last_error, next_check_at > now() + interval '4 minutes' AS later FROM client_runs WHERE id = $1`, [nw.id]);
  check("a look that fails: counted as failed, the run keeps its error and is looked at again in 5 minutes, nothing started",
    bad.leased === true && bad.due === 1 && bad.moved === 0 && bad.failed === 1 && nwBad.status === "queued" && nwBad.last_error === "crtest: the campaign check broke" &&
      nwBad.later === true && same(await enginesOf(NW), { pulls: 0, companies: 0, people: 0 }), JSON.stringify({ bad, nwBad }));
  const early = await advanceClientRuns(pool, lookWith(web));
  check("... and not before then", early.leased === null && early.due === 0 && (await runRow(nw.id)).status === "queued", JSON.stringify(early));
  await pool.query(`UPDATE client_runs SET next_check_at = now() WHERE id = $1`, [nw.id]);
  const good = await advanceClientRuns(pool, lookWith(web));
  const nwGood = await runRow(nw.id);
  await releaseLease(pool, owner);
  check("the next look moves it on: its first step started, the error cleared, the lease given back",
    good.leased === true && good.due === 1 && good.moved === 1 && good.failed === 0 && nwGood.status === "running" && nwGood.last_error === null &&
      (await enginesOf(NW)).pulls === 1 && !(await one(`SELECT 1 FROM worker_locks WHERE key = $1`, [LEASE_KEY])), JSON.stringify(good));
  await cancelEngines(NW);
}

// ── R. Step 3: the routes and the pages ─────────────────────────────────────

const RN = tag("RN"); // Run now through the route, the list and one run
const RC = tag("RC"); // cancel
const RG = tag("RG"); // a look under way when the cancel lands
/** The statuses 155 allows: the runs' first, then the steps' (each CHECK (status IN (...)), in the file's order). */
const statuses155 = () =>
  [...source("supabase/migrations/155_client_runs.sql").matchAll(/CHECK \(status IN \(([^)]+)\)\)/g)].map((m) => [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort());

async function partR() {
  const T = LOADER.T;
  const list = (await LOADER.route("client-runs")).GET;
  const runNowRoute = (await LOADER.route("client-runs")).POST;
  const one1 = (await LOADER.route("client-runs/[id]")).GET;
  const cancelRoute = (await LOADER.route("client-runs/cancel")).POST;
  const words = await LOADER.srcModule("lib/client-runs/words.ts");
  await addReceiver(RN, [IL("Galva")]);
  await addReceiver(RC, [IL("Moline")]);
  await addReceiver(RG, [IL("Bushnell")]);
  await setCompanyPipeline({ tags: [...ON_LIST, H, H2, T1, J, K2, F, PV, RN, RC, RG] });
  await setSetting("people_pipeline", { tags: [H, H2, T1, J, K, K2, F, PV, P, RG] });
  T.worker = LOADER.heartbeat({ capabilities: [...WORKER_CAPS] });
  T.role = "manager";
  T.audits.length = 0;
  const runsOf = async (t) => (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = $1`, [t])).n;

  section("R1. Each route checks the caller itself: no session 401, a viewer 403");
  const calls = [
    () => LOADER.call(list, { query: { client: RN } }),
    () => LOADER.call(runNowRoute, { body: { tag: RN, mode: "preview" } }),
    () => LOADER.call(one1, { params: { id: randomUUID() } }),
    () => LOADER.call(cancelRoute, { body: { id: randomUUID() } }),
  ];
  const codes = [];
  for (const role of [null, "viewer"]) {
    T.role = role;
    for (const c of calls) codes.push((await c()).status);
  }
  T.role = "manager";
  check("401 for each without a session, 403 for each for a viewer, and nothing made", same(codes, [401, 401, 401, 401, 403, 403, 403, 403]) && (await runsOf(RN)) === 0, JSON.stringify(codes));

  section("R2. Run now: its refusals, a preview, the live run, a second click");
  const post = (body) => LOADER.call(runNowRoute, { body });
  const bad = [await post({}), await post({ tag: RN, mode: "demo" }), await post([RN]), await post({ tag: "not a tag!", mode: "live" })];
  check("a bad body: 400 each (no tag, a mode that is not preview or live, not an object, not a tag)",
    bad.every((r) => r.status === 400) && /mode must be preview or live/.test(bad[1].body.error), JSON.stringify(bad.map((r) => [r.status, r.body.error])));
  await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: false });
  const off = await post({ tag: RN, mode: "preview" });
  await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: true });
  T.worker = LOADER.heartbeat({ capabilities: ["company_runs", "pipeline_v2"] });
  const old = await post({ tag: RN, mode: "preview" });
  T.worker = LOADER.heartbeat({ online: false, capabilities: [...WORKER_CAPS] });
  const offline = await post({ tag: RN, mode: "preview" });
  T.worker = LOADER.heartbeat({ capabilities: [...WORKER_CAPS] });
  const nope = await post({ tag: tag("NOPE2"), mode: "preview" });
  check("lead runs off, the worker without lead runs or offline, not a client: refused with createClientRun's words and codes, nothing made",
    off.status === 409 && off.body.code === "runs_off" && off.body.error === "Lead runs are off, so nothing was started. An admin can switch them on in the settings." &&
      old.status === 409 && old.body.code === "worker_old" && offline.status === 409 && offline.body.code === "worker_offline" &&
      nope.status === 404 && nope.body.code === "not_client" && (await runsOf(RN)) === 0, JSON.stringify([off.body, old.body.code, offline.body.code, nope.status]));
  await setSetting("new_lead_batches", { usd_per_credit: null });
  const noPrice = await post({ tag: RN, mode: "live" });
  const pv = await post({ tag: RN, mode: "preview" });
  const pvAgain = await post({ tag: RN, mode: "live" });
  await setSetting("new_lead_batches", { usd_per_credit: 0.03 });
  check("no price per credit: a live run is refused with the reason, a preview still starts (201)",
    noPrice.status === 409 && noPrice.body.code === "no_price" && /price per credit isn't set/.test(noPrice.body.error) && pv.status === 201 && pv.body.created === true &&
      pv.body.run.mode === "preview" && pv.body.run.status === "queued" && pv.body.run.open === true, JSON.stringify([noPrice.body, pv.status]));
  check("... the run in the list's shape: its steps in the client's order, each named as the engine names it",
    same(pv.body.run.steps.map((x) => x.step), [...CLIENT_RUN_STEPS]) && pv.body.run.steps.every((x) => x.label === words.STEP_LABELS[x.step]) && pv.body.run.tag === RN,
    JSON.stringify(pv.body.run.steps.map((x) => x.label)));
  check("a live click while the preview is still being planned: 409 already_open with the preview, saying so, nothing made",
    pvAgain.status === 409 && pvAgain.body.code === "already_open" && pvAgain.body.run.id === pv.body.run.id && /preview .* is being planned/.test(pvAgain.body.error) && (await runsOf(RN)) === 1,
    JSON.stringify(pvAgain.body));
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  await advanceClientRun(pool, pv.body.run.id, await ctxFor(tx));
  const live = await post({ tag: RN, mode: "live" });
  const again = await post({ tag: RN, mode: "preview" });
  check("once the preview is planned: the live run starts (201), queued, with A4's money", live.status === 201 && live.body.run.mode === "live" && live.body.run.status === "queued" &&
    live.body.run.budget_credits === 333 && live.body.run.requested_by_name === null, JSON.stringify(live.body));
  check("a second click (even for a preview) gets 409 already_open with the run going, and makes nothing",
    again.status === 409 && again.body.code === "already_open" && again.body.run.id === live.body.run.id && again.body.run.mode === "live" &&
      /already has a lead run going/.test(again.body.error) && (await runsOf(RN)) === 2, JSON.stringify(again.body));
  const who = await one(`SELECT requested_by::text AS u, trigger FROM client_runs WHERE id = $1`, [live.body.run.id]);
  check("who clicked comes from the session, the trigger is Run now", who.u === T.userId && who.trigger === "run_now");
  check("an audit line for each run made, none for a refusal",
    T.audits.length === 2 && T.audits.every((a) => a.action === "client_run" && a.performedBy === T.userId) && T.audits[0].details.includes(pv.body.run.id) &&
      new RegExp(`^${RN}: live lead run queued with Run now \\(run ${live.body.run.id}\\)$`).test(T.audits[1].details), JSON.stringify(T.audits));

  section("R3. The list: the run going, then history; Run now's state in words");
  const l1 = await LOADER.call(list, { query: { client: RN } });
  check("one client's: its live run going, its planned preview in history, each with its steps",
    l1.status === 200 && l1.body.ready === true && l1.body.open.length === 1 && l1.body.open[0].id === live.body.run.id && l1.body.history.length === 1 &&
      l1.body.history[0].id === pv.body.run.id && l1.body.history[0].status === "done" && l1.body.history[0].open === false && l1.body.history[0].steps.length === CLIENT_RUN_STEPS.length,
    JSON.stringify({ open: l1.body.open?.map((r) => r.id), history: l1.body.history?.map((r) => [r.id, r.status]) }));
  const st = l1.body.state;
  check("the state: nothing in the way, the price and a run's credits, the worker with lead runs",
    same(st.blockers, []) && st.liveBlocker === null && st.enabled === true && st.runNow === true && st.anyStep === true && st.price.usdPerCredit === 0.03 && st.price.credits === 333 &&
      st.worker?.online === true && st.worker?.clientRuns === true, JSON.stringify(st));
  const all1 = await LOADER.call(list, { query: { limit: "0" } });
  const tags = all1.body.open.map((r) => r.tag);
  check("every client's: the runs going only (limit 0), one per client at most, this one among them",
    all1.status === 200 && all1.body.history.length === 0 && tags.includes(RN) && new Set(tags).size === tags.length && all1.body.open.every((r) => OPEN_STATUSES.includes(r.status)), JSON.stringify(tags));
  await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: false });
  await setSetting("new_lead_batches", { usd_per_credit: null });
  T.worker = LOADER.heartbeat({ capabilities: ["company_runs"] });
  const l2 = await LOADER.call(list, { query: { client: RN, limit: "1" } });
  await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: true });
  await setSetting("new_lead_batches", { usd_per_credit: 0.03 });
  T.worker = LOADER.heartbeat({ capabilities: [...WORKER_CAPS] });
  check("lead runs off, an old worker, no price: each said in plain words",
    same(l2.body.state.blockers, ["Lead runs are off: no run can start until they are switched on.", "The worker running now doesn't do lead runs yet. Deploy the latest worker."]) &&
      /price per credit isn't set/.test(l2.body.state.liveBlocker) && l2.body.state.price.credits === null, JSON.stringify(l2.body.state));
  const badList = [
    await LOADER.call(list, { query: { client: "not a tag!" } }),
    await LOADER.call(list, { query: { limit: "500" } }),
    await LOADER.call(list, { query: { limit: "2.5" } }),
    await LOADER.call(list, { query: { before: "yesterday-ish" } }),
  ];
  check("a bad client, limit or before: 400 each", badList.every((r) => r.status === 400), JSON.stringify(badList.map((r) => r.status)));

  section("R4. One run: everything its page shows");
  const pvView = await LOADER.call(one1, { params: { id: pv.body.run.id } });
  const pr = pvView.body.run;
  check("a preview: its checks, each step with its plan in the client's order, the money it would get",
    pvView.status === 200 && pr.mode === "preview" && pr.status === "done" && same(Object.keys(pr.checks ?? {}).sort(), ["balance", "campaigns", "price", "receive"]) &&
      pr.stepViews.map((x) => x.step).join() === CLIENT_RUN_STEPS.join() && pr.stepViews.every((x) => x.plan && x.label === words.STEP_LABELS[x.step]) &&
      pr.stepViews.find((x) => x.step === "people_aiark").plan.would === "start" && pr.budget?.ok === false && pr.engines.length === 0,
    JSON.stringify({ checks: pr.checks, budget: pr.budget, would: pr.stepViews?.map((x) => x.plan?.would) }));
  await advanceClientRun(pool, live.body.run.id, await ctxFor(tx));
  const liveView = (await LOADER.call(one1, { params: { id: live.body.run.id } })).body.run;
  const pa = liveView.stepViews.find((x) => x.step === "people_aiark");
  check("a live run after a look: its steps going with their engines, held credits, its budget and its lines",
    liveView.status === "running" && pa.status === "running" && pa.engine === "aiark_runs" && pa.engine_ids.length === 1 && liveView.held_credits > 0 &&
      liveView.budget?.ok === true && liveView.budget.credits === 333 && liveView.budget.steps?.people_aiark === 68 && liveView.checks === null &&
      liveView.issues.some((i) => i.code === "maps_not_connected" && i.owner === "you" && i.severity === "info" && i.state === "open"), JSON.stringify({ s: liveView.status, pa: pa?.status, held: liveView.held_credits }));
  // The worker keeps step keys in its texts; the page's answer names the steps by their labels.
  const storedNote = (await runRow(live.body.run.id)).note;
  const shown = [liveView.note, ...liveView.stepViews.flatMap((x) => [x.reason, x.plan?.reason, ...x.log.map((l) => l.text)]), ...liveView.issues.map((i) => i.message)];
  const ca = liveView.stepViews.find((x) => x.step === "companies_aiark");
  check("... its note and reasons as the worker keeps them, steps by key (\"Running: {people_aiark}, …\"), and on the page by their labels, no key left",
    storedNote.includes(stepRef("people_aiark")) && liveView.note === words.stepWords(storedNote) && liveView.note.includes(words.STEP_LABELS.people_aiark) &&
      shown.filter(Boolean).every((x) => !/\{[a-z_]+\}/.test(x)) && ca?.reason?.startsWith("Started the AI Ark company search: a company pull of up to "),
    JSON.stringify({ stored: storedNote, shown: liveView.note, ca: ca?.reason }));
  const eng = Object.fromEntries(liveView.engines.map((e) => [e.kind, e]));
  check("... the engine runs it started, each with its step: the AI Ark tab pull (with its table) and the company pull",
    eng.aiark_runs?.step === "people_aiark" && eng.aiark_runs.id === pa.engine_ids[0] && Boolean(eng.aiark_runs.table_id) && eng.aiark_runs.size > 0 &&
      eng.aiark_company_runs?.step === "companies_aiark" && eng.aiark_company_runs.status === "queued", JSON.stringify(liveView.engines));
  const r404 = await LOADER.call(one1, { params: { id: randomUUID() } });
  const r400 = await LOADER.call(one1, { params: { id: "not-a-run" } });
  check("no such run: 404; not a run id: 400", r404.status === 404 && r400.status === 400);
  await cancelEngines(RN);

  section("R5. Cancel: every engine stopped as its own tab stops it, the run closed, never reopened");
  const cancel = (id) => LOADER.call(cancelRoute, { body: { id } });
  const made = await post({ tag: RC, mode: "live" });
  const runId = made.body.run.id;
  await advanceClientRun(pool, runId, await ctxFor(tx));
  const before = await stepsOf(runId);
  const pull = await one(`SELECT * FROM aiark_runs WHERE client_tag = $1`, [RC]);
  const cpull = await one(`SELECT * FROM aiark_company_runs WHERE client_tag = $1`, [RC]);
  // What they spent so far, as if a slice or two had been worked.
  await pool.query(`UPDATE aiark_runs SET credits_used = 4.5, pulled = 3 WHERE id = $1`, [pull.id]);
  await pool.query(`UPDATE aiark_company_runs SET credits_used = 2.5 WHERE id = $1`, [cpull.id]);
  check("the run going: both searches started, the rest waiting their turn", before.people_aiark.status === "running" && before.companies_aiark.status === "running" &&
    before.push.status === "pending" && before.companies_linkedin.status === "pending" && pull?.status === "queued" && cpull?.status === "queued",
    JSON.stringify(Object.fromEntries(Object.values(before).map((x) => [x.step, x.status]))));
  T.audits.length = 0;
  const c1 = await cancel(runId);
  const after = await stepsOf(runId);
  const closed = await runRow(runId);
  const pullAfter = await one(`SELECT * FROM aiark_runs WHERE id = $1`, [pull.id]);
  const cAfter = await one(`SELECT * FROM aiark_company_runs WHERE id = $1`, [cpull.id]);
  check("200: the AI Ark tab pull and the company pull it started cancelled, as their own Cancel leaves them, and named",
    c1.status === 200 && c1.body.cancelled === true && same(c1.body.stopped, { pulls: [pull.id], companyPulls: [cpull.id], peopleRuns: [] }) &&
      pullAfter.status === "cancelled" && pullAfter.finished_at && cAfter.status === "cancelled" && cAfter.finished_at, JSON.stringify(c1.body));
  check("... their sources counted now, as those routes count them",
    (await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [pull.source_id]))?.received === 3, JSON.stringify(await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [pull.source_id])));
  check("the running steps end with what their engines spent; those not started are cancelled before they started; a skipped one stays skipped",
    after.people_aiark.status === "cancelled" && Number(after.people_aiark.credits_used) === 4.5 && /its search was told to stop/.test(after.people_aiark.reason) &&
      after.companies_aiark.status === "cancelled" && Number(after.companies_aiark.credits_used) === 2.5 && Object.values(after).every((x) => Number(x.credits_held) === 0) &&
      after.push.status === "cancelled" && /before it started/.test(after.push.reason) && after.companies_linkedin.status === "cancelled" &&
      after.people_linkedin.status === before.people_linkedin.status && after.companies_maps.status === "cancelled" && /deliveries after this are not counted/.test(after.companies_maps.reason) &&
      after.people_aiark.log.at(-1).text === after.people_aiark.reason, JSON.stringify(Object.fromEntries(Object.values(after).map((x) => [x.step, [x.status, x.reason]]))));
  check("the run: cancelled and closed, nothing held, what it spent, who cancelled it in its note; counted once more",
    closed.status === "cancelled" && closed.finished_at && Number(closed.held_credits) === 0 && Number(closed.used_credits) === 7 &&
      closed.note === "Cancelled by a manager. 7 AI Ark credits spent." && closed.stop_reason === "Cancelled by a manager" && closed.tallied_at >= closed.finished_at &&
      c1.body.run?.status === "cancelled" && c1.body.run.open === false, JSON.stringify({ s: closed.status, note: closed.note, used: closed.used_credits }));
  // A count the worker began before the cancel (it read the step as running) writes after it: the credits stay those the cancel recorded.
  await pool.query(`UPDATE aiark_runs SET credits_used = 6 WHERE id = $1`, [pull.id]);
  await tallyRun(pool, runId, { steps: Object.values(before) });
  const late = await stepsOf(runId);
  check("a count begun before the cancel never changes the credits the cancel recorded (only a step still running is written)",
    Number(late.people_aiark.credits_used) === 4.5 && late.people_aiark.status === "cancelled" && Number((await runRow(runId)).used_credits) === 7, JSON.stringify(late.people_aiark.credits_used));
  check("an audit line naming the run", T.audits.length === 1 && T.audits[0].action === "client_run_cancel" && T.audits[0].performedBy === T.userId &&
    T.audits[0].details === `${RC}: lead run ${runId} cancelled (2 searches told to stop)`, JSON.stringify(T.audits));
  const c2 = await cancel(runId);
  const c404 = await cancel(randomUUID());
  const c400 = await cancel("nope");
  check("a second cancel: 409, saying it is cancelled already; no such run 404; not an id 400",
    c2.status === 409 && c2.body.error === "That lead run is not going: it is cancelled already." && c404.status === 404 && c400.status === 400, JSON.stringify([c2.body, c404.status, c400.status]));
  const look = await advanceClientRun(pool, runId, await ctxFor(tx));
  check("the worker never moves it again, and starts nothing", look === null && (await runRow(runId)).status === "cancelled" &&
    same(await enginesOf(RC), { pulls: 1, companies: 1, people: 0 }) && (await stepsOf(runId)).push.status === "cancelled");
  const fresh = await post({ tag: RC, mode: "preview" });
  const cpv = await cancel(fresh.body.run?.id);
  check("a new run can start once it is closed; a preview cancelled before it was planned says so, and is never planned",
    fresh.status === 201 && cpv.status === 200 && (await runRow(fresh.body.run.id)).note === "Cancelled by a manager before the preview was planned. Nothing was started." &&
      (await advanceClientRun(pool, fresh.body.run.id, await ctxFor(tx))) === null && (await stepsOf(fresh.body.run.id)).people_aiark.status === "cancelled", JSON.stringify(cpv.body));
  const h1 = await LOADER.call(list, { query: { client: RC, limit: "1" } });
  const h2 = await LOADER.call(list, { query: { client: RC, limit: "1", before: h1.body.next } });
  check("history pages: newest first, one a page, the next page from `next`",
    h1.body.history.length === 1 && h1.body.history[0].id === fresh.body.run.id && Boolean(h1.body.next) && h2.body.history.length === 1 && h2.body.history[0].id === runId && h2.body.next === null,
    JSON.stringify([h1.body.history?.map((r) => r.id), h1.body.next, h2.body.history?.map((r) => r.id), h2.body.next]));

  section("R6. A look under way when the cancel lands never reopens the run");
  const { run: g } = await runNow(RG);
  await advanceClientRun(pool, g.id, await ctxFor(tx));
  // The cancel lands while the look counts the run (between its read of the run and its last write of the run's state).
  await pool.query(`CREATE OR REPLACE FUNCTION crtest_cancel_mid_look() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF NEW.run_id = '${g.id}'::uuid AND NEW.status = OLD.status THEN
        UPDATE client_runs SET status = 'cancelled', finished_at = now(), note = 'crtest: cancelled mid-look'
         WHERE id = NEW.run_id AND status IN ('queued', 'running', 'waiting', 'finishing');
      END IF;
      RETURN NEW;
    END $f$`);
  await pool.query(`DROP TRIGGER IF EXISTS crtest_cancel_mid_look ON client_run_steps`);
  await pool.query(`CREATE TRIGGER crtest_cancel_mid_look BEFORE UPDATE ON client_run_steps FOR EACH ROW EXECUTE FUNCTION crtest_cancel_mid_look()`);
  let mid;
  try {
    await pool.query(`UPDATE client_runs SET tallied_at = NULL, next_check_at = now() WHERE id = $1`, [g.id]);
    mid = await advanceClientRun(pool, g.id, await ctxFor(tx));
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS crtest_cancel_mid_look ON client_run_steps`);
    await pool.query(`DROP FUNCTION IF EXISTS crtest_cancel_mid_look()`);
  }
  const gAfter = await runRow(g.id);
  check("the look's own write of the run's state leaves it cancelled (only an open run is written)",
    gAfter.status === "cancelled" && gAfter.note === "crtest: cancelled mid-look" && mid?.status === "cancelled", JSON.stringify({ status: gAfter.status, note: gAfter.note }));
  await cancelEngines(RG);

  section("R7. The run page's words");
  const pl = words.stepLines("people_aiark", {
    pulls: 2, pulled: 10, with_email: 6, added: 4, already_in_database: 3, bought_before: 2, already_leads: 1, excluded_by_keyword: 1, wrong_size: 0,
    waiting_to_add: 2, adding: 0, add_failed: 1, no_email: 4, no_email_to_finders: 3, going: 0,
  });
  check("the AI Ark people search: found, already had (and why), left out by the rules, waiting, failed",
    same(pl.found, ["10 people pulled from AI Ark, 6 with an email (2 pulls).", "4 new leads added to the database.", "4 people had no email at AI Ark: 3 went to our email finders."]) &&
      same(pl.alreadyHad, ["3 people already in our database, so not bought (checked before each buy).", "2 people bought by an earlier pull, so not bought again.", "1 person was already a lead, so not added again."]) &&
      same(pl.notUsed, ["1 person left out by the client's exclusion keywords."]) && same(pl.waiting, ["2 people waiting to be added as leads."]) && same(pl.failed, ["1 person could not be added."]),
    JSON.stringify(pl));
  const cl = words.stepLines("companies_aiark", {
    parts: 2, pulled: 120, bought: 100, copied_free: 20, bought_before: 3, passing: 40, in_work: 5, errors: 2, going: 1,
    outcomes: { "Outside the client's area": 30, "Not worked yet": 5, "General inbox already in the database": 4, "Has a general email": 9, "A made-up outcome": 1 },
  });
  check("a company search: the parts, copies and repeats, each outcome in its group (one this page doesn't know under found)",
    cl.found[0] === "120 companies into the client's Companies table in 2 parts." && cl.alreadyHad.includes("20 companies bought by an earlier pull, copied free.") &&
      cl.alreadyHad.some((x) => /3 companies we had already were paid for again/.test(x)) && cl.notUsed.includes("Outside the client's area: 30 companies.") &&
      cl.alreadyHad.includes("General inbox already in the database: 4 companies.") && cl.found.includes("Has a general email: 9 companies.") && cl.found.includes("A made-up outcome: 1 company.") &&
      cl.waiting.includes("5 companies not worked yet.") && cl.waiting.includes("A part of the pull is still going.") && same(cl.failed, ["2 companies stopped with an error (shown on the Clay tab)."]),
    JSON.stringify(cl));
  const missing = [...COMPANY_OUTCOMES, ...LISTED_OUTCOMES_V2].filter((o) => !words.knownOutcome(o));
  check("every outcome the pipeline writes for a company has its group on the page", missing.length === 0, missing.join(", "));
  const pu = words.stepLines("push", { handed_over: 2, batches: 1, sent: 2, new_leads: 1, reused_leads: 1, held: 2, dropped: 1, waiting: 0, skipped: 3, held_at_cap: 1, failed: 0 });
  check("the push: into campaigns (new and reused), left out as already pushed, held back at the cap and otherwise",
    same(pu.campaigns, ["2 new leads handed to the push in 1 push batch.", "2 leads in the client's campaigns (1 new, 1 reused)."]) && same(pu.alreadyHad, ["1 lead already in one of the client's pushes, so left out."]) &&
      same(pu.failed, ["2 leads held back from the campaigns (see Needs attention).", "1 lead held at the campaign cap.", "2 leads skipped by the push."]), JSON.stringify(pu));
  const dm = words.stepLines("decision_makers", { companies: 5, looked: 20, picked: 5, bought: 4, with_email: 3, good_emails: 2, copied_free: 1, companies_held_already: 2, in_work: 1 });
  check("decision makers: searched, looked at, bought, good emails; copies and companies held already; still worked",
    same(dm.found, ["5 companies searched.", "20 people looked at, 5 picked to buy.", "4 people bought, 3 with an email.", "2 good emails found."]) &&
      same(dm.alreadyHad, ["1 person bought by an earlier run, copied free.", "2 companies skipped: someone usable is held there already."]) && same(dm.waiting, ["1 person still being worked (email checks and finders)."]), JSON.stringify(dm));
  const empty = words.stepLines("general_emails", {});
  check("nothing counted yet: nothing said", Object.values(empty).every((x) => x.length === 0) && Object.values(words.stepLines("companies_maps", null)).every((x) => x.length === 0));
  const plan = words.planLines("people_aiark", { would: "start", searches: 2, size: 50, most_credits: 66, budget: 68, filters_from: "cleaning", notes: ["A made-up note."] });
  check("a preview's plan in words", same(plan, [
    "Up to 50 people from 2 searches, bought one at a time after the database check.", "Uses the standard filters for cleaning clients.", "At most 66 credits of its 68 credits.", "A made-up note.",
  ]) && words.planLines("companies_aiark", { searches: 3, size: 2500, part_size: 1000, ledger_skips: null, most_credits: 320 })[0] === "Up to 2,500 companies from 3 searches in parts of 1,000.", JSON.stringify(plan));
  const { LINKEDIN_SHOWN } = await LOADER.srcModule("lib/linkedin/types.ts");
  check("every step's label is the screens' own (words.ts), the LinkedIn steps' from LINKEDIN_SHOWN; the worker names a step by its key",
    same(Object.keys(words.STEP_LABELS).sort(), [...CLIENT_RUN_STEPS].sort()) && words.STEP_LABELS.people_linkedin === `${LINKEDIN_SHOWN} people search` &&
      words.STEP_LABELS.companies_linkedin === `${LINKEDIN_SHOWN} company search` && stepRef("people_linkedin") === "{people_linkedin}" &&
      words.stepLabel("companies_maps") === "Google Maps places" && words.stepLabel("not_a_step") === "not_a_step");
  check("stepWords: each step key the worker wrote in its label; anything else in braces as it is; nothing stays nothing",
    words.stepWords(`Took 67 credits the ${stepRef("people_linkedin")} left unused.`) === `Took 67 credits the ${LINKEDIN_SHOWN} people search left unused.` &&
      words.stepWords("Running: {people_aiark}, {companies_linkedin}; waiting: {push}.") ===
        `Running: AI Ark people search, ${LINKEDIN_SHOWN} company search; waiting: Into the client's campaigns.` &&
      words.stepWords("{not_a_step} {constructor} {} {Push}") === "{not_a_step} {constructor} {} {Push}" && words.stepWords(null) === null);
  const [runStatuses, stepStatuses] = statuses155();
  check("every status 155 allows for a run and for a step has its words and its badge",
    runStatuses?.length === 9 && stepStatuses?.length === 9 && same(Object.keys(words.RUN_STATUS_LABEL).sort(), runStatuses) && same(Object.keys(words.STEP_STATUS_LABEL).sort(), stepStatuses) &&
      runStatuses.every((k) => words.RUN_STATUS_TONE[k] && words.RUN_STATUS_HINT[k]) && stepStatuses.every((k) => words.STEP_STATUS_TONE[k]), JSON.stringify([runStatuses, stepStatuses]));

  section("R8. The wiring: the nav, the buttons, the routes' checks, the middleware");
  const nav = source("src/components/layout/sidebar-nav.tsx");
  check("the nav lists Lead runs for managers and up", /\{ title: "Lead runs", href: "\/leads\/runs", icon: Workflow, minRole: "manager" as UserRole/.test(nav));
  const clients = source("src/app/(app)/clients/page.tsx");
  const companies = source("src/app/(app)/leads/companies/page.tsx");
  check("Run now on the client's row of the Clients page (managers and up) and on the Companies tab's card",
    /<RunNowButton tag=\{c\.tag\}/.test(clients) && /canRefresh && \(\s*<TableCell/.test(clients) && /<LeadRunsCard key=\{`runs-\$\{tag\}`\} tag=\{tag\} \/>/.test(companies) &&
      /<RunNowButton tag=\{tag\}/.test(source("src/components/client-runs/lead-runs-card.tsx")));
  const handlers = ["src/app/api/client-runs/route.ts", "src/app/api/client-runs/[id]/route.ts", "src/app/api/client-runs/cancel/route.ts"].flatMap((f) =>
    [...source(f).matchAll(/export async function (GET|POST)\([^)]*\)[^{]*\{\s*const auth = await requireRole\("([a-z]+)"\);\s*if \("error" in auth\) return auth\.error;/g)].map((m) => `${f.split("client-runs/")[1]}:${m[1]}:${m[2]}`)
  );
  check("each route handler checks the caller first, manager and up", same(handlers, ["route.ts:GET:manager", "route.ts:POST:manager", "[id]/route.ts:GET:manager", "cancel/route.ts:POST:manager"]), handlers.join(" "));
  const matcher = /"(\/\(\(\?![^"]+)"/.exec(source("src/middleware.ts"))?.[1]?.replace(/\\\\/g, "\\");
  const mw = new RegExp(`^${matcher}$`);
  const id = randomUUID();
  check("the pages and routes are under the session middleware (the worker's two are not)",
    ["/api/client-runs", "/api/client-runs/cancel", `/api/client-runs/${id}`, "/leads/runs", `/leads/runs/${id}`].every((x) => mw.test(x)) &&
      ["/api/client-runs/auto/push", "/api/client-runs/auto/campaigns"].every((x) => !mw.test(x)));
  check("the pages exist", ["src/app/(app)/leads/runs/page.tsx", "src/app/(app)/leads/runs/[id]/page.tsx"].every((f) => /^"use client";/.test(source(f))));

  section("R9. The run page's parts, rendered with these runs' own answers");
  const React = await import(pathToFileURL(require.resolve("react")).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(require.resolve("react-dom/server")).href);
  const parts = await LOADER.srcModule("components/client-runs/run-parts.tsx");
  const sections = await LOADER.srcModule("components/client-runs/run-sections.tsx");
  const html = (C, props) => renderToStaticMarkup(React.createElement(C, props));
  const esc = (x) => String(x).replace(/&/g, "&amp;").replace(/'/g, "&#x27;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const planned = html(parts.PreviewPlan, { run: pr });
  check("a preview: its checks, every step by name with what it would do",
    planned.includes("Before buying") && CLIENT_RUN_STEPS.every((x) => planned.includes(esc(words.STEP_LABELS[x]))) && planned.includes("Would start") && planned.includes(esc("AI Ark's price per credit")),
    planned.slice(0, 300));
  const cancelled = (await LOADER.call(one1, { params: { id: runId } })).body.run;
  const cards = cancelled.stepViews.map((x) => html(sections.StepCard, { run: cancelled, step: x, engines: cancelled.engines.filter((e) => e.step === x.step) })).join("");
  check("a cancelled run: each step's card, its reason, what its engine spent, and a link to the engine's own page",
    CLIENT_RUN_STEPS.every((x) => cards.includes(esc(words.STEP_LABELS[x]))) && cards.includes(esc(after.people_aiark.reason)) && cards.includes("4.5 credits spent of 68 credits") &&
      cards.includes(`AI Ark pull ${pull.id.slice(0, 8)}: cancelled`) && cards.includes(`href="/leads/clay?t=${pull.table_id}"`) && cards.includes(`href="/leads/ai-ark?client=${RC}&amp;section=pull-companies"`) &&
      cards.includes("What happened"), cards.slice(0, 300));
  const money = html(parts.MoneyLine, { run: cancelled });
  const issues = html(sections.Issues, { issues: liveView.issues, open: true });
  const totals = html(sections.RunTotals, { run: cancelled });
  check("its money, its needs-attention lines by who can fix them, what came out",
    money.includes("Budget 333 credits ($10.00 at $0.03 a credit)") && money.includes("Spent 7 credits ($0.21)") && issues.includes("For you") &&
      issues.includes(esc(liveView.issues.find((i) => i.code === "maps_not_connected").message)) && totals.includes("What came out"), JSON.stringify([money, issues.slice(0, 200)]));
  check("a list row's steps as dots, each named on hover", html(parts.StepsStrip, { steps: cancelled.steps }).split("<span title=").length - 1 === CLIENT_RUN_STEPS.length);

  section("R10. Cancel while decision makers are going: their people run stopped with its own cancel, the step ended with what it spent");
  // A run of P's whose decision makers are going: a people run it started over P's company the earlier run didn't look at.
  const pSettings = settingsFrom([
    { key: "people_pipeline", value: { enabled: true, tags: [P], auto_buy: false, ids_per_search: 50, pages_per_search: 5, tries_per_track: 1, max_people_per_run: 300, recheck_days: 90, skip_company_when_held: true, min_balance: 500 } },
    { key: "people_tracks", value: TRACKS_FIX },
  ]);
  const dmRun = await one(`INSERT INTO client_runs (client_tag, trigger, mode, status, requested_by, started_at) VALUES ($1, 'run_now', 'live', 'running', $2, now()) RETURNING *`, [P, USER]);
  const dmPeople = await inTx((c) => createPeopleRun(c, {
    tag: P, mode: "demo", settings: pSettings, ensureTables: testTables, clientRun: { id: dmRun.id, step: "decision_makers" }, budgetCredits: 60, onePerCompany: true, buyWithoutClick: true,
  }));
  const dmHold = peopleSpendCeiling(dmPeople);
  await pool.query(
    `INSERT INTO client_run_steps (run_id, step, position, lane, status, engine, engine_ids, budget_credits, credits_held, started_at)
     VALUES ($1, 'decision_makers', 6, 3, 'running', 'aiark_people_runs', $2::jsonb, 60, $3, now())`,
    [dmRun.id, JSON.stringify([dmPeople.id]), dmHold]
  );
  await pool.query(`UPDATE client_runs SET held_credits = $2 WHERE id = $1`, [dmRun.id, dmHold]);
  // What it spent so far, as if a few people had been bought.
  await pool.query(`UPDATE aiark_people_runs SET credits_used = 2 WHERE id = $1`, [dmPeople.id]);
  T.audits.length = 0;
  const cx = await cancel(dmRun.id);
  const dmPeopleAfter = await one(`SELECT status, finished_at FROM aiark_people_runs WHERE id = $1`, [dmPeople.id]);
  const dmStep = (await stepsOf(dmRun.id)).decision_makers;
  const dmClosed = await runRow(dmRun.id);
  check("200: the people run named and cancelled as its own Cancel leaves it",
    cx.status === 200 && same(cx.body.stopped, { pulls: [], companyPulls: [], peopleRuns: [dmPeople.id] }) && dmPeopleAfter.status === "cancelled" && Boolean(dmPeopleAfter.finished_at), JSON.stringify(cx.body));
  check("... the step cancelled with what its people run spent, nothing held; the run closed with it, its audit line counting one search",
    dmStep.status === "cancelled" && Number(dmStep.credits_used) === 2 && Number(dmStep.credits_held) === 0 && /its search was told to stop/.test(dmStep.reason) &&
      dmClosed.status === "cancelled" && Number(dmClosed.held_credits) === 0 && dmClosed.note === "Cancelled by a manager. 2 AI Ark credits spent." &&
      T.audits.length === 1 && T.audits[0].details === `${P}: lead run ${dmRun.id} cancelled (1 search told to stop)`, JSON.stringify({ step: [dmStep.status, dmStep.reason], note: dmClosed.note, audits: T.audits }));
  T.audits.length = 0;
}

// ── Run ─────────────────────────────────────────────────────────────────────

let originalSettings = null;

async function cleanup() {
  const runs = (await all(`SELECT id, source_id, registry_source_id FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]));
  await pool.query(`DELETE FROM aiark_companies WHERE run_id = ANY($1::uuid[])`, [runs.map((r) => r.id)]);
  await pool.query(`DELETE FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const pulls = (await all(`SELECT id FROM aiark_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  const peopleRuns = (await all(`SELECT id FROM aiark_people_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM aiark_people WHERE run_id = ANY($1::uuid[]) OR people_run_id = ANY($2::uuid[]) OR person_id = ANY($3::text[])`, [pulls, peopleRuns, [...createdPersons]]);
  await pool.query(`DELETE FROM upload_batches WHERE aiark_run_id = ANY($1::uuid[]) OR id = ANY($2::uuid[])`, [pulls, createdBatches]);
  await pool.query(`DELETE FROM aiark_runs WHERE id = ANY($1::uuid[])`, [pulls]);
  await pool.query(`DELETE FROM aiark_people_runs WHERE id = ANY($1::uuid[])`, [peopleRuns]);
  await pool.query(`DELETE FROM push_batches WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM leads WHERE id = ANY($1::uuid[])`, [createdLeads]);
  await pool.query(`DELETE FROM audit_logs WHERE details LIKE '%' || $1 || '%'`, [PREFIX]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [LEASE_KEY]);
  await pool.query(`DROP TRIGGER IF EXISTS crtest_fail_step_start ON client_run_steps`);
  await pool.query(`DROP FUNCTION IF EXISTS crtest_fail_step_start()`);
  await pool.query(`DROP TRIGGER IF EXISTS crtest_cancel_mid_look ON client_run_steps`);
  await pool.query(`DROP FUNCTION IF EXISTS crtest_cancel_mid_look()`);
  await pool.query(`DELETE FROM client_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const tables = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tables]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
  await pool.query(`DELETE FROM client_people_filters WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_linkedin_settings WHERE starts_with(client_tag, $1)`, [PREFIX]);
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
const busy = await one(
  `SELECT (SELECT count(*)::int FROM aiark_company_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1))
        + (SELECT count(*)::int FROM aiark_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1))
        + (SELECT count(*)::int FROM aiark_people_runs WHERE status IN ('queued', 'running', 'looked') AND NOT starts_with(client_tag, $1)) AS n`,
  [PREFIX]
);
if (busy.n) {
  console.error(`Refusing to run: ${busy.n} AI Ark pull(s), company pull(s) or people run(s) are queued or running in this database. Let them finish or cancel them first.`);
  await pool.end();
  process.exit(1);
}
const t0 = Date.now();
const SETTING_KEYS = [
  "company_pipeline", "linkedin_sources", "people_pipeline", "people_tracks", "promotion", CLIENT_RUNS_SETTING_KEY, "new_lead_batches", "campaign_cap", "aiark_clay_lists",
];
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
  partE();
  await engineSettings();
  await partF();
  await partG();
  await partH();
  await partJ();
  await partK();
  await partW();
  await partS();
  await partL();
  await partP();
  await partM();
  await partN();
  await partR();
  check("nothing tried to reach a network", refused === 0, `${refused} refused`);
} catch (e) {
  failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const leftover = await one(
    `SELECT (SELECT count(*)::int FROM client_tags WHERE starts_with(tag, $1)) AS clients,
            (SELECT count(*)::int FROM client_targeting WHERE starts_with(client_tag, $1)) AS rules,
            (SELECT count(*)::int FROM client_linkedin_settings WHERE starts_with(client_tag, $1)) AS clay_lists,
            (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, $1)) AS tables,
            (SELECT count(*)::int FROM aiark_company_runs WHERE starts_with(client_tag, $1)) AS pulls,
            (SELECT count(*)::int FROM client_runs WHERE starts_with(client_tag, $1)) AS client_runs,
            (SELECT count(*)::int FROM aiark_runs WHERE starts_with(client_tag, $1)) AS ai_ark_pulls,
            (SELECT count(*)::int FROM aiark_people_runs WHERE starts_with(client_tag, $1)) AS people_runs,
            (SELECT count(*)::int FROM push_batches WHERE starts_with(client_tag, $1)) AS push_batches,
            (SELECT count(*)::int FROM leads WHERE id = ANY($2::uuid[])) AS leads,
            (SELECT count(*)::int FROM upload_batches WHERE id = ANY($3::uuid[])) AS uploads,
            (SELECT count(*)::int FROM enrich_originals WHERE starts_with(variant, 'crtest')) AS originals`,
    [PREFIX, createdLeads, createdBatches]
  );
  const settingsBack = originalSettings
    ? (await all(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [SETTING_KEYS])).every((r) =>
        same(r.value, originalSettings.find((x) => x.key === r.key)?.value))
    : true;
  const clean = Object.values(leftover).every((n) => n === 0) && settingsBack;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...leftover, settingsBack })}`}`);
  console.log(`${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  for (const p of globalThis.__crPools ?? []) await p.end().catch(() => {});
  await pool.end();
  process.exit(failed || !clean ? 1 : 0);
}
