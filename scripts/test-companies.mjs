#!/usr/bin/env node
// Deep checks for the Companies tab and its pipeline (migrations 124 and 125).
// LOCAL DATABASE ONLY: it makes made-up clients (tags starting CPTEST_) with
// their rules, each with the made-up Clay originals as its own variant
// (scripts/fixtures/clay-originals), a few made-up leads, Email Bison copy rows
// and never-contact rows, demo pulls, template tables and their rows, and
// removes all of it at the end.
//
//   node --env-file=.env.local scripts/test-companies.mjs
//
// Stop the enrichment worker first: it would race this script for the pulls
// and the rows. Migrations 124 and 125 must be in the local database.
//
// Nothing here reaches a network. AI Ark answers through the demo transport,
// which takes test faults. fetch is replaced for the whole run: OpenAI, Reoon
// and the website checks answer from a stub, and any other address is refused
// and counted. No paid key is read from the environment. The Companies tab's
// routes run for real: a small loader compiles their TypeScript, with
// stand-ins only for the session (requireRole), the audit log and the
// worker's heartbeat.
//
// What it checks (phase 1's design section 8.1, moved to companies_v2; the
// compiled steps themselves are checked by scripts/test-pipeline-v2.mjs):
//   A. no database: the request builder, people requests unchanged, Company
//      Search through a fake transport, lists, a company's input cells, place
//      keys, phase 1's own steps gone, Reoon's verdicts, the companies_v2
//      template, ai_web's request
//   B. demo pulls: the pull and count routes and their refusals, a pull to its
//      size, no company bought twice (within a client, and copied free to
//      another), a crash and a lost claim, cancel, AI Ark's errors, lost pages,
//      the spending brake, the 10,000 cap, the shared list budget, demo
//      companies kept out of live pulls; B14 a pull of every match in parts:
//      the route, the parts to the total, what each next part carries, what
//      ends a chain (each with its reason), a next part that can't be made,
//      cancel (the whole chain, and just before a part's finish), lists past a
//      day and none left today, the 10,000 cap at a part boundary
//   C. template rows end to end: the office, exclusions, a held inbox, the
//      website, the general email through its inbox rows, shared memory,
//      missing keys and Reoon credits, errors, a model swap, and the real worker
//   D. the tab's data: the projection, keyset paging over 2,500 companies, the
//      counts (and C6's "Duplicate (same name, town and street or website)" chip, its hover and
//      its link), deletes, nothing written to leads
//   E. shared code: CSV imports, the tables list, settings (the Maps intake's
//      checks are in scripts/test-inbound.mjs; migration 164's duplicate check,
//      days and bulk write limit shown read-only and kept by a save)
//   A1b (2026-12-12). Every list in full: placeLists and the plan views'
//      placeList / excludePlaceList (never stored on a pull), and the pull
//      panel's source: no list cut to "and N more"
//   A1c, A6 (2026-12-19). New York City goes out under both its names and its
//      five boroughs' (migration 169), Manhattan also as "New York", The Bronx
//      under both, in company searches, included or left out, less the names
//      of the places left out; places counted and listed by entry, a note
//      saying so, the groups and the 300 excluded values kept. An office
//      "New York, New York" keys as Manhattan (the lead rule, no ZIP), and the
//      registry copy reads an entry's parts: an NYC client takes a Brooklyn
//      office, an excluded borough leaves only itself out
//   R1 (2026-12-19). The registry part of scripts/backfill-nyc-manhattan.mjs on
//      made-up registry companies: the dry run's counts, the apply (only
//      companies whose keys change by 'US|NY|newyorkcity' and
//      'US|NY|manhattan', guarded by their old keys; any other difference left
//      alone), the undo file and the undo
//   C10 (C8). Facebook emails, end to end on made-up companies with AnyAPI's
//      stand-in (scripts/fixtures/anyapi-standin.mjs): a Maps listing's page
//      (one page read, no search) and a searched page, each address checked in
//      the General table and the company listed "Found by Facebook page"; the
//      rejected, no-email and no-page rows with their words; switched off, a
//      cap of 0, another client's rows reusing the answers; four addresses
//      that come out of the General checks exactly as C#36's would; the
//      Facebook link step's choice between two page reads' records and the
//      brand-address check reading a General row not yet finished, on this
//      database's own statements; the chips, the found-by filter, and the
//      settings sheet's switch and cap (E4), refused while migration 167 is
//      not applied, and 167 run again from the states a cut-off run leaves
//      (its check not validated)
//   A11, B15 (P3, 2026-12-12). One list order for company searches: a save
//      first, the client's company Clay lists second (only while it is on the
//      "Clay lists in AI Ark searches" switch), the standard lists third; the
//      Clay values AI Ark can't take listed as not sent; the competitors list,
//      the exclusion terms and the places with every list; the setup, count
//      and runs routes, the AI Ark tab's setup and the settings sheet with the
//      switch, and the switch off changing nothing

import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire, register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAiArk } from "./lib/aiark/client.mjs";
import { createDemoTransport, DEMO_TOKEN } from "./lib/aiark/demo.mjs";
import { buildRequests, CLEANING_DEFAULTS, loadGeo, placeLists } from "./lib/aiark/filters.mjs";
import { clayFiltersOf } from "./lib/aiark/clay-lists.mjs";
import { competitorsFrom, COMPETITORS_LIST_NAME, readCompetitors } from "./lib/aiark/competitors.mjs";
import { CLEANING_EXCLUDE_KEYWORDS } from "./lib/aiark/cleaning-filters.mjs";
import {
  buildCompanyRequests, companyFiltersFor, companyMatch, companyPlaceKeys, companySpendCeiling, hasWords, matchesCompanyFilters,
  officesOf, placeKeyOf, placeKeysOf, resolveOffice,
} from "./lib/aiark/company-filters.mjs";
import { applyRegistry, dryRunRegistry, readUndo, registryPlan, undoRegistry } from "./backfill-nyc-manhattan.mjs";
import { advanceOneCompanyRun, COMPANY_SERIES_MAX, createCompanyRun, ensureTemplateTable, pageSizeAt, seriesStart } from "./lib/aiark/company-runs.mjs";
import { createRun, listsMadeToday } from "./lib/aiark/runs.mjs";
import { pullsToAdd } from "./lib/aiark/add.mjs";
import { ACTIONS } from "./lib/enrich/actions.mjs";
import { CLIENT_ACTIONS, resetClientChecks } from "./lib/enrich/client-checks.mjs";
import { mapReoonStatus, requeueWaitingTemplateRows, resetCompanyActions } from "./lib/enrich/company-actions.mjs";
import * as companyTemplate from "./lib/enrich/company-template.mjs";
import { COMPANY_SEARCH_KEYS, companyInputs, DIRECTORY_BLOCKLIST, JUNK_DOMAINS, JUNK_LOCAL_PARTS, ROLE_PREFIX_SOURCE, SOURCE_BOUGHT } from "./lib/enrich/company-template.mjs";
import {
  COMPANY_ABSENT_KEYS, COMPANY_COLUMNS_V2, COMPANY_OUTCOMES, DUPLICATE_ROW_OUTCOME, LISTED_OUTCOMES_V2, SEARCHED_BEFORE_OUTCOME,
} from "./lib/enrich/company-template-v2.mjs";
import { generalSearchedText } from "./lib/enrich/search-ledger-words.mjs";
import { INBOX_COLUMNS } from "./lib/enrich/inbox-template.mjs";
import { PEOPLE_COLUMNS } from "./lib/enrich/people-template.mjs";
import { emailsIn } from "./lib/enrich/pipeline-actions.mjs";
import { compileTemplates } from "./lib/enrich/templates.mjs";
import { originalRows, originalsMap } from "./lib/enrich/seed-originals.mjs";
import { runRow } from "./lib/enrich/engine.mjs";
import { refs } from "./lib/enrich/formula.mjs";
import { MODEL_SETTINGS, resetSettingsCache, settingsFrom } from "./lib/enrich/settings.mjs";
import { listingKeyOf } from "./lib/enrich/company-key.mjs";
import { companyRecordSentences } from "./lib/enrich/company-records-words.mjs";
import { cityKey } from "./lib/aiark/geo.mjs";
import { fixtureSeedExports } from "./fixtures/clay-originals/fixtures.mjs";
import { reoonAnswer, seedFixtureVariant, WORKER_PRELOAD, workRow } from "./fixtures/test-support.mjs";
import { ANYAPI_TEST_KEY, createAnyApiStandin, madeUpWorld } from "./fixtures/anyapi-standin.mjs";
import { apply167, CHECK_125, CHECK_167, status167 } from "./fixtures/migration-167.mjs";
import { FACEBOOK_COLUMN_KEYS, FACEBOOK_OUTCOMES } from "./lib/enrich/company-template-v2.mjs";
import { resetAnyApi } from "./lib/enrich/anyapi.mjs";
import { FACEBOOK_ACTIONS, setFacebookDeps } from "./lib/enrich/facebook-actions.mjs";

const url = process.env.DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  console.error("Refusing to run: DATABASE_URL must point at the local database (127.0.0.1 / localhost).");
  process.exit(1);
}
// No paid key reaches anything here, whatever the shell holds.
const PAID_KEYS = [
  "OPENAI_API_KEY", "ENRICH_REOON_API_KEY", "REOON_API_KEY", "FINDEMAIL_API_KEY", "ANTHROPIC_API_KEY",
  "AIARK_API_KEY", "AIARK_WEBHOOK_URL", "AIARK_AUTO_ADD_URL", "AIARK_AUTO_ADD_KEY",
  "FINDYMAIL_API_KEY", "PROSPEO_API_KEY", "ANYMAIL_FINDER_API_KEY", "ENRICHLEY_API_KEY", "ICYPEAS_API_KEY",
  // AnyAPI (C8): the stand-in below answers it, with a made-up key.
  "ANYAPI_API_KEY", "ANYAPI_KEY",
];
for (const k of PAID_KEYS) delete process.env[k];
process.env.AIARK_DEMO = "1";
process.env.AIARK_DEMO_LATENCY_MS = "0";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${detail}` : ""}`);
}
const section = (s) => console.log(`\n${s}`);
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b))));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The three pipeline templates compiled from the made-up originals, as each test client's tables are.
const COMPILED = compileTemplates(originalsMap(originalRows(fixtureSeedExports())));

// ── No network: OpenAI, Reoon, AnyAPI and websites answer from here ─────────

/**
 * AnyAPI's stand-in (C8): the shared made-up world, plus made-up companies in Springfield, IL (the client's place),
 * each page's address under this suite's host, so the cleanup takes them.
 */
const fbLink = (slug) => `https://www.facebook.com/${slug}/`;
const FB_HOST = "cptest.example";
const fbMail = (local, slug) => `${local}@zqxfb-${slug}.${FB_HOST}`;
function companiesWorld() {
  const w = madeUpWorld();
  const page = (title, extra = {}) => ({ title, phone: "", address: "", ...extra });
  const place = (company, slug) => ({ title: `${company} - Springfield, IL | Facebook`, link: fbLink(slug), snippet: `${company}, Springfield, IL.` });
  Object.assign(w.searches, {
    "zqxfb shine cleaning springfield il facebook": [
      { title: "Zqxfb Shine Cleaning | Facebook", link: fbLink("zqxfb.shine.brand"), snippet: "The brand page." },
      place("Zqxfb Shine Cleaning", "zqxfb.shine.springfield"),
    ],
    "zqxfb cedar care springfield il facebook": [place("Zqxfb Cedar Care", "zqxfb.cedar.springfield")],
    "zqxfb maple maids springfield il facebook": [place("Zqxfb Maple Maids", "zqxfb.maple.springfield")],
    "zqxfb harbor janitorial springfield il facebook": [{ title: "Zqxfb Harbor Janitorial - Peoria, IL | Facebook", link: fbLink("zqxfb.harbor.peoria"), snippet: "Peoria, IL." }],
    "zqxfb never dental springfield il facebook": [place("Zqxfb Never Dental", "zqxfb.never.springfield")],
    "zqxfb invalid dental springfield il facebook": [place("Zqxfb Invalid Dental", "zqxfb.invalid.springfield")],
    "zqxfb lead dental springfield il facebook": [place("Zqxfb Lead Dental", "zqxfb.lead.springfield")],
    "zqxfb outlet dental springfield il facebook": [place("Zqxfb Outlet Dental", "zqxfb.outlet.springfield")],
  });
  Object.assign(w.pages, {
    "slug:zqxfb.listing.cptest": page("Zqxfb Listing Cleaners", { email: fbMail("hello", "listing"), phone: "(217) 555-0100" }),
    "slug:zqxfb.shine.springfield": page("Zqxfb Shine Cleaning - Springfield", { email: fbMail("hello", "shine"), address: "100 Main St, Springfield, IL 62701" }),
    "slug:zqxfb.cedar.springfield": page("Zqxfb Cedar Care", { email: fbMail("office", "cedar"), address: "40 Oak Ave, Peoria, IL 61602" }),
    "slug:zqxfb.maple.springfield": page("Zqxfb Maple Maids", { email: "", address: "5 Lake Rd, Springfield, IL 62701" }),
    "slug:zqxfb.never.springfield": page("Zqxfb Never Dental", { email: fbMail("never", "never") }),
    "slug:zqxfb.invalid.springfield": page("Zqxfb Invalid Dental", { email: fbMail("bad", "invalid") }),
    "slug:zqxfb.lead.springfield": page("Zqxfb Lead Dental", { email: fbMail("lead", "lead") }),
    "slug:zqxfb.outlet.springfield": page("Zqxfb Outlet Dental", { email: fbMail("hello", "outlet") }),
  });
  return w;
}
const anyapi = createAnyApiStandin({ world: companiesWorld() });

