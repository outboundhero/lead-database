#!/usr/bin/env node
// Checks for client runs (P4, migrations 156 and 157): step 1, the record and
// the plumbing; step 2, the run engine; step 3, the routes and the pages;
// step 4's checks of what was not yet covered; and the two LinkedIn steps on
// Clay's own search (step 4 of the Clay work, migration 158: Find People and
// Find Companies from LinkedIn (Clay), engine clay_runs, on the Clay
// stand-in, scripts/lib/clay/demo.mjs). LOCAL DATABASE ONLY: it makes
// made-up clients (tags starting CRTEST_) with their rules, the made-up
// Clay originals as their own variant and made-up Clay lists (migration 147's
// client_linkedin_settings rows), demo AI Ark pulls, company pulls and
// people runs with their tables and rows, client runs, made-up leads under
// crtest.example with an upload batch and push batches, demo Clay pulls with
// their rows and registry, and removes all of it at the end (the demo Clay
// workspace's clay_quota row is put back as it was). The company_pipeline,
// linkedin_sources, people_pipeline, people_tracks (made-up phrases),
// promotion, client_runs, new_lead_batches, aiark_clay_lists and clay_search
// settings are changed for the checks and put back as they were. Run it under
// the shared local-database lock.
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-client-runs.mjs
//
// Migrations 156, 157 and 158 must be in the local database. It applies 161
// (twice: idempotent) and leaves it applied. Stop the enrichment worker
// first: it would race this script for the pulls.
//
// Nothing here reaches a network. AI Ark answers through the demo transport,
// Clay through its stand-in (createClayDemoTransport);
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
//      the LinkedIn refusal words exactly as the routes always answered them;
//      a manager's pull (161): its trigger, read on unless set false and never
//      the master switch (156's row has no such key), kept on by a save that
//      leaves the triggers out; the pull block (the default size, the sizes
//      offered, the split, run 2's wait) read, saved and refused; pullSizes
//      (rounded down, the rest on the largest Clay share, never a 0 share)
//   B. migrations 156 and 157: server-only tables (RLS on, nothing for anon or
//      authenticated), one open run per client, one scheduled run per client
//      per batch day and mode, one onboarding run per client and mode, steps
//      and issues, the column and its index, the settings row seeded off and
//      equal to settings.mjs's defaults but for 161's keys; migration 161
//      applied twice: the trigger check takes 'pull' (rebuilt from the live
//      list: a trigger added since is kept, a check of another shape stops
//      it), still refuses 'other', one open run per client whatever its
//      trigger; maps_runs and clay_company_asks server-only, maps_runs' checks
//      and its key
//   C. a company pull started the worker's way (startCompanyPull with no
//      versions and no count): each refusal with its code and nothing written;
//      a pull a client run starts keeps the run and every row it writes
//      carries it, its next part too; a pull no client run started stamps
//      nothing; a bad link starts nothing; people runs refuse a bad link
//   D. the wiring: the route starts its pulls through the shared start, the
//      tab's company filters are the start's (with the client's Clay lists
//      too, P3), no new module writes leads
//   E. no database: the batch day a run counts toward, the budget over the
//      paid steps (40/30/30, a share with no step passed on; the Clay steps
//      take none), each engine's size inside its credits, the web app's
//      address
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
//      good email (a company marked a duplicate during the run too: its
//      person counts by the row it was found under), sized by the budget,
//      buying with no Buy click; the decision makers' numbers read from
//      their people run
//   M. the push of a run's AI Ark leads (src/lib/client-runs/push.ts) through
//      its stand-in campaigns: one forced batch of the new leads, held and
//      dropped ones, never twice; the campaign room check; the two routes'
//      key; the worker's push step, refused once (a line), then to done
//   N. the worker: the lease, the Lead runs step and its capability; a look
//      that moves a due run on, and one that fails (kept, tried again)
//   X. the two Clay steps: a preview planned from Clay's own plan (no budget,
//      the Clay check recorded); a live run's Clay people pull, then its
//      company pull, in lane 3, started as the Clay tab starts them, holding
//      no AI Ark credits, every row stamped, their ends, the run's numbers and
//      note in Clay's results; Clay paused (they wait, a line for you, then
//      start once cleared); no room above Clay's reserve (they wait), and a
//      size cut to the room; a worker without the Clay searches or without
//      CLAY_API_KEY (needs our team); cancel with a Clay pull going (the Clay
//      tab's own cancel); decision makers after the AI Ark company pull,
//      never waiting for a Clay pull or its rows
//   U. a manager's pull (trigger 'pull', 161) on the stand-ins: every
//      refusal of the click in words with nothing written (the size, a
//      preview, the engines' mode, pulls off, not a client, churned or its
//      churn date near, the worker off or without client_runs_pull, nothing
//      would run, the plan moved); its plan (the split, each stage's
//      readiness, Clay's stages cut in order to the room above the reserve);
//      made with the master switch, every lead-run step and the price per
//      credit off, only its four steps, one open run per client either way;
//      end to end: both company searches side by side with nothing of A4
//      asked, Clay results left unused passed on, run 1 after both, run 2
//      after the first pass of the pull's own company rows, then the close
//      at the engines' end with per-pull counts; run 1's share 0 (run 2
//      alone), first_pass_hours with rows still in work (not asked); no run
//      2 after run 1 stopped at the reserve or on a switch, run 2 after an
//      error, none when no company is ready; cancel in each stage; a demo
//      pull's Clay gate in its own mode while the live workspace is paused;
//      the worker's capability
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
//   V. the one pull's routes (C2 stage 8): who may call them; GET /api/pull's
//      plan (the split, each stage, the engines' modes, AI Ark's brake and
//      credits, Clay's allowance, the receive block, why the button can't
//      start, the Maps pull not connected, the count's seam); POST /api/pull's
//      refusals through the route, the receive block named for the second
//      confirm, the click and its audit line, a second click; the pull end to
//      end on the stand-ins as the button row shows it (both company
//      searches, run 1, run 2's wait for the first pass, run 2, the close);
//      the history: the pull as one entry with its stages and its good emails
//      counted now, every kind merged newest first with its own actions, each
//      chip's group, 20 a page; the run page's words for a pull and the lead
//      runs' list by trigger; the Clay tab's one section (C2 stage 9) on those
//      answers: the split it shows is the click's, its rows, cost box and
//      confirm drawn from the plan, the click it sends (201, a second click
//      409, the plan moved 409 changed), the receive block named in its second
//      confirm and sent with the click (a block that came after the page read
//      the plan: 409 receive_block), an open pull as its button row draws it,
//      the history's pace and its Cancel through the history's own route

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
import { ensurePipelineTables, ensureTable } from "./lib/enrich/templates.mjs";
import { projectContact } from "./lib/enrich/project-contacts.mjs";
import {
  advanceClientRun, advanceClientRuns, aiarkPullSize, CLAY_ENGINE, CLIENT_RUNS_CAPABILITY, clientRunsWebConfig, companyChainBrake, companyPullSize, createClientRun,
  cycleDay, ENGINE_STEPS, isClayStep, LEASE_KEY, lookContext, OPEN_STATUSES, PAID_STEPS, PULL_CAPABILITY, releaseLease, STEP_LANES, stepBudgets, stepRef, takeLease,
} from "./lib/client-runs/advance.mjs";
import { clayEndCode, firstPassCounts, planPull, PULL_ENGINE_STEPS, PULL_STEPS, pullLinks, run2After, STAGE_STEP, STAGE_WORDS } from "./lib/client-runs/pull.mjs";
import { cancelClientRun } from "./lib/client-runs/cancel.mjs";
import { createClay } from "./lib/clay/client.mjs";
import { CLAY_DEMO_KEY, createClayDemoTransport, DEMO_WORKSPACE, demoCompanyName } from "./lib/clay/demo.mjs";
import { CLAY_LABELS } from "./lib/clay/labels.mjs";
import { clearClayPause, periodQuotaOf, recordClayPause, recordPeriodQuota } from "./lib/clay/quota.mjs";
import { advanceOneClayRun } from "./lib/clay/runs.mjs";
import { runTotals, tallyRun, tallyStep } from "./lib/client-runs/tally.mjs";
import { COMPANY_OUTCOMES, LISTED_OUTCOMES_V2 } from "./lib/enrich/company-template-v2.mjs";
import { linkedinChangedText, linkedinSwitchRefusal } from "./lib/aiark/linkedin-refusals.mjs";
import { companyPullFilters, companyPullPlan, enrichWorkerNow, startCompanyPull } from "./lib/aiark/start-company-pull.mjs";
import { CLIENT_RUN_FILTER_KEY, clientRunIdOf, clientRunLink, isClientRunId } from "./lib/client-runs/link.mjs";
import {
  BUDGET_GROUPS, CLAY_STEPS, CLIENT_RUN_STEPS, CLIENT_RUN_TRIGGERS, CLIENT_RUNS_DEFAULTS, CLIENT_RUNS_RANGES, CLIENT_RUNS_SETTING_KEY, cleanClientRuns,
  clientRunBudget, clientRunsFrom, LEAD_RUN_TRIGGERS, onBatchList, PULL_CLAY_STAGES, PULL_PRESETS_MAX, PULL_STAGES, pullSizes, readClientRunSettings,
  splitCredits, STEP_BUDGET_GROUP, SWITCHED_STEPS, triggerRefusal,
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
  check("the defaults: off, the lead runs' three triggers and every step off (a manager's pull on: 161), 40/30/30 with unused credits passed on, waves and prices not set",
    D.enabled === false && same(D.triggers, { run_now: false, scheduled: false, onboarding: false, pull: true }) && Object.values(D.steps).every((v) => v === false) &&
      same(D.budget_split, { people: 40, companies: 30, decision_makers: 30 }) && D.pass_unused === true && D.waves.runs_per_hour === null &&
      Object.values(D.vendor_prices).every((v) => v === null) && same(D.second_chance, { delays_minutes: [60, 360], recheck_minutes: 15 }) &&
      same(D.time_limits, { finishing_days: 5, maps_days: 3, onboarding_campaign_days: 7, placement_wait_hours: 3 }));
  check("a switch reads on only as true", clientRunsFrom({ enabled: "yes", triggers: { run_now: 1, scheduled: true }, steps: { push: "true", people_aiark: true } }).enabled === false &&
    same(clientRunsFrom({ triggers: { run_now: 1, scheduled: true } }).triggers, { run_now: false, scheduled: true, onboarding: false, pull: true }) &&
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
  check("the two LinkedIn steps are the Clay steps (a Clay pull of each kind): they draw on no share of the budget, since they spend Clay results, not AI Ark credits",
    same(CLAY_STEPS, { people_linkedin: "people", companies_linkedin: "companies" }) && Object.keys(CLAY_STEPS).every((s) => CLIENT_RUN_STEPS.includes(s) && !(s in STEP_BUDGET_GROUP)) &&
      isClayStep("people_linkedin") && isClayStep("companies_linkedin") && !isClayStep("people_aiark") && CLAY_ENGINE === "clay_runs");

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

/** 156's client_runs row exactly as the migration seeds it (production's row: no pull trigger, no pull block). */
const seed156 = () => JSON.parse(/\('client_runs', '([\s\S]*?)'::jsonb\)/.exec(source("supabase/migrations/156_client_runs.sql"))?.[1] ?? "null");

/** A manager's pull (161), no database: its trigger, its settings and the one size over its stages. */
function partPull() {
  section("A7. A manager's pull (161): its trigger reads on unless set false, and never reads the master switch (check issue 3)");
  const s156 = seed156();
  check("'pull' is a client-run trigger beside the lead runs' three",
    same([...CLIENT_RUN_TRIGGERS], ["run_now", "scheduled", "onboarding", "pull"]) && same([...LEAD_RUN_TRIGGERS], ["run_now", "scheduled", "onboarding"]));
  const r156 = clientRunsFrom(s156);
  check("156's row as seeded (no pull key, lead runs off, every step off): the pull trigger reads on, the lead runs' three off",
    Boolean(s156) && !("pull" in s156.triggers) && s156.enabled === false && Object.values(s156.steps).every((x) => x === false) &&
      same(r156.triggers, { run_now: false, scheduled: false, onboarding: false, pull: true }), JSON.stringify(r156.triggers));
  check("... so its trigger refuses no pull, while every lead-run trigger is refused (lead runs off)",
    triggerRefusal(r156, "pull") === null && LEAD_RUN_TRIGGERS.every((t) => triggerRefusal(r156, t)?.code === "runs_off"));
  const pullOf = (triggers) => clientRunsFrom({ enabled: false, triggers }).triggers.pull;
  check("only false switches it off: missing, true, or a value that is not a switch reads on",
    [undefined, null, "x", [], {}, { pull: true }, { pull: "false" }, { pull: 0 }, { pull: null }].every((t) => pullOf(t) === true) && pullOf({ pull: false }) === false);
  const off = clientRunsFrom({ enabled: true, triggers: { run_now: true, pull: false } });
  check("triggers.pull false refuses a pull in words, with the master switch on or off; Run now is untouched by it",
    same(triggerRefusal(off, "pull"), {
      code: "trigger_off", reason: "Pulls are off, so nothing was started. An admin can switch them on in the pipeline settings (Settings on the Companies tab, under Pulls).",
    }) &&
      triggerRefusal(clientRunsFrom({ enabled: false, triggers: { pull: false } }), "pull")?.code === "trigger_off" && triggerRefusal(off, "run_now") === null);
  check("the master switch on with Run now off refuses Run now and no pull",
    triggerRefusal(clientRunsFrom({ enabled: true }), "pull") === null && triggerRefusal(clientRunsFrom({ enabled: true }), "run_now")?.code === "trigger_off");
  check("a settings object made before 161 (no pull trigger in it) refuses no pull; an unknown trigger still throws",
    triggerRefusal({ ...r156, triggers: { run_now: false, scheduled: false, onboarding: false } }, "pull") === null && threw(() => triggerRefusal(r156, "other")) instanceof Error);
  const keep = cleanClientRuns({ enabled: true, steps: { companies_aiark: true } }, { previous: s156 });
  check("a sheet save that leaves the triggers out keeps pull on (156's row has no pull key)",
    keep.error === null && same(keep.value.triggers, { run_now: false, scheduled: false, onboarding: false, pull: true }), JSON.stringify(keep));
  const was = { ...s156, triggers: { ...s156.triggers, pull: false } };
  check("... and off when it was switched off; a save of another trigger merges key by key",
    cleanClientRuns({ enabled: true }, { previous: was }).value?.triggers.pull === false &&
      same(cleanClientRuns({ triggers: { run_now: true } }, { previous: s156 }).value?.triggers, { run_now: true, scheduled: false, onboarding: false, pull: true }) &&
      same(cleanClientRuns({ triggers: { run_now: true } }, { previous: was }).value?.triggers, { run_now: true, scheduled: false, onboarding: false, pull: false }));
  check("a pull switched off and on again by a save; refused when not on or off",
    cleanClientRuns({ triggers: { pull: false } }, { previous: s156 }).value?.triggers.pull === false &&
      cleanClientRuns({ triggers: { pull: true } }, { previous: was }).value?.triggers.pull === true &&
      /Lead runs: triggers must each be on or off \(pull\)/.test(cleanClientRuns({ triggers: { pull: "off" } }).error ?? ""));

  section("A8. The pull block (161): the default size, the sizes offered, the split over its stages, run 2's wait; read, saved, refused");
  const P = JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS.pull));
  check("the defaults: 500; 100, 250, 500, 1,000 and 2,500 offered; 20/20/30/30 for AI Ark companies, Clay companies, run 1 and run 2; 6 hours",
    same(P, { size: 500, presets: [100, 250, 500, 1000, 2500], split: { aiark_companies: 20, clay_companies: 20, run1: 30, run2: 30 }, first_pass_hours: 6 }) &&
      same([...PULL_STAGES], ["aiark_companies", "clay_companies", "run1", "run2"]) && same([...PULL_CLAY_STAGES], ["clay_companies", "run1", "run2"]) &&
      same(CLIENT_RUNS_RANGES.pull_size, { min: 1, max: 50_000 }) && same(CLIENT_RUNS_RANGES.first_pass_hours, { min: 1, max: 48 }) && PULL_PRESETS_MAX === 8);
  check("nothing stored, or the row as 156 seeds it: the defaults", same(clientRunsFrom(null).pull, P) && same(r156.pull, P) && same(clientRunsFrom({ pull: "on" }).pull, P));
  const split4 = (a, b, c, d) => ({ aiark_companies: a, clay_companies: b, run1: c, run2: d });
  const bads = [
    { size: 0 }, { size: 50_001 }, { size: 2.5 }, { size: "500" }, { size: null },
    { presets: [] }, { presets: [250, 100] }, { presets: [100, 100] }, { presets: [0, 100] }, { presets: [100, 50_001] }, { presets: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
    { presets: [100, 250.5] }, { presets: "100" },
    { split: split4(20, 20, 30, 31) }, { split: { aiark_companies: 20, clay_companies: 20, run1: 60 } }, { split: split4(-10, 40, 40, 30) }, { split: split4(20.5, 19.5, 30, 30) },
    { split: [20, 20, 30, 30] }, { split: split4(0, 0, 0, 0) },
    { first_pass_hours: 0 }, { first_pass_hours: 49 }, { first_pass_hours: 1.5 },
  ];
  const misread = bads.filter((b) => !same(clientRunsFrom({ pull: b }).pull, P));
  check("a value out of range, of the wrong type or not adding up reads as its default", misread.length === 0, JSON.stringify(misread));
  check("... field by field: one bad field leaves the others as stored",
    same(clientRunsFrom({ pull: { size: 0, first_pass_hours: 12, split: split4(10, 30, 30, 30) } }).pull, { ...P, first_pass_hours: 12, split: split4(10, 30, 30, 30) }));
  const top = clientRunsFrom({ pull: { size: 50_000, presets: [1, 2, 3, 4, 5, 6, 7, 50_000], split: split4(100, 0, 0, 0), first_pass_hours: 48 } }).pull;
  const low = clientRunsFrom({ pull: { size: 1, presets: [1], split: split4(0, 0, 0, 100), first_pass_hours: 1 } }).pull;
  check("the bounds themselves are kept, and a share of 0",
    top.size === 50_000 && top.presets.length === 8 && same(top.split, split4(100, 0, 0, 0)) && top.first_pass_hours === 48 &&
      low.size === 1 && same(low.presets, [1]) && same(low.split, split4(0, 0, 0, 100)) && low.first_pass_hours === 1);
  const stored = cleanClientRuns({ pull: { size: 1_000, presets: [100, 1_000], split: split4(10, 30, 30, 30), first_pass_hours: 12 } }).value;
  const onlySize = cleanClientRuns({ pull: { size: 750 } }, { previous: stored });
  check("a save changes only what it names in the pull block; the rest is kept as stored",
    onlySize.error === null && same(onlySize.value.pull, { size: 750, presets: [100, 1_000], split: split4(10, 30, 30, 30), first_pass_hours: 12 }), JSON.stringify(onlySize));
  check("a save that leaves the pull block out keeps it; an empty save keeps the defaults",
    same(cleanClientRuns({ enabled: true }, { previous: stored }).value?.pull, stored.pull) && same(cleanClientRuns({}).value?.pull, P));
  const badSave = cleanClientRuns({ pull: { size: 0, presets: [500, 100], split: split4(50, 50, 50, 0), first_pass_hours: 72 } }, { previous: stored });
  check("a bad save is refused, each field with its words, nothing replaced",
    badSave.value === null && badSave.errors.length === 4 &&
      [
        "Pulls: the default size must be a whole number from 1 to 50,000.",
        "Pulls: the sizes offered must be 1 to 8 whole numbers from 1 to 50,000, each larger than the one before.",
        "Pulls: the split must be whole per cents for AI Ark companies, Clay companies, run 1 and run 2, adding up to 100.",
        "Pulls: the most hours run 2 waits for the companies' first pass must be a whole number from 1 to 48.",
      ].every((w) => badSave.errors.includes(w)), JSON.stringify(badSave.errors));
  check("... and a pull block that is not a set of values",
    /^Pulls: must be the default size, the sizes offered, the split and the hours run 2 waits\./.test(cleanClientRuns({ pull: 500 }).error ?? "") && cleanClientRuns({ pull: [500] }).value === null);

  section("A9. pullSizes: the one size over the stages (pure; the Pull card and the engine share it)");
  const D4 = split4(20, 20, 30, 30);
  const sz = (n, s = D4) => pullSizes(n, s);
  check("500 with the default split: 100 / 100 / 150 / 150; 670: 134 / 134 / 201 / 201",
    same(sz(500), split4(100, 100, 150, 150)) && same(sz(670), split4(134, 134, 201, 201)) && same(pullSizes(500, CLIENT_RUNS_DEFAULTS.pull.split), sz(500)));
  check("each share rounded down, the rest on the largest Clay share, run 2 on a tie: 7 gives 1 / 1 / 2 / 3, 1 gives 0 / 0 / 0 / 1",
    same(sz(7), split4(1, 1, 2, 3)) && same(sz(1), split4(0, 0, 0, 1)));
  check("never on a share of 0 (check issue 10): run 2 at 0% stays 0, the rest goes to run 1",
    same(sz(7, split4(20, 20, 60, 0)), split4(1, 1, 5, 0)) && same(sz(3, split4(25, 25, 50, 0)), split4(0, 0, 3, 0)) && same(sz(1, split4(20, 20, 60, 0)), split4(0, 0, 1, 0)));
  check("... on Clay's companies when theirs is the largest Clay share, and never on AI Ark, however large its share",
    same(sz(7, split4(30, 30, 20, 20)), split4(2, 3, 1, 1)) && same(sz(9, split4(70, 10, 10, 10)), split4(6, 0, 0, 3)));
  check("only AI Ark, or only run 2: the whole size there",
    same(sz(7, split4(100, 0, 0, 0)), split4(7, 0, 0, 0)) && same(sz(7, split4(0, 0, 0, 100)), split4(0, 0, 0, 7)));
  const splits = [D4, split4(20, 20, 60, 0), split4(33, 33, 34, 0), split4(0, 33, 33, 34), split4(1, 0, 99, 0), split4(13, 29, 0, 58), split4(97, 1, 1, 1), split4(100, 0, 0, 0)];
  const sizes = [...Array.from({ length: 300 }, (_, i) => i + 1), ...Array.from({ length: 200 }, (_, i) => i * 249 + 7), 49_999, 50_000];
  const wrong = [];
  for (const s of splits) {
    for (const n of sizes) {
      const o = sz(n, s);
      const sum = PULL_STAGES.reduce((a, k) => a + o[k], 0);
      const ok = sum === n && PULL_STAGES.every((k) => Number.isInteger(o[k]) && o[k] >= 0 && (s[k] > 0 || o[k] === 0)) &&
        o.aiark_companies === Math.floor((n * s.aiark_companies) / 100);
      if (!ok && wrong.length < 3) wrong.push({ n, s, o });
    }
  }
  check("every size tried from 1 to 50,000 over eight splits: the stages add up to the size, a 0 share gets nothing, AI Ark exactly its share rounded down",
    wrong.length === 0, JSON.stringify(wrong));
  check("a size that isn't a whole number from 1 to 50,000 splits into nothing; a split that isn't valid reads as the default",
    [0, -5, 2.5, 50_001, "500", null, undefined, NaN].every((n) => same(pullSizes(n, D4), split4(0, 0, 0, 0))) &&
      same(pullSizes(500, split4(50, 50, 50, 50)), sz(500)) && same(pullSizes(500, null), sz(500)));
}

// ── B. Migrations 156 and 157 ───────────────────────────────────────────────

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
  check("157: the index on (client_run_id, run_status), only the rows a client run wrote, valid",
    idx?.indisvalid === true && idx.indisready === true && /\(client_run_id, run_status\) WHERE \(client_run_id IS NOT NULL\)/.test(idx.def), JSON.stringify(idx));

  section("B2. The settings row: seeded off, as settings.mjs's defaults (but for 161's keys, which 161 doesn't seed)");
  const stored = await one(`SELECT value FROM enrich_settings WHERE key = $1`, [CLIENT_RUNS_SETTING_KEY]);
  const seed = /\('client_runs', '([\s\S]*?)'::jsonb\)/.exec(source("supabase/migrations/156_client_runs.sql"))?.[1];
  // 161's keys (check issue 3): the pull trigger and the pull block, read as their defaults while the row lacks them.
  const lead = JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS));
  delete lead.pull;
  delete lead.triggers.pull;
  check("156's seed is exactly CLIENT_RUNS_DEFAULTS less 161's keys (the pull trigger and the pull block)", Boolean(seed) && same(JSON.parse(seed), lead), seed);
  check("the stored row reads as the defaults (161's keys as theirs)", Boolean(stored) && same(clientRunsFrom(stored.value), JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS))),
    JSON.stringify(stored?.value));
  const steps156 = /step\s+text NOT NULL CHECK \(step IN \(([^)]*)\)\)/.exec(source("supabase/migrations/156_client_runs.sql"))?.[1];
  check("156's steps are settings.mjs's, in the same order", (steps156 ?? "").replace(/[\s']/g, "") === CLIENT_RUN_STEPS.join(","), steps156);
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

// ── B5. Migration 161 ───────────────────────────────────────────────────────

const M161 = "supabase/migrations/161_pull_trigger_clay_company_asks.sql";

async function partB161() {
  section("B5. 161 applied twice: client_runs takes the trigger 'pull'; two new server-only tables");
  const file = source(M161);
  const TRIGGER_CHECK = String.raw`\(trigger = ANY \(ARRAY\[`;
  const trig = async (db = pool) =>
    (await db.query(
      `SELECT c.oid::text AS oid, c.conname, pg_get_constraintdef(c.oid) AS d FROM pg_constraint c
        WHERE c.conrelid = 'public.client_runs'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) ~ $1`,
      [TRIGGER_CHECK]
    )).rows;
  const valuesOf = (def) => [...def.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const [before] = await trig();
  await pool.query(file);
  const first = await trig();
  await pool.query(file);
  const second = await trig();
  check("applied: one trigger check, taking every trigger it took before and 'pull'",
    first.length === 1 && valuesOf(first[0].d).includes("pull") && valuesOf(before?.d ?? "").every((t) => valuesOf(first[0].d).includes(t)) &&
      ["run_now", "scheduled", "onboarding"].every((t) => valuesOf(first[0].d).includes(t)), JSON.stringify({ before, first }));
  check("... applied again it changes nothing: the check is not rebuilt (same constraint, same definition)",
    second.length === 1 && second[0].oid === first[0].oid && second[0].d === first[0].d, JSON.stringify(second));
  const tables = ["clay_company_asks", "maps_runs"];
  const open = await one(
    `SELECT bool_and(c.relrowsecurity) AS rls,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid IN (SELECT to_regclass('public.' || x) FROM unnest($1::text[]) x)) AS policies,
            bool_or(has_table_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS t,
            bool_or(has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')) AS col,
            count(DISTINCT c.oid)::int AS n
       FROM pg_class c, unnest(ARRAY['anon', 'authenticated']) r
      WHERE c.oid IN (SELECT to_regclass('public.' || x) FROM unnest($1::text[]) x)`,
    [tables]
  );
  check("clay_company_asks and maps_runs: RLS on, no policy, nothing for anon or authenticated",
    open?.n === 2 && open.rls === true && open.policies === 0 && open.t === false && open.col === false, JSON.stringify(open));
  const seqs = await one(
    `SELECT count(*)::int AS n FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.deptype IN ('a', 'i')
      WHERE c.relkind = 'S' AND d.refobjid IN (SELECT to_regclass('public.' || x) FROM unnest($1::text[]) x)`,
    [tables]
  );
  check("... no sequence to open (natural keys and a uuid); 161 revokes any they ever own", seqs?.n === 0 && /REVOKE ALL ON SEQUENCE %s FROM anon, authenticated/.test(file));
  check("161 is one transaction with its timeouts, ending in a check of the end state, and seeds no setting",
    /\nBEGIN;\n(?:--[^\n]*\n)*SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '60s';/.test(file) && /-- ── The end state, or nothing/.test(file) &&
      /\nCOMMIT;\n/.test(file) && !/INSERT INTO enrich_settings/i.test(file) && !/UPDATE enrich_settings/i.test(file));

  section("B6. The trigger 'pull' in use, and maps_runs' rules (rolled back)");
  const P1 = tag("P161");
  await rolledBack(async (c) => {
    const r = {};
    const run = (trigger, status = "done") =>
      codeOf(c, `INSERT INTO client_runs (client_tag, trigger, mode, status, finished_at) VALUES ($1, $2, 'live', $3, CASE WHEN $3 IN ('queued', 'running', 'waiting', 'finishing') THEN NULL ELSE now() END)`,
        [P1, trigger, status]);
    r.pull = await run("pull");
    r.other = await run("other");
    r.pullOpen = await run("pull", "queued");
    r.runNowOpen = await run("run_now", "running");
    r.secondPull = await run("pull", "waiting");
    check("a client run with the trigger 'pull' is taken, 'other' still refused; one open run per client, whatever its trigger",
      r.pull === null && r.other === "23514" && r.pullOpen === null && r.runNowOpen === "23505" && r.secondPull === "23505", JSON.stringify(r));

    const m = {};
    const ins = (cols, vals, params = []) => codeOf(c, `INSERT INTO maps_runs (${cols}) VALUES (${vals})`, params);
    const rid = randomUUID();
    m.start = await ins("request_id, client_tag, source, requested_by", "$1, $2, 'aiark_tab', $3", [rid, P1, randomUUID()]);
    const row = (await c.query(`SELECT status, run_id, counts, last_answer FROM maps_runs WHERE request_id = $1`, [rid])).rows[0];
    m.sameRequest = await ins("request_id, client_tag, source", "$1, $2, 'aiark_tab'", [rid, P1]);
    m.noKey = await ins("client_tag, source", "$1, 'lead_run'", [P1]);
    m.preparing = await ins("client_tag, source, status, run_id, counts, last_answer",
      `$1, 'lead_run', 'preparing', 'cr161-run-1', '{"searches": 12}', '{"status": "preparing"}'`, [P1]);
    m.sameRun = await ins("client_tag, source, status, run_id", "$1, 'aiark_tab', 'done', 'cr161-run-1'", [P1]);
    m.refused = await ins("client_tag, source, status, last_answer", `$1, 'aiark_tab', 'refused', '{"code": "run_open"}'`, [P1]);
    m.statusNoRun = await ins("client_tag, source, status", "$1, 'aiark_tab', 'scraping'", [P1]);
    m.badStatus = await ins("client_tag, source, status, run_id", "$1, 'aiark_tab', 'paused', 'cr161-run-2'", [P1]);
    m.badSource = await ins("client_tag, source", "$1, 'sheet'", [P1]);
    m.badRunId = await ins("client_tag, source, status, run_id", "$1, 'aiark_tab', 'scraping', 'a/b'", [P1]);
    m.lowerTag = await ins("client_tag, source", "lower($1), 'aiark_tab'", [P1]);
    m.longTag = await ins("client_tag, source", "$1, 'aiark_tab'", [`${PREFIX}${"X".repeat(41 - PREFIX.length)}`]);
    m.tag40 = await ins("client_tag, source", "$1, 'aiark_tab'", [`${PREFIX}${"X".repeat(40 - PREFIX.length)}`]);
    m.badAnswer = await ins("client_tag, source, last_answer", `$1, 'aiark_tab', '["x"]'`, [P1]);
    m.badCounts = await ins("client_tag, source, counts", `$1, 'aiark_tab', '"x"'`, [P1]);
    check("maps_runs: keyed by the request id it makes (one per click: sent again, refused), starting with no run, counts {} and no answer yet",
      m.start === null && m.sameRequest === "23505" && m.noKey === null && row?.status === "starting" && row.run_id === null && same(row.counts, {}) && row.last_answer === null,
      JSON.stringify({ m, row }));
    check("... the scraper's run once it answers, never two rows for one run; refused with no run; the scraper's statuses need its run",
      m.preparing === null && m.sameRun === "23505" && m.refused === null && m.statusNoRun === "23514", JSON.stringify(m));
    check("... refused: a status or a source out of the lists, a run id that could break a path, a tag not as client_tags holds it or over 40, an answer or counts that aren't objects",
      m.badStatus === "23514" && m.badSource === "23514" && m.badRunId === "23514" && m.lowerTag === "23514" && m.longTag === "23514" && m.tag40 === null &&
        m.badAnswer === "23514" && m.badCounts === "23514", JSON.stringify(m));
    const key = (await c.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'public.maps_runs'::regclass AND contype = 'p'`)).rows[0]?.d;
    const trg = (await c.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid IN ('public.maps_runs'::regclass, 'public.clay_company_asks'::regclass) AND tgname LIKE 'trg_%_updated_at'`)).rows[0].n;
    check("... its key is request_id; both tables keep updated_at", key === "PRIMARY KEY (request_id)" && trg === 2, JSON.stringify({ key, trg }));
  });
  check("... every one of these rows rolled back",
    (await one(`SELECT (SELECT count(*)::int FROM maps_runs WHERE starts_with(client_tag, $1)) + (SELECT count(*)::int FROM client_runs WHERE starts_with(client_tag, $1)) AS n`, [PREFIX])).n === 0);

  section("B7. The trigger check is rebuilt from the live list (rolled back)");
  const i = file.indexOf("-- ── client_runs trigger 'pull'");
  const j = file.indexOf("-- ── The companies run 2 has asked Clay about", i + 1);
  const block = i >= 0 && j > i ? file.slice(i, j) : "";
  check("161's trigger block found", block.includes("DO $$") && block.includes("END $$;"));
  const failure = async (p) => {
    try {
      await p;
      return null;
    } catch (e) {
      return e;
    }
  };
  const con = second[0]?.conname;
  const d = await pool.connect();
  try {
    await d.query("BEGIN");
    await d.query("SET LOCAL lock_timeout = '5s'");
    // A trigger production gained since 156, and no 'pull' yet (a check left NOT VALID too): the block keeps the one and adds the other.
    const now = valuesOf(second[0].d).filter((t) => t !== "pull");
    await d.query(`ALTER TABLE client_runs DROP CONSTRAINT ${con}`);
    await d.query(`ALTER TABLE client_runs ADD CONSTRAINT ${con} CHECK (trigger IN (${[...now, "zz_crtest_trigger"].map((t) => `'${t}'`).join(", ")})) NOT VALID`);
    await d.query(block);
    const [after] = await trig(d);
    check("a trigger added to the live check since 156 is kept, and 'pull' added",
      Boolean(after) && valuesOf(after.d).includes("zz_crtest_trigger") && valuesOf(after.d).includes("pull") && now.every((t) => valuesOf(after.d).includes(t)) && !/NOT VALID/.test(after.d),
      after?.d);
    await d.query("SAVEPOINT shape");
    await d.query(`ALTER TABLE client_runs DROP CONSTRAINT ${con}`);
    await d.query(`ALTER TABLE client_runs ADD CONSTRAINT ${con} CHECK (trigger IN ('run_now', 'scheduled', 'onboarding') AND trigger <> 'zz_crtest') NOT VALID`);
    const odd = await failure(d.query(block));
    check("... a trigger check of another shape (more than a list) stops 161", /is not "one of a list", so it is left alone/.test(odd?.message ?? ""), odd?.message);
    await d.query("ROLLBACK TO SAVEPOINT shape");
    await d.query("SAVEPOINT shape2");
    await d.query(`ALTER TABLE client_runs DROP CONSTRAINT ${con}`);
    await d.query(`ALTER TABLE client_runs ADD CONSTRAINT ${con} CHECK (trigger <> '') NOT VALID`);
    const none = await failure(d.query(block));
    check("... and so does one it can't find as a list", /should have one trigger check, it has 0/.test(none?.message ?? ""), none?.message);
    await d.query("ROLLBACK TO SAVEPOINT shape2");
  } finally {
    await d.query("ROLLBACK").catch(() => {});
    d.release();
  }
  const back = await trig();
  check("... all of it rolled back: the check as 161 left it", back.length === 1 && back[0].oid === second[0].oid && back[0].d === second[0].d, JSON.stringify(back));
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
  check("each share to its one AI Ark step (the Clay steps take none); every credit placed, what the rounding leaves to the biggest share",
    same(b, { people_aiark: 1335, companies_aiark: 999, decision_makers: 999 }) && sum(b) === 3333, JSON.stringify(b));
  check("the Clay steps switched on change nothing: they are no paid step",
    same(stepBudgets(3333, split, { ...all, people_linkedin: true, companies_linkedin: true }), b));
  check("a share with no step on passes to the next share; with unused credits kept, it is left unused",
    same(stepBudgets(3333, split, { ...all, people_aiark: false }), { people_aiark: 0, companies_aiark: 2334, decision_makers: 999 }) &&
      same(stepBudgets(3333, split, { ...all, people_aiark: false }, false), { people_aiark: 0, companies_aiark: 999, decision_makers: 999 }) &&
      sum(stepBudgets(3333, split, { ...all, decision_makers: false })) === 3333 - 999);
  check("the steps a budget covers are the AI Ark ones; the steps that start an engine add the two Clay steps, in the client's order",
    PAID_STEPS.join() === "people_aiark,companies_aiark,decision_makers" &&
      ENGINE_STEPS.join() === "people_aiark,people_linkedin,companies_aiark,companies_linkedin,decision_makers");
  check("the lanes: decision makers after the AI Ark company pull (lane 2), the two Clay pulls in lane 3, the lane check's 1 to 4 kept",
    STEP_LANES.companies_aiark === 2 && STEP_LANES.decision_makers === 2 && STEP_LANES.people_linkedin === 3 && STEP_LANES.companies_linkedin === 3 &&
      STEP_LANES.people_aiark === 1 && STEP_LANES.push === 1 && STEP_LANES.companies_maps === 4 && Object.values(STEP_LANES).every((l) => l === null || (l >= 1 && l <= 4)));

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
const WORKER_RUNS = { online: true, capabilities: ["company_runs", "pipeline_v2", "company_parts", "people_runs", "clay_search", CLIENT_RUNS_CAPABILITY] };
const WORKER_CAPS = WORKER_RUNS.capabilities;
/** The worker's Clay part of its heartbeat, as the look reads it (info.clay): demo Clay pulls (CLAY_DEMO=1), no key, no workspace read. */
const CLAY_DEMO_INFO = Object.freeze({ key: false, demo: true, workspace: null });
/** What the stand-in web app answers the campaign check (a function of the tag), and the pushes it was asked for. */
const webState = { campaigns: () => ({ ok: true, code: "ok", reason: null, room: 40_000 }), pushes: [], push: null };
const web = {
  campaigns: async (t) => ({ ok: true, status: 200, body: { tag: t, ...webState.campaigns(t) }, why: null }),
  push: async (id) => {
    webState.pushes.push(id);
    return webState.push ? webState.push(id) : { ok: true, status: 200, body: { pushed: 0 }, why: null };
  },
};
const ctxFor = (tx, over = {}) =>
  lookContext(pool, { engineMode: "demo", clientFor: demoClient(tx), web, geo: async () => GEO, capabilities: WORKER_CAPS, clayInfo: async () => CLAY_DEMO_INFO, recheckS: 60, ...over });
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

/**
 * The switches the run engine's checks work with: everything on for the made-up clients, LinkedIn (AI Ark data) and
 * the Clay searches off (part X switches Clay on for its own clients), $10 a run at $0.03 a credit.
 */
async function engineSettings() {
  await setCompanyPipeline({ enabled: true, tags: [...ON_LIST, H, H2, T1, J, K2, F, PV], max_pull_size: 1000, min_balance: 500 });
  await setLinkedin({ enabled: false, tags: [] });
  await setSetting("clay_search", { enabled: false, tags: [] });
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
  check("the paid steps' credits: 40/30/30 of 333, each share to its AI Ark step; none for the Clay steps (they spend Clay results) or the rest",
    same(bud, { people_aiark: 135, people_linkedin: null, companies_aiark: 99, companies_linkedin: null, companies_maps: null, decision_makers: 99, general_emails: null, push: null }), JSON.stringify(bud));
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
  check("the AI Ark people search: its searches, the size its credits pay for, the most it could spend (inside its 135 credits)",
    pa.would === "start" && pa.budget === 135 && pa.size === aiarkPullSize(135, pa.searches) && pa.most_credits === brakeFor(pa.size, pa.searches) && pa.most_credits <= 135, JSON.stringify(pa));
  const ca = st.companies_aiark.plan;
  check("the AI Ark company search: its size in parts, the most it could spend; the don't-pay-twice skips not known yet",
    ca.would === "start" && ca.size === companyPullSize(99, ca.searches, 1000) && ca.most_credits === companyChainBrake(ca.size, ca.searches, 1000) && ca.ledger_skips === null, JSON.stringify(ca));
  check("the Clay searches off: the two Clay steps would be skipped, in the Clay tab's own words",
    st.people_linkedin.plan.would === "skip" && st.people_linkedin.plan.reason === "Skipped: Clay searches are off, so nothing was started. An admin can switch them on in the settings." &&
      st.companies_linkedin.plan.would === "skip" && /Clay searches are off/.test(st.companies_linkedin.plan.reason), JSON.stringify(st.people_linkedin.plan));
  check("decision makers after the AI Ark company search, in the client's order; Maps watched; the push after the people search",
    st.decision_makers.plan.would === "start" && /facility or office manager, then operations/.test(st.decision_makers.plan.order) &&
      st.decision_makers.plan.after === "the AI Ark company search and its first pass" && st.companies_maps.plan.would === "watch" && st.push.plan.would === "start");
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
  check("... sized so its brake is what is held, inside the step's 135 credits",
    Number(st.people_aiark.credits_held) === brakeFor(pull.size_requested, pull.requests.length) && Number(st.people_aiark.credits_held) <= 135 &&
      pull.size_requested === aiarkPullSize(135, pull.requests.length) && st.people_aiark.size_requested === pull.size_requested);
  check("lane 2: a company pull with the run and step in its filters, held inside the step's 99 credits",
    st.companies_aiark.status === "running" && same(st.companies_aiark.engine_ids, [cpull?.id]) && same(cpull.filters.client_run, { id: run.id, step: "companies_aiark" }) &&
      Number(st.companies_aiark.credits_held) === companyChainBrake(cpull.size_requested, cpull.requests.length, 1000) && Number(st.companies_aiark.credits_held) <= 99);
  check("lane 3: the Clay searches off, so the Clay people pull is skipped; it held no credits, so none pass on, and the Clay company pull waits its turn",
    st.people_linkedin.status === "skipped" && /Clay searches are off/.test(st.people_linkedin.reason) && st.people_linkedin.budget_credits === null &&
      st.companies_linkedin.status === "pending" && st.companies_linkedin.budget_credits === null && !Object.values(st).some((x) => (x.log ?? []).some((l) => /left unused/.test(l.text))));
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
  check("decision makers wait their turn behind the AI Ark company search in lane 2; the Clay company pull (the Clay searches off) is skipped in lane 3",
    st.decision_makers.status === "pending" && st.push.status === "pending" && st.companies_linkedin.status === "skipped" && /Clay searches are off/.test(st.companies_linkedin.reason));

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
  check("every credit the two AI Ark searches left unused passed on to decision makers (the Clay steps had none to pass)",
    st.companies_linkedin.status === "skipped" &&
      Number(st.decision_makers.budget_credits) === 99 + Math.floor(99 - caUsed) + Math.floor(135 - paUsed), JSON.stringify({ dm: st.decision_makers.budget_credits, paUsed, caUsed }));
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
  // C6 stage 10: inboxes found at the run's company, listed under another row (their company's own row), still count; one
  // found at the other company, listed under the run's row, does not.
  const [g4, g5, g6] = [await inboxRow(4), await inboxRow(5), await inboxRow(6)];
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, moved_from, table_id, client_tag, kind, email, verdict, usable, outcome)
     VALUES ($1, $5, $4, $6, $7, 'general', $8, 'approved', true, 'Approved email'),
            ($2, $4, $5, $6, $7, 'general', $9, 'approved', true, 'Approved email'),
            ($3, $5, $4, $6, $7, 'general', $10, 'rejected', false, 'Rejected by Reoon')`,
    [g4, g5, g6, rows[0].id, other.id, inbox, H, `team@h1.${TEST_HOST}`, `desk@other.${TEST_HOST}`, `sales@h1.${TEST_HOST}`]
  );
  const geMoved = await tallyStep(pool, hRun, { step: "general_emails", engine_ids: [] });
  check("... by the row each was found under: two found at the run's company and listed under its company's own row count; one listed under the run's row but found elsewhere does not",
    same(geMoved, { found: 4, usable: 2 }), JSON.stringify(geMoved));
  await pool.query(`DELETE FROM enrich_contacts WHERE row_id = ANY($1::bigint[])`, [[g4, g5, g6]]);
  check("... the run's totals add them up: Maps' new rows to its companies, usable inboxes to its good emails, rows already in the table to what we already had",
    same(runTotals([{ step: "companies_aiark", counts: { pulled: 10, copied_free: 2, credits: 3 } }, { step: "companies_maps", counts: maps }, { step: "general_emails", counts: ge }]),
      { credits: 3, clay_results: 0, people_pulled: 0, leads_added: 0, companies: 15, people_bought: 0, clay_people: 0, good_emails: 1, pushed: 0, held: 0, already_had: 4 }));
  check("... and a run's Clay steps: their results read and possibly used, their new companies and people, what the client had already; no AI Ark credits",
    same(runTotals([
      { step: "people_linkedin", counts: { clay: true, results: 30, lost_results: 5, written: 12, already_held: 4, seen_before: 2, good_emails: 3 } },
      { step: "companies_linkedin", counts: { clay: true, results: 20, lost_results: 0, written: 15, already_held: 5, seen_before: 0 } },
    ]), { credits: 0, clay_results: 55, people_pulled: 0, leads_added: 0, companies: 15, people_bought: 0, clay_people: 12, good_emails: 3, pushed: 0, held: 0, already_had: 11 }));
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
  check("... its 99 credits passed to the next paid step still to start; the people search started",
    logged(sc, "Took 99 credits the {companies_aiark} left unused.") && sc.people_aiark.status === "running" && (await enginesOf(WC)).pulls === 1);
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
    Number(r1.used_credits) === 5 && Number(r1.held_credits) === 0 && logged(st, "Took 133 credits the {people_aiark} left unused.") &&
      logged(st, "Took 96 credits the {companies_aiark} left unused."), JSON.stringify({ used: r1.used_credits, held: r1.held_credits }));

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

// ── X. The two Clay steps ───────────────────────────────────────────────────

const XR = tag("XR"); // a live run of the two Clay steps, on the stand-in
const XP = tag("XP"); // a preview; Clay paused; no room above the reserve
const XW = tag("XW"); // a worker without the Clay searches, or without CLAY_API_KEY
const XC = tag("XC"); // cancel while a Clay pull is going
const XD = tag("XD"); // decision makers don't wait for a Clay pull or its rows
const X_TAGS = [XR, XP, XW, XC, XD];
/** The lead runs' steps with only the two Clay steps on. */
const ONLY_CLAY = Object.freeze({ ...Object.fromEntries(SWITCHED_STEPS.map((s) => [s, false])), people_linkedin: true, companies_linkedin: true });
const ALL_STEPS = Object.freeze(Object.fromEntries(SWITCHED_STEPS.map((s) => [s, true])));

/** A stand-in Clay (nothing leaves the machine) and the client the Clay engine is handed for it. */
function clayRig(opts = {}) {
  const transport = createClayDemoTransport({ latencyMs: 0, ...opts });
  const client = createClay({ key: CLAY_DEMO_KEY, transport, rps: 5, wait: fastWait });
  return { transport, client, clientFor: () => ({ client }) };
}
/** A client's own places and Clay lists for both searches (client_linkedin_settings), made up. */
async function addClayLists(t, city) {
  const places = JSON.stringify([{ country: "US", state: "IL", city }]);
  const people = {
    titles: ["Facilities Manager", "Office Manager", "Owner"], title_mode: "SMART", exclude_titles: ["intern"], seniority: [], departments: [],
    employee_bands: [{ start: 1, end: 200 }], employee_size_unknown: false, industries: ["facilities services"], exclude_industries: [], people_per_company: 3,
    not_sent: [], renamed: [],
  };
  const companies = {
    titles: [], title_mode: "SMART", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 1, end: 200 }], employee_size_unknown: false,
    industries: ["facilities services"], exclude_industries: ["real estate"], people_per_company: null, not_sent: [], renamed: [],
  };
  for (const [kind, lists] of [["people", people], ["companies", companies]]) {
    await pool.query(
      `INSERT INTO client_linkedin_settings (client_tag, kind, include_locations, exclude_locations, exclude_keywords, source, clay_filters)
       VALUES ($1, $2, $3, '[]', $4, 'manual', $5)`,
      [t, kind, places, ["crtest-made-up-keyword"], JSON.stringify(lists)]
    );
  }
}
/** Works the client's Clay pulls until none is queued or running (each slice due at once). */
async function driveClay(t, clientFor, limit = 80) {
  for (let i = 0; i < limit; i++) {
    const open = await one(`SELECT id FROM clay_runs WHERE client_tag = $1 AND status IN ('queued', 'running') ORDER BY created_at LIMIT 1`, [t]);
    if (!open) return all(`SELECT * FROM clay_runs WHERE client_tag = $1 ORDER BY created_at`, [t]);
    await pool.query(`UPDATE clay_runs SET next_try_at = now() WHERE id = $1`, [open.id]);
    await advanceOneClayRun({ pool, clientFor, log: quiet });
  }
  throw new Error(`${t}'s Clay pulls did not finish`);
}
/** One slice of the client's open Clay pull. */
async function clayOneSlice(t, clientFor) {
  await pool.query(`UPDATE clay_runs SET next_try_at = now() WHERE client_tag = $1 AND status IN ('queued', 'running')`, [t]);
  return advanceOneClayRun({ pool, clientFor, log: quiet });
}
const clayPullsOf = async (t) => (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE client_tag = $1`, [t])).n;
/** Ends every Clay pull of a client still going, so later slices never pick it up. */
const cancelClayPulls = (t) =>
  pool.query(`UPDATE clay_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now()), claim_token = NULL WHERE client_tag = $1 AND status IN ('queued', 'running')`, [t]);
/** The demo Clay workspace's allowance and pause (clay_quota), forgotten: as if never read. */
const forgetDemoQuota = () => pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1 AND demo`, [DEMO_WORKSPACE.id]);

async function partX() {
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  const cf = demoClient(tx);
  const rig = clayRig();
  const words = await LOADER.srcModule("lib/client-runs/words.ts");
  for (const [t, city] of [[XR, "Galesburg"], [XP, "Macomb"], [XW, "Peoria"], [XC, "Pekin"], [XD, "Freeport"]]) {
    await addReceiver(t, [IL(city)]);
    await addClayLists(t, city);
  }
  await addToList("company_pipeline", X_TAGS);
  await addToList("people_pipeline", X_TAGS);
  await setSetting("clay_search", { enabled: true, tags: X_TAGS, run_sizes: { people: 30, companies: 30 }, page_size: 100, reserve_pct: 15 });
  await setSetting(CLIENT_RUNS_SETTING_KEY, { steps: ONLY_CLAY });
  await forgetDemoQuota();
  try {
    section("X1. A preview plans the Clay steps from Clay's own plan: the Clay size, no budget, no AI Ark credits, the Clay check recorded");
    const { run: pv } = await runNow(XP, "preview");
    const out = await advanceClientRun(pool, pv.id, await ctxFor(tx));
    const sp = await stepsOf(pv.id);
    const pp = sp.people_linkedin.plan;
    check("both Clay steps would start: their queries, the Clay setting's size (30), the room not read yet, the client's own Clay lists; no budget, no AI Ark credits",
      ["people_linkedin", "companies_linkedin"].every((k) => {
        const p = sp[k].plan;
        return p.would === "start" && p.queries >= 1 && p.size === 30 && p.run_size === 30 && p.room === null && p.lists_from === "clay" && !("budget" in p) && !("most_credits" in p) && !("sizes" in p);
      }) && pp.people_per_company === 3, JSON.stringify(sp.people_linkedin.plan));
    check("its run-level checks hold Clay's (no pause, room above the reserve), and nothing was started", out.totals.preview.checks.clay?.ok === true && (await clayPullsOf(XP)) === 0,
      JSON.stringify(out.totals.preview.checks));
    check("its plan in plain words",
      same(words.planLines("people_linkedin", pp), [
        `Up to 30 results from Clay's search, ${pp.queries === 1 ? "1 query" : `${pp.queries} queries`}: people in the client's places, by role.`,
        "Clay's search results left are not read yet: the pull's first page asks for 25 to learn them.",
        "Uses the client's own Clay search lists.",
        "At most 3 people a company.",
        "Spends Clay search results, no AI Ark credits.",
        ...(pp.notes ?? []),
      ]), JSON.stringify(words.planLines("people_linkedin", pp)));

    section("X2. A live run's Clay steps: Find People from LinkedIn (Clay), then Find Companies from LinkedIn (Clay), in lane 3, started as the Clay tab starts them");
    const { run } = await runNow(XR);
    let st = await stepsOf(run.id);
    check("Run now: the Clay steps get no share of the budget, each in lane 3; the AI Ark steps switched off are skipped",
      st.people_linkedin.lane === 3 && st.companies_linkedin.lane === 3 && st.people_linkedin.budget_credits === null && st.companies_linkedin.budget_credits === null &&
        st.people_linkedin.status === "pending" && st.people_aiark.status === "skipped" && st.decision_makers.status === "skipped");
    await advanceClientRun(pool, run.id, await ctxFor(tx));
    st = await stepsOf(run.id);
    const pull = await one(`SELECT * FROM clay_runs WHERE client_tag = $1 AND kind = 'people'`, [XR]);
    check("the people pull starts: a demo Clay pull of the Clay setting's size, the run and step in its filters, the step running on clay_runs with nothing held",
      st.people_linkedin.status === "running" && st.people_linkedin.engine === CLAY_ENGINE && same(st.people_linkedin.engine_ids, [pull?.id]) && pull.mode === "demo" &&
        pull.size_requested === 30 && same(pull.filters.client_run, { id: run.id, step: "people_linkedin" }) && Number(st.people_linkedin.credits_held) === 0 &&
        Number(st.people_linkedin.size_requested) === 30 && /^Started the \{people_linkedin\}: a Clay pull of up to 30 results from /.test(st.people_linkedin.reason) &&
        /no AI Ark credits\.$/.test(st.people_linkedin.reason), JSON.stringify([st.people_linkedin.status, st.people_linkedin.reason]));
    check("the company pull waits its turn behind it in lane 3; no AI Ark engine, no credits held; general emails watched (its people get company rows)",
      st.companies_linkedin.status === "pending" && same(await enginesOf(XR), { pulls: 0, companies: 0, people: 0 }) && Number((await runRow(run.id)).held_credits) === 0 &&
        st.general_emails.status === "running");
    const pulls1 = await driveClay(XR, rig.clientFor);
    const pDone = pulls1.find((x) => x.id === pull.id);
    const pRows = await all(
      `SELECT r.client_run_id::text AS cr, t.template, r.run_status FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id WHERE r.source_id = ANY($1::uuid[])`,
      [[pDone.source_id, pDone.company_source_id].filter(Boolean)]
    );
    check("the pull read Clay to its size on the stand-in; every row it wrote (held people, and the company rows built from their jobs) carries the run",
      pDone.status === "done" && pDone.fetched === 30 && pDone.written > 0 && pRows.length > 0 && pRows.every((x) => x.cr === run.id) &&
        pRows.some((x) => x.template === "people_v1" && x.run_status === "held") && pRows.some((x) => x.template === "companies_v2"),
      JSON.stringify({ s: pDone.status, f: pDone.fetched, w: pDone.written, rows: pRows.length, err: pDone.last_error }));
    await dueNow(run.id);
    await advanceClientRun(pool, run.id, await ctxFor(tx));
    st = await stepsOf(run.id);
    const cpull = await one(`SELECT * FROM clay_runs WHERE client_tag = $1 AND kind = 'companies'`, [XR]);
    check("the people pull done: its step done with no AI Ark credits, its counts Clay's; then the company pull starts in its turn",
      st.people_linkedin.status === "done" && Number(st.people_linkedin.credits_used) === 0 && st.people_linkedin.counts.clay === true && st.people_linkedin.counts.results === 30 &&
        st.people_linkedin.counts.written === pDone.written && st.companies_linkedin.status === "running" && same(st.companies_linkedin.engine_ids, [cpull?.id]) &&
        cpull.size_requested === 30 && same(cpull.filters.client_run, { id: run.id, step: "companies_linkedin" }), JSON.stringify(st.people_linkedin.counts));
    check("... the people pull's counts in plain words: Clay's results, the new people with their company rows, what is held for the people release",
      words.stepLines("people_linkedin", st.people_linkedin.counts).found[0] === "30 results read from Clay's search, each counted against the Clay workspace's search results." &&
        words.stepLines("people_linkedin", st.people_linkedin.counts).waiting.some((l) => /held until the people release queues them/.test(l)),
      JSON.stringify(words.stepLines("people_linkedin", st.people_linkedin.counts)));
    const pulls2 = await driveClay(XR, rig.clientFor);
    const cDone = pulls2.find((x) => x.id === cpull.id);
    await dueNow(run.id);
    let r = await advanceClientRun(pool, run.id, await ctxFor(tx));
    st = await stepsOf(run.id);
    check("both Clay steps ended: the run is finishing while their rows are worked (company rows queued, People rows held for the people release)",
      cDone.status === "done" && st.companies_linkedin.status === "done" && r.status === "finishing" && /^Finishing: /.test(r.note), `${r.status}: ${r.note}`);
    // Their rows worked, as the worker and the people release leave them.
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE client_run_id = $1`, [run.id]);
    await dueNow(run.id);
    r = await advanceClientRun(pool, run.id, await ctxFor(tx));
    const used = pDone.fetched + pDone.lost_results + cDone.fetched + cDone.lost_results;
    check("then it closes done: its numbers count Clay's results, its new people and companies, and no AI Ark credits; its note says so",
      r.status === "done" && r.totals.clay_results === used && used === 60 && r.totals.clay_people === pDone.written && r.totals.companies === cDone.written && r.totals.credits === 0 &&
        r.note.endsWith(`. 60 Clay search results used. 0 AI Ark credits spent.`), JSON.stringify({ note: r.note, totals: r.totals }));
    const c = await pool.connect();
    let view;
    try {
      view = await (await LOADER.srcModule("lib/client-runs/server.ts")).runView(c, run.id);
    } finally {
      c.release();
    }
    const sections = await LOADER.srcModule("components/client-runs/run-sections.tsx");
    const pe = view.engines.find((e) => e.id === pull.id);
    const ce = view.engines.find((e) => e.id === cpull.id);
    check("the run page lists its two Clay pulls with their steps, results read and new rows, each linking to the Clay tab's panel of its kind",
      view.engines.filter((e) => e.kind === "clay_runs").length === 2 && pe?.step === "people_linkedin" && ce?.step === "companies_linkedin" &&
        sections.engineLink(XR, pe).href === `/leads/clay?client=${XR}&clay=people` && sections.engineLink(XR, ce).href === `/leads/clay?client=${XR}&clay=companies` &&
        sections.engineText(pe) === `Clay pull ${pull.id.slice(0, 8)}: done, 30 of 30 results read, ${pDone.written} new rows` &&
        view.stepViews.find((x) => x.step === "people_linkedin")?.label === "Find People from LinkedIn (Clay)", JSON.stringify(view.engines));

    section("X3. Clay paused after a 402: the Clay steps wait with a line saying who clears it, nothing asked of Clay; cleared, they start by themselves");
    await recordClayPause(pool, { workspaceId: DEMO_WORKSPACE.id, demo: true, message: "Your workspace has no data credits left (a made-up 402)." });
    const { run: xp } = await runNow(XP);
    await advanceClientRun(pool, xp.id, await ctxFor(tx));
    let s3 = await stepsOf(xp.id);
    let i3 = await issuesOf(xp.id);
    check("paused until a person clears it: the people pull waits (clay_paused) with Clay's words, a line for you linking to the Clay tab; no Clay pull made",
      s3.people_linkedin.status === "waiting" && s3.people_linkedin.reason_code === "clay_paused" && /made-up 402/.test(s3.people_linkedin.reason) &&
        i3.some((i) => i.code === "clay_paused" && i.owner === "you" && i.state === "open" && i.fix_link === "/leads/clay" && i.auto_retry === true) && (await clayPullsOf(XP)) === 0,
      JSON.stringify([s3.people_linkedin.status, s3.people_linkedin.reason, i3.map((i) => [i.code, i.owner])]));
    await clearClayPause(pool, { workspaceId: DEMO_WORKSPACE.id, demo: true });
    await dueNow(xp.id);
    await advanceClientRun(pool, xp.id, await ctxFor(tx));
    s3 = await stepsOf(xp.id);
    i3 = await issuesOf(xp.id);
    check("the pause cleared: the people pull starts by itself, the line marked fixed",
      s3.people_linkedin.status === "running" && i3.find((i) => i.code === "clay_paused")?.state === "fixed" && (await clayPullsOf(XP)) === 1, JSON.stringify(s3.people_linkedin.status));
    await cancelClayPulls(XP);
    await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [xp.id]);

    section("X4. No room above Clay's reserve: the Clay steps wait (clay_quota) in the reserve's words; with a little room, the step's size is cut to it");
    // A reset far ahead: the step reads the allowance with the real clock, and one whose reset has passed reads as not known.
    const farReset = "2099-01-01T00:00:00Z";
    await recordPeriodQuota(pool, { workspaceId: DEMO_WORKSPACE.id, demo: true, quota: periodQuotaOf({ limit: 1000, used: 850, remaining: 150, resets_at: farReset }) });
    const { run: xq } = await runNow(XP);
    await advanceClientRun(pool, xq.id, await ctxFor(tx));
    let s4 = await stepsOf(xq.id);
    const i4 = await issuesOf(xq.id);
    check("150 of 1,000 left and 15% kept back: the people pull waits (clay_quota), saying no pull can start until there is room; a line for you; nothing started",
      s4.people_linkedin.status === "waiting" && s4.people_linkedin.reason_code === "clay_quota" && /^No Clay pull can start: 150 search results are left this period/.test(s4.people_linkedin.reason) &&
        i4.some((i) => i.code === "clay_quota" && i.owner === "you" && i.state === "open") && (await clayPullsOf(XP)) === 1, s4.people_linkedin.reason);
    await recordPeriodQuota(pool, { workspaceId: DEMO_WORKSPACE.id, demo: true, quota: periodQuotaOf({ limit: 1000, used: 830, remaining: 170, resets_at: farReset }) });
    await dueNow(xq.id);
    await advanceClientRun(pool, xq.id, await ctxFor(tx));
    s4 = await stepsOf(xq.id);
    const small = await one(`SELECT size_requested FROM clay_runs WHERE client_tag = $1 AND status = 'queued'`, [XP]);
    check("20 above the reserve: the people pull starts, its size cut from the setting's 30 to the 20 that fit, as its plan says",
      s4.people_linkedin.status === "running" && small?.size_requested === 20 && s4.people_linkedin.plan.size === 20 && s4.people_linkedin.plan.room === 20 &&
        s4.people_linkedin.plan.run_size === 30 && words.planLines("people_linkedin", s4.people_linkedin.plan)[0].includes("(the lead runs' 30, cut to the room above Clay's reserve)"),
      JSON.stringify({ plan: s4.people_linkedin.plan, small }));
    await cancelClayPulls(XP);
    await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [xq.id]);
    // Under the reserve as last read, but read before a reset that has passed since: no longer known, so nothing is held up.
    await recordPeriodQuota(pool, { workspaceId: DEMO_WORKSPACE.id, demo: true, quota: periodQuotaOf({ limit: 1000, used: 900, remaining: 100, resets_at: "2026-12-01T00:00:00Z" }) });
    const { run: xr } = await runNow(XP);
    await advanceClientRun(pool, xr.id, await ctxFor(tx));
    const s4r = await stepsOf(xr.id);
    check("an allowance read before a reset that has passed since is no longer known: the people pull starts at the setting's size, its first page to read Clay again",
      s4r.people_linkedin.status === "running" && s4r.people_linkedin.plan.room === null && s4r.people_linkedin.plan.size === 30 &&
        (await one(`SELECT size_requested FROM clay_runs WHERE client_tag = $1 AND status = 'queued'`, [XP]))?.size_requested === 30, JSON.stringify(s4r.people_linkedin.plan));
    await cancelClayPulls(XP);
    await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [xr.id]);
    await forgetDemoQuota();

    section("X5. A worker without the Clay searches, or without CLAY_API_KEY: the Clay step needs our team, saying what to do; nothing is asked of Clay");
    const { run: xw } = await runNow(XW);
    await advanceClientRun(pool, xw.id, await ctxFor(tx, { capabilities: WORKER_CAPS.filter((x) => x !== "clay_search") }));
    let s5 = await stepsOf(xw.id);
    let i5 = await issuesOf(xw.id);
    check("without the Clay searches capability: the people pull needs our team (worker_clay): deploy the latest worker",
      s5.people_linkedin.status === "needs_person" && s5.people_linkedin.reason_code === "worker_clay" &&
        i5.some((i) => i.code === "worker_clay" && i.step === "people_linkedin" && i.owner === "our_team" && i.fix === "Deploy the latest enrichment worker."),
      JSON.stringify([s5.people_linkedin.status, s5.people_linkedin.reason]));
    await dueNow(xw.id);
    const closedW = await advanceClientRun(pool, xw.id, await ctxFor(tx, { engineMode: "live", clayInfo: async () => ({ key: false, demo: false, workspace: null }) }));
    s5 = await stepsOf(xw.id);
    i5 = await issuesOf(xw.id);
    check("a live worker without CLAY_API_KEY: the company pull needs our team (clay_key), naming where the key is set, never a key; no Clay pull was made",
      s5.companies_linkedin.status === "needs_person" && s5.companies_linkedin.reason_code === "clay_key" && /CLAY_API_KEY/.test(s5.companies_linkedin.reason) &&
        i5.some((i) => i.code === "clay_key" && i.owner === "our_team" && /Railway dashboard/.test(i.fix ?? "")) && (await clayPullsOf(XW)) === 0,
      JSON.stringify([s5.companies_linkedin.status, s5.companies_linkedin.reason]));
    check("both Clay steps ended, nothing else to wait for: the run closes, naming the two lines for our team",
      closedW.status === "done" && /2 things with our team/.test(closedW.note), closedW.note);

    section("X6. Cancel while a Clay pull is going: the Clay tab's own cancel, the step cancelled with no AI Ark credits, the note counting Clay's results");
    const { run: xc } = await runNow(XC);
    await advanceClientRun(pool, xc.id, await ctxFor(tx));
    const xcPull = await one(`SELECT * FROM clay_runs WHERE client_tag = $1`, [XC]);
    await clayOneSlice(XC, rig.clientFor);
    const cx = await inTx((c2) => cancelClientRun(c2, { runId: xc.id, byName: "Made-Up Manager" }));
    const xcAfter = await one(`SELECT * FROM clay_runs WHERE id = $1`, [xcPull.id]);
    const sx = await stepsOf(xc.id);
    const xcClosed = await runRow(xc.id);
    check("the Clay pull cancelled as its own Cancel leaves it, and named; its delivery counted",
      same(cx.stopped, { pulls: [], companyPulls: [], peopleRuns: [], clayPulls: [xcPull.id] }) && xcAfter.status === "cancelled" && xcAfter.finished_at && xcAfter.fetched === 25 &&
        (await one(`SELECT received FROM enrich_sources WHERE id = $1`, [xcAfter.source_id]))?.received === 25, JSON.stringify({ stopped: cx.stopped, s: xcAfter.status, f: xcAfter.fetched }));
    check("the step cancelled with no AI Ark credits, saying nothing more is asked of Clay; the run's note counts the results used",
      sx.people_linkedin.status === "cancelled" && Number(sx.people_linkedin.credits_used) === 0 && /nothing more is asked of Clay/.test(sx.people_linkedin.reason) &&
        xcClosed.note === "Cancelled by Made-Up Manager. 25 Clay search results used. 0 AI Ark credits spent.", xcClosed.note);
    check("the worker never moves it again, and no Clay slice picks the pull up", (await advanceClientRun(pool, xc.id, await ctxFor(tx))) === null && (await clayOneSlice(XC, rig.clientFor)) === null);

    section("X7. Decision makers follow the AI Ark company pull in lane 2: they never wait for a Clay pull, and count only the run's AI Ark companies");
    await setSetting(CLIENT_RUNS_SETTING_KEY, { steps: ALL_STEPS });
    const { run: xd } = await runNow(XD);
    await advanceClientRun(pool, xd.id, await ctxFor(tx));
    let sd = await stepsOf(xd.id);
    check("the first look: the AI Ark pulls in lanes 1 and 2 and the Clay people pull in lane 3, side by side; decision makers wait their turn in lane 2",
      sd.people_aiark.status === "running" && sd.companies_aiark.status === "running" && sd.people_linkedin.status === "running" && sd.decision_makers.status === "pending" &&
        sd.companies_linkedin.status === "pending", JSON.stringify(Object.fromEntries(Object.values(sd).map((x) => [x.step, x.status]))));
    // The Clay people pull's first page: company rows built from the people's jobs, queued, stamped with the run.
    await clayOneSlice(XD, rig.clientFor);
    const clayCompanies = (await one(
      `SELECT count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id
        WHERE r.client_run_id = $1 AND t.template = 'companies_v2' AND r.row_key LIKE 'clay%' AND r.run_status = 'queued'`,
      [xd.id]
    )).n;
    // The AI Ark company pull ends, and its rows have their first pass: three pass the client's rules with nobody held.
    await driveClient(XD, cf);
    const aiRows = await all(
      `SELECT r.id, r.table_id FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id
        WHERE r.client_run_id = $1 AND t.template = 'companies_v2' AND r.row_key LIKE 'aiark:%' ORDER BY r.id`,
      [xd.id]
    );
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = ANY($1::bigint[])`, [aiRows.map((x) => x.id)]);
    for (const [i, x] of aiRows.entries()) {
      await pool.query(
        `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, outcome, template, passes, never_contact)
         VALUES ($1, $2, $3, 'AI Ark', $4, $5, 'companies_v2', $6, false)
         ON CONFLICT (row_id) DO UPDATE SET passes = EXCLUDED.passes, outcome = EXCLUDED.outcome`,
        [x.id, x.table_id, XD, `Company ${i}`, i < 3 ? "No general email found" : "Outside the client's area", i < 3]
      );
      await pool.query(
        `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) VALUES ($1, 'held_people', $2, 'done', '{"count": 0, "titles": []}', 'None held')
         ON CONFLICT (row_id, column_key) DO UPDATE SET status = 'done', value = EXCLUDED.value`,
        [x.id, x.table_id]
      );
    }
    await dueNow(xd.id);
    await advanceClientRun(pool, xd.id, await ctxFor(tx));
    sd = await stepsOf(xd.id);
    const dmRun = await one(`SELECT * FROM aiark_people_runs WHERE client_tag = $1`, [XD]);
    const dmCompanies = (await all(`SELECT company_row_id::bigint AS id FROM aiark_people_run_companies WHERE run_id = $1`, [dmRun?.id ?? randomUUID()])).map((x) => Number(x.id)).sort((a, b) => a - b);
    // The company rows Clay's people pull built are still queued (in work), and its company pull is going: neither holds them up.
    const clayInWork = (await one(
      `SELECT count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id
        WHERE r.client_run_id = $1 AND t.template = 'companies_v2' AND r.row_key LIKE 'clay%' AND r.run_status = 'queued'`,
      [xd.id]
    )).n;
    check("with Clay's company rows still in work and its company pull going, decision makers start at once: a people run over the run's three passing AI Ark companies only",
      clayCompanies > 0 && clayInWork === clayCompanies && aiRows.length >= 3 && sd.companies_linkedin.status === "running" && sd.decision_makers.status === "running" && Boolean(dmRun) &&
        same(dmCompanies, aiRows.slice(0, 3).map((x) => Number(x.id)).sort((a, b) => a - b)),
      JSON.stringify({ clayCompanies, clayInWork, ai: aiRows.length, cl: sd.companies_linkedin.status, dm: [sd.decision_makers.status, sd.decision_makers.reason] }));
  } finally {
    for (const t of X_TAGS) {
      await cancelEngines(t);
      await cancelClayPulls(t);
    }
    await setSetting(CLIENT_RUNS_SETTING_KEY, { steps: ALL_STEPS });
    await setSetting("clay_search", { enabled: false, tags: [] });
    await forgetDemoQuota();
  }
}

// ── U. A manager's pull (trigger 'pull', 161): the one button on the lead-run engine ──

const UA = tag("UA"); // the click's refusals, its plan, the run and steps it writes, the open run both ways
const UB = tag("UB"); // end to end on the stand-ins: the company searches, run 1, the first pass, run 2, the close
const UC = tag("UC"); // run 1's share 0: run 2 alone, after the first pass's most hours with rows still in work; cancel in run 2
const UD = tag("UD"); // how run 1 ended: no run 2 after the reserve or a switch; run 2 after an error
const UE = tag("UE"); // cancel while the company searches, run 1 and run 2's wait go
const UG = tag("UG"); // a demo pull while the live workspace is paused
const UF = tag("UF"); // run 2's start refused by something that clears by itself (its companies not counted in time): its wait, its line, its deadline
const UX = tag("UX"); // churned
const UY = tag("UY"); // its churn date near
const UZ = tag("UZ"); // on no list: nothing would run
const U_TAGS = [UA, UB, UC, UD, UE, UF, UG, UX, UY, UZ];
/** A made-up live Clay workspace (its clay_quota row removed at the end). */
const U_LIVE_WS = "crtest-live-workspace";
const PULL_CAPS = Object.freeze([...WORKER_CAPS, "clay_at_companies", PULL_CAPABILITY]);
/** The worker as the click reads it: online, every capability, demo Clay and demo AI Ark (no key of either). */
const PULL_WORKER = Object.freeze({ online: true, capabilities: PULL_CAPS, clay: CLAY_DEMO_INFO, aiark: { key: false, demo: true } });
const split4u = (a, b, c, d) => ({ aiark_companies: a, clay_companies: b, run1: c, run2: d });
/** A manager's click, the route's way (inside a transaction, committed): a demo pull unless `over` says otherwise. */
const pullNow = (t, size, over = {}) =>
  inTx((c) => createClientRun(c, { tag: t, trigger: "pull", size, engineMode: "demo", requestedBy: USER, worker: workerIs(PULL_WORKER), geo: GEO, ...over }));
/** The pull's split, set for the next clicks (client_runs.pull, merged as a sheet save keeps the rest). */
const setSplit = async (split) => setSetting(CLIENT_RUNS_SETTING_KEY, { pull: { ...JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS.pull)), split } });
/** The rows a pull's company searches wrote (its AI Ark parts' sources and its Clay Find Companies pull's). */
const uCompanyRows = (runId, t) =>
  all(
    `SELECT r.id, r.table_id, r.run_status FROM enrich_rows r
      WHERE r.source_id IN (SELECT unnest(ARRAY[c.source_id, c.registry_source_id]) FROM aiark_company_runs c WHERE c.client_tag = $2 AND c.filters -> 'client_run' ->> 'id' = $1
                            UNION SELECT q.source_id FROM clay_runs q WHERE q.client_tag = $2 AND q.kind = 'companies' AND q.filters -> 'client_run' ->> 'id' = $1)
      ORDER BY r.id`,
    [runId, t]
  );