const net = {
  calls: { openai: 0, reoon: 0, balance: 0, probe: 0, refused: 0 },
  bodies: [], // OpenAI request bodies
  verified: [], // addresses Reoon was asked about
  dead: new Set(), // hosts whose website doesn't answer
  answers: new Map(), // company name -> { website, first, second }: what C#24, C#31 and C#32 find
  verdicts: new Map(), // address -> Reoon's status word (invalid when not set)
  balance: { daily: 400, instant: 0 },
  openaiFail: [], // HTTP statuses OpenAI answers before its normal answers
  refusedHosts: [], // the hosts refused, for the last check's detail
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  if (u.hostname === "api.openai.com") {
    net.calls.openai++;
    const body = JSON.parse(init.body);
    net.bodies.push(body);
    const fail = net.openaiFail.shift();
    if (fail) return json(fail, { error: { message: "made-up failure" } });
    // The made-up originals' prompts start "[fx:<column>] business=<name>;".
    const m = /\[fx:(\w+)\] \w+=([^;]*);/.exec(body.input ?? "");
    const plan = net.answers.get(m?.[2]?.trim() ?? "") ?? {};
    const found = { C24: plan.website, C31: plan.first, C32: plan.second }[m?.[1] ?? ""];
    const fields = body.text?.format?.schema?.required ?? [];
    const answer = Object.fromEntries(fields.map((f, i) => [f, i === 0 && found ? found : "N/A"]));
    return json(200, {
      output: [{ type: "web_search_call" }, { type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text: JSON.stringify(answer) }] }],
      usage: { input_tokens: 900, output_tokens: 40 },
    });
  }
  if (u.hostname === "emailverifier.reoon.com") {
    if (u.pathname.includes("check-account-balance")) {
      net.calls.balance++;
      return json(200, { status: "success", remaining_daily_credits: net.balance.daily, remaining_instant_credits: net.balance.instant });
    }
    if (u.pathname.endsWith("/verify")) {
      net.calls.reoon++;
      const email = u.searchParams.get("email");
      net.verified.push(email);
      return json(200, reoonAnswer(email, net.verdicts.get(email) ?? "invalid"));
    }
  }
  if (u.hostname.endsWith(".example")) {
    net.calls.probe++;
    if (net.dead.has(u.hostname.replace(/^www\./, ""))) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    return new Response("<html></html>", { status: 200 });
  }
  const fb = await anyapi.fetch(input, init);
  if (fb) return fb;
  net.calls.refused++;
  net.refusedHosts.push(u.hostname);
  throw Object.assign(new TypeError("fetch failed: test-companies allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// The real worker gets the same rule (WORKER_PRELOAD): websites under .example answer, nothing else does.

// ── The routes' TypeScript, compiled as it is imported ──────────────────────
// "@/..." is src/, as in tsconfig. The session, the audit log and the
// worker's heartbeat are stand-ins the checks set through globalThis.

const STUBS = {
  "next/server": `export class NextRequest {}
export class NextResponse {
  static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; }
}`,
  "@/lib/enrich/auth": `import { NextResponse } from "next/server";
import { hasPermission } from "@/types/auth";
export async function requireRole(min) {
  const t = globalThis.__companiesTest;
  if (!t.role) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!hasPermission(t.role, min)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { user: { id: t.userId }, role: t.role };
}
export function intakeKeyStatus(authorization) {
  return authorization === "Bearer " + globalThis.__companiesTest.intakeKey ? "ok" : "unauthorized";
}`,
  "@/lib/api/log-audit": `export async function logAudit(entry) { globalThis.__companiesTest.audits.push(entry); }`,
  "@/lib/enrich/queries": `export async function workerState() { return globalThis.__companiesTest.worker; }`,
};
const HOOKS = `import { existsSync, readFileSync } from "node:fs";
let ts;
let src;
let stubs = {};
export async function initialize(data) {
  // Set first: importing typescript below passes through resolve() too.
  src = data.src;
  stubs = data.stubs;
  ts = (await import(data.typescript)).default;
}
const TS_FILE = /\\.tsx?$/;
function find(base) {
  for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const u = new URL(base + ext);
    if (existsSync(u)) return u.href;
  }
  return null;
}
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(stubs, specifier)) return { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  let hit = null;
  if (specifier.startsWith("@/")) hit = find(new URL(specifier.slice(2), src).href);
  else if (/^\\.\\.?\\//.test(specifier) && TS_FILE.test(context.parentURL ?? "") && !/\\.[cm]?[jt]sx?$/.test(specifier)) {
    hit = find(new URL(specifier, context.parentURL).href);
  }
  return hit ? { url: hit, shortCircuit: true } : next(specifier, context);
}
export async function load(url, context, next) {
  if (url.startsWith("file:") && TS_FILE.test(url)) {
    const out = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: url,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  }
  return next(url, context);
}`;
const require = createRequire(import.meta.url);
register(`data:text/javascript,${encodeURIComponent(HOOKS)}`, {
  data: { typescript: pathToFileURL(require.resolve("typescript")).href, src: new URL("../src/", import.meta.url).href, stubs: STUBS },
});
const T = (globalThis.__companiesTest = { role: "manager", userId: randomUUID(), audits: [], worker: null, intakeKey: "companies-test-intake" });
const srcModule = (p) => import(new URL(`../src/${p}`, import.meta.url).href);
const route = (p) => srcModule(`app/api/${p}/route.ts`);

/** One route call, as Next.js would make it. */
async function call(handler, { body, query, headers } = {}) {
  const qs = query ? `?${new URLSearchParams(query)}` : "";
  const req = { json: async () => body, nextUrl: new URL(`http://companies.test/api${qs}`), headers: new Headers(headers ?? {}) };
  const res = await handler(req);
  return { status: res.status, body: res.body };
}

/** A worker heartbeat as workerState() returns it. parts: it pulls in parts (company_parts). */
const heartbeat = ({ online = true, companyRuns = true, parts = true } = {}) => ({
  id: "companies-test",
  last_seen: new Date().toISOString(),
  started_at: new Date().toISOString(),
  seconds_ago: online ? 2 : 600,
  online,
  info: {
    capabilities: companyRuns ? ["company_runs", "pipeline_v2", ...(parts ? ["company_parts"] : [])] : [],
    keys: { OPENAI_API_KEY: false, ENRICH_REOON_API_KEY: false },
    reoon: null,
  },
});

// ── The database ────────────────────────────────────────────────────────────

const pool = new pg.Pool({ connectionString: url, max: 6 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const fastWait = async () => {};
const quiet = () => {};

const PREFIX = "CPTEST_";
const RUN = randomUUID().slice(0, 6);
const TEST_HOST = "cptest.example"; // every made-up address and website here ends with it
const dom = (slug) => `${slug}-${RUN}.${TEST_HOST}`;
const SUPPRESS_REASON = "companies test";
const WORKER_ID = "companies-test";
const KEYS = { OPENAI_API_KEY: "made-up-openai", ENRICH_REOON_API_KEY: "made-up-reoon" };
const tag = (s) => `${PREFIX}${s}`;
const IL = (city) => ({ city, state: "IL", country: "US" });
const created = { leads: 0 };
let GEO;

async function addClient(t, { type = null, places, exclude = [], terms = [], cleaning = false, filters = null }) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, $3)`, [t, `Companies test ${t.slice(PREFIX.length)}`, type]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, $3, $4, $5, now())`,
    [t, JSON.stringify(places), JSON.stringify(exclude), terms, cleaning]
  );
  if (filters) {
    await pool.query(
      `INSERT INTO client_people_filters (client_tag, employee_bands, industries, exclude_industries) VALUES ($1, $2, $3, $4)`,
      [t, JSON.stringify(filters.employee_bands ?? []), filters.industries ?? [], filters.exclude_industries ?? []]
    );
  }
  await seedFixtureVariant(pool, t); // the made-up Clay originals, as the client's own variant
}

/** A pull as the route makes one, inside one transaction (requests from the client's own rules unless given; progress: part 1's chain). */
async function newRun(t, { mode = "demo", size, requests = null, progress = null } = {}) {
  const client = await one(`SELECT client_type FROM client_tags WHERE tag = $1`, [t]);
  const targeting = await one(`SELECT * FROM client_targeting WHERE client_tag = $1`, [t]);
  const saved = await one(`SELECT employee_bands, industries, exclude_industries FROM client_people_filters WHERE client_tag = $1`, [t]);
  const f = companyFiltersFor(saved ?? null, client?.client_type ?? null);
  const built = buildCompanyRequests({ targeting, filters: f.value, geo: GEO, cleaning: client?.client_type === "Cleaning" });
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const run = await createCompanyRun(c, { tag: t, mode, size, filters: { company: f.value, report: built.report }, requests: requests ?? built.requests, matchCount: 1, progress });
    await c.query("COMMIT");
    return run;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

const TERMINAL = new Set(["done", "stopped", "error", "cancelled"]);
const demoClient = (tx) => async () => ({ client: createAiArk({ token: DEMO_TOKEN, transport: tx, wait: fastWait, rps: 5 }) });
const step = (clientFor, extra = {}) => advanceOneCompanyRun({ pool, env: { AIARK_DEMO: "1" }, clientFor, log: quiet, ...extra });
const runOf = (id) => one(`SELECT * FROM aiark_company_runs WHERE id = $1`, [id]);
const due = (id) => pool.query(`UPDATE aiark_company_runs SET next_run_at = now() WHERE id = $1`, [id]);
async function drive(id, clientFor, extra = {}, limit = 400) {
  for (let i = 0; i < limit; i++) {
    if (TERMINAL.has((await runOf(id)).status)) return (await runOf(id)).status;
    if (!(await step(clientFor, extra))) await due(id);
  }
  throw new Error(`pull ${id} did not finish`);
}
/** Ends every test pull still going, so the next check's slices don't pick it up. */
const settle = () =>
  pool.query(
    `UPDATE aiark_company_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now()), claim_token = NULL
      WHERE starts_with(client_tag, $1) AND status IN ('queued', 'running')`,
    [PREFIX]
  );
/** Part 1 of a pull of `total` companies in parts of `partSize`, as the route starts one (seriesStart). */
async function newSeries(t, total, partSize, opts = {}) {
  const s = seriesStart(total, partSize);
  return newRun(t, { ...opts, size: s.size, progress: s.progress });
}
/** The parts of a pull in parts, in order (the worker queued all but the first). */
const seriesParts = (id) =>
  all(`SELECT * FROM aiark_company_runs WHERE progress #>> '{series,id}' = $1 ORDER BY (progress #>> '{series,part}')::int`, [id]);
/** Works a pull in parts until none of its parts is queued or running. */
async function driveSeries(id, clientFor, extra = {}, limit = 600) {
  for (let i = 0; i < limit; i++) {
    const open = (await seriesParts(id)).find((r) => !TERMINAL.has(r.status));
    if (!open) return seriesParts(id);
    if (!(await step(clientFor, extra))) await due(open.id);
  }
  throw new Error(`pull in parts ${id} did not finish`);
}
const rowsIn = async (tableId) => (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1`, [tableId])).n;
const repeatedKeys = async (tableId) =>
  (await one(`SELECT count(*)::int AS n FROM (SELECT row_key FROM enrich_rows WHERE table_id = $1 GROUP BY 1 HAVING count(*) > 1) d`, [tableId])).n;
const boughtBy = async (runId) => new Set((await all(`SELECT company_id FROM aiark_companies WHERE run_id = $1`, [runId])).map((r) => r.company_id));

// ── A. No database ──────────────────────────────────────────────────────────

// buildRequests (people) before the accountFilters() refactor, at main ccf0331:
// the sha256 of its whole answer for three made-up fixtures, with a small geo.
const A2_GEO = {
  stateName: new Map([["US|NY", "New York"], ["US|CT", "Connecticut"], ["US|IL", "Illinois"], ["US|OH", "Ohio"]]),
  stateCode: new Map([["US|new york", "NY"], ["US|ny", "NY"], ["US|connecticut", "CT"], ["US|ct", "CT"], ["US|illinois", "IL"], ["US|il", "IL"], ["US|ohio", "OH"], ["US|oh", "OH"]]),
  countryName: new Map([["US", "United States"]]),
  countryCode: new Map([["unitedstates", "US"], ["us", "US"], ["usa", "US"]]),
};
// Fixtures 1 and 3 are cleaning searches: since 2026-11-21 they also leave out the
// built-in competitors list (here its 069 seed, as no list is given), so their
// snapshots were taken again. Against the old answer only the company keywords
// (the list's new terms, the shorter phrases they cover with, and what is left of
// the room), the report's excludeTerms and competitors, the notes and `keywords`
// changed. Fixture 2 sends no standard keywords and is byte for byte as before.
// All three were taken again on 2026-12-17 (the client term rule, migration 163):
// the one note on how the lead database matches the client's terms changed (a
// term of 6 characters or more anywhere, a shorter one as a whole word), and with
// the old note put back each answer hashes to its old snapshot.
const A2_FIXTURES = [
  {
    hash: "6c6d036be934fc1a8eb0db1d66ff458aa9ed6f3993730f585847405d0ef76e61",
    targeting: { include_locations: [{ city: "Armonk", state: "NY", country: "US" }, { state: "CT", country: "US" }, { country: "US" }, { city: "Nowhere" }], exclude_locations: [{ city: "Bedford", state: "NY", country: "US" }], exclude_terms: ["bar", "cafe", "janitorial", "law firm"], commercial_cleaning: true },
    people: "cleaning",
    cleaning: true,
  },
  {
    hash: "3367a9737a75ed789632dc07217889c4e6ecb438e30c664be71fb1873f5fa00d",
    targeting: { include_locations: Array.from({ length: 310 }, (_, i) => ({ city: `Town${i}`, state: "NY", country: "US" })), exclude_terms: Array.from({ length: 320 }, (_, i) => `term${i}`) },
    people: { titles: ["Owner", "Office Manager", "Facility Manager"], title_mode: "WORD", exclude_titles: ["intern", "sales"], seniority: ["owner", "director"], departments: ["operations"], employee_bands: [{ start: 11, end: 50 }, { start: 1001 }], industries: ["Dental", "real estate"], exclude_industries: ["legal services", "x".repeat(130)] },
    cleaning: false,
  },
  {
    hash: "5dcdddd21342c1ac7954cc23a7c46e37c9f0291964261ad332b8ec02da2409f6",
    targeting: { include_locations: [{ city: "Springfield", state: "IL", country: "US" }, { city: "Peoria", state: "IL", country: "US" }], exclude_locations: [{ city: "Normal", state: "IL", country: "US" }], exclude_terms: Array.from({ length: 120 }, (_, i) => `client exclusion phrase number ${i}`), commercial_cleaning: true },
    people: { titles: ["Owner"], title_mode: "SMART", employee_bands: [{ start: 8, end: 6800 }], exclude_industries: ["janitorial service"] },
    cleaning: true,
  },
];

// The company in AI Ark's own Company Search example (docs, read 2026-11-13),
// trimmed, its phone made up: a state written "nj - new jersey", no country, a
// scheme on link.domain, and a headcount outside its band.
const DOCS_COMPANY = {
  id: "4446fca0-f6b2-5c42-7783-92f7a1eeac7f",
  summary: { name: "Jet", legal_name: "Jet.com, Inc", type: "PUBLIC_COMPANY", industry: "retail", staff: { total: 1537, range: { start: 5001, end: 10000 } } },
  link: { website: "http://www.walmart.com", domain: "http://www.jet.com", linkedin: "https://www.linkedin.com/company/jet-com" },
  contact: { email: "help@jet.com", phone: { raw: "(555) 010-0199", sanitized: "5550100199" } },
  location: {
    headquarter: { state: "nj - new jersey", city: "hoboken", street: "221 river street", postal_code: "07030" },
    locations: [{ state: "nj - new jersey", city: "hoboken", street: "221 river street", postal_code: "07030" }],
  },
  last_updated: "2026-02-17",
};

/** A fake AI Ark answering in order; the token is made up and must never show in an error. */
function fakeAiArk(answers) {
  const sent = [];
  const transport = async (req) => {
    sent.push(req);
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return { status: a.status, headers: new Headers(a.headers ?? {}), text: JSON.stringify(a.json ?? {}) };
  };
  return { client: createAiArk({ token: "made-up-token-ab12", transport, wait: fastWait }), sent };
}
const failure = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
};

async function partA(geo) {
  section("A1. What AI Ark is asked for companies");
  const t = { include_locations: [IL("Springfield"), { state: "NY", country: "US" }, { country: "US" }, { city: "Nowhere" }], exclude_locations: [IL("Normal")], exclude_terms: ["janitorial", "bar", "home-based business"] };
  const r = buildCompanyRequests({ targeting: t, filters: companyFiltersFor(null, "Cleaning").value, geo, cleaning: true });
  const acc = r.requests[0]?.account;
  check("places go as City, State, a state or a country; excluded places too", JSON.stringify(acc?.location?.any) === JSON.stringify({ include: ["Springfield, Illinois", "New York", "United States"], exclude: ["Normal, Illinois"] }), JSON.stringify(acc?.location));
  check("an entry that can't be placed is reported, not sent", r.report.locations.dropped.length === 1 && r.notes.some((n) => n.includes("left out")));
  check("a cleaning client with nothing saved: 8 to 6,800 employees, 13 industries left out (STRICT), its company types left out",
    JSON.stringify(acc?.employeeSize) === '{"type":"RANGE","range":[{"start":8,"end":6800}]}' && acc.industries?.any?.exclude?.mode === "STRICT" && acc.industries.any.exclude.content.length === 13 && acc.type?.any?.exclude?.join() === "GOVERNMENT_AGENCY,SELF_EMPLOYED");
  check("excluded words on NAME, INDUSTRY and DESCRIPTION, in WORD mode", acc?.keyword?.any?.exclude?.sources?.map((s) => `${s.source}:${s.mode}`).join() === "NAME:WORD,INDUSTRY:WORD,DESCRIPTION:WORD");
  check("no job titles, seniority or departments", !JSON.stringify(r.requests).includes("experience") && !r.requests.some((q) => q.contact));
  const saved = buildCompanyRequests({ targeting: t, filters: { employee_bands: [{ start: 11, end: 50 }], industries: ["dental"], exclude_industries: ["legal services"] }, geo, cleaning: false });
  const sa = saved.requests[0]?.account;
  check("saved size bands; industries in WORD mode, those left out in STRICT; no company types for other clients",
    JSON.stringify(sa?.employeeSize?.range) === '[{"start":11,"end":50}]' && sa.industries.any.include.mode === "WORD" && sa.industries.any.exclude.mode === "STRICT" && !sa.type);
  const many = buildCompanyRequests({
    targeting: { include_locations: Array.from({ length: 400 }, (_, i) => ({ city: `Town${i}`, state: "NY", country: "US" })), exclude_terms: Array.from({ length: 320 }, (_, i) => `client term ${i}`) },
    filters: null, geo, cleaning: true,
  });
  const groups = many.requests.map((q) => q.account.location.any.include);
  check("place groups within 950 bytes and 300 values, none lost or repeated", many.requests.length > 1 && groups.every((g) => bytes(g) <= 950 && g.length <= 300) && new Set(groups.flat()).size === 400 && groups.flat().length === 400);
  const kw = many.requests[0].account.keyword.any.exclude.content;
  const uncovered = CLEANING_EXCLUDE_KEYWORDS.filter((k) => !kw.some((x) => hasWords(k, x)));
  check("the standard keywords are never cut; client terms stop at 1,900 bytes, with a note", uncovered.length === 0 && bytes(kw) <= 1900 && many.notes.some((n) => n.includes("room for")), `${bytes(kw)} bytes, ${uncovered.length} standard keywords uncovered`);
  check("blocker: no rules", buildCompanyRequests({ targeting: null, geo }).blockers.length === 1);
  const noPlaces = buildCompanyRequests({ targeting: { include_locations: [], exclude_locations: [{ state: "NY", country: "US" }] }, geo });
  check("blocker: no places, so no search is ever made of exclusions alone", noPlaces.blockers.length === 1 && noPlaces.requests.length === 0);
  const huge = buildCompanyRequests({ targeting: { include_locations: Array.from({ length: 3000 }, (_, i) => ({ city: `Somewhere Long Town Name ${i}`, state: "NY", country: "US" })) }, geo });
  check("blocker: more than 50 searches", huge.blockers.length === 1 && /more than one pull/.test(huge.blockers[0]) && huge.requests.length === 0);
  check("every search has places to include", [...r.requests, ...many.requests].every((q) => q.account.location.any.include.length > 0));
  check("the brake: a 100-company pull with 1 search stops at 16 credits", companySpendCeiling(100, 1) === 16);

  section("A1b. Every list in full: the plan views' place lists and the pull panel");
  const pl = placeLists(t, geo);
  check("placeLists: every place searched and left out, once each, as sent; an entry that can't be placed is not there",
    JSON.stringify(pl) === JSON.stringify({ include: ["Springfield, Illinois", "New York", "United States"], exclude: ["Normal, Illinois"] }), JSON.stringify(pl));
  check("... the builders' answers are unchanged: no place list in them or in their reports",
    !("places" in r) && !("placeList" in r) && !JSON.stringify(r.report).includes("placeList") && !("places" in huge));
  const hugeLists = placeLists({ include_locations: Array.from({ length: 3000 }, (_, i) => ({ city: `Somewhere Long Town Name ${i}`, state: "NY", country: "US" })) }, geo);
  check("... all 3,000 places listed even while a blocker leaves no request", hugeLists.include.length === 3000 && huge.requests.length === 0);
  const outMany = placeLists({ include_locations: [IL("Springfield")], exclude_locations: Array.from({ length: 450 }, (_, i) => ({ city: `Out${i}`, state: "NY", country: "US" })) }, geo);
  const outBuilt = buildCompanyRequests({ targeting: { include_locations: [IL("Springfield")], exclude_locations: Array.from({ length: 450 }, (_, i) => ({ city: `Out${i}`, state: "NY", country: "US" })) }, geo });
  check("... all 450 places left out listed, though a search sends 300 of them", outMany.exclude.length === 450 && outBuilt.requests[0].account.location.any.exclude.length === 300 && outBuilt.report.excludeLocations.sent === 300);
  const { companyPlan, companyPlanView } = await srcModule("lib/companies/server.ts");
  const view = companyPlanView(t, companyFiltersFor(null, "Cleaning").value, geo, "Cleaning");
  check("companyPlanView: placeList and excludePlaceList, and the 13 standard industries left out in full in its report",
    JSON.stringify(view.placeList) === JSON.stringify(pl.include) && JSON.stringify(view.excludePlaceList) === JSON.stringify(pl.exclude) && view.report.excludeIndustryValues?.length === 13,
    JSON.stringify({ placeList: view.placeList, industriesLeftOut: view.report.excludeIndustryValues?.length }));
  check("... companyPlan, whose report the runs route stores, carries no place list", !("placeList" in companyPlan(t, companyFiltersFor(null, "Cleaning").value, geo, "Cleaning")));
  const { planView } = await srcModule("lib/aiark/server.ts");
  check("planView (the AI Ark tab): placeList, the places the people searches ask for", JSON.stringify(planView(t, CLEANING_DEFAULTS, geo, "Cleaning").placeList) === JSON.stringify(pl.include));
  const pullSrc = source("src/components/companies/pull-panel.tsx");
  check("the pull panel's source: no list cut to 'and N more' or a few examples; the filters card and the plan show every value",
    !/and \$\{[^}]*\} more/.test(pullSrc) && !/\.slice\(0, \d+\)\.join/.test(pullSrc) && !pullSrc.includes("examples.slice") &&
      pullSrc.includes("<FullList items={f.value.industries} />") && pullSrc.includes("<FullList items={f.value.exclude_industries} />") &&
      pullSrc.includes("const places = plan.placeList ?? [];") && pullSrc.includes('<FullList label="Left out" items={r.excludeIndustryValues} />'));
  check("... places that can't be matched split in two: not searched, and not sent as left out",
    pullSrc.includes("dropped.filter((d) => !d.exclude)") && pullSrc.includes("dropped.filter((d) => d.exclude)") && pullSrc.includes("not sent as left out"));
  check("... the LinkedIn (AI Ark data) box: Show the lists, read from the settings route (no AI Ark call), and the Start button's reason names the card's new title",
    pullSrc.includes("fetch(`/api/aiark/linkedin-settings?tag=${encodeURIComponent(tag)}&kind=${plan.kind}`)") && pullSrc.includes("<LinkedinLists view={lists.view} />") &&
      pullSrc.includes('title="What an AI Ark search asks for"') && pullSrc.includes("Fix what is listed under “What an AI Ark search asks for”"));
  const listsSrc = source("src/components/aiark/linkedin-lists.tsx") + source("src/components/aiark/linkedin-settings-card.tsx");
  check("the LinkedIn lists: values not sent under their own reasons, narrowed places and save errors in full",
    listsSrc.includes("Not sent to AI Ark ({fmt(total)})") && !listsSrc.includes("it has no value for them") && !/n\.into\.slice\(0, \d+\)/.test(listsSrc) &&
      !/and \{fmt\(errors\.length - 20\)\} more/.test(listsSrc) && listsSrc.includes("<LinkedinLists view={view} onCard />"));

  section("A1c. New York City with its boroughs, Manhattan and The Bronx under all their names (2026-12-19)");
  const NY = (city) => ({ ...(city ? { city } : {}), state: "NY", country: "US" });
  const inNY = (names) => names.map((n) => `${n}, New York`);
  const NYC_NAMES = ["New York City", "New York", "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"];
  const nyT = { include_locations: [NY("New York City"), IL("Springfield")], exclude_locations: [NY("Bronx")] };
  const ny = buildCompanyRequests({ targeting: nyT, filters: null, geo });
  check("company searches: New York City under its names and its boroughs' less The Bronx's (left out under both), Springfield as before",
    JSON.stringify(ny.requests[0]?.account?.location?.any) ===
      JSON.stringify({ include: [...inNY(["New York City", "New York", "Manhattan", "Brooklyn", "Queens", "Staten Island"]), "Springfield, Illinois"], exclude: inNY(["The Bronx", "Bronx"]) }),
    JSON.stringify(ny.requests[0]?.account?.location));
  check("  … places counted by entry and listed once (placeLists), with a note naming the names and the places covered",
    ny.report.locations.total === 2 && JSON.stringify(ny.report.excludeLocations) === JSON.stringify({ total: 1, sent: 1 }) &&
      JSON.stringify(placeLists(nyT, geo)) === JSON.stringify({ include: ["New York City, New York", "Springfield, Illinois"], exclude: ["Bronx, New York"] }) &&
      ny.notes.some((n) => n.startsWith(`"New York City, New York" also goes out as "New York, New York", the way AI Ark often writes it, and with the places it covers: "Manhattan, New York", "Brooklyn, New York", "Queens, New York" and "Staten Island, New York". "The Bronx, New York" also goes out as "Bronx, New York"`)),
    JSON.stringify(ny.notes));
  const nyMany = buildCompanyRequests({ targeting: { include_locations: [...Array.from({ length: 400 }, (_, i) => ({ city: `Town${i}`, state: "NY", country: "US" })), NY("New York City")] }, geo });
  const nyGroups = nyMany.requests.map((q) => q.account.location.any.include);
  check("  … the place groups still within 950 bytes and 300 values, every name once, 401 places counted",
    nyGroups.length > 1 && nyGroups.every((g) => bytes(g) <= 950 && g.length <= 300) && nyGroups.flat().length === 408 && new Set(nyGroups.flat()).size === 408 &&
      nyMany.report.locations.total === 401, JSON.stringify({ groups: nyGroups.map((g) => g.length), total: nyMany.report.locations.total }));
  const nyOut = buildCompanyRequests({
    targeting: { include_locations: [IL("Springfield")], exclude_locations: [NY("New York City"), ...Array.from({ length: 449 }, (_, i) => ({ city: `Out${i}`, state: "NY", country: "US" }))] }, geo,
  });
  const nyOutSent = nyOut.requests[0]?.account?.location?.any?.exclude ?? [];
  check("  … 450 places left out with New York City first: 300 names sent, 293 places (New York City's 8 names), and the note says so",
    nyOutSent.length === 300 && nyOutSent.slice(0, 8).join("|") === inNY(NYC_NAMES).join("|") &&
      JSON.stringify(nyOut.report.excludeLocations) === JSON.stringify({ total: 450, sent: 293 }) &&
      nyOut.notes.includes("Only the first 293 of 450 excluded places are sent; all are re-checked after the pull."), JSON.stringify(nyOut.report.excludeLocations));
  const covered = buildCompanyRequests({ targeting: { include_locations: [NY("Brooklyn")], exclude_locations: [NY("New York City")] }, geo });
  check("  … an included borough under an excluded New York City has no name left: blocked, never a search with no place",
    covered.requests.length === 0 && covered.blockers.some((b) => b.startsWith("Every place the client's rules include is inside a place they leave out")),
    JSON.stringify(covered.blockers));
  check("  … the pull panel's \"Places left out\" row gives AI Ark's limit in names (300), not the places sent",
    pullSrc.includes("const EXCLUDE_NAMES_MAX = 300;") && !pullSrc.includes("(a search takes at most ${fmt(sentOut)})") &&
      pullSrc.includes("sent (a search takes at most ${fmt(EXCLUDE_NAMES_MAX)} names: a place AI Ark is sent under several names counts once for each)`"));

  section("A2. People requests send the same bytes as before the refactor (cleaning ones with the competitors list since 2026-11-21)");
  for (const [i, f] of A2_FIXTURES.entries()) {
    const out = buildRequests({ targeting: f.targeting, people: f.people === "cleaning" ? CLEANING_DEFAULTS : f.people, geo: A2_GEO, cleaning: f.cleaning });
    const hash = createHash("sha256").update(JSON.stringify(out)).digest("hex");
    check(`fixture ${i + 1}: buildRequests' answer matches the snapshot taken at main`, hash === f.hash, hash);
  }

  section("A3. Company Search through a fake transport");
  {
    const { client, sent } = fakeAiArk([{ status: 200, json: { content: [{ id: "a" }, { id: "b" }], totalElements: 7 }, headers: { "X-Credit": "-0.2" } }]);
    const p = await client.companySearch({ account: {} }, { page: 2, size: 2, lists: ["L1"] });
    const body = JSON.parse(sent[0].body);
    check("200: the companies, the total, X-Credit, company_id lists, page and size", p.content.length === 2 && p.totalElements === 7 && p.credits === 0.2 && sent[0].url.endsWith("/v1/companies") && JSON.stringify(body.lists) === '{"company_id":{"exclude":["L1"]}}' && body.page === 2 && body.size === 2);
  }
  check("200 empty: no matches, nothing charged", (await fakeAiArk([{ status: 200, json: { content: [], totalElements: 0 } }]).client.companySearch({}, {})).credits === 0);
  check("404: no matches", (await fakeAiArk([{ status: 404, json: { status: 404, error: "data not found" } }]).client.companySearch({}, {})).content.length === 0);
  check("400 too large: an error, with AI Ark's message kept", /request size must less/.test((await failure(() => fakeAiArk([{ status: 400, json: { status: 400, error: "request size must less or equal to {0,number} bytes" } }]).client.companySearch({}, {})))?.message ?? ""));
  const e401 = await failure(() => fakeAiArk([{ status: 401, json: {} }]).client.companySearch({}, {}));
  const e403 = await failure(() => fakeAiArk([{ status: 403, json: {} }]).client.companySearch({}, {}));
  const e402 = await failure(() => fakeAiArk([{ status: 402, json: {} }]).client.companySearch({}, {}));
  check("401 and 403: the key; 402: out of credits", e401?.kind === "key" && e403?.kind === "key" && e402?.kind === "credits");
  {
    const { client, sent } = fakeAiArk([{ status: 429, json: { message: "API rate limit exceeded" }, headers: { "retry-after": "2" } }, { status: 200, json: { content: [{ id: "a" }] } }]);
    check("429 with Retry-After, then success", (await client.companySearch({}, {})).content.length === 1 && sent.length === 2);
  }
  {
    const { client, sent } = fakeAiArk([{ status: 503, json: {} }, { status: 200, json: { content: [] } }]);
    check("5xx: not tried again (a repeat could pay twice)", (await failure(() => client.companySearch({}, {})))?.kind === "server" && sent.length === 1);
    const lost = fakeAiArk([Object.assign(new TypeError("fetch failed made-up-token-ab12"), { cause: { code: "ECONNRESET" } }), { status: 200, json: { content: [] } }]);
    const e = await failure(() => lost.client.companySearch({}, {}));
    check("no answer at all: not tried again, and the key never shows in the error", e?.kind === "network" && lost.sent.length === 1 && !e.message.includes("made-up-token-ab12"));
  }
  check("an answer with no list of companies is a failed read", (await failure(() => fakeAiArk([{ status: 200, json: { totalElements: 3 } }]).client.companySearch({}, {})))?.kind === "server");
  check("X-Credit missing: 0.1 a company", (await fakeAiArk([{ status: 200, json: { content: [{ id: "a" }, { id: "b" }, { id: "c" }] } }]).client.companySearch({}, {})).credits === 0.3);
  check("X-Credit not a number: 0.1 a company", (await fakeAiArk([{ status: 200, json: { content: [{ id: "a" }] }, headers: { "X-Credit": "n/a" } }]).client.companySearch({}, {})).credits === 0.1);

  section("A4. Exclusion lists by type");
  {
    const { client, sent } = fakeAiArk([{ status: 200, json: { id: "L" } }, { status: 200, json: { id: "M" } }]);
    await client.createList(["x"], "company_id");
    await client.createList(["y"]);
    check("createList sends company_id when asked; the people call still sends people_id", JSON.parse(sent[0].body).type === "company_id" && JSON.parse(sent[1].body).type === "people_id");
  }

  section("A5. A company's input cells");
  const ji = companyInputs(DOCS_COMPANY);
  check("the docs' example: the domain without its scheme, the headcount outside its band, every value text",
    ji.domain === "jet.com" && ji.employees === "1,537 (5,001–10,000)" && ji.aiark_email === "help@jet.com" && Object.values(ji).every((v) => typeof v === "string"), JSON.stringify({ d: ji.domain, e: ji.employees }));
  const jo = JSON.parse(ji.offices);
  check("the docs' example: its head office listed once (AI Ark repeats it among the offices), first", jo.length === 1 && jo[0].hq === true && jo[0].state === "nj - new jersey", ji.offices);
  const jr = resolveOffice(jo[0], geo);
  check("the docs' example: \"nj - new jersey\" with no country is New Jersey, US", jr.country === "US" && jr.state === "NJ" && jr.city === "hoboken", JSON.stringify(jr));
  // The company inside the docs' People Search example: "Madison, Wi", no state.
  const madison = {
    id: "v", summary: { name: "Example Cleaning", staff: { total: 113, range: { start: 11, end: 50 } } }, link: { domain: "example-madison.example" },
    location: { headquarter: { continent: "North America", country: "United States", city: "Madison, Wi" }, locations: [{ continent: "North America", country: "United States", city: "Madison, Wi" }] },
  };
  const mo = officesOf(madison);
  check("\"Madison, Wi\" with no state: city Madison, state Wisconsin", mo.length === 1 && mo[0].city === "Madison" && resolveOffice(mo[0], geo).state === "WI", JSON.stringify(mo));
  const big = { id: "x", location: { headquarter: { city: "A", state: "Ohio", country: "United States" }, locations: Array.from({ length: 40 }, (_, i) => ({ city: `B${i}`, state: "Ohio", country: "United States" })) } };
  const bigInputs = companyInputs(big);
  check("offices without repeats, head office first, at most 25", JSON.parse(bigInputs.offices).length === 25 && JSON.parse(bigInputs.offices)[0].hq === true && bigInputs.office_count === "41");

  section("A6. Place keys");
  const entries = [IL("Springfield"), { state: "IL", country: "US" }, { country: "US" }];
  const keys = companyPlaceKeys({ location: { headquarter: { city: "springfield", state: "il - illinois" } } }, geo);
  check("an office's keys and a client entry's key agree, for a city, a state and a country", entries.every((e) => keys.includes(placeKeyOf(e))), JSON.stringify({ keys, entries: entries.map(placeKeyOf) }));
  const nyc = { city: "New York City", state: "NY", country: "US" };
  const officeIn = (city, state) => companyPlaceKeys({ location: { headquarter: { city, state, country: "United States" } } }, geo);
  check(`AI Ark's "New York, New York" office is Manhattan (read as a lead with no ZIP, 2026-12-19), "New York City, NY" New York City; an entry spelled New York is New York City (162); Texas' New York is neither`,
    JSON.stringify(officeIn("New York", "New York")) === JSON.stringify(["US", "US|NY", "US|NY|manhattan"]) && officeIn("New York City", "NY").includes(placeKeyOf(nyc)) &&
      placeKeyOf({ ...nyc, city: "New York" }) === placeKeyOf(nyc) && placeKeyOf(nyc) === "US|NY|newyorkcity" &&
      officeIn("Bronx", "NY").includes("US|NY|thebronx") && !officeIn("New York", "Texas").includes(placeKeyOf(nyc)) && officeIn("New York", "Texas").includes("US|TX|newyork"),
    JSON.stringify({ ny: officeIn("New York", "New York"), tx: officeIn("New York", "Texas"), nyc: placeKeyOf(nyc) }));
  check("an office's postal code is not read: a \"New York, New York\" office with a Brooklyn ZIP is Manhattan all the same (its leads carry no ZIP)",
    companyPlaceKeys({ location: { headquarter: { city: "New York", state: "NY", country: "United States", postal_code: "11201" } } }, geo).includes("US|NY|manhattan"));
  check("placeKeysOf: an NYC entry (either spelling) covers its own key and its five boroughs'; a borough, a state or a country only its own",
    JSON.stringify(placeKeysOf(NY("New York"))) === JSON.stringify(["US|NY|newyorkcity", "US|NY|manhattan", "US|NY|brooklyn", "US|NY|queens", "US|NY|thebronx", "US|NY|statenisland"]) &&
      JSON.stringify(placeKeysOf(NY("Brooklyn"))) === JSON.stringify(["US|NY|brooklyn"]) && JSON.stringify(placeKeysOf(NY(null))) === JSON.stringify(["US|NY"]) &&
      JSON.stringify(placeKeysOf({ country: "US" })) === JSON.stringify(["US"]) && JSON.stringify(placeKeysOf({ city: "X", country: "US" })) === JSON.stringify([]));
  const match = companyMatch({ targeting: { include_locations: [IL("Springfield")], exclude_locations: [IL("Normal")] }, request: r.requests[0], geo });
  const rec = (location, summary = {}) => ({ id: "c", summary: { name: "Northgate Dental Group", industry: "dental", type: "PRIVATELY_HELD", staff: { total: 20, range: { start: 11, end: 50 } }, ...summary }, industries: ["dental"], location });
  check("the free copy takes a company with its head office in the place", matchesCompanyFilters(rec({ headquarter: { city: "Springfield", state: "Illinois", country: "United States" } }), match, geo));
  check("... or a branch in it", matchesCompanyFilters(rec({ headquarter: { city: "Bismarck", state: "North Dakota", country: "United States" }, locations: [{ city: "Springfield", state: "IL", country: "United States" }] }), match, geo));
  check("... but not one with no office there", !matchesCompanyFilters(rec({ headquarter: { city: "Peoria", state: "Illinois", country: "United States" } }), match, geo));
  check("... nor one with an office in an excluded place", !matchesCompanyFilters(rec({ headquarter: { city: "Springfield", state: "Illinois" }, locations: [{ city: "Normal", state: "IL" }] }), match, geo));
  check("... nor a government agency, for a cleaning client", !matchesCompanyFilters(rec({ headquarter: { city: "Springfield", state: "Illinois" } }, { type: "GOVERNMENT_AGENCY" }), match, geo));
  check("... nor one whose name holds an excluded word", !matchesCompanyFilters(rec({ headquarter: { city: "Springfield", state: "Illinois" } }, { name: "Springfield Janitorial" }), match, geo));
  // An entry covers its parts in the registry copy too (169): an NYC client's keys hold the five boroughs', an excluded borough only its own.
  const nyRules = { include_locations: [NY("New York City")], exclude_locations: [NY("Bronx")] };
  const nyMatch = companyMatch({ targeting: nyRules, request: buildCompanyRequests({ targeting: nyRules, geo }).requests[0], geo });
  const hqIn = (city, state, locations = []) => rec({ headquarter: { city, state, country: "United States" }, locations });
  check("the free copy reads an NYC entry with its boroughs: a head office written New York, New York (Manhattan), New York City, NY or Brooklyn is in; one with an office in an excluded Bronx is not",
    JSON.stringify(nyMatch.include) === JSON.stringify(["US|NY|newyorkcity", "US|NY|manhattan", "US|NY|brooklyn", "US|NY|queens", "US|NY|thebronx", "US|NY|statenisland"]) &&
      JSON.stringify(nyMatch.exclude) === JSON.stringify(["US|NY|thebronx"]) &&
      matchesCompanyFilters(hqIn("New York", "New York"), nyMatch, geo) && matchesCompanyFilters(hqIn("New York City", "NY"), nyMatch, geo) &&
      matchesCompanyFilters(hqIn("Brooklyn", "New York"), nyMatch, geo) && !matchesCompanyFilters(hqIn("New York", "New York", [{ city: "Bronx", state: "NY" }]), nyMatch, geo) &&
      !matchesCompanyFilters(hqIn("Albany", "New York"), nyMatch, geo),
    JSON.stringify(nyMatch));
  const manRules = { include_locations: [NY("Manhattan")] };
  const manMatch = companyMatch({ targeting: manRules, request: buildCompanyRequests({ targeting: manRules, geo }).requests[0], geo });
  check("a Manhattan client's free copy takes a \"New York, New York\" office (the lead rule), not a \"New York City, NY\" or Brooklyn one",
    JSON.stringify(manMatch.include) === JSON.stringify(["US|NY|manhattan"]) && matchesCompanyFilters(hqIn("New York", "New York"), manMatch, geo) &&
      !matchesCompanyFilters(hqIn("New York City", "NY"), manMatch, geo) && !matchesCompanyFilters(hqIn("Brooklyn", "NY"), manMatch, geo), JSON.stringify(manMatch));
  const exNyc = companyMatch({ targeting: { include_locations: [NY(null)], exclude_locations: [NY("New York City")] }, request: null, geo });
  check("an excluded New York City leaves out its boroughs' offices too, not Albany's",
    exNyc.exclude.length === 6 && !matchesCompanyFilters(hqIn("Queens", "NY"), { ...exNyc, terms: [] }, geo) && matchesCompanyFilters(hqIn("Albany", "NY"), { ...exNyc, terms: [] }, geo),
    JSON.stringify(exNyc));

  section("A7. Phase 1's own steps are gone");
  check("no pick_emails or verify_emails action, and no v1 columns or prompts in company-template.mjs",
    !("pick_emails" in ACTIONS) && !("verify_emails" in ACTIONS) && ["COMPANY_COLUMNS", "PROMPTS", "WEBSITE_PROMPT", "EMAIL_PROMPT_FIRST", "EMAIL_PROMPT_SECOND", "COMPANY_TEMPLATE"].every((k) => !(k in companyTemplate)));
  check("phase 1's three model settings and its checks per company are not read", !MODEL_SETTINGS.some((k) => ["website_search", "email_search_first", "email_search_second"].includes(k)) && !("email_checks_per_company" in settingsFrom([]).company_pipeline));
  check("C#34's stand-in pulls the addresses out of free text, lower case, once each, in order, and no URL",
    JSON.stringify(emailsIn("Write to OFFICE@acme.example, or info@acme.example; office@acme.example. https://www.acme.example/contact")) === JSON.stringify(["office@acme.example", "info@acme.example"]));

  section("A8. Reoon's verdicts");
  const vw = source("scripts/validation-worker.mjs");
  const mapStatus = new Function(`${/function mapStatus\(native\) \{[\s\S]*?\n\}/.exec(vw)[0]}; return mapStatus;`)();
  const natives = ["safe", "valid", "role_account", "catch_all", "invalid", "disposable", "spamtrap", "disabled", "inbox_full", "unknown", "", "weird", "SAFE"];
  check("every Reoon word maps as mapStatus in validation-worker.mjs maps it", natives.every((n) => mapStatus(n) === mapReoonStatus(n)));
  const fakeDb = (known = []) => ({ query: async (sql) => ({ rows: sql.includes("FROM email_validations") ? known : [] }) });
  resetCompanyActions();
  const noKey = await ACTIONS.reoon_verify.run({ inputs: { email: "ok@a8.cptest.example" }, env: {}, db: fakeDb(), settings: settingsFrom([]) });
  const reused = await ACTIONS.reoon_verify.run({ inputs: { email: "gone@a8.cptest.example" }, env: {}, db: fakeDb([{ native_status: "invalid", validated_at: new Date() }]), settings: settingsFrom([]) });
  check("no key: the cell waits; a final rejection already held is reused for free, key or not",
    noKey.status === "needs_key" && /ENRICH_REOON_API_KEY/.test(noKey.note) && reused.status === "done" && reused.value.status === "invalid" && /Reused/.test(reused.note) && net.calls.reoon === 0,
    JSON.stringify({ noKey, reused }));

  section("A9. The companies_v2 template, compiled from the made-up originals");
  const COLS = COMPILED.companies;
  const keySet = new Set(COLS.map((c) => c.key));
  const exprs = (c) => [c.formula, c.run_if, ...(c.waterfall ?? []), ...Object.values(c.inputs ?? {})].filter(Boolean);
  const absent = new Set([...COMPANY_ABSENT_KEYS, "created_at"]);
  check("the three templates compile, and order() finds no loop", COLS.length > 40 && COMPILED.inboxes.length > 30 && COMPILED.people.length > 50);
  check("every action is in ACTIONS", Object.values(COMPILED).flat().filter((c) => c.kind === "action").every((c) => ACTIONS[c.action]));
  check("every {{key}} is a column, or one the template declares absent", COLS.every((c) => exprs(c).every((x) => [...refs(x)].every((k) => keySet.has(k) || absent.has(k)))));
  const byKey = new Map(COLS.map((c) => [c.key, c]));
  const reaches = (key, seen = new Set()) => {
    if (key === "passes_filters" || key === "master_filter") return true;
    if (seen.has(key)) return false;
    seen.add(key);
    const c = byKey.get(key);
    return c ? [...refs(c.run_if ?? "")].some((k) => reaches(k, seen)) : false;
  };
  const paid = COLS.filter((c) => c.phase === 1 && ["ai_web", "reoon_verify", "anyapi_google_search", "anyapi_page_contact"].includes(c.action));
  check("every paid column's run condition needs the client's rules (the Master Filter or passes_filters), directly or through the column it reads; AnyAPI's two (C8) too",
    paid.length === 10 && paid.every((c) => reaches(c.key)) && paid.filter((c) => c.action.startsWith("anyapi_")).length === 2,
    paid.filter((c) => !reaches(c.key)).map((c) => c.key).join());
  const c30 = byKey.get("first_general_email");
  const vendorNamed = Object.values(COMPILED).flat().filter((c) => /icypeas/i.test(`${c.name} ${c.description ?? ""} ${c.provider ?? ""}`));
  check("C#30's place is named First general email, and no compiled column names the vendor Clay called there (2026-11-30)",
    c30?.name === "First general email" && c30.description?.startsWith("Clay's general email lookup (C#30), changed.") && vendorNamed.length === 0,
    `${c30?.name}; ${vendorNamed.map((c) => c.key).join(", ")}`);
  check("ROLE_PREFIX_SOURCE is ROLE_PREFIXES in detect-email-type.ts", source("src/lib/uploads/detect-email-type.ts").includes(`/${ROLE_PREFIX_SOURCE}/i`));
  const shipped = JSON.stringify({ COMPANY_COLUMNS_V2, INBOX_COLUMNS, PEOPLE_COLUMNS, DIRECTORY_BLOCKLIST, JUNK_LOCAL_PARTS, JUNK_DOMAINS });
  const clients = await all(`SELECT tag, name FROM client_tags WHERE NOT starts_with(tag, $1)`, [PREFIX]);
  const names = [...new Set(clients.flatMap((c) => [c.tag, c.name]).filter((s) => typeof s === "string" && s.trim().length >= 3).map((s) => s.trim().toLowerCase()))];
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = names.filter((n) => new RegExp(`(^|[^a-z0-9])${esc(n)}($|[^a-z0-9])`, "i").test(shipped));
  check(`the template modules and lists name none of the ${clients.length} local clients`, named.length === 0, `${named.length} client tags or names found (not printed)`);
  check("nothing in them is shaped like a key", !/sk-[A-Za-z0-9_-]{20,}|Bearer [A-Za-z0-9._-]{24,}|key=[A-Za-z0-9]{20,}/.test(shipped));

  section("A10. ai_web's request (C#24, compiled from the made-up originals)");
  const c24 = { ...COLS.find((c) => c.key === "companys_website"), run_if: null, position: 99 };
  const cols = [
    ...["company", "use_city", "use_state", "use_address", "category", "sub_category", "company_linkedin_url"].map((key, i) => ({ key, kind: "input", position: i, phase: 1 })),
    c24,
  ];
  const cellsOf = () => new Map([
    ["company", { status: "done", value: "A10 Dental" }],
    ["use_city", { status: "done", value: "Springfield" }],
    ["use_state", { status: "done", value: "IL" }],
  ]);
  const memoryDb = { query: async () => ({ rows: [] }) }; // no answer remembered, and nothing kept
  const ask = async (settings) => {
    const out = { body: null, run: null, hash: null, cell: null };
    const sentBefore = net.bodies.length;
    const res = await runRow({
      row: { id: 1, created_at: new Date() }, table: { client_tag: tag("A10"), template: "companies_v2" }, columns: cols, cells: cellsOf(),
      env: KEYS, db: memoryDb, settings,
      hooks: { changed: (k, c) => k === "companys_website" && Object.assign(out, { hash: c.input_hash, cell: c }), ran: (x) => (out.run = x) },
    });
    out.body = net.bodies.length > sentBefore ? net.bodies.at(-1) : null;
    return { ...out, res };
  };
  const s1 = settingsFrom([{ key: "models", value: { companys_website: { model: "gpt-4o-mini", max_searches: 2 } } }]);
  const s2 = settingsFrom([{ key: "models", value: { companys_website: { model: "gpt-5-nano", reasoning_effort: "low", max_searches: 3 } } }]);
  const a = await ask(s1);
  const b1 = a.body;
  check("the model comes from the setting; the web_search tool with no user location (the originals send none), max_tool_calls, no reasoning",
    b1?.model === "gpt-4o-mini" && JSON.stringify(b1.tools) === '[{"type":"web_search"}]' && b1.max_tool_calls === 2 && !b1.reasoning && b1.input.includes("business=A10 Dental;"), JSON.stringify(b1)?.slice(0, 300));
  check("the number of searches is kept with the usage", a.run?.response?.web_searches === 2 && a.run.response.usage.input_tokens === 900, JSON.stringify(a.run?.response));
  const b = await ask(s2);
  check("reasoning is sent only when the setting has it", b.body?.model === "gpt-5-nano" && b.body.reasoning?.effort === "low" && b.body.max_tool_calls === 3);
  check("swapping the model changes the model, not the cell's input hash", a.hash && a.hash === b.hash, `${a.hash} / ${b.hash}`);
  const missing = await ask(settingsFrom([{ key: "models", value: { companys_website: null } }]));
  check("a missing model setting is an error, never another model", missing.res.errors === 1 && !missing.body && /No model is set/.test(missing.cell?.note ?? ""));
  check("page sizes divide the offset they start at", pageSizeAt(0, 37) === 37 && pageSizeAt(300, 37) === 30 && pageSizeAt(330, 7) === 6 && pageSizeAt(9797, 2) === 1);
}

// ── B. Demo pulls ───────────────────────────────────────────────────────────

const A = tag("A"); // cleaning, Springfield and Peoria: the routes, a first and a second pull
const B = tag("B"); // Springfield, saved size band: copies at no charge
const C = tag("C"); // a crash, then the brake
const D = tag("D"); // a claim lost mid-slice
const E = tag("E"); // the 10,000 cap, lowered
const E2 = tag("E2"); // the cap with no lists left
const F = tag("F"); // cancel, errors, lost pages
const K = tag("K"); // the shared list budget, live pulls

async function partB(routes) {
  const { setup, count, runs, cancel } = routes;
  await addClient(A, { type: "Cleaning", places: [IL("Springfield"), IL("Peoria")], terms: ["bar"], cleaning: true });
  await addClient(B, { places: [IL("Springfield")], filters: { employee_bands: [{ start: 11, end: 50 }] } });
  await addClient(C, { places: [IL("Decatur"), IL("Champaign"), IL("Rockford")] });
  await addClient(D, { places: [IL("Joliet"), IL("Elgin")] });
  await addClient(E, { places: [IL("Aurora"), IL("Naperville")] });
  await addClient(E2, { places: [IL("Evanston")] });
  await addClient(F, { places: [IL("Waukegan"), IL("Cicero")] });
  await addClient(K, { places: [IL("Skokie")] });
  resetClientChecks();
  T.worker = heartbeat();

  section("B1. The pull route: a first pull makes the table, a source and a run");
  const versions = async (t) => {
    const s = await call(setup.GET, { query: { tag: t } });
    return { rulesVersion: s.body?.targeting?.version ?? null, filtersVersion: s.body?.filters?.version ?? null, setup: s };
  };
  let v = await versions(A);
  check("the setup route: rules, company filters (a cleaning client's defaults), one search, the worker", v.setup.status === 200 && v.setup.body.plan?.searches === 1 && v.setup.body.filters.defaultsFrom === "cleaning" && v.setup.body.worker?.companyRuns === true && v.setup.body.pipeline.enabled === true, JSON.stringify(v.setup.body?.plan?.blockers ?? v.setup.body));
  const counted = await call(count.POST, { body: { tag: A, mode: "demo", ...v } });
  const c = counted.body;
  check("the count: the matches, per search, the credits, 5 example companies", counted.status === 200 && c.total > 0 && c.perSearch.length === 1 && c.total === c.perSearch[0] && c.sample.length === Math.min(5, c.total) && c.credits === Math.round(Math.min(5, c.total) * 10) / 100, JSON.stringify(c).slice(0, 300));
  const pullBody = (over = {}) => ({ tag: A, mode: "demo", size: 40, matchCount: c.total, rulesVersion: v.rulesVersion, filtersVersion: v.filtersVersion, ...over });
  check("no count, no pull (409)", (await call(runs.POST, { body: pullBody({ matchCount: undefined }) })).status === 409);
  check("a size over 100,000, the most one pull may ask for (in parts): 400", (await call(runs.POST, { body: pullBody({ size: COMPANY_SERIES_MAX + 1 }) })).status === 400);
  // Over the largest pull a pull runs in parts (B14), which an older worker would end after part 1.
  const largestNow = settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).company_pipeline.max_pull_size;
  T.worker = heartbeat({ parts: false });
  const noParts = await call(runs.POST, { body: pullBody({ size: largestNow + 1 }) });
  T.worker = heartbeat();
  check("a size over the largest pull with a worker that can't pull in parts: 409, and nothing is started",
    noParts.status === 409 && /can't pull in parts yet/.test(noParts.body?.error ?? "") && (await one(`SELECT count(*)::int AS n FROM aiark_company_runs WHERE client_tag = $1`, [A])).n === 0,
    JSON.stringify(noParts.body));
  T.worker = heartbeat({ online: false });
  check("worker offline: 409", (await call(runs.POST, { body: pullBody() })).status === 409);
  T.worker = heartbeat({ companyRuns: false });
  check("a worker that doesn't do company pulls: 409", (await call(runs.POST, { body: pullBody() })).status === 409);
  T.worker = heartbeat();
  T.role = "viewer";
  check("viewers can't count or pull (403)", (await call(count.POST, { body: { tag: A, mode: "demo", ...v } })).status === 403 && (await call(runs.POST, { body: pullBody() })).status === 403);
  T.role = "manager";
  await setPipeline(false);
  check("pulls switched off: the count and the pull are refused (409)", (await call(count.POST, { body: { tag: A, mode: "demo", ...v } })).status === 409 && (await call(runs.POST, { body: pullBody() })).status === 409);
  await pool.query(`UPDATE enrich_settings SET value = value || '{"enabled": true, "tags": []}'::jsonb WHERE key = 'company_pipeline'`);
  const notListedCount = await call(count.POST, { body: { tag: A, mode: "demo", ...v } });
  const notListedPull = await call(runs.POST, { body: pullBody() });
  check("pulls on, but the client not on their client list: the count and the pull are refused (409)",
    notListedCount.status === 409 && /client list/.test(notListedCount.body?.error ?? "") && notListedPull.status === 409 && /client list/.test(notListedPull.body?.error ?? ""));
  await setPipeline(true);
  const first = await call(runs.POST, { body: pullBody() });
  const run1 = first.body?.run;
  check("the pull is queued (201)", first.status === 201 && run1?.status === "queued" && run1.size_requested === 40, JSON.stringify(first.body).slice(0, 300));
  const table = await one(`SELECT kind, template, name FROM enrich_tables WHERE id = $1`, [run1?.table_id]);
  const sources = await all(`SELECT kind, meta->>'run_id' AS run FROM enrich_sources WHERE table_id = $1 ORDER BY kind`, [run1?.table_id]);
  const three = await all(`SELECT kind, template, name FROM enrich_tables WHERE client_tag = $1 ORDER BY kind`, [A]);
  check("its table is the client's Companies template table (companies_v2), made with its General and People tables",
    table?.kind === "companies" && table.template === "companies_v2" && table.name === "Companies (pipeline)" && three.map((x) => x.template).join() === "companies_v2,inboxes_v1,people_v1", JSON.stringify(three));
  check("a source for what it buys and one for what it copies free", sources.map((s) => `${s.kind}:${s.run === run1?.id}`).join() === "ai_ark:true,registry:true", JSON.stringify(sources));
  check("a second pull while one is going: 409", (await call(runs.POST, { body: pullBody() })).status === 409);
  check("the pull is in the audit log; a demo count writes none, as on the AI Ark tab", !T.audits.some((x) => x.action === "companies_count") && T.audits.some((x) => x.action === "companies_run"), JSON.stringify(T.audits.map((x) => x.action)));

  section("B2. A rules change after the count");
  await pool.query(`UPDATE client_targeting SET exclude_terms = exclude_terms || '{cptest term}', updated_at = now() WHERE client_tag = $1`, [A]);
  resetClientChecks();
  const stale = await call(count.POST, { body: { tag: A, mode: "demo", ...v } });
  check("the count answers 409 with changed, and spends nothing", stale.status === 409 && stale.body.changed === true);

  section("B3. A pull to its size");
  const txA = createDemoTransport({});
  const st1 = await drive(run1.id, demoClient(txA));
  const r1 = await runOf(run1.id);
  const tableA = r1.table_id;
  const cells = await one(`SELECT count(DISTINCT c.row_id)::int AS rows, count(*)::int AS cells FROM enrich_cells c JOIN enrich_rows r ON r.id = c.row_id WHERE r.table_id = $1`, [tableA]);
  const registered = await one(`SELECT count(*)::int AS n FROM aiark_companies WHERE run_id = $1`, [run1.id]);
  const src = await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [r1.source_id]);
  check("done at its size", st1 === "done" && r1.pulled === 40, `${st1} ${r1.pulled} ${r1.stop_reason ?? ""}`);
  check("rows, input cells, the registry and the counters agree", (await rowsIn(tableA)) === 40 && cells.rows === 40 && cells.cells >= 40 * 8 && registered.n === 40 && r1.progress.bought === 40 && r1.bought_before === 0, JSON.stringify({ cells, registered: registered.n, bought: r1.progress.bought }));
  check("credits are 0.1 a company returned, as AI Ark charged them", Number(r1.credits_used) === 4 && txA.state.charged === 4, `${r1.credits_used} vs ${txA.state.charged}`);
  check("the sources count what came in", src.received === 40 && src.created === 40, JSON.stringify(src));
  check("the balance before and after is recorded", r1.credits_before != null && r1.credits_after != null);

  section("B4. A second pull for the same client");
  check("a pull with the rules it was counted for, after they changed: 409", (await call(runs.POST, { body: pullBody() })).status === 409);
  v = await versions(A);
  const recount = await call(count.POST, { body: { tag: A, mode: "demo", ...v } });
  const second = await call(runs.POST, { body: pullBody({ matchCount: recount.body?.total, ...v }) });
  const run2 = second.body?.run;
  check("the second pull reuses the client's table", second.status === 201 && run2?.table_id === tableA);
  const colCount = await one(`SELECT count(*)::int AS n, count(DISTINCT key)::int AS k FROM enrich_columns WHERE table_id = $1`, [tableA]);
  check("its columns were brought up to date, not added twice", colCount.n === COMPILED.companies.length && colCount.k === colCount.n, JSON.stringify(colCount));
  await drive(run2.id, demoClient(txA));
  const r2 = await runOf(run2.id);
  const firstBought = await boughtBy(run1.id);
  const overlap = [...(await boughtBy(run2.id))].filter((id) => firstBought.has(id)).length;
  check("it buys none of the first pull's companies", r2.bought_before === 0 && overlap === 0 && (await repeatedKeys(tableA)) === 0 && r2.progress.excluded >= 40, JSON.stringify({ before: r2.bought_before, overlap, excluded: r2.progress.excluded }));
  check("... and pays only for what it bought", Number(r2.credits_used) === Math.round((r2.progress.bought ?? 0) * 10) / 100);

  section("B5. Another client sharing a place: copied at no charge");
  const vB = await versions(B);
  const countB = await call(count.POST, { body: { tag: B, mode: "demo", ...vB } });
  const pullB = await call(runs.POST, { body: { tag: B, mode: "demo", size: 300, matchCount: countB.body?.total ?? 0, ...vB } });
  const runB = pullB.body?.run;
  await drive(runB.id, demoClient(createDemoTransport({})));
  const rb = await runOf(runB.id);
  const copied = await all(
    `SELECT c.record, c.company_id FROM enrich_rows r JOIN aiark_companies c ON 'aiark:' || c.company_id = r.row_key
      WHERE r.table_id = $1 AND r.source_id = $2`,
    [rb.table_id, rb.registry_source_id]
  );
  const copyMatch = rb.filters.copy;
  const fromA = new Set([...firstBought, ...(await boughtBy(run2.id))]);
  check("A's companies in Springfield that fit B's size band are copied", rb.from_registry > 0 && copied.length === rb.from_registry && copied.every((x) => fromA.has(x.company_id)), JSON.stringify({ copied: rb.from_registry }));
  check("every copy has an office in B's places and passes B's filters", copied.every((x) => companyPlaceKeys(x.record, GEO).includes("US|IL|springfield") && matchesCompanyFilters(x.record, copyMatch, GEO)));
  check("copies cost nothing: the credits are what B bought", Number(rb.credits_used) === Math.round((rb.progress.bought ?? 0) * 10) / 100, JSON.stringify({ used: rb.credits_used, bought: rb.progress.bought, copied: rb.from_registry }));
  // B's lists leave out the registry companies with an office in B's places. One
  // AI Ark matched to the place but whose offices the lead database places
  // elsewhere is in neither the copy nor the lists, so it can be paid for again
  // (0.1 credit) and is then "Outside the client's area". Nothing else can be.
  const again = await all(
    `SELECT c.place_keys FROM enrich_rows r JOIN enrich_cells p ON p.row_id = r.id AND p.column_key = 'pulled_before'
       JOIN aiark_companies c ON 'aiark:' || c.company_id = r.row_key
      WHERE r.table_id = $1 AND r.source_id = $2`,
    [rb.table_id, rb.source_id]
  );
  check("a company bought again is only one with no office in B's places", again.length === rb.bought_before && again.every((x) => !x.place_keys.some((k) => copyMatch.include.includes(k))), JSON.stringify({ before: rb.bought_before, again: again.length }));
  await settle();

  section("B6. A crash before a page is written, and a claim lost mid-slice");
  {
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const cf = demoClient(tx);
    const run = await newRun(C, { size: 100 });
    await step(cf); // the registry copy
    await step(cf); // the lists
    let fails = 4; // the write and its 3 retries
    const crashing = {
      query: (sql, params) => {
        if (sql.includes("WITH st AS") && fails-- > 0) return Promise.reject(new Error("Connection terminated unexpectedly"));
        return pool.query(sql, params);
      },
    };
    const calls0 = tx.state.companyCalls;
    await advanceOneCompanyRun({ pool: crashing, env: { AIARK_DEMO: "1" }, clientFor: cf, log: quiet });
    const mid = await runOf(run.id);
    await due(run.id);
    const st = await drive(run.id, cf);
    const end = await runOf(run.id);
    check("the page bought but never written is bought again on resume, once", mid.pulled === 0 && mid.attempts === 1 && tx.state.companyCalls - calls0 === 2, `${mid.pulled} ${mid.attempts} ${tx.state.companyCalls - calls0}`);
    check("... and its companies go in once", st === "done" && end.pulled === 100 && (await rowsIn(end.table_id)) === 100 && (await repeatedKeys(end.table_id)) === 0);
  }
  {
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const cf = demoClient(tx);
    const run = await newRun(D, { size: 300 });
    await step(cf);
    await step(cf);
    let stolen = false;
    const thief = {
      query: async (sql, params) => {
        if (!stolen && sql.includes("WITH st AS")) {
          stolen = true; // another worker takes the pull just as this one writes
          await pool.query(`UPDATE aiark_company_runs SET claim_token = gen_random_uuid(), claimed_at = now() - interval '11 minutes' WHERE id = $1`, [run.id]);
        }
        return pool.query(sql, params);
      },
    };
    const calls0 = tx.state.companyCalls;
    await advanceOneCompanyRun({ pool: thief, env: { AIARK_DEMO: "1" }, clientFor: cf, log: quiet });
    const st = await drive(run.id, cf);
    const end = await runOf(run.id);
    check("a claim lost mid-slice: the page is written anyway (it is paid for), the resume repeats at most that page",
      st === "done" && tx.state.companyCalls - calls0 <= 3 && end.pulled === 160 && (await rowsIn(end.table_id)) === 160 && (await repeatedKeys(end.table_id)) === 0,
      JSON.stringify({ st, calls: tx.state.companyCalls - calls0, pulled: end.pulled, rows: await rowsIn(end.table_id) }));
  }

  section("B7. Cancel");
  {
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const queued = await newRun(F, { size: 50 });
    const res = await call(cancel.POST, { body: { id: queued.id } });
    const worked = await step(demoClient(tx));
    const q = await runOf(queued.id);
    check("cancelled while queued: never claimed, nothing bought", res.status === 200 && worked === null && tx.state.companyCalls === 0 && q.status === "cancelled" && q.finished_at);
    check("a pull that isn't going can't be cancelled (409)", (await call(cancel.POST, { body: { id: queued.id } })).status === 409);
    const run = await newRun(F, { size: 300 });
    const cf = demoClient(tx);
    for (let i = 0; i < 3; i++) await step(cf); // copy, lists, one page
    const calls = tx.state.companyCalls;
    await call(cancel.POST, { body: { id: run.id } });
    await due(run.id);
    await step(cf);
    const m = await runOf(run.id);
    const s = await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [m.source_id]);
    check("cancelled mid-run: no paid call after it, and it stays cancelled", calls === 1 && tx.state.companyCalls === calls && m.status === "cancelled" && m.pulled === 100, `${calls} ${tx.state.companyCalls} ${m.status} ${m.pulled}`);
    check("its source counts what AI Ark returned and what was new", s.received === 100 && s.created === 100, JSON.stringify(s));
  }

  section("B8. AI Ark's errors and lost answers");
  for (const [status, want] of [[402, "stopped"], [401, "error"], [400, "error"], [429, "done"]]) {
    const tx = createDemoTransport({ companiesPerPlace: 80, faults: { companyAnswers: status === 429 ? [429, 429] : [status] } });
    const run = await newRun(F, { size: 10 });
    const st = await drive(run.id, demoClient(tx));
    const x = await runOf(run.id);
    const why = { 402: "out of credits", 401: "the key, an error", 400: "AI Ark's message, nothing charged", 429: "waits, then carries on" }[status];
    check(`${status}: ${why}`, st === want && (status === 429 ? x.pulled === 10 : Number(x.credits_used) === 0) && (status !== 400 || /request size/.test(x.last_error ?? "")), `${st} ${x.last_error ?? x.stop_reason ?? ""} ${x.credits_used}`);
  }
  {
    const tx = createDemoTransport({ companiesPerPlace: 80, faults: { companyAnswers: [{ status: 500, charge: true }, 0, 503] } });
    const run = await newRun(F, { size: 1000 });
    const st = await drive(run.id, demoClient(tx));
    const l = await runOf(run.id);
    check("3 lost answers in a row stop the pull, each counted against the brake at full price",
      st === "stopped" && l.progress.lost_pages === 3 && Number(l.progress.lost_credits) === 30 && /lost 3 times/.test(l.stop_reason ?? ""), JSON.stringify({ st, lost: l.progress.lost_pages, credits: l.progress.lost_credits, why: l.stop_reason }));
  }
  await settle();

  section("B9. The spending brake");
  {
    // AI Ark ignoring the lists: every page holds companies the client already has.
    const tx = createDemoTransport({ companiesPerPlace: 80, faults: { ignoreLists: true } });
    const run = await newRun(C, { size: 100 });
    const st = await drive(run.id, demoClient(tx));
    const x = await runOf(run.id);
    check("pages of companies already held stop at the ceiling", st === "stopped" && /spending brake/.test(x.stop_reason ?? "") && x.pulled === 0 && Number(x.credits_used) <= companySpendCeiling(100, 1) && x.bought_before === 100,
      JSON.stringify({ st, pulled: x.pulled, used: x.credits_used, before: x.bought_before }));
  }

  section("B10. AI Ark's 10,000-record cap (lowered)");
  {
    const tx = createDemoTransport({ companiesPerPlace: 80, faults: { searchCap: 60 } });
    const run = await newRun(E, { size: 400 });
    const st = await drive(run.id, demoClient(tx), { searchCap: 60 });
    const x = await runOf(run.id);
    check("at the cap the search makes its lists again and starts over, with nothing bought twice",
      st === "done" && x.stop_reason === "No more matches" && x.pulled === 160 && x.bought_before === 0 && (await repeatedKeys(x.table_id)) === 0 && Number(x.progress.restarts?.["0"]) >= 2,
      JSON.stringify({ st, pulled: x.pulled, restarts: x.progress.restarts, why: x.stop_reason }));
  }
  {
    const tx = createDemoTransport({ companiesPerPlace: 80, faults: { searchCap: 50 } });
    const run = await newRun(E2, { size: 300 });
    await pool.query(`UPDATE aiark_company_runs SET progress = jsonb_build_object('lists_log', (SELECT jsonb_agg(now()) FROM generate_series(1, 45))) WHERE id = $1`, [run.id]);
    const st = await drive(run.id, demoClient(tx), { searchCap: 50 });
    const x = await runOf(run.id);
    check("with no lists left today it moves on and records the cap", st === "done" && JSON.stringify(x.progress.capped) === "[0]" && /10,000/.test(x.stop_reason ?? "") && x.pulled === 50, JSON.stringify({ st, capped: x.progress.capped, why: x.stop_reason }));
    await pool.query(`UPDATE aiark_company_runs SET progress = progress - 'lists_log' WHERE id = $1`, [run.id]);
  }

  section("B11. People runs and company pulls share the day's 50 lists");
  {
    const cf = demoClient(createDemoTransport({ companiesPerPlace: 80 }));
    const firstK = await newRun(K, { size: 30 });
    await drive(firstK.id, cf);
    const people = await createRun(pool, {
      tag: K, mode: "demo", strategy: "single", size: 10, filters: {},
      requests: [{ contact: { location: { any: { include: ["Skokie, Illinois"] } }, experience: { latest: { title: { any: { include: { mode: "WORD", content: ["Office Manager"] } } } } } } }],
    });
    await pool.query(`UPDATE aiark_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [people.id]);
    const base = await listsMadeToday(pool, "demo");
    const logOf = (n) => JSON.stringify(Array(n).fill(new Date().toISOString()));
    await pool.query(`UPDATE aiark_runs SET progress = jsonb_set(progress, '{lists_log}', $2::jsonb) WHERE id = $1`, [people.id, logOf(20)]);
    await pool.query(`UPDATE aiark_company_runs SET progress = jsonb_set(progress, '{lists_log}', $2::jsonb) WHERE id = $1`, [firstK.id, logOf(25)]);
    const made = await listsMadeToday(pool, "demo");
    check("lists made today count both kinds of run", made - base === 45, `${base} -> ${made}`);
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const secondK = await newRun(K, { size: 30 });
    await step(demoClient(tx)); // copy
    await step(demoClient(tx)); // lists
    const x = await runOf(secondK.id);
    check("with the budget spent by people runs, a company pull makes no list and says why", tx.state.listsMade === 0 && x.progress.lists_short === true && /shared with people pulls/.test(x.progress.lists_note ?? ""), JSON.stringify({ made: tx.state.listsMade, note: x.progress.lists_note }));
    await settle();
    await pool.query(`UPDATE aiark_runs SET progress = progress - 'lists_log' WHERE id = $1`, [people.id]);
    await pool.query(`UPDATE aiark_company_runs SET progress = progress - 'lists_log' WHERE starts_with(client_tag, $1)`, [PREFIX]);
  }

  section("B12. Demo companies never reach a live pull");
  {
    const keys = companyPlaceKeys({ location: { headquarter: { city: "Skokie", state: "Illinois", country: "United States" } } }, GEO);
    await pool.query(
      `INSERT INTO aiark_companies (company_id, demo, name, place_keys, record) VALUES ($1, true, 'Made-up Demo Company', $2, $3)`,
      [`cptest-demo-${RUN}`, keys, JSON.stringify({ summary: { name: "Made-up Demo Company" }, location: { headquarter: { city: "Skokie", state: "Illinois", country: "United States" } } })]
    );
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const live = await newRun(K, { mode: "live", size: 30 });
    await step(demoClient(tx)); // copy
    await step(demoClient(tx)); // lists
    const x = await runOf(live.id);
    const heldDemo = await one(`SELECT count(*)::int AS n FROM aiark_companies WHERE demo AND place_keys && $1::text[]`, [keys]);
    check("a live pull copies none of the demo companies in its places and lists none", heldDemo.n > 1 && x.from_registry === 0 && tx.state.listsMade === 0 && Number(x.progress.excluded ?? 0) === 0, JSON.stringify({ demo: heldDemo.n, copied: x.from_registry, lists: tx.state.listsMade }));
    await settle();
  }

  section("B13. AI Ark's balance under the pipeline's minimum");
  {
    resetSettingsCache();
    const floor = settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).company_pipeline.min_balance;
    const tx = createDemoTransport({ companiesPerPlace: 80, balance: Math.max(0, floor - 1) });
    const run = await newRun(F, { size: 30 });
    const st = await drive(run.id, demoClient(tx));
    const x = await runOf(run.id);
    check("a pull stops before a page is bought while the balance (read free) is under company_pipeline.min_balance",
      floor > 0 && st === "stopped" && tx.state.companyCalls === 0 && x.pulled === 0 && /under the pipeline's minimum/.test(x.stop_reason ?? ""),
      JSON.stringify({ floor, st, calls: tx.state.companyCalls, why: x.stop_reason }));
    await settle();
  }

  await partsB14(routes);
  await clayListsB15(routes);
}

// ── A11 and B15: one list order for company searches (P3) ────────────────────

/** Made-up company Clay lists in the stored shape (clay_filters, clayFiltersFrom's for a companies search). */
const CLAY_COMPANIES = Object.freeze({
  titles: [], title_mode: "SMART", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 51, end: 500 }], employee_size_unknown: false,
  industries: ["quux services"], exclude_industries: ["legal services", "government relations services"], people_per_company: null,
  not_sent: [
    { field: "keywords_include", value: "quux things wanted", why: "Clay's keywords to find are not carried over" },
    { field: "industries_exclude", value: "Courts of Quux", why: "AI Ark has no industry of this name (it uses LinkedIn's broader industries)" },
  ],
  renamed: [{ field: "industries_exclude", from: "Quux Relations", to: "government relations services" }],
});
/** Made-up people Clay lists: their sizes and industries are not the company lists'. */
const CLAY_PEOPLE = Object.freeze({
  titles: ["Quux Wrangler"], title_mode: "WORD", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 11, end: 50 }],
  employee_size_unknown: false, industries: [], exclude_industries: [], people_per_company: 7,
  not_sent: [{ field: "job_functions", value: "Quux Function", why: "Clay's job functions are not carried over" }], renamed: [],
});

// ── R1. The registry part of the NYC backfill ───────────────────────────────

/**
 * Made-up registry companies keyed as the code before 2026-12-19 keyed them (a "New York, New York" office
 * 'US|NY|newyorkcity'), re-keyed by scripts/backfill-nyc-manhattan.mjs's registry part and put back by its undo.
 */
async function registryR1() {
  section("R1. The registry part of the NYC backfill (scripts/backfill-nyc-manhattan.mjs) on made-up companies");
  const base = await dryRunRegistry(pool);
  if (base.keyed !== 0) {
    check("the local registry holds no other company keyed 'US|NY|newyorkcity' (this part would re-key it)", false, JSON.stringify(base));
    return;
  }
  const office = (city, state) => ({ city, state, country: "United States" });
  const rec = (id, hq, locations = []) => ({ id, summary: { name: "Made-up R1 Company" }, location: { headquarter: hq, locations } });
  const OLD = ["US", "US|NY", "US|NY|newyorkcity"];
  const rows = [
    ["cptest-r1-ny", rec("cptest-r1-ny", office("New York", "New York")), OLD, null],
    ["cptest-r1-both", rec("cptest-r1-both", office("New York City", "NY"), [office("New York", "NY")]), OLD, null],
    ["cptest-r1-nyc", rec("cptest-r1-nyc", office("New York City", "NY")), OLD, null],
    ["cptest-r1-other", rec("cptest-r1-other", office("New York", "NY"), [office("Springfield", "IL")]), OLD, null],
    ["cptest-r1-hq", rec("cptest-r1-hq", office("New York", "New York")), OLD, OLD],
    ["cptest-r1-none", rec("cptest-r1-none", office("Albany", "NY")), ["US", "US|NY", "US|NY|albany"], null],
  ];
  for (const [id, record, keys, hq] of rows) {
    await pool.query(`INSERT INTO aiark_companies (company_id, demo, name, place_keys, hq_keys, record) VALUES ($1, true, 'Made-up R1 Company', $2, $3, $4)`,
      [id, keys, hq, JSON.stringify(record)]);
  }
  const keysOf = async () => Object.fromEntries((await all(`SELECT company_id, place_keys, hq_keys FROM aiark_companies WHERE starts_with(company_id, 'cptest-r1-')`))
    .map((r) => [r.company_id, { place: r.place_keys, hq: r.hq_keys }]));
  const before = await keysOf();
  const d = await dryRunRegistry(pool);
  check("dry run: 5 companies keyed 'US|NY|newyorkcity'; 3 to re-key (2 lose it, 1 keeps it beside Manhattan; all 3 gain Manhattan), 1 with no change, 1 with another difference left alone",
    d.keyed === 5 && d.rekey === 3 && d.gainManhattan === 3 && d.loseNyc === 2 && d.keepNyc === 1 && d.same === 1 && d.other === 1 && d.demo === 5 &&
      d.otherShapes.length === 1 && !JSON.stringify(d).includes("Made-up"), JSON.stringify(d));
  const plan = Object.fromEntries((await registryPlan(pool)).map((x) => [x.id, x]));
  check("... the new keys are what the code gives each stored record (companyPlaceKeys, companyHqKeys; hq_keys left NULL when NULL)",
    JSON.stringify(plan["cptest-r1-ny"].newPlace) === JSON.stringify(["US", "US|NY", "US|NY|manhattan"]) && plan["cptest-r1-ny"].newHq === null &&
      JSON.stringify(plan["cptest-r1-both"].newPlace) === JSON.stringify(["US", "US|NY", "US|NY|newyorkcity", "US|NY|manhattan"]) &&
      JSON.stringify(plan["cptest-r1-hq"].newHq) === JSON.stringify(["US", "US|NY", "US|NY|manhattan"]) && plan["cptest-r1-other"].kind === "other",
    JSON.stringify(plan));
  const file = `${process.env.TMPDIR || "/tmp"}/cptest-r1-${Date.now()}.jsonl`;
  try {
    let why = "";
    try {
      await applyRegistry(pool, { expect: 4, undoFile: file });
    } catch (e) {
      why = e.message;
    }
    check("apply refuses an --expect that is not the dry run's number", /^refused: 3 companies would be re-keyed now, not --expect=4/.test(why), why);
    const r = await applyRegistry(pool, { expect: 3, undoFile: file, batch: 2 });
    const after = await keysOf();
    check("apply (batches of 2): the 3 re-keyed, guarded by their old keys; the unchanged one, the other difference and the one with no NYC key as they were",
      r.moved === 3 && r.skipped === 0 && r.left === 0 && JSON.stringify(after["cptest-r1-ny"].place) === JSON.stringify(["US", "US|NY", "US|NY|manhattan"]) &&
        JSON.stringify(after["cptest-r1-hq"].hq) === JSON.stringify(["US", "US|NY", "US|NY|manhattan"]) && after["cptest-r1-both"].place.includes("US|NY|manhattan") &&
        ["cptest-r1-nyc", "cptest-r1-other", "cptest-r1-none"].every((k) => JSON.stringify(after[k]) === JSON.stringify(before[k])), JSON.stringify({ r, after }));
    const { head, rest } = readUndo(file, "registry");
    check("the undo file: its header, then each batch's companies with their old and new keys", head.part === "registry" && head.expect === 3 &&
      rest.flatMap((l) => l.rows).length === 3 && rest.flatMap((l) => l.rows).every((x) => JSON.stringify(x.old.place) === JSON.stringify(OLD)), JSON.stringify(rest));
    // One re-keyed company is registered again meanwhile with other keys: the undo leaves it.
    await pool.query(`UPDATE aiark_companies SET place_keys = '{US,US|NY,US|NY|newyorkcity,US|NY|manhattan,US|NY|albany}' WHERE company_id = 'cptest-r1-both'`);
    const u = await undoRegistry(pool, { undoFile: file });
    const back = await keysOf();
    check("undo: the companies still holding the apply's keys get their old keys back; one changed since is left as it is",
      u.listed === 3 && u.moved === 2 && u.skipped === 1 && JSON.stringify(back["cptest-r1-ny"]) === JSON.stringify(before["cptest-r1-ny"]) &&
        JSON.stringify(back["cptest-r1-hq"]) === JSON.stringify(before["cptest-r1-hq"]) && back["cptest-r1-both"].place.includes("US|NY|albany"), JSON.stringify({ u, back }));
  } finally {
    await pool.query(`DELETE FROM aiark_companies WHERE starts_with(company_id, 'cptest-r1-')`);
    await import("node:fs").then((fs) => fs.rmSync(file, { force: true }));
  }
}

async function listOrderA11(geo) {
  section("A11. One list order for company searches (P3): a save first, the company Clay lists second, the standard lists third");
  const clay = clayFiltersOf(CLAY_COMPANIES);
  const savedRow = { employee_bands: [{ start: 11, end: 50 }], industries: [], exclude_industries: ["dental"] };
  const a = companyFiltersFor(savedRow, "Cleaning", { clay });
  check("a save first: its size and industries win over the Clay lists", a.saved === true && a.defaultsFrom === null && JSON.stringify(a.value) === JSON.stringify(savedRow) && !a.clay);
  const b = companyFiltersFor(null, "Cleaning", { clay });
  check("the company Clay lists second: their sizes and industries, nothing of their people part",
    b.saved === false && b.defaultsFrom === "clay" &&
      JSON.stringify(b.value) === JSON.stringify({ employee_bands: [{ start: 51, end: 500 }], industries: ["quux services"], exclude_industries: ["legal services", "government relations services"] }),
    JSON.stringify(b));
  check("... their values AI Ark can't take listed as not sent, each with why, with the renames and the lists' version",
    b.clay?.notSent.length === 2 && b.clay.notSent.every((x) => x.why) && b.clay.renamed.length === 1 && b.clay.version === clay.version);
  const before = {
    cleaning: { saved: false, defaultsFrom: "cleaning", value: { employee_bands: CLEANING_DEFAULTS.employee_bands, industries: [], exclude_industries: CLEANING_DEFAULTS.exclude_industries } },
    none: { saved: false, defaultsFrom: null, value: { employee_bands: [], industries: [], exclude_industries: [] } },
  };
  check("the standard lists third, and none for another client with no lists: the answers of before P3, byte for byte (the switch off changes nothing)",
    JSON.stringify(companyFiltersFor(null, "Cleaning")) === JSON.stringify(before.cleaning) && JSON.stringify(companyFiltersFor(null, "Cleaning", { clay: null })) === JSON.stringify(before.cleaning) &&
      JSON.stringify(companyFiltersFor(null, "Non-Cleaning")) === JSON.stringify(before.none) && companyFiltersFor(null, "Non-Cleaning", { clay }).defaultsFrom === "clay");

  // Whichever lists are used, the competitors list, the exclusion terms and the places go.
  const t = { include_locations: [IL("Springfield"), { state: "NY", country: "US" }], exclude_locations: [IL("Normal")], exclude_terms: ["quuxbar", "quux bistro"] };
  const comp = competitorsFrom({ id: "l1", name: COMPETITORS_LIST_NAME, items: ["quux mop crew", "zorb floor care"] });
  const bad = [];
  for (const [label, f] of [["a save", a], ["the Clay lists", b], ["the standard lists", companyFiltersFor(null, "Cleaning")]]) {
    const r = buildCompanyRequests({ targeting: t, filters: f.value, geo, cleaning: true, competitors: comp });
    const kw = r.requests[0]?.account?.keyword?.any?.exclude?.content ?? [];
    const loc = r.requests[0]?.account?.location?.any ?? {};
    const ok = r.requests.length === 1 && ["quux mop crew", "zorb floor care", "quuxbar", "quux bistro"].every((x) => kw.some((k) => hasWords(x, k))) &&
      CLEANING_EXCLUDE_KEYWORDS.every((x) => kw.some((k) => hasWords(x, k))) && JSON.stringify(loc) === JSON.stringify({ include: ["Springfield, Illinois", "New York"], exclude: ["Normal, Illinois"] }) &&
      r.keywords?.list?.name === COMPETITORS_LIST_NAME;
    if (!ok) bad.push(`${label}: ${JSON.stringify({ kw: kw.slice(-5), loc })}`);
  }
  check("with a save, the Clay lists or the standard lists: the competitors list, the exclusion terms, the standard keywords and the places in the search", bad.length === 0, bad.join(" | "));
  const r = buildCompanyRequests({ targeting: t, filters: b.value, geo, cleaning: true, competitors: comp });
  const body = JSON.stringify(r.requests);
  check("... with the Clay lists: their range and industries go, no value AI Ark can't take",
    JSON.stringify(r.requests[0].account.employeeSize) === '{"type":"RANGE","range":[{"start":51,"end":500}]}' && body.includes('"include":{"mode":"WORD","content":["quux services"]}') &&
      body.includes("government relations services") && !body.includes("quux things wanted") && !body.includes("Courts of Quux"));

  const { companyFiltersFor: routeFilters } = await srcModule("lib/companies/server.ts");
  const viaRoute = routeFilters(null, "Cleaning", clay);
  check("the routes' companyFiltersFor: the Clay lists' version as clay:<version>, their values not sent; without them the answer of before P3",
    viaRoute.defaultsFrom === "clay" && viaRoute.version === `clay:${clay.version}` && viaRoute.clay?.notSent.length === 2 && viaRoute.updatedAt === null &&
      JSON.stringify(routeFilters(null, "Cleaning")) === JSON.stringify({ saved: false, updatedAt: null, version: null, defaultsFrom: "cleaning", value: before.cleaning.value }) &&
      routeFilters({ ...savedRow, updated_at: "u", version: "v1" }, "Cleaning", clay).version === "v1");
}

const CL = tag("CL"); // a cleaning client with Clay lists of both kinds: the switch through the routes

/** B15. The switch through the routes: the setup, count and runs routes, the AI Ark tab's setup, and the settings sheet. */
async function clayListsB15(routes) {
  const { setup, count, runs, settings } = routes;
  const aiarkSetup = await route("aiark/setup");
  // jsonb gives an object's keys back in its own order: compare values with every object's keys sorted.
  const canon = (v) => {
    const sort = (x) => (Array.isArray(x) ? x.map(sort) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x);
    return JSON.stringify(sort(v));
  };
  await addClient(CL, { type: "Cleaning", places: [IL("Springfield"), IL("Peoria")], terms: ["quuxbar"], cleaning: true });
  for (const [kind, value] of [["companies", CLAY_COMPANIES], ["people", CLAY_PEOPLE]]) {
    await pool.query(
      `INSERT INTO client_linkedin_settings (client_tag, kind, source, seeded_at, clay_filters) VALUES ($1, $2, 'clay', now(), $3)`,
      [CL, kind, JSON.stringify(value)]
    );
  }
  resetClientChecks();
  await setPipeline(true);
  T.worker = heartbeat();
  const switchBefore = await one(`SELECT value FROM enrich_settings WHERE key = 'aiark_clay_lists'`);
  const sheet = async (patch) => {
    T.role = "admin";
    const now = await call(settings.GET);
    const { settingsInputOf } = await srcModule("lib/companies/server.ts");
    const input = settingsInputOf(now.body.value);
    const out = await call(settings.PUT, { body: { version: now.body.version, ...input, ...patch } });
    T.role = "manager";
    return { out, before: now.body.value.aiark_clay_lists };
  };
  try {
    section("B15. One list order through the routes, with the switch \"Clay lists in AI Ark searches\" (P3)");
    const off = await call(setup.GET, { query: { tag: CL } });
    const plain = await call(setup.GET, { query: { tag: B } }); // B: a saved size band, no Clay lists
    check("shipped off: the settings read the switch off with no client, and the setup's filters are the standard lists (version null, nothing of the Clay lists)",
      off.status === 200 && off.body.filters.defaultsFrom === "cleaning" && off.body.filters.version === null && !("clay" in off.body.filters) &&
        settingsFrom([]).aiark_clay_lists.enabled === false && settingsFrom([]).aiark_clay_lists.tags.length === 0,
      JSON.stringify(off.body.filters).slice(0, 300));
    const aiOff = await call(aiarkSetup.GET, { query: { tag: CL } });
    check("the AI Ark tab, off: the standard lists in use; its Clay lists named (both kinds), not used, and its company lists differ from its people lists",
      aiOff.status === 200 && aiOff.body.people.defaultsFrom === "cleaning" && aiOff.body.people.listsVersion === "cleaning" && !aiOff.body.people.clay &&
        JSON.stringify(aiOff.body.clayLists) === JSON.stringify({ on: false, people: true, companies: true, companyListsDiffer: true }),
      JSON.stringify(aiOff.body.clayLists));

    const turnOn = await sheet({ aiark_clay_lists: { enabled: true, tags: [CL.toLowerCase()] } });
    const stored = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
    check("the settings sheet switches it on for the client: saved (its first save makes the row), in the audit, read by flagOn",
      turnOn.out.status === 200 && JSON.stringify(turnOn.out.body.value.aiark_clay_lists) === JSON.stringify({ enabled: true, tags: [CL] }) &&
        stored.flagOn("aiark_clay_lists", CL) && !stored.flagOn("aiark_clay_lists", B) &&
        T.audits.some((x) => x.action === "enrich_settings" && /Clay lists in AI Ark searches off to on/.test(x.details)),
      JSON.stringify(turnOn.out.body).slice(0, 300));
    const bad = await sheet({ aiark_clay_lists: { enabled: "yes", tags: ["not a tag!"] } });
    check("... a switch that is not on or off, or a client list that isn't tags: refused (400)", bad.out.status === 400 && bad.out.body.errors?.length >= 2, JSON.stringify(bad.out.body));

    const on = await call(setup.GET, { query: { tag: CL } });
    const f = on.body.filters;
    check("on: the setup's company filters are its company Clay lists, with their version and their values not sent",
      f.defaultsFrom === "clay" && f.saved === false && /^clay:[0-9a-f]{16}$/.test(f.version ?? "") &&
        JSON.stringify(f.value) === JSON.stringify({ employee_bands: [{ start: 51, end: 500 }], industries: ["quux services"], exclude_industries: ["legal services", "government relations services"] }) &&
        f.clay?.notSent.length === 2 && f.clay.notSent.every((x) => x.why) && on.body.plan.report.industryValues.includes("quux services"),
      JSON.stringify(f).slice(0, 400));
    check("... another client on no list keeps what it had", JSON.stringify((await call(setup.GET, { query: { tag: B } })).body.filters) === JSON.stringify(plain.body.filters));
    const aiOn = await call(aiarkSetup.GET, { query: { tag: CL } });
    check("the AI Ark tab, on: the people Clay lists in use, the editor starting from them, their values not sent listed",
      aiOn.body.people.defaultsFrom === "clay" && aiOn.body.people.saved === false && JSON.stringify(aiOn.body.people.value.titles) === '["Quux Wrangler"]' &&
        aiOn.body.people.listsVersion.startsWith("clay:") && aiOn.body.people.clay?.notSent[0]?.value === "Quux Function" && aiOn.body.people.clay.peoplePerCompany === 7 &&
        aiOn.body.clayLists.on === true,
      JSON.stringify(aiOn.body.people).slice(0, 300));

    const stale = await call(count.POST, { body: { tag: CL, mode: "demo", rulesVersion: on.body.targeting.version, filtersVersion: off.body.filters.version } });
    check("a count with the version loaded before the switch: 409 changed, nothing spent", stale.status === 409 && stale.body.changed === true, JSON.stringify(stale.body));
    const counted = await call(count.POST, { body: { tag: CL, mode: "demo", rulesVersion: on.body.targeting.version, filtersVersion: f.version } });
    check("... with the version on screen: counted, the version it counted with sent back", counted.status === 200 && counted.body.filtersVersion === f.version, JSON.stringify(counted.body).slice(0, 300));
    const pullBody = { tag: CL, mode: "demo", size: 10, matchCount: counted.body.total ?? 0, rulesVersion: on.body.targeting.version };
    const stalePull = await call(runs.POST, { body: { ...pullBody, filtersVersion: null } });
    check("a pull with the version of before the switch: 409 changed", stalePull.status === 409 && stalePull.body.changed === true, JSON.stringify(stalePull.body));
    const pulled = await call(runs.POST, { body: { ...pullBody, filtersVersion: f.version } });
    const run = pulled.body?.run ? await one(`SELECT filters, requests FROM aiark_company_runs WHERE id = $1`, [pulled.body.run.id]) : null;
    const kw = run?.requests?.[0]?.account?.keyword?.any?.exclude?.content ?? [];
    // The built-in list as a pull reads it (the 069 seed when the database holds none).
    const listTerms = (await readCompetitors(pool)).terms.map((x) => x.toLowerCase());
    const union = (run?.filters?.keywords?.union ?? []).map((x) => x.toLowerCase());
    check("a pull on the Clay lists: queued, keeping where its filters came from (defaults_from clay) and the lists",
      pulled.status === 201 && run?.filters?.defaults_from === "clay" && canon(run.filters.company) === canon(f.value) &&
        canon(run.requests[0].account.employeeSize) === canon({ type: "RANGE", range: [{ start: 51, end: 500 }] }),
      JSON.stringify(pulled.body).slice(0, 300));
    check("... the competitors list, the client's exclusion terms and its places still go",
      listTerms.length > 0 && listTerms.every((x) => union.includes(x)) && kw.some((k) => k.toLowerCase() === "quuxbar") &&
        JSON.stringify(run?.requests?.[0]?.account?.location?.any?.include) === '["Springfield, Illinois","Peoria, Illinois"]' && Boolean(run?.requests?.[0]?.account?.type),
      JSON.stringify({ kw: kw.slice(-4), places: run?.requests?.[0]?.account?.location }));
    if (pulled.body?.run) await call(routes.cancel.POST, { body: { id: pulled.body.run.id } });

    // A save comes first, even on the switch.
    await pool.query(`INSERT INTO client_people_filters (client_tag, titles, employee_bands, industries, exclude_industries) VALUES ($1, $2, $3, '{}', '{dental}')`,
      [CL, ["Saved Quux Title"], JSON.stringify([{ start: 11, end: 50 }])]);
    const saved = await call(setup.GET, { query: { tag: CL } });
    const aiSaved = await call(aiarkSetup.GET, { query: { tag: CL } });
    check("a save on the AI Ark tab comes first: the setup's filters are the save's, its version the save's",
      saved.body.filters.saved === true && saved.body.filters.defaultsFrom === null && !saved.body.filters.clay &&
        JSON.stringify(saved.body.filters.value) === JSON.stringify({ employee_bands: [{ start: 11, end: 50 }], industries: [], exclude_industries: ["dental"] }) &&
        !String(saved.body.filters.version).startsWith("clay:") && aiSaved.body.people.saved === true && aiSaved.body.people.listsVersion.startsWith("saved:"),
      JSON.stringify(saved.body.filters).slice(0, 300));
    await pool.query(`DELETE FROM client_people_filters WHERE client_tag = $1`, [CL]);

    await sheet({ aiark_clay_lists: { enabled: false, tags: [CL] } });
    const backOff = await call(setup.GET, { query: { tag: CL } });
    check("switched off again: the standard lists and the same plan as before it was on (the switch off changes nothing)",
      JSON.stringify(backOff.body.filters) === JSON.stringify(off.body.filters) && JSON.stringify(backOff.body.plan) === JSON.stringify(off.body.plan),
      JSON.stringify(backOff.body.filters).slice(0, 200));
  } finally {
    T.role = "manager";
    if (switchBefore) await pool.query(`UPDATE enrich_settings SET value = $1 WHERE key = 'aiark_clay_lists'`, [JSON.stringify(switchBefore.value)]);
    else await pool.query(`DELETE FROM enrich_settings WHERE key = 'aiark_clay_lists'`);
  }
}

// ── B14: a pull of every match, in parts ────────────────────────────────────

const P = tag("P"); // a pull in parts through the route, to its total
const P2 = tag("P2"); // P's places: parts the free copy fills
const P3 = tag("P3"); // what ends a chain when a part finishes
const P4 = tag("P4"); // fewer matches than the pull asks for
const P5 = tag("P5"); // the matches end exactly at a part's end
const P6 = tag("P6"); // cancel, and a cancel just before a part's finish
const P7 = tag("P7"); // lists past 24 hours, and none left today
const P8 = tag("P8"); // the 10,000 cap (lowered) at a part boundary

async function partsB14(routes) {
  const { setup, count, runs, cancel } = routes;
  await addClient(P, { places: [IL("Moline"), IL("Quincy")] });
  await addClient(P2, { places: [IL("Moline"), IL("Quincy")] });
  await addClient(P3, { places: [IL("Galesburg"), IL("Kankakee")] });
  await addClient(P4, { places: [IL("Ottawa")] });
  await addClient(P5, { places: [IL("Macomb")] });
  await addClient(P6, { places: [IL("Danville"), IL("Belleville")] });
  await addClient(P7, { places: [IL("Carbondale"), IL("Urbana")] });
  await addClient(P8, { places: [IL("Dekalb"), IL("Pekin")] });
  resetClientChecks();
  await setPipeline(true);
  T.worker = heartbeat();
  const stored = settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).company_pipeline;
  const floor = stored.min_balance;
  const largest = (n) => pool.query(`UPDATE enrich_settings SET value = value || jsonb_build_object('max_pull_size', $1::int) WHERE key = 'company_pipeline'`, [n]);
  const show = (rs) => rs.map((r) => `${r.status}:${r.size_requested}:${r.pulled}:${r.stop_reason ?? ""}`).join(" | ");

  section("B14. Every match, in parts");
  await largest(40);
  const sv = await call(setup.GET, { query: { tag: P } });
  const versionsP = { rulesVersion: sv.body?.targeting?.version ?? null, filtersVersion: sv.body?.filters?.version ?? null };
  check("the setup answers the part size, the most one pull may ask for, the lowest balance, and a worker that pulls in parts",
    sv.status === 200 && sv.body.pipeline.maxPullSize === 40 && sv.body.pipeline.seriesMax === COMPANY_SERIES_MAX && sv.body.pipeline.minBalance === floor && sv.body.worker?.companyParts === true,
    JSON.stringify({ maxPullSize: sv.body?.pipeline?.maxPullSize, seriesMax: sv.body?.pipeline?.seriesMax, minBalance: sv.body?.pipeline?.minBalance, worker: sv.body?.worker }));
  const txP = createDemoTransport({ companiesPerPlace: 80 });
  const cfP = demoClient(txP);
  const seed = await newRun(P, { size: 10 }); // something held, so part 1 makes a real exclusion list
  await drive(seed.id, cfP);
  const countP = await call(count.POST, { body: { tag: P, mode: "demo", ...versionsP } });
  const bodyP = { tag: P, mode: "demo", size: 100, matchCount: countP.body?.total, ...versionsP };
  T.worker = heartbeat({ parts: false });
  const old = await call(runs.POST, { body: bodyP });
  T.worker = heartbeat();
  check("over the largest pull, with a worker that can't pull in parts: 409, nothing started",
    old.status === 409 && /can't pull in parts yet/.test(old.body?.error ?? "") && /at most 40 companies/.test(old.body?.error ?? "") &&
      (await one(`SELECT count(*)::int AS n FROM aiark_company_runs WHERE client_tag = $1 AND status = 'queued'`, [P])).n === 0,
    JSON.stringify(old.body));
  const audits0 = T.audits.length;
  const started = await call(runs.POST, { body: bodyP });
  const p1 = started.body?.run;
  const s1 = p1?.series ?? null;
  const src1 = p1 ? await all(`SELECT kind, label, meta FROM enrich_sources WHERE meta->>'run_id' = $1 ORDER BY kind`, [p1.id]) : [];
  check("a pull of 100 with the largest pull at 40: queued (201) as part 1 of 40, its chain in progress.series, its two sources saying part 1",
    started.status === 201 && p1.size_requested === 40 && s1?.part === 1 && s1.total === 100 && s1.before === 0 && s1.spent === 0 && s1.part_size === 40 &&
      src1.length === 2 && src1.every((x) => / · part 1/.test(x.label) && x.meta.series === s1.id && x.meta.part === 1),
    JSON.stringify({ status: started.status, body: started.body, src1 }).slice(0, 500));
  check("... and the audit log says it runs in parts", T.audits.slice(audits0).some((x) => x.action === "companies_run" && /queued in parts of 40/.test(x.details)));
  await largest(7); // the part size is fixed when the pull starts: this changes nothing of it
  const logs = [];
  await drive(p1.id, cfP, { log: (m) => logs.push(m) });
  const [b1, b2] = await seriesParts(s1.id);
  const q = b2?.progress ?? {};
  check("part 1's finish queues part 2: 40 more, from where part 1 stopped (the search, its offset, part 1's live lists), with no list log and no copy cursor",
    b1.status === "done" && b1.stop_reason === null && b2?.status === "queued" && b2.size_requested === 40 && b2.table_id === p1.table_id &&
      q.series?.part === 2 && q.series.before === 40 && q.series.total === 100 && q.series.part_size === 40 && q.series.spent === Number(b1.credits_used) &&
      q.search === (b1.progress.search ?? 0) && q.offset === 40 && q.offset === b1.progress.offset && q.lists?.length === 1 &&
      JSON.stringify(q.lists) === JSON.stringify(b1.progress.lists) && q.lists_at === b1.progress.lists_at && q.excluded === 10 &&
      !("lists_log" in q) && !("copy_after" in q) && !("copy_done" in q) && !("last_page" in q) && !("bought" in q) &&
      JSON.stringify(b2.requests) === JSON.stringify(b1.requests) && JSON.stringify(b2.filters) === JSON.stringify(b1.filters) && b2.match_count === b1.match_count,
    JSON.stringify({ q, b1: { status: b1.status, why: b1.stop_reason, offset: b1.progress.offset, lists: b1.progress.lists } }).slice(0, 600));
  const src2 = b2 ? await all(`SELECT label FROM enrich_sources WHERE meta->>'run_id' = $1`, [b2.id]) : [];
  check("... with its own two sources, saying part 2, and the worker's log says it was queued",
    src2.length === 2 && src2.every((x) => / · part 2/.test(x.label)) && logs.some((m) => m.includes("part 2 queued")), logs.join(" | "));
  const chainP = await driveSeries(s1.id, cfP);
  const registered = await one(`SELECT count(*)::int AS n FROM aiark_companies WHERE run_id = ANY($1::uuid[])`, [chainP.map((r) => r.id)]);
  check("parts of 40, 40 and 20 (the size fixed at the start), each done with no stop reason, before 0, 40 and 80, all in the client's one table",
    chainP.length === 3 && chainP.map((r) => r.size_requested).join() === "40,40,20" && chainP.map((r) => r.pulled).join() === "40,40,20" &&
      chainP.every((r) => r.status === "done" && r.stop_reason === null && r.table_id === p1.table_id) && chainP.map((r) => r.progress.series.before).join() === "0,40,80",
    show(chainP));
  check("... no company twice: the 10 held before and the 100, none paid for again, each registered to the part that bought it, and part 2 made no list",
    (await rowsIn(p1.table_id)) === 110 && (await repeatedKeys(p1.table_id)) === 0 && chainP.every((r) => r.bought_before === 0 && r.from_registry === 0) &&
      registered.n === 100 && !chainP[1].progress.lists_log,
    JSON.stringify({ rows: await rowsIn(p1.table_id), registered: registered.n, before: chainP.map((r) => r.bought_before), log: chainP[1].progress.lists_log }));
  const seedRow = await runOf(seed.id);
  const paid = Math.round((Number(seedRow.credits_used) + chainP.reduce((t, r) => t + Number(r.credits_used), 0)) * 100) / 100;
  check("... each part paid only for its own companies, and each next part carries what the parts before spent",
    paid === txP.state.charged && chainP[2].progress.series.spent === Math.round((Number(chainP[0].credits_used) + Number(chainP[1].credits_used)) * 100) / 100,
    `${paid} vs ${txP.state.charged}; ${JSON.stringify(chainP.map((r) => [r.credits_used, r.progress.series.spent]))}`);
  const listedP = await call(runs.GET, { query: { tag: P } });
  check("the pulls list shows each part with its place in the chain",
    (listedP.body?.runs ?? []).filter((r) => r.series?.id === s1.id).map((r) => r.series.part).sort().join() === "1,2,3", JSON.stringify(listedP.body?.runs?.map((r) => r.series)));
  await largest(stored.max_pull_size);

  {
    // P's places: the registry holds what P bought, so P2's parts fill from the free copy.
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const first = await newSeries(P2, 60, 40);
    const chain = await driveSeries(first.progress.series.id, demoClient(tx));
    check("a part the free copy fills hands on too, and the next part copies the rest free: nothing bought that the registry held",
      chain.length === 2 && chain.map((r) => r.pulled).join() === "40,20" && chain.every((r) => r.status === "done" && r.stop_reason === null && r.from_registry === r.pulled && Number(r.credits_used) === 0) &&
        tx.state.companyCalls === 0 && (await rowsIn(first.table_id)) === 60 && (await repeatedKeys(first.table_id)) === 0,
      `${show(chain)} calls ${tx.state.companyCalls}`);
  }

  {
    const fresh = (opts = {}) => createDemoTransport({ companiesPerPlace: 150, ...opts });
    const endsAlone = async (prepare) => {
      const first = await newSeries(P3, 100, 40);
      const tx = fresh();
      await prepare?.(first);
      return driveSeries(first.progress.series.id, demoClient(tx));
    };
    const other = await newRun(P3, { size: 5 });
    await pool.query(`UPDATE aiark_company_runs SET next_run_at = now() + interval '1 hour' WHERE id = $1`, [other.id]); // queued, not yet due
    let chain = await endsAlone();
    await pool.query(`UPDATE aiark_company_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [other.id]);
    check("another pull of the client going when a part finishes: no next part, and the part says why",
      chain.length === 1 && chain[0].status === "done" && chain[0].pulled === 40 && chain[0].stop_reason === "The next part wasn't queued: this client already had another pull going.", show(chain));
    await setPipeline(false);
    chain = await endsAlone();
    await setPipeline(true);
    check("company pulls switched off: the part going finishes, and no next part starts",
      chain.length === 1 && chain[0].status === "done" && chain[0].pulled === 40 && chain[0].stop_reason === "The next part wasn't queued: company pulls are switched off.", show(chain));
    await pool.query(`UPDATE enrich_settings SET value = value || '{"enabled": true, "tags": []}'::jsonb WHERE key = 'company_pipeline'`);
    chain = await endsAlone();
    await setPipeline(true);
    check("the client taken off the company pulls' client list: the same",
      chain.length === 1 && chain[0].status === "done" && chain[0].stop_reason === `The next part wasn't queued: ${P3} is not on the company pulls' client list.`, show(chain));
    // Enough before the part's one page (4 credits), under the minimum after it.
    const low = createDemoTransport({ companiesPerPlace: 150, balance: floor + 3 });
    let first = await newSeries(P3, 100, 40);
    chain = await driveSeries(first.progress.series.id, demoClient(low));
    check("AI Ark's balance under the pipeline's minimum when a part finishes: no next part, and the part gives the balance",
      floor > 3 && chain.length === 1 && chain[0].status === "done" && chain[0].pulled === 40 &&
        chain[0].stop_reason === `The next part wasn't queued: AI Ark's balance (${(floor - 1).toLocaleString("en-US")} credits) is under the pipeline's minimum of ${floor.toLocaleString("en-US")}.`,
      `${show(chain)} (minimum ${floor})`);
    chain = await endsAlone((f) => pool.query(`UPDATE aiark_company_runs SET credits_used = 1000 WHERE id = $1`, [f.id]));
    check("a part the spending brake stopped ends the chain", chain.length === 1 && chain[0].status === "stopped" && /spending brake/.test(chain[0].stop_reason ?? ""), show(chain));
    // A balance the finish can't read (AI Ark answers no total) stops nothing, though a read would have.
    const under = createDemoTransport({ companiesPerPlace: 150, balance: Math.max(10, floor - 100) });
    const unread = Object.assign((req) => (req.url.endsWith("/v1/payments/credits") ? { status: 200, headers: new Headers(), text: "{}" } : under(req)), { state: under.state });
    first = await newSeries(P3, 100, 40);
    await drive(first.id, demoClient(unread));
    chain = await seriesParts(first.progress.series.id);
    check("a balance the finish could not read stops nothing: the next part is queued (it reads the balance before each page it buys)",
      floor > 10 && chain.length === 2 && chain[0].status === "done" && chain[0].stop_reason === null && chain[0].credits_after === null && chain[1].status === "queued", show(chain));
    await settle();
    // The next part can't be made: everything in its savepoint goes, the finish stays.
    let broke = 0;
    const breaking = {
      query: (sql, params) => pool.query(sql, params),
      connect: async () => {
        const c = await pool.connect();
        return {
          query: async (sql, params) => {
            if (!broke && sql.includes("INSERT INTO aiark_company_runs")) {
              broke++;
              throw new Error("the next part could not be written");
            }
            return c.query(sql, params);
          },
          release: (e) => c.release(e),
        };
      },
    };
    first = await newSeries(P3, 100, 40);
    const cfB = demoClient(fresh());
    const blogs = [];
    for (let i = 0; i < 20 && !TERMINAL.has((await runOf(first.id)).status); i++) {
      await due(first.id);
      await step(cfB, { pool: breaking, log: (m) => blogs.push(m) });
    }
    const b = await runOf(first.id);
    const parts = await seriesParts(first.progress.series.id);
    const orphans = await one(`SELECT count(*)::int AS n FROM enrich_sources WHERE meta->>'series' = $1 AND meta->>'part' = '2'`, [first.progress.series.id]);
    const src = await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [b.source_id]);
    check("the next part can't be made: the finish is kept (done, let go, its source counted), nothing of the next part is left, and the stop reason says why",
      broke === 1 && parts.length === 1 && b.status === "done" && b.finished_at !== null && b.claim_token === null && src?.received === 40 && src.created === 40 && orphans.n === 0 &&
        b.stop_reason === "The next part could not be queued: the next part could not be written" && blogs.some((m) => m.includes("could not be queued")),
      `${broke} ${parts.length} ${b.status} ${b.claim_token} ${JSON.stringify(src)} ${orphans.n} ${b.stop_reason} | ${blogs.join(" | ")}`);
  }

  {
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const first = await newSeries(P4, 1000, 30);
    const chain = await driveSeries(first.progress.series.id, demoClient(tx));
    check("fewer matches (80) than the pull asks for: parts of 30 until one comes back short, which ends the chain with \"No more matches\"",
      chain.length === 3 && chain.map((r) => r.pulled).join() === "30,30,20" && chain.slice(0, 2).every((r) => r.status === "done" && r.stop_reason === null) &&
        chain[2].status === "done" && chain[2].stop_reason === "No more matches",
      show(chain));
  }
  {
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const first = await newSeries(P5, 1000, 40);
    const chain = await driveSeries(first.progress.series.id, demoClient(tx));
    check("the matches running out exactly at a part's end: no empty next part, and that part says there are no more matches",
      chain.length === 2 && chain.map((r) => r.pulled).join() === "40,40" && chain[0].stop_reason === null && chain[1].status === "done" && chain[1].stop_reason === "No more matches",
      show(chain));
  }

  {
    const tx = createDemoTransport({ companiesPerPlace: 150 });
    const cf = demoClient(tx);
    let first = await newSeries(P6, 100, 40);
    await drive(first.id, cf);
    let [, queued] = await seriesParts(first.progress.series.id);
    let res = await call(cancel.POST, { body: { id: first.id } });
    let parts = await seriesParts(first.progress.series.id);
    check("a cancel with the id of the part that just finished cancels the part it queued, and nothing more starts",
      queued?.status === "queued" && res.status === 200 && JSON.stringify(res.body?.ids) === JSON.stringify([queued.id]) && parts.length === 2 &&
        parts[0].status === "done" && parts[1].status === "cancelled" && parts[1].finished_at !== null && (await step(cf)) === null,
      `${JSON.stringify(res.body)} ${show(parts)}`);
    first = await newSeries(P6, 100, 40);
    await drive(first.id, cf);
    [, queued] = await seriesParts(first.progress.series.id);
    res = await call(cancel.POST, { body: { id: queued?.id } });
    parts = await seriesParts(first.progress.series.id);
    check("... and so does a cancel with the queued part's own id",
      res.status === 200 && JSON.stringify(res.body?.ids) === JSON.stringify([queued?.id]) && parts.length === 2 && parts[1].status === "cancelled" && (await step(cf)) === null,
      `${JSON.stringify(res.body)} ${show(parts)}`);
    check("... and a chain with nothing going can't be cancelled (409)", (await call(cancel.POST, { body: { id: first.id } })).status === 409);
    // A cancel that lands after the part's last page is written, before its finish.
    first = await newSeries(P6, 100, 40);
    await step(cf); // the free copy
    await step(cf); // the lists
    let sneaked = null;
    const racing = {
      query: async (sql, params) => {
        const out = await pool.query(sql, params);
        if (!sneaked && sql.includes("WITH st AS") && params?.[6] === true) sneaked = await call(cancel.POST, { body: { id: first.id } });
        return out;
      },
      connect: () => pool.connect(),
    };
    await due(first.id);
    await step(cf, { pool: racing });
    const raced = await runOf(first.id);
    parts = await seriesParts(first.progress.series.id);
    check("a cancel between a part's last page and its finish: the part stays cancelled with its companies, and no next part is queued",
      sneaked?.status === 200 && raced.status === "cancelled" && raced.pulled === 40 && raced.claim_token === null && parts.length === 1 && (await step(cf)) === null,
      `${JSON.stringify(sneaked?.body)} ${raced.status} ${raced.pulled} ${raced.claim_token} ${show(parts)}`);
  }

  {
    const tx = createDemoTransport({ companiesPerPlace: 80 });
    const cf = demoClient(tx);
    await drive((await newRun(P7, { size: 10 })).id, cf); // something held, so part 1 makes a real list
    const first = await newSeries(P7, 140, 40);
    await step(cf); // the free copy
    await step(cf); // the lists
    await pool.query(`UPDATE aiark_company_runs SET progress = jsonb_set(progress, '{lists_at}', to_jsonb($2::text)) WHERE id = $1`, [
      first.id, new Date(Date.now() - 25 * 3600_000).toISOString(),
    ]);
    await drive(first.id, cf);
    const [a, b] = await seriesParts(first.progress.series.id);
    const p = b?.progress ?? {};
    check("lists AI Ark has dropped (past 24 hours) are not handed on: the next part starts its search from the top",
      a.status === "done" && a.progress.offset === 40 && b?.status === "queued" && p.offset === 0 && p.search === 0 && !("lists" in p) && !("lists_at" in p) && !("excluded" in p),
      JSON.stringify(p));
    const made = tx.state.listsMade;
    await drive(b.id, cf);
    const b2 = await runOf(b.id);
    check("... and makes its own lists, which leave out what the parts before bought, so it buys none of it again",
      b2.status === "done" && b2.pulled === 40 && b2.bought_before === 0 && tx.state.listsMade === made + 1 && Number(b2.progress.excluded) === 50 && (await repeatedKeys(b2.table_id)) === 0,
      JSON.stringify({ st: b2.status, pulled: b2.pulled, before: b2.bought_before, made: tx.state.listsMade - made, excluded: b2.progress.excluded }));
    // Part 3 must search from the top (its lists gone) with no exclusion lists left today.
    const [, , c] = await seriesParts(first.progress.series.id);
    await pool.query(
      `UPDATE aiark_company_runs
          SET progress = (progress - 'lists' - 'lists_at' - 'excluded' - 'lists_note' - 'lists_short')
                         || jsonb_build_object('offset', 0, 'lists_log', (SELECT jsonb_agg(now()) FROM generate_series(1, 45)))
        WHERE id = $1`,
      [c?.id]
    );
    const calls = tx.state.companyCalls;
    await drive(c.id, cf);
    const c2 = await runOf(c.id);
    const after = await seriesParts(first.progress.series.id);
    check("a part that must search from the top with no exclusion lists left today stops rather than pay again for what was bought, and ends the chain",
      c2.status === "stopped" && /^Not enough exclusion lists were left today/.test(c2.stop_reason ?? "") && c2.pulled === 0 && Number(c2.credits_used) === 0 &&
        tx.state.companyCalls === calls && after.length === 3,
      `${c2.status} ${c2.stop_reason} ${c2.pulled} ${tx.state.companyCalls - calls} ${after.length}`);
    await pool.query(`UPDATE aiark_company_runs SET progress = progress - 'lists_log' WHERE id = $1`, [c.id]);
  }

  {
    const tx = createDemoTransport({ companiesPerPlace: 80, faults: { searchCap: 60 } });
    const first = await newSeries(P8, 140, 40);
    const chain = await driveSeries(first.progress.series.id, demoClient(tx), { searchCap: 60 });
    check("AI Ark's 10,000-record cap (lowered to 60) reached within and at the edge of parts: new lists, the search started over, nothing bought twice",
      chain.length === 4 && chain.every((r) => r.status === "done" && r.bought_before === 0) && chain.reduce((t, r) => t + r.pulled, 0) === 140 &&
        (await repeatedKeys(first.table_id)) === 0 && Number(chain.at(-1).progress.restarts?.["0"]) === 2,
      `${show(chain)} restarts ${JSON.stringify(chain.map((r) => r.progress.restarts))}`);
  }
  await settle();
}

/** Company pulls on or off, with every test client on their client list (company_pipeline.tags). */
async function setPipeline(enabled) {
  const tags = ["A", "B", "C", "D", "E", "E2", "F", "K", "P", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "G", "H", "W", "I", "J", "CL", "FB", "FB2"].map(tag);
  await pool.query(
    `UPDATE enrich_settings SET value = value || jsonb_build_object('enabled', $1::boolean, 'tags', $2::jsonb) WHERE key = 'company_pipeline'`,
    [enabled, JSON.stringify(tags)]
  );
}

// ── C. Template rows end to end (companies_v2, on the made-up originals) ────
// scripts/test-pipeline-v2.mjs checks every compiled step. Here: phase 1's own
// checks kept in companies_v2 (the office, the client's rules, a held inbox),
// listing through the inbox rows, shared memory, missing keys and Reoon's
// credits, errors, a model swap, and the real worker.

const G = tag("G"); // the rows here
const H = tag("H"); // a second client with the same places: shared answers
const W = tag("W"); // the real worker's rows
const FBC = tag("FB"); // C8: Facebook emails, Springfield, on the facebook_emails switch
const FBC2 = tag("FB2"); // C8: a second client with the same place: the answers reused

const SPRINGFIELD = { street: "100 Main Street", city: "Springfield", state: "Illinois", country: "United States", postal_code: "62701" };
const PEORIA = { street: "200 Oak Avenue", city: "Peoria", state: "IL", country: "United States", postal_code: "61602" };
const BISMARCK = { street: "300 Lake Road", city: "Bismarck", state: "North Dakota", country: "United States", postal_code: "58501" };
const NO_STATE = { street: "400 Mill Street", city: "Cptestville", country: "United States" };