const uDomain = (t, n) => `${t.toLowerCase().replace(/_/g, "-")}-firm-${n}.example`;
/**
 * A company row's first pass as the worker leaves one run 2 asks about: done, its summary passing (named as the Clay
 * stand-in names the company at its made-up domain), in the area, nobody held.
 */
async function uWorked(t, rowId, tableId, n) {
  const domain = uDomain(t, n);
  await pool.query(`UPDATE enrich_rows SET run_status = 'done', finished_at = now() WHERE id = $1`, [rowId]);
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, industry, passes, never_contact, outcome)
     VALUES ($1, $2, $3, 'AI Ark', $4, $5, 'Widget Making', true, false, 'No general email found')
     ON CONFLICT (row_id) DO UPDATE SET company = EXCLUDED.company, domain = EXCLUDED.domain, passes = true, never_contact = false, outcome = EXCLUDED.outcome`,
    [rowId, tableId, t, demoCompanyName(domain), domain]
  );
  for (const [k, v] of [["in_area", true], ["held_people", { count: 0, titles: [] }]]) {
    await pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)
       ON CONFLICT (row_id, column_key) DO UPDATE SET status = 'done', value = EXCLUDED.value`,
      [rowId, k, tableId, JSON.stringify(v)]
    );
  }
}
/** n made-up AI Ark company rows of a client, already through their first pass (run 2 would ask about them). */
async function uReady(t, n) {
  const tables = await inTx((c) => ensurePipelineTables(c, t));
  const ids = [];
  for (let i = 1; i <= n; i++) {
    const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`, [
      tables.companies,
      `aiark:crtest-${t.toLowerCase()}-${i}`,
    ]);
    await uWorked(t, r.id, tables.companies, 100 + i);
    ids.push(Number(r.id));
  }
  return { tables, ids };
}
/** A Clay pull ended as the engine ends one (its status, words and stop code), with nothing read. */
const uEndPull = (id, { status, code, why = null, error = null }) =>
  pool.query(
    `UPDATE clay_runs SET status = $2, stop_reason = $3, last_error = $4, progress = progress || jsonb_build_object('stop_code', $5::text), finished_at = now(),
            claim_token = NULL WHERE id = $1`,
    [id, status, why, error, code]
  );
const uPeoplePulls = (t) => all(`SELECT * FROM clay_runs WHERE client_tag = $1 AND kind = 'people' ORDER BY created_at`, [t]);

async function partU() {
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  const cf = demoClient(tx);
  for (const [t, city] of [[UA, "Quincy"], [UB, "Moline"], [UC, "Ottawa"], [UD, "Dixon"], [UE, "Mendota"], [UF, "Galena"], [UG, "Canton"], [UX, "Paris"], [UY, "Olney"], [UZ, "Salem"]]) {
    await addReceiver(t, [IL(city)]);
    await addClayLists(t, city);
  }
  await pool.query(`UPDATE client_tags SET status = 'Churned' WHERE tag = $1`, [UX]);
  await pool.query(`UPDATE client_tags SET churn_cell_state = 'date', churn_date = (now() AT TIME ZONE 'UTC')::date + 5, churn_cell = '1/1/2027' WHERE tag = $1`, [UY]);
  const listed = U_TAGS.filter((t) => t !== UZ);
  await addToList("company_pipeline", listed);
  await addToList("people_pipeline", listed);
  await setSetting("clay_search", { enabled: true, tags: listed, run_sizes: { people: 30, companies: 30 }, page_size: 100, reserve_pct: 15 });
  // Lead runs and A4 off: the master switch, the lead runs' triggers and steps, AI Ark's price per credit. A pull reads none of them.
  await setSetting(CLIENT_RUNS_SETTING_KEY, {
    enabled: false, triggers: { run_now: false, scheduled: false, onboarding: false }, steps: Object.fromEntries(SWITCHED_STEPS.map((s) => [s, false])),
  });
  await setSetting("new_lead_batches", { usd_per_credit: null });
  await forgetDemoQuota();
  const asked = { campaigns: 0, aiark: 0 };
  const spyWeb = { campaigns: async (t) => (asked.campaigns++, web.campaigns(t)), push: web.push };
  /** The worker's look for a pull (the worker's own mode demo unless given). */
  const look = async (id, over = {}) => {
    await dueNow(id);
    return advanceClientRun(pool, id, await ctxFor(tx, { capabilities: PULL_CAPS, web: spyWeb, clientFor: async () => (asked.aiark++, cf()), ...over }));
  };
  const byName = "Made-Up Manager";
  try {
    section("U1. The click's refusals, each in words with its code, and nothing written");
    const r = {};
    r.size0 = await pullNow(UA, 0);
    r.sizeBig = await pullNow(UA, 50_001);
    r.sizeFrac = await pullNow(UA, 2.5);
    r.sizeText = await pullNow(UA, "500");
    r.preview = await pullNow(UA, 500, { mode: "preview" });
    r.engine = await pullNow(UA, 500, { engineMode: "preview" });
    r.versions = await pullNow(UA, 500, { versions: { other: "x" } });
    await setSetting(CLIENT_RUNS_SETTING_KEY, { triggers: { run_now: false, scheduled: false, onboarding: false, pull: false } });
    r.off = await pullNow(UA, 500);
    await setSetting(CLIENT_RUNS_SETTING_KEY, { triggers: { run_now: false, scheduled: false, onboarding: false } });
    r.notClient = await pullNow(tag("UNOPE"), 500);
    r.churned = await pullNow(UX, 500);
    r.churning = await pullNow(UY, 500);
    r.offline = await pullNow(UA, 500, { worker: workerIs({ ...PULL_WORKER, online: false }) });
    r.old = await pullNow(UA, 500, { worker: workerIs({ ...PULL_WORKER, capabilities: WORKER_CAPS }) });
    r.nothing = await pullNow(UZ, 500);
    r.changed = await pullNow(UA, 500, { versions: { run1: "a version this plan never had" } });
    const codes = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, `${v.status}:${v.code}`]));
    check("the size (1 to 50,000, whole), a preview, the engines' mode, the versions' shape; pulls off; not a client; churned or churning; the worker off or too old; nothing would run; the plan moved",
      same(codes, {
        size0: "400:size", sizeBig: "400:size", sizeFrac: "400:size", sizeText: "400:size", preview: "400:mode", engine: "400:mode", versions: "400:versions",
        off: "409:trigger_off", notClient: "404:not_client", churned: "409:churned", churning: "409:churning", offline: "409:worker_offline", old: "409:worker_old",
        nothing: "409:nothing_to_run", changed: "409:changed",
      }), JSON.stringify(codes));
    check("... in plain words",
      r.size0.error === "size must be a whole number from 1 to 50,000" && r.off.error === "Pulls are off, so nothing was started. An admin can switch them on in the pipeline settings (Settings on the Companies tab, under Pulls)." &&
        r.churned.error.startsWith(`${UX} has churned (its status is Churned), so nothing was started: a pull would spend Clay's results and AI Ark's credits`) &&
        /^CRTEST_UY's churn date \d{4}-\d\d-\d\d is past or within 15 days, so nothing was started/.test(r.churning.error) &&
        r.offline.error === "Pulls can't start yet: the service that runs them is off, so nothing was started." &&
        r.old.error === "The worker that is running doesn't do pulls yet, so nothing was started. Deploy the latest worker first." &&
        r.changed.changed === true && r.changed.error.startsWith(`${UA}'s pull changed since this page planned it (Run 1 (people in the client's places)`),
      JSON.stringify([r.churned.error, r.churning.error, r.changed.error]));
    check("nothing would run: every stage with its own reason, the client's own switches named",
      r.nothing.error.startsWith("Nothing would run, so nothing was started: AI Ark's company search: ") &&
        r.nothing.error.includes(`${UZ} is not on the company pulls' client list.`) && r.nothing.error.includes("Clay's Find Companies: ") &&
        r.nothing.error.includes("Run 1 (people in the client's places): ") && r.nothing.error.includes("Run 2 (people at its companies with no good lead yet): ") &&
        r.nothing.error.includes(`${UZ} is not on the people runs' client list`), r.nothing.error);
    check("... and nothing was written for any of them",
      (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = ANY($1::text[])`, [[UA, UX, UY, UZ, tag("UNOPE")]])).n === 0);

    section("U2. The plan (planPull, read only): the split, each stage's size and readiness, the room above Clay's reserve");
    const plan = await rolledBack((c) => planPull(c, { tag: UA, size: 500, mode: "demo", worker: PULL_WORKER, geo: GEO }));
    check("500 split 20/20/30/30: AI Ark 100, Clay's Find Companies 100, run 1 150, run 2 150; every stage would run, each with its version; the allowance not read yet",
      same(plan.shares, split4u(100, 100, 150, 150)) && ["aiark_companies", "clay_companies", "run1", "run2"].every((k) => plan.stages[k].will === "run" && plan.stages[k].size === plan.shares[k] &&
        typeof plan.versions[k] === "string" && plan.stages[k].step === STAGE_STEP[k]) && plan.nothing === false && plan.allowance.room === null && plan.firstPassHours === 6,
      JSON.stringify(Object.fromEntries(Object.entries(plan.stages).map(([k, v]) => [k, [v.will, v.size, v.code]]))));
    check("run 2: no company of the client's ready now, so it says its new companies join once their first pass is done (no refusal)",
      plan.stages.run2.code === "no_companies" && plan.stages.run2.plan.ready === 0 && /^No company of CRTEST_UA's is ready for run 2 now; the pull's new companies join once their first pass is done\.$/.test(plan.stages.run2.reason),
      plan.stages.run2.reason);
    await recordPeriodQuota(pool, { workspaceId: DEMO_WORKSPACE.id, demo: true, quota: periodQuotaOf({ limit: 1000, used: 700, remaining: 300, resets_at: "2099-01-01T00:00:00Z" }) });
    const cut = await rolledBack((c) => planPull(c, { tag: UA, size: 500, mode: "demo", worker: PULL_WORKER, geo: GEO }));
    check("150 above the reserve: Clay's stages cut in order (Find Companies 100, run 1 the 50 left, run 2 skipped at the reserve); AI Ark's share is no Clay result",
      cut.allowance.room === 150 && cut.stages.clay_companies.size === 100 && cut.stages.run1.size === 50 && cut.stages.run1.plan.cut_to_room === true &&
        cut.stages.run2.will === "skip" && cut.stages.run2.code === "clay_quota" &&
        cut.stages.run2.reason === "Skipped: The room above Clay's reserve (150 results now) is taken by the Clay stages before it." &&
        cut.stages.aiark_companies.size === 100 && cut.stages.aiark_companies.will === "run", JSON.stringify(Object.fromEntries(Object.entries(cut.stages).map(([k, v]) => [k, [v.will, v.size, v.reason]]))));
    await forgetDemoQuota();
    const live = await rolledBack((c) => planPull(c, { tag: UA, size: 500, mode: "live", worker: PULL_WORKER, geo: GEO }));
    check("live with neither engine's key on the worker: every stage skipped, saying so, so nothing would run",
      live.nothing === true && live.stages.aiark_companies.code === "aiark_key" && /no AI Ark key \(AIARK_API_KEY/.test(live.stages.aiark_companies.reason) &&
        live.stages.clay_companies.code === "clay_key" && /CLAY_API_KEY/.test(live.stages.clay_companies.reason) && !/nothing was started/.test(live.stages.clay_companies.reason),
      JSON.stringify(Object.fromEntries(Object.entries(live.stages).map(([k, v]) => [k, [v.code, v.reason]]))));

    section("U3. A pull starts with lead runs and A4 off: its record, its four steps, one open run per client either way");
    const made = await pullNow(UA, 500, { versions: plan.versions });
    const ua = made.run;
    const uaSteps = await all(`SELECT * FROM client_run_steps WHERE run_id = $1 ORDER BY position`, [ua?.id]);
    check("made with the master switch off, no lead-run step on and no price per credit: queued, live, trigger pull, no batch day, no budget, the demo engines kept on the run",
      made.created === true && ua.trigger === "pull" && ua.mode === "live" && ua.status === "queued" && ua.cycle_date === null && ua.budget_credits === null && ua.budget.code === "pull" &&
        ua.settings.engine_mode === "demo" && same(ua.settings.pull.shares, split4u(100, 100, 150, 150)) && same(ua.settings.pull.versions, plan.versions) && ua.requested_by === USER &&
        ua.settings.pull.first_pass_hours === 6 && ua.settings.pull.receive_block === null, JSON.stringify({ s: ua?.status, settings: ua?.settings }));
    check("only the pull's steps, in order, each with its size, position and lane; run 1 and run 2 kept on the people step; no budget on any",
      same(uaSteps.map((s) => [s.step, s.position, s.lane, s.status, s.size_requested]), [
        ["companies_aiark", 1, 2, "pending", 100], ["companies_linkedin", 2, 3, "pending", 100], ["people_linkedin", 3, 3, "pending", 300], ["general_emails", 4, null, "pending", null],
      ]) && uaSteps.every((s) => s.budget_credits === null) && same(PULL_STEPS.map((x) => x.step), uaSteps.map((s) => s.step)) &&
        same(pullLinks(uaSteps[2]), { phase: "run1", run1: { size: 150, passed: 0, id: null, started: 0, end: null, skipped: null }, run2: { size: 150, passed: 0, id: null, started: 0, end: null, skipped: null }, gate: null }),
      JSON.stringify(uaSteps.map((s) => [s.step, s.position, s.lane, s.status, s.size_requested, s.links])));
    const again = await pullNow(UA, 250);
    const rn = await runNow(UA);
    check("a second click gets the pull already open, and so does Run now: one open run per client, whatever its trigger",
      again.created === false && again.run.id === ua.id && rn.created === false && rn.run.id === ua.id &&
        (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = $1`, [UA])).n === 1);
    const cx0 = await inTx((c) => cancelClientRun(c, { runId: ua.id, byName }));
    check("cancelled before its first look: every step cancelled before it started, nothing was asked of an engine",
      cx0.run.status === "cancelled" && (await all(`SELECT status, reason FROM client_run_steps WHERE run_id = $1`, [ua.id])).every((s) => s.status === "cancelled" && /before it started/.test(s.reason)) &&
        (await clayPullsOf(UA)) === 0 && (await enginesOf(UA)).companies === 0);
    const { rows: [lead] } = await pool.query(`INSERT INTO client_runs (client_tag, trigger, mode, status) VALUES ($1, 'run_now', 'live', 'running') RETURNING id`, [UA]);
    const blocked = await pullNow(UA, 500);
    check("... and a lead run open blocks a pull: the click gets the lead run back", blocked.created === false && blocked.run.id === lead.id);
    await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [lead.id]);

    section("U4. End to end on the stand-ins: both company searches at once, nothing of A4 asked, each in the pull's own size and mode");
    const rigB = clayRig({ matches: 60 });
    const { run: ub } = await pullNow(UB, 500);
    await look(ub.id);
    let st = await stepsOf(ub.id);
    const aiPull = await one(`SELECT * FROM aiark_company_runs WHERE client_tag = $1`, [UB]);
    const coPull = await one(`SELECT * FROM clay_runs WHERE client_tag = $1 AND kind = 'companies'`, [UB]);
    check("the first look: AI Ark's company search (lane 2) and Clay's Find Companies (lane 3) start side by side at their shares, in demo, stamped with the run; run 1 waits its turn",
      st.companies_aiark.status === "running" && aiPull?.mode === "demo" && Number(aiPull.size_requested) === 100 && same(aiPull.filters.client_run, { id: ub.id, step: "companies_aiark" }) &&
        st.companies_linkedin.status === "running" && coPull?.mode === "demo" && coPull.size_requested === 100 && same(coPull.filters.client_run, { id: ub.id, step: "companies_linkedin" }) &&
        st.people_linkedin.status === "pending" && st.general_emails.status === "running", JSON.stringify(Object.values(st).map((s) => [s.step, s.status, s.reason])));
    check("none of A4's checks was made: no campaign check, AI Ark not reached for a balance, no price; AI Ark's hold is its own brake",
      asked.campaigns === 0 && asked.aiark === 0 && Number(st.companies_aiark.credits_held) === companyChainBrake(100, aiPull.requests.length, 1000) &&
        Number((await runRow(ub.id)).held_credits) === Number(st.companies_aiark.credits_held), JSON.stringify({ asked, held: st.companies_aiark.credits_held }));
    await driveClay(UB, rigB.clientFor);
    await look(ub.id);
    st = await stepsOf(ub.id);
    const coDone = await one(`SELECT * FROM clay_runs WHERE id = $1`, [coPull.id]);
    const coUnused = 100 - coDone.fetched - coDone.lost_results;
    check("Clay's Find Companies done (60 matches): what it left unused passes on to run 1, which waits for the AI Ark search",
      st.companies_linkedin.status === "done" && coDone.fetched === 60 && coUnused === 40 && st.people_linkedin.status === "waiting" && st.people_linkedin.reason_code === "after_companies" &&
        pullLinks(st.people_linkedin).run1.passed === 40 && st.people_linkedin.size_requested === 340 && logged(st, "Took 40 Clay results the {companies_linkedin} left unused, for run 1."),
      JSON.stringify({ co: [coDone.fetched, coDone.lost_results], pe: [st.people_linkedin.status, st.people_linkedin.reason, st.people_linkedin.links] }));
    await driveClient(UB, cf);
    await look(ub.id);
    st = await stepsOf(ub.id);
    const [run1] = await uPeoplePulls(UB);
    check("the AI Ark search done: run 1 starts, Clay's Find People in the client's places at its share and what Find Companies left (190), on the people step",
      st.companies_aiark.status === "done" && st.people_linkedin.status === "running" && run1?.size_requested === 190 && run1.filters.phase === undefined && run1.mode === "demo" &&
        same(run1.filters.client_run, { id: ub.id, step: "people_linkedin" }) && same(st.people_linkedin.engine_ids, [run1.id]) && pullLinks(st.people_linkedin).run1.id === run1.id &&
        st.people_linkedin.size_requested === 340 && /^Started run 1 of the \{people_linkedin\}: a Clay pull of up to 190 results/.test(st.people_linkedin.reason),
      JSON.stringify({ size: run1?.size_requested, reason: st.people_linkedin.reason }));
    await driveClay(UB, rigB.clientFor);
    await look(ub.id);
    st = await stepsOf(ub.id);
    const run1Done = await one(`SELECT * FROM clay_runs WHERE id = $1`, [run1.id]);
    const run1Unused = 190 - run1Done.fetched - run1Done.lost_results;
    let L = pullLinks(st.people_linkedin);
    check("run 1 ended: the step stays running in run 2's wait, run 1's end kept (its stop code), what it left unused passed on to run 2",
      st.people_linkedin.status === "running" && L.phase === "gate" && L.run1.end?.status === "done" && run1Done.progress?.stop_code === "done" && L.run1.end.code === "done" &&
        L.run2.passed === run1Unused && /^Run 1: Done: .* Run 2 waits for the new companies' first pass\.$/.test(st.people_linkedin.reason) && Boolean(L.gate?.since),
      JSON.stringify({ L, reason: st.people_linkedin.reason, unused: run1Unused }));
    await look(ub.id);
    st = await stepsOf(ub.id);
    const coRows = await uCompanyRows(ub.id, UB);
    check("the next look waits for the first pass of the rows the company searches wrote, counting them, with the time it starts by at the latest",
      coRows.length > 60 && new RegExp(`^Run 2 waits for the new companies' first pass: ${coRows.length} of ${coRows.length} still in work; it starts by \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC at the latest\\.$`).test(st.people_linkedin.reason) &&
        st.people_linkedin.reason_code === "first_pass" && same(pullLinks(st.people_linkedin).gate.counts, { rows: coRows.length, inWork: coRows.length, peopleInWork: 0 }) &&
        same(await firstPassCounts(pool, ub), { rows: coRows.length, inWork: coRows.length, peopleInWork: 0 }), st.people_linkedin.reason);
    // Their first pass, as the worker leaves it; the people run 1 wrote worked too (held by the people release until then).
    for (const [i, x] of coRows.entries()) await uWorked(UB, x.id, x.table_id, i + 1);
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE client_run_id = $1 AND run_status IN ('held', 'queued') AND NOT (id = ANY($2::bigint[]))`, [ub.id, coRows.map((x) => x.id)]);
    await look(ub.id);
    st = await stepsOf(ub.id);
    const [, run2] = await uPeoplePulls(UB);
    L = pullLinks(st.people_linkedin);
    const run2Rows = [...new Set((run2?.queries ?? []).flatMap((q) => q.rows ?? []).map(Number))].sort((a, b) => a - b);
    const asks2 = await all(`SELECT company_row_id::bigint AS id, state FROM clay_company_asks WHERE client_tag = $1 AND demo ORDER BY 1`, [UB]);
    check("first pass done: run 2 starts at once, people at the pull's own new companies (who companies), sized at its share and run 1's unused, the second engine of the step",
      run2?.filters?.phase === "at_companies" && run2.size_requested === 150 + run1Unused && same(run2.filters.client_run, { id: ub.id, step: "people_linkedin" }) &&
        same(st.people_linkedin.engine_ids, [run1.id, run2.id]) && L.phase === "run2" && L.run2.id === run2.id && L.run2.started === run2.size_requested &&
        run2Rows.length === Math.min(coRows.length, run2.size_requested) && run2Rows.every((id) => coRows.some((x) => Number(x.id) === id)) &&
        asks2.length === run2Rows.length && asks2.every((a) => a.state === "asking") && /^Run 1: Done: .* Started run 2: a Clay pull of up to \d+ results about \d+ companies/.test(st.people_linkedin.reason),
      JSON.stringify({ run2: run2 && { size: run2.size_requested, phase: run2.filters?.phase, rows: run2Rows.length }, co: coRows.length, asks: asks2.length, reason: st.people_linkedin.reason }));
    await driveClay(UB, rigB.clientFor);
    const closed = await look(ub.id);
    st = await stepsOf(ub.id);
    const run2Done = await one(`SELECT * FROM clay_runs WHERE id = $1`, [run2.id]);
    const clayUsed = (await all(`SELECT fetched + lost_results AS n FROM clay_runs WHERE client_tag = $1`, [UB])).reduce((n, x) => n + Number(x.n), 0);
    check("run 2 ended: the step ends with it, saying how each run went; the pull closes at once (no finishing wait), its numbers frozen, the rows in work carrying on",
      run2Done.status === "done" && st.people_linkedin.status === "done" && /^Run 1: Done: .* Run 2: Done: /.test(st.people_linkedin.reason) && closed?.status === "done" && closed.finished_at &&
        closed.totals.clay_results === clayUsed && st.general_emails.status === "done" && /Clay search results used\. \d+ AI Ark credits spent\.$/.test(closed.note),
      JSON.stringify({ step: [st.people_linkedin.status, st.people_linkedin.reason], run: closed && [closed.status, closed.note, closed.totals] }));
    const ph = st.people_linkedin.counts?.phases;
    check("the people step's counts, run by run: run 1's results and rows, run 2's companies asked and what Clay read at them",
      ph?.run1?.pulls === 1 && ph.run1.results === run1Done.fetched && ph?.run2?.pulls === 1 && ph.run2.results === run2Done.fetched && ph.run2.companies === run2Rows.length &&
        st.people_linkedin.counts.results === run1Done.fetched + run2Done.fetched, JSON.stringify(st.people_linkedin.counts));
    check("closed: a later look moves it no more", (await look(ub.id)) === null);

    section("U5. Run 1's share 0: run 2 alone, after the first pass's most hours with rows still in work, which wait for a later pull; cancelled in run 2");
    await setSplit(split4u(40, 30, 0, 30));
    const rigC = clayRig();
    const { run: uc } = await pullNow(UC, 100);
    let sc = await stepsOf(uc.id);
    check("a share of 0 skips its stage with the reason: run 1 is kept as skipped, run 2 at its 30",
      same(pullLinks(sc.people_linkedin).run1.skipped, { code: "share_zero", reason: "Skipped: its share of the pull is 0." }) && pullLinks(sc.people_linkedin).run2.size === 30 &&
        sc.people_linkedin.status === "pending" && sc.companies_aiark.size_requested === 40 && sc.companies_linkedin.size_requested === 30, JSON.stringify(sc.people_linkedin.links));
    await look(uc.id);
    await driveClient(UC, cf);
    await driveClay(UC, rigC.clientFor);
    await look(uc.id);
    sc = await stepsOf(uc.id);
    check("the company searches done: the people step goes straight to run 2's wait (no run 1 pull), its clock from now",
      sc.people_linkedin.status === "running" && pullLinks(sc.people_linkedin).phase === "gate" && sc.people_linkedin.engine_ids.length === 0 &&
        /^Run 1 does not run: its share of the pull is 0\. Run 2 waits for the new companies' first pass\.$/.test(sc.people_linkedin.reason) && (await uPeoplePulls(UC)).length === 0,
      sc.people_linkedin.reason);
    const ucRows = await uCompanyRows(uc.id, UC);
    const worked = ucRows.slice(0, 7);
    for (const [i, x] of worked.entries()) await uWorked(UC, x.id, x.table_id, i + 1);
    // Someone under the first of them still being worked (held for the people release): run 2 leaves that company out too.
    const ucPeople = (await one(`SELECT id FROM enrich_tables WHERE client_tag = $1 AND kind = 'people' AND template = 'people_v1'`, [UC])).id;
    const { rows: [heldPerson] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, 'crtest-uc-held-person', '', 'held') RETURNING id`, [ucPeople]);
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'company_row', $2, 'done', $3::jsonb)`, [
      heldPerson.id,
      ucPeople,
      JSON.stringify(String(worked[0].id)),
    ]);
    await look(uc.id);
    sc = await stepsOf(uc.id);
    check("7 of the rows worked, the rest still in their first pass, someone under one of the 7 still being worked: run 2 keeps waiting, counting both",
      sc.people_linkedin.reason.startsWith(`Run 2 waits for the new companies' first pass: ${ucRows.length - 7} of ${ucRows.length} still in work, and 1 with someone at them still being worked;`) &&
        (await uPeoplePulls(UC)).length === 0 && same(await firstPassCounts(pool, uc), { rows: ucRows.length, inWork: ucRows.length - 7, peopleInWork: 1 }),
      sc.people_linkedin.reason);
    await pool.query(`UPDATE client_run_steps SET links = jsonb_set(links, '{pull,gate,since}', to_jsonb($2::text)) WHERE id = $1`, [
      sc.people_linkedin.id,
      new Date(Date.now() - 7 * 3_600_000).toISOString(),
    ]);
    await look(uc.id);
    sc = await stepsOf(uc.id);
    const [ucRun2] = await uPeoplePulls(UC);
    const ucAsked = [...new Set((ucRun2?.queries ?? []).flatMap((q) => q.rows ?? []).map(Number))].sort((a, b) => a - b);
    check("6 hours on (first_pass_hours): run 2 starts with the 6 companies whose first pass is done and nobody under them in work; the rest wait for a later pull",
      ucRun2?.filters?.phase === "at_companies" && same(ucAsked, worked.slice(1).map((x) => Number(x.id)).sort((a, b) => a - b)) && ucRun2.filters.companies.asked === 6 &&
        new RegExp(`after 6 hours, ${ucRows.length - 6} companies still in work wait for a later pull`).test(sc.people_linkedin.reason), JSON.stringify({ asked: ucAsked, reason: sc.people_linkedin.reason }));
    const cxc = await inTx((c) => cancelClientRun(c, { runId: uc.id, byName }));
    sc = await stepsOf(uc.id);
    check("cancelled during run 2: its Clay pull stopped with the Clay tab's own cancel, the step's words naming run 2, the run closed",
      same(cxc.stopped.clayPulls, [ucRun2.id]) && (await one(`SELECT status FROM clay_runs WHERE id = $1`, [ucRun2.id])).status === "cancelled" &&
        sc.people_linkedin.status === "cancelled" && sc.people_linkedin.reason.startsWith(`Cancelled by ${byName} during run 2:`) && cxc.run.status === "cancelled",
      sc.people_linkedin.reason);
    await setSplit(split4u(20, 20, 30, 30));

    section("U6. How run 1 ended: run 2 never after the reserve, a switch or a cancel; after an error it does (the companies ready now)");
    check("the stop codes: run 2 follows a run 1 done, in error, with answers lost or its search expired; never one stopped at the reserve, on a switch or cancelled; a pull before the code read by its words",
      ["done", "size", "all", "error", "lost", "expired", "stopped"].every((c) => run2After(c)) && ["reserve", "switch", "cancelled"].every((c) => !run2After(c)) && !run2After(null) &&
        clayEndCode({ status: "stopped", stop_reason: "Stopped: pulling more would leave under 15% of Clay's search results for this period." }) === "reserve" &&
        clayEndCode({ status: "stopped", stop_reason: "Stopped: Clay searches are off, so nothing was asked of Clay after that." }) === "switch" &&
        clayEndCode({ status: "stopped", stop_reason: "Stopped: Clay's search expired 4 times (404)." }) === "stopped" && clayEndCode({ status: "running" }) === null &&
        clayEndCode({ status: "stopped", progress: { stop_code: "lost" } }) === "lost" && clayEndCode({ status: "cancelled", progress: {} }) === "cancelled");
    await setSplit(split4u(0, 0, 50, 50));
    const ready = await uReady(UD, 5);
    for (const [code, words] of [["reserve", "Stopped: pulling more would leave under 15% of Clay's search results for this period."], ["switch", "Stopped: Clay searches are off, so nothing was asked of Clay after that."]]) {
      const { run: ud } = await pullNow(UD, 100);
      await look(ud.id);
      const [p1] = await uPeoplePulls(UD).then((x) => x.filter((y) => y.filters?.client_run?.id === ud.id));
      await uEndPull(p1.id, { status: "stopped", code, why: words });
      const end = await look(ud.id);
      const sd = await stepsOf(ud.id);
      check(`run 1 stopped ${code === "reserve" ? "at Clay's reserve" : "on a switch"}: no run 2; the step ends stopped, saying why; the pull closes with a line for you`,
        sd.companies_aiark.status === "skipped" && sd.people_linkedin.status === "stopped" &&
          sd.people_linkedin.reason === `Run 1: It stopped: ${words} Run 2 was not started: Run 1 stopped ${code === "reserve" ? "at Clay's reserve" : "on a switch"}, and run 2 would stop the same way.` &&
          (await uPeoplePulls(UD)).filter((y) => y.filters?.client_run?.id === ud.id).length === 1 && end.status === "done" &&
          (await issuesOf(ud.id)).some((i) => i.code === "engine_stopped" && i.owner === "you"), JSON.stringify([sd.people_linkedin.reason, end?.note]));
    }
    const { run: ud3 } = await pullNow(UD, 100);
    await look(ud3.id);
    const p3 = (await uPeoplePulls(UD)).find((y) => y.filters?.client_run?.id === ud3.id);
    await uEndPull(p3.id, { status: "error", code: "error", error: "a made-up error from the stand-in" });
    await look(ud3.id);
    let sd3 = await stepsOf(ud3.id);
    check("run 1 ended in an error: run 2's wait begins (no company search in this pull: nothing to wait for), a line for our team",
      pullLinks(sd3.people_linkedin).phase === "gate" && pullLinks(sd3.people_linkedin).run1.end.code === "error" &&
        (await issuesOf(ud3.id)).some((i) => i.code === "engine_error" && i.owner === "our_team" && /made-up error/.test(i.message)), sd3.people_linkedin.reason);
    await look(ud3.id);
    sd3 = await stepsOf(ud3.id);
    const p3b = (await uPeoplePulls(UD)).find((y) => y.filters?.client_run?.id === ud3.id && y.filters?.phase === "at_companies");
    check("... and at the next look run 2 starts, about the client's companies ready now",
      p3b?.filters?.companies?.asked === 5 && same([...new Set(p3b.queries.flatMap((q) => q.rows))].map(Number).sort((a, b) => a - b), ready.ids) &&
        pullLinks(sd3.people_linkedin).phase === "run2" && /^Run 1: It ended in an error: a made-up error from the stand-in Started run 2: /.test(sd3.people_linkedin.reason),
      sd3.people_linkedin.reason);
    await inTx((c) => cancelClientRun(c, { runId: ud3.id, byName }));
    // The companies settled, as the worker's sweep leaves them, so the next pull of this client finds none ready.
    await pool.query(`UPDATE clay_company_asks SET state = 'settled', settled_why = 'all_roles', settled_at = now() WHERE client_tag = $1`, [UD]);
    const { run: ud4 } = await pullNow(UD, 100);
    await look(ud4.id);
    const p4 = (await uPeoplePulls(UD)).find((y) => y.filters?.client_run?.id === ud4.id);
    await uEndPull(p4.id, { status: "done", code: "done", why: "All matches pulled: Clay had no more people for these searches." });
    await look(ud4.id);
    const closed4 = await look(ud4.id);
    const sd4 = await stepsOf(ud4.id);
    check("run 1 done and no company ready: run 2 is not started, the step ends done saying why, and the pull closes",
      sd4.people_linkedin.status === "done" &&
        /^Run 1: Done: All matches pulled: .* Run 2 was not started: There is no company to ask Clay about: of CRTEST_UD's 5 companies that pass its rules, 5 were asked in the last 90 days/.test(sd4.people_linkedin.reason) &&
        closed4.status === "done" && !(await uPeoplePulls(UD)).some((y) => y.filters?.client_run?.id === ud4.id && y.filters?.phase === "at_companies"),
      sd4.people_linkedin.reason);

    section("U7. Cancel while the company searches go, during run 1, and in run 2's wait: nothing starts after");
    await setSplit(split4u(20, 20, 30, 30));
    const { run: ue1 } = await pullNow(UE, 500);
    await look(ue1.id);
    const ce1 = await inTx((c) => cancelClientRun(c, { runId: ue1.id, byName }));
    const se1 = await stepsOf(ue1.id);
    check("while the company searches go: both stopped with their own tabs' cancels, every step cancelled, run 1 never started",
      ce1.stopped.companyPulls.length === 1 && ce1.stopped.clayPulls.length === 1 && se1.companies_aiark.status === "cancelled" && se1.companies_linkedin.status === "cancelled" &&
        se1.people_linkedin.status === "cancelled" && se1.people_linkedin.reason === `Cancelled by ${byName} before it started.` && (await uPeoplePulls(UE)).length === 0 &&
        ce1.run.note.startsWith(`Cancelled by ${byName}.`), JSON.stringify(ce1.stopped));
    await setSplit(split4u(0, 0, 50, 50));
    const { run: ue2 } = await pullNow(UE, 100);
    await look(ue2.id);
    const ce2 = await inTx((c) => cancelClientRun(c, { runId: ue2.id, byName }));
    const se2 = await stepsOf(ue2.id);
    check("during run 1: its Clay pull stopped, the step's words naming run 1, run 2 never started",
      ce2.stopped.clayPulls.length === 1 && se2.people_linkedin.status === "cancelled" && se2.people_linkedin.reason.startsWith(`Cancelled by ${byName} during run 1:`) &&
        /run 2 was not started/.test(se2.people_linkedin.reason) && (await look(ue2.id)) === null, se2.people_linkedin.reason);
    const { run: ue3 } = await pullNow(UE, 100);
    await look(ue3.id);
    const p5 = (await uPeoplePulls(UE)).find((y) => y.filters?.client_run?.id === ue3.id);
    await uEndPull(p5.id, { status: "done", code: "done", why: "All matches pulled: Clay had no more people for these searches." });
    await look(ue3.id);
    check("run 1 done: in run 2's wait", pullLinks((await stepsOf(ue3.id)).people_linkedin).phase === "gate");
    const ce3 = await inTx((c) => cancelClientRun(c, { runId: ue3.id, byName }));
    const se3 = await stepsOf(ue3.id);
    check("cancelled in run 2's wait: the step's words say run 2 was not started; no look starts it after",
      ce3.run.status === "cancelled" && se3.people_linkedin.status === "cancelled" &&
        se3.people_linkedin.reason === `Cancelled by ${byName} while run 2 waited for the new companies' first pass: run 2 was not started. What run 1 found stays and is still worked.` &&
        (await look(ue3.id)) === null && !(await uPeoplePulls(UE)).some((y) => y.filters?.phase === "at_companies"), se3.people_linkedin.reason);
    await setSplit(split4u(20, 20, 30, 30));

    section("U8. The pull's own mode: a demo pull starts while the live workspace is paused (the Clay gate and room read in the pull's mode)");
    await recordClayPause(pool, { workspaceId: U_LIVE_WS, demo: false, message: "A made-up 402 on the live workspace." });
    const liveInfo = { key: true, demo: true, workspace: { id: U_LIVE_WS, name: "Made-up live workspace" } };
    const liveWorker = { ...PULL_WORKER, clay: liveInfo, aiark: { key: true, demo: true } };
    const pl = await rolledBack((c) => planPull(c, { tag: UG, size: 500, mode: "live", worker: liveWorker, geo: GEO }));
    const pd = await rolledBack((c) => planPull(c, { tag: UG, size: 500, mode: "demo", worker: liveWorker, geo: GEO }));
    check("planned live, Clay's stages wait for the live workspace's pause; planned demo, they would run",
      ["clay_companies", "run1", "run2"].every((k) => pl.stages[k].will === "wait" && pl.stages[k].code === "clay_paused" && /made-up 402 on the live workspace/.test(pl.stages[k].reason)) &&
        ["clay_companies", "run1", "run2"].every((k) => pd.stages[k].will === "run"), JSON.stringify(Object.fromEntries(Object.entries(pl.stages).map(([k, v]) => [k, [v.will, v.code]]))));
    const { run: ug } = await pullNow(UG, 500, { worker: workerIs(liveWorker) });
    await look(ug.id, { engineMode: "live", clayInfo: async () => liveInfo });
    const sg = await stepsOf(ug.id);
    const gPull = await one(`SELECT * FROM clay_runs WHERE client_tag = $1 AND kind = 'companies'`, [UG]);
    check("a worker whose own mode is live works the demo pull in demo: Clay's Find Companies starts on the demo workspace, never held by the live pause",
      sg.companies_linkedin.status === "running" && gPull?.mode === "demo" && gPull.workspace_id === DEMO_WORKSPACE.id &&
        !(await issuesOf(ug.id)).some((i) => i.code === "clay_paused" && i.state === "open"), JSON.stringify([sg.companies_linkedin.status, sg.companies_linkedin.reason]));
    await inTx((c) => cancelClientRun(c, { runId: ug.id, byName }));

    section("U10. Run 2's start refused by something that clears by itself (its companies not counted in time): it waits, tried again every 5 minutes, with a line for our team; cleared, it starts; never past its deadline");
    await setSplit(split4u(0, 0, 50, 50));
    await uReady(UF, 3);
    const pullServerU = await LOADER.srcModule("lib/pull/server.ts");
    /** A look while another session holds the asks table: run 2's companies read meets its own limit (300 ms here), not counted. */
    const notCountedLook = async (id) => {
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("LOCK TABLE clay_company_asks IN ACCESS EXCLUSIVE MODE");
        // Let go within 5 s whatever the look does: only the companies read, with its own limit, should meet the lock.
        const letGo = setTimeout(() => void locker.query("ROLLBACK").catch(() => {}), 5_000);
        try {
          return await look(id, { atCompaniesTimeoutMs: 300 });
        } finally {
          clearTimeout(letGo);
        }
      } finally {
        await locker.query("ROLLBACK").catch(() => {});
        locker.release();
      }
    };
    /** A pull of UF's brought to run 2's start: run 1 done, the people step in run 2's wait with nothing in work. */
    const toRun2 = async () => {
      const { run } = await pullNow(UF, 100);
      await look(run.id);
      const p1 = (await uPeoplePulls(UF)).find((y) => y.filters?.client_run?.id === run.id);
      await uEndPull(p1.id, { status: "done", code: "done", why: "All matches pulled: Clay had no more people for these searches." });
      await look(run.id);
      return run;
    };
    const atPulls = async (id) => (await uPeoplePulls(UF)).filter((y) => y.filters?.client_run?.id === id && y.filters?.phase === "at_companies");
    const notCounted = async (id) => (await issuesOf(id)).find((i) => i.code === "not_counted");
    const uf1 = await toRun2();
    let sf = await stepsOf(uf1.id);
    check("run 1 done: run 2's wait (no company search in this pull: nothing to wait for)", pullLinks(sf.people_linkedin).phase === "gate", sf.people_linkedin.reason);
    await notCountedLook(uf1.id);
    sf = await stepsOf(uf1.id);
    let Lf = pullLinks(sf.people_linkedin);
    const line1 = await notCounted(uf1.id);
    const pf = await inTx((c) => pullServerU.pullProgress(c, uf1.id));
    check("its companies not counted in time at run 2's start: run 2 waits (the step running, in its wait), no pull made, the next try in 5 minutes and its deadline said; a line for our team; the button row says it waits",
      sf.people_linkedin.status === "running" && Lf.phase === "gate" && sf.people_linkedin.reason_code === "not_counted" &&
        new RegExp(`^Run 2 waits: ${UF}'s companies could not be counted in time\\. It is tried again every 5 minutes until \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC; if it has not cleared by then, run 2 is not started\\.$`).test(sf.people_linkedin.reason) &&
        Lf.gate?.retry?.code === "not_counted" && Lf.gate.retry.tries === 1 && Date.parse(Lf.gate.retry.next_at) - Date.now() > 4 * 60_000 && (await atPulls(uf1.id)).length === 0 &&
        line1?.owner === "our_team" && line1.state === "open" && line1.severity === "blocking" && line1.auto_retry === true &&
        line1.message === `Run 2 waits: ${UF}'s companies could not be counted in time.` && pf?.stages[3]?.state === "waiting" && pf.stages[3].text === sf.people_linkedin.reason,
      JSON.stringify({ step: [sf.people_linkedin.status, sf.people_linkedin.reason_code, sf.people_linkedin.reason], retry: Lf.gate?.retry, line: line1, stage: pf?.stages[3] }));
    await look(uf1.id);
    sf = await stepsOf(uf1.id);
    check("a look before its next try asks nothing: still waiting on the same try, no pull",
      pullLinks(sf.people_linkedin).gate?.retry?.tries === 1 && sf.people_linkedin.reason_code === "not_counted" && (await atPulls(uf1.id)).length === 0,
      JSON.stringify(pullLinks(sf.people_linkedin).gate));
    await pool.query(`UPDATE client_run_steps SET links = jsonb_set(links, '{pull,gate,retry,next_at}', to_jsonb($2::text)) WHERE id = $1`, [
      sf.people_linkedin.id,
      new Date(Date.now() - 1_000).toISOString(),
    ]);
    await notCountedLook(uf1.id);
    sf = await stepsOf(uf1.id);
    check("its next try due and still not counted: the same wait and deadline, the second try, one line",
      pullLinks(sf.people_linkedin).gate?.retry?.tries === 2 && pullLinks(sf.people_linkedin).gate.retry.until === Lf.gate.retry.until &&
        (await issuesOf(uf1.id)).filter((i) => i.code === "not_counted").length === 1 && (await atPulls(uf1.id)).length === 0, JSON.stringify(pullLinks(sf.people_linkedin).gate));
    await pool.query(`UPDATE client_run_steps SET links = jsonb_set(links, '{pull,gate,retry,next_at}', to_jsonb($2::text)) WHERE id = $1`, [
      sf.people_linkedin.id,
      new Date(Date.now() - 1_000).toISOString(),
    ]);
    await look(uf1.id);
    sf = await stepsOf(uf1.id);
    const started2 = await atPulls(uf1.id);
    check("its next try due, the companies counted now: run 2 starts (the client's 3 ready companies), the line marked fixed",
      started2.length === 1 && started2[0].filters?.companies?.asked === 3 && pullLinks(sf.people_linkedin).phase === "run2" && (await notCounted(uf1.id))?.state === "fixed",
      JSON.stringify({ phase: pullLinks(sf.people_linkedin).phase, reason: sf.people_linkedin.reason, line: await notCounted(uf1.id) }));
    await inTx((c) => cancelClientRun(c, { runId: uf1.id, byName }));
    const uf2 = await toRun2();
    await notCountedLook(uf2.id);
    sf = await stepsOf(uf2.id);
    check("a second pull of the client's: refused the same way at run 2's start, waiting", pullLinks(sf.people_linkedin).gate?.retry?.tries === 1, sf.people_linkedin.reason);
    // The first-pass wait ended 2 hours ago (its 6 hours from 8 hours ago), the first refusal 2 hours ago: its hour is over.
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    await pool.query(
      `UPDATE client_run_steps SET links = jsonb_set(jsonb_set(jsonb_set(links, '{pull,gate,since}', to_jsonb($2::text)), '{pull,gate,retry,since}', to_jsonb($3::text)),
                                     '{pull,gate,retry,next_at}', to_jsonb($4::text)) WHERE id = $1`,
      [sf.people_linkedin.id, hoursAgo(8), hoursAgo(2), hoursAgo(0.01)]
    );
    const closedF = await notCountedLook(uf2.id);
    sf = await stepsOf(uf2.id);
    const line3 = await notCounted(uf2.id);
    const openF = (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = $1 AND status = ANY($2::text[])`, [UF, [...OPEN_STATUSES]])).n;
    check("past its deadline and still not counted: the step ends with run 1's end and why run 2 was not started, the line kept for our team, and the pull closes (the client's one open run with it)",
      sf.people_linkedin.status === "done" && sf.people_linkedin.reason_code === "not_counted" &&
        new RegExp(`^Run 1: Done: All matches pulled: .* Run 2 was not started: ${UF}'s companies could not be counted in time\\. It was tried again from \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC to \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC, and it did not clear\\.$`).test(sf.people_linkedin.reason) &&
        line3?.state === "open" && line3.owner === "our_team" && line3.severity === "partial" && (await atPulls(uf2.id)).length === 0 &&
        closedF?.status === "done" && /1 thing with our team/.test(closedF.note ?? "") && openF === 0,
      JSON.stringify({ step: [sf.people_linkedin.status, sf.people_linkedin.reason], line: line3, run: closedF && [closedF.status, closedF.note], openF }));
    await setSplit(split4u(20, 20, 30, 30));

    section("U9. The worker's part");
    const ws = source("scripts/enrich-worker.mjs");
    check("the worker lists client_runs_pull beside client_runs, so the click is refused on an older worker",
      PULL_CAPABILITY === "client_runs_pull" && /CAPABILITIES\.push\(CLIENT_RUNS_CAPABILITY\);[\s\S]{0,400}CAPABILITIES\.push\(PULL_CAPABILITY\);/.test(ws) &&
        same([...PULL_ENGINE_STEPS], ["companies_aiark", "companies_linkedin", "people_linkedin"]));
  } finally {
    for (const t of U_TAGS) {
      await cancelEngines(t);
      await cancelClayPulls(t);
    }
    await pool.query(`UPDATE client_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now()) WHERE client_tag = ANY($1::text[]) AND status = ANY($2::text[])`, [U_TAGS, [...OPEN_STATUSES]]);
    await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [U_LIVE_WS]);
    await setSetting("clay_search", { enabled: false, tags: [] });
    await setSetting(CLIENT_RUNS_SETTING_KEY, { enabled: true, triggers: { run_now: true, scheduled: false, onboarding: false }, steps: ALL_STEPS, pull: JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS.pull)) });
    await setSetting("new_lead_batches", { usd_per_credit: 0.03 });
    await forgetDemoQuota();
  }
}