let seq = 0;
/** A made-up AI Ark company record. website/domain: "auto" for its own made-up site, a string, or null for none. */
function company(slug, name, { hq = SPRINGFIELD, branches = [], website = "auto", domain = "auto", email = null, industry = "dental" } = {}) {
  const d = dom(slug);
  const id = `cptest-${RUN}-${++seq}`;
  const site = website === "auto" ? `https://www.${d}` : website;
  return {
    id,
    summary: { name, industry, type: "PRIVATELY_HELD", staff: { total: 20, range: { start: 11, end: 50 } }, description: `${name} is a made-up business for the company pipeline tests.` },
    link: { ...(site ? { website: site } : {}), ...(domain === "auto" ? { domain: d } : domain ? { domain } : {}), linkedin: `https://linkedin.${TEST_HOST}/company/${slug}` },
    contact: { ...(email ? { email } : {}), phone: { raw: "(217) 555-0100", sanitized: "2175550100" } },
    location: { headquarter: hq, locations: [hq, ...branches] },
    industries: [industry],
    last_updated: "2026-10-01",
  };
}
const at = (slug, local) => `${local}@${dom(slug)}`;
const pipelineTables = {};

/** A company row as a bought page writes it: the row and its input cells (the table's own tag too), queued. */
async function addRow(tableId, record, clientTag) {
  const inputs = { ...companyInputs(record, { source: SOURCE_BOUGHT }), client_tag: clientTag };
  const search = COMPANY_SEARCH_KEYS.map((k) => inputs[k]).filter(Boolean).join(" ").toLowerCase();
  const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, $3) RETURNING id`, [tableId, `aiark:${record.id}`, search]);
  await pool.query(
    `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
     SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
    [r.id, tableId, JSON.stringify(inputs)]
  );
  return Number(r.id);
}

/** One pass of the worker's row loop over one row (test-support.mjs workRow: processRow's statements and its projection by template). */
const work = (rowId, { env = KEYS, settings } = {}) => workRow(pool, net, rowId, { env, settings });
/** Works the queued rows of a client's three tables (the inbox rows a company's write-to made). */
async function drainTag(t, opts) {
  const ids = Object.values(pipelineTables[t] ?? {});
  const out = [];
  for (let round = 0; round < 6; round++) {
    const queued = await all(`SELECT id FROM enrich_rows WHERE table_id = ANY($1::uuid[]) AND run_status = 'queued' AND next_run_at <= now() ORDER BY id`, [ids]);
    if (!queued.length) break;
    for (const q of queued) out.push(await work(Number(q.id), opts));
  }
  return out;
}
const summaryOf = (rowId) => one(`SELECT * FROM enrich_companies WHERE row_id = $1`, [rowId]);
const plan = (record, answers) => net.answers.set(record.summary.name, answers);
const verdicts = (map) => Object.entries(map).forEach(([e, s]) => net.verdicts.set(e, s));
const paidOf = (w, followers = []) => [w, ...followers].reduce((p, x) => ({ openai: p.openai + x.paid.openai, reoon: p.reoon + x.paid.reoon, probes: p.probes + x.paid.probe }), { openai: 0, reoon: 0, probes: 0 });
/** G#19 First Name AI's requests (its run records) among a company row and its followers: one per approved inbox with a guessed name since 2026-11-21. */
const firstNameAsks = (c) => [c.w, ...c.followers].reduce((n, x) => n + x.runs.filter((r) => r.column_key === "first_name_ai").length, 0);