// ── V. The one pull's routes (C2 stage 8): the plan, the click, an open pull as it stands, the history ──

const VA = tag("VA"); // the routes end to end on the stand-ins: the plan, the click, each stage as it stands, the close
const VB = tag("VB"); // a client that can't receive leads (status Paused): the click names the block first
const VH = tag("VH"); // the history: every kind of pull, newest first, its groups and its pages
/** The heartbeat as the routes read it (workerState): online, every capability a pull needs, demo Clay and demo AI Ark. */
const pullHeartbeat = (caps = PULL_CAPS) => ({
  ...LOADER.heartbeat({ capabilities: [...caps] }),
  info: { capabilities: [...caps], keys: {}, reoon: null, clay: CLAY_DEMO_INFO, aiark: { key: false, demo: true } },
});
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
/** Noon (UTC) a whole number of days ago, less some minutes: a day's deliveries never straddle midnight. */
const noonDaysAgo = (days, less = 0) => {
  const d = new Date();
  d.setUTCHours(12, 0, 0, 0);
  return new Date(d.getTime() - days * 86_400_000 - less * 60_000).toISOString();
};

async function partV() {
  const T = LOADER.T;
  const { GET: planRoute, POST: clickRoute } = await LOADER.route("pull");
  const historyRoute = (await LOADER.route("pull/history")).GET;
  const mapsRoutes = await LOADER.route("pull/maps");
  const mapsCancelRoute = (await LOADER.route("pull/maps/cancel")).POST;
  const pullWords = await LOADER.srcModule("lib/pull/words.ts");
  const pullServer = await LOADER.srcModule("lib/pull/server.ts");
  const { pullHref } = await LOADER.srcModule("lib/pull/href.ts");
  const tx = createDemoTransport({ companiesPerPlace: 40 });
  const cf = demoClient(tx);
  for (const [t, city] of [[VA, "Peoria"], [VB, "Pekin"], [VH, "Normal"]]) {
    await addReceiver(t, [IL(city)]);
    await addClayLists(t, city);
  }
  await pool.query(`UPDATE client_tags SET status = 'Paused' WHERE tag = $1`, [VB]);
  await addToList("company_pipeline", [VA, VB, VH]);
  await addToList("people_pipeline", [VA, VB, VH]);
  await setSetting("clay_search", { enabled: true, tags: [VA, VB, VH], run_sizes: { people: 30, companies: 30 }, page_size: 100, reserve_pct: 15 });
  // Lead runs and A4 off, as production has them: a pull reads none of it.
  await setSetting(CLIENT_RUNS_SETTING_KEY, {
    enabled: false, triggers: { run_now: false, scheduled: false, onboarding: false }, steps: Object.fromEntries(SWITCHED_STEPS.map((s) => [s, false])),
    pull: JSON.parse(JSON.stringify(CLIENT_RUNS_DEFAULTS.pull)),
  });
  await setSetting("new_lead_batches", { usd_per_credit: null });
  await forgetDemoQuota();
  T.worker = pullHeartbeat();
  T.role = "manager";
  T.audits.length = 0;
  const look = async (id) => {
    await dueNow(id);
    return advanceClientRun(pool, id, await ctxFor(tx, { capabilities: PULL_CAPS }));
  };
  const plan = (query) => LOADER.call(planRoute, { query });
  const click = (body) => LOADER.call(clickRoute, { body });
  const history = (query) => LOADER.call(historyRoute, { query });
  const progressOf = async (t) => (await plan({ tag: t, mode: "demo" })).body.progress;
  const runsOf = async (t) => (await one(`SELECT count(*)::int AS n FROM client_runs WHERE client_tag = $1`, [t])).n;
  try {
    section("V1. Who may call the one pull's routes and the Maps pull's: no session 401, a viewer 403, and nothing made");
    const calls = [
      () => plan({ tag: VA }),
      () => click({ tag: VA, size: 500, mode: "demo" }),
      () => history({ tag: VA }),
      () => LOADER.call(mapsRoutes.GET, { query: { tag: VA } }),
      () => LOADER.call(mapsRoutes.POST, { body: { tag: VA } }),
      () => LOADER.call(mapsCancelRoute, { body: { request_id: randomUUID() } }),
    ];
    const codes = [];
    for (const role of [null, "viewer"]) {
      T.role = role;
      for (const c of calls) codes.push((await c()).status);
    }
    T.role = "manager";
    check("401 for each without a session, 403 for each for a viewer, and no run made",
      same(codes, [401, 401, 401, 401, 401, 401, 403, 403, 403, 403, 403, 403]) && (await runsOf(VA)) === 0 && T.audits.length === 0, JSON.stringify(codes));

    section("V2. GET /api/pull: the plan for one click, read only, as the click will check it");
    const bad = [
      await plan({ tag: "not a tag!" }), await plan({ tag: VA, size: "0" }), await plan({ tag: VA, size: "50001" }), await plan({ tag: VA, size: "2.5" }),
      await plan({ tag: VA, size: "many" }), await plan({ tag: VA, mode: "preview" }),
    ];
    check("a bad tag, size or mode: 400 each, in words", bad.every((r) => r.status === 400) && bad[1].body.error === "size must be a whole number from 1 to 50,000" &&
      bad[5].body.error === "mode must be live or demo", JSON.stringify(bad.map((r) => [r.status, r.body.error])));
    const p = await plan({ tag: VA, mode: "demo" });
    const b = p.body;
    check("the setting's size (500) split 20/20/30/30, every stage would run with its version, the presets and the wait offered, nothing in the way",
      p.status === 200 && b.ready === true && b.size === 500 && b.mode === "demo" && same(b.plan.shares, split4u(100, 100, 150, 150)) && b.plan.order.join() === PULL_STAGES.join() &&
        PULL_STAGES.every((k) => b.plan.stages[k].will === "run" && b.plan.stages[k].size === b.plan.shares[k] && b.plan.stages[k].label === pullWords.PULL_STAGE_LABEL[k] &&
          typeof b.plan.versions[k] === "string" && b.plan.stages[k].step === STAGE_STEP[k]) &&
        b.plan.nothing === false && b.plan.nothingText === null && b.planError === null &&
        same(b.settings, { size: 500, presets: [100, 250, 500, 1000, 2500], split: split4u(20, 20, 30, 30), firstPassHours: 6, min: 1, max: 50000, on: true }) &&
        same(b.blockers, []) && b.open === null && b.progress === null && b.client?.tag === VA,
      JSON.stringify({ shares: b.plan?.shares, stages: b.plan && Object.values(b.plan.stages).map((s) => [s.stage, s.will, s.size, s.code]), blockers: b.blockers, settings: b.settings }));
    check("the page's stage words are the engine's, word for word (pull.mjs STAGE_WORDS)", same(pullWords.PULL_STAGE_LABEL, STAGE_WORDS));
    check("the engines' modes: demo ready for both (the From picker), live for neither (no key on the worker), each saying why",
      b.modes.demo.ready === true && b.modes.demo.aiark.ready && b.modes.demo.clay.ready && b.modes.live.ready === false &&
        /AIARK_API_KEY/.test(b.modes.live.aiark.why) && /CLAY_API_KEY/.test(b.modes.live.clay.why), JSON.stringify(b.modes));
    const ai = b.plan.stages.aiark_companies.plan;
    check("AI Ark in credits: about 0.1 a company, its brake over every part, the demo account's credits left, the floor; Clay's allowance in the pull's mode (not read yet)",
      b.aiark.perCompany === 0.1 && b.aiark.brake === companyChainBrake(100, ai.searches, ai.part_size) && b.aiark.brake > 0 && typeof b.aiark.creditsLeft === "number" &&
        b.aiark.creditsError === null && b.aiark.minBalance === settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).company_pipeline.min_balance &&
        b.aiark.lowBalance === null &&
        b.allowance?.workspace === DEMO_WORKSPACE.id && b.allowance.known === false && b.allowance.reservePct === 15,
      JSON.stringify({ aiark: b.aiark, allowance: b.allowance }));
    check("no receive block; the worker as its heartbeat says; the Maps pull not connected (nothing asked of the scraper app); the count's seam (AI Ark's count kept, Clay's to come)",
      same(b.receive, { block: null, refusal: null }) && b.worker?.online === true && b.worker.pulls === true && b.worker.atCompanies === true && same(b.worker.aiark, { key: false, demo: true }) &&
        b.maps.state === "not_connected" && b.maps.connected === false && b.maps.label === "Not connected yet" &&
        b.maps.why === "Not connected yet: GMAPS_UI_URL and MAPS_RUN_KEY are not set on this web service, so nothing is asked of the scraper app." &&
        b.maps.blockers.some((x) => x.code === "card_unchecked") && b.count.aiark.route === "/api/companies/count" && b.count.clay === null && b.count.run2Ready === 0,
      JSON.stringify({ receive: b.receive, worker: b.worker, maps: b.maps, count: b.count }));
    const live = (await plan({ tag: VA, size: "1000", mode: "live" })).body;
    check("live with neither engine's key on the worker: nothing would run, said as the button's blocker without 'so nothing was started'; no AI Ark balance read for a skipped stage",
      live.size === 1000 && live.plan.nothing === true && live.blockers.some((x) => x.startsWith("Nothing would run: ")) && live.blockers.every((x) => !/so nothing was started/.test(x)) &&
        live.aiark.creditsLeft === null && live.aiark.brake === 0, JSON.stringify(live.blockers));
    T.worker = pullHeartbeat(WORKER_CAPS);
    const old = (await plan({ tag: VA, mode: "demo" })).body;
    T.worker = null;
    const none = (await plan({ tag: VA, mode: "demo" })).body;
    T.worker = pullHeartbeat();
    await setSetting(CLIENT_RUNS_SETTING_KEY, { triggers: { run_now: false, scheduled: false, onboarding: false, pull: false } });
    const offB = (await plan({ tag: VA, mode: "demo" })).body;
    await setSetting(CLIENT_RUNS_SETTING_KEY, { triggers: { run_now: false, scheduled: false, onboarding: false } });
    check("why the button can't start, in words: a worker without pulls, no worker, pulls switched off",
      old.blockers.includes("The worker running now doesn't do pulls yet. Deploy the latest worker.") && none.worker === null &&
        none.blockers.includes("No enrichment worker has run yet, so no pull can start.") && offB.settings.on === false &&
        offB.blockers.includes("Pulls are off. An admin can switch them on in the pipeline settings (Settings on the Companies tab, under Pulls)."),
      JSON.stringify([old.blockers, none.blockers, offB.blockers]));

    section("V3. POST /api/pull: the click's refusals through the route, each in words with its code, nothing written");
    const r = {};
    r.noMode = await click({ tag: VA, size: 500 });
    r.badMode = await click({ tag: VA, size: 500, mode: "preview" });
    r.badBlock = await click({ tag: VA, size: 500, mode: "demo", receive_block: 5 });
    r.notObject = await click([VA]);
    r.badTag = await click({ tag: "not a tag!", size: 500, mode: "demo" });
    r.size = await click({ tag: VA, size: 0, mode: "demo" });
    r.sizeText = await click({ tag: VA, size: "500", mode: "demo" });
    r.changed = await click({ tag: VA, size: 500, mode: "demo", versions: { ...b.plan.versions, run1: "a version this plan never had" } });
    r.notClient = await click({ tag: tag("VNOPE"), size: 500, mode: "demo" });
    r.blocked = await click({ tag: VB, size: 500, mode: "demo" });
    r.wrongBlock = await click({ tag: VB, size: 500, mode: "demo", receive_block: "status Active" });
    T.worker = pullHeartbeat(WORKER_CAPS);
    r.oldWorker = await click({ tag: VA, size: 500, mode: "demo" });
    T.worker = pullHeartbeat();
    const codesV3 = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, `${v.status}:${v.body.code ?? ""}`]));
    check("a bad body (mode, receive_block, not an object, tag): 400; the click's own refusals with their codes: the size, the plan moved, not a client, the block not named, the worker",
      same(codesV3, {
        noMode: "400:", badMode: "400:", badBlock: "400:", notObject: "400:", badTag: "400:", size: "400:size", sizeText: "400:size", changed: "409:changed",
        notClient: "404:not_client", blocked: "409:receive_block", wrongBlock: "409:receive_block", oldWorker: "409:worker_old",
      }), JSON.stringify(codesV3));
    check("... in plain words: the block named for the second confirm; the plan moved, with changed",
      r.blocked.body.block === "status Paused" &&
        r.blocked.body.error === `${VB} can't receive leads now (status Paused), so nothing was started: a pull only fills the database (nothing goes into campaigns), and it starts once the click confirms this.` &&
        r.changed.body.changed === true && r.changed.body.error.startsWith(`${VA}'s pull changed since this page planned it (Run 1 (people in the client's places)`) &&
        r.noMode.body.error === "mode must be live or demo (the engines' mode)", JSON.stringify([r.blocked.body, r.changed.body.error]));
    check("... and nothing was written for any of them, nor an audit line", (await runsOf(VA)) === 0 && (await runsOf(VB)) === 0 && T.audits.length === 0);
    const vbPlan = (await plan({ tag: VB, mode: "demo" })).body;
    check("the page reads the block before the click: shown beside the button, not a blocker (a pull only fills the database)",
      vbPlan.receive.block === "status Paused" && vbPlan.receive.refusal === null && same(vbPlan.blockers, []), JSON.stringify({ receive: vbPlan.receive, blockers: vbPlan.blockers }));
    const vbOk = await click({ tag: VB, size: 100, mode: "demo", receive_block: "status Paused" });
    check("named with the click, the pull starts, the block kept on the run",
      vbOk.status === 201 && vbOk.body.created === true && vbOk.body.run?.trigger === "pull" && (await runRow(vbOk.body.run.id)).settings.pull.receive_block === "status Paused",
      JSON.stringify(vbOk.body));
    await inTx((c) => cancelClientRun(c, { runId: vbOk.body.run.id, byName: "Made-Up Manager" }));
    await pool.query(`UPDATE client_tags SET status = 'Churned' WHERE tag = $1`, [VB]);
    const churned = await click({ tag: VB, size: 100, mode: "demo", receive_block: "status Churned" });
    const churnedPlan = (await plan({ tag: VB, mode: "demo" })).body;
    check("a churned client: refused outright, named or not, and the plan's blockers say so",
      churned.status === 409 && churned.body.code === "churned" && churnedPlan.receive.refusal?.code === "churned" &&
        churnedPlan.blockers.some((x) => x.startsWith(`${VB} has churned (its status is Churned): a pull would spend`)), JSON.stringify([churned.body, churnedPlan.blockers]));

    section("V4. The click: one pull, its audit line, a second click gets it back");
    T.audits.length = 0;
    const made = await click({ tag: VA, size: 500, mode: "demo", versions: b.plan.versions, receive_block: null });
    const va = made.body.run;
    const again = await click({ tag: VA, size: 250, mode: "demo" });
    const vaRow = await runRow(va?.id);
    check("201: queued, trigger pull, live with the demo engines kept on the run, its four steps in order, who clicked from the session, its versions",
      made.status === 201 && made.body.created === true && va.trigger === "pull" && va.mode === "live" && va.status === "queued" && va.open === true &&
        vaRow.settings.engine_mode === "demo" && same(vaRow.settings.pull.versions, b.plan.versions) && vaRow.requested_by === T.userId &&
        same(va.steps.map((s) => s.step), PULL_STEPS.map((x) => x.step)), JSON.stringify(made.body));
    check("the audit line: TAG: pull of up to 500 queued on the stand-ins (demo) (run ...)",
      T.audits.length === 1 && T.audits[0].action === "pull" && T.audits[0].performedBy === T.userId &&
        T.audits[0].details === `${VA}: pull of up to 500 queued on the stand-ins (demo) (run ${va.id})`, JSON.stringify(T.audits));
    check("a second click: 409 already_open with the pull going, saying so, nothing made",
      again.status === 409 && again.body.code === "already_open" && again.body.run?.id === va.id && again.body.error === `A pull of ${VA}'s is already going, so nothing new was started: one at a time.` &&
        (await runsOf(VA)) === 1 && T.audits.length === 1, JSON.stringify(again.body));
    const runNowRoute = (await LOADER.route("client-runs")).POST;
    const runNowOpen = [await LOADER.call(runNowRoute, { body: { tag: VA, mode: "preview" } }), await LOADER.call(runNowRoute, { body: { tag: VA, mode: "live" } })];
    check("Run now while the pull holds the client's one open run: 409 already_open with the pull, named a pull from the Clay tab (never a lead run), nothing made, no audit line",
      runNowOpen.every((x) => x.status === 409 && x.body.code === "already_open" && x.body.run?.id === va.id && x.body.run.trigger === "pull" &&
        x.body.error === `${VA} has a pull going (from the Clay tab), so nothing new was started: one run per client at a time.`) && (await runsOf(VA)) === 1 && T.audits.length === 1,
      JSON.stringify(runNowOpen.map((x) => x.body)));
    const open0 = (await plan({ tag: VA, mode: "demo" })).body;
    check("the plan while it is open: the run, its stages not started yet, the button saying one at a time, the links",
      open0.open?.id === va.id && open0.progress?.run.id === va.id && same(open0.progress.stages.map((s) => [s.stage, s.state]), [
        ["aiark_companies", "not_started"], ["clay_companies", "not_started"], ["run1", "not_started"], ["run2", "not_started"],
      ]) && open0.blockers.includes(`A pull of ${VA}'s is going: one at a time. The next one can start once it has ended.`) && open0.progress.links.run === `/leads/runs/${va.id}`,
      JSON.stringify({ stages: open0.progress?.stages, blockers: open0.blockers }));

    section("V5. The pull end to end on the stand-ins, as the button row shows it: the company searches, run 1, run 2's wait, run 2, the close");
    const rig = clayRig({ matches: 60 });
    await look(va.id);
    let pr = await progressOf(VA);
    check("first look: both company searches going side by side, run 1 and run 2 not started, each saying when it starts",
      pr.stages[0].state === "going" && /^Going: \d+ compan(y|ies) so far of up to 100, /.test(pr.stages[0].text) && pr.stages[1].state === "going" && pr.stages[1].pullId &&
        pr.stages[2].state === "not_started" && pr.stages[2].text === "Starts once both company searches have ended." && pr.stages[3].state === "not_started" &&
        pr.stages[3].text === "Starts after run 1, once the new companies have had their first pass (at most 6 hours after run 1 ends).", JSON.stringify(pr.stages));
    await driveClay(VA, rig.clientFor);
    await look(va.id);
    await driveClient(VA, cf);
    await look(va.id);
    pr = await progressOf(VA);
    const [run1] = await uPeoplePulls(VA);
    check("both company searches done, each in its words; run 1 going on its Clay pull",
      pr.stages[0].state === "done" && pr.stages[1].state === "done" && pr.stages[2].state === "going" && pr.stages[2].pullId === run1?.id &&
        /^Going: \d+ results? read of up to \d+, \d+ new (person|people)\.$/.test(pr.stages[2].text), JSON.stringify(pr.stages));
    await driveClay(VA, rig.clientFor);
    await look(va.id);
    await look(va.id);
    pr = await progressOf(VA);
    const vaRows = await uCompanyRows(va.id, VA);
    check("run 1 ended, in its own words; run 2 waits for the first pass, counting the rows still in work and naming its latest start",
      pr.stages[2].state === "done" && /^Done/.test(pr.stages[2].text) && pr.stages[3].state === "first_pass" &&
        new RegExp(`^Run 2 waits for the new companies' first pass: ${vaRows.length} of ${vaRows.length} still in work; it starts by \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC at the latest\\.$`).test(pr.stages[3].text) &&
        pr.run.stepViews.find((s) => s.step === "people_linkedin")?.pull?.phase === "gate" && pr.run.stepViews.find((s) => s.step === "people_linkedin").pull.gate.counts.rows === vaRows.length,
      JSON.stringify(pr.stages));
    for (const [i, x] of vaRows.entries()) await uWorked(VA, x.id, x.table_id, i + 1);
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE client_run_id = $1 AND run_status IN ('held', 'queued') AND NOT (id = ANY($2::bigint[]))`, [va.id, vaRows.map((x) => x.id)]);
    await look(va.id);
    const [, run2] = await uPeoplePulls(VA);
    pr = await progressOf(VA);
    check("the first pass done: run 2 going at the pull's own companies, its companies in words",
      pr.stages[3].state === "going" && pr.stages[3].pullId === run2?.id && /^Going: (role \d+ of \d+ · )?0 results read about \d+ compan(y|ies) · 0 new\.$/.test(pr.stages[3].text),
      JSON.stringify(pr.stages[3]));
    await driveClay(VA, rig.clientFor);
    pr = await progressOf(VA);
    check("run 2's pull ended, the step not looked at yet: the pull's own end in words, saying it moves on at the next look",
      pr.stages[3].state === "done" && /^Done: (role \d+ of \d+ · )?\d+ results? read about \d+ compan(y|ies) · \d+ new.*\. The pull moves on at the worker's next look\.$/.test(pr.stages[3].text),
      JSON.stringify(pr.stages[3]));
    await look(va.id);
    const after = (await plan({ tag: VA, mode: "demo" })).body;
    check("run 2 ended: the pull closed at once (no finishing wait); the button free again",
      (await runRow(va.id)).status === "done" && after.open === null && after.progress === null && same(after.blockers, []), JSON.stringify({ blockers: after.blockers, open: after.open?.status }));

    section("V6. The history of one client: the pull as one entry with its stages, its good emails counted now (not frozen at its close)");
    const tables = await inTx((c) => ensurePipelineTables(c, VA));
    const person = await one(`SELECT r.id FROM enrich_rows r WHERE r.source_id = $1 ORDER BY r.id LIMIT 1`, [run1.source_id]);
    const { rows: [inbox] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, 'crtest-va-inbox', '', 'done') RETURNING id`, [tables.inboxes]);
    await pool.query(
      `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', true, 'Made-up good email'),
              ($5, $2, $6, $4, 'general', true, 'Made-up good inbox')`,
      [person.id, vaRows[0].id, tables.people, VA, inbox.id, tables.inboxes]
    );
    pullServer.forgetLiveGoodEmails();
    const hv = await history({ tag: VA });
    const ent = hv.body.entries;
    check("one entry for the pull, none for the engine runs it started; its title, status, mode, who, sizes and what it used",
      hv.status === 200 && hv.body.ready === true && ent.length === 1 && ent[0].kind === "client_run" && ent[0].group === "pulls" && ent[0].id === va.id &&
        ent[0].title === "Pull of up to 500" && ent[0].status === "done" && ent[0].statusLabel === "Done" && ent[0].open === false && ent[0].mode === "demo" && ent[0].cancel === null &&
        ent[0].size === "up to 500: AI Ark 100 companies, Clay 100 companies, run 1 150, run 2 150 results" && ent[0].used.clayResults > 0 && hv.body.next === null && hv.body.anyOpen === false,
      JSON.stringify(ent));
    check("its four stages inside, named; its run page and the one section linked",
      same(ent[0].steps.map((s) => [s.step, s.status]), [["companies_aiark", "done"], ["companies_linkedin", "done"], ["people_linkedin", "done"], ["general_emails", "done"]]) &&
        ent[0].steps.every((s) => typeof s.label === "string" && s.label) && ent[0].links.run === `/leads/runs/${va.id}` && ent[0].links.section === pullHref(VA) &&
        pullHref(VA) === `/leads/clay?client=${VA}&clay=pull`, JSON.stringify(ent[0].steps));
    check("good emails counted now: the person and the general inbox found after the pull closed (its frozen totals have none)",
      ent[0].brought.goodEmails === 2 && ent[0].lines.includes("2 good emails so far") && !((await runRow(va.id)).totals.good_emails > 0), JSON.stringify(ent[0]));
    const tallied = await rolledBack(async (c) => tallyRun(c, va.id));
    check("... the same as a tally of the run would count now", tallied.good_emails === 2, JSON.stringify(tallied));
    // C6 build stage 10: an inbox found at a row later marked a duplicate is listed under its company's own row
    // (moved_from = the row it was found under). The pull that found it keeps counting it.
    const { rows: [own] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, 'crtest-va-own', '', 'done') RETURNING id`, [vaRows[0].table_id]);
    await pool.query(`UPDATE enrich_contacts SET company_row_id = $1, moved_from = $2 WHERE row_id = $3`, [own.id, vaRows[0].id, inbox.id]);
    pullServer.forgetLiveGoodEmails();
    const moved = (await history({ tag: VA })).body.entries[0];
    check("an inbox moved to its company's own row still counts for the pull that found it (by the row it was found under, as the tally counts)",
      moved.brought.goodEmails === 2 && moved.lines.includes("2 good emails so far") && (await rolledBack(async (c) => tallyRun(c, va.id))).good_emails === 2, JSON.stringify(moved.brought));
    await pool.query(`UPDATE enrich_contacts SET company_row_id = $1, moved_from = NULL WHERE row_id = $2`, [vaRows[0].id, inbox.id]);
    await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [own.id]);
    pullServer.forgetLiveGoodEmails();

    section("V7. The history merges every kind, newest first, with its own actions; a group per chip; 20 a page");
    const vh = await inTx((c) => ensurePipelineTables(c, VH));
    const series = randomUUID();
    const ins = async (sql, params) => (await pool.query(sql, params)).rows[0];
    const lead = await ins(
      `INSERT INTO client_runs (client_tag, trigger, mode, status, created_at, finished_at, totals, note) VALUES ($1, 'run_now', 'live', 'done', $2, $2, '{"companies": 3, "good_emails": 1}', 'Made-up lead run')
       RETURNING id::text AS id`, [VH, minutesAgo(60)]);
    const topup = await ins(
      `INSERT INTO aiark_runs (client_tag, mode, strategy, status, size_requested, filters, requests, pulled, with_email, credits_used, created_at, finished_at)
       VALUES ($1, 'demo', 'single', 'done', 50, '{"topup": {"pass": "made-up"}}', '[{}]', 20, 15, 25, $2, $2) RETURNING id::text AS id`, [VH, minutesAgo(50)]);
    const manual = await ins(
      `INSERT INTO aiark_runs (client_tag, mode, strategy, status, size_requested, filters, requests, pulled, with_email, credits_used, stop_reason, created_at, finished_at)
       VALUES ($1, 'demo', 'single', 'stopped', 40, '{}', '[{}]', 7, 6, 9, 'No more matches', $2, $2) RETURNING id::text AS id`, [VH, minutesAgo(40)]);
    const part1 = await ins(
      `INSERT INTO aiark_company_runs (client_tag, mode, status, size_requested, filters, requests, pulled, credits_used, progress, created_at, finished_at)
       VALUES ($1, 'demo', 'done', 100, '{}', '[{}]', 100, 10, $2, $3, $3) RETURNING id::text AS id`,
      [VH, JSON.stringify({ series: { id: series, part: 1, total: 150, before: 0, spent: 0, part_size: 100 } }), minutesAgo(30)]);
    const part2 = await ins(
      `INSERT INTO aiark_company_runs (client_tag, mode, status, size_requested, filters, requests, pulled, credits_used, progress, created_at, next_run_at)
       VALUES ($1, 'demo', 'queued', 50, '{}', '[{}]', 0, 0, $2, $3, now() + interval '1 day') RETURNING id::text AS id`,
      [VH, JSON.stringify({ series: { id: series, part: 2, total: 150, before: 100, spent: 10, part_size: 100 } }), minutesAgo(25)]);
    const looked = await ins(
      `INSERT INTO aiark_people_runs (client_tag, mode, status, max_people, companies, filters, created_at, next_run_at) VALUES ($1, 'demo', 'looked', 20, 8, '{}', $2, now() + interval '1 day')
       RETURNING id::text AS id`, [VH, minutesAgo(20)]);
    const clayCo = await ins(
      `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, fetched, written, created_at, finished_at) VALUES ($1, 'companies', 'demo', 'done', 30, 12, 9, $2, $2)
       RETURNING id::text AS id`, [VH, minutesAgo(10)]);
    const stamped = await ins(
      `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, filters, created_at, finished_at) VALUES ($1, 'people', 'demo', 'done', 30, $2, $3, $3)
       RETURNING id::text AS id`, [VH, JSON.stringify({ client_run: { id: lead.id, step: "people_linkedin" } }), minutesAgo(9)]);
    const mapsRun = await ins(
      `INSERT INTO maps_runs (client_tag, run_id, status, source, requested_by, counts, created_at, last_answer)
       VALUES ($1, 'crtest-maps-run-1', 'delivering', 'aiark_tab', $2, $3, $4, $5) RETURNING request_id::text AS request_id`,
      [VH, T.userId, JSON.stringify({ categories: 1, keywords: 2, keywords_excluded: 0, locations: 3, locations_skipped: 0, locations_merged: 0, searches: 6 }), minutesAgo(5),
        JSON.stringify({ at: minutesAgo(1), kind: "ok", http: 200, run: { run_id: "crtest-maps-run-1", status: "delivering", searches: { total: 6, waiting: 0, sent: 6, failed: 0 }, delivery: { chunks_buffered: 2, active_urls: 1, sending_paused: false } } })]);
    for (const [ext, at, runId, received, created] of [
      ["crtest-vh-1", minutesAgo(4), "crtest-maps-run-1", 25, 20], ["crtest-vh-2", minutesAgo(3), "crtest-maps-run-1", 10, 5],
      ["crtest-vh-3", noonDaysAgo(1), null, 7, 7], ["crtest-vh-4", noonDaysAgo(1, 5), null, 3, 1], ["crtest-vh-5", noonDaysAgo(2), null, 4, 2],
    ]) {
      await pool.query(
        `INSERT INTO enrich_sources (table_id, kind, external_id, label, received, created, duplicates, meta, created_at) VALUES ($1, 'maps', $2, 'Made-up places', $3, $4, $5, $6, $7)`,
        [vh.companies, ext, received, created, received - created, JSON.stringify(runId ? { run_id: runId } : {}), at]
      );
    }
    const h = (await history({ tag: VH })).body;
    const keys = h.entries.map((e) => e.key);
    const day = (m) => (m === 24 * 60 ? noonDaysAgo(1) : noonDaysAgo(2)).slice(0, 10);
    check("every kind, newest first: the Maps pull, the Clay pull, the people run, the company pull (one entry for its two parts), the AI Ark pull, the top-up, the lead run, then a day of Maps places each",
      same(keys, [
        `maps_run:${mapsRun.request_id}`, `clay_pull:${clayCo.id}`, `people_run:${looked.id}`, `company_pull:${part1.id}`, `aiark_run:${manual.id}`, `aiark_run:${topup.id}`,
        `client_run:${lead.id}`, `maps_places:${day(24 * 60)}`, `maps_places:${day(48 * 60)}`,
      ]) && !keys.includes(`clay_pull:${stamped.id}`) && h.next === null && h.anyOpen === true, JSON.stringify(keys));
    const by = Object.fromEntries(h.entries.map((e) => [e.kind === "aiark_run" ? `${e.kind}:${e.group}` : e.kind, e]));
    check("the company pull: its two parts in one entry, going, Cancel on its open part (the Companies tab's own cancel)",
      by.company_pull.parts === 2 && by.company_pull.open === true && by.company_pull.brought.companies === 100 && by.company_pull.used.credits === 10 &&
        same(by.company_pull.cancel, { route: "/api/companies/runs/cancel", body: { id: part2.id }, label: "Cancel" }) && by.company_pull.size === "up to 150 companies",
      JSON.stringify(by.company_pull));
    check("the people run waiting at its look: Buy and Cancel; the top-up and the AI Ark pull told apart; the Clay pull with its results; the lead run with its totals",
      same(by.people_run.buy, { route: "/api/companies/people/runs/buy", body: { id: looked.id }, label: "Buy" }) && by.people_run.cancel?.route === "/api/companies/people/runs/cancel" &&
        by["aiark_run:topups"].by === "the weekly top-up" && by["aiark_run:topups"].title === "Weekly top-up: AI Ark people" && by["aiark_run:people"].note === "No more matches" &&
        by["aiark_run:people"].cancel === null && by.clay_pull.used.clayResults === 12 && by.clay_pull.brought.companies === 9 && by.clay_pull.title === CLAY_LABELS.companies &&
        by.client_run.title === "Lead run (Run now)" && by.client_run.brought.goodEmails === 1 && by.client_run.links.section === null,
      JSON.stringify([by.people_run, by["aiark_run:topups"], by.clay_pull, by.client_run]));
    const days = h.entries.filter((e) => e.kind === "maps_places");
    check("the Maps pull with the places received with its run's id (counted here); Maps places that came on their own, one entry a day, never counted twice",
      by.maps_run.brought.places === 35 && by.maps_run.brought.companies === 25 && by.maps_run.statusLabel === "Delivering" && by.maps_run.open === true &&
        same(by.maps_run.cancel, { route: "/api/pull/maps/cancel", body: { request_id: mapsRun.request_id }, label: "Cancel" }) &&
        /35 places received here in 2 deliveries, 25 new\./.test(by.maps_run.lines[0]) && days[0].brought.places === 10 && days[0].brought.companies === 8 &&
        days[0].lines[0] === "10 places in 2 deliveries: 8 new, 2 already in the table." && days[1].brought.places === 4, JSON.stringify([by.maps_run, days]));
    const groups = {};
    for (const k of ["pulls", "companies", "people", "maps", "topups"]) groups[k] = (await history({ tag: VH, kind: k })).body.entries.map((e) => e.key);
    check("each chip keeps its own group: Pulls, Companies, People, Maps, Top-ups",
      same(groups.pulls, [`client_run:${lead.id}`]) && same(groups.companies, [`clay_pull:${clayCo.id}`, `company_pull:${part1.id}`]) &&
        same(groups.people, [`people_run:${looked.id}`, `aiark_run:${manual.id}`]) && same(groups.topups, [`aiark_run:${topup.id}`]) &&
        same(groups.maps, [`maps_run:${mapsRun.request_id}`, `maps_places:${day(24 * 60)}`, `maps_places:${day(48 * 60)}`]), JSON.stringify(groups));
    for (let i = 0; i < 22; i++) {
      await pool.query(
        `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, created_at, finished_at) VALUES ($1, 'people', 'demo', 'done', 10, $2, $2)`,
        [VH, minutesAgo(120 + i)]
      );
    }
    const page1 = (await history({ tag: VH })).body;
    const page2 = (await history({ tag: VH, before: page1.next })).body;
    const both = [...page1.entries, ...page2.entries].map((e) => e.key);
    check("20 a page: the next page goes on from the cursor, nothing twice, nothing missed, newest first throughout",
      page1.entries.length === 20 && typeof page1.next === "string" && page2.entries.length === 31 - 20 && page2.next === null && new Set(both).size === 31 &&
        [...page1.entries, ...page2.entries].every((e, i, a) => i === 0 || a[i - 1].at >= e.at), JSON.stringify({ n1: page1.entries.length, n2: page2.entries.length, next: page1.next }));
    const badH = [await history({ tag: "not a tag!" }), await history({ tag: VH, kind: "everything" }), await history({ tag: VH, before: "yesterday" })];
    check("a bad tag, kind or cursor: 400 each", badH.every((x) => x.status === 400), JSON.stringify(badH.map((x) => x.body)));

    section("V8. The run page's words for a pull: its trigger, the two runs of its people step, its money with no budget");
    const words = await LOADER.srcModule("lib/client-runs/words.ts");
    const view = (await LOADER.call((await LOADER.route("client-runs/[id]")).GET, { params: { id: va.id } })).body.run;
    const people = view.stepViews.find((s) => s.step === "people_linkedin");
    const lines = words.stepLines("people_linkedin", people.counts).found;
    check("the trigger is Pull; the people step's two runs as lines of their own; its record of the two pulls on the step's view",
      words.TRIGGER_LABEL.pull === "Pull" && lines.some((l) => /^Run 1 · \d+ results? read, \d+ new (person|people)/.test(l)) && lines.some((l) => /^Run 2 · asked about \d+ compan(y|ies)/.test(l)) &&
        people.pull?.phase === "run2" && people.pull.run1.id === run1.id && people.pull.run2.id === run2.id && view.engines.find((e) => e.id === run2.id)?.phase === "at_companies",
      JSON.stringify({ lines, pull: people.pull }));
    const React = await import(pathToFileURL(require.resolve("react")).href);
    const { renderToStaticMarkup } = await import(pathToFileURL(require.resolve("react-dom/server")).href);
    const parts = await LOADER.srcModule("components/client-runs/run-parts.tsx");
    const sections = await LOADER.srcModule("components/client-runs/run-sections.tsx");
    const html = (C, props) => renderToStaticMarkup(React.createElement(C, props));
    const money = html(parts.MoneyLine, { run: view });
    const cards = view.stepViews.map((x) => html(sections.StepCard, { run: view, step: x, engines: view.engines.filter((e) => e.step === x.step) })).join("");
    check("its money with no budget: what it spent of AI Ark's credits and Clay's results; its Clay pulls and company search linked to the one section; run 2's pull named",
      money.includes("No budget: a pull&#x27;s sizes come from its one size and the split") && money.includes(`${view.totals.clay_results} Clay search results used`) &&
        cards.includes(`href="/leads/clay?client=${VA}&amp;clay=pull"`) && cards.includes(`Run 2&#x27;s Clay pull ${run2.id.slice(0, 8)}`) && !cards.includes("section=pull-companies"),
      JSON.stringify([money, cards.slice(0, 400)]));
    const list = (await LOADER.call((await LOADER.route("client-runs")).GET, { query: { client: VA, trigger: "pull" } })).body;
    const listNone = (await LOADER.call((await LOADER.route("client-runs")).GET, { query: { client: VA, trigger: "run_now" } })).body;
    const listBad = await LOADER.call((await LOADER.route("client-runs")).GET, { query: { trigger: "other" } });
    check("the lead runs' list keeps one trigger: the pull under pull, none under Run now; another trigger is refused",
      list.history.some((x) => x.id === va.id) && listNone.history.every((x) => x.trigger === "run_now") && !listNone.history.some((x) => x.id === va.id) && listBad.status === 400,
      JSON.stringify({ pull: list.history?.map((x) => x.id), runNow: listNone.history?.length }));

    section("V9. The Clay tab's one section on these answers (C2 stage 9): what the card draws, the click it sends, the receive block's confirm, an open pull as its button row draws it, the history's pace and its Cancel");
    const page = await LOADER.srcModule("lib/pull/page.ts");
    const pparts = await LOADER.srcModule("components/pull/pull-parts.tsx");
    const React9 = await import(pathToFileURL(require.resolve("react")).href);
    const { renderToStaticMarkup: render9 } = await import(pathToFileURL(require.resolve("react-dom/server")).href);
    const html9 = (C, props) => render9(React9.createElement(C, props));
    /** Text as React writes it into the markup. */
    const esc = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
    const cancelRoute = (await LOADER.route("client-runs/cancel")).POST;
    const openOf = async (t) => (await one(`SELECT id::text AS id FROM client_runs WHERE client_tag = $1 AND status = ANY($2::text[])`, [t, [...OPEN_STATUSES]]))?.id ?? null;
    const p9 = (await plan({ tag: VA, mode: "demo" })).body;
    check("the split the card shows under the size is the click's own: the route's shares from its size and split; nothing in the way",
      same(page.splitOf(p9.size, p9.settings.split, p9.settings), p9.plan.shares) && page.pullRefusal(p9, { size: p9.size, mode: "demo" }) === null &&
        same(page.splitOf(1001, p9.settings.split, p9.settings), (await plan({ tag: VA, mode: "demo", size: "1001" })).body.plan.shares),
      JSON.stringify({ shares: p9.plan.shares, blockers: p9.blockers }));
    const stagesHtml = html9(pparts.StageList, { answer: p9, aiArkLink: "/leads/ai-ark", onOpenClay: () => {} });
    check("its three rows as drawn: every stage with its chip and what it would use, from the route's plan",
      same(page.stageRows(p9).map((x) => x.stages.map((st) => st.stage)), [["aiark_companies", "clay_companies"], ["run1"], ["run2"]]) &&
        PULL_STAGES.every((k) => stagesHtml.includes(esc(p9.plan.stages[k].label)) && stagesHtml.includes(esc(page.stageSizeWords(p9.plan.stages[k])))) &&
        stagesHtml.split(">Will run<").length - 1 === PULL_STAGES.filter((k) => p9.plan.stages[k].will === "run").length,
      stagesHtml.slice(0, 600));
    const box9 = page.costBox(p9);
    const boxHtml = html9(pparts.CostBoxView, { box: box9 });
    const ask9 = page.confirmText(p9);
    check("the cost box and the one confirm from the route's answer: AI Ark's companies in credits with its brake, each Clay stage's results, the total, what follows; drawn as said",
      box9.aiark[0].startsWith(`Up to ${p9.plan.stages.aiark_companies.size} companies: about `) && box9.aiark[0].includes(`at most ${p9.aiark.brake} AI Ark credits`) &&
        box9.after[1] === `People inside ${VA}'s area then go to the email finders: about 2.9 paid calls a person.` &&
        [...box9.warnings, ...box9.aiark, ...box9.clay, ...box9.run2, ...box9.after].every((l) => boxHtml.includes(esc(l))) &&
        ask9.startsWith(`Pull up to 500 for ${VA} on the stand-ins (demo)?`) && PULL_STAGES.every((k) => ask9.includes(`${p9.plan.stages[k].label}: up to `)) &&
        ask9.includes(`In all (made up): up to ${page.clayTotal(p9)} of Clay's search results`),
      JSON.stringify({ box9, ask9 }));
    const body9 = page.clickBody(p9);
    const changed9 = await click({ ...body9, versions: { ...body9.versions, clay_companies: "a version this plan never had" } });
    check("the plan moved since the card read it: 409 changed, said as read it again and click again; nothing made",
      changed9.status === 409 && page.clickOutcome(changed9.status, changed9.body, body9).kind === "changed" &&
        page.clickOutcome(changed9.status, changed9.body, body9).message.endsWith("It was read again: check it and click again.") && (await openOf(VA)) === null,
      JSON.stringify(changed9.body));
    T.audits.length = 0;
    const made9 = await click(body9);
    const out9 = page.clickOutcome(made9.status, made9.body, body9);
    const again9 = await click(page.clickBody((await plan({ tag: VA, mode: "demo" })).body));
    check("the click the card sends (the plan's size, mode and versions, no block): 201, queued in its words; a second click gets the pull going back, said so, nothing more made",
      same(body9, { tag: VA, size: 500, mode: "demo", versions: p9.plan.versions, receive_block: null }) && made9.status === 201 && out9.kind === "started" &&
        out9.message.startsWith("Pull of up to 500 queued on the stand-ins (demo)") && again9.status === 409 && page.clickOutcome(again9.status, again9.body, body9).kind === "open" &&
        T.audits.length === 1 && (await openOf(VA)) === made9.body.run?.id,
      JSON.stringify([made9.body, again9.body]));
    await look(made9.body.run.id);
    const open9 = (await plan({ tag: VA, mode: "demo" })).body;
    const rows9 = page.progressRows(open9.progress);
    const progHtml = html9(pparts.ProgressView, { progress: open9.progress, onCancel: () => {} });
    check("the pull going, as the button row draws it: each stage's chip and line, the run page and the tables, Cancel the pull; the button saying one at a time",
      open9.open?.id === made9.body.run.id && rows9.length === 4 && rows9.every((x, i) => x.stage === PULL_STAGES[i] && x.chip.label === page.STATE_CHIP[open9.progress.stages[i].state].label) &&
        rows9[0].chip.label === "Going" && rows9.every((x) => progHtml.includes(esc(x.text))) && progHtml.includes("Cancel the pull") &&
        progHtml.includes(`href="/leads/runs/${made9.body.run.id}"`) && progHtml.includes(`href="${open9.progress.links.companies}"`) &&
        page.pullRefusal(open9, { size: 500, mode: "demo" }) === `A pull of ${VA}'s is going: one at a time. The next one can start once it has ended.`,
      JSON.stringify(rows9));
    const h9 = (await history({ tag: VA })).body;
    const e9 = h9.entries.find((x) => x.id === made9.body.run.id);
    check("the history while it goes: read every 5 s; the pull's entry with its Cancel (one of the history's own routes), drawn with it, its confirm Cancel the pull's",
      page.historyPollMs(h9) === 5000 && e9?.open === true && page.actionAllowed(e9.cancel) && e9.cancel.route === "/api/client-runs/cancel" &&
        html9(pparts.HistoryEntryRow, { entry: e9, onAct: () => {} }).includes("Cancel the pull") && page.actionConfirm(e9, "cancel") === page.cancelRunConfirm(VA, "pull"),
      JSON.stringify(e9));
    const cancelled9 = await LOADER.call(cancelRoute, { body: e9.cancel.body });
    const h9b = (await history({ tag: VA })).body;
    const after9 = (await plan({ tag: VA, mode: "demo" })).body;
    check("its Cancel as the history's button sends it: the pull cancelled; the history read every 20 s again; the card's button free",
      cancelled9.status === 200 && cancelled9.body.cancelled === true && (await runRow(made9.body.run.id)).status === "cancelled" && page.historyPollMs(h9b) === 20000 &&
        after9.open === null && same(after9.blockers, []) && page.pullRefusal(after9, { size: after9.size, mode: "demo" }) === null,
      JSON.stringify({ cancel: cancelled9.body, blockers: after9.blockers }));
    // A block that came after the card read the plan, then the block shown and named.
    await pool.query(`UPDATE client_tags SET status = 'Active' WHERE tag = $1`, [VB]);
    const pbFree = (await plan({ tag: VB, mode: "demo" })).body;
    await pool.query(`UPDATE client_tags SET status = 'Paused' WHERE tag = $1`, [VB]);
    const late = await click(page.clickBody(pbFree));
    const pb = (await plan({ tag: VB, mode: "demo" })).body;
    const bodyB = page.clickBody(pb);
    const madeB = await click(bodyB);
    check("a client that can't receive leads: a block that came after the card read the plan is refused (409 receive_block, read again); then the card names it, the second confirm names it, the click sends it, and the pull starts",
      pbFree.receive.block === null && page.receiveConfirm(pbFree) === null && late.status === 409 && page.clickOutcome(late.status, late.body, page.clickBody(pbFree)).kind === "block" &&
        pb.receive.block === "status Paused" &&
        page.receiveConfirm(pb) === `${VB} can't receive leads now (status Paused). A pull only fills the database: nothing goes into campaigns. Pull anyway?` &&
        bodyB.receive_block === "status Paused" && madeB.status === 201 && page.clickOutcome(madeB.status, madeB.body, bodyB).kind === "started",
      JSON.stringify({ free: pbFree.receive, late: late.body, receive: pb.receive, made: madeB.body }));
    const cancelB = await LOADER.call(cancelRoute, { body: { id: madeB.body.run.id } });
    check("... and is cancelled the same way", cancelB.status === 200 && (await openOf(VB)) === null, JSON.stringify(cancelB.body));
    await pool.query(`UPDATE client_tags SET status = 'Churned' WHERE tag = $1`, [VB]);
  } finally {
    for (const t of [VA, VB, VH]) {
      await cancelEngines(t);
      await cancelClayPulls(t);
    }
    await pool.query(`DELETE FROM maps_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
    T.worker = null;
    await setSetting("clay_search", { enabled: false, tags: [] });
    await forgetDemoQuota();
  }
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
  // The first company is marked a duplicate of the fourth once the run has taken it (the backfill's --apply, or a
  // takeover, while the run is open): the people found there are listed under the fourth (C6 build stage 10).
  await pool.query(`UPDATE enrich_companies SET duplicate_of = $2 WHERE row_id = $1`, [rowA, rowX]);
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
  const atA = await all(
    `SELECT k.company_row_id::bigint AS under, k.moved_from::bigint AS moved, k.usable FROM aiark_people_candidates c JOIN enrich_contacts k ON k.row_id = c.row_id
      WHERE c.run_id = $1 AND c.company_row_id = $2`,
    [run.id, rowA]
  );
  check("... though it was marked a duplicate of another row once the run took it: its person is listed under that row (moved_from it) and still counts as its find, so nobody else is bought there",
    atA.length === 1 && Number(atA[0].under) === rowX && Number(atA[0].moved) === rowA && atA[0].usable === true, JSON.stringify(atA));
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
  // The overflow rule (scripts/lib/campaign-overflow.mjs): a full Google + Custom campaign and its 2.
  const dupPlan = (gc2Leads, fullLeads = 53_120) => ({ [M]: [camp(955, `${M}: Google + Custom (Cleaning Client)`, fullLeads), camp(956, `${M}: Outlook (Cleaning Client)`, 3),
    camp(957, `${M}: Google + Custom 2 (Cleaning Client)`, gc2Leads)] });
  net.plan = dupPlan(0);
  const dupOff = await push.campaignRoom(pool, { tag: M });
  await putSetting("campaign_overflow", { enabled: true, tags: [M] });
  const dupOn = await push.campaignRoom(pool, { tag: M });
  net.plan = dupPlan(undefined);
  const dupNoCount = await push.campaignRoom(pool, { tag: M });
  net.plan = dupPlan(60_000);
  const dupFull = await push.campaignRoom(pool, { tag: M });
  net.plan = { [M]: [...dupPlan(0)[M].slice(0, 2), { ...camp(957, `${M}: Google + Custom 2 (Cleaning Client)`, 0), status: "paused" }] };
  const dupPaused = await push.campaignRoom(pool, { tag: M });
  await putSetting("campaign_overflow", { enabled: false });
  check("a full Google + Custom campaign and its 2, the overflow switch off: no_campaign, as today",
    dupOff.code === "no_campaign" && dupOff.reason.includes("2 Google + Custom campaigns on"), JSON.stringify(dupOff));
  check("... the switch on: ok, the room measured over Outlook and the 2 (the full one left out, named), so the run buys",
    dupOn.ok === true && dupOn.code === "ok" && same(dupOn.campaigns.map((c) => c.id), ["956", "957"]) && dupOn.room === 49_997 &&
      (dupOn.left_out ?? "").includes("(Google + Custom leads go to #957: under the 50,000 cap)"), JSON.stringify(dupOn));
  check("... the 2's count missing: no_campaign as today (nothing bought), the rule's reason given", dupNoCount.code === "no_campaign" &&
    dupNoCount.reason.includes("2 Google + Custom campaigns on") && dupNoCount.reason.includes("the overflow rule could not decide: #957's lead count is not known"),
    JSON.stringify(dupNoCount));
  check("... both full: the newest is picked, and the run is full, naming it", dupFull.code === "full" &&
    dupFull.reason.startsWith(`${M}: Google + Custom 2 (Cleaning Client) holds 50,000 leads or more`) && /\. Add a campaign named/.test(dupFull.reason), JSON.stringify(dupFull));
  check("... the 2 paused: the full one is picked (open beats paused), and the full answer says to start the 2",
    dupPaused.code === "full" && dupPaused.reason.startsWith(`${M}: Google + Custom (Cleaning Client) holds 50,000 leads or more`) &&
      dupPaused.reason.includes(`new leads would be held back. Start ${M}: Google + Custom 2 (Cleaning Client) (paused), add a campaign named "${M}: …" or make room`),
    JSON.stringify(dupPaused));

  section("M2. A run's new AI Ark leads into the client's campaigns: one forced batch, never twice");
  net.plan = { [M]: [camp(951, `${M}: Google + Custom`, 12_000)] };
  const id = randomUUID().slice(0, 6);
  const leadIds = {};
  for (const [k, email, esp] of [["a", `a-${id}@acme-${id}.${TEST_HOST}`, "Google"], ["b", `b-${id}@acme-${id}.${TEST_HOST}`, "Google"], ["mime", `m-${id}@mimecast-${id}.${TEST_HOST}`, "Mimecast"],
    ["free", `crtest-free-${id}@gmail.com`, "Google"], ["taken", `t-${id}@acme-${id}.${TEST_HOST}`, "Google"], ["kept", `k-${id}@acme-${id}.${TEST_HOST}`, "Google"]]) {
    leadIds[k] = (await one(`INSERT INTO leads (email, first_name, last_name, company, esp, source) VALUES ($1, 'Made', 'Up', 'Acme', $2, 'AI Ark') RETURNING id::text AS id`, [email, esp])).id;
  }
  createdLeads.push(...Object.values(leadIds));
  // The lead on the client's keep-out list (client_keep_out, migration 173): dropped, never in the batch.
  await pool.query(
    `INSERT INTO client_keep_out (client_tag, email, scope, reason, note, created_by) VALUES ($1, $2, 'client', 'made-up test row', 'test-client-runs', 'test-client-runs')`,
    [M, `k-${id}@acme-${id}.${TEST_HOST}`]
  );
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
  check("the Mimecast address and the free-mail lead (no B2C campaign) held, the lead already in a push and the one on the keep-out list dropped",
    out.body.held === 2 && out.body.dropped === 2 && /Mimecast/.test(out.body.held_why) && /no B2C campaign/.test(out.body.held_why) &&
      !(pb?.selected_ids ?? []).map(String).includes(leadIds.kept), JSON.stringify(out.body));
  const step = (await one(`SELECT links FROM client_run_steps WHERE run_id = $1 AND step = 'push'`, [crun.id])).links.push;
  check("the push step keeps the add handled, the batch, what was pushed, held (with examples) and dropped", same(step.rounds, [batch]) && same(step.batches, [out.body.batch]) &&
    step.pushed === 2 && step.dropped === 2 && Object.values(step.held).reduce((a, b) => a + b, 0) === 2 && Object.values(step.samples).flat().includes(leadIds.mime) &&
      !Object.values(step.samples).flat().includes(leadIds.kept), JSON.stringify(step));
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

  section("M2b. The overflow rule in a run's push (the room check is M1's): the adds go to the 2; a duplicate it can't decide holds them, as today");
  // Its own made-up client: one open run per client, and M's run is still going (M3, M4).
  const OV = tag("OV");
  await addReceiver(OV, [IL("Joliet")], { b2b: BISON_HOST, originals: false });
  await addToList("promotion", [OV]);
  const ovPlan = (gc2Leads) => [camp(958, `${OV}: Google + Custom (Cleaning Client)`, 53_120), camp(959, `${OV}: Outlook (Cleaning Client)`, 3),
    camp(960, `${OV}: Google + Custom 2 (Cleaning Client)`, gc2Leads)];
  /** A live run of OV's whose people search added a Google and a Microsoft business inbox, its push step going. */
  const ovRun = async (label) => {
    const sfx = randomUUID().slice(0, 6);
    const ids = {};
    for (const [k, esp] of [["google", "Google"], ["outlook", "Microsoft"]]) {
      ids[k] = (await one(`INSERT INTO leads (email, first_name, last_name, company, esp, source) VALUES ($1, 'Made', 'Up', 'Acme', $2, 'AI Ark') RETURNING id::text AS id`,
        [`${k}-${sfx}@ov-${sfx}.${TEST_HOST}`, esp])).id;
    }
    createdLeads.push(...Object.values(ids));
    const run = await one(
      `INSERT INTO client_runs (client_tag, trigger, mode, status, requested_by, started_at) VALUES ($1, 'run_now', 'live', 'running', $2, now()) RETURNING *`,
      [OV, USER]
    );
    const ovPull = await inTx((c) => createRun(c, { tag: OV, mode: "live", strategy: "single", size: 2, filters: { client_run: { id: run.id, step: "people_aiark" } }, requests: [{}] }));
    await pool.query(`UPDATE aiark_runs SET status = 'done', pulled = 2, finished_at = now() WHERE id = $1`, [ovPull.id]);
    const add = (await one(
      `INSERT INTO upload_batches (filename, total_rows, status, duplicate_strategy, batch_type, source_label, add_tags, aiark_run_id, completed_at)
       VALUES ($1, 2, 'complete', 'skip', 'leads', 'AI Ark', $2, $3, now()) RETURNING id::text AS id`,
      [`crtest add ${label}`, [OV], ovPull.id]
    )).id;
    createdBatches.push(add);
    for (const [k, leadId] of Object.entries(ids)) {
      const { rows: [row] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [ovPull.table_id, `crtest:ov:${k}:${sfx}`]);
      await pool.query(
        `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
         VALUES ($1, 'outcome', $2, 'done', '"Ready to add"', 'Ready to add'),
                ($1, $3, $2, 'done', jsonb_build_object('added', true, 'lead_id', $4::text, 'batch_id', $5::text), 'Added')`,
        [row.id, ovPull.table_id, ADD_COLUMN, leadId, add]
      );
    }
    await pool.query(
      `INSERT INTO client_run_steps (run_id, step, position, lane, status, engine, engine_ids, started_at, finished_at)
       VALUES ($1, 'people_aiark', 1, 1, 'done', 'aiark_runs', $2::jsonb, now(), now()), ($1, 'push', 8, 1, 'running', 'push_batches', '[]', now(), NULL)`,
      [run.id, JSON.stringify([ovPull.id])]
    );
    return { run, add, ids };
  };
  await putSetting("campaign_overflow", { enabled: true, tags: [OV] });
  net.plan[OV] = ovPlan(0);
  const ov1 = await ovRun("overflow decided");
  const ovOut1 = await push.pushRunLeads(pool, { runId: ov1.run.id });
  const ovBatch1 = ovOut1.body.batch ? await one(`SELECT * FROM push_batches WHERE id = $1`, [ovOut1.body.batch]) : null;
  check("the switch on: ONE batch naming Outlook and the 2 (google_custom), never the full campaign, which is left out with why; both new leads pushed",
    ovOut1.status === 200 && ovBatch1 && same(ovBatch1.campaigns.map((x) => [String(x.id), x.routing?.covers]), [["959", ["outlook"]], ["960", ["google_custom"]]]) &&
      same([...ovBatch1.selected_ids].map(String).sort(), Object.values(ov1.ids).sort()) && ovOut1.body.pushed === 2 && ovOut1.body.held === 0 &&
      (ovOut1.body.left_out ?? "").includes(`${OV}: Google + Custom (Cleaning Client) on ${BISON_HOST} (Google + Custom leads go to #960: under the 50,000 cap)`),
    JSON.stringify({ out: ovOut1.body, campaigns: ovBatch1?.campaigns }));
  await pool.query(`UPDATE client_runs SET status = 'done', finished_at = now() WHERE id = $1`, [ov1.run.id]);
  net.plan[OV] = ovPlan(undefined);
  const ov2 = await ovRun("overflow undecided");
  const ovOut2 = await push.pushRunLeads(pool, { runId: ov2.run.id });
  const ovStep2 = (await one(`SELECT links FROM client_run_steps WHERE run_id = $1 AND step = 'push'`, [ov2.run.id])).links?.push;
  check("the 2's count missing: today's clash, every lead of the add held with the rule's reason, the add handled (no 409, nothing left to ask again)",
    ovOut2.status === 200 && ovOut2.body.batch === null && ovOut2.body.pushed === 0 && ovOut2.body.held === 2 &&
      (ovOut2.body.held_why ?? "").includes(`no campaign could be picked as the export popup picks them: 2 Google + Custom campaigns on ${BISON_HOST} ` +
        "(the overflow rule could not decide: #960's lead count is not known)") &&
      same(ovStep2?.rounds, [ov2.add]) && (await one(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = $1`, [OV])).n === 1,
    JSON.stringify({ out: ovOut2.body, step: ovStep2 }));
  await pool.query(`UPDATE client_runs SET status = 'done', finished_at = now() WHERE id = $1`, [ov2.run.id]);
  await putSetting("campaign_overflow", { enabled: false });
  delete net.plan[OV];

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
  check("the run's numbers count the push", st.push.counts.handed_over === 2 && st.push.counts.batches === 1 && st.push.counts.held === 2 && st.push.counts.dropped === 2, JSON.stringify(st.push.counts));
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
  check("a database without 156 leaves it idle, said once", /CLIENT_RUNS_UNREADY = new Set\(\["42P01", "42703"\]\)/.test(ws));
  check("the look is handed the worker's own Clay part of its heartbeat (its key held or not, never the key; its workspace), for the Clay steps' starts",
    /advanceClientRuns\(clientRunsPool, \{[\s\S]{0,240}clayInfo: async \(\) => clayHealth\.info\(\)/.test(ws) && /CAPABILITIES\.push\(CLAY_SEARCH_CAPABILITY\)/.test(ws));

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
/** The statuses 156 allows: the runs' first, then the steps' (each CHECK (status IN (...)), in the file's order). */
const statuses156 = () =>
  [...source("supabase/migrations/156_client_runs.sql").matchAll(/CHECK \(status IN \(([^)]+)\)\)/g)].map((m) => [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort());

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
    pvView.status === 200 && pr.mode === "preview" && pr.status === "done" && same(Object.keys(pr.checks ?? {}).sort(), ["balance", "campaigns", "clay", "price", "receive"]) &&
      pr.stepViews.map((x) => x.step).join() === CLIENT_RUN_STEPS.join() && pr.stepViews.every((x) => x.plan && x.label === words.STEP_LABELS[x.step]) &&
      pr.stepViews.find((x) => x.step === "people_aiark").plan.would === "start" && pr.budget?.ok === false && pr.engines.length === 0,
    JSON.stringify({ checks: pr.checks, budget: pr.budget, would: pr.stepViews?.map((x) => x.plan?.would) }));
  await advanceClientRun(pool, live.body.run.id, await ctxFor(tx));
  const liveView = (await LOADER.call(one1, { params: { id: live.body.run.id } })).body.run;
  const pa = liveView.stepViews.find((x) => x.step === "people_aiark");
  check("a live run after a look: its steps going with their engines, held credits, its budget and its lines",
    liveView.status === "running" && pa.status === "running" && pa.engine === "aiark_runs" && pa.engine_ids.length === 1 && liveView.held_credits > 0 &&
      liveView.budget?.ok === true && liveView.budget.credits === 333 && liveView.budget.steps?.people_aiark === 135 && liveView.checks === null &&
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
    c1.status === 200 && c1.body.cancelled === true && same(c1.body.stopped, { pulls: [pull.id], companyPulls: [cpull.id], peopleRuns: [], clayPulls: [] }) &&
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
  const dupLines = words.stepLines("companies_aiark", { outcomes: { "Duplicate of another row": 12 } });
  check("a duplicate row (C6) is filed under 'we already had it', in the page's words",
    words.outcomeGroup("Duplicate of another row") === "alreadyHad" && same(dupLines.alreadyHad, ["Duplicate of another row: 12 companies."]), JSON.stringify(dupLines));
  const searchedLines = words.stepLines("companies_aiark", { outcomes: { "Searched before, nothing found": 4 } });
  check("a company whose general email was searched within the days with nothing found (C7) is filed under 'we already had it' too",
    words.outcomeGroup("Searched before, nothing found") === "alreadyHad" && same(searchedLines.alreadyHad, ["Searched before, nothing found: 4 companies."]),
    JSON.stringify(searchedLines));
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
  check("every step's label is the screens' own (words.ts), the two LinkedIn steps the Clay tab's own names (CLAY_LABELS); the worker names a step by its key",
    same(Object.keys(words.STEP_LABELS).sort(), [...CLIENT_RUN_STEPS].sort()) && words.STEP_LABELS.people_linkedin === "Find People from LinkedIn (Clay)" &&
      words.STEP_LABELS.companies_linkedin === "Find Companies from LinkedIn (Clay)" && words.STEP_LABELS.people_linkedin === CLAY_LABELS.people &&
      words.STEP_LABELS.companies_linkedin === CLAY_LABELS.companies && stepRef("people_linkedin") === "{people_linkedin}" &&
      words.stepLabel("companies_maps") === "Google Maps places" && words.stepLabel("not_a_step") === "not_a_step");
  check("the screens' lists of paid steps and Clay steps are the worker's",
    same([...words.PAID_STEP_KEYS], [...PAID_STEPS]) && same([...words.CLAY_STEP_KEYS], Object.keys(CLAY_STEPS)) && words.isClayStepKey("companies_linkedin") && !words.isClayStepKey("people_aiark"));
  check("stepWords: each step key the worker wrote in its label; anything else in braces as it is; nothing stays nothing",
    words.stepWords(`Started the ${stepRef("people_linkedin")}: a Clay pull of up to 30 results.`) === "Started the Find People from LinkedIn (Clay): a Clay pull of up to 30 results." &&
      words.stepWords("Running: {people_aiark}, {companies_linkedin}; waiting: {push}.") ===
        "Running: AI Ark people search, Find Companies from LinkedIn (Clay); waiting: Into the client's campaigns." &&
      words.stepWords("{not_a_step} {constructor} {} {Push}") === "{not_a_step} {constructor} {} {Push}" && words.stepWords(null) === null);
  const [runStatuses, stepStatuses] = statuses156();
  check("every status 156 allows for a run and for a step has its words and its badge",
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
    CLIENT_RUN_STEPS.every((x) => cards.includes(esc(words.STEP_LABELS[x]))) && cards.includes(esc(after.people_aiark.reason)) && cards.includes("4.5 credits spent of 135 credits") &&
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
     VALUES ($1, 'decision_makers', 6, 2, 'running', 'aiark_people_runs', $2::jsonb, 60, $3, now())`,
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
    cx.status === 200 && same(cx.body.stopped, { pulls: [], companyPulls: [], peopleRuns: [dmPeople.id], clayPulls: [] }) && dmPeopleAfter.status === "cancelled" && Boolean(dmPeopleAfter.finished_at), JSON.stringify(cx.body));
  check("... the step cancelled with what its people run spent, nothing held; the run closed with it, its audit line counting one search",
    dmStep.status === "cancelled" && Number(dmStep.credits_used) === 2 && Number(dmStep.credits_held) === 0 && /its search was told to stop/.test(dmStep.reason) &&
      dmClosed.status === "cancelled" && Number(dmClosed.held_credits) === 0 && dmClosed.note === "Cancelled by a manager. 2 AI Ark credits spent." &&
      T.audits.length === 1 && T.audits[0].details === `${P}: lead run ${dmRun.id} cancelled (1 search told to stop)`, JSON.stringify({ step: [dmStep.status, dmStep.reason], note: dmClosed.note, audits: T.audits }));
  T.audits.length = 0;
}

// ── Run ─────────────────────────────────────────────────────────────────────

let originalSettings = null;

/** The demo Clay workspace's clay_quota row as it was before the checks (part X writes and forgets it), or null. */
let demoQuotaBefore;

async function cleanup() {
  // Part X's Clay pulls: their registry rows first (by the pulls that wrote them), then which client got what, then the pulls.
  const clayRuns = (await all(`SELECT id FROM clay_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM clay_client_records WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM clay_company_asks WHERE starts_with(client_tag, $1)`, [PREFIX]).catch(() => {});
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [U_LIVE_WS]);
  await pool.query(`DELETE FROM clay_records WHERE first_run_id = ANY($1::uuid[])`, [clayRuns]);
  await pool.query(`DELETE FROM clay_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM maps_runs WHERE starts_with(client_tag, $1)`, [PREFIX]).catch(() => {});
  if (demoQuotaBefore !== undefined) {
    await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1 AND demo`, [DEMO_WORKSPACE.id]);
    if (demoQuotaBefore) await pool.query(`INSERT INTO clay_quota SELECT * FROM jsonb_populate_record(NULL::clay_quota, $1::jsonb)`, [JSON.stringify(demoQuotaBefore)]);
  }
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
  // Part M's keep-out row (the push of a run's leads reads client_keep_out, migration 173, so it is here).
  await pool.query(`DELETE FROM client_keep_out WHERE starts_with(client_tag, $1)`, [PREFIX]);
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
  await pool.query(`DELETE FROM client_linkedin_settings_log WHERE starts_with(client_tag, $1)`, [PREFIX]);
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
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'enrich_rows' AND column_name = 'client_run_id')
          AND to_regclass('public.clay_runs') IS NOT NULL AND to_regclass('public.clay_quota') IS NOT NULL AS ok`
);
if (!ready.ok) {
  console.error("Refusing to run: migrations 156, 157 and 158 are not in this database.");
  await pool.end();
  process.exit(1);
}
const busy = await one(
  `SELECT (SELECT count(*)::int FROM aiark_company_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1))
        + (SELECT count(*)::int FROM aiark_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1))
        + (SELECT count(*)::int FROM aiark_people_runs WHERE status IN ('queued', 'running', 'looked') AND NOT starts_with(client_tag, $1))
        + (SELECT count(*)::int FROM clay_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1)) AS n`,
  [PREFIX]
);
if (busy.n) {
  console.error(`Refusing to run: ${busy.n} AI Ark pull(s), company pull(s), people run(s) or Clay pull(s) are queued or running in this database. Let them finish or cancel them first.`);
  await pool.end();
  process.exit(1);
}
const t0 = Date.now();
const SETTING_KEYS = [
  "company_pipeline", "linkedin_sources", "people_pipeline", "people_tracks", "promotion", CLIENT_RUNS_SETTING_KEY, "new_lead_batches", "campaign_cap", "aiark_clay_lists",
  "clay_search", "campaign_overflow",
];
try {
  await cleanup(); // anything an interrupted run left behind
  demoQuotaBefore = (await one(`SELECT to_jsonb(q) AS row FROM clay_quota q WHERE workspace_id = $1 AND demo`, [DEMO_WORKSPACE.id]))?.row ?? null;
  originalSettings = SETTING_KEYS.map((key) => ({ key, value: null }));
  for (const r of await all(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [SETTING_KEYS])) {
    originalSettings.find((x) => x.key === r.key).value = r.value;
  }
  GEO = await loadGeo(pool);
  partA();
  await partA6();
  partPull();
  await partB();
  await partB161();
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
  await partX();
  await partU();
  await partL();
  await partP();
  await partM();
  await partN();
  await partR();
  await partV();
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
            (SELECT count(*)::int FROM clay_runs WHERE starts_with(client_tag, $1)) AS clay_pulls,
            (SELECT count(*)::int FROM clay_client_records WHERE starts_with(client_tag, $1)) AS clay_client_records,
            (SELECT count(*)::int FROM leads WHERE id = ANY($2::uuid[])) AS leads,
            (SELECT count(*)::int FROM client_keep_out WHERE starts_with(client_tag, $1)) AS kept_out,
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