async function partC() {
  await addClient(G, { places: [IL("Springfield"), IL("Peoria")], terms: ["janitorial"] });
  await addClient(H, { places: [IL("Springfield"), IL("Peoria")] });
  resetClientChecks();
  resetCompanyActions();
  for (const t of [G, H]) pipelineTables[t] = (await ensureTemplateTable(pool, t)).tables;
  const tG = pipelineTables[G].companies;
  const tH = pipelineTables[H].companies;
  const stored = await all(`SELECT key, value FROM enrich_settings`);
  const HIGH = { key: "spend_caps", value: { reoon_checks_per_day: 100_000, openai_usd_per_day: { pipeline: 10_000, fit: 10_000 } } };
  const SETTINGS = settingsFrom([...stored.filter((r) => r.key !== "spend_caps"), HIGH]);
  const rows = {};
  const add = async (label, record, { t = G, settings = SETTINGS, env = KEYS } = {}) => {
    const rowId = await addRow(pipelineTables[t].companies, record, t);
    const w = await work(rowId, { settings, env });
    const followers = await drainTag(t, { settings, env });
    rows[label] = { rowId, record };
    return { rowId, w, followers, paid: paidOf(w, followers), s: await summaryOf(rowId) };
  };

  section("C1. The office in the client's area");
  const s1 = company("s1", "Harborview Dental S1");
  plan(s1, { first: at("s1", "office") });
  verdicts({ [at("s1", "office")]: "safe" });
  const c1 = await add("s1", s1);
  check("head office inside: it is the office used", c1.w.values.office?.inside === true && c1.w.values.office.hq === true && c1.w.values.use_state === "IL" && c1.w.values.use_city === "Springfield");
  const s2 = company("s2", "Harborview Dental S2", { hq: BISMARCK, branches: [PEORIA], email: at("s2", "contact") });
  plan(s2, { first: "N/A", second: at("s2", "info") });
  verdicts({ [at("s2", "info")]: "safe" });
  const c2 = await add("s2", s2);
  check("head office outside, a branch inside: the branch is used", c2.w.values.office?.inside === true && c2.w.values.office.hq === false && c2.w.values.use_city === "Peoria");
  const c3 = await add("s3", company("s3", "Harborview Dental S3", { hq: BISMARCK }));
  check("no office inside: Outside", c3.w.cell("office")?.display === "Outside" && c3.s.outcome === "Outside the client's area" && !c3.s.listed);
  const c4 = await add("s4", company("s4", "Harborview Dental S4", { hq: NO_STATE }));
  check("no state: Can't tell, and not listed", c4.w.cell("office")?.display === "Can't tell" && c4.s.outcome === "Outside the client's area" && !c4.s.listed);
  check("... nothing paid and no website checked for a company outside", c3.paid.openai + c3.paid.reoon + c3.paid.probes + c4.paid.openai + c4.paid.reoon + c4.paid.probes === 0);
  const area = async (o) => (await CLIENT_ACTIONS.client_area.run({ inputs: { city: o.city, state: o.state, country: o.country }, table: { client_tag: G }, row: {}, db: pool })).display;
  check("each answer agrees with client_area on the same office", (await area(SPRINGFIELD)) === "Inside" && (await area(PEORIA)) === "Inside" && (await area(BISMARCK)) === "Outside" && (await area(NO_STATE)) === "Can't tell");

  section("C2. Excluded by the client's rules");
  const c5 = await add("s5", company("s5", "Riverbend Janitorial S5"));
  check("Excluded by the client's rules, with no paid call and no website checked", c5.s.outcome === "Excluded by the client's rules" && !c5.s.listed && c5.paid.openai + c5.paid.reoon + c5.paid.probes === 0);

  section("C3. An inbox the database already holds");
  const lead = async (email, extra = {}) => {
    const cols = { email, company: "Companies test lead", ...extra };
    await pool.query(`INSERT INTO leads (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(cols));
    created.leads++;
  };
  await lead(at("s6", "info"));
  const c6 = await add("s6", company("s6", "Harborview Dental S6"));
  check("a role address at the domain in leads: its inbox row is Already in the database, nothing searched or checked",
    c6.s.outcome === "Already in the database" && c6.s.listed && c6.s.held && c6.s.found_by === "database" && c6.s.general_email === at("s6", "info") && c6.paid.openai + c6.paid.reoon === 0,
    JSON.stringify({ outcome: c6.s?.outcome, paid: c6.paid }));
  await pool.query(`INSERT INTO bison_leads (instance_url, bison_id, email) VALUES ($1, 1, $2)`, [TEST_HOST, at("s7", "info").toUpperCase()]);
  const c7 = await add("s7", company("s7", "Harborview Dental S7"));
  check("... only in the Email Bison copy: the same", c7.s.outcome === "Already in the database" && c7.s.listed && c7.w.values.held_email?.in_bison === true && c7.paid.openai + c7.paid.reoon === 0);
  await lead(`frontline.desk@${dom("s7b-mail")}`, { email_type: "general", city: "Springfield", state: "IL" });
  await pool.query(`UPDATE leads SET company = $2 WHERE email = $1`, [`frontline.desk@${dom("s7b-mail")}`, "Harborview Dental S7b"]);
  const c7b = await add("s7b", company("s7b", "Harborview Dental S7b"));
  check("... a general-inbox lead at the same company, city and state: the same", c7b.s.outcome === "Already in the database" && c7b.w.values.held_email?.matched_on === "general inbox at the company", JSON.stringify(c7b.w.values.held_email));
  await lead(at("s8", "info"), { is_bounced: true, bounce_type: "hard" });
  const s8 = company("s8", "Harborview Dental S8");
  plan(s8, { first: `${at("s8", "info")}, ${at("s8", "office")}` });
  verdicts({ [at("s8", "office")]: "safe" });
  const c8 = await add("s8", s8);
  check("bounced: searched anyway; the bounced address is Bounced and never checked, the other one listed",
    c8.s.outcome === "Has a general email" && c8.s.general_email === at("s8", "office") && !net.verified.includes(at("s8", "info")) &&
      (await one(`SELECT outcome FROM enrich_contacts WHERE company_row_id = $1 AND email = $2`, [c8.rowId, at("s8", "info")]))?.outcome === "Bounced");
  await pool.query(`INSERT INTO suppressed_emails (email, reason) VALUES ($1, $2)`, [at("s9", "office"), SUPPRESS_REASON]);
  const c9 = await add("s9", company("s9", "Harborview Dental S9"));
  check("never contact: that outcome, with nothing paid", c9.s.outcome === "On the never-contact list" && !c9.s.listed && c9.paid.openai + c9.paid.reoon === 0);

  section("C4. The website and the general email");
  check("AI Ark's site works: no website search, one email search, the site as use_website; G#19 asks once for its inbox", c1.w.cell("companys_website")?.status === "skipped" && c1.paid.openai === 1 + firstNameAsks(c1) && firstNameAsks(c1) === 1 && c1.s.website === dom("s1") && c1.s.found_by === "claygent_1" && c1.s.listed);
  const s11 = company("s11", "Harborview Dental S11", { website: null, domain: null });
  plan(s11, { website: `https://www.${dom("s11")}`, first: at("s11", "office") });
  verdicts({ [at("s11", "office")]: "safe" });
  const c11 = await add("s11", s11);
  check("no website from AI Ark: one paid search, its answer checked, then the email search; G#19 asks once for its inbox", c11.w.cell("companys_website")?.status === "done" && c11.w.cell("check_if_url_is_valid")?.value?.valid === true && c11.s.domain === dom("s11") && c11.s.listed && c11.paid.openai === 2 + firstNameAsks(c11) && firstNameAsks(c11) === 1);
  check("the first search finds nothing usable (N/A): the second runs; G#19 asks once for its inbox", c2.s.found_by === "claygent_2" && c2.s.listed && c2.paid.openai === 2 + firstNameAsks(c2) && firstNameAsks(c2) === 1);
  check("... and AI Ark's email at a branch is not checked: it is the head office's", c2.w.cell("aiark_email_reoon")?.status === "skipped" && !net.verified.includes(at("s2", "contact")));
  const s14 = company("s14", "Harborview Dental S14", { email: at("s14", "info") });
  verdicts({ [at("s14", "info")]: "safe" });
  const c14 = await add("s14", s14);
  check("AI Ark's email at the head office: checked and used, with no search and one Reoon call; G#19 asks once for its inbox", c14.s.found_by === "aiark" && c14.s.general_email === at("s14", "info") && c14.paid.openai === firstNameAsks(c14) && firstNameAsks(c14) === 1 && c14.paid.reoon === 1, JSON.stringify({ ...c14.paid, first_name_ai: firstNameAsks(c14) }));
  const s15 = company("s15", "Harborview Dental S15");
  plan(s15, { first: `${at("s15", "alpha")}, ${at("s15", "beta")}` });
  const c15 = await add("s15", s15);
  check("every address rejected: not listed, its own outcome General emails sent to checks", c15.s.outcome === "General emails sent to checks" && !c15.s.listed && c15.paid.reoon === 2);
  const s16 = company("s16", "Harborview Dental S16");
  plan(s16, { first: at("s16", "frontdesk") });
  verdicts({ [at("s16", "frontdesk")]: "catch_all" });
  const c16 = await add("s16", s16);
  check("catch-all: waiting for Enrichley, counted, and not listed", !c16.s.listed && c16.s.general_waiting === 1);

  section("C5. Shared memory of paid answers");
  const h1 = await add("h1", { ...s1, id: `cptest-${RUN}-h1` }, { t: H });
  check("another client's row for the same company and office: 0 OpenAI calls, 0 Reoon checks", h1.s.listed && h1.paid.openai === 0 && h1.paid.reoon === 0 && /^Reused: found for CPTEST_G/.test(h1.w.cell("email_extraction_claygent")?.note ?? ""), h1.w.cell("email_extraction_claygent")?.note);
  const h11 = await add("h11", { ...s11, id: `cptest-${RUN}-h11` }, { t: H });
  check("... the website search too", h11.s.listed && h11.paid.openai === 0 && h11.w.cell("companys_website")?.note?.startsWith("Reused"));
  await pool.query(`UPDATE enrich_memory SET expires_at = now() - interval '1 second' WHERE row_id = $1`, [rows.s2.rowId]);
  const h2 = await add("h2", { ...s2, id: `cptest-${RUN}-h2` }, { t: H });
  check("expired memory pays again", h2.s.listed && h2.paid.openai === 2, `${h2.paid.openai} calls`);
  const s1Found = (await summaryOf(rows.s1.rowId)).found_at;
  await pool.query(`UPDATE enrich_rows SET run_force = '{email_extraction_claygent}', run_status = 'queued' WHERE id = $1`, [rows.s1.rowId]);
  const forced = await work(rows.s1.rowId, { settings: SETTINGS });
  check("a forced re-run pays again", forced.paid.openai === 1 && forced.paid.reoon === 0 && forced.status === "done");

  section("C6. Missing keys and Reoon's credits");
  const s20 = company("s20", "Harborview Dental S20");
  plan(s20, { first: at("s20", "office") });
  verdicts({ [at("s20", "office")]: "safe" });
  const c20 = await add("s20", s20, { env: { ENRICH_REOON_API_KEY: KEYS.ENRICH_REOON_API_KEY } });
  check("no OpenAI key: the paid cell says so, the row waits, and so does its outcome",
    c20.w.cell("email_extraction_claygent")?.status === "needs_key" && c20.w.status === "waiting" && c20.s.outcome === "Waiting for a key" && !c20.s.listed && c20.paid.openai === 0);
  check("... and the second search doesn't run while the first waits", c20.w.cell("email_extraction_claygent_2")?.status === "needs_key");
  net.balance = { daily: 0, instant: 0 };
  resetCompanyActions();
  const s21 = company("s21", "Harborview Dental S21", { email: at("s21", "info") });
  verdicts({ [at("s21", "info")]: "safe" });
  const c21 = await add("s21", s21);
  check("Reoon's daily credits used up: the row waits, nothing is checked and nothing searched", c21.w.status === "waiting" && c21.paid.reoon === 0 && c21.paid.openai === 0 && c21.s.outcome === "Waiting for a key");
  net.balance = { daily: 400, instant: 5 };
  resetCompanyActions();
  const s22 = company("s22", "Harborview Dental S22", { email: at("s22", "info") });
  verdicts({ [at("s22", "info")]: "safe" });
  const c22 = await add("s22", s22);
  check("instant credits on the account: the row waits, nothing is checked", c22.w.status === "waiting" && c22.paid.reoon === 0 && /instant credits/.test(c22.w.cell("aiark_email_reoon")?.note ?? ""));
  const otherWaiting = await one(`SELECT count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id WHERE t.template IS NOT NULL AND r.run_status = 'waiting' AND NOT starts_with(t.client_tag, $1)`, [PREFIX]);
  if (otherWaiting.n) {
    check("no other client's template rows waiting (the sweep would queue them too)", false, `${otherWaiting.n} rows`);
  } else {
    resetCompanyActions();
    const noOpenAi = await requeueWaitingTemplateRows(pool, { ENRICH_REOON_API_KEY: KEYS.ENRICH_REOON_API_KEY }, { settings: SETTINGS });
    resetCompanyActions();
    const instant = await requeueWaitingTemplateRows(pool, KEYS, { settings: SETTINGS });
    net.balance = { daily: 400, instant: 0 };
    resetCompanyActions();
    const ready = await requeueWaitingTemplateRows(pool, KEYS, { settings: SETTINGS });
    const queued = await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE id = ANY($1::bigint[]) AND run_status = 'queued'`, [[c20.rowId, c21.rowId, c22.rowId]]);
    check("the hourly sweep leaves a row waiting while its own reason holds: no OpenAI key, or Reoon's instant credits",
      noOpenAi.queued === 0 && noOpenAi.waiting === 3 && instant.queued === 1 && /instant/.test(instant.why ?? ""), JSON.stringify({ noOpenAi, instant }));
    check("... and queues each once its reason has cleared", ready.queued === 2 && queued.n === 3, JSON.stringify(ready));
    const again = [];
    for (const r of [c20, c21, c22]) {
      const w = await work(r.rowId, { settings: SETTINGS });
      await drainTag(G, { settings: SETTINGS });
      again.push({ status: w.status, listed: (await summaryOf(r.rowId))?.listed });
    }
    check("... then they finish and are listed", again.every((x) => x.status === "done" && x.listed), JSON.stringify(again));
  }

  section("C7. Errors");
  const s23 = company("s23", "Harborview Dental S23");
  plan(s23, { first: at("s23", "office") });
  verdicts({ [at("s23", "office")]: "safe" });
  net.openaiFail = [500];
  const c23 = await add("s23", s23);
  check("an OpenAI 500: sent once, the row queued again with backoff, never read as nothing found",
    c23.w.paid.openai === 1 && c23.w.cell("email_extraction_claygent")?.status === "error" && c23.w.status === "queued" && !c23.s && c23.w.values.company_outcome === undefined, `${c23.w.paid.openai} ${c23.w.status}`);
  check("a run condition that reads a failed cell errors, so the second search isn't paid for",
    c23.w.cell("email_extraction_claygent_2")?.status === "error" && /Run condition not worked out/.test(c23.w.cell("email_extraction_claygent_2")?.note ?? ""));
  const retry = await work(c23.rowId, { settings: SETTINGS });
  await drainTag(G, { settings: SETTINGS });
  check("... and the next try finishes it", retry.status === "done" && (await summaryOf(c23.rowId))?.listed === true);

  section("C8. A model swap");
  const swapped = settingsFrom([...stored.filter((r) => !["spend_caps", "models"].includes(r.key)), HIGH, { key: "models", value: { ...stored.find((r) => r.key === "models")?.value, email_extraction_claygent: { model: "gpt-6-luna-test", max_searches: 2 } } }]);
  const s24 = company("s24", "Harborview Dental S24");
  plan(s24, { first: at("s24", "office") });
  verdicts({ [at("s24", "office")]: "safe" });
  const sentBefore = net.bodies.length;
  const c24 = await add("s24", s24, { settings: swapped });
  check("a changed models.email_extraction_claygent reaches new rows", c24.s.listed && net.bodies.slice(sentBefore).some((b) => b.model === "gpt-6-luna-test"));
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [rows.s16.rowId]);
  const redo = await work(rows.s16.rowId, { settings: swapped });
  check("... and done cells are not paid for again", redo.status === "done" && redo.paid.openai === 0 && redo.paid.reoon === 0);

  await facebookRows({ stored, HIGH, add, rows });

  section("C9. The real worker, draining its queue with no paid keys");
  await realWorker();
  return { tG, tH, rows, s1Found, SETTINGS };
}

/** C10 (C8): Facebook emails end to end, on made-up companies in Springfield with AnyAPI's stand-in. */
async function facebookRows({ stored, HIGH, add, rows }) {
  section("C10. Facebook emails (C8): the company's own location's Facebook page, through AnyAPI's stand-in");
  const gCells = await all(`SELECT column_key, status, note FROM enrich_cells WHERE row_id = $1 AND column_key = ANY($2::text[])`, [rows.s11.rowId, FACEBOOK_COLUMN_KEYS]);
  check("switched off (every client so far): no AnyAPI request, and a row's six Facebook cells say so",
    anyapi.state.requests.length === 0 && gCells.length === 6 && gCells.every((c) => c.status === "skipped" && c.note === "Switched off: facebook_emails"),
    JSON.stringify(gCells));
  await addClient(FBC, { places: [IL("Springfield")] });
  await addClient(FBC2, { places: [IL("Springfield")] });
  resetClientChecks();
  resetAnyApi();
  for (const t of [FBC, FBC2]) pipelineTables[t] = (await ensureTemplateTable(pool, t)).tables;
  const FB_ENV = { ...KEYS, ANYAPI_API_KEY: ANYAPI_TEST_KEY };
  const fbSettings = ({ cap = 100, tags = [FBC, FBC2] } = {}) =>
    settingsFrom([
      ...stored.filter((r) => !["spend_caps", "facebook_emails"].includes(r.key)),
      { key: "spend_caps", value: { ...HIGH.value, vendor_calls_per_day: { anyapi: cap } } },
      { key: "facebook_emails", value: { enabled: true, tags } },
    ]);
  const ON = fbSettings();
  /** A company of the Facebook client: its row worked, its General rows too; what AnyAPI was asked meanwhile. */
  const fbAdd = async (label, record, { t = FBC, settings = ON, inputs = null } = {}) => {
    const before = anyapi.state.requests.length;
    let r;
    if (inputs) {
      const { rows: [row] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [pipelineTables[t].companies, `aiark:${record.id}`]);
      await pool.query(
        `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
         SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
        [row.id, pipelineTables[t].companies, JSON.stringify(inputs)]
      );
      const w = await work(Number(row.id), { settings, env: FB_ENV });
      const followers = await drainTag(t, { settings, env: FB_ENV });
      rows[label] = { rowId: Number(row.id), record };
      r = { rowId: Number(row.id), w, followers, paid: paidOf(w, followers), s: await summaryOf(row.id) };
    } else {
      r = await add(label, record, { t, settings, env: FB_ENV });
    }
    const cells = Object.fromEntries((await all(`SELECT column_key, status, value, note FROM enrich_cells WHERE row_id = $1`, [r.rowId])).map((c) => [c.column_key, c]));
    const inboxes = await all(
      `SELECT r.id, (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'inbox_outcome') AS outcome,
              (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'found_in') AS found_in,
              (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'general_email') AS email
         FROM enrich_rows r WHERE r.table_id = $1 AND starts_with(r.row_key, $2) ORDER BY r.id`,
      [pipelineTables[t].inboxes, `w:${r.rowId}:`]
    );
    return { ...r, cells, inboxes, asked: anyapi.state.requests.slice(before).map((x) => x.api) };
  };

  // A Google Maps listing whose website is its own Facebook page. Its domain is one the originals' website steps drop
  // (in the made-up originals a listings site; in the real ones a social site), so C#24, C#31 and C#32 never run and
  // the row would end "No working website", as the 691 such Maps rows did on 12-08.
  const listingRecord = company("fbl", "Zqxfb Listing Cleaners", { website: fbLink("zqxfb.listing.cptest"), domain: "listings.example" });
  const listingInputs = { ...companyInputs(listingRecord, { source: SOURCE_BOUGHT }), client_tag: FBC, source: "Google Maps" };
  verdicts({ [fbMail("hello", "listing")]: "safe" });
  const listing = await fbAdd("fbl", listingRecord, { inputs: listingInputs });
  check("a Maps listing that links its own page: no website search or email search, no AnyAPI search, one page read, its address checked in the General table (found in facebook) and approved",
    same(listing.asked, ["facebook.page_contact"]) && listing.cells.facebook_link?.value?.source === "listing" && listing.paid.openai === 1 &&
      ["companys_website", "email_extraction_claygent", "email_extraction_claygent_2"].every((k) => listing.cells[k]?.status === "skipped") &&
      listing.cells.facebook_link?.note === "The place's Google Maps listing links this page" && listing.inboxes.length === 1 &&
      listing.inboxes[0].found_in === "facebook" && listing.inboxes[0].email === fbMail("hello", "listing") && listing.inboxes[0].outcome === "Approved",
    JSON.stringify({ asked: listing.asked, link: listing.cells.facebook_link, inboxes: listing.inboxes }));
  check("... the company listed, Has a general email, found by facebook (migration 167), its own outcome Facebook email sent to checks",
    listing.s?.listed === true && listing.s.outcome === "Has a general email" && listing.s.found_by === "facebook" && listing.s.general_email === fbMail("hello", "listing") &&
      listing.w.values.company_outcome === FACEBOOK_OUTCOMES.sent,
    JSON.stringify({ s: listing.s && { listed: listing.s.listed, outcome: listing.s.outcome, found_by: listing.s.found_by }, own: listing.w.values.company_outcome }));

  const shine = company("fbs", "Zqxfb Shine Cleaning", { website: null, domain: null });
  verdicts({ [fbMail("hello", "shine")]: "safe" });
  const searched = await fbAdd("fbs", shine);
  check("no website: one search, one page read (the brand page passed over for the location's), the address approved, listed found by facebook",
    same(searched.asked, ["google.search", "facebook.page_contact"]) && searched.cells.facebook_page?.value?.position === 2 && searched.inboxes[0]?.outcome === "Approved" &&
      searched.s?.listed === true && searched.s.found_by === "facebook",
    JSON.stringify({ asked: searched.asked, page: searched.cells.facebook_page?.value, inboxes: searched.inboxes, s: searched.s?.outcome }));
  const cedar = await fbAdd("fbc", company("fbc", "Zqxfb Cedar Care", { website: null, domain: null }));
  const maple = await fbAdd("fbm", company("fbm", "Zqxfb Maple Maids", { website: null, domain: null }));
  const harbor = await fbAdd("fbh", company("fbh", "Zqxfb Harbor Janitorial", { website: null, domain: null }));
  check("another place's page, a page with no email, and no page: each its outcome, nothing written to the General table, not listed",
    cedar.s?.outcome === FACEBOOK_OUTCOMES.rejected && maple.s?.outcome === FACEBOOK_OUTCOMES.no_email && harbor.s?.outcome === FACEBOOK_OUTCOMES.no_page &&
      [cedar, maple, harbor].every((x) => x.inboxes.length === 0 && x.s.listed === false) && same(harbor.asked, ["google.search"]),
    JSON.stringify([cedar, maple, harbor].map((x) => [x.s?.outcome, x.cells.facebook_email?.value?.why, x.asked])));

  const before0 = anyapi.state.requests.length;
  const capped = await fbAdd("fbz", company("fbz", "Zqxfb Capped Cleaning", { website: null, domain: null }), { settings: fbSettings({ cap: 0 }) });
  check("a cap of 0: the search waits (No daily cap is set for AnyAPI yet), the row waits, nothing is sent",
    anyapi.state.requests.length === before0 && capped.cells.facebook_search?.status === "needs_key" &&
      capped.cells.facebook_search?.note === "No daily cap is set for AnyAPI yet (Companies settings)" && capped.w.status === "waiting" && capped.s?.outcome === "Waiting for a key",
    JSON.stringify({ cell: capped.cells.facebook_search, status: capped.w.status, outcome: capped.s?.outcome }));
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [capped.rowId]);
  const other = await fbAdd("fbo", company("fbo", "Zqxfb Shine Cleaning", { website: null, domain: null }), { t: FBC2 });
  check("another client's row for the same company and place: no AnyAPI request, the answers reused, its own General row written",
    other.asked.length === 0 && /^Reused: found for CPTEST_FB on /.test(other.cells.facebook_search?.note ?? "") && /^Reused/.test(other.cells.facebook_page_contact?.note ?? "") &&
      other.inboxes.length === 1 && other.inboxes[0].found_in === "facebook",
    JSON.stringify({ asked: other.asked, note: other.cells.facebook_search?.note, inboxes: other.inboxes }));

  // The same checks as every general email (6): each made-up Facebook address comes out of the General table as the
  // same address written by C#36 would, for a twin company whose email search found it.
  await pool.query(`INSERT INTO suppressed_emails (email, reason) VALUES ($1, $2)`, [fbMail("never", "never"), SUPPRESS_REASON]);
  await pool.query(`INSERT INTO leads (email, company) VALUES ($1, 'Companies test lead')`, [fbMail("lead", "lead")]);
  created.leads++;
  const cases = [
    { slug: "fbn", name: "Zqxfb Never Dental", email: fbMail("never", "never"), outcome: "On the never-contact list" },
    { slug: "fbi", name: "Zqxfb Invalid Dental", email: fbMail("bad", "invalid"), outcome: "Rejected by Reoon" },
    { slug: "fbd", name: "Zqxfb Lead Dental", email: fbMail("lead", "lead"), outcome: "Already in the database" },
    { slug: "fbx", name: "Zqxfb Outlet Dental", email: fbMail("hello", "outlet"), outcome: "Not checked: a large company", website: `https://www.bigbox.example/zqxfb-outlet-${RUN}` },
  ];
  const results = [];
  for (const c of cases) {
    const fbRecord = company(c.slug, c.name, { website: null, domain: null });
    if (c.website) plan(fbRecord, { website: c.website });
    const viaFb = await fbAdd(c.slug, fbRecord);
    const twin = company(`${c.slug}t`, `${c.name} Twin`, c.website ? { website: null, domain: null } : {});
    plan(twin, { ...(c.website ? { website: c.website } : {}), first: c.email });
    const viaC36 = await add(`${c.slug}t`, twin);
    const twinListed = (await summaryOf(viaC36.rowId))?.listed ?? null;
    const twinInbox = await one(
      `SELECT (SELECT value #>> '{}' FROM enrich_cells WHERE row_id = r.id AND column_key = 'inbox_outcome') AS outcome
         FROM enrich_rows r WHERE r.table_id = $1 AND starts_with(r.row_key, $2)`,
      [pipelineTables[G].inboxes, `w:${viaC36.rowId}:`]
    );
    results.push({ want: c.outcome, fb: viaFb.inboxes[0]?.outcome ?? null, found_in: viaFb.inboxes[0]?.found_in ?? null, c36: twinInbox?.outcome ?? null, listed: viaFb.s?.listed, twinListed });
  }
  check("never contact, Reoon's invalid, already a lead, a brand-list company: each Facebook address comes out of the General checks as C#36's twin does, and its company is listed as the twin is (only the lead's, as Already in the database)",
    results.every((x) => x.fb === x.want && x.c36 === x.want && x.found_in === "facebook" && x.listed === x.twinListed) &&
      results.map((x) => x.listed).join() === "false,false,true,false",
    JSON.stringify(results));

  // The free link step on this database's own statement: a row's two page reads of its site, C#31's finding the
  // location's link, C#32's (newer) finding none, as a failed second read records it.
  const made = [];
  setFacebookDeps({ keyLists: async () => ({ freemail: new Set(), excluded: new Set(), shared: new Set(), splits: new Map() }) });
  try {
    const { rows: [two] } = await pool.query(
      `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`,
      [pipelineTables[FBC].companies, `aiark:cptest-${RUN}-fb-two-reads`]
    );
    made.push(two.id);
    const site = dom("fbtwo");
    const link = fbLink("zqxfb.tworeads.springfield");
    await pool.query(
      `INSERT INTO enrich_cell_runs (row_id, column_key, status, request, started_at)
       VALUES ($1, 'email_extraction_claygent', 'done', $2::jsonb, now()), ($1, 'email_extraction_claygent_2', 'done', $3::jsonb, now())`,
      [two.id, JSON.stringify({ pages: { start: `https://${site}/`, facebook: [link] } }), JSON.stringify({ pages: { start: `https://${site}/`, facebook: [] } })]
    );
    const linkIn = { company: "Zqxfb Tworeads Cleaning", website: `https://${site}/`, domain: site, source: "AI Ark pull" };
    const both = await FACEBOOK_ACTIONS.facebook_link.run({ inputs: linkIn, row: { id: Number(two.id) }, db: pool });
    await pool.query(`DELETE FROM enrich_cell_runs WHERE row_id = $1 AND column_key = 'email_extraction_claygent'`, [two.id]);
    const newerOnly = await FACEBOOK_ACTIONS.facebook_link.run({ inputs: linkIn, row: { id: Number(two.id) }, db: pool });
    check("the free link step reads the page read that found the site's link, not a newer one that found none; with only that one, its site holds no link",
      both.status === "done" && both.value?.source === "site" && both.value?.url === link &&
        newerOnly.status === "empty" && /its site's pages hold no Facebook page link/.test(newerOnly.note ?? ""),
      JSON.stringify({ both, newerOnly }));

    // The brand-address check on this database's own statements: an address a write-to already put in the General
    // table for another company row, in Peoria, not finished yet (no contact).
    const brand = fbMail("info_desk", "brandpending");
    const inboxes = pipelineTables[FBC].inboxes;
    const { rows: [g] } = await pool.query(
      `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, $3, 'done') RETURNING id`,
      [inboxes, `w:${harbor.rowId}:${brand}`, `${brand} zqxfb brand pending peoria il`]
    );
    made.push(g.id);
    await pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
       SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
      [g.id, inboxes, JSON.stringify({ general_email: brand, company_row: String(harbor.rowId), city: "Peoria", state: "IL", found_in: "facebook" })]
    );
    const brandCheck = (rowId, city, address, db = pool) =>
      FACEBOOK_ACTIONS.facebook_email_check.run({
        inputs: {
          company: "Zqxfb Shine Cleaning", city, state: "IL", phone: "", page: { url: fbLink("zqxfb.shine.springfield"), source: "search", position: 2 },
          contact: { found: true, title: "Zqxfb Shine Cleaning", email: brand.toUpperCase(), address },
        },
        row: { id: rowId }, db,
      });
    // The check's own statement, also explained with sequential scans set aside (as the planner weighs them on the
    // live table, millions of rows): it must reach the unfinished General rows through 122's trigram index.
    const plans = [];
    const explaining = {
      async query(sql, params) {
        if (/FROM enrich_contacts/.test(sql)) {
          const c = await pool.connect();
          try {
            await c.query("BEGIN");
            await c.query("SET LOCAL enable_seqscan = off");
            plans.push((await c.query(`EXPLAIN ${sql}`, params)).rows.map((x) => x["QUERY PLAN"]).join("\n"));
          } finally {
            await c.query("ROLLBACK").catch(() => {});
            c.release();
          }
        }
        return pool.query(sql, params);
      },
    };
    const taken = await brandCheck(searched.rowId, "Springfield", "100 Main St, Springfield, IL 62701", explaining);
    const ownRow = await brandCheck(harbor.rowId, "Springfield", "100 Main St, Springfield, IL 62701");
    const samePlace = await brandCheck(searched.rowId, "Peoria", "1 Oak Ave, Peoria, IL 61602");
    check("an address another company row in another city already wrote to the General table, not finished yet: rejected as a brand or head-office address; the row that wrote it, and a row in the same city, keep it",
      taken.value?.verdict === "rejected" && taken.value?.why === `${brand} is already the general email of a company in Peoria, IL: a brand or head-office address` &&
        ownRow.value?.verdict === "email" && samePlace.value?.verdict === "email",
      JSON.stringify({ taken: taken.value, ownRow: ownRow.value?.verdict, samePlace: samePlace.value?.verdict }));
    check("... its lookup of those rows goes through 122's trigram index on enrich_rows.search_text, never a scan of enrich_rows or enrich_cells",
      plans.length === 1 && /enrich_rows_search_trgm/.test(plans[0]) && !/Seq Scan on enrich_(rows|cells)/.test(plans[0]),
      plans[0]);
  } finally {
    setFacebookDeps({});
    if (made.length) await pool.query(`DELETE FROM enrich_rows WHERE id = ANY($1::bigint[])`, [made]);
  }
}

async function realWorker() {
  const others = await one(
    `SELECT count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id
      WHERE r.run_status IN ('queued', 'running') AND NOT starts_with(t.client_tag, $1)`,
    [PREFIX]
  );
  const pulls = await one(
    `SELECT (SELECT count(*) FROM aiark_runs WHERE status IN ('queued', 'running'))::int
          + (SELECT count(*) FROM aiark_company_runs WHERE status IN ('queued', 'running'))::int AS n`
  );
  if (others.n || pulls.n) {
    check("no other queued rows or pulls (the worker would work them too)", false, `${others.n} rows, ${pulls.n} pulls`);
    return;
  }
  await addClient(W, { places: [IL("Springfield")] });
  resetClientChecks();
  pipelineTables[W] = (await ensureTemplateTable(pool, W)).tables;
  const tW = pipelineTables[W].companies;
  const inside = await addRow(tW, company("w1", "Lakeshore Clinic W1"), W);
  const outside = await addRow(tW, company("w2", "Lakeshore Clinic W2", { hq: BISMARCK }), W);
  // Only W's rows may be worked: the other test tables are paused meanwhile.
  await pool.query(`UPDATE enrich_tables SET is_paused = true WHERE starts_with(client_tag, $1) AND NOT (id = ANY($2::uuid[]))`, [PREFIX, Object.values(pipelineTables[W])]);
  const env = { ...process.env, ENRICH_ONCE: "1", ENRICH_POLL_MS: "200", ENRICH_WORKER_ID: WORKER_ID };
  for (const k of PAID_KEYS) delete env[k];
  // The new-client sweep (2026-12-16) is on while its row is missing, so a draining worker must never run it here:
  // the suites share the local database's pipeline lists.
  const listsState = () => one(
    `SELECT (SELECT count(*)::int FROM enrich_settings WHERE key = 'new_client_lists') AS rows,
            (SELECT jsonb_object_agg(key, updated_at::text) FROM enrich_settings
              WHERE key IN ('company_pipeline', 'people_pipeline', 'personalisation', 'promotion', 'clay_search')) AS at`
  );
  const listsBefore = await listsState();
  const worker = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(WORKER_PRELOAD)}`, fileURLToPath(new URL("./enrich-worker.mjs", import.meta.url))], {
    env, encoding: "utf8", timeout: 180_000,
  });
  await pool.query(`UPDATE enrich_tables SET is_paused = false WHERE starts_with(client_tag, $1)`, [PREFIX]);
  check("the worker drained its queue and exited", worker.status === 0, (worker.stderr || worker.stdout || String(worker.error ?? "")).slice(-400));
  const st = Object.fromEntries((await all(`SELECT id, run_status FROM enrich_rows WHERE table_id = $1`, [tW])).map((r) => [Number(r.id), r.run_status]));
  const inS = await summaryOf(inside);
  const outS = await summaryOf(outside);
  check("a row with paid steps waits for the keys, and the tab says so", st[inside] === "waiting" && inS?.outcome === "Waiting for a key" && inS.listed === false, JSON.stringify({ st: st[inside], outcome: inS?.outcome }));
  check("a row outside the area finishes free, summarised and not listed", st[outside] === "done" && outS?.outcome === "Outside the client's area" && outS.listed === false);
  const beat = await one(`SELECT info FROM enrich_worker_state WHERE id = $1`, [WORKER_ID]);
  check("its heartbeat offers company pulls, pulls in parts and the pipeline's originals, and says which keys are missing",
    beat?.info?.capabilities?.includes("company_runs") && beat.info.capabilities.includes("company_parts") && beat.info.capabilities.includes("pipeline_v2") &&
      beat.info.keys?.ENRICH_REOON_API_KEY === false && "reoon" in beat.info &&
      beat.info.aiark?.company_slices === 0 && beat.info.optional_keys?.FINDYMAIL_API_KEY === false && typeof beat.info.originals?.default?.total === "number" && typeof beat.info.spend_today?.reoon_checks === "number",
    JSON.stringify(beat?.info ?? null).slice(0, 400));
  check("... and the Facebook steps (C8): facebook_emails in its capabilities, no AnyAPI key held, AnyAPI's calls and dollars in spend_today, no pause",
    beat?.info?.capabilities?.includes("facebook_emails") && beat.info.keys?.ANYAPI_API_KEY === false && beat.info.optional_keys?.ANYAPI_API_KEY === false &&
      typeof beat.info.spend_today?.anyapi_calls === "number" && typeof beat.info.spend_today?.anyapi_usd === "number" && beat.info.anyapi?.paused === null,
    JSON.stringify({ caps: beat?.info?.capabilities, keys: beat?.info?.keys, anyapi: beat?.info?.anyapi }));
  const listsAfter = await listsState();
  check("a draining worker (ENRICH_ONCE) never sweeps the new client lists: no setting row made, no list changed; its heartbeat lists new_client_lists with no sweep",
    listsAfter.rows === listsBefore.rows && JSON.stringify(listsAfter.at) === JSON.stringify(listsBefore.at) &&
      beat?.info?.capabilities?.includes("new_client_lists") && beat.info.new_client_lists?.last_look === null,
    JSON.stringify({ listsBefore, listsAfter, sweep: beat?.info?.new_client_lists ?? null }));
}

// ── D. The tab's data ───────────────────────────────────────────────────────

const I = tag("I"); // 2,500 listed companies, for paging

async function partD(routes, c) {
  const { runs, list, rows: rowsRoute } = routes;
  const { tG, rows, s1Found, SETTINGS } = c;

  section("D1. The projection");
  const counts = await one(
    `SELECT (SELECT count(*)::int FROM enrich_companies WHERE table_id = $1) AS projected,
            (SELECT count(*)::int FROM enrich_rows WHERE table_id = $1 AND run_status IN ('done', 'waiting', 'error')) AS finished,
            (SELECT count(*)::int FROM enrich_companies WHERE table_id = $1 AND listed AND NOT (outcome = ANY($2::text[]))) AS wrongly_listed,
            (SELECT count(*)::int FROM enrich_companies WHERE table_id = $1 AND NOT listed AND outcome = ANY($2::text[])) AS wrongly_hidden`,
    [tG, LISTED_OUTCOMES_V2]
  );
  check("one summary per finished template row", counts.projected === counts.finished && counts.projected >= 15, JSON.stringify(counts));
  check("listed only with a listing outcome (General and people emails, Has a general email, Has people emails, Already in the database)", counts.wrongly_listed === 0 && counts.wrongly_hidden === 0);
  const s1Now = await summaryOf(rows.s1.rowId);
  check("found_at is set once: working the row again keeps it", s1Now.listed && new Date(s1Now.found_at).getTime() === new Date(s1Found).getTime());
  check("the listing key is as before, domain|STATE|cityKey(city): listingKeyOf, which the projection now calls (C6/C7 key their own way)",
    Boolean(s1Now.company_key) && s1Now.company_key === listingKeyOf({ domain: s1Now.domain, state: s1Now.state, city: s1Now.city }) &&
      s1Now.company_key === `${s1Now.domain}|${String(s1Now.state).toUpperCase()}|${cityKey(s1Now.city)}`, s1Now.company_key);
  const twin = { ...company("s1", "Harborview Dental S1"), id: `cptest-${RUN}-twin` }; // a different AI Ark id, the same company and office
  const twinRow = await addRow(tG, twin, G);
  const t = await work(twinRow, { settings: SETTINGS });
  const followers = await drainTag(G, { settings: SETTINGS });
  const ts = await summaryOf(twinRow);
  const tp = paidOf(t, followers);
  check("the same domain and office are listed once: the second is Listed under another row, and cost nothing",
    ts.outcome === "Listed under another row" && !ts.listed && tp.openai === 0 && tp.reoon === 0, JSON.stringify({ outcome: ts.outcome, paid: tp }));

  section("D1b. When each listed company's general email was last searched (C7's record, migration 164): a separate read per page");
  const pageG = await call(list.GET, { query: { tag: G, size: "200" } });
  const byId = new Map((pageG.body?.rows ?? []).map((r) => [r.row_id, r]));
  const s1Entry = await one(
    `SELECT searched_at FROM enrich_search_ledger WHERE client_tag = $1 AND answers -> 'email_extraction_claygent' ->> 'row_id' = $2`,
    [G, String(rows.s1.rowId)]
  );
  check("a listed company whose general email was searched shows its record's date; one whose inbox the database held shows none",
    pageG.status === 200 && Boolean(s1Entry) && byId.get(rows.s1.rowId)?.general_searched_at === new Date(s1Entry.searched_at).toISOString() &&
      byId.has(rows.s6.rowId) && byId.get(rows.s6.rowId)?.general_searched_at === null,
    JSON.stringify({ s1: byId.get(rows.s1.rowId)?.general_searched_at, s1Entry, s6: byId.get(rows.s6.rowId)?.general_searched_at }));
  const { listCompanies } = await srcModule("lib/companies/server.ts");
  const { resetSearchLedgerCheck } = await srcModule("lib/enrich/search-ledger.ts");
  const hiddenClient = await pool.connect();
  let hidden = null;
  try {
    resetSearchLedgerCheck();
    await hiddenClient.query("BEGIN");
    // As before migration 164: the record's table is not there (renamed inside this transaction, rolled back).
    await hiddenClient.query("ALTER TABLE enrich_search_ledger RENAME TO enrich_search_ledger_cptest_hidden");
    hidden = await listCompanies(hiddenClient, { tag: G, sort: "newest", size: 200, after: null, q: "", state: null, status: null, foundBy: null, hideHeld: false });
  } finally {
    await hiddenClient.query("ROLLBACK").catch(() => {});
    hiddenClient.release();
    resetSearchLedgerCheck();
  }
  check("... with the record's table missing, the page loads with no dates and no error (a cached to_regclass check)",
    (hidden?.rows?.length ?? 0) === byId.size && hidden.rows.every((r) => r.general_searched_at === null), JSON.stringify(hidden?.rows?.length));
  check("... and the tab draws the date under a listed company's general email ('General email searched Dec 1, 2026')",
    /generalSearchedText\(row\.general_searched_at\)/.test(source("src/components/companies/companies-table.tsx")) &&
      generalSearchedText("2026-12-01T10:00:00Z") === "General email searched Dec 1, 2026");

  section("D2. Keyset paging over 2,500 companies");
  await addClient(I, { places: [IL("Springfield")] });
  const tI = (await ensureTemplateTable(pool, I)).id;
  await pool.query(
    `WITH r AS (
       INSERT INTO enrich_rows (table_id, row_key, run_status)
       SELECT $1, 'aiark:cptest-page-' || g, 'done' FROM generate_series(1, 2500) g
       RETURNING id, substring(row_key FROM 'cptest-page-([0-9]+)')::int AS n)
     INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, city, state, general_email, email_status, held,
                                   found_by, email_kind, outcome, listed, company_key, search_text, found_at)
     SELECT r.id, $1, $2, 'AI Ark',
            CASE WHEN r.n % 50 = 0 THEN NULL ELSE (ARRAY['Maple', 'birch', 'Cedar', 'oak', 'Aspen'])[1 + r.n % 5] || ' Company ' || (r.n % 400) END,
            'page' || r.n || '.' || $3, 'Town' || (r.n % 7), (ARRAY['IL', 'NY', 'OH', 'TX'])[1 + r.n % 4],
            'info@page' || r.n || '.' || $3,
            CASE WHEN r.n % 7 = 0 THEN NULL WHEN r.n % 3 = 0 THEN 'catch_all' ELSE 'valid' END,
            r.n % 7 = 0,
            CASE WHEN r.n % 7 = 0 THEN 'database' ELSE (ARRAY['aiark', 'search_1', 'search_2'])[1 + r.n % 3] END,
            'general',
            CASE WHEN r.n % 7 = 0 THEN 'Already in the database' ELSE 'Has a general email' END,
            true,
            'page' || r.n || '.' || $3 || '|IL|town',
            lower(coalesce((ARRAY['Maple', 'birch', 'Cedar', 'oak', 'Aspen'])[1 + r.n % 5], '') || ' page' || r.n || ' info@page' || r.n),
            timestamptz '2026-11-01 00:00:00+00' + (r.n / 3) * interval '1 microsecond'
       FROM r`,
    [tI, I, TEST_HOST]
  );
  const filters = [{}, { state: "IL" }, { status: "valid" }, { found: "search_1" }, { hideHeld: "1" }, { q: "maple" }, { state: "NY", status: "catch_all", hideHeld: "1" }];
  const expected = async (f, sort) => {
    const where = ["client_tag = $1", "listed"];
    const params = [I];
    const add = (sql, v) => {
      params.push(v);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (f.state) add("state = ?", f.state);
    if (f.status) add("email_status = ?", f.status);
    if (f.found) add("found_by = ?", f.found);
    if (f.hideHeld) where.push("NOT held");
    if (f.q) add("search_text LIKE ?", `%${f.q}%`);
    const by = sort === "name" ? "lower(company), row_id" : "found_at DESC, row_id DESC";
    return (await all(`SELECT row_id FROM enrich_companies WHERE ${where.join(" AND ")} ORDER BY ${by}`, params)).map((r) => Number(r.row_id));
  };
  const pageAll = async (query) => {
    const ids = [];
    let after = null;
    let firstStates = null;
    for (let i = 0; i < 400; i++) {
      const res = await call(list.GET, { query: { tag: I, ...query, ...(after ? { after } : {}) } });
      if (res.status !== 200) throw new Error(`the list answered ${res.status}: ${JSON.stringify(res.body)}`);
      if (i === 0) firstStates = res.body.states ?? null;
      ids.push(...res.body.rows.map((r) => r.row_id));
      if (!res.body.next) return { ids, firstStates };
      after = res.body.next;
    }
    throw new Error("too many pages");
  };
  let combos = 0;
  let wrong = [];
  for (const sort of ["newest", "name"]) {
    for (const size of ["50", "100", "200"]) {
      const want = await expected({}, sort);
      const got = await pageAll({ sort, size });
      combos++;
      if (JSON.stringify(got.ids) !== JSON.stringify(want)) wrong.push(`${sort}/${size}: ${got.ids.length} of ${want.length}`);
      if (size === "50" && !(got.firstStates?.length === 4)) wrong.push(`${sort}: states on the first page`);
    }
    for (const f of filters.slice(1)) {
      const want = await expected(f, sort);
      const got = await pageAll({ sort, size: "50", ...f });
      combos++;
      if (JSON.stringify(got.ids) !== JSON.stringify(want)) wrong.push(`${sort} ${JSON.stringify(f)}: ${got.ids.length} of ${want.length}`);
    }
  }
  check(`every row exactly once, in order, for both sorts, every filter and each page size (${combos} walks)`, wrong.length === 0, wrong.slice(0, 4).join("; "));
  const wrongSort = await call(list.GET, { query: { tag: I, sort: "name", after: Buffer.from(JSON.stringify(["t", "2026-11-01T00:00:00.000000Z", 5])).toString("base64url") } });
  check("a cursor from the other order is refused (400)", wrongSort.status === 400);
  const listSql = /export async function listCompanies[\s\S]*?\n}\n/.exec(source("src/lib/companies/server.ts"))?.[0] ?? "";
  check("the list's SQL has no OFFSET", listSql.length > 0 && !/\bOFFSET\b/i.test(listSql));

  section("D3. The counts");
  const got = await call(runs.GET, { query: { tag: G } });
  const outcomes = Object.fromEntries((await all(`SELECT outcome, count(*)::int AS n FROM enrich_companies WHERE client_tag = $1 GROUP BY 1`, [G])).map((r) => [r.outcome, r.n]));
  const byStatus = Object.fromEntries((await all(`SELECT run_status, count(*)::int AS n FROM enrich_rows WHERE table_id = $1 GROUP BY 1`, [tG])).map((r) => [r.run_status, r.n]));
  // Listed companies by what each shows (disjoint): a new general and a new person email, one of them, or only held ones.
  const listed = await one(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE general_emails > 0 AND NOT held AND people_emails > 0)::int AS both,
            count(*) FILTER (WHERE general_emails > 0 AND NOT held AND people_emails = 0)::int AS general,
            count(*) FILTER (WHERE NOT (general_emails > 0 AND NOT held) AND people_emails > 0)::int AS people,
            count(*) FILTER (WHERE NOT (general_emails > 0 AND NOT held) AND people_emails = 0)::int AS held
       FROM enrich_companies WHERE client_tag = $1 AND listed`,
    [G]
  );
  const k = got.body?.counts;
  check("the counts by outcome match the rows", got.status === 200 && sorted(k?.outcomes) === sorted(outcomes), `${sorted(k?.outcomes)} vs ${sorted(outcomes)}`);
  check("... and the listed ones by what they show, and the rows by status",
    k?.listed.total === listed.total && k.listed.both === listed.both && k.listed.general === listed.general && k.listed.people === listed.people &&
      k.listed.held === listed.held && k.listed.both + k.listed.general + k.listed.people + k.listed.held === k.listed.total &&
      sorted(k.rows) === sorted(byStatus) && k.tableId === tG,
    JSON.stringify({ got: k?.listed, want: listed }));

  section("D3b. The duplicate chip (C6, migration 164): its words, its hover and its link to the rows in the Clay section");
  // The counts strip's chips (NOT_LISTED in the tab's component), read from its source: plain object literals.
  const tableSrc = source("src/components/companies/companies-table.tsx");
  const chipsText = /const NOT_LISTED: [^\n]*= \[([\s\S]*?)\n\];/.exec(tableSrc)?.[1] ?? "";
  let chips = [];
  try {
    chips = new Function(`return [${chipsText}];`)();
  } catch {
    chips = [];
  }
  const dupChip = chips.find((x) => x.outcome === DUPLICATE_ROW_OUTCOME);
  const at = (o) => chips.findIndex((x) => x.outcome === o);
  check("the chip 'Duplicate (same name, town and street or website)', with the street rule's hover (option B with the website refinement: streets " +
    "joined by a website of their own, one company, and the rows with no street a company of their own beside two or more; the no-name and no-place " +
    "forms named), for the outcome 'Duplicate of another row'",
    dupChip?.label === "Duplicate (same name, town and street or website)" &&
      dupChip.title === "Another row of this client is the same company: the same name, city and state at the same street, or at streets that share the " +
        "same website of its own (a row with no street counts with the name's one company there, its streets each with a row that passes the client's " +
        "rules; with no such company, or two or more, the rows with no street are a company of their own; with no name, the same website, city and " +
        "state; with no city or state, the same name and website). It makes no paid step. Opens these rows in the Clay section.",
    JSON.stringify(dupChip));
  check("... linked, like the template's own outcomes, to the Clay section's rows whose Outcome cell reads it (no row status, no noLink)",
    dupChip && !dupChip.noLink && !dupChip.status &&
      tableSrc.includes(`href: o.noLink ? null : clayHref(t, o.status ? { status: o.status } : { f: cellIs("company_outcome", o.outcome) })`) &&
      tableSrc.includes("title={o.title ?? (o.href ? undefined"), JSON.stringify(dupChip));
  check("... in the Outcome's order: after the client's rules and the never-contact list, before the held inbox",
    at(DUPLICATE_ROW_OUTCOME) === at("On the never-contact list") + 1 && at("General inbox already in the database") === at(DUPLICATE_ROW_OUTCOME) + 1 &&
      COMPANY_OUTCOMES.indexOf(DUPLICATE_ROW_OUTCOME) === COMPANY_OUTCOMES.indexOf("On the never-contact list") + 1, JSON.stringify(chips.map((x) => x.outcome)));
  const searchedChip = chips.find((x) => x.outcome === SEARCHED_BEFORE_OUTCOME);
  check("C7's chip 'Searched before, nothing found': linked to the rows whose Outcome reads it, with its hover, after 'No working website' (the Outcome's order)",
    searchedChip?.label === SEARCHED_BEFORE_OUTCOME && !searchedChip.noLink && !searchedChip.status &&
      /^Its general email was searched recently with nothing found .*The date it can be searched again is in its cell\./.test(searchedChip.title ?? "") &&
      at(SEARCHED_BEFORE_OUTCOME) === at("No working website") + 1 && at("No general email found") === at(SEARCHED_BEFORE_OUTCOME) + 1 &&
      COMPANY_OUTCOMES.indexOf(SEARCHED_BEFORE_OUTCOME) === COMPANY_OUTCOMES.indexOf("No working website") + 1, JSON.stringify(searchedChip));

  section("D3c. The Facebook chips (C8), 'Found by Facebook page' and the found-by filter");
  const fbChips = [FACEBOOK_OUTCOMES.sent, FACEBOOK_OUTCOMES.rejected, FACEBOOK_OUTCOMES.no_email, FACEBOOK_OUTCOMES.no_page].map((o) => chips.find((x) => x.outcome === o));
  check("four chips right after 'Emails being checked', in the Outcome's order, each linked to its rows and with its hover",
    fbChips.every((x, i) => x && at(x.outcome) === at("General emails sent to checks") + 1 + i && !x.noLink && !x.status && /Opens these rows in the Clay section\.$/.test(x.title ?? "")) &&
      fbChips[0].label === "Facebook email being checked" && at("No working website") === at(FACEBOOK_OUTCOMES.no_page) + 1 &&
      COMPANY_OUTCOMES.indexOf(FACEBOOK_OUTCOMES.sent) === COMPANY_OUTCOMES.indexOf("General emails sent to checks") + 1,
    JSON.stringify(fbChips));
  const fbCounts = await call(runs.GET, { query: { tag: FBC } });
  const fbOutcomes = fbCounts.body?.counts?.outcomes ?? {};
  check("the Facebook client's counts: its rows by those outcomes, and its listed companies",
    fbCounts.status === 200 && fbOutcomes[FACEBOOK_OUTCOMES.rejected] >= 1 && fbOutcomes[FACEBOOK_OUTCOMES.no_email] >= 1 && fbOutcomes[FACEBOOK_OUTCOMES.no_page] >= 1 &&
      fbCounts.body.counts.listed.general >= 2,
    JSON.stringify(fbOutcomes));
  check("'Found by Facebook page' and Facebook page in the found-by filter",
    /facebook: "Facebook page",/.test(tableSrc) && /const FOUND_FILTER: FoundBy\[\] = \[[^\]]*"facebook"\]/.test(tableSrc) && tableSrc.includes("Found by {FOUND_LABEL[row.found_by] ?? row.found_by}"));
  const byFacebook = await call(list.GET, { query: { tag: FBC, found: "facebook", size: "50" } });
  const fbNames = (byFacebook.body?.rows ?? []).map((r) => r.company).sort();
  check("... the list filtered by found by facebook: the Facebook client's listed companies (the listing's, the searched one's and the lead's, held), each found by facebook",
    byFacebook.status === 200 && same(fbNames, ["Zqxfb Lead Dental", "Zqxfb Listing Cleaners", "Zqxfb Shine Cleaning"]) &&
      byFacebook.body.rows.every((r) => r.found_by === "facebook" && r.general_email),
    JSON.stringify(byFacebook.body?.rows?.map((r) => [r.company, r.found_by]) ?? byFacebook.body));

  section("D4. Deletes");
  const victim = rows.s14.rowId;
  T.role = "admin";
  const del = await call(rowsRoute.DELETE, { body: { table: tG, ids: [victim] } });
  T.role = "manager";
  const after = await call(runs.GET, { query: { tag: G } });
  check("deleting a row in the Clay section takes it off the tab", del.status === 200 && del.body.deleted === 1 && !(await summaryOf(victim)) && after.body.counts.listed.total === listed.total - 1);

  section("D5. Nothing reaches the lead database");
  const leadCount = await one(`SELECT count(*)::int AS n FROM leads`);
  const pushCount = await one(`SELECT count(*)::int AS n FROM push_items`);
  check("leads and push_items: only the test's own made-up leads were added", leadCount.n === baseline.leads + created.leads && pushCount.n === baseline.push, JSON.stringify({ leads: leadCount.n, base: baseline.leads, ours: created.leads, push: pushCount.n }));
  const toAdd = await pullsToAdd(pool, 200);
  const companyRuns = new Set((await all(`SELECT id FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id));
  check("pullsToAdd() never returns a company pull", toAdd.every((r) => !companyRuns.has(r.id) && !String(r.client_tag).startsWith(PREFIX)));
  const writers = [
    "src/app/api/companies/setup/route.ts", "src/app/api/companies/count/route.ts", "src/app/api/companies/runs/route.ts",
    "src/app/api/companies/runs/cancel/route.ts", "src/app/api/companies/list/route.ts", "src/app/api/companies/settings/route.ts",
    "src/lib/companies/server.ts", "scripts/lib/aiark/company-runs.mjs", "scripts/lib/aiark/company-filters.mjs",
    "scripts/lib/enrich/company-actions.mjs", "scripts/lib/enrich/company-template.mjs", "scripts/lib/enrich/project-company.mjs",
    "scripts/lib/enrich/company-template-v2.mjs", "scripts/lib/enrich/inbox-template.mjs", "scripts/lib/enrich/people-template.mjs",
    "scripts/lib/enrich/templates.mjs", "scripts/lib/enrich/compile-original.mjs", "scripts/lib/enrich/pipeline-actions.mjs",
    "scripts/lib/enrich/email-vendors.mjs", "scripts/lib/enrich/project-contacts.mjs", "scripts/lib/enrich/seed-originals.mjs",
    "scripts/lib/enrich/spend.mjs", "scripts/enrich-seed-originals.mjs",
  ].filter((f) => /\b(INSERT INTO|UPDATE|DELETE FROM)\s+leads\b|from\(["']leads["']\)/i.test(source(f)));
  check("no new route or module writes leads", writers.length === 0, writers.join(", "));
}

// ── E. Shared code ──────────────────────────────────────────────────────────

const J = tag("J"); // a hand-seeded Companies table beside a template table

async function partE(routes, c) {
  const { rows: rowsRoute, tables, settings } = routes;
  const { tG } = c;
  await addClient(J, { places: [IL("Springfield")] });
  const { rows: [hand] } = await pool.query(`INSERT INTO enrich_tables (client_tag, kind, name) VALUES ($1, 'companies', 'Companies (hand-seeded test)') RETURNING id`, [J]);
  await pool.query(`INSERT INTO enrich_columns (table_id, key, name, position, kind) VALUES ($1, 'company', 'Company', 1, 'input'), ($1, 'place_id', 'Place id', 2, 'input')`, [hand.id]);
  const tJ = (await ensureTemplateTable(pool, J)).id;

  // E1 (the shared-key Maps intake) is gone: migration 129's per-client URLs put Maps places in the
  // Companies (pipeline) table, and scripts/test-inbound.mjs checks them.
  const gRows = await rowsIn(tG);

  section("E2. CSV imports");
  const csv = (table) => call(rowsRoute.POST, { body: { table, label: "test.csv", rows: [{ inputs: { company: "CSV Test Dental" }, reference: "1" }] } });
  const refused = await csv(tG);
  check("a CSV into a template table is refused (409)", refused.status === 409 && (await rowsIn(tG)) === gRows);
  check("... and still taken by a hand-seeded table", (await csv(hand.id)).status === 200 && (await rowsIn(hand.id)) === 1);

  section("E3. The Clay section's table list");
  const listed = await call(tables.GET);
  const ours = (listed.body?.tables ?? []).filter((x) => x.client_tag === J);
  check("the client's Companies template table comes before its hand-seeded one, then its People and General tables, each once",
    listed.status === 200 && ours.length === 4 && ours[0].id === tJ && ours[0].template === "companies_v2" && ours[1].id === hand.id && ours[1].template === null &&
      ours[2].template === "people_v1" && ours[3].template === "inboxes_v1" && (listed.body.tables ?? []).filter((x) => x.id === tG).length === 1,
    JSON.stringify(ours.map((x) => x.template)));

  section("E4. The settings route");
  T.role = "manager";
  check("managers can't read the settings (403)", (await call(settings.GET)).status === 403);
  T.role = "admin";
  // 164's three settings, set as an admin would set them in SQL: the sheet shows them read-only and never sends them.
  await pool.query(`UPDATE enrich_settings SET value = value || $1::jsonb WHERE key = 'company_pipeline'`,
    [JSON.stringify({ duplicates: { enabled: true, tags: [J] }, general_search_days: 45, bulk_write_limit_gib: 77 })]);
  const now = await call(settings.GET);
  // The sheet's own body: what the settings route answered, in the shape the sheet sends back (phases 2 and 3).
  const { settingsInputOf } = await srcModule("lib/companies/server.ts");
  const input = settingsInputOf(now.body.value);
  const cpView = now.body.value?.company_pipeline ?? {};
  check("the settings route gives 164's settings as the worker reads them: the duplicate check and its clients, the days, the bulk write limit",
    cpView.duplicates?.enabled === true && JSON.stringify(cpView.duplicates?.tags) === JSON.stringify([J]) && cpView.general_search_days === 45 &&
      cpView.bulk_write_limit_gib === 77, JSON.stringify(cpView));
  const sentences = companyRecordSentences(cpView);
  check("... and the sheet says them, read-only, after the memory days",
    sentences.length === 3 && sentences[0].endsWith(`Now: on for 1 client: ${J}.`) && /not searched again for 45 days after a search/.test(sentences[1]) &&
      /take 77 GiB or more/.test(sentences[2]), JSON.stringify(sentences));
  check("the sheet's body never carries them", ["duplicates", "general_search_days", "bulk_write_limit_gib"].every((k) => !(k in input.company_pipeline)));
  const edit = (f = () => {}) => {
    const x = structuredClone(input);
    f(x);
    return { version: now.body.version, ...x };
  };
  check("a bad model id is refused (400)", (await call(settings.PUT, { body: edit((x) => { x.models.companys_website = { model: "GPT 4!", reasoning_effort: null, max_searches: 2 }; }) })).status === 400);
  const saved = await call(settings.PUT, { body: edit((x) => { x.company_pipeline.enabled = true; x.company_pipeline.max_pull_size = 500; }) });
  const stored = await all(`SELECT key, value FROM enrich_settings ORDER BY key`);
  const read = settingsFrom(stored);
  const cp = stored.find((r) => r.key === "company_pipeline")?.value;
  const models = stored.find((r) => r.key === "models")?.value;
  check("a save keeps what the sheet doesn't edit (memory_days, fit_score)", saved.status === 200 && cp?.memory_days?.website === 365 && "fit_score" in models && T.audits.some((x) => x.action === "enrich_settings"), JSON.stringify({ status: saved.status, cp }));
  check("... and 164's settings as stored (the duplicate check, the days, the bulk write limit)",
    cp?.duplicates?.enabled === true && JSON.stringify(cp?.duplicates?.tags) === JSON.stringify([J]) && cp?.general_search_days === 45 && cp?.bulk_write_limit_gib === 77 &&
      read.company_pipeline.general_search_days === 45 && read.flagOn("company_duplicates", J) && !read.flagOn("company_duplicates", G), JSON.stringify(cp));
  check("... and the worker reads what was saved", read.company_pipeline.max_pull_size === 500 && read.company_pipeline.enabled === true);
  check("a save over a newer version is refused (409)", (await call(settings.PUT, { body: edit() })).status === 409);

  // C8: the Facebook emails switch (no row until its first save) and AnyAPI's calls a day, from the sheet.
  const fb0 = await call(settings.GET);
  const fbIn = settingsInputOf(fb0.body.value);
  check("the route gives the Facebook switch (off, no client) and AnyAPI's calls a day (0 until set), and the sheet sends both back",
    fb0.body.value?.facebook_emails?.enabled === false && JSON.stringify(fb0.body.value.facebook_emails.tags) === "[]" && fb0.body.value.spend_caps.vendor_calls_per_day.anyapi === 0 &&
      JSON.stringify(fbIn.facebook_emails) === JSON.stringify({ enabled: false, tags: [] }) && fbIn.spend_caps.vendor_calls_per_day?.anyapi === 0,
    JSON.stringify({ fb: fb0.body.value?.facebook_emails, caps: fb0.body.value?.spend_caps?.vendor_calls_per_day }));

  // Migration 167 on this database (the suite runs with it applied): enrich_companies' found-by check set to the
  // states a cut-off run leaves (its VALIDATE never ran: not validated), then 167 run as the file is
  // (scripts/fixtures/migration-167.mjs), ending with 167's check validated, as before.
  await fbFoundByChecks(settings, fb0, fbIn);
  T.audits.length = 0;
  const fbSaved = await call(settings.PUT, {
    body: { version: fb0.body.version, ...fbIn, facebook_emails: { enabled: true, tags: [J.toLowerCase()] },
      spend_caps: { ...fbIn.spend_caps, vendor_calls_per_day: { ...fbIn.spend_caps.vendor_calls_per_day, anyapi: 7 } } },
  });
  const fbRow = await one(`SELECT value FROM enrich_settings WHERE key = 'facebook_emails'`);
  const fbRead = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  const wantFb = ["Facebook emails off to on", `Facebook emails' clients no client to ${J}`, "AnyAPI calls a day 0 to 7"];
  check("a save switching it on for a client with a cap: 200, each change listed and in the audit log, the row made, and the worker reads it",
    fbSaved.status === 200 && wantFb.every((c) => fbSaved.body.changes.includes(c)) && T.audits.some((a) => a.action === "enrich_settings" && wantFb.every((c) => a.details.includes(c))) &&
      fbRow?.value?.enabled === true && JSON.stringify(fbRow.value.tags) === JSON.stringify([J]) && fbRead.spend_caps.vendor_calls_per_day.anyapi === 7 &&
      fbRead.flagOn("facebook_emails", J) && !fbRead.flagOn("facebook_emails", G),
    JSON.stringify(fbSaved.body.changes ?? fbSaved.body));
  // 167 not applied (125's check, not validated) while the switch is on: a client added is refused; a client taken
  // off is not. 167 is run again after, to its validated check.
  await setFoundByCheck(FOUND_BY_125);
  try {
    const on = await call(settings.GET);
    const onIn = settingsInputOf(on.body.value);
    const added = await call(settings.PUT, { body: { version: on.body.version, ...onIn, facebook_emails: { enabled: true, tags: [J, G] } } });
    const unchanged = (await call(settings.GET)).body.version === on.body.version;
    const takenOff = await call(settings.PUT, { body: { version: on.body.version, ...onIn, facebook_emails: { enabled: true, tags: [] } } });
    check("... 167 not applied: a save adding a client is refused (400, naming migration 167), nothing written; a save taking the client off is not",
      added.status === 400 && /migration 167/.test(added.body?.error ?? "") && unchanged &&
        takenOff.status === 200 && takenOff.body.changes.includes(`Facebook emails' clients ${J} to no client`),
      JSON.stringify({ added: added.body, takenOff: takenOff.body?.changes ?? takenOff.body }));
  } finally {
    await run167();
  }
  check("... and 167 is applied again (validated)", (await status167(pool)).applied === true, JSON.stringify(await status167(pool)));
  const fb1 = await call(settings.GET);
  const fbAgain = await call(settings.PUT, { body: { version: fb1.body.version, ...settingsInputOf(fb1.body.value) } });
  check("... a save that leaves them alone writes nothing", fbAgain.status === 200 && fbAgain.body.changes.length === 0, JSON.stringify(fbAgain.body.changes));
  T.role = "manager";
}

/** 125's found-by values, and the check as 167 rebuilds it from them with 'facebook'. */
const FOUND_BY_125 = ["database", "aiark", "search_1", "search_2", "claygent_1", "claygent_2"];

/** enrich_companies' found-by check set to these values, not validated (the state a run cut off before its VALIDATE leaves). */
async function setFoundByCheck(values) {
  await pool.query(`ALTER TABLE enrich_companies DROP CONSTRAINT IF EXISTS enrich_companies_found_by_check`);
  await pool.query(
    `ALTER TABLE enrich_companies ADD CONSTRAINT enrich_companies_found_by_check CHECK (found_by IN (${values.map((v) => `'${v}'`).join(", ")})) NOT VALID`
  );
}

/** Migration 167 run as the file is (scripts/fixtures/migration-167.mjs apply167), on a connection of its own: its error, or null. */
async function run167() {
  const c = await pool.connect();
  try {
    await apply167(c);
    return null;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    return /** @type {Error} */ (e);
  } finally {
    c.release();
  }
}

/**
 * E4 (C8): the switch refused while 167 is not applied (F2), and 167 run again from the states a cut-off run leaves
 * (F1): after a back-out stopped before its VALIDATE (125's check, not validated) and after 167's own VALIDATE was cut
 * off (167's, not validated) it completes; a check of any other shape still stops it, with nothing changed. Ends with
 * 167 applied and validated, whatever happens.
 */
async function fbFoundByChecks(settings, fb0, fbIn) {
  const { settingsInputOf } = await srcModule("lib/companies/server.ts");
  try {
    await setFoundByCheck(FOUND_BY_125);
    const notApplied = await status167(pool);
    const refused = await call(settings.PUT, { body: { version: fb0.body.version, ...fbIn, facebook_emails: { enabled: true, tags: [J] } } });
    const after = await call(settings.GET);
    check("167 not applied: a save switching Facebook emails on is refused (400, naming migration 167), and nothing is written",
      refused.status === 400 && /^Facebook emails need migration 167 /.test(refused.body?.error ?? "") && after.body.version === fb0.body.version &&
        JSON.stringify(settingsInputOf(after.body.value).facebook_emails) === JSON.stringify({ enabled: false, tags: [] }),
      JSON.stringify(refused.body));
    const fromBackOut = await run167();
    const afterBackOut = await status167(pool);
    check("167 run again after a back-out cut off before its VALIDATE (125's check, not validated): it completes, 167's check validated",
      notApplied.def === `${CHECK_125} NOT VALID` && notApplied.validated === false && fromBackOut === null && afterBackOut.applied === true,
      JSON.stringify({ notApplied, error: fromBackOut?.message, afterBackOut }));
    await setFoundByCheck([...FOUND_BY_125, "facebook"]);
    const cutOff = await status167(pool);
    const fromCutOff = await run167();
    const afterCutOff = await status167(pool);
    check("167 run again after its own VALIDATE was cut off (167's check, not validated): it completes it, instead of refusing",
      cutOff.def === `${CHECK_167} NOT VALID` && cutOff.validated === false && fromCutOff === null && afterCutOff.applied === true,
      JSON.stringify({ cutOff, error: fromCutOff?.message, afterCutOff }));
    await setFoundByCheck([...FOUND_BY_125, "facebook", "zqxfb_other"]);
    const otherShape = await run167();
    const left = await status167(pool);
    check("... a check of any other shape, not validated, still stops it with nothing changed",
      /is not 125's \(nor 167's\), so nothing was changed/.test(otherShape?.message ?? "") && /'zqxfb_other'::text/.test(left.def ?? "") && left.validated === false,
      JSON.stringify({ error: otherShape?.message, left }));
  } finally {
    await setFoundByCheck([...FOUND_BY_125, "facebook"]);
    await run167();
  }
}

// ── Run ─────────────────────────────────────────────────────────────────────

const baseline = { leads: 0, push: 0, registry: 0 };
let originalSettings = null;
let spendBefore = null;
/** The facebook_emails row before the run (C8; no row: undefined), put back at the end. */
let facebookBefore = null;

async function cleanup() {
  await pool.query(`UPDATE enrich_tables SET is_paused = false WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const runs = (await all(`SELECT id FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM aiark_companies WHERE run_id = ANY($1::uuid[]) OR starts_with(company_id, 'cptest-')`, [runs]);
  await pool.query(`DELETE FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM aiark_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const tables = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tables]);
  // C7 (164) records every client's general email searches; by client tag (no foreign key).
  if ((await one(`SELECT to_regclass('public.enrich_search_ledger') IS NOT NULL AS ok`)).ok) {
    await pool.query(`DELETE FROM enrich_search_ledger WHERE starts_with(client_tag, $1)`, [PREFIX]);
  }
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
  await pool.query(`DELETE FROM email_validations WHERE email LIKE $1`, [`%.${TEST_HOST}`]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%.${TEST_HOST}`]);
  await pool.query(`DELETE FROM bison_leads WHERE instance_url = $1`, [TEST_HOST]);
  await pool.query(`DELETE FROM suppressed_emails WHERE reason = $1 OR email LIKE $2`, [SUPPRESS_REASON, `%.${TEST_HOST}`]);
  await pool.query(`DELETE FROM client_people_filters WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_linkedin_settings WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM enrich_worker_state WHERE id = $1`, [WORKER_ID]);
  await pool.query(`DELETE FROM enrich_originals WHERE starts_with(variant, 'cptest')`);
  if (spendBefore) {
    await pool.query(`DELETE FROM enrich_spend_daily WHERE NOT ((day::text || kind) = ANY($1::text[]))`, [spendBefore.map((r) => `${r.day}${r.kind}`)]);
    for (const r of spendBefore) await pool.query(`UPDATE enrich_spend_daily SET used = $3 WHERE day::text = $1 AND kind = $2`, [r.day, r.kind, r.used]);
  }
  if (originalSettings) {
    for (const r of originalSettings) await pool.query(`UPDATE enrich_settings SET value = $2 WHERE key = $1`, [r.key, JSON.stringify(r.value)]);
  }
  if (facebookBefore) {
    if (facebookBefore.row) await pool.query(`UPDATE enrich_settings SET value = $1 WHERE key = 'facebook_emails'`, [JSON.stringify(facebookBefore.row.value)]);
    else await pool.query(`DELETE FROM enrich_settings WHERE key = 'facebook_emails'`);
  }
  resetAnyApi();
}

const ready = await one(`SELECT to_regclass('public.aiark_company_runs') IS NOT NULL AND to_regclass('public.enrich_originals') IS NOT NULL AS ok`);
if (!ready.ok) {
  console.error("Refusing to run: migrations 124 and 125 are not in this database.");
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
let enrichDb = null;
try {
  await cleanup(); // anything an interrupted run left behind
  originalSettings = await all(`SELECT key, value FROM enrich_settings WHERE key IN ('company_pipeline', 'models', 'people_pipeline', 'personalisation', 'spend_caps') ORDER BY key`);
  facebookBefore = { row: await one(`SELECT value FROM enrich_settings WHERE key = 'facebook_emails'`) };
  spendBefore = await all(`SELECT day::text AS day, kind, used::text AS used FROM enrich_spend_daily`);
  Object.assign(baseline, {
    leads: (await one(`SELECT count(*)::int AS n FROM leads`)).n,
    push: (await one(`SELECT count(*)::int AS n FROM push_items`)).n,
    registry: (await one(`SELECT count(*)::int AS n FROM aiark_companies`)).n,
  });
  GEO = await loadGeo(pool);
  await partA(GEO);
  await listOrderA11(GEO);
  await registryR1();
  enrichDb = await srcModule("lib/enrich/db.ts");
  const routes = {
    setup: await route("companies/setup"),
    count: await route("companies/count"),
    runs: await route("companies/runs"),
    cancel: await route("companies/runs/cancel"),
    list: await route("companies/list"),
    settings: await route("companies/settings"),
    rows: await route("enrich/rows"),
    tables: await route("enrich/tables"),
  };
  await setPipeline(true);
  await partB(routes);
  const c = await partC();
  await partD(routes, c);
  await partE(routes, c);
  check("nothing tried to reach any other address", net.calls.refused === 0, `${net.calls.refused} refused (${[...new Set(net.refusedHosts)].join(", ")})`);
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
            (SELECT count(*)::int FROM aiark_runs WHERE starts_with(client_tag, $1)) AS people_runs,
            (SELECT count(*)::int FROM aiark_companies) - $3 AS registry,
            (SELECT count(*)::int FROM enrich_memory WHERE starts_with(client_tag, $1)) AS memory,
            (SELECT count(*)::int FROM email_validations WHERE email LIKE $2) AS validations,
            (SELECT count(*)::int FROM leads WHERE email LIKE $2) AS leads,
            (SELECT count(*)::int FROM suppressed_emails WHERE email LIKE $2) AS never_contact,
            (SELECT count(*)::int FROM bison_leads WHERE instance_url = $4) AS bison,
            (SELECT count(*)::int FROM enrich_worker_state WHERE id = $5) AS heartbeat,
            (SELECT count(*)::int FROM enrich_search_ledger WHERE starts_with(client_tag, $1)) AS search_record,
            (SELECT count(*)::int FROM enrich_originals WHERE starts_with(variant, 'cptest')) AS originals`,
    [PREFIX, `%.${TEST_HOST}`, baseline.registry, TEST_HOST, WORKER_ID]
  );
  const settingsBack = originalSettings
    ? JSON.stringify(await all(`SELECT key, value FROM enrich_settings WHERE key IN ('company_pipeline', 'models', 'people_pipeline', 'personalisation', 'spend_caps') ORDER BY key`)) === JSON.stringify(originalSettings)
    : true;
  const clean = Object.values(leftover).every((n) => n === 0) && settingsBack;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...leftover, settingsBack })}`}`);
  console.log(`${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await enrichDb?.enrichPool().end().catch(() => {});
  await pool.end();
  process.exit(failed || !clean ? 1 : 0);
}
