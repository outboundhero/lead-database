#!/usr/bin/env node
// Checks for the LinkedIn sources rebuilt on AI Ark (phase 4, migration 128).
// LOCAL DATABASE ONLY. Made-up clients (tags starting LITEST_), made-up places
// and keywords (cities named here are added to the geo reference: inside a
// transaction that is rolled back in part B, committed with geoname ids from
// 9,990,100,000 in part C) and .litest.example addresses; everything is removed
// at the end and every setting is put back as it was. It refuses to run while
// a company pull or people run that is not its own is queued or running.
//
//   LITEST_TMP=<a folder outside the repo> node --env-file=.env.local scripts/test-linkedin.mjs
//
// Stop the enrichment worker first. Migrations 125 to 128 and 162 (city
// aliases, accents; scripts/fixtures/migration-162.mjs applies it) must be in the
// local database. Nothing here reaches a network: AI Ark answers only through the
// demo transport, and fetch is replaced for the whole run and refuses every
// address (the worker spawned once in C9 gets the same rule). The routes run
// through a small TypeScript loader with stand-ins for the session, the audit
// log and the worker's heartbeat (as test-people.mjs).
//
// What it checks:
//   A. no database: the one filter rule (D-P4-1), the settings and switches,
//      the keyword union and the AI Ark limit (D-P4-3), the resolver for a
//      client with and without its own row (D-P4-5), typed places, the
//      request builders, the people sources, the seed file's layout; A9 to
//      A11 the overrides: places narrowed to the sending rules (O2), every
//      keyword checked after the pull (O1), the LinkedIn pick
//   B. against the database, inside transactions that are rolled back:
//      migration 128's objects and access, places checked against the geo
//      reference, a manager's save and its log (first save, 409, 400, kept
//      and removed unplaced values, nothing logged for no change), the seed's
//      writes (never over a person's save, nothing when unchanged), the
//      starter list, the resolver read live
//   C. (Builder L1) LinkedIn company pulls, LinkedIn people runs, the worker,
//      the seed's conversion and dry run on a made-up file, and the guard
//      rails: with linkedin_sources off, the AI Ark tab, company pulls, people
//      runs, pushes and exports behave exactly as before 128
//   R. (Builder L2) the routes and their refusals
//   A6 (2026-12-19): New York City goes out under both its names and its five
//      boroughs' (migration 169) and The Bronx under both its names in LinkedIn
//      company and people searches, included or left out, less the names of
//      the places left out; the excluded places' limit counts every name sent,
//      the places by entry. A9 also narrows with New York City's boroughs: an
//      NYC rule covers an own Brooklyn place, an excluded NYC leaves its
//      boroughs out, an own NYC place under rules listing some boroughs is
//      replaced by them
//   Q. (migration 147) each client's own Clay search lists: AI Ark's industry
//      list and LinkedIn's renames, a search rebuilt from a made-up copy, its
//      lists as AI Ark filters (what can't be sent named), the resolver and the
//      request bodies using them, the seed's writes, a manager's save keeping
//      them, and the Clay lists written alone. Q4 and Q7 (P3, 2026-12-12):
//      LinkedIn's order is the AI Ark searches' one: a save on the AI Ark tab
//      first, the Clay lists second, the standard lists third, with the
//      standard keywords, the competitors list, the client's own keywords and
//      its places in every search whichever lists are used

import pg from "pg";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLEANING_EXCLUDE_COMPANY_TYPES, CLEANING_EXCLUDE_KEYWORDS, CLEANING_EXCLUDE_TITLES, CLEANING_TITLES } from "./lib/aiark/cleaning-filters.mjs";
import { bytes, CLEANING_DEFAULTS, COMPANY_TERMS_BYTES, condensePhrases, EMPTY_PEOPLE_FILTERS, loadGeo } from "./lib/aiark/filters.mjs";
import { buildCompanyRequests, companyFiltersFor, companyHqKeys, companyPlaceKeys, hasWords } from "./lib/aiark/company-filters.mjs";
import { createAiArk } from "./lib/aiark/client.mjs";
import { competitorsFrom, readCompetitors } from "./lib/aiark/competitors.mjs";
import { createDemoTransport, DEMO_TOKEN } from "./lib/aiark/demo.mjs";
import { excludedByAccount, makeCompany, officeInPlace } from "./lib/aiark/demo-companies.mjs";
import { advanceOneCompanyRun, createCompanyRun } from "./lib/aiark/company-runs.mjs";
import { pullsToAdd } from "./lib/aiark/add.mjs";
import { cityKey } from "./lib/aiark/geo.mjs";
import { excludedTitlesFor, peopleSourceInfo, peopleSources } from "./lib/aiark/people-requests.mjs";
import { filtersFor, scopeOf, standardFor } from "./lib/aiark/standard-filters.mjs";
import {
  canonEntry, canonJson, checkPlaces, cleanOwnInput, keywordsFor, linkedinSettingsFor, logFor, narrowPlaces, NOT_SEARCHED, NOT_SEARCHED_EXCLUDED, NOT_SEARCHED_FIX, outsideRules,
  ownOf, ownVersionOf, placeFromText, placeText, readLinkedinRow, readStarter, resolveLinkedin, saveLinkedinSettings, seedClayFilters, seedLinkedinRow, writeStarter,
} from "./lib/aiark/linkedin-settings.mjs";
import { bandsFrom, clayFiltersFrom, clayFiltersOf, findClaySearch, rebuildClaySearch } from "./lib/aiark/clay-lists.mjs";
import { AIARK_INDUSTRIES, aiarkIndustry, LINKEDIN_RENAMES } from "./lib/aiark/industries.mjs";
import {
  EXCLUDE_PLACES_BYTES, LINKEDIN_LABELS, linkedinCompanyRequests, linkedinPeopleRequests, linkedinRunFilters, linkedinTargeting, titlesByRole,
} from "./lib/aiark/linkedin-requests.mjs";
import { AREA_PICK_ORDER, bringCompanyIn, linkedinCompanyFor, pickArea, smallCompanyOwner } from "./lib/aiark/linkedin-people.mjs";
import { applyClayFilters, buildCityIndex, checkSeedLayout, clayListsLine, convertPick, planSeed, readSeedFile, SeedLayoutError } from "./lib/aiark/linkedin-seed.mjs";
import { advanceOnePeopleRun, approveBuy, cancelPeopleRun, createPeopleRun, PeopleRunRefused, personRowCells } from "./lib/aiark/people-runs.mjs";
import { CLIENT_ACTIONS, companyKeywordHit, companyTermHit, geoFor, linkedinKeywordsOf, resetClientChecks } from "./lib/enrich/client-checks.mjs";
import { COMPANY_ACTIONS } from "./lib/enrich/company-actions.mjs";
import { companyInputs } from "./lib/enrich/company-template.mjs";
import { ensurePipelineTables } from "./lib/enrich/templates.mjs";
import { flagOn, FLAGS, PEOPLE_PER_COMPANY, settingsFrom, starterFrom } from "./lib/enrich/settings.mjs";
import { seedFixtureVariant, workRow } from "./fixtures/test-support.mjs";

const url = process.env.DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  console.error("Refusing to run: DATABASE_URL must point at the local database (127.0.0.1 / localhost).");
  process.exit(1);
}
// No paid key reaches anything here, whatever the shell holds.
const PAID_KEYS = [
  "OPENAI_API_KEY", "ENRICH_REOON_API_KEY", "REOON_API_KEY", "FINDEMAIL_API_KEY", "ANTHROPIC_API_KEY",
  "AIARK_API_KEY", "AIARK_WEBHOOK_URL", "AIARK_AUTO_ADD_URL", "AIARK_AUTO_ADD_KEY",
  "FINDYMAIL_API_KEY", "PROSPEO_API_KEY", "ANYMAIL_FINDER_API_KEY", "ENRICHLEY_API_KEY",
];
for (const k of PAID_KEYS) delete process.env[k];
process.env.AIARK_DEMO = "1";
process.env.AIARK_DEMO_LATENCY_MS = "0";
delete process.env.AIARK_DEMO_CREDITS;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${detail}` : ""}`);
}
const section = (s) => console.log(`\n${s}`);

// ── No network ──────────────────────────────────────────────────────────────

const net = { refused: 0 };
globalThis.fetch = async () => {
  net.refused++;
  throw Object.assign(new TypeError("fetch failed: test-linkedin allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// ── The routes' TypeScript, compiled as it is imported (Builder L2's checks) ─
// "@/..." is src/, as in tsconfig. The session, the audit log and the worker's
// heartbeat are stand-ins the checks set through globalThis.__linkedinTest.

const STUBS = {
  "next/server": `export class NextRequest {}
export class NextResponse {
  static json(body, init = {}) { return { status: init.status ?? 200, body, headers: init.headers ?? {} }; }
}`,
  "@/lib/enrich/auth": `import { NextResponse } from "next/server";
import { hasPermission } from "@/types/auth";
export async function requireRole(min) {
  const t = globalThis.__linkedinTest;
  if (!t.role) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!hasPermission(t.role, min)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { user: { id: t.userId }, role: t.role };
}`,
  "@/lib/api/log-audit": `export async function logAudit(entry) { globalThis.__linkedinTest.audits.push(entry); }`,
  "@/lib/enrich/queries": `export async function workerState() { return globalThis.__linkedinTest.worker; }`,
};
const HOOKS = `import { existsSync, readFileSync } from "node:fs";
let ts;
let src;
let stubs = {};
export async function initialize(data) {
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
const T = (globalThis.__linkedinTest = { role: "manager", userId: randomUUID(), audits: [], worker: null });
const srcModule = (p) => import(new URL(`../src/${p}`, import.meta.url).href);
const route = (p) => srcModule(`app/api/${p}/route.ts`);

/** One route call, as Next.js would make it. */
async function call(handler, { body, query } = {}) {
  const qs = query ? `?${new URLSearchParams(query)}` : "";
  const req = { json: async () => body, nextUrl: new URL(`http://linkedin.test/api${qs}`), headers: new Headers() };
  const res = await handler(req);
  return { status: res.status, body: res.body };
}

// ── The database ────────────────────────────────────────────────────────────

const pool = new pg.Pool({ connectionString: url, max: 6 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;

const PREFIX = "LITEST_";
const RUN = randomUUID().slice(0, 6).toUpperCase();
const TEST_HOST = "litest.example";
const tagOf = (s) => `${PREFIX}${s}_${RUN}`;
const WORKER_ID = `litest-worker-${RUN.toLowerCase()}`;
/** The spawned worker gets the same rule as this script: fetch refuses every address. */
const NO_NET_PRELOAD = `globalThis.fetch = async () => { throw Object.assign(new TypeError("fetch failed: test-linkedin allows no network"), { cause: { code: "ECONNREFUSED" } }); };`;

/** Runs fn inside a transaction that is always rolled back. */
async function rolledBack(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '5s'");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

// ── Made-up places ──────────────────────────────────────────────────────────
// Part A's geo is invented outright. Part B adds invented cities to the real
// geo reference, in a state that exists, inside a rolled-back transaction.

const fold = (v) => String(v ?? "").replace(/\s+/g, " ").trim().normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
function madeUpGeo() {
  const states = [["US", "ZQ", "Zedland"], ["US", "YV", "Yonder Vale"], ["CA", "XK", "Xankshire"]];
  const countries = [["US", "United States"], ["CA", "Canada"]];
  const stateName = new Map();
  const stateCode = new Map();
  for (const [c, s, n] of states) {
    stateName.set(`${c}|${s}`, n);
    stateCode.set(`${c}|${fold(n)}`, s);
    stateCode.set(`${c}|${fold(s)}`, s);
  }
  const countryName = new Map();
  const countryCode = new Map();
  for (const [code, name] of countries) {
    countryName.set(code, name);
    countryCode.set(cityKey(name), code);
    countryCode.set(cityKey(code), code);
  }
  countryCode.set("usa", "US");
  return { stateName, stateCode, countryName, countryCode };
}
const GEO = madeUpGeo();
const place = (city, state = "ZQ", country = "US") => ({ country, state, ...(city ? { city } : {}) });
/** Made-up excluded keywords, none a standard one. */
const ownWords = (n, stem = "quuxable") => Array.from({ length: n }, (_, i) => `${stem} widget trade number ${i + 1}`);

// ── A. No database ──────────────────────────────────────────────────────────

function partA() {
  section("A1. One rule for saved, else standard filters (D-P4-1)");
  check("AI Ark scope: the standard filters for a Cleaning client only, as before 128",
    standardFor("Cleaning", "ai_ark") && !standardFor("Canada Cleaning", "ai_ark") && !standardFor("Non-Cleaning", "ai_ark") && !standardFor(null, "ai_ark"));
  check("LinkedIn scope: the standard filters for every client type, untyped included",
    ["Cleaning", "Canada Cleaning", "Non-Cleaning", "OS", null].every((t) => standardFor(t, "linkedin")));
  check("a source's scope: linkedin for linkedin, ai_ark for anything else", scopeOf("linkedin") === "linkedin" && scopeOf("ai_ark") === "ai_ark" && scopeOf(undefined) === "ai_ark");
  const savedRow = { ...EMPTY_PEOPLE_FILTERS, titles: ["Quux Wrangler"], exclude_titles: ["Quux Zorbler"] };
  const linkedSaved = filtersFor(savedRow, { clientType: "OS", scope: "linkedin" });
  check("a saved row wins in both scopes, and LinkedIn still sends the standard keywords and company types",
    filtersFor(savedRow, { clientType: "Cleaning" }).from === "saved" && linkedSaved.from === "saved" && linkedSaved.value === savedRow && linkedSaved.cleaning === true);
  check("nothing saved: the standard filters on LinkedIn whatever the type, none on the AI Ark tab for a non-Cleaning client",
    filtersFor(null, { clientType: "OS", scope: "linkedin" }).value === CLEANING_DEFAULTS && filtersFor(null, { clientType: "OS" }).value === EMPTY_PEOPLE_FILTERS && filtersFor(null, { clientType: "OS" }).from === "none");
  check("the AI Ark tab's company filters are as before 128",
    JSON.stringify(companyFiltersFor(null, "Cleaning")) === JSON.stringify({ saved: false, defaultsFrom: "cleaning", value: { employee_bands: CLEANING_DEFAULTS.employee_bands, industries: [], exclude_industries: CLEANING_DEFAULTS.exclude_industries } }) &&
      JSON.stringify(companyFiltersFor(null, "Non-Cleaning")) === JSON.stringify({ saved: false, defaultsFrom: null, value: { employee_bands: [], industries: [], exclude_industries: [] } }));
  check("people runs' excluded titles: as before 128 for AI Ark, the standard ones for every type on LinkedIn",
    JSON.stringify(excludedTitlesFor(null, "OS")) === JSON.stringify({ titles: [], from: "none" }) &&
      JSON.stringify(excludedTitlesFor(null, "OS", { scope: "linkedin" })) === JSON.stringify({ titles: CLEANING_EXCLUDE_TITLES, from: "cleaning" }) &&
      JSON.stringify(excludedTitlesFor({ exclude_titles: [" Quux Zorbler "] }, "OS", { scope: "linkedin" })) === JSON.stringify({ titles: ["Quux Zorbler"], from: "saved" }));

  section("A2. The switch, its client list and the starter list (D-P4-6, D-P4-7)");
  const off = settingsFrom([]);
  check("ships off: no client, 13 people a company, no starter keywords",
    off.linkedin_sources.enabled === false && off.linkedin_sources.tags.length === 0 && off.linkedin_sources.people_per_company === 13 && PEOPLE_PER_COMPANY === 13 &&
      off.linkedin_starter_keywords.items.length === 0 && off.linkedin_starter_keywords.version === null);
  check("the three LinkedIn switches are known names", ["linkedin_sources", "linkedin_companies", "linkedin_people"].every((f) => FLAGS.includes(f)));
  const A = "LITEST_ON";
  const rows = (ls, cp = true, pp = true) => settingsFrom([
    { key: "linkedin_sources", value: ls },
    { key: "company_pipeline", value: { enabled: cp, tags: [A] } },
    { key: "people_pipeline", value: { enabled: pp, tags: [A] } },
  ]);
  const on = rows({ enabled: true, tags: [A.toLowerCase(), A], people_per_company: 8 });
  check("on for a listed client (tags upper case, once), people a company read", on.flagOn("linkedin_sources", A) && on.linkedin_sources.tags.length === 1 && on.linkedin_sources.people_per_company === 8);
  check("each LinkedIn source needs its pipeline on for the client too",
    on.flagOn("linkedin_companies", A) && on.flagOn("linkedin_people", A) &&
      !rows({ enabled: true, tags: [A] }, false, true).flagOn("linkedin_companies", A) && !rows({ enabled: true, tags: [A] }, true, false).flagOn("linkedin_people", A));
  check("off, or the client not listed: off", !rows({ enabled: false, tags: [A] }).flagOn("linkedin_people", A) && !rows({ enabled: true, tags: [] }).flagOn("linkedin_companies", A));
  check("a settings object from before 128 reads as off", !flagOn({ ...off, linkedin_sources: undefined }, "linkedin_sources", A));
  check("people a company out of range: 13", rows({ enabled: true, tags: [A], people_per_company: 0 }).linkedin_sources.people_per_company === 13 && rows({ enabled: true, tags: [A], people_per_company: 101 }).linkedin_sources.people_per_company === 13);
  const st = starterFrom({ items: [" Quux Diner ", "quux diner", "", 7, "x".repeat(121), "Quux Kiosk"], version: 2, source: "made up", sha256: "f".repeat(64) });
  check("the starter list read: trimmed, once each, too long or not text left out", JSON.stringify(st.items) === JSON.stringify(["Quux Diner", "Quux Kiosk"]) && st.version === 2 && st.sha256 === "f".repeat(64));

  section("A3. Keywords sent: the standard ones first, then the built-in competitors list, then the client's own, within AI Ark's limit (D-P4-3)");
  // A made-up built-in list: one new term, one a standard keyword already.
  const quuxList = competitorsFrom({ id: "l", name: "Janitorial & facility-service competitors", items: ["quux mop crew", "Janitorial"] });
  const few = keywordsFor(["Quuxable Diner", "janitorial", "JANITORIAL services"], quuxList);
  check("standard first, then the list's new terms, then own new ones, once each (case aside)",
    few.union.length === CLEANING_EXCLUDE_KEYWORDS.length + 2 && few.union.slice(0, CLEANING_EXCLUDE_KEYWORDS.length).every((t, i) => t.toLowerCase() === CLEANING_EXCLUDE_KEYWORDS[i].toLowerCase()) &&
      few.union.at(-2) === "quux mop crew" && few.union.at(-1) === "Quuxable Diner" && few.list.added.length === 1);
  check("few own keywords: all applied", few.checkedAfter.length === 0 && few.sent.includes("Quuxable Diner"));
  const many = keywordsFor(ownWords(120));
  check("over the limit: the rest listed as checked after the pull, never dropped silently (O1)",
    many.checkedAfter.length > 0 && many.union.every((t) => many.checkedAfter.includes(t) || many.sent.some((s) => hasWords(t, s))) && !("notApplied" in many),
    `${many.checkedAfter.length} checked after`);
  check("every standard keyword is applied", CLEANING_EXCLUDE_KEYWORDS.every((t) => many.sent.some((s) => hasWords(t, s))));
  check("what is sent fits AI Ark's limit", bytes(many.sent) <= COMPANY_TERMS_BYTES && many.sent.length <= 300);
  check("the standard keywords alone fit, with room for the client's own", bytes(condensePhrases(CLEANING_EXCLUDE_KEYWORDS)) < COMPANY_TERMS_BYTES);

  section("A4. The resolver (D-P4-2, D-P4-5)");
  const rules = { include_locations: [place("Quuxville"), place("Barville")], exclude_locations: [], version: "rules-v1" };
  const starter = { items: ["quux diner", "quux kiosk"], version: 1, source: "made up", sha256: null, seeded_at: null, updatedAt: "starter-v1", loaded: true };
  const noRow = resolveLinkedin({ tag: "litest_a", kind: "people", row: null, targeting: rules, starter, saved: null, clientType: "OS" });
  check("no row: the rules' places read live and the starter keywords", noRow.from === "rules_and_starter" && noRow.own.include_locations.length === 2 && JSON.stringify(noRow.own.exclude_keywords) === JSON.stringify(starter.items) && noRow.tag === "LITEST_A");
  check("no row: the standard filters for a client that is not Cleaning", noRow.filters.from === "cleaning" && noRow.filters.value === CLEANING_DEFAULTS && noRow.cleaning === true);
  check("no row: the version covers the rules and the starter list", noRow.versions.own === "rules:rules-v1|starter:starter-v1" && noRow.version === "rules:rules-v1|starter:starter-v1|filters:none");
  const noStarter = resolveLinkedin({ tag: "LITEST_A", kind: "companies", row: null, targeting: rules, starter: { ...starter, items: [], loaded: false }, saved: null });
  check("no row and no starter list loaded: blocked", noStarter.blockers.length === 1 && /starter keyword list is not loaded/.test(noStarter.blockers[0]));
  const row = {
    client_tag: "LITEST_A", kind: "companies", include_locations: [place("Quuxville"), place("Farville", "YV")], exclude_locations: [place("Nearburg")],
    unplaced: [{ side: "include", field: "cities", value: "Quux Heights", why: "made up", suggestions: [place("Quuxville")] }],
    exclude_keywords: ["Quuxable Diner"], notes: [], flags: [], source: "clay", copied_from: null, version: "row-v1",
  };
  const withRow = resolveLinkedin({ tag: "LITEST_A", kind: "companies", row, targeting: rules, starter, saved: { ...EMPTY_PEOPLE_FILTERS, titles: ["Quux Wrangler"], version: "saved-v1" }, clientType: "Cleaning" });
  check("a row: its own lists, never the rules or the starter list", withRow.from === "row" && withRow.own.include_locations.length === 2 && JSON.stringify(withRow.own.exclude_keywords) === JSON.stringify(["Quuxable Diner"]) && withRow.own.unplaced.length === 1);
  check("a row: the saved AI Ark filters win, as on the AI Ark tab", withRow.filters.from === "saved" && JSON.stringify(withRow.filters.value.titles) === JSON.stringify(["Quux Wrangler"]));
  check("a row: its version, the rules' version (its places are narrowed to them) and the saved filters' version beside it",
    withRow.versions.own === "row:row-v1" && withRow.version === "row:row-v1|rules:rules-v1|filters:saved-v1" && ownVersionOf({ row }) === "row:row-v1" && withRow.versions.rules === "rules-v1");
  check("places outside the client's database area are named", withRow.outsideRules.length === 1 && withRow.outsideRules[0].city === "Farville");
  check("... and not searched (O2): the stored lists keep them",
    withRow.search.notSearched.length === 1 && withRow.search.notSearched[0].entry.city === "Farville" && /not searched: outside the client's sending rules/.test(withRow.search.notSearched[0].why) &&
      withRow.search.include.length === 1 && withRow.own.include_locations.length === 2);
  check("a state or country in the rules covers its cities", outsideRules([place("Farville", "YV")], { include_locations: [place(null, "YV")] }).length === 0 && outsideRules([place("Farville", "YV")], { include_locations: [{ country: "US" }] }).length === 0);
  let bad = 0;
  try {
    resolveLinkedin({ tag: "LITEST_A", kind: "jobs", row: null, targeting: null, starter, saved: null });
  } catch {
    bad++;
  }
  check("an unknown kind is refused", bad === 1);

  section("A5. Places as typed and shown");
  const parsed = ["Quuxville, Zedland", "Quuxville, ZQ, US", "Zedland", "Xankshire, Canada", "usa", "Quuxville", "Ottawa, Canada", "a, b, c, d"].map((t) => placeFromText(t, GEO));
  check("City, State; City, State, Country; a state; a province with its country; a country by alias",
    JSON.stringify(parsed.slice(0, 5).map((p) => p.entry)) === JSON.stringify([place("Quuxville"), place("Quuxville"), place(null), { country: "CA", state: "XK" }, { country: "US" }]));
  check("a city with no state, a city with only its country, too many parts: refused with why", parsed.slice(5).every((p) => typeof p.why === "string" && !p.entry));
  check("shown as AI Ark is sent it, and read back the same", placeText(place("Quuxville"), GEO) === "Quuxville, Zedland" && JSON.stringify(placeFromText(placeText(place("Quuxville"), GEO), GEO).entry) === JSON.stringify(place("Quuxville")));
  const shape = cleanOwnInput({ include_locations: ["Quuxville, Zedland", place("Barville")], exclude_locations: [], unplaced: [], exclude_keywords: [" Quux  Diner ", "quux diner", "x".repeat(121)] });
  check("a save's lists checked: keywords trimmed and once each; one over 120 characters refused", shape.errors.length === 1 && JSON.stringify(shape.value.exclude_keywords) === JSON.stringify(["Quux Diner"]));
  check("a save must send all four lists (none emptied by leaving it out)", cleanOwnInput({ include_locations: [] }).errors.length === 3);

  section("A6. The request builders");
  const people = resolveLinkedin({ tag: "LITEST_A", kind: "people", row: { ...row, kind: "people", exclude_keywords: ownWords(120) }, targeting: rules, starter, saved: null, clientType: "OS" });
  const pr = linkedinPeopleRequests({ effective: people, geo: GEO });
  const body = pr.requests[0];
  check("a people search: the person's own place, the standard titles and excluded titles, for a client that is not Cleaning",
    pr.requests.length >= 1 && body.contact.location.any.include.includes("Quuxville, Zedland") && body.contact.location.any.exclude.includes("Nearburg, Zedland") &&
      body.contact.experience.latest.title.any.include.content.length > 0 && body.contact.experience.latest.title.any.exclude.content.length === condensePhrases(CLEANING_EXCLUDE_TITLES).length,
    JSON.stringify(pr.blockers));
  check("people searches keep the standard titles in groups, as the AI Ark tab does", pr.requests.length % Math.max(1, Math.ceil(bytes(condensePhrases(CLEANING_TITLES)) / 2000)) === 0);
  check("the standard company types and keywords, and the client's own keywords on the company",
    JSON.stringify(body.account.type.any.exclude) === JSON.stringify(CLEANING_EXCLUDE_COMPANY_TYPES) && body.account.keyword.any.exclude.content.some((t) => t.startsWith("quuxable widget")) &&
      JSON.stringify(body.contact.keyword.any.exclude.content) === JSON.stringify(condensePhrases(CLEANING_EXCLUDE_KEYWORDS)));
  check("the keywords AI Ark's request can't take are listed in the report and a note as checked after the pull, never as 'not applied' (O1)",
    pr.report.linkedin.keywords.checkedAfter.length === people.keywords.checkedAfter.length && people.keywords.checkedAfter.length > 0 && !("notApplied" in pr.report.linkedin.keywords) &&
      pr.notes.some((n) => /checked after the pull \(AI Ark limit\)/.test(n)) && !pr.notes.some((n) => /not applied/i.test(n)) && !pr.notes.some((n) => n.startsWith("AI Ark's limits leave room for")) &&
      JSON.stringify(pr.report.linkedin.keywords.checkedAfter) === JSON.stringify(people.keywords.checkedAfter));
  check("the sheet's exclusion terms are not sent: the made-up rules are the resolver's", JSON.stringify(linkedinTargeting(people).exclude_terms) === JSON.stringify(people.own.exclude_keywords));
  // By role (2026-12-08): each role's titles in searches of their own, the pages spread within what the unsplit search would read.
  const split = linkedinPeopleRequests({ effective: people, geo: GEO, tracks: TRACKS_FIX, pagesPerSearch: 5 });
  const groups = titlesByRole(people.filters.value.titles, TRACKS_FIX);
  check("by role: facility and office titles first, then operations, then owners, then the other titles",
    JSON.stringify(split.roles?.map((r) => r.role)) === JSON.stringify(groups.map((g) => g.role)) && groups[0].role === "facility_office" && groups.at(-1).role === "other" &&
      groups.reduce((n, g) => n + g.titles.length, 0) === people.filters.value.titles.length,
    JSON.stringify(split.roles));
  check("  … each in searches of its own: the first role's searches ask only its titles",
    split.requests.length === split.roles.reduce((n, r) => n + r.searches, 0) && split.requests.length > pr.requests.length &&
      split.requests.slice(0, split.roles[0].searches).every((b) => b.contact.experience.latest.title.any.include.content.every((t) => /\boffice\b/i.test(t))));
  check("  … the pages spread so the Look reads no more than before the split", split.pagesPerSearch >= 1 && split.pagesPerSearch * split.requests.length <= 5 * pr.requests.length, `${split.pagesPerSearch} x ${split.requests.length} vs 5 x ${pr.requests.length}`);
  check("  … a note says so, and the unsplit search's request-size note is gone",
    split.notes.some((n) => n.startsWith("The search goes out by role") && /as before the split/.test(n)) && !split.notes.some((n) => n.startsWith("AI Ark limits how much one request can hold")));
  check("  … the same places, excluded titles and keywords in every search", split.requests.every((b) => JSON.stringify(b.contact.location) === JSON.stringify(body.contact.location) &&
    JSON.stringify(b.contact.experience.latest.title.any.exclude) === JSON.stringify(body.contact.experience.latest.title.any.exclude) && JSON.stringify(b.account) === JSON.stringify(body.account)));
  check("no people tracks: one search over every title, as before", linkedinPeopleRequests({ effective: people, geo: GEO, tracks: null, pagesPerSearch: 5 }).roles === null &&
    linkedinPeopleRequests({ effective: people, geo: GEO, tracks: null, pagesPerSearch: 5 }).requests.length === pr.requests.length);
  check("titles all of one role: nothing to split", titlesByRole(["Office Manager", "Office Administrator"], TRACKS_FIX) === null);
  const companies = resolveLinkedin({ tag: "LITEST_A", kind: "companies", row, targeting: rules, starter, saved: null, clientType: "Non-Cleaning" });
  const cr = linkedinCompanyRequests({ effective: companies, geo: GEO });
  check("a company search: any office in the places, the standard sizes, industries and company types",
    cr.requests.length === 1 && cr.requests[0].account.location.any.include.includes("Quuxville, Zedland") && !cr.requests[0].account.location.any.include.includes("Farville, Yonder Vale") && Boolean(cr.requests[0].account.employeeSize) &&
      Boolean(cr.requests[0].account.industries?.any?.exclude) && JSON.stringify(cr.requests[0].account.type.any.exclude) === JSON.stringify(CLEANING_EXCLUDE_COMPANY_TYPES));
  check("a company search says head offices are judged, and names the places not searched, outside the client's sending rules (O2)",
    cr.notes.some((n) => /head office/.test(n)) && !cr.notes.some((n) => n.startsWith("AI Ark finds a company when any of its offices is in one of these places, not only")) &&
      cr.notes.some((n) => /not searched: outside the client's sending rules/.test(n) && /Clients page or onboarding sheet/.test(n)) && cr.report.linkedin.notSearched.length === 1);
  const empty = linkedinCompanyRequests({ effective: resolveLinkedin({ tag: "LITEST_A", kind: "companies", row: { ...row, include_locations: [] }, targeting: rules, starter, saved: null }), geo: GEO });
  check("no places: blocked in LinkedIn's words, nothing sent", empty.requests.length === 0 && empty.blockers.some((b) => /LinkedIn companies settings hold no places/.test(b)));
  const longOut = Array.from({ length: 80 }, (_, i) => place(`Quuxburg Number ${i}`));
  const tooMany = linkedinCompanyRequests({ effective: resolveLinkedin({ tag: "LITEST_A", kind: "companies", row: { ...row, exclude_locations: longOut }, targeting: rules, starter, saved: null }), geo: GEO });
  check("excluded places over what one search holds: blocked, never cut", tooMany.requests.length === 0 && tooMany.blockers.some((b) => /to leave out are more than one AI Ark search can hold/.test(b)) && bytes(longOut.map((e) => placeText(e, GEO))) > EXCLUDE_PLACES_BYTES);
  // New York City and The Bronx go out under both their names (2026-12-19), as the AI Ark tab's builders send them.
  const NY_GEO = { ...GEO, stateName: new Map([...GEO.stateName, ["US|NY", "New York"]]), stateCode: new Map([...GEO.stateCode, ["US|new york", "NY"], ["US|ny", "NY"]]) };
  const nyRules = { include_locations: [place("New York City", "NY"), place("Quuxville")], exclude_locations: [], version: "rules-ny" };
  const nyOf = (kind, over = {}) => resolveLinkedin({
    tag: "LITEST_A", kind, targeting: nyRules, starter, saved: null, clientType: "Non-Cleaning",
    row: { ...row, kind, include_locations: [place("New York City", "NY"), place("Quuxville")], exclude_locations: [place("Bronx", "NY")], ...over },
  });
  const nyCo = linkedinCompanyRequests({ effective: nyOf("companies"), geo: NY_GEO });
  const nyPe = linkedinPeopleRequests({ effective: nyOf("people"), geo: NY_GEO });
  const inNY = (names) => names.map((n) => `${n}, New York`);
  const wantNy = JSON.stringify({
    include: [...inNY(["New York City", "New York", "Manhattan", "Brooklyn", "Queens", "Staten Island"]), "Quuxville, Zedland"], exclude: inNY(["The Bronx", "Bronx"]),
  });
  check("LinkedIn company and people searches send New York City under its names and its boroughs' less an excluded Bronx's (left out under both); the places counted by entry, with the builders' note",
    nyCo.blockers.length === 0 && JSON.stringify(nyCo.requests[0]?.account?.location?.any) === wantNy && nyPe.requests.length > 0 &&
      nyPe.requests.every((b) => JSON.stringify(b.contact.location.any) === wantNy) && nyCo.report.locations.total === 2 && nyCo.report.linkedin.excludePlacesSent === 1 &&
      [nyCo, nyPe].every((x) => x.notes.some((n) => n.startsWith(`"New York City, New York" also goes out as "New York, New York", the way AI Ark often writes it, and with the places it covers: "Manhattan, New York"`))),
    JSON.stringify({ co: nyCo.requests[0]?.account?.location, b: nyCo.blockers, notes: nyCo.notes }));
  // 38 made-up places and New York City would fit one search under one name each (939 bytes); its other names take them past 950.
  const fill = Array.from({ length: 38 }, (_, i) => place(`Quuxburg ${String(i).padStart(3, "0")}`));
  const oneName = [...fill.map((e) => placeText(e, NY_GEO)), "New York City, New York"];
  const nyFull = linkedinCompanyRequests({ effective: nyOf("companies", { include_locations: [place("Quuxville")], exclude_locations: [...fill, place("New York City", "NY")] }), geo: NY_GEO });
  check("  … the excluded places' limit counts every name sent: one name each would fit, all of them don't, so blocked, counting 39 places and 46 names",
    bytes(oneName) <= EXCLUDE_PLACES_BYTES && bytes([...oneName, "New York, New York"]) > EXCLUDE_PLACES_BYTES && nyFull.requests.length === 0 &&
      nyFull.blockers.some((b) => b.startsWith("This client's 39 LinkedIn places to leave out (46 names: a place AI Ark is sent under several names counts once for each) are more than one AI Ark search can hold")),
    JSON.stringify({ bytes: bytes(oneName), blockers: nyFull.blockers }));
  check("the starter list not loaded: blocked", linkedinPeopleRequests({ effective: { ...noStarter, kind: "people" }, geo: GEO }).requests.length === 0);
  const kept = linkedinRunFilters(people);
  check("what a run keeps: the places searched and those not, the keywords sent, checked after and the whole union, the version",
    kept.version === people.version && kept.keywords.checked_after.length === people.keywords.checkedAfter.length && kept.keywords.union.length === people.keywords.union.length &&
      !("not_applied" in kept.keywords) && kept.places.length === 1 && kept.places_not_searched.length === 1 && kept.kind === "people");
  let wrongKind = 0;
  try {
    linkedinCompanyRequests({ effective: people, geo: GEO });
  } catch {
    wrongKind++;
  }
  check("a builder refuses the other kind's settings", wrongKind === 1);

  const record = { location: { headquarter: { city: "Quuxville", state: "Zedland", country: "United States" }, locations: [{ city: "Farville", state: "YV", country: "US" }] } };
  check("a company's head-office keys (hq_keys) beside all its office keys",
    JSON.stringify(companyHqKeys(record, GEO)) === JSON.stringify(["US", "US|ZQ", "US|ZQ|quuxville"]) && companyPlaceKeys(record, GEO).includes("US|YV|farville") && companyHqKeys({ location: {} }, GEO).length === 0);

  section("A7. The people sources");
  check("ai_ark looks by company and linkedin by area", peopleSources().includes("linkedin") && peopleSourceInfo("ai_ark").look === "by_company" && peopleSourceInfo("linkedin").look === "by_area" && peopleSourceInfo("pptest_none") === null);

  section("A8. The seed file's layout");
  const madeUp = madeUpSeedFile();
  check("a made-up version 3 file with seed_picks fits", checkSeedLayout(madeUp).length === 0, checkSeedLayout(madeUp).join("; "));
  check("version 2 (no seed_picks) is refused, by name", checkSeedLayout({ ...madeUp, about: { version: 2 } }).some((e) => e.startsWith("about.version")));
  const broken = structuredClone(madeUp);
  delete broken.seed_picks.clients.LITEST_SEED.people.places.cities;
  broken.seed_picks.clients.LITEST_SEED.flags = ["not_a_flag"];
  const errs = checkSeedLayout(broken);
  check("a missing place field and an unknown flag are named by path", errs.some((e) => e.endsWith("people.places.cities: not a list of text")) && errs.some((e) => e.endsWith(".flags: not a list of known flags")));
  let inside = null;
  try {
    readSeedFile(path.join(REPO, "package.json"), { repoRoot: REPO });
  } catch (e) {
    inside = e;
  }
  check("a seed file inside the repo is refused", Boolean(inside) && /outside the repository/.test(inside.message));
  const dir = mkdtempSync(path.join(process.env.LITEST_TMP ?? os.tmpdir(), "litest-"));
  try {
    const f = path.join(dir, "normalized.json");
    writeFileSync(f, JSON.stringify(madeUp));
    const read = readSeedFile(f, { repoRoot: REPO });
    check("read outside the repo: its sha256, the starter list and the clients", /^[0-9a-f]{64}$/.test(read.sha256) && read.starter.items.length === 3 && read.clients.length === 1);
    writeFileSync(f, JSON.stringify({ ...madeUp, seed_picks: undefined }));
    let layout = null;
    try {
      readSeedFile(f, { repoRoot: REPO });
    } catch (e) {
      layout = e;
    }
    check("another layout is refused before anything is read further", layout instanceof SeedLayoutError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A made-up normalized.json version 3: one client, both kinds, invented places and keywords. */
function madeUpSeedFile() {
  const places = (o = {}) => ({ countries: [], states: [], states_exclude: [], cities: [], cities_exclude: [], free_text_places: [], free_text_places_exclude: [], ...o });
  const pick = (o = {}) => ({
    source_id: "t_made_up", clay_tag: "LITEST SEED", campaign: "Made-up campaign", set_up_at: "2026-07-01T00:00:00.000Z", status: "SUCCESS", records: 10,
    fingerprint: null, company_list: null, raw_location: false, include_style: [], places: places({ states: ["Zedland"], cities: ["Quuxville"] }),
    keywords_exclude: ["quuxable diner"], ...o,
  });
  return {
    about: { version: 3, what: "made up for test-linkedin" },
    lists: { "keywords_exclude.starter": { items: ["quux diner", "quux kiosk", "quux mall"], version: 1, source: "made up" } },
    seed_picks: { version: 1, rule: "made up", clients: { LITEST_SEED: { people: pick(), companies: pick({ source_id: "t_made_up_2" }), flags: ["company_list"], notes: [] } } },
  };
}

// ── B. Against the database (rolled back) ───────────────────────────────────

/** Invented cities added to the geo reference in a state that exists, for this transaction only. */
async function addMadeUpCities(c) {
  const { rows: [st] } = await c.query(`SELECT country_code, admin1_code, state_code, name FROM geo_admin1 WHERE country_code = 'US' ORDER BY state_code LIMIT 1`);
  const cities = [["Quuxville", 900], ["Saint Quuxbury", 50], ["Quuxbury", 10], ["Barville", 70]];
  let id = 9_990_000_000;
  for (const [city, population] of cities) {
    await c.query(
      `INSERT INTO geo_locations (geoname_id, city, city_key, country_code, admin1_code, population) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id++, city, cityKey(city), st.country_code, st.admin1_code, population]
    );
  }
  return { state: st.state_code, stateName: st.name };
}

async function makeClient(c, tag, { type = "Cleaning", places = [], terms = [] } = {}) {
  await c.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, $3)`, [tag, `LinkedIn test ${tag.slice(PREFIX.length)}`, type]);
  if (places) {
    await c.query(
      `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, updated_at) VALUES ($1, '{US}', $2, '[]', $3, now())`,
      [tag, JSON.stringify(places), terms]
    );
  }
}

async function partB(geo) {
  section("B1. Migration 128");
  const objs = await one(
    `SELECT to_regclass('public.client_linkedin_settings') IS NOT NULL AS settings, to_regclass('public.client_linkedin_settings_log') IS NOT NULL AS log,
            (SELECT bool_and(relrowsecurity) FROM pg_class WHERE relname IN ('client_linkedin_settings', 'client_linkedin_settings_log')) AS rls,
            (SELECT count(*)::int FROM pg_policies WHERE tablename IN ('client_linkedin_settings', 'client_linkedin_settings_log')) AS policies,
            has_table_privilege('anon', 'public.client_linkedin_settings', 'SELECT') OR has_table_privilege('authenticated', 'public.client_linkedin_settings', 'SELECT')
              OR has_table_privilege('anon', 'public.client_linkedin_settings_log', 'SELECT') OR has_table_privilege('authenticated', 'public.client_linkedin_settings_log', 'SELECT') AS readable`
  );
  check("the settings and log tables: server-only (RLS on, no policy, nothing for anon or authenticated)", objs.settings && objs.log && objs.rls && objs.policies === 0 && !objs.readable, JSON.stringify(objs));
  const ls = (await one(`SELECT value FROM enrich_settings WHERE key = 'linkedin_sources'`))?.value;
  const stored = settingsFrom([{ key: "linkedin_sources", value: ls }]).linkedin_sources;
  check("the switch is stored as off, for no client, 13 people a company", Boolean(ls) && !stored.enabled && stored.tags.length === 0 && stored.people_per_company === 13, JSON.stringify(ls));
  check("the starter list is stored (empty until the seed writes it)", Boolean((await one(`SELECT 1 AS ok FROM enrich_settings WHERE key = 'linkedin_starter_keywords'`))?.ok));
  await rolledBack(async (c) => {
    await c.query(`INSERT INTO aiark_company_runs (client_tag, mode, size_requested, filters, requests, source) VALUES ($1, 'demo', 1, '{}', '[{}]', 'linkedin')`, [tagOf("SRC")]);
    let refused = 0;
    await c.query("SAVEPOINT s");
    await c.query(`INSERT INTO aiark_company_runs (client_tag, mode, size_requested, filters, requests, source) VALUES ($1, 'demo', 1, '{}', '[{}]', 'clay')`, [tagOf("SRC")]).catch(() => refused++);
    await c.query("ROLLBACK TO SAVEPOINT s");
    check("company pulls take the source linkedin, and nothing else new", refused === 1);
    const old = await c.query(`SELECT count(*)::int AS n FROM aiark_company_runs WHERE source <> 'ai_ark' AND client_tag <> $1`, [tagOf("SRC")]);
    check("every pull from before 128 reads as an AI Ark pull", old.rows[0].n === 0);
  });

  section("B2. Places checked against the geo reference");
  await rolledBack(async (c) => {
    const st = await addMadeUpCities(c);
    const typed = [place("quuxville", st.state), { country: "us", state: st.stateName, city: "St. Quuxbury" }, place("Quuxbury City", st.state), place("Nowhereville", st.state), { country: "ZZ" }, place("Quuxville", st.state)];
    const out = await checkPlaces(c, typed, geo);
    check("the geo reference's spelling, a state by name, St. as Saint, a trailing City dropped, repeats once",
      JSON.stringify(out.entries) === JSON.stringify([place("Quuxville", st.state), place("Saint Quuxbury", st.state), place("Quuxbury", st.state)]), JSON.stringify(out));
    check("an unknown city and an unsupported country refused, each with why", out.errors.length === 2 && out.errors.some((e) => /Nowhereville is not a known place/.test(e)) && out.errors.some((e) => /ZZ is not a supported country/.test(e)));
    const verify = await checkPlaces(c, [place("quuxville", st.state)], geo, { verify: true });
    check("the seed's check keeps its own spelling", verify.entries[0].city === "quuxville" && verify.errors.length === 0);
    const ny = await checkPlaces(c, [place("New York", "NY"), place("bronx", "New York"), place("New York", "TX"), place("Bronx", "TX")], geo);
    check(`"New York" and "Bronx" in NY stored as New York City and The Bronx, Texas' New York as itself, a "Bronx" in Texas refused (migration 162)`,
      JSON.stringify(ny.entries) === JSON.stringify([place("New York City", "NY"), place("The Bronx", "NY"), place("New York", "TX")]) &&
        ny.errors.length === 1 && /Bronx is not a known place in TX, US/.test(ny.errors[0]), JSON.stringify(ny));
  });

  section("B3. A manager's save and its log (D-P4-2, D-P4-5)");
  await rolledBack(async (c) => {
    const st = await addMadeUpCities(c);
    const A = tagOf("SAVE");
    await makeClient(c, A, { type: "OS", places: [place("Quuxville", st.state)], terms: ["quux sheet term"] });
    await writeStarter(c, { items: ["quux diner", "quux kiosk"], version: 1, source: "made up", sha256: "a".repeat(64) });
    const loaded = await linkedinSettingsFor(c, { tag: A, kind: "people" });
    check("no row: the rules' places and the starter keywords, read live", loaded.from === "rules_and_starter" && loaded.own.include_locations.length === 1 && loaded.own.exclude_keywords.length === 2 && loaded.client?.client_type === "OS");
    const userId = randomUUID();
    const input = (o = {}) => ({ include_locations: ["Quuxville, " + st.stateName, "Barville, " + st.stateName], exclude_locations: [], unplaced: [], exclude_keywords: ["quux diner", "Quux Kiosk", "quux zorbatorium"], ...o });
    const stale = await saveLinkedinSettings(c, { tag: A, kind: "people", input: input(), version: "rules:old|starter:old", userId, geo });
    check("a stale version: 409, nothing saved", stale.status === 409 && stale.changed === true && !(await readLinkedinRow(c, A, "people")));
    const badPlace = await saveLinkedinSettings(c, { tag: A, kind: "people", input: input({ include_locations: ["Nowhereville, " + st.stateName] }), version: loaded.versions.own, userId, geo });
    check("a place that isn't one: 400 naming it, nothing saved", badPlace.status === 400 && /Nowhereville/.test(badPlace.error) && !(await readLinkedinRow(c, A, "people")));
    const first = await saveLinkedinSettings(c, { tag: A, kind: "people", input: input(), version: loaded.versions.own, userId, geo });
    const log1 = await c.query(`SELECT action, changed_by, before, after FROM client_linkedin_settings_log WHERE client_tag = $1`, [A]);
    check("the first save makes the client's own row (source manual) from what was shown and edited",
      first.status === 200 && first.saved && first.row.source === "manual" && first.row.include_locations.length === 2 && first.row.exclude_keywords.length === 3, JSON.stringify(first.error ?? ""));
    check("... and logs who, the lists before (the rules' places and the starter list) and after",
      log1.rows.length === 1 && log1.rows[0].action === "save" && log1.rows[0].changed_by === userId && log1.rows[0].before.from === "rules_and_starter" &&
        log1.rows[0].before.exclude_keywords.length === 2 && log1.rows[0].after.exclude_keywords.length === 3);
    const same = await saveLinkedinSettings(c, { tag: A, kind: "people", input: input(), version: first.version, userId, geo });
    check("a save that changes nothing: nothing written, nothing logged", same.status === 200 && same.unchanged && (await c.query(`SELECT count(*)::int AS n FROM client_linkedin_settings_log WHERE client_tag = $1`, [A])).rows[0].n === 1);
    const companiesView = await linkedinSettingsFor(c, { tag: A, kind: "companies" });
    const other = await saveLinkedinSettings(c, { tag: A, kind: "companies", input: input({ exclude_keywords: [] }), version: companiesView.versions.own, userId, geo });
    check("each kind is its own row", other.status === 200 && (await readLinkedinRow(c, A, "companies"))?.exclude_keywords.length === 0 && (await readLinkedinRow(c, A, "people"))?.exclude_keywords.length === 3);
    const seeded = await seedLinkedinRow(c, { tag: A, kind: "people", value: { include_locations: [place("Quuxville", st.state)], exclude_locations: [], unplaced: [], exclude_keywords: ["x"] }, sha256: "b".repeat(64), seededBy: "litest@host", geo });
    check("the seed never writes over a person's save", seeded.status === "kept_manual" && (await readLinkedinRow(c, A, "people"))?.exclude_keywords.length === 3);
    const log = await logFor(c, { tag: A, kind: "people" });
    check("the page's log: who and when, with counts only", log.length === 1 && log[0].action === "save" && log[0].after.keywords === 3 && log[0].before.keywords === 2);
  });

  section("B4. The seed's writes and the starter list (D-P4-4)");
  await rolledBack(async (c) => {
    const st = await addMadeUpCities(c);
    const S = tagOf("SEED");
    await makeClient(c, S, { places: [place("Quuxville", st.state)] });
    const value = {
      include_locations: [place("Quuxville", st.state), place("Barville", st.state)], exclude_locations: [],
      unplaced: [{ side: "include", field: "cities", value: "Quux Heights", why: "not a city of the listed state", suggestions: [place("Quuxville", st.state)] }],
      exclude_keywords: ["quuxable diner"], notes: ["made up"], flags: ["company_list"], copied_from: null,
    };
    const prov = { clay_source_id: "t_made_up", clay_campaign: "Made-up campaign", clay_set_up_at: "2026-07-01T00:00:00.000Z", clay_fingerprint: "fp" };
    const w1 = await seedLinkedinRow(c, { tag: S, kind: "companies", value, provenance: prov, sha256: "c".repeat(64), seededBy: "litest@host", geo });
    const r1 = await readLinkedinRow(c, S, "companies");
    check("written as the seed's (source clay), with where it came from and the file's sha256",
      w1.status === "written" && r1.source === "clay" && r1.clay_source_id === "t_made_up" && r1.seed_sha256 === "c".repeat(64) && r1.unplaced.length === 1 && r1.flags[0] === "company_list" && Boolean(r1.seeded_at));
    const w2 = await seedLinkedinRow(c, { tag: S, kind: "companies", value, provenance: prov, sha256: "d".repeat(64), seededBy: "litest@host", geo });
    check("the same again: unchanged, no new log entry", w2.status === "unchanged" && (await c.query(`SELECT count(*)::int AS n FROM client_linkedin_settings_log WHERE client_tag = $1`, [S])).rows[0].n === 1);
    const w3 = await seedLinkedinRow(c, { tag: S, kind: "companies", value: { ...value, exclude_keywords: ["quuxable diner", "quuxable kiosk"] }, provenance: prov, sha256: "d".repeat(64), seededBy: "litest@host", geo });
    const l3 = await c.query(`SELECT action, seeded_by, seed_sha256, before, after FROM client_linkedin_settings_log WHERE client_tag = $1 ORDER BY id`, [S]);
    check("a changed seed replaces its own row, logged with before and after", w3.status === "replaced" && l3.rows.length === 2 && l3.rows[1].before.exclude_keywords.length === 1 && l3.rows[1].after.exclude_keywords.length === 2 && l3.rows[1].seeded_by === "litest@host");
    const refused = await seedLinkedinRow(c, { tag: S, kind: "people", value: { ...value, include_locations: [place("Nowhereville", st.state)] }, provenance: prov, sha256: "d".repeat(64), seededBy: "litest@host", geo });
    check("a seeded place that isn't one: the row refused", refused.status === "refused" && !(await readLinkedinRow(c, S, "people")));
    check("no client_tags row: nothing written", (await seedLinkedinRow(c, { tag: tagOf("NOCLIENT"), kind: "people", value, provenance: prov, sha256: "d".repeat(64), seededBy: "x@y", geo })).status === "no_client");
    const s1 = await writeStarter(c, { items: ["quux diner"], version: 1, source: "made up", sha256: "e".repeat(64) });
    const s2 = await writeStarter(c, { items: ["quux diner"], version: 1, source: "made up", sha256: "e".repeat(64) });
    const read = await readStarter(c);
    check("the starter list: written once, then unchanged", s1.status === "written" && s2.status === "unchanged" && read.loaded && read.items[0] === "quux diner" && read.version === 1);
    const before = await c.query(`SELECT include_locations FROM client_targeting WHERE client_tag = $1`, [S]);
    check("the seed never touches the client's rules", before.rows[0].include_locations.length === 1);
  });

  section("B5. With linkedin_sources off nothing LinkedIn can start");
  await rolledBack(async (c) => {
    const A = tagOf("OFF");
    await makeClient(c, A, { places: [] });
    let refused = null;
    try {
      await createPeopleRun(c, { tag: A, mode: "demo", source: "linkedin", settings: settingsFrom([]) });
    } catch (e) {
      refused = e;
    }
    check("a LinkedIn people run is refused (not built until Builder L1's part, then by the switch)", refused instanceof PeopleRunRefused);
  });
}

// ── A9. The overrides, no database (O1, O2, O3) ─────────────────────────────

function partO3() {
  section("A9. O2: a LinkedIn search covers only places the client's sending rules allow");
  const QV = place("Quuxville");
  const B = place("Barville");
  const F = place("Farville");
  const Y = place("Yonderton", "YV");
  const rules = { include_locations: [QV, B, Y], exclude_locations: [] };
  const own = [QV, place(null, "YV"), F, place(null, "XK", "CA"), B];
  const n = narrowPlaces(own, rules);
  check("a city the rules cover is kept, in order", n.include[0].city === "Quuxville" && n.include.some((e) => e.city === "Barville"));
  check("a state entry the rules don't cover is replaced by the rules' cities inside it",
    n.replaced.length === 1 && n.replaced[0].entry.state === "YV" && !n.replaced[0].entry.city && JSON.stringify(n.replaced[0].by) === JSON.stringify([Y]) && n.include.some((e) => e.city === "Yonderton"));
  check("a city the rules don't cover is left out and listed, with what brings it in",
    n.notSearched.some((x) => x.entry.city === "Farville" && x.why === NOT_SEARCHED) && !n.include.some((e) => e.city === "Farville") && /Clients page or onboarding sheet/.test(NOT_SEARCHED_FIX));
  check("a state with no rules place inside is left out too", n.notSearched.some((x) => x.entry.state === "XK" && !x.entry.city));
  check("de-duplicated, stable order", JSON.stringify(n.include.map((e) => e.city)) === JSON.stringify(["Quuxville", "Yonderton", "Barville"]));
  const covered = narrowPlaces([place("Farville")], { include_locations: [place(null)] });
  check("a city inside a state the rules hold is kept", covered.include.length === 1 && !covered.notSearched.length);
  const country = narrowPlaces([{ country: "US" }], rules);
  check("a country entry is replaced by the rules' places inside it", country.include.length === 3 && country.replaced[0].by.length === 3);
  const excluded = narrowPlaces([QV, B], { include_locations: [place(null)], exclude_locations: [B] });
  check("an entry the rules exclude is left out", excluded.include.length === 1 && excluded.notSearched[0].why === NOT_SEARCHED_EXCLUDED);
  // New York City's boroughs (169): a rule entry covers its parts, an excluded NYC leaves them out, an own NYC place under
  // rules listing some boroughs is replaced by them as a state is.
  const NYP = (city) => place(city, "NY");
  const nycRule = narrowPlaces([NYP("Brooklyn"), NYP("Manhattan")], { include_locations: [NYP("New York City")], exclude_locations: [] });
  check("an NYC rule covers an own Brooklyn or Manhattan place (its boroughs, 169): kept, and not outside the rules",
    JSON.stringify(nycRule.include.map((e) => e.city)) === JSON.stringify(["Brooklyn", "Manhattan"]) && !nycRule.notSearched.length &&
      outsideRules([NYP("Brooklyn")], { include_locations: [NYP("New York")] }).length === 0);
  const nycOut = narrowPlaces([NYP("Queens"), NYP("Albany")], { include_locations: [place(null, "NY")], exclude_locations: [NYP("New York City")] });
  check("an excluded NYC leaves its boroughs out (an own Queens place not searched), Albany kept",
    JSON.stringify(nycOut.include.map((e) => e.city)) === JSON.stringify(["Albany"]) && nycOut.notSearched[0]?.entry.city === "Queens" &&
      nycOut.notSearched[0].why === NOT_SEARCHED_EXCLUDED);
  const nycOwn = narrowPlaces([NYP("New York City")], { include_locations: [NYP("Brooklyn"), NYP("Queens"), NYP("Albany")], exclude_locations: [NYP("Queens")] });
  check("an own NYC place under rules listing only some boroughs is replaced by those boroughs (an excluded one left out), as a state place is",
    JSON.stringify(nycOwn.include.map((e) => e.city)) === JSON.stringify(["Brooklyn"]) && nycOwn.replaced.length === 1 &&
      nycOwn.replaced[0].entry.city === "New York City" && JSON.stringify(nycOwn.replaced[0].by.map((e) => e.city)) === JSON.stringify(["Brooklyn"]),
    JSON.stringify(nycOwn));
  const nycNone = narrowPlaces([NYP("New York City")], { include_locations: [NYP("Albany")], exclude_locations: [] });
  check("... and under rules with no borough, left out as any city the rules don't cover", !nycNone.include.length && nycNone.notSearched[0]?.why === NOT_SEARCHED);
  const none = narrowPlaces([QV, F], null);
  const empty = narrowPlaces([QV, F], { include_locations: [], exclude_locations: [] });
  check("a client whose rules hold no include places (no row, or none) is not narrowed",
    none.include.length === 2 && !none.narrowed && empty.include.length === 2 && !empty.notSearched.length);
  const starter = { items: ["quux diner"], version: 1, source: "made up", sha256: null, seeded_at: null, updatedAt: "s1", loaded: true };
  const row = { client_tag: "LITEST_N", kind: "people", include_locations: [F], exclude_locations: [], unplaced: [], exclude_keywords: ["quux diner"], notes: [], flags: [], source: "manual", copied_from: null, version: "r1" };
  const blocked = resolveLinkedin({ tag: "LITEST_N", kind: "people", row, targeting: { ...rules, version: "t1" }, starter, saved: null });
  const blockedReq = linkedinPeopleRequests({ effective: blocked, geo: GEO });
  check("narrowing that leaves no place blocks the search, with that reason; nothing is searched",
    blocked.blockers.some((b) => /None of LITEST_N's 1 LinkedIn people places is inside its sending rules/.test(b)) && blockedReq.requests.length === 0 &&
      !blockedReq.blockers.some((b) => /hold no places/.test(b)));
  check("the stored lists stay exactly as saved", JSON.stringify(blocked.own.include_locations) === JSON.stringify([F]) && blocked.search.include.length === 0);
  const ok = resolveLinkedin({ tag: "LITEST_N", kind: "people", row: { ...row, include_locations: [QV, F] }, targeting: { ...rules, version: "t1" }, starter, saved: null });
  const okReq = linkedinPeopleRequests({ effective: ok, geo: GEO });
  check("the request sends only the places searched, and lists those not searched",
    okReq.requests.every((b) => JSON.stringify(b.contact.location.any.include) === JSON.stringify(["Quuxville, Zedland"])) && okReq.report.linkedin.notSearched.length === 1 &&
      linkedinRunFilters(ok).places_not_searched[0].entry.city === "Farville" && okReq.notes.some((x) => /not searched: outside the client's sending rules/.test(x)));
  const otherRules = resolveLinkedin({ tag: "LITEST_N", kind: "people", row: { ...row, include_locations: [QV, F] }, targeting: { ...rules, version: "t2" }, starter, saved: null });
  check("a change of the rules changes the version a run compares", otherRules.version !== ok.version && otherRules.versions.own === ok.versions.own);

  section("A10. O1: every keyword enforced after the pull");
  const fillers = Array.from({ length: 60 }, (_, i) => `quuxfill${String(i).padStart(2, "0")}`);
  const k = keywordsFor([...fillers, "quux gadget emporium"]);
  check("a keyword over AI Ark's request limit is checked after the pull, and kept in the union", k.checkedAfter.includes("quux gadget emporium") && k.union.includes("quux gadget emporium") && !k.sent.includes("quux gadget emporium"));
  const unionLower = k.union.map((x) => x.toLowerCase());
  check("the after-pull matcher finds it as whole words, as AI Ark does: in the name, the industry and the description",
    companyKeywordHit({ company: "The Quux Gadget Emporium LLC", industry: "", description: "" }, unionLower)?.label === "company name" &&
      companyKeywordHit({ company: "Acme", industry: "Quux Gadget Emporium Services", description: "" }, unionLower)?.label === "industry" &&
      companyKeywordHit({ company: "Acme", industry: "", description: "We are the quux gadget emporium of the north." }, unionLower)?.label === "company description" &&
      companyKeywordHit({ company: "Acme", industry: "", description: "megaquux gadget emporium" }, ["quux gadget emporium"]) === null);
  const shortKw = ["pub", "spa", "housing", "mechanic", "hospital", "technology", "bank", "bar"];
  check("a short keyword never matches inside a longer word, so no whole industry goes (\"pub\" is not Public Safety, \"housing\" not Warehousing)",
    ["Public Relations and Communications Services", "Book and Periodical Publishing", "Public Safety", "Aviation and Aerospace Component Manufacturing",
      "Mechanical Or Industrial Engineering", "Warehousing and Storage", "Hospitality", "Biotechnology Research", "Banking"]
      .every((industry) => companyKeywordHit({ company: "Acme", industry, description: "" }, shortKw) === null) &&
      companyKeywordHit({ company: "Barquux Innovation Center", industry: "", description: "" }, shortKw) === null);
  check("... and finds the whole word wherever it is: a bar's name, a pub in the description, a plural only when listed",
    companyKeywordHit({ company: "Joe's Bar & Grill", industry: "", description: "" }, shortKw)?.term === "bar" &&
      companyKeywordHit({ company: "Acme", industry: "", description: "A family pub since 1990." }, shortKw)?.label === "company description" &&
      companyKeywordHit({ company: "Acme", industry: "Facilities Services", description: "" }, ["facilities service"]) === null &&
      companyKeywordHit({ company: "Acme", industry: "Facilities Services", description: "" }, ["facilities services"])?.label === "industry");
  const wordPairs = [["Joe's Bar & Grill", "bar"], ["Barbershop", "bar"], ["City.gov services", ".gov"], ["Warehousing and Storage", "housing"], ["Quux-Gadget Emporium", "quux gadget"], ["Remote Sensing Labs", "Remote"]];
  check("it agrees with AI Ark's WORD match as the request builders model it (hasWords)",
    wordPairs.every(([t, kw]) => Boolean(companyKeywordHit({ company: t, industry: "", description: "" }, [kw.toLowerCase()])) === hasWords(t, kw)));
  check("the client's sheet terms keep the lead database's match in the name and industry (migration 163: 5 characters or fewer as a whole word, longer anywhere)",
    companyTermHit({ company: "Acme", industry: "Public Safety", description: "" }, ["pub"]) === null &&
      companyTermHit({ company: "Barbershop Co", industry: "", description: "" }, ["bar"]) === null &&
      companyTermHit({ company: "Acme", industry: "Joe's Pub", description: "" }, ["pub"])?.label === "industry" &&
      companyTermHit({ company: "Quuxbarbershop Co", industry: "", description: "" }, ["barbershop"])?.label === "company name");

  section("A11. The pick of a LinkedIn run (pure)");
  const cand = (id, company, seq, extra = {}) => ({ person_id: id, company_id: company, verdict: "candidate", track: null, rank: null, seq, ...extra });
  const rows = [
    cand("p1", "c1", 5), cand("p2", "c1", 1), cand("p3", "c1", 9, { track: "ceo", rank: 0 }), cand("p4", "c1", 2, { track: "operations", rank: 3 }),
    cand("p5", "c2", 0), cand("p6", "c2", 3), cand("p7", "c2", 4, { verdict: "bought_before", copy_ok: true }), cand("p8", "c2", 6, { verdict: "bought_before", copy_ok: false }),
    cand("p9", "c3", 7, { verdict: "outside" }), cand("p10", null, 8, { verdict: "no_company" }),
  ];
  const picks = pickArea(rows, { room: (c) => (c === "c1" ? 3 : 2), maxBuys: 100 });
  const of = (c) => picks.filter((x) => x.company_id === c).map((x) => x.person_id);
  check("track holders first (track order, then rank), then AI Ark's order", JSON.stringify(of("c1")) === JSON.stringify(["p4", "p3", "p2"]));
  check("at most the room a company has; a bought-before person with an email is picked to copy, one without never",
    JSON.stringify(of("c2")) === JSON.stringify(["p5", "p6"]) && !picks.some((x) => x.person_id === "p8"));
  check("every company's first before any second", JSON.stringify(picks.map((x) => x.person_id).slice(0, 2)) === JSON.stringify(["p5", "p4"]));
  check("outside, no-company and other verdicts are never picked", !picks.some((x) => ["p9", "p10"].includes(x.person_id)));
  const capped = pickArea(rows, { room: () => 13, maxBuys: 3 });
  check("at most max_people to buy; copies are free and not counted", capped.filter((x) => x.buy).length === 3 && capped.some((x) => x.person_id === "p7" && !x.buy));
  check("a company with no room left gets nobody", pickArea(rows, { room: (c) => (c === "c1" ? 0 : 2), maxBuys: 100 }).every((x) => x.company_id !== "c1"));

  section("A12. A LinkedIn Look buys by role, and no owners of tiny companies (2026-12-08)");
  const roleRows = [
    cand("o1", "small", 1, { track: "ceo", rank: 0, staff: 4 }),
    cand("o2", "big", 2, { track: "ceo", rank: 0, staff: 120 }),
    cand("f1", "big", 3, { track: "facility_office", rank: 0, staff: 120 }),
    cand("op1", "big", 4, { track: "operations", rank: 0, staff: 120 }),
    cand("x1", "big", 5, { track: null, staff: 120 }),
    cand("o3", "unsized", 6, { track: "ceo", rank: 0, staff: null }),
    cand("oc", "small2", 7, { verdict: "bought_before", copy_ok: true, track: "ceo", rank: 0, staff: 3 }),
    cand("f2", "small3", 8, { track: "facility_office", rank: 0, staff: 5 }),
  ];
  const byRole = pickArea(roleRows, { room: () => 13, maxBuys: 100, order: AREA_PICK_ORDER, skip: smallCompanyOwner });
  check("at one company: facility and office first, then operations, then owners, then the client's other titles",
    JSON.stringify(byRole.filter((x) => x.company_id === "big").map((x) => x.person_id)) === JSON.stringify(["f1", "op1", "o2", "x1"]), JSON.stringify(byRole));
  check("an owner or CEO at a company under 11 staff is neither bought nor copied", !byRole.some((x) => ["o1", "oc"].includes(x.person_id)));
  check("  … but other roles at a small company are, and an owner at a company of unknown size is kept", byRole.some((x) => x.person_id === "f2") && byRole.some((x) => x.person_id === "o3"));
  check("the line is 11 staff: 10 is small, 11 is not; only owners and CEOs", smallCompanyOwner({ track: "ceo", staff: 10 }) && !smallCompanyOwner({ track: "ceo", staff: 11 }) && !smallCompanyOwner({ track: "facility_office", staff: 2 }) && !smallCompanyOwner({ track: "ceo", staff: null }));
  check("without the options, the old order and no skip (AI Ark tab runs are unchanged)",
    JSON.stringify(pickArea(roleRows, { room: () => 13, maxBuys: 100 }).filter((x) => x.company_id === "big").map((x) => x.person_id)) === JSON.stringify(["op1", "f1", "o2", "x1"]) &&
      pickArea(roleRows, { room: () => 13, maxBuys: 100 }).some((x) => x.person_id === "o1"));
}

// ── Q. Each client's own Clay search lists (migration 147) ──────────────────

/** A made-up Clay copy with profiles, named lists and searches (invented values only), for the rebuild. */
function madeUpClayCopy() {
  return {
    profiles: {
      "p-people": {
        kind: "people",
        settings: {
          titles: { base: "titles.Q" }, exclude_titles: { base: "exclude_titles.Q" }, title_mode: "smart", seniority: null,
          industries_exclude: { base: "industries.Q" }, sizes: ["2-10", "11-50", "51-200"], countries: ["United States"], limit: 25000, limit_per_company: 13,
        },
      },
      "p-companies": { kind: "companies", settings: { industries_exclude: { base: "industries.Q" }, sizes: ["2-10", "11-50", "10,001+"], countries: ["United States"], limit: 25000 } },
    },
    lists: {
      "titles.Q": { items: ["Quux Manager", "Quux Director", "Quux Supervisor"] },
      "titles.Q2": ["Zorb Lead"],
      "exclude_titles.Q": ["Quux Intern", "Quux Student"],
      "industries.Q": ["Facilities Services", "Government Relations", "Courts of Law", "Food & Beverages"],
    },
    clients: {
      LITEST_CL: {
        lists: { seniority: ["Owner", "C-Suite", "Certified"], kw: ["quux things"] },
        searches: [
          {
            kind: "people", source_id: "s_q_people", profile: "p-people",
            delta: { titles: { add: ["Zorb Captain"], remove: ["quux  supervisor"] }, exclude_titles: null, seniority: "@seniority", limit_per_company: 7, keywords_include: "@kw" },
            clay_form: { fields: { title_mode: "contain" }, clay_only: { cluster_count: 5 } },
          },
          {
            kind: "companies", source_id: "s_q_companies", profile: "p-companies", delta: { sizes: { from_size_split: true } },
            size_split: { parts: [{ source_id: "s_q_companies", sizes: ["51-200", "201-500"] }, { source_id: "s_q_other", sizes: ["1"] }] },
          },
          { kind: "people", source_id: "s_q_base", profile: "p-people", delta: { titles: { base: "titles.Q2" }, industries_exclude: { base: "industries.MISSING" } } },
        ],
      },
    },
  };
}

function partQ() {
  section("Q1. AI Ark's industry list and LinkedIn's renames (migration 147)");
  check("the catalog: 902 values, once each, all lower case",
    AIARK_INDUSTRIES.length === 902 && new Set(AIARK_INDUSTRIES).size === 902 && AIARK_INDUSTRIES.every((v) => v === v.toLowerCase()));
  check("every rename names a catalog value", Object.values(LINKEDIN_RENAMES).every((v) => AIARK_INDUSTRIES.includes(v)));
  const ind = (n) => JSON.stringify(aiarkIndustry(n));
  check("a name AI Ark has: the same value; a rename: AI Ark's name for the same industry; a finer industry: none",
    ind("Facilities Services") === '{"value":"facilities services","how":"same"}' && ind("Government Relations") === '{"value":"government relations services","how":"renamed"}' &&
      ind("Food & Beverages") === '{"value":"food and beverage services","how":"renamed"}' && aiarkIndustry("Courts of Law") === null && aiarkIndustry("") === null);

  section("Q2. A Clay search rebuilt from the copy: profile, delta, clay_form");
  const copy = madeUpClayCopy();
  const people = rebuildClaySearch(copy, "s_q_people");
  check("the base list less 'remove' (matched trimmed, case-folded, spaces collapsed), then 'add'",
    JSON.stringify(people?.settings.titles) === JSON.stringify(["Quux Manager", "Quux Director", "Zorb Captain"]), JSON.stringify(people?.settings.titles));
  check("null unsets the profile's list; '@name' is the client's own list; a plain value replaces; clay_form.fields last",
    people.settings.exclude_titles === null && JSON.stringify(people.settings.seniority) === JSON.stringify(["Owner", "C-Suite", "Certified"]) &&
      people.settings.limit_per_company === 7 && people.settings.title_mode === "contain" && people.settings.countries[0] === "United States" && people.tag === "LITEST_CL");
  const companies = rebuildClaySearch(copy, "s_q_companies");
  check("from_size_split: the sizes of the split's part that is this search", JSON.stringify(companies?.settings.sizes) === JSON.stringify(["51-200", "201-500"]));
  const based = rebuildClaySearch(copy, "s_q_base");
  check("a delta's own base list; a list the copy lacks is named, never guessed",
    JSON.stringify(based?.settings.titles) === JSON.stringify(["Zorb Lead"]) && JSON.stringify(based.unresolved) === JSON.stringify(["industries_exclude"]) &&
      based.settings.industries_exclude?.length === 0);
  check("a search the copy doesn't hold: null", rebuildClaySearch(copy, "s_nowhere") === null && findClaySearch(copy, null) === null);

  section("Q3. Into AI Ark's filters");
  const fp = clayFiltersFrom(people.settings, { kind: "people" });
  check("titles and 'contain' as a WORD match, titles left out unset, people a company kept",
    fp.title_mode === "WORD" && fp.titles.length === 3 && fp.exclude_titles.length === 0 && fp.people_per_company === 7);
  check("seniority as AI Ark's levels, a level it lacks not sent; keywords to find not carried over",
    JSON.stringify(fp.seniority) === JSON.stringify(["owner", "c_suite"]) && fp.not_sent.some((x) => x.field === "seniority" && x.value === "Certified") &&
      fp.not_sent.some((x) => x.field === "keywords_include" && x.value === "quux things"));
  check("touching size bands joined into one AI Ark range", JSON.stringify(fp.employee_bands) === JSON.stringify([{ start: 2, end: 200 }]));
  check("industries left out: AI Ark's values, renames under its name, a finer one not sent with why",
    JSON.stringify(fp.exclude_industries) === JSON.stringify(["facilities services", "government relations services", "food and beverage services"]) &&
      fp.renamed.length === 2 && fp.renamed[0].from === "Government Relations" &&
      fp.not_sent.some((x) => x.field === "industries_exclude" && x.value === "Courts of Law" && /no industry of this name/.test(x.why)));
  const fc = clayFiltersFrom(companies.settings, { kind: "companies" });
  check("a companies search: sizes and industries only",
    fc.titles.length === 0 && fc.people_per_company === null && JSON.stringify(fc.employee_bands) === JSON.stringify([{ start: 51, end: 500 }]) && fc.exclude_industries.length === 3);
  check("title modes: exact keyword match is STRICT, none set is SMART",
    clayFiltersFrom({ titles: ["Quux"], title_exact_keyword_match: true }, { kind: "people" }).title_mode === "STRICT" &&
      clayFiltersFrom({ titles: ["Quux"] }, { kind: "people" }).title_mode === "SMART");
  const b = (sizes, o) => JSON.stringify(bandsFrom(sizes, o).bands);
  check("size bands: gaps kept apart, the open top band, an employee range clips them, a range alone, a label that isn't one named",
    b(["1", "11-50", "10,001+"]) === '[{"start":1,"end":1},{"start":11,"end":50},{"start":10001}]' &&
      b(["2-10", "11-50", "51-200"], { min: 5, max: 100 }) === '[{"start":5,"end":100}]' && b([], { min: 4, max: 900 }) === '[{"start":4,"end":900}]' &&
      bandsFrom(["huge"]).notSent[0]?.value === "huge");
  check("people a company outside 1 to 100: not kept",
    clayFiltersFrom({ titles: ["Q"], limit_per_company: 0 }, { kind: "people" }).people_per_company === null &&
      clayFiltersFrom({ titles: ["Q"], limit_per_company: 101 }, { kind: "people" }).people_per_company === null);
  const stored = clayFiltersOf({ ...fp, titles: [" Quux Manager ", "quux manager"], people_per_company: 500 });
  check("the stored value checked: cleaned, people a company out of range dropped; nothing stored: null",
    stored?.value.titles.length === 1 && stored.peoplePerCompany === null && stored.notSent.length === fp.not_sent.length &&
      clayFiltersOf(null) === null && clayFiltersOf([1]) === null && clayFiltersOf("x") === null);

  section("Q4. The resolver and the requests use a client's Clay lists, after a save on the AI Ark tab (P3)");
  const rules = { include_locations: [place("Quuxville")], exclude_locations: [], version: "rules-q" };
  const starter = { items: ["quux diner"], version: 1, source: "made up", sha256: null, seeded_at: null, updatedAt: "starter-q", loaded: true };
  const rowOf = (kind, clay) => ({
    client_tag: "LITEST_Q", kind, include_locations: [place("Quuxville")], exclude_locations: [], unplaced: [], exclude_keywords: ["quuxable diner"],
    notes: [], flags: [], source: "clay", copied_from: null, clay_filters: clay, version: `row-${kind}`,
  });
  const savedFilters = { ...EMPTY_PEOPLE_FILTERS, titles: ["Saved Quux"], version: "saved-q" };
  const ep = resolveLinkedin({ tag: "LITEST_Q", kind: "people", row: rowOf("people", fp), targeting: rules, starter, saved: null, clientType: "Cleaning" });
  check("a row with Clay lists and nothing saved: they replace the standard ones",
    ep.filters.from === "clay" && JSON.stringify(ep.filters.value.titles) === JSON.stringify(fp.titles) && ep.filters.peoplePerCompany === 7 &&
      ep.filters.notSent.length === fp.not_sent.length && ep.filters.renamed.length === 2 && ep.filters.clayStored === true);
  check("... the standard keywords still go", ep.keywords.standard.length > 0 && ep.keywords.union.includes("quuxable diner"));
  const underSave = resolveLinkedin({ tag: "LITEST_Q", kind: "people", row: rowOf("people", fp), targeting: rules, starter, saved: savedFilters, clientType: "Cleaning" });
  check("a save on the AI Ark tab comes first (P3; before, the Clay lists won): its titles, no Clay value shown as not sent",
    underSave.filters.from === "saved" && JSON.stringify(underSave.filters.value.titles) === '["Saved Quux"]' && underSave.filters.notSent.length === 0 &&
      underSave.filters.renamed.length === 0 && underSave.filters.clayStored === true && underSave.version.endsWith("|filters:saved-q"));
  check("... the Clay search's people a company stays under a save, which holds none", underSave.filters.peoplePerCompany === 7);
  const none = resolveLinkedin({ tag: "LITEST_Q", kind: "people", row: rowOf("people", null), targeting: rules, starter, saved: savedFilters, clientType: "Cleaning" });
  check("a row without them: as before (saved, else standard)",
    none.filters.from === "saved" && none.filters.peoplePerCompany === null && none.filters.notSent.length === 0 && none.filters.clayStored === false);
  check("the AI Ark searches' rule reads them only when handed them (a client on \"Clay lists in AI Ark searches\"), after a save",
    filtersFor(savedFilters, { clientType: "Cleaning", scope: "ai_ark" }).from === "saved" && filtersFor(null, { clientType: "Cleaning", scope: "ai_ark" }).from === "cleaning" &&
      filtersFor(null, { clientType: "Cleaning", scope: "ai_ark", clay: clayFiltersOf(fp) }).from === "clay" &&
      filtersFor(savedFilters, { clientType: "Cleaning", scope: "ai_ark", clay: clayFiltersOf(fp) }).from === "saved");
  const pr = linkedinPeopleRequests({ effective: ep, geo: GEO });
  const body = JSON.stringify(pr.requests);
  check("the people search sends the Clay titles with their match, sizes and industries left out, nothing of the saved filters or not sent",
    pr.requests.length > 0 && body.includes("Zorb Captain") && body.includes('"mode":"WORD"') && body.includes('"range":[{"start":2,"end":200}]') &&
      body.includes("government relations services") && !body.includes("Saved Quux") && !body.includes("Courts of Law"),
    pr.blockers.join("; "));
  const ec = resolveLinkedin({ tag: "LITEST_Q", kind: "companies", row: rowOf("companies", fc), targeting: rules, starter, saved: null, clientType: "Cleaning" });
  const cr = linkedinCompanyRequests({ effective: ec, geo: GEO });
  const cbody = JSON.stringify(cr.requests);
  check("the company search sends the Clay sizes and industries left out",
    cr.requests.length > 0 && cbody.includes('"range":[{"start":51,"end":500}]') && cbody.includes("food and beverage services"), cr.blockers.join("; "));

  section("Q7. LinkedIn's order is the AI Ark searches' (P3): a save first, the Clay lists second, the standard lists third");
  const comp = competitorsFrom({ id: "l7", name: "Janitorial & facility-service competitors", items: ["quux mop crew", "zorb floor care"] });
  const savedRow = { ...EMPTY_PEOPLE_FILTERS, titles: ["Saved Quux"], employee_bands: [{ start: 3, end: 30 }], exclude_industries: ["dental"], version: "saved-7" };
  const resolve = (kind, clay, saved, clientType = "Cleaning") =>
    resolveLinkedin({ tag: "LITEST_Q7", kind, row: rowOf(kind, clay), targeting: rules, starter, saved, clientType, competitors: comp });
  const order = [];
  for (const kind of ["people", "companies"]) {
    const clay = kind === "people" ? fp : fc;
    for (const type of ["Cleaning", "OS"]) {
      order.push(`${kind}/${type}:${resolve(kind, clay, savedRow, type).filters.from},${resolve(kind, clay, null, type).filters.from},${resolve(kind, null, null, type).filters.from}`);
    }
  }
  check("for people and company searches, whatever the client's type: saved, then clay, then the standard lists",
    order.every((x) => x.endsWith(":saved,clay,cleaning")), order.join(" | "));
  const sentOf = (e) => {
    const built = e.kind === "people" ? linkedinPeopleRequests({ effective: e, geo: GEO }) : linkedinCompanyRequests({ effective: e, geo: GEO });
    return { built, body: JSON.stringify(built.requests) };
  };
  const gaps = [];
  for (const kind of ["people", "companies"]) {
    const clay = kind === "people" ? fp : fc;
    for (const [label, e] of [["a save", resolve(kind, clay, savedRow)], ["the Clay lists", resolve(kind, clay, null)], ["the standard lists", resolve(kind, null, null)]]) {
      const { built } = sentOf(e);
      const kws = built.requests.map((q) => q.account?.keyword?.any?.exclude?.content ?? []);
      const places = built.requests.flatMap((q) => (kind === "people" ? q.contact?.location?.any?.include : q.account?.location?.any?.include) ?? []);
      const ok = built.requests.length > 0 && kws.every((kw) => ["quux mop crew", "zorb floor care", "quuxable diner", ...CLEANING_EXCLUDE_KEYWORDS].every((t) => kw.some((k) => hasWords(t, k)))) &&
        places.length > 0 && places.every((x) => x.startsWith("Quuxville")) && built.requests.every((q) => q.account?.type);
      if (!ok) gaps.push(`${kind}, ${label}: ${JSON.stringify({ n: built.requests.length, kw: kws[0]?.slice(-4), places: places.slice(0, 2), blockers: built.blockers })}`);
    }
  }
  check("whichever lists are used: the standard keywords, the competitors list, the client's own keywords, company types and its places in every search",
    gaps.length === 0, gaps.join(" | "));
  const peopleBody = (e) => sentOf(e).body;
  check("the people search sends the save's titles under a save, the Clay titles with nothing saved, the standard titles with neither",
    peopleBody(resolve("people", fp, savedRow)).includes("Saved Quux") && !peopleBody(resolve("people", fp, savedRow)).includes("Zorb Captain") &&
      peopleBody(resolve("people", fp, null)).includes("Zorb Captain") && !peopleBody(resolve("people", fp, null)).includes("Saved Quux") &&
      peopleBody(resolve("people", null, null)).includes(condensePhrases(CLEANING_TITLES)[0]));
  const cs = sentOf(resolve("companies", fc, savedRow)).built.requests[0]?.account;
  check("the company search under a save: the save's size and industries left out, not the Clay ones",
    JSON.stringify(cs?.employeeSize?.range) === '[{"start":3,"end":30}]' && JSON.stringify(cs?.industries?.any?.exclude?.content) === '["dental"]');
}

async function partQdb(geo) {
  section("Q5. Migration 147, the seed's write and a manager's save (rolled back)");
  await rolledBack(async (c) => {
    const st = await addMadeUpCities(c);
    const T = tagOf("CLAYQ");
    await makeClient(c, T, { places: [place("Quuxville", st.state)] });
    const col = (await c.query(`SELECT data_type FROM information_schema.columns WHERE table_name = 'client_linkedin_settings' AND column_name = 'clay_filters'`)).rows[0];
    check("clay_filters: a jsonb column", col?.data_type === "jsonb");
    const lists = clayFiltersFrom(rebuildClaySearch(madeUpClayCopy(), "s_q_people").settings, { kind: "people" });
    const value = {
      include_locations: [place("Quuxville", st.state)], exclude_locations: [], unplaced: [], exclude_keywords: ["quuxable diner"], notes: [], flags: [], copied_from: null,
      clay_filters: lists,
    };
    const prov = { clay_source_id: "s_q_people", clay_campaign: null, clay_set_up_at: "2026-07-01T00:00:00.000Z", clay_fingerprint: null };
    const w1 = await seedLinkedinRow(c, { tag: T, kind: "people", value, provenance: prov, sha256: "f".repeat(64), seededBy: "litest@host", geo });
    const r1 = await readLinkedinRow(c, T, "people");
    check("the seed writes the Clay lists with the row", w1.status === "written" && r1?.clay_filters?.titles?.length === 3 && r1.clay_filters.people_per_company === 7);
    const w2 = await seedLinkedinRow(c, { tag: T, kind: "people", value, provenance: prov, sha256: "f".repeat(64), seededBy: "litest@host", geo });
    check("the same again, read back from jsonb (keys reordered): unchanged", w2.status === "unchanged" && canonJson(r1.clay_filters) === canonJson(lists));
    await c.query("SAVEPOINT q");
    let refused = null;
    try {
      await c.query(`UPDATE client_linkedin_settings SET clay_filters = '[1]'::jsonb WHERE client_tag = $1`, [T]);
    } catch (e) {
      refused = e;
    }
    await c.query("ROLLBACK TO SAVEPOINT q");
    check("the column holds an object or nothing (a check refuses a list)", refused?.code === "23514", refused?.message ?? "no error");
    const live = await linkedinSettingsFor(c, { tag: T, kind: "people" });
    check("read live: the client's LinkedIn people search uses its Clay lists", live.filters.from === "clay" && live.filters.peoplePerCompany === 7);
    await c.query(`INSERT INTO client_people_filters (client_tag, titles, title_mode) VALUES ($1, $2, 'WORD')`, [T, ["Saved Quux By Hand"]]);
    const liveSaved = await linkedinSettingsFor(c, { tag: T, kind: "people" });
    check("... a save on the AI Ark tab comes first (P3): read live, its titles, the Clay search's people a company kept, a new version",
      liveSaved.filters.from === "saved" && JSON.stringify(liveSaved.filters.value.titles) === '["Saved Quux By Hand"]' && liveSaved.filters.peoplePerCompany === 7 &&
        liveSaved.filters.clayStored === true && liveSaved.version !== live.version && liveSaved.versions.own === live.versions.own);
    await c.query(`DELETE FROM client_people_filters WHERE client_tag = $1`, [T]);
    const saved = await saveLinkedinSettings(c, { tag: T, kind: "people", input: { ...ownOf(r1), exclude_keywords: ["quux by hand"] }, version: live.versions.own, userId: randomUUID(), geo });
    const r2 = await readLinkedinRow(c, T, "people");
    check("a manager's save keeps the Clay lists",
      saved.status === 200 && r2.source === "manual" && canonJson(r2.clay_filters) === canonJson(lists) && JSON.stringify(r2.exclude_keywords) === JSON.stringify(["quux by hand"]));

    section("Q6. The Clay lists alone (the seed's --clay-filters-only)");
    const changed = { ...lists, people_per_company: 9 };
    const logN = async () => (await c.query(`SELECT count(*)::int AS n FROM client_linkedin_settings_log WHERE client_tag = $1`, [T])).rows[0].n;
    const n0 = await logN();
    const q1 = await seedClayFilters(c, { tag: T, kind: "people", clayFilters: changed, sha256: "f".repeat(64), seededBy: "litest@host" });
    const r3 = await readLinkedinRow(c, T, "people");
    const last = (await c.query(`SELECT action, seeded_by, before, after FROM client_linkedin_settings_log WHERE client_tag = $1 ORDER BY id DESC LIMIT 1`, [T])).rows[0];
    check("written into a row a person saved, its places and keywords untouched",
      q1.status === "written" && r3.clay_filters.people_per_company === 9 && r3.source === "manual" &&
        JSON.stringify(r3.exclude_keywords) === JSON.stringify(["quux by hand"]) && r3.include_locations.length === 1);
    check("... logged as a seed write: the lists the same before and after, the Clay lists before and after",
      (await logN()) === n0 + 1 && last.action === "seed" && last.seeded_by === "litest@host" && last.before.clay_filters.people_per_company === 7 &&
        last.after.clay_filters.people_per_company === 9 && JSON.stringify(last.before.exclude_keywords) === JSON.stringify(last.after.exclude_keywords));
    const q2 = await seedClayFilters(c, { tag: T, kind: "people", clayFilters: changed, sha256: "f".repeat(64), seededBy: "litest@host" });
    check("the same again: unchanged, nothing logged", q2.status === "unchanged" && (await logN()) === n0 + 1);
    check("no row for the kind: left alone",
      (await seedClayFilters(c, { tag: T, kind: "companies", clayFilters: changed, sha256: "f".repeat(64), seededBy: "x@y" })).status === "no_row" && !(await readLinkedinRow(c, T, "companies")));
    check("no sha256 or no runner: refused",
      (await seedClayFilters(c, { tag: T, kind: "people", clayFilters: changed, sha256: "", seededBy: "x@y" })).status === "refused" &&
        (await seedClayFilters(c, { tag: T, kind: "people", clayFilters: changed, sha256: "f".repeat(64), seededBy: "" })).status === "refused");
    const out = await applyClayFilters(c, { rows: [{ tag: T, kind: "people", value: { clay_filters: null } }, { tag: T, kind: "companies", value: { clay_filters: lists } }] }, { sha256: "f".repeat(64), seededBy: "litest@host" });
    check("a planned row with no Clay lists clears them; a kind with no row is left alone",
      JSON.stringify(out.rows.map((r) => r.status)) === '["written","no_row"]' && (await readLinkedinRow(c, T, "people")).clay_filters === null);
  });
}

// ── C. Builder L1 ───────────────────────────────────────────────────────────

const C_GEO_IDS = 9_990_100_000; // invented cities committed for part C, removed at the end
const created = { pulls: [], runs: [] };
// Pulls and a run a client run starts (migration 156): their rows, and the rows they take over, carry it.
const LINKS = {
  copy: { id: randomUUID(), step: "companies_aiark" },
  page: { id: randomUUID(), step: "companies_aiark" },
  people: { id: randomUUID(), step: "people_linkedin" },
};
const stampsOf = async (ids) => (await all(`SELECT client_run_id::text AS id FROM enrich_rows WHERE id = ANY($1::bigint[]) ORDER BY id`, [ids.map(Number)])).map((r) => r.id);
const quiet = () => {};
const noWait = async () => {};
const demoFor = (tx) => async () => ({ client: createAiArk({ token: DEMO_TOKEN, transport: tx, wait: noWait, rps: 5 }) });
/** A transport over the demo one that records every request body sent. */
const recording = (tx) => {
  const h = async (req) => {
    h.bodies.push({ path: new URL(req.url).pathname, body: req.body ? JSON.parse(req.body) : null });
    return tx(req);
  };
  h.bodies = [];
  h.state = tx.state;
  return h;
};
// Made-up tracks: generic words of the standard titles, never the originals' phrases.
const TRACKS_FIX = {
  order: ["operations", "facility_office", "ceo"],
  operations: { phrases: ["operations"], from: ["C#37"] },
  facility_office: { phrases: ["office"], from: ["C#44"] },
  ceo: { phrases: ["owner", "president"], from: ["C#52"] },
};
const FILLERS = Array.from({ length: 60 }, (_, i) => `quuxfill${String(i).padStart(2, "0")}`);
const settingsOn = ({ companies = [], people = [], linkedin = [], ppc = 13, peopleOver = {}, enabled = true } = {}) =>
  settingsFrom([
    { key: "company_pipeline", value: { enabled: true, tags: companies, min_balance: 0 } },
    { key: "people_pipeline", value: { enabled: true, tags: people, auto_buy: false, pages_per_search: 2, max_people_per_run: 300, min_balance: 0, ...peopleOver } },
    { key: "linkedin_sources", value: { enabled, tags: linkedin, people_per_company: ppc } },
    { key: "people_tracks", value: TRACKS_FIX },
  ]);

async function inPoolTx(fn) {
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

/** The invented cities part C searches, committed in a state that exists (no demo decoy lives there). */
async function addCommittedCities() {
  const states = await all(
    `SELECT country_code, admin1_code, state_code, name FROM geo_admin1 WHERE country_code = 'US' AND state_code NOT IN ('MO', 'ND', 'WY', 'AK', 'MT', 'IL') ORDER BY state_code LIMIT 2`
  );
  const [st, other] = states;
  const cities = [["Quuxville", 900], ["Barville", 70], ["Farville", 40], ["Zorburg", 30], ["Nearburg", 20], ["Saint Quuxbury", 15], ["Mount Quux", 12], ["Ploverton", 300], ["Quillby", 250]];
  let id = C_GEO_IDS;
  for (const [city, population] of cities) {
    await pool.query(`INSERT INTO geo_locations (geoname_id, city, city_key, country_code, admin1_code, population) VALUES ($1, $2, $3, $4, $5, $6)`, [
      id++, city, cityKey(city), st.country_code, st.admin1_code, population,
    ]);
  }
  await pool.query(`INSERT INTO geo_locations (geoname_id, city, city_key, country_code, admin1_code, population) VALUES ($1, 'Quuxville', 'quuxville', $2, $3, 5)`, [
    id++, other.country_code, other.admin1_code,
  ]);
  return { state: st.state_code, stateName: st.name, other: other.state_code, otherName: other.name };
}

async function addTestClient(tag, { type = "Cleaning", places = [], terms = [], variant = true } = {}) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, $3)`, [tag, `LinkedIn test ${tag.slice(PREFIX.length)}`, type]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', $3, false, now())`,
    [tag, JSON.stringify(places), terms]
  );
  // The made-up Clay originals as the client's own variant, so its pipeline tables compile without the real ones.
  if (variant) await seedFixtureVariant(pool, tag);
}

async function newPull(tag, { requests, size, source = "ai_ark", targeting = null, filters = {}, progress = null, clientRun = null }) {
  const run = await inPoolTx((c) => createCompanyRun(c, { tag, mode: "demo", size, filters, requests, source, targeting, progress, clientRun }));
  created.pulls.push(run.id);
  return run;
}
const TERMINAL = new Set(["done", "stopped", "error", "cancelled"]);
async function drivePull(id, clientFor, limit = 400) {
  for (let i = 0; i < limit; i++) {
    const r = await one(`SELECT status FROM aiark_company_runs WHERE id = $1`, [id]);
    if (TERMINAL.has(r.status)) return r.status;
    const worked = await advanceOneCompanyRun({ pool, clientFor, log: quiet });
    if (!worked) await pool.query(`UPDATE aiark_company_runs SET next_run_at = now() WHERE id = $1`, [id]);
  }
  throw new Error(`company pull ${id} did not finish`);
}
async function newPeopleRun(tag, { settings, version = null, maxPeople = null, clientRun = null }) {
  const run = await inPoolTx((c) => createPeopleRun(c, { tag, mode: "demo", source: "linkedin", maxPeople, createdBy: null, settings, version, clientRun }));
  created.runs.push(run.id);
  return run;
}
async function drivePeople(id, clientFor, settings, until = new Set([...TERMINAL, "looked"]), limit = 600) {
  for (let i = 0; i < limit; i++) {
    const r = await one(`SELECT status FROM aiark_people_runs WHERE id = $1`, [id]);
    if (until.has(r.status)) return r.status;
    const worked = await advanceOnePeopleRun({ pool, clientFor, log: quiet, settings, maxBuysPerSlice: 10 });
    if (!worked) await pool.query(`UPDATE aiark_people_runs SET next_run_at = now() WHERE id = $1 AND status IN ('queued', 'running')`, [id]);
  }
  throw new Error(`people run ${id} did not get to ${[...until].join("/")}`);
}
const cellsOf = async (rowId) => Object.fromEntries((await all(`SELECT column_key, value FROM enrich_cells WHERE row_id = $1`, [rowId])).map((x) => [x.column_key, x.value]));
const rowsOfTable = (tableId) => all(`SELECT id, row_key, run_status FROM enrich_rows WHERE table_id = $1 ORDER BY id`, [tableId]);
const placeIn = (e, geoMaps) => placeText(e, geoMaps);
/** Place entries compared by value (jsonb keeps no key order). */
const sameEntries = (a, b) => JSON.stringify((a ?? []).map(canonEntry)) === JSON.stringify((b ?? []).map(canonEntry));
/** A Company Search record of the demo for a place, by index (makeCompany), as AI Ark would return it. */
const demoCompanies = (placeStr, n) => Array.from({ length: n }, (_, i) => makeCompany(placeStr, i));

async function partC() {
  const { geo } = await geoFor(pool);
  const g = await addCommittedCities();
  const QV = { country: "US", state: g.state, city: "Quuxville" };
  const B = { country: "US", state: g.state, city: "Barville" };
  const F = { country: "US", state: g.state, city: "Farville" };
  const Z = { country: "US", state: g.state, city: "Zorburg" };
  const P1 = { country: "US", state: g.state, city: "Ploverton" };
  const P2 = { country: "US", state: g.state, city: "Quillby" };
  const qText = placeIn(QV, geo);
  const bText = placeIn(B, geo);
  const zText = placeIn(Z, geo);
  const p1Text = placeIn(P1, geo);
  const p2Text = placeIn(P2, geo);
  const T_PULL = tagOf("PULL");
  const T_TABPULL = tagOf("AIARKPULL");
  const T_PAGE = tagOf("PAGE");
  const T_PEOPLE = tagOf("PEOPLE");
  const T_WORKER = tagOf("WORKER");
  await addTestClient(T_PULL, { type: "OS", places: [QV, B], terms: ["quuxsheetterm"] });
  await addTestClient(T_TABPULL, { type: "Cleaning", places: [QV, B] });
  await addTestClient(T_PAGE, { type: "Cleaning", places: [Z] });
  await addTestClient(T_PEOPLE, { type: "OS", places: [P1, P2], terms: ["quuxsheetterm"] });
  await addTestClient(T_WORKER, { type: "Cleaning", places: [QV] });
  resetClientChecks();
  const sha = "1".repeat(64);
  const seedRow = (tag, kind, value) => inPoolTx((c) => seedLinkedinRow(c, { tag, kind, value: { exclude_locations: [], unplaced: [], notes: [], flags: [], copied_from: null, ...value }, provenance: {}, sha256: sha, seededBy: "litest@host", geo }));

  // ── C1 to C4: a LinkedIn company pull ────────────────────────────────────
  section("C1. A LinkedIn company pull: its source, kind and label; the copy by head-office keys from the places searched");
  const tx = createDemoTransport({ companiesPerPlace: 12 });
  const laReq = buildCompanyRequests({ targeting: { include_locations: [QV, B], exclude_locations: [], exclude_terms: [] }, filters: CLEANING_DEFAULTS, geo, cleaning: true });
  const laRun = await newPull(T_TABPULL, { requests: laReq.requests, size: 8 });
  check("an AI Ark pull first fills the registry (the copy's source)", (await drivePull(laRun.id, demoFor(tx))) === "done");
  const laReg = await all(`SELECT company_id, hq_keys, place_keys FROM aiark_companies WHERE run_id = $1`, [laRun.id]);
  check("a bought page stores each company's head-office keys in the registry (hq_keys)", laReg.length > 0 && laReg.every((r) => Array.isArray(r.hq_keys)), `${laReg.length} registered`);
  const laRow = await one(`SELECT source, source_id, filters FROM aiark_company_runs WHERE id = $1`, [laRun.id]);
  const laSource = await one(`SELECT kind, label FROM enrich_sources WHERE id = $1`, [laRow.source_id]);
  const laLinkedinCells = await one(`SELECT count(*)::int AS n FROM enrich_cells c JOIN enrich_rows r ON r.id = c.row_id WHERE r.source_id = $1 AND c.column_key IN ('hq_only', 'linkedin_run')`, [laRow.source_id]);
  check("an AI Ark pull is as before: source ai_ark, kind ai_ark, no head-office copy, its rows without the LinkedIn inputs",
    laRow.source === "ai_ark" && laSource.kind === "ai_ark" && laSource.label.startsWith("AI Ark company pull") && !("hq" in laRow.filters.copy) && laLinkedinCells.n === 0);
  await pool.query(`UPDATE aiark_companies SET hq_keys = NULL WHERE run_id = $1`, [laRun.id]);

  // The keyword AI Ark's request can't take: the name of a company the LinkedIn search will return.
  const lcBase = { include_locations: [QV, B, F, { country: "US", state: g.other }], exclude_keywords: FILLERS };
  await seedRow(T_PULL, "companies", lcBase);
  let eff = await linkedinSettingsFor(pool, { tag: T_PULL, kind: "companies" });
  let built = linkedinCompanyRequests({ effective: eff, geo });
  const acct = built.requests[0]?.account ?? {};
  const inside = (c) => [qText, bText].some((p) => officeInPlace(c.location.headquarter, p));
  const pool12 = [...demoCompanies(qText, 12), ...demoCompanies(bText, 12)].filter((c) => !excludedByAccount(c, acct) && inside(c));
  const target = pool12.find((c) => c.summary.name.split(/\s+/).length >= 3 && !pool12.some((o) => o.id !== c.id && o.summary.name.toLowerCase().includes(c.summary.name.toLowerCase())));
  const nameKeyword = target ? target.summary.name.toLowerCase() : "quux never matching phrase";
  await pool.query(`DELETE FROM client_linkedin_settings_log WHERE client_tag = $1`, [T_PULL]);
  await pool.query(`DELETE FROM client_linkedin_settings WHERE client_tag = $1`, [T_PULL]);
  await seedRow(T_PULL, "companies", { ...lcBase, exclude_keywords: [...FILLERS, nameKeyword] });
  eff = await linkedinSettingsFor(pool, { tag: T_PULL, kind: "companies" });
  const sentBefore = JSON.stringify(acct.keyword?.any?.exclude?.content ?? []);
  built = linkedinCompanyRequests({ effective: eff, geo });
  check("the test's keyword is one AI Ark's request can't take (checked after the pull), and the request is the same without it",
    Boolean(target) && eff.keywords.checkedAfter.includes(nameKeyword) && !eff.keywords.sent.includes(nameKeyword) && JSON.stringify(built.requests[0].account.keyword.any.exclude.content) === sentBefore,
    target ? "" : "no demo company fits");
  check("O2: the pull searches only the places the sending rules allow; the others are listed, the stored lists unchanged",
    built.requests.length === 1 && JSON.stringify(built.requests[0].account.location.any.include) === JSON.stringify([qText, bText]) &&
      eff.search.notSearched.length === 2 && eff.own.include_locations.length === 4 && built.notes.some((x) => /not searched: outside the client's sending rules/.test(x)));
  let refusedNoTargeting = null;
  try {
    await inPoolTx((c) => createCompanyRun(c, { tag: T_PULL, mode: "demo", size: 5, filters: { linkedin: linkedinRunFilters(eff) }, requests: built.requests, source: "linkedin" }));
  } catch (e) {
    refusedNoTargeting = e;
  }
  let refusedNoKeywords = null;
  try {
    await inPoolTx((c) => createCompanyRun(c, { tag: T_PULL, mode: "demo", size: 5, filters: {}, requests: built.requests, source: "linkedin", targeting: built.targeting }));
  } catch (e) {
    refusedNoKeywords = e;
  }
  check("a LinkedIn pull is refused without the rules its search was built from, or without its keywords", /needs the rules/.test(refusedNoTargeting?.message ?? "") && /filters\.linkedin/.test(refusedNoKeywords?.message ?? ""));
  const lcTx = recording(tx);
  const lcRun = await newPull(T_PULL, { requests: built.requests, size: 60, source: "linkedin", targeting: built.targeting, filters: { linkedin: linkedinRunFilters(eff), notes: built.notes } });
  const lcStatus = await drivePull(lcRun.id, demoFor(lcTx));
  const lcRow = await one(`SELECT * FROM aiark_company_runs WHERE id = $1`, [lcRun.id]);
  const lcBought = await one(`SELECT kind, label FROM enrich_sources WHERE id = $1`, [lcRow.source_id]);
  check("the pull: source linkedin, its bought rows' source kind linkedin and label", lcStatus === "done" && lcRow.source === "linkedin" && lcBought.kind === "linkedin" && lcBought.label.startsWith(LINKEDIN_LABELS.companyPull), JSON.stringify({ lcStatus, err: lcRow.last_error }));
  check("O2: every Company Search it sent asked only for the places searched",
    lcTx.bodies.filter((x) => x.path.endsWith("/v1/companies")).every((x) => JSON.stringify(x.body.account.location.any.include) === JSON.stringify([qText, bText])) && lcTx.bodies.some((x) => x.path.endsWith("/v1/companies")));
  const lcRows = await all(
    `SELECT r.id, r.row_key, r.source_id, (SELECT value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'source') AS source,
            (SELECT value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'hq_only') AS hq_only,
            (SELECT value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'linkedin_run') AS linkedin_run
       FROM enrich_rows r WHERE r.table_id = $1`,
    [lcRow.table_id]
  );
  const copiedRows = lcRows.filter((r) => r.source_id === lcRow.registry_source_id);
  const boughtRows = lcRows.filter((r) => r.source_id === lcRow.source_id);
  check("copied rows: free from the registry, with the copied label, hq_only and the pull's id",
    copiedRows.length > 0 && copiedRows.every((r) => r.source === LINKEDIN_LABELS.companyRowsCopied && r.hq_only === "true" && r.linkedin_run === lcRun.id), `${copiedRows.length} copied`);
  check("bought rows: the LinkedIn companies label, hq_only and the pull's id",
    boughtRows.length > 0 && boughtRows.every((r) => r.source === LINKEDIN_LABELS.companyRows && r.hq_only === "true" && r.linkedin_run === lcRun.id), `${boughtRows.length} bought`);
  const refilled = await all(`SELECT company_id, hq_keys FROM aiark_companies WHERE run_id = $1`, [laRun.id]);
  check("the copy filled the head-office keys of registry rows that had none", refilled.every((r) => Array.isArray(r.hq_keys)), JSON.stringify(refilled.filter((r) => !r.hq_keys).length));
  const includeKeys = new Set(lcRow.filters.copy.include);
  const copiedIds = copiedRows.map((r) => r.row_key.slice(6));
  const copiedHq = await all(`SELECT company_id, hq_keys FROM aiark_companies WHERE company_id = ANY($1::text[])`, [copiedIds]);
  const branchOnly = refilled.filter((r) => !(r.hq_keys ?? []).some((k) => includeKeys.has(k)));
  check("the copy took only companies headquartered in the places (filters.copy.hq)",
    lcRow.filters.copy.hq === true && copiedHq.every((r) => (r.hq_keys ?? []).some((k) => includeKeys.has(k))) && branchOnly.every((r) => !copiedIds.includes(r.company_id)));

  section("C2. Head offices only: hq_only rows and client_office");
  const columns = await all(`SELECT key, inputs FROM enrich_columns WHERE table_id = $1 AND key IN ('office', 'rule_match', 'hq_only', 'linkedin_run')`, [lcRow.table_id]);
  const colOf = (k) => columns.find((x) => x.key === k);
  check("the template's office step reads hq_only and its exclusion step the pull's id", colOf("office")?.inputs?.hq_only === "{{hq_only}}" && colOf("rule_match")?.inputs?.linkedin_run === "{{linkedin_run}}" && Boolean(colOf("hq_only")) && Boolean(colOf("linkedin_run")));
  const office = (o, extra = {}) => ({ street: "1 Main Street", country: "United States", ...o, ...extra });
  const hqOut = office({ city: "Bismarck", state: "North Dakota" }, { hq: true });
  const branchIn = office({ city: "Quuxville", state: g.stateName });
  const hqIn = office({ city: "Barville", state: g.stateName }, { hq: true });
  const judge = (offices, hqOnly) => COMPANY_ACTIONS.client_office.run({ inputs: { offices: JSON.stringify(offices), ...(hqOnly ? { hq_only: "true" } : {}) }, table: { client_tag: T_PULL }, row: null, db: pool });
  const branchHq = await judge([hqOut, branchIn], true);
  const branchAny = await judge([hqOut, branchIn], false);
  const hqInside = await judge([hqIn, office({ city: "Bismarck", state: "North Dakota" })], true);
  const noHq = await judge([branchIn], true);
  check("a branch-only match on a LinkedIn row: Outside (head office), the branch counted in the note",
    branchHq.display === "Outside (head office)" && branchHq.value.inside === false && branchHq.value.offices_inside === 1 && /an AI Ark pull of the same company would count it/.test(branchHq.note), JSON.stringify(branchHq));
  check("the same company on any other row: inside, by its branch (as before 128)", branchAny.display === "Inside" && branchAny.value.inside === true && branchAny.value.hq === false);
  check("a head office in the area: inside, that office", hqInside.display === "Inside" && hqInside.value.hq === true && hqInside.value.office.city === "Barville");
  check("no head office listed: Can't tell", noHq.display === "Can't tell" && noHq.value.inside === false);
  const lcTable = lcRow.table_id;
  const fakeRec = {
    id: `litest-hqout-${RUN}`.toLowerCase(),
    summary: { name: `Quux Branch Works ${RUN}`, industry: "dental", type: "PRIVATELY_HELD", staff: { total: 20, range: { start: 11, end: 50 } }, description: "A made-up company for the head office check." },
    link: { domain: `branch-${RUN}.${TEST_HOST}`.toLowerCase() },
    location: { headquarter: hqOut, locations: [hqOut, branchIn] },
  };
  const { rows: [fake] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [lcTable, `aiark:${fakeRec.id}`]);
  const fakeInputs = { ...companyInputs(fakeRec, { source: LINKEDIN_LABELS.companyRows }), client_tag: T_PULL, hq_only: "true", linkedin_run: lcRun.id };
  await pool.query(
    `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
    [fake.id, lcTable, JSON.stringify(fakeInputs)]
  );
  const offSettings = settingsFrom([]);
  const fakeWork = await workRow(pool, { calls: {} }, Number(fake.id), { env: {}, settings: offSettings });
  check("a LinkedIn row worked: Outside (head office), the company Outside the client's area, nothing paid",
    fakeWork.cell("office")?.display === "Outside (head office)" && fakeWork.values.company_outcome === "Outside the client's area" && fakeWork.status === "done" && fakeWork.calls === 0,
    JSON.stringify({ office: fakeWork.cell("office")?.display, outcome: fakeWork.values.company_outcome, status: fakeWork.status }));

  section("C2b. O1: every keyword of a LinkedIn pull checked on its rows after the pull");
  const kwRows = [];
  for (const r of boughtRows.concat(copiedRows)) {
    const v = await cellsOf(r.id);
    if (String(v.company ?? "").toLowerCase().includes(nameKeyword)) kwRows.push({ id: r.id, v });
  }
  const anyKw = kwRows[0];
  const ex = anyKw
    ? await CLIENT_ACTIONS.client_exclusions.run({ inputs: { company: anyKw.v.company, industry: anyKw.v.industry, description: anyKw.v.description, linkedin_run: lcRun.id }, table: { client_tag: T_PULL }, row: null, db: pool })
    : null;
  check("a pulled company whose name holds a keyword AI Ark's request couldn't take is Excluded, naming the keyword",
    Boolean(anyKw) && ex?.status === "done" && ex.display === `LinkedIn keyword "${nameKeyword}" in the company name`, JSON.stringify({ found: kwRows.length, ex }));
  const kwWork = anyKw ? await workRow(pool, { calls: {} }, Number(anyKw.id), { env: {}, settings: offSettings }) : null;
  check("... worked end to end: Excluded by the client's rules, not passing, nothing paid and no website checked",
    kwWork?.values?.company_outcome === "Excluded by the client's rules" && kwWork.values.passes_filters === false && kwWork.calls === 0 && net.refused === 0,
    JSON.stringify({ outcome: kwWork?.values?.company_outcome, calls: kwWork?.calls }));
  const sheetOnly = anyKw ? await CLIENT_ACTIONS.client_exclusions.run({ inputs: { company: anyKw.v.company, industry: anyKw.v.industry, description: anyKw.v.description }, table: { client_tag: T_PULL }, row: null, db: pool }) : null;
  const blankRun = anyKw ? await CLIENT_ACTIONS.client_exclusions.run({ inputs: { company: anyKw.v.company, industry: anyKw.v.industry, description: anyKw.v.description, linkedin_run: "" }, table: { client_tag: T_PULL }, row: null, db: pool }) : null;
  check("the same company on a row no LinkedIn pull wrote is judged as before 128: clear, the sheet's terms only",
    sheetOnly?.status === "empty" && JSON.stringify(sheetOnly) === JSON.stringify(blankRun) && /^Clear of the client's 1 exclusion terms$/.test(sheetOnly.note), JSON.stringify(sheetOnly));
  const sheetHit = await CLIENT_ACTIONS.client_exclusions.run({ inputs: { company: "Quuxsheetterm Holdings", industry: "", description: "", linkedin_run: lcRun.id }, table: { client_tag: T_PULL }, row: null, db: pool });
  check("the sheet's own terms still come first, worded as before", sheetHit.display === `"quuxsheetterm" in the company name` && /client's exclusion term/.test(sheetHit.note));

  section("C3. One row per company: a later AI Ark pull takes LinkedIn rows over");
  await pool.query(`UPDATE enrich_rows SET run_status = 'done', claim_token = NULL WHERE table_id = $1`, [lcTable]);
  const beforeRows = await rowsOfTable(lcTable);
  const beforeKeys = beforeRows.map((r) => r.row_key);
  check("a pull no client run started writes its rows with none (156)", beforeRows.length > 0 && (await stampsOf(beforeRows.map((r) => r.id))).every((x) => x === null));
  const lcAiReq = buildCompanyRequests({ targeting: { include_locations: [QV, B], exclude_locations: [], exclude_terms: ["quuxsheetterm"] }, filters: null, geo, cleaning: false });
  const lcAi = await newPull(T_PULL, { requests: lcAiReq.requests, size: 30, clientRun: LINKS.copy });
  await drivePull(lcAi.id, demoFor(tx));
  const afterRows = await rowsOfTable(lcTable);
  const stillHq = await all(`SELECT r.row_key FROM enrich_cells c JOIN enrich_rows r ON r.id = c.row_id WHERE c.table_id = $1 AND c.column_key IN ('hq_only', 'linkedin_run')`, [lcTable]);
  const lcAiRow = await one(`SELECT progress, pulled FROM aiark_company_runs WHERE id = $1`, [lcAi.id]);
  const requeued = afterRows.filter((r) => beforeKeys.includes(r.row_key) && r.run_status === "queued");
  const fakeKey = `aiark:${fakeRec.id}`;
  check("its copy takes over the LinkedIn rows of companies it would take (any office): hq_only and the pull's id cleared, the rows queued again",
    Number(lcAiRow.progress.taken_over ?? 0) > 0 && requeued.length >= Number(lcAiRow.progress.taken_over) && stillHq.some((r) => r.row_key === fakeKey) &&
      stillHq.length < lcRows.filter((r) => r.hq_only).length * 2,
    JSON.stringify({ taken: lcAiRow.progress.taken_over, requeued: requeued.length, left: stillHq.length }));
  check("a company is never written twice", new Set(afterRows.map((r) => r.row_key)).size === afterRows.length && afterRows.length === beforeKeys.length + Number(lcAiRow.pulled));
  const newRows = afterRows.filter((r) => !beforeKeys.includes(r.row_key));
  check("a pull a client run started: the rows it takes over and the rows it writes carry the client run (156)",
    requeued.length > 0 && newRows.length > 0 && (await stampsOf([...requeued, ...newRows].map((r) => r.id))).every((x) => x === LINKS.copy.id));
  // The bought page: a LinkedIn row the copy can't take (not in the registry) that AI Ark returns.
  const lxReq = buildCompanyRequests({ targeting: { include_locations: [Z], exclude_locations: [], exclude_terms: [] }, filters: CLEANING_DEFAULTS, geo, cleaning: true });
  const xRec = demoCompanies(zText, 12).find((c) => !excludedByAccount(c, lxReq.requests[0].account));
  const lxTable = (await inPoolTx((c) => ensurePipelineTables(c, T_PAGE))).companies;
  const { rows: [xRow] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`, [lxTable, `aiark:${xRec.id}`]);
  await pool.query(
    `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display) SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
    [xRow.id, lxTable, JSON.stringify({ ...companyInputs(xRec, { source: LINKEDIN_LABELS.companyRows }), client_tag: T_PAGE, hq_only: "true", linkedin_run: lcRun.id })]
  );
  const lxRun = await newPull(T_PAGE, { requests: lxReq.requests, size: 3, clientRun: LINKS.page });
  await drivePull(lxRun.id, demoFor(createDemoTransport({ companiesPerPlace: 12 })));
  const xCells = await cellsOf(xRow.id);
  const xState = await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [xRow.id]);
  const lxRows = await rowsOfTable(lxTable);
  check("an AI Ark page returning a company a LinkedIn pull wrote clears hq_only and queues the row again; the company is written once",
    !("hq_only" in xCells) && !("linkedin_run" in xCells) && xState.run_status === "queued" && lxRows.filter((r) => r.row_key === `aiark:${xRec.id}`).length === 1, JSON.stringify({ keys: Object.keys(xCells).length, st: xState.run_status }));
  check("... and, the pull started by a client run, the row it took over carries the run (156)", (await stampsOf([xRow.id]))[0] === LINKS.page.id);
  // A LinkedIn pull returning companies already there leaves them as they are.
  const lcAgain = await newPull(T_PULL, { requests: built.requests, size: 60, source: "linkedin", targeting: built.targeting, filters: { linkedin: linkedinRunFilters(eff) } });
  await drivePull(lcAgain.id, demoFor(createDemoTransport({ companiesPerPlace: 12, faults: { ignoreLists: true } })));
  const hqAfter = await all(`SELECT r.row_key FROM enrich_cells c JOIN enrich_rows r ON r.id = c.row_id WHERE c.table_id = $1 AND c.column_key = 'hq_only'`, [lcTable]);
  check("a LinkedIn pull returning a company already in the table leaves its row as it is", hqAfter.every((r) => !beforeKeys.includes(r.row_key) || stillHq.some((s) => s.row_key === r.row_key)));

  section("C4. What the pull keeps of its settings (filters.linkedin)");
  const fl = lcRow.filters.linkedin;
  check("the places searched and those not searched, with why",
    sameEntries(fl.places, [QV, B]) && fl.places_not_searched.length === 2 && fl.places_not_searched.every((x) => /not searched/.test(x.why)),
    JSON.stringify({ places: fl.places, not: fl.places_not_searched }));
  check("the keywords: the whole union the rows are checked against, those sent, those checked after the pull; the version",
    fl.keywords.union.includes(nameKeyword) && fl.keywords.checked_after.includes(nameKeyword) && !fl.keywords.sent.includes(nameKeyword) && !("not_applied" in fl.keywords) && fl.version === eff.version);

  section("C4b. A LinkedIn pull in parts: each part keeps its source, its keywords and the head-office copy");
  {
    const T_CHAIN = tagOf("CHAIN");
    await addTestClient(T_CHAIN, { type: "Cleaning", places: [QV, B] });
    resetClientChecks();
    // The hand-off from one part to the next needs company pulls and the LinkedIn searches on for the client.
    const keep = await all(`SELECT key, value FROM enrich_settings WHERE key IN ('company_pipeline', 'linkedin_sources')`);
    const turnOn = (key) => pool.query(`UPDATE enrich_settings SET value = value || $2::jsonb WHERE key = $1`, [key, JSON.stringify({ enabled: true, tags: [T_CHAIN] })]);
    await turnOn("company_pipeline");
    await turnOn("linkedin_sources");
    try {
      const chainTx = createDemoTransport({ companiesPerPlace: 40 });
      const series = { id: randomUUID(), part: 1, total: 10, before: 0, spent: 0, part_size: 5 };
      await newPull(T_CHAIN, { requests: built.requests, size: 5, source: "linkedin", targeting: built.targeting, filters: { linkedin: linkedinRunFilters(eff) }, progress: { series } });
      const partsOf = () => all(`SELECT * FROM aiark_company_runs WHERE progress #>> '{series,id}' = $1 ORDER BY (progress #>> '{series,part}')::int`, [series.id]);
      for (let i = 0; i < 200; i++) {
        const open = (await partsOf()).find((x) => x.status === "queued" || x.status === "running");
        if (!open) break;
        if (!(await advanceOneCompanyRun({ pool, clientFor: demoFor(chainTx), log: quiet }))) await pool.query(`UPDATE aiark_company_runs SET next_run_at = now() WHERE id = $1`, [open.id]);
      }
      const parts = await partsOf();
      for (const x of parts) if (!created.pulls.includes(x.id)) created.pulls.push(x.id);
      const [c1, c2] = parts;
      const src2 = c2 ? await all(`SELECT kind, label FROM enrich_sources WHERE meta->>'run_id' = $1 ORDER BY kind`, [c2.id]) : [];
      check("part 2 of a LinkedIn pull in parts: source linkedin, the same filters.linkedin, the head-office copy, LinkedIn sources of its own saying part 2",
        parts.length === 2 && parts.every((x) => x.status === "done" && x.pulled === 5) && c1.stop_reason === null && c2.source === "linkedin" &&
          JSON.stringify(c2.filters.linkedin) === JSON.stringify(c1.filters.linkedin) && c2.filters.copy?.hq === true &&
          src2.map((x) => x.kind).join() === "linkedin,registry" && src2.every((x) => / · part 2/.test(x.label)) && src2[0].label.startsWith(LINKEDIN_LABELS.companyPull),
        JSON.stringify({ parts: parts.map((x) => `${x.status}:${x.pulled}:${x.stop_reason}`), src2 }));
      const rows2 = c2
        ? await all(
          `SELECT (SELECT value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'linkedin_run') AS run,
                  (SELECT value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = 'hq_only') AS hq
             FROM enrich_rows r WHERE r.source_id = ANY($1::uuid[])`,
          [[c2.source_id, c2.registry_source_id]]
        )
        : [];
      check("... its rows carry part 2's id and head office only, and their exclusion check reads part 2's keywords",
        rows2.length === 5 && rows2.every((x) => x.run === c2.id && x.hq === "true") && (await linkedinKeywordsOf(pool, c2.id))?.includes(nameKeyword) === true,
        JSON.stringify(rows2));
    } finally {
      for (const r of keep) await pool.query(`UPDATE enrich_settings SET value = $2 WHERE key = $1`, [r.key, JSON.stringify(r.value)]);
    }
  }

  // ── C5 to C8: a LinkedIn people run ──────────────────────────────────────
  section("C5. A LinkedIn people run: refusals, the Look by area");
  const areaN = 8;
  const ptx0 = createDemoTransport({ areaCompanies: areaN, faults: { previewWithoutDescription: true, noCompanyEvery: 20 } });
  const S = settingsOn({ companies: [], people: [T_PEOPLE], linkedin: [T_PEOPLE], ppc: 2 });
  const lpBase = { include_locations: [P1, P2, F], exclude_keywords: FILLERS };
  await seedRow(T_PEOPLE, "people", lpBase);
  let peff = await linkedinSettingsFor(pool, { tag: T_PEOPLE, kind: "people" });
  const pBuilt = linkedinPeopleRequests({ effective: peff, geo });
  const askTerms = (pBuilt.requests[0]?.account?.keyword?.any?.exclude?.content ?? []).map((t) => t.toLowerCase());
  const askInd = (pBuilt.requests[0]?.account?.industries?.any?.exclude?.content ?? []).map((t) => t.toLowerCase());
  const wordIn = (t, s) => new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`, "i").test(String(s ?? ""));
  const insideP = (c, p) => officeInPlace(c.location.headquarter, p);
  const fits = (c) => !askTerms.some((t) => wordIn(t, c.summary.name) || wordIn(t, c.summary.industry) || wordIn(t, c.summary.description)) && !askInd.includes(c.summary.industry.toLowerCase());
  const p1Cos = demoCompanies(p1Text, areaN).filter((c) => insideP(c, p1Text) && fits(c));
  const p2Cos = demoCompanies(p2Text, areaN).filter((c) => insideP(c, p2Text) && fits(c));
  // n3 (the registry's record, D13) and n4 (a contact already held) are in the first place; n1 and n2 anywhere else.
  const n3 = p1Cos[0];
  const n4 = p1Cos[1];
  const rest = [...p1Cos.slice(2), ...p2Cos];
  const [n1, n2] = rest;
  const distinct = [n1, n2, n3, n4].filter(Boolean);
  const lookKw = n1 ? n1.summary.name.toLowerCase() : "quux no company";
  const buyKw = n2 ? `${n2.summary.name.toLowerCase()} is a made-up` : "quux no company either";
  await pool.query(`DELETE FROM client_linkedin_settings_log WHERE client_tag = $1`, [T_PEOPLE]);
  await pool.query(`DELETE FROM client_linkedin_settings WHERE client_tag = $1`, [T_PEOPLE]);
  await seedRow(T_PEOPLE, "people", { ...lpBase, exclude_keywords: [...FILLERS, lookKw, buyKw] });
  peff = await linkedinSettingsFor(pool, { tag: T_PEOPLE, kind: "people" });
  check("the test's two keywords are ones AI Ark's request can't take", Boolean(n1 && n2 && n3 && n4) && peff.keywords.checkedAfter.includes(lookKw) && peff.keywords.checkedAfter.includes(buyKw), `${distinct.length} companies`);

  const off = settingsFrom([]);
  const refusal = async (opts) => {
    try {
      await newPeopleRun(T_PEOPLE, opts);
      return null;
    } catch (e) {
      return e;
    }
  };
  const r1 = await refusal({ settings: off });
  const r2 = await refusal({ settings: settingsOn({ people: [T_PEOPLE], linkedin: [] }) });
  const r3 = await refusal({ settings: settingsOn({ people: [T_PEOPLE], linkedin: [T_PEOPLE], enabled: false }) });
  const r4 = await refusal({ settings: S, version: "stale-version" });
  check("refused while off, the client not listed or LinkedIn off, each with its reason (409)",
    r1 instanceof PeopleRunRefused && /People runs are off/.test(r1.message) && r2 instanceof PeopleRunRefused && /LinkedIn searches' client list/.test(r2.message) &&
      r3 instanceof PeopleRunRefused && /LinkedIn searches are off/.test(r3.message) && r1.status === 409);
  check("refused when the settings changed since the page loaded them (changed)", r4 instanceof PeopleRunRefused && r4.changed === true);

  // A registry company (the bring-in reads it first) with its head office in another place of the area (D13).
  const regRec = {
    ...n3, summary: { ...n3.summary, name: `${n3.summary.name} Registry ${RUN}` },
    location: { headquarter: { city: "Quillby", state: g.stateName, country: "United States" }, locations: [{ city: "Ploverton", state: g.stateName, country: "United States" }] },
  };
  await pool.query(`INSERT INTO aiark_companies (company_id, demo, run_id, name, domain, place_keys, hq_keys, record) VALUES ($1, true, NULL, $2, $3, '{}', '{}', $4)
                    ON CONFLICT (company_id) DO UPDATE SET record = EXCLUDED.record, name = EXCLUDED.name`, [n3.id, regRec.summary.name, `registry-${RUN}.${TEST_HOST}`.toLowerCase(), JSON.stringify(regRec)]);
  created.registry = [n3.id];
  // A usable contact the client's People table already holds at n4: its room is one less. It was found under n4's row
  // and is listed under its company's own row (C6 build stage 10: n4's row marked a duplicate), so it counts by the row
  // it was found under.
  const lpTables = await inPoolTx((c) => ensurePipelineTables(c, T_PEOPLE));
  const { rows: [n4Row] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`, [lpTables.companies, `aiark:${n4.id}`]);
  const ownKey = `aiark:litest-own-${RUN}`;
  const { rows: [n4Own] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`, [lpTables.companies, ownKey]);
  const { rows: [heldPerson] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`, [lpTables.people, `aiark:litest-held-${RUN}`]);
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, moved_from, table_id, client_tag, kind, email, verdict, usable, outcome)
     VALUES ($1, $2, $3, $4, $5, 'person', $6, 'approved', true, 'Approved email')`,
    [heldPerson.id, n4Own.id, n4Row.id, lpTables.people, T_PEOPLE, `held.${RUN}@${TEST_HOST}`.toLowerCase()]
  );

  // Migration 147: a client whose LinkedIn row holds its own Clay lists. The run (rolled back) takes its people a company.
  const clayRun = await rolledBack(async (c) => {
    await c.query(`UPDATE client_linkedin_settings SET clay_filters = $2 WHERE client_tag = $1 AND kind = 'people'`,
      [T_PEOPLE, JSON.stringify({ ...EMPTY_PEOPLE_FILTERS, titles: ["Quux Wrangler"], people_per_company: 5, not_sent: [], renamed: [] })]);
    const eff = await linkedinSettingsFor(c, { tag: T_PEOPLE, kind: "people" });
    return createPeopleRun(c, { tag: T_PEOPLE, mode: "demo", source: "linkedin", maxPeople: null, createdBy: null, settings: S, version: eff.version });
  });
  check("a client with its own Clay lists: the run takes its people a company over the sheet's, asks its titles, and says where they came from",
    clayRun.filters.people_per_company === 5 && clayRun.filters.linkedin.filters_from === "clay" && JSON.stringify(clayRun.filters.bodies).includes("Quux Wrangler"),
    JSON.stringify({ ppc: clayRun.filters.people_per_company, from: clayRun.filters.linkedin.filters_from }));

  const ptx = recording(ptx0);
  const run1 = await newPeopleRun(T_PEOPLE, { settings: S, version: peff.version, clientRun: LINKS.people });
  const run1Src = await one(`SELECT kind, label FROM enrich_sources WHERE id = $1`, [run1.source_id]);
  check("the run: source linkedin, its People rows' source kind linkedin and label, one batch a search, no companies yet",
    run1.source === "linkedin" && run1Src.kind === "linkedin" && run1Src.label.startsWith(LINKEDIN_LABELS.peopleRun) && run1.batches === run1.filters.bodies.length && run1.companies === 0 &&
      sameEntries(run1.filters.linkedin.places, [P1, P2]) && run1.filters.people_per_company === 2,
    JSON.stringify({ source: run1.source, kind: run1Src.kind, batches: run1.batches, places: run1.filters.linkedin.places }));
  const r5 = await refusal({ settings: S, version: peff.version });
  check("one run per client, of any source", r5 instanceof PeopleRunRefused && /already has a people run going/.test(r5.message));
  const looked1 = await drivePeople(run1.id, demoFor(ptx), S);
  const run1Row = await one(`SELECT * FROM aiark_people_runs WHERE id = $1`, [run1.id]);
  const previews = ptx.bodies.filter((x) => x.path.endsWith("/v1/people/preview"));
  check("the Look waits for a Buy, after one Preview page a credit", looked1 === "looked" && Number(run1Row.pages) === previews.length && Number(run1Row.credits_used) === previews.length && previews.length > 0,
    JSON.stringify({ looked1, pages: run1Row.pages, calls: previews.length, err: run1Row.last_error }));
  check("O2: every Preview asked only for the places searched", previews.every((x) => JSON.stringify(x.body.contact.location.any.include) === JSON.stringify([p1Text, p2Text])));
  const cands = await all(`SELECT * FROM aiark_people_candidates WHERE run_id = $1`, [run1.id]);
  const byVerdict = (v) => cands.filter((c) => c.verdict === v);
  check("candidates: none has a company row yet; each has AI Ark's order", cands.length > 0 && cands.every((c) => c.company_row_id === null && c.seq !== null), `${cands.length}`);
  check("a person AI Ark gives no company: no_company, never picked", byVerdict("no_company").length > 0 && byVerdict("no_company").every((c) => c.company_id === null && c.pick === "none"));
  check("O2: a person outside the sending area (or at a company with no office there) is outside, never picked", byVerdict("outside").length > 0 && byVerdict("outside").every((c) => c.pick === "none"));
  const atN1 = cands.filter((c) => c.company_id === n1.id);
  check("O1: a person whose company's name holds a keyword AI Ark couldn't take is excluded at the Look, never picked",
    atN1.length > 0 && atN1.every((c) => ["excluded", "outside", "held", "never_contact", "bounced", "bought_before"].includes(c.verdict) && c.pick === "none") && atN1.some((c) => c.verdict === "excluded"),
    JSON.stringify(atN1.map((c) => c.verdict)));
  const kept = await all(`SELECT company_id, record FROM aiark_people_preview_companies WHERE run_id = $1`, [run1.id]);
  check("the Preview's company objects are kept for the run (offices, no domain)", kept.length > 0 && kept.every((k) => k.record.location && !k.record.link));

  section("C6. The pick");
  const picked = cands.filter((c) => c.pick === "picked");
  const perCo = new Map();
  for (const c of picked) perCo.set(c.company_id, (perCo.get(c.company_id) ?? 0) + 1);
  check("at most people_per_company a company, less its usable contacts already held", picked.length > 0 && [...perCo.entries()].every(([co, n]) => n <= (co === n4.id ? 1 : 2)) && (perCo.get(n4.id) ?? 0) <= 1,
    JSON.stringify([...perCo.entries()]));
  const orderOk = [...perCo.keys()].every((co) => {
    const pickable = cands.filter((c) => c.company_id === co && c.verdict === "candidate");
    const chosen = pickable.filter((c) => c.pick === "picked");
    const left = pickable.filter((c) => c.pick !== "picked");
    return !(left.some((c) => c.track) && chosen.some((c) => !c.track));
  });
  check("people with a track phrase are picked first", orderOk);
  check("only candidates (and bought-before people with an email) are picked; the run counts them", picked.every((c) => ["candidate", "bought_before"].includes(c.verdict)) && Number(run1Row.picked) === picked.length);

  section("C7. The Buy: Export Single, the company brought in, the person linked to it");
  await approveBuy(pool, { runId: run1.id });
  const done1 = await drivePeople(run1.id, demoFor(ptx), S, TERMINAL);
  const after1 = await all(`SELECT * FROM aiark_people_candidates WHERE run_id = $1 AND pick IN ('bought', 'no_email', 'lost')`, [run1.id]);
  const run1Done = await one(`SELECT * FROM aiark_people_runs WHERE id = $1`, [run1.id]);
  check("the run ends when its picks are bought", done1 === "done" && !(await all(`SELECT 1 FROM aiark_people_candidates WHERE run_id = $1 AND pick = 'picked'`, [run1.id])).length && Number(run1Done.bought) === after1.length,
    JSON.stringify({ done1, bought: run1Done.bought, err: run1Done.last_error, stop: run1Done.stop_reason }));
  const written = after1.filter((c) => c.row_id);
  const peopleCells = await Promise.all(written.map(async (c) => ({ c, v: await cellsOf(c.row_id) })));
  check("each bought person's People row: found_by linkedin, the LinkedIn label, linked to the company row the candidate names",
    written.length > 0 && peopleCells.every(({ c, v }) => v.found_by === "linkedin" && v.source === LINKEDIN_LABELS.peopleRun && v.company_row === String(c.company_row_id) && c.company_row_id !== null));
  const coRows = await all(`SELECT r.id, r.row_key FROM enrich_rows r WHERE r.table_id = $1`, [lpTables.companies]);
  const coKeys = new Set(coRows.map((r) => r.row_key));
  check("each written person's company is in the client's Companies table, one row per company", written.every((c) => coKeys.has(`aiark:${c.company_id}`)) && coKeys.size === coRows.length);
  const brought = await Promise.all(coRows.filter((r) => r.row_key !== `aiark:${n4.id}` && r.row_key !== ownKey).map(async (r) => ({ r, v: await cellsOf(r.id) })));
  check("a company brought in: the LinkedIn people label, judged on any office (no hq_only)", brought.length > 0 && brought.every(({ v }) => v.source === LINKEDIN_LABELS.personCompanies && !("hq_only" in v) && !("linkedin_run" in v)));
  check("a run a client run started (156): the People rows it writes and the companies it brings in carry the run",
    (await stampsOf([...written.map((c) => c.row_id), ...brought.map(({ r }) => r.id)])).every((x) => x === LINKS.people.id) &&
      (await stampsOf([n4Row.id]))[0] === null, JSON.stringify(await stampsOf([...written.map((c) => c.row_id), ...brought.map(({ r }) => r.id)])));
  const n3Row = brought.find(({ r }) => r.row_key === `aiark:${n3.id}`);
  check("from the registry first (free): the registry's record", n3Row?.v?.company === regRec.summary.name, JSON.stringify(n3Row?.v?.company ?? null));
  // A company first brought in for a person with no email comes from the Preview's object (no domain) and is reused as it is.
  check("else from the bought person's own company record, with its domain", brought.some(({ r, v }) => r.row_key !== `aiark:${n3.id}` && v.domain && v.website));
  const n2Bought = after1.filter((c) => c.company_id === n2.id && c.pick === "bought");
  check("O1: a bought person whose full company record holds a keyword (its description) ends Excluded: paid, registered, no row, the company not brought in",
    n2Bought.every((c) => c.verdict === "excluded" && c.row_id === null && c.company_row_id === null) &&
      (await all(`SELECT 1 FROM aiark_people WHERE person_id = ANY($1::text[]) AND people_run_id = $2`, [n2Bought.map((c) => c.person_id), run1.id])).length === n2Bought.length,
    JSON.stringify(n2Bought.map((c) => c.verdict)));
  const n2AnyFound = n2Bought.length > 0;
  if (!n2AnyFound) console.log("  (note: no bought person with an email at the description-keyword company this run; the unit check below covers it)");
  // The bring-in's order, unit by unit: registry, the person's record, the Preview's object.
  const fakeRun = { id: run1.id, mode: "demo", client_tag: T_PEOPLE, companies_table_id: lpTables.companies, filters: { company_source_id: run1.filters.company_source_id } };
  const fctx = { pool, run: fakeRun };
  const fromReg = await linkedinCompanyFor(fctx, { company_id: n3.id }, null);
  const personCo = { id: `litest-person-co-${RUN}`.toLowerCase(), summary: { name: "Quux Person Company" }, link: { domain: `person-co-${RUN}.${TEST_HOST}`.toLowerCase() } };
  const fromPerson = await linkedinCompanyFor(fctx, { company_id: personCo.id }, personCo);
  const prevId = kept.find((k) => ![n3.id].includes(k.company_id))?.company_id;
  const fromPreview = await linkedinCompanyFor(fctx, { company_id: prevId }, null);
  check("the company's record: the registry, else the person's own record, else the Preview's object (no domain)",
    fromReg.from === "registry" && fromPerson.from === "person" && fromPerson.record.link.domain && fromPreview.from === "preview" && !fromPreview.record.link);
  const b1 = await bringCompanyIn(pool, { run: fakeRun, record: { ...personCo, location: { headquarter: { city: "Ploverton", state: g.stateName, country: "United States" } } } });
  const b2 = await bringCompanyIn(pool, { run: fakeRun, record: personCo });
  const bCells = await cellsOf(b1.id);
  check("bringing a company in writes it once, with the LinkedIn people label and no hq_only; again reuses the row",
    b1.inserted && !b2.inserted && b1.id === b2.id && bCells.source === LINKEDIN_LABELS.personCompanies && !("hq_only" in bCells) && bCells.client_tag === T_PEOPLE);
  check("... a run no client run started brings it in with none (156)", (await stampsOf([b1.id]))[0] === null);

  section("C8. found_by linkedin, D13's place, P#27 behind linkedin_profile_reads");
  const atN3 = peopleCells.filter(({ c }) => c.company_id === n3.id);
  check("D13: a LinkedIn person's written city and state are the office's in the client's area (head office first), not their own",
    atN3.length > 0 && atN3.every(({ v }) => v.written_city === "Quillby" && v.written_state === g.state && v.person_city === "Ploverton"),
    JSON.stringify(atN3.map(({ v }) => [v.written_city, v.person_city])));
  const other = peopleCells.find(({ c }) => c.company_id !== n3.id);
  check("... and where the office is the person's own place, that place", !other || (other.v.written_city && other.v.written_state === g.state));
  const p27 = await one(`SELECT config FROM enrich_columns WHERE table_id = $1 AND key = 'current_employer'`, [lpTables.people]);
  check("P#27 stays behind linkedin_profile_reads, off", JSON.stringify(p27?.config?.flag ?? null) === JSON.stringify(["linkedin_profile_reads"]) && !settingsFrom([]).flagOn("linkedin_profile_reads", T_PEOPLE));
  check("people runs of AI Ark keep found_by aiark and the person's own place", (() => {
    const cells = personRowCells({ tag: T_PEOPLE, company: { company_row_id: 1, company_id: "x", website: "" }, track: null, rank: null, person: { id: "p", profile: { first_name: "A" }, location: { city: "Ploverton", state: g.stateName } }, stage: "bought", source: "AI Ark people run" }).cells;
    return cells.found_by === "aiark" && cells.written_city === "Ploverton";
  })());

  section("C5b. Repeated Looks: lists of the people already looked at, and no budget, no Look");
  const spent = await one(
    `INSERT INTO aiark_company_runs (client_tag, mode, size_requested, filters, requests, status, progress, finished_at)
     VALUES ($1, 'demo', 1, '{}', '[{}]', 'done', $2, now()) RETURNING id`,
    [T_WORKER, JSON.stringify({ lists_log: Array.from({ length: 50 }, () => new Date().toISOString()) })]
  );
  created.pulls.push(spent.id);
  const run2 = await newPeopleRun(T_PEOPLE, { settings: S, version: peff.version });
  const st2 = await drivePeople(run2.id, demoFor(ptx), S);
  const run2Row = await one(`SELECT * FROM aiark_people_runs WHERE id = $1`, [run2.id]);
  check("with no list budget, a run whose client's LinkedIn runs already looked at people stops before paying for a page",
    st2 === "stopped" && Number(run2Row.pages) === 0 && Number(run2Row.credits_used) === 0 && /exclusion lists/.test(run2Row.stop_reason ?? ""), JSON.stringify({ st2, stop: run2Row.stop_reason }));
  await pool.query(`DELETE FROM aiark_company_runs WHERE id = $1`, [spent.id]);
  const ptx3 = recording(ptx0);
  const run3 = await newPeopleRun(T_PEOPLE, { settings: S, version: peff.version });
  await drivePeople(run3.id, demoFor(ptx3), S);
  const run3Row = await one(`SELECT * FROM aiark_people_runs WHERE id = $1`, [run3.id]);
  const seen1 = new Set(cands.map((c) => c.person_id));
  const cands3 = await all(`SELECT person_id FROM aiark_people_candidates WHERE run_id = $1`, [run3.id]);
  const prev3 = ptx3.bodies.filter((x) => x.path.endsWith("/v1/people/preview"));
  check("the next run's Look leaves out the people this client's LinkedIn runs already looked at (exclusion lists), within the daily budget",
    (run3Row.progress.lists ?? []).length > 0 && (run3Row.progress.lists_log ?? []).length === run3Row.progress.lists.length && prev3.every((x) => x.body.lists?.people_id?.exclude?.length) && cands3.every((c) => !seen1.has(c.person_id)),
    JSON.stringify({ lists: run3Row.progress.lists?.length, repeats: cands3.filter((c) => seen1.has(c.person_id)).length }));
  await cancelPeopleRun(pool, { runId: run3.id });

  section("C9. The worker");
  const lwEff = await (async () => {
    await seedRow(T_WORKER, "companies", { include_locations: [QV], exclude_keywords: ["quux worker word"] });
    return linkedinSettingsFor(pool, { tag: T_WORKER, kind: "companies" });
  })();
  const lwBuilt = linkedinCompanyRequests({ effective: lwEff, geo });
  const lwRun = await newPull(T_WORKER, { requests: lwBuilt.requests, size: 3, source: "linkedin", targeting: lwBuilt.targeting, filters: { linkedin: linkedinRunFilters(lwEff) } });
  await pool.query(`UPDATE enrich_tables SET is_paused = true WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const env = { ...process.env, ENRICH_ONCE: "1", ENRICH_POLL_MS: "200", ENRICH_WORKER_ID: WORKER_ID, AIARK_DEMO: "1", AIARK_DEMO_LATENCY_MS: "0" };
  for (const key of PAID_KEYS) delete env[key];
  const worker = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(NO_NET_PRELOAD)}`, path.join(REPO, "scripts/enrich-worker.mjs")], { env, encoding: "utf8", timeout: 180_000 });
  await pool.query(`UPDATE enrich_tables SET is_paused = false WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const beat = await one(`SELECT info FROM enrich_worker_state WHERE id = $1`, [WORKER_ID]);
  const lwAfter = await one(`SELECT status, pulled, last_error FROM aiark_company_runs WHERE id = $1`, [lwRun.id]);
  check("the worker's heartbeat offers linkedin_sources", worker.status === 0 && beat?.info?.capabilities?.includes("linkedin_sources"), (worker.stderr || "").slice(-300));
  check("... and works a LinkedIn pull with the company pulls' own loop", lwAfter.status === "done" && Number(lwAfter.pulled) > 0, JSON.stringify(lwAfter));

  await partC10(g);

  section("C11. Guard rails: linkedin_sources off");
  const stored = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  check("the stored switch is off: no client can start a LinkedIn pull or run",
    !stored.linkedin_sources.enabled && [T_PULL, T_PEOPLE, T_TABPULL, T_PAGE, T_WORKER].every((t) => !stored.flagOn("linkedin_sources", t) && !stored.flagOn("linkedin_companies", t) && !stored.flagOn("linkedin_people", t)));
  const offRun = await refusal({ settings: stored });
  check("a LinkedIn people run is refused with it off", offRun instanceof PeopleRunRefused);
  const toAdd = await pullsToAdd(pool, 500);
  check("pullsToAdd() never returns a LinkedIn pull or run", toAdd.every((r) => !created.pulls.includes(r.id) && !created.runs.includes(r.id)));
}

/** C10: the seed's conversion on invented geo (pure), then the CLI on a made-up file against the local database. */
async function partC10(g) {
  section("C10. The seed: conversion (invented geo)");
  const ix = buildCityIndex({
    cities: [
      { country: "US", state: "ZQ", name: "Quuxville", pop: 900 }, { country: "US", state: "ZQ", name: "Barville", pop: 70 },
      { country: "US", state: "ZQ", name: "Saint Quuxbury", pop: 50 }, { country: "US", state: "ZQ", name: "Mount Quux", pop: 40 },
      { country: "US", state: "ZQ", name: "Nearburg", pop: 30 }, { country: "US", state: "YV", name: "Nearburg", pop: 300 },
      { country: "US", state: "YV", name: "Farville", pop: 60 }, { country: "US", state: "YV", name: "The Quux", pop: 10 },
      { country: "US", state: "YV", name: "Orbtown", pop: 20 }, { country: "US", state: "ZQ", name: "Zedland City", pop: 25 },
      { country: "CA", state: "XK", name: "Ile des Quux", pop: 12 }, { country: "US", state: "ZQ", name: "Kettleburg", pop: 15 },
    ],
    states: [{ country: "US", state: "ZQ", name: "Zedland" }, { country: "US", state: "YV", name: "Yonder Vale" }, { country: "CA", state: "XK", name: "Xankshire" }],
    countries: [{ code: "US", name: "United States", display_name: "USA" }, { code: "CA", name: "Canada", display_name: "Canada" }],
    aliases: [{ alias_key: "usa", country_code: "US" }],
  });
  const places = (o = {}) => ({ countries: [], states: [], states_exclude: [], cities: [], cities_exclude: [], free_text_places: [], free_text_places_exclude: [], ...o });
  const pickOf = (o = {}, kw = []) => ({
    source_id: "t_litest", clay_tag: "LITEST", campaign: null, set_up_at: "2026-07-01T00:00:00.000Z", status: "SUCCESS", records: 1, fingerprint: null,
    company_list: null, raw_location: false, include_style: [], places: places(o), keywords_exclude: kw,
  });
  const conv = (o, ctx = {}) => convertPick(pickOf(o), { kind: "people", cities: ix, other: null, rules: [], ...ctx });
  const a = conv({ states: ["Zedland", "Yonder Vale"], cities: ["Quuxville", "Farville", "St. Quuxbury", "Mt. Quux", "Kettleburg Township", "Nowhere Springs", "Greater Quuxville Area", "Quuxville-Barville", "Orbtown"] });
  const has = (list, city, state) => list.some((e) => e.city === city && e.state === state);
  check("cities placed in the listed state that has them, in the geo reference's spelling",
    has(a.include, "Quuxville", "ZQ") && has(a.include, "Farville", "YV") && has(a.include, "Saint Quuxbury", "ZQ") && has(a.include, "Mount Quux", "ZQ") && has(a.include, "Orbtown", "YV"));
  check("a trailing Township dropped only when the name is no city anywhere (noted)", has(a.include, "Kettleburg", "ZQ") && a.notes.some((n) => /Township/.test(n)));
  const why = (v) => a.unplaced.find((u) => u.value === v);
  check("unplaced with why and suggestions: a local name, a metro area, two cities joined",
    /nor anywhere else/.test(why("Nowhere Springs")?.why ?? "") && /metro area or region/.test(why("Greater Quuxville Area")?.why ?? "") && why("Greater Quuxville Area").suggestions.some((s) => s.city === "Quuxville") &&
      /two cities joined/.test(why("Quuxville-Barville")?.why ?? "") && why("Quuxville-Barville").suggestions.length >= 2);
  const multi = conv({ states: ["Zedland", "Yonder Vale"], cities: ["Nearburg"] });
  check("a name in several listed states: kept in each, noted, when nothing names one", has(multi.include, "Nearburg", "ZQ") && has(multi.include, "Nearburg", "YV") && multi.notes.some((n) => /nothing names one of them/.test(n)));
  const byRules = conv({ states: ["Zedland", "Yonder Vale"], cities: ["Nearburg"] }, { rules: [{ country: "US", state: "YV", city: "Nearburg" }] });
  check("... settled by the client's rules, the other entry set aside", has(byRules.include, "Nearburg", "YV") && !has(byRules.include, "Nearburg", "ZQ") && byRules.setAside.length === 1);
  const byOther = conv({ states: ["Zedland", "Yonder Vale"], cities: ["Nearburg"] }, { other: pickOf({ free_text_places: ["Nearburg Zedland"] }), rules: [{ country: "US", state: "YV", city: "Nearburg" }] });
  check("... settled by the other search first, which names it with its state", has(byOther.include, "Nearburg", "ZQ") && !has(byOther.include, "Nearburg", "YV"));
  const ft = conv({ free_text_places: ["Quuxville Zedland", "Farville, Yonder Vale", "Yonder Vale", "Canada", "Ile des Quux Xankshire"] });
  check("free text: City State, a whole state, a whole country, accents and provinces",
    has(ft.include, "Quuxville", "ZQ") && has(ft.include, "Farville", "YV") && ft.include.some((e) => e.state === "YV" && !e.city) && ft.include.some((e) => e.country === "CA" && !e.state) && has(ft.include, "Ile des Quux", "XK"));
  const named = conv({ states: ["Zedland"], free_text_places: ["Zedland", "Barville"] });
  check("a free-text state the states filter already lists is read as the city of that name there", has(named.include, "Zedland City", "ZQ") && has(named.include, "Barville", "ZQ"));
  const theVar = conv({ states: ["Yonder Vale"], cities: ["Quux"] });
  check("'The' added when the name as written is no city", has(theVar.include, "The Quux", "YV"));
  const countries = conv({ countries: ["United States"] });
  check("whole countries are flagged", countries.include.length === 1 && countries.flags.includes("whole_countries"));
  const excl = conv({ states: ["Zedland"], cities_exclude: ["Barville"], states_exclude: ["Yonder Vale"] });
  check("excluded places in the same format", has(excl.exclude, "Barville", "ZQ") && excl.exclude.some((e) => e.state === "YV" && !e.city));

  section("C10b. The plan: one kind copied, the review case, the flags");
  const stubDb = (tags, rules = {}) => ({
    async query(sql, params) {
      if (/FROM client_tags/.test(sql)) return { rows: params[0].filter((t) => tags.includes(t)).map((tag) => ({ tag })) };
      if (/FROM client_targeting/.test(sql)) return { rows: params[0].filter((t) => rules[t]).map((t) => ({ client_tag: t, include_locations: rules[t] })) };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  });
  const file = {
    starter: { items: ["quux diner"], version: 1, source: "made up" },
    clients: [
      ["LITEST_P1", { people: { ...pickOf({ states: ["Zedland"], cities: ["Quuxville", "Barville"] }, ["Quux Kiosk", "quux kiosk", " quux mall "]), company_list: { size: 40 } }, companies: null }],
      ["LITEST_P2", {
        people: pickOf({ states: ["Zedland"], cities: ["Quuxville", "Barville"] }, ["quux one"]),
        companies: { ...pickOf({ states: ["Zedland"], cities_exclude: ["Quuxville", "Barville"] }, ["quux two"]), include_style: ["industries_include"] },
        flags: ["unconfirmed_match", "campaigns_not_seeded"],
        campaigns_not_seeded: [{ kind: "people", campaign: "Made-up older", clay_tag: "LITEST", source_id: "t_old", set_up_at: "2025-01-01T00:00:00.000Z", status: "SUCCESS", records: 3 }],
      }],
      ["LITEST_NOT_A_CLIENT", { people: pickOf({ countries: ["United States"] }), companies: null }],
    ],
  };
  const plan = await planSeed(stubDb(["LITEST_P1", "LITEST_P2"]), file, { cities: ix });
  const rowOf = (t, k) => plan.rows.find((r) => r.tag === t && r.kind === k);
  check("a client with one kind only: the other copies its places, unplaced values and keywords (copied_from)",
    rowOf("LITEST_P1", "companies")?.value.copied_from === "people" && rowOf("LITEST_P1", "companies").value.include_locations.length === 2 &&
      JSON.stringify(rowOf("LITEST_P1", "companies").value.exclude_keywords) === JSON.stringify(["Quux Kiosk", "quux mall"]));
  check("a people search Clay limited to a list of companies is seeded as an area search, flagged company_list",
    rowOf("LITEST_P1", "people").value.flags.includes("company_list") && !rowOf("LITEST_P1", "companies").value.flags.includes("company_list") && rowOf("LITEST_P1", "people").value.include_locations.length === 2);
  const review = rowOf("LITEST_P2", "companies");
  check("a search of whole states that left out the client's own cities takes the other kind's places, held for review",
    review.value.flags.includes("review") && review.value.include_locations.length === 2 && review.value.include_locations.every((e) => e.city) && JSON.stringify(review.value.exclude_keywords) === JSON.stringify(["quux two"]));
  check("include-style, unconfirmed and other campaigns flagged, the other campaign in the notes",
    review.value.flags.includes("include_style") && review.value.flags.includes("unconfirmed_match") && review.value.flags.includes("campaigns_not_seeded") && review.value.notes.some((n) => /Made-up older/.test(n)));
  check("a tag with no client_tags row is skipped, with why", plan.skipped.some((s) => s.tag === "LITEST_NOT_A_CLIENT" && /client_tags/.test(s.why)));

  section("C10d. The plan carries each search's own Clay lists (migration 147)");
  const copyQ = madeUpClayCopy();
  const fileQ = {
    starter: { items: ["quux diner"], version: 1, source: "made up" },
    clients: [
      ["LITEST_Q1", { people: { ...pickOf({ states: ["Zedland"], cities: ["Quuxville"] }, ["quux one"]), source_id: "s_q_people" }, companies: null }],
      ["LITEST_Q2", {
        people: { ...pickOf({ states: ["Zedland"], cities: ["Quuxville"] }), source_id: "s_q_missing" },
        companies: { ...pickOf({ states: ["Zedland"] }), source_id: "s_q_companies", include_style: ["industries_include"] },
      }],
    ],
    claySearches: { s_q_people: rebuildClaySearch(copyQ, "s_q_people"), s_q_missing: null, s_q_companies: rebuildClaySearch(copyQ, "s_q_companies") },
  };
  const planQ = await planSeed(stubDb(["LITEST_Q1", "LITEST_Q2"]), fileQ, { cities: ix });
  const rq = (t, k) => planQ.rows.find((r) => r.tag === t && r.kind === k);
  check("an own search: its Clay lists",
    rq("LITEST_Q1", "people")?.value.clay_filters?.titles.length === 3 && rq("LITEST_Q1", "people").value.clay_filters.people_per_company === 7);
  check("a kind copied from the other: no Clay lists (the standard filters)",
    rq("LITEST_Q1", "companies")?.value.copied_from === "people" && rq("LITEST_Q1", "companies").value.clay_filters === null);
  check("a search the copy holds no settings for: none, and a note says so",
    rq("LITEST_Q2", "people")?.value.clay_filters === null && rq("LITEST_Q2", "people").value.notes.some((n) => /holds no settings/.test(n)));
  check("an include-style search: its industries go where AI Ark has them, and the note says so",
    rq("LITEST_Q2", "companies")?.value.clay_filters?.exclude_industries.length === 3 && rq("LITEST_Q2", "companies").value.notes.some((n) => /sent where AI Ark has them/.test(n)));
  const lineQ = clayListsLine(rq("LITEST_Q1", "people").value.clay_filters);
  check("the report's line: counts only", lineQ === "3 titles (word), 2 seniority, size 2-200, 3 industries left out, 7 a company, 3 not sent" && clayListsLine(null) === "standard filters", lineQ);
  check("a file read with no Clay copy in it: no lists, no note (as before 147)",
    (await planSeed(stubDb(["LITEST_Q1"]), { ...fileQ, claySearches: undefined }, { cities: ix })).rows.every((r) => r.value.clay_filters === null && !r.value.notes.some((n) => /holds no settings/.test(n))));

  section("C10c. The seed CLI on a made-up file (local database)");
  const S1 = tagOf("SEED1");
  const S2 = tagOf("SEED2");
  await addTestClient(S1, { places: [{ country: "US", state: g.state, city: "Quuxville" }], variant: false });
  await addTestClient(S2, { places: [], variant: false });
  const dir = mkdtempSync(path.join(process.env.LITEST_TMP ?? os.tmpdir(), "litest-seed-"));
  const starterBefore = await one(`SELECT value, updated_at FROM enrich_settings WHERE key = 'linkedin_starter_keywords'`);
  try {
    const clayCopy = madeUpClayCopy();
    const v3 = {
      about: { version: 3, what: "made up for test-linkedin" },
      lists: { "keywords_exclude.starter": { items: ["quux diner", "quux kiosk"], version: 1, source: "made up" }, ...clayCopy.lists },
      profiles: clayCopy.profiles,
      // S1's people pick (t_litest) is a search of the made-up Clay copy; S2's companies pick is one the copy doesn't hold.
      clients: { [S1]: { lists: {}, searches: [{ kind: "people", source_id: "t_litest", profile: "p-people", delta: {} }] } },
      seed_picks: {
        version: 1, rule: "made up",
        clients: {
          [S1]: { people: pickOf({ states: [g.stateName], cities: ["Quuxville", "Barville", "St. Quuxbury", "Greater Quuxville Area"] }, ["quuxable diner"]), companies: null },
          [S2]: { people: null, companies: { ...pickOf({ states: [g.stateName], cities: ["Farville"] }, []), source_id: "t_litest_c" } },
        },
      },
    };
    const f = path.join(dir, "normalized.json");
    writeFileSync(f, JSON.stringify(v3));
    const cli = (...args) => spawnSync(process.execPath, ["--env-file=.env.local", "scripts/linkedin-seed.mjs", ...args], { cwd: REPO, encoding: "utf8", timeout: 120_000, env: { ...process.env } });
    const logCount = async () => (await one(`SELECT count(*)::int AS n FROM client_linkedin_settings_log WHERE client_tag = ANY($1::text[])`, [[S1, S2]])).n;
    const dry = cli("--file", f, "--only", `${S1},${S2}`, "--report", path.join(dir, "dry.txt"));
    check("the dry run plans and writes nothing", dry.status === 0 && /Dry run \(nothing written\)/.test(dry.stdout) && (await readLinkedinRow(pool, S1, "people")) === null && (await logCount()) === 0, dry.stderr.slice(-300));
    const apply1 = cli("--file", f, "--only", `${S1},${S2}`, "--apply");
    const rowP = await readLinkedinRow(pool, S1, "people");
    const rowC = await readLinkedinRow(pool, S1, "companies");
    check("--apply writes each client's rows, with what could not be placed and where they came from",
      apply1.status === 0 && rowP?.source === "clay" && rowP.include_locations.length === 3 && rowP.include_locations.some((e) => e.city === "Saint Quuxbury") && rowP.unplaced.length === 1 &&
        rowC?.copied_from === "people" && rowP.clay_source_id === "t_litest" && /^[0-9a-f]{64}$/.test(rowP.seed_sha256),
      `${apply1.stdout.slice(-300)} ${apply1.stderr.slice(-300)}`);
    const n1 = await logCount();
    const apply2 = cli("--file", f, "--only", `${S1},${S2}`, "--apply");
    check("a second --apply changes nothing and logs nothing", apply2.status === 0 && /unchanged/.test(apply2.stdout) && (await logCount()) === n1 && n1 === 4);
    const view = await linkedinSettingsFor(pool, { tag: S1, kind: "people" });
    const realGeo = (await geoFor(pool)).geo;
    const saved = await inPoolTx((c) => saveLinkedinSettings(c, { tag: S1, kind: "people", input: { ...ownOf(rowP), exclude_keywords: ["quux saved by hand"] }, version: view.versions.own, userId: randomUUID(), geo: realGeo }));
    if (saved.status !== 200) console.log(`  (the hand save answered ${saved.status}: ${saved.error})`);
    const apply3 = cli("--file", f, "--only", `${S1},${S2}`, "--apply");
    check("a person's save is kept by a later --apply", apply3.status === 0 && /kept_manual 1/.test(apply3.stdout) && JSON.stringify((await readLinkedinRow(pool, S1, "people")).exclude_keywords) === JSON.stringify(["quux saved by hand"]));
    check("--apply wrote the search's Clay lists with the row; the dry run listed them as counts",
      rowP?.clay_filters?.titles?.length === 3 && rowP.clay_filters.people_per_company === 13 && rowC?.clay_filters === null && /Clay lists: 3 titles \(smart\)/.test(dry.stdout));
    // The Clay copy changes: --clay-filters-only writes the lists alone, even into the row a person saved.
    v3.lists["titles.Q"] = { items: ["Quux Manager", "Quux Director", "Quux Supervisor", "Quux Chief"] };
    writeFileSync(f, JSON.stringify(v3));
    const n3 = await logCount();
    const clayOnly = cli("--file", f, "--only", `${S1},${S2}`, "--apply", "--clay-filters-only");
    const rowP4 = await readLinkedinRow(pool, S1, "people");
    check("--clay-filters-only writes the Clay lists alone: the person's keywords and the places as they were, one log entry",
      clayOnly.status === 0 && /Clay lists only/.test(clayOnly.stdout) && /written 1/.test(clayOnly.stdout) && rowP4.clay_filters?.titles?.length === 4 &&
        JSON.stringify(rowP4.exclude_keywords) === JSON.stringify(["quux saved by hand"]) && rowP4.include_locations.length === 3 && rowP4.source === "manual" && (await logCount()) === n3 + 1,
      `${clayOnly.stdout.slice(-300)} ${clayOnly.stderr.slice(-300)}`);
    const inRepo = cli("--file", path.join(REPO, "package.json"));
    const reportInRepo = cli("--file", f, "--report", path.join(REPO, "seed-report.txt"));
    writeFileSync(path.join(dir, "v2.json"), JSON.stringify({ ...v3, about: { version: 2 } }));
    const v2 = cli("--file", path.join(dir, "v2.json"));
    check("the CLI refuses a file or a report inside the repo, and another layout",
      inRepo.status !== 0 && /outside the repository/.test(inRepo.stderr) && reportInRepo.status !== 0 && /outside the repository/.test(reportInRepo.stderr) && v2.status !== 0 && /about\.version/.test(v2.stderr));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (starterBefore) await pool.query(`UPDATE enrich_settings SET value = $1, updated_at = $2 WHERE key = 'linkedin_starter_keywords'`, [JSON.stringify(starterBefore.value), starterBefore.updated_at]);
  }
}

// ── R. Builder L2 ───────────────────────────────────────────────────────────

async function partR() {
  // Builder L2: the routes and what the page and the Companies tab show. Everything here is
  // committed through the routes, so it is removed again in the finally below (clients, rows,
  // runs, tables, the made-up cities and originals) and every setting is put back as it was.
  section("R. The routes (Builder L2)");
  const { seedFixtureVariant } = await import("./fixtures/test-support.mjs");
  const { LINKEDIN_FLAGS } = await import("./lib/aiark/linkedin-settings.mjs");
  const routes = {
    li: await route("aiark/linkedin-settings"),
    count: await route("companies/count"),
    runs: await route("companies/runs"),
    setup: await route("companies/setup"),
    settings: await route("companies/settings"),
    peopleRuns: await route("companies/people/runs"),
    peopleSetup: await route("companies/people/setup"),
    buy: await route("companies/people/runs/buy"),
  };
  const serverLib = await srcModule("lib/companies/server.ts");
  const heartbeat = ({ online = true, linkedin = true, parts = true } = {}) => ({
    id: "litest", last_seen: new Date().toISOString(), started_at: new Date().toISOString(), seconds_ago: online ? 2 : 600, online,
    info: {
      capabilities: ["company_runs", "pipeline_v2", "people_runs", "fit_scoring", ...(linkedin ? ["linkedin_sources"] : []), ...(parts ? ["company_parts"] : [])],
      keys: {},
      reoon: null,
    },
  });
  const inTx = async (fn) => {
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
  };
  const settingsAtStart = await all(`SELECT key, value FROM enrich_settings ORDER BY key`);
  const stored = Object.fromEntries(settingsAtStart.map((r) => [r.key, r.value]));
  const setSetting = (key, value) => pool.query(`UPDATE enrich_settings SET value = $2 WHERE key = $1`, [key, JSON.stringify(value)]);
  const restoreSettings = async () => {
    for (const r of settingsAtStart) await setSetting(r.key, r.value);
  };
  /** The three switches as they were (the starter list written below stays). */
  const resetSwitches = async () => {
    for (const r of settingsAtStart) if (["company_pipeline", "people_pipeline", "linkedin_sources"].includes(r.key)) await setSetting(r.key, r.value);
  };
  /** Company pulls, people runs and the LinkedIn searches on or off, each with its client list. */
  const switches = async ({ cp = true, pp = true, ls = true, tags = [], lsTags = tags } = {}) => {
    await setSetting("company_pipeline", { ...stored.company_pipeline, enabled: cp, tags });
    await setSetting("people_pipeline", { ...stored.people_pipeline, enabled: pp, tags });
    await setSetting("linkedin_sources", { ...stored.linkedin_sources, enabled: ls, tags: lsTags });
  };
  const made = { geo: [], variants: [] };
  const tags = { norow: tagOf("R_NOROW"), row: tagOf("R_ROW"), norules: tagOf("R_NORULES"), empty: tagOf("R_EMPTY"), save: tagOf("R_SAVE") };
  const get = (query) => call(routes.li.GET, { query });
  const put = (body) => call(routes.li.PUT, { body });
  const preview = (body) => call(routes.li.POST, { body });
  try {
    // Made-up cities in a state that exists, so typed places resolve as they would in production.
    const st = await one(`SELECT country_code, admin1_code, state_code, name FROM geo_admin1 WHERE country_code = 'US' ORDER BY state_code LIMIT 1`);
    const CITY = { kept: "Quuxford", rule: "Zorbleton", out: "Vrillport" };
    let gid = 9_990_150_000; // part C keeps its own cities (from C_GEO_IDS) until the end of the run
    for (const [city, population] of [[CITY.kept, 500], [CITY.rule, 400], [CITY.out, 300]]) {
      await pool.query(
        `INSERT INTO geo_locations (geoname_id, city, city_key, country_code, admin1_code, population) VALUES ($1, $2, $3, $4, $5, $6)`,
        [gid, city, cityKey(city), st.country_code, st.admin1_code, population]
      );
      made.geo.push(gid++);
    }
    const at = (city) => place(city, st.state_code);
    const txt = (city) => (city ? `${city}, ${st.name}` : st.name);
    const geo = await loadGeo(pool);

    // A no-row client (its rules and the starter list), a seeded client (both kinds), a client with no
    // rules, one whose own places all lie outside its rules, and one for the saves.
    await makeClient(pool, tags.norow, { type: "OS", places: [at(CITY.kept), at(CITY.rule)], terms: ["quux sheet term"] });
    await makeClient(pool, tags.row, { type: "Cleaning", places: [at(CITY.kept), at(CITY.rule)] });
    await makeClient(pool, tags.norules, { type: "Cleaning", places: null });
    await makeClient(pool, tags.empty, { type: "Cleaning", places: [at(CITY.kept)] });
    await makeClient(pool, tags.save, { type: "OS", places: [at(CITY.kept)] });
    await writeStarter(pool, { items: ["quux diner", "quux kiosk"], version: 1, source: "made up", sha256: "a".repeat(64) });
    const seed = (tag, kind, value) =>
      inTx((c) =>
        seedLinkedinRow(c, {
          tag, kind, geo, sha256: "b".repeat(64), seededBy: "litest@host",
          value: { include_locations: [], exclude_locations: [], unplaced: [], exclude_keywords: [], notes: [], flags: [], copied_from: null, ...value },
          provenance: { clay_source_id: "t_litest", clay_campaign: "Made-up campaign", clay_set_up_at: "2026-07-01T00:00:00.000Z", clay_fingerprint: null },
        })
      );
    const rowPlaces = [at(CITY.kept), at(CITY.out), at(null)]; // a city the rules hold, one they don't, the whole state
    const seeded = [
      await seed(tags.row, "companies", {
        include_locations: rowPlaces, exclude_keywords: ownWords(120), flags: ["company_list"], notes: ["A made-up note."],
        unplaced: [{ side: "include", field: "cities", value: "Quux Heights", why: "made up: not a city of the listed state", suggestions: [at(CITY.kept)] }],
      }),
      await seed(tags.row, "people", { include_locations: rowPlaces, exclude_keywords: ["quuxable diner"] }),
      await seed(tags.norules, "companies", { include_locations: [at(CITY.out)], exclude_keywords: ["quuxable diner"] }),
      await seed(tags.empty, "companies", { include_locations: [at(CITY.out)], exclude_keywords: ["quuxable diner"] }),
    ];
    if (seeded.some((x) => x.status !== "written")) throw new Error(`R fixtures not seeded: ${JSON.stringify(seeded)}`);
    T.worker = heartbeat();

    section("R1. GET /api/aiark/linkedin-settings");
    await resetSwitches(); // as shipped: the LinkedIn searches off
    T.role = null;
    const unauth = await get({ tag: tags.norow });
    T.role = "viewer";
    const viewer = await get({ tag: tags.norow });
    T.role = "manager";
    check("below manager: 401 signed out, 403 for a viewer", unauth.status === 401 && viewer.status === 403);
    const nr = await get({ tag: tags.norow });
    const np = nr.body.people;
    check("a client with no row, the switch off: both kinds, its rules' places and the starter keywords",
      nr.status === 200 && nr.body.switch?.enabled === false && np?.from === "rules_and_starter" && nr.body.companies?.from === "rules_and_starter" &&
        JSON.stringify(np.own.include_locations.map((p) => p.text)) === JSON.stringify([txt(CITY.kept), txt(CITY.rule)]) &&
        JSON.stringify(np.own.exclude_keywords) === JSON.stringify(["quux diner", "quux kiosk"]),
      JSON.stringify(nr.body).slice(0, 400));
    check("... the standard filters, read only, for a client that is not Cleaning; a plan with no blocker",
      np.standard.from === "cleaning" && np.standard.titles > 0 && np.standard.excludeTitles > 0 && np.standard.companyTypes.length === 2 &&
        np.standard.keywords.length > 0 && np.plan.searches >= 1 && np.plan.blockers.length === 0 && np.starter.loaded === true, JSON.stringify(np.plan));
    check("... the version a save sends back, and the one a count or run sends back", typeof np.version === "string" && np.version.startsWith("rules:") && np.searchVersion.startsWith(np.version));
    const onlyPeople = await get({ tag: tags.norow, kind: "people" });
    check("kind=people: that kind only", onlyPeople.status === 200 && Boolean(onlyPeople.body.people) && !onlyPeople.body.companies);
    check("a bad kind or tag: 400; a tag that is no client: 404",
      (await get({ tag: tags.norow, kind: "jobs" })).status === 400 && (await get({ tag: "not a tag!" })).status === 400 && (await get({ tag: tagOf("R_NOBODY") })).status === 404);
    const rc = (await get({ tag: tags.row })).body.companies;
    check("a seeded row: its own lists, where they came from, the flags in plain words, the values not placed with their suggestions, the log",
      rc?.from === "row" && rc.provenance.source === "clay" && rc.provenance.clay?.campaign === "Made-up campaign" && rc.provenance.flagWords.company_list === LINKEDIN_FLAGS.company_list &&
        rc.provenance.notes[0] === "A made-up note." && rc.own.unplaced[0]?.suggestionTexts[0] === txt(CITY.kept) && rc.own.exclude_keywords.length === 120 &&
        rc.log[0]?.action === "seed" && rc.log[0].seededBy === "litest@host" && rc.log[0].after.keywords === 120 && rc.log[0].before === null,
      JSON.stringify(rc?.provenance));

    section("R2. PUT and the preview POST");
    const S = tags.save;
    const rowsOf = async (tag) => (await one(`SELECT count(*)::int AS n FROM client_linkedin_settings WHERE client_tag = $1`, [tag])).n;
    const logsOf = async (tag) => (await one(`SELECT count(*)::int AS n FROM client_linkedin_settings_log WHERE client_tag = $1`, [tag])).n;
    const loaded = (await get({ tag: S, kind: "people" })).body.people;
    const value = (o = {}) => ({ include_locations: [txt(CITY.kept), txt(CITY.rule)], exclude_locations: [], unplaced: [], exclude_keywords: ["quux diner", "Quux Kiosk", "quux zorbatorium"], ...o });
    T.role = "viewer";
    check("below manager: the save and the preview refused (403)",
      (await put({ tag: S, kind: "people", value: value(), version: loaded.version })).status === 403 && (await preview({ tag: S, kind: "people", value: value() })).status === 403);
    T.role = "manager";
    T.audits.length = 0;
    const pv = await preview({ tag: S, kind: "people", value: value({ include_locations: [txt(CITY.kept), `Nowhereville, ${st.name}`] }) });
    check("the preview: the plan and keywords of lists not saved, each refusal named, nothing written",
      pv.status === 200 && pv.body.plan.searches >= 1 && pv.body.errors.some((e) => /Nowhereville/.test(e)) && pv.body.keywords.union > 3 &&
        (await rowsOf(S)) === 0 && (await logsOf(S)) === 0, JSON.stringify(pv.body).slice(0, 300));
    const stale = await put({ tag: S, kind: "people", value: value(), version: "rules:old|starter:old" });
    check("a stale version: 409 with changed, nothing saved", stale.status === 409 && stale.body.changed === true && (await rowsOf(S)) === 0, JSON.stringify(stale.body));
    const badPlace = await put({ tag: S, kind: "people", value: value({ include_locations: [`Nowhereville, ${st.name}`] }), version: loaded.version });
    const badWord = await put({ tag: S, kind: "people", value: value({ exclude_keywords: ["x".repeat(121)] }), version: loaded.version });
    check("bad lists: 400 with each reason, nothing saved",
      badPlace.status === 400 && badPlace.body.errors?.some((e) => /Nowhereville/.test(e)) && badWord.status === 400 && /over 120 characters/.test(badWord.body.error) && (await rowsOf(S)) === 0,
      JSON.stringify([badPlace.body, badWord.body]).slice(0, 300));
    check("a tag that is no client: 404; no version: 400; a bad kind: 400",
      (await put({ tag: tagOf("R_NOBODY"), kind: "people", value: value(), version: "x" })).status === 404 && (await put({ tag: S, kind: "people", value: value() })).status === 400 &&
        (await put({ tag: S, kind: "jobs", value: value(), version: loaded.version })).status === 400);
    const first = await put({ tag: S, kind: "people", value: value(), version: loaded.version });
    check("the first save makes the client's own row from what was shown and edited",
      first.status === 200 && first.body.saved === true && first.body.view.from === "row" && first.body.view.provenance.source === "manual" &&
        first.body.view.own.exclude_keywords.length === 3 && (await rowsOf(S)) === 1 && (await logsOf(S)) === 1, JSON.stringify(first.body).slice(0, 300));
    const audit = T.audits.find((a) => a.action === "linkedin_settings");
    check("... one audit line, with counts only (no place, no keyword)",
      T.audits.length === 1 && Boolean(audit) && new RegExp(`^${S} people: 2 places, 0 left out, 0 unplaced, 3 keywords$`).test(audit.details) &&
        ![CITY.kept, CITY.rule, "quux", "kiosk"].some((w) => audit.details.toLowerCase().includes(w.toLowerCase())), JSON.stringify(T.audits));
    const same = await put({ tag: S, kind: "people", value: value(), version: first.body.view.version });
    check("a save that changes nothing: 200, nothing written or logged, no audit line",
      same.status === 200 && same.body.unchanged === true && same.body.saved === false && (await logsOf(S)) === 1 && T.audits.length === 1);
    const changed = await put({ tag: S, kind: "people", value: value({ exclude_keywords: ["quux diner"] }), version: first.body.view.version });
    const log0 = changed.body.view?.log?.[0];
    check("a change: logged, and the page's log shows the counts before and after",
      changed.status === 200 && changed.body.saved === true && log0?.action === "save" && log0.before.keywords === 3 && log0.after.keywords === 1 && (await logsOf(S)) === 2);
    check("... the other kind is untouched (its own row only when it is saved)", (await get({ tag: S, kind: "companies" })).body.companies.from === "rules_and_starter");
    const rp = (await get({ tag: tags.row, kind: "companies" })).body.companies;
    const addedUnplaced = await put({
      tag: tags.row, kind: "companies", version: rp.version,
      value: { include_locations: rp.own.include_locations.map((p) => p.entry), exclude_locations: [], exclude_keywords: rp.own.exclude_keywords,
        unplaced: [...rp.own.unplaced.map((u) => ({ side: u.side, field: u.field, value: u.value, why: u.why, suggestions: u.suggestions })), { side: "include", field: "cities", value: "Quux Made Up", why: "x", suggestions: [] }] },
    });
    check("a value not placed can be kept or removed, never added: 400", addedUnplaced.status === 400 && /kept or removed, not added/.test(addedUnplaced.body.error ?? ""), JSON.stringify(addedUnplaced.body));

    section("R3. LinkedIn counts and pulls: POST /api/companies/count and /runs with source linkedin");
    const R = tags.row;
    made.variants.push(await seedFixtureVariant(pool, R));
    const plan = async (tag = R) => (await call(routes.setup.GET, { query: { tag } })).body.linkedin;
    const count = (body, tag = R) => call(routes.count.POST, { body: { tag, mode: "demo", source: "linkedin", ...body } });
    const pull = (body) => call(routes.runs.POST, { body: { tag: R, mode: "demo", size: 5, matchCount: 10, source: "linkedin", ...body } });
    let li = await plan();
    await switches({ cp: true, pp: true, ls: false, tags: [R] });
    let r = await count({ linkedinVersion: li.version });
    check("LinkedIn searches off: 409, nothing counted", r.status === 409 && /LinkedIn searches are off/.test(r.body.error), JSON.stringify(r.body));
    r = await pull({ linkedinVersion: li.version });
    check("... and nothing pulled (409)", r.status === 409 && /LinkedIn searches are off/.test(r.body.error), JSON.stringify(r.body));
    await switches({ cp: false, pp: true, ls: true, tags: [R] });
    r = await count({ linkedinVersion: li.version });
    check("company pulls off: 409 (a LinkedIn company search needs them)", r.status === 409 && /Company pulls are off/.test(r.body.error));
    await switches({ cp: true, pp: true, ls: true, tags: [R], lsTags: [] });
    r = await count({ linkedinVersion: li.version });
    check("the client not on the LinkedIn searches' list: 409", r.status === 409 && /not on the LinkedIn searches' client list/.test(r.body.error));
    r = await pull({ linkedinVersion: li.version });
    check("... and its pull: 409", r.status === 409 && /not on the LinkedIn searches' client list/.test(r.body.error));
    await switches({ cp: true, pp: true, ls: true, tags: [R] });
    li = await plan();
    r = await count({ linkedinVersion: "row:old|filters:none" });
    check("its LinkedIn search changed since the page loaded it: 409 with changed", r.status === 409 && r.body.changed === true, JSON.stringify(r.body));
    check("a source that is not one: 400", (await count({ source: "clay" })).status === 400 && (await pull({ source: "clay" })).status === 400);
    r = await count({ linkedinVersion: li.version });
    check("the count: the LinkedIn search's companies (demo), with its source and the version it counted",
      r.status === 200 && r.body.source === "linkedin" && r.body.linkedinVersion === li.version && r.body.total > 0 && r.body.perSearch.length === li.searches, JSON.stringify(r.body).slice(0, 300));
    const aiark = await call(routes.count.POST, { body: { tag: R, mode: "demo" } });
    check("an AI Ark count's answer is as before 128 (no source, no LinkedIn version)", aiark.status === 200 && !("source" in aiark.body) && !("linkedinVersion" in aiark.body));
    T.worker = heartbeat({ linkedin: false });
    r = await pull({ linkedinVersion: li.version });
    check("a worker that doesn't do LinkedIn searches: 409", r.status === 409 && /doesn't do LinkedIn searches/.test(r.body.error), JSON.stringify(r.body));
    T.worker = heartbeat();
    const going = await one(`INSERT INTO aiark_company_runs (client_tag, mode, size_requested, filters, requests, source) VALUES ($1, 'demo', 1, '{}', '[{}]', 'ai_ark') RETURNING id`, [R]);
    r = await pull({ linkedinVersion: li.version });
    check("one pull per client, of either source: an AI Ark pull going refuses a LinkedIn one (409)", r.status === 409 && /already has a company pull going/.test(r.body.error));
    await pool.query(`DELETE FROM aiark_company_runs WHERE id = $1`, [going.id]);
    r = await pull({ linkedinVersion: "row:old|filters:none" });
    check("... a changed LinkedIn search: 409 with changed", r.status === 409 && r.body.changed === true);
    r = await pull({ linkedinVersion: li.version });
    const row = r.body.run ? await one(`SELECT source, filters FROM aiark_company_runs WHERE id = $1`, [r.body.run.id]) : null;
    check("the pull: 201, source linkedin, filters.linkedin with the version it was asked with",
      r.status === 201 && r.body.run.source === "linkedin" && row?.source === "linkedin" && row.filters.linkedin?.version === li.version && row.filters.linkedin_version === li.version,
      JSON.stringify(r.body).slice(0, 300));
    const listed = await call(routes.runs.GET, { query: { tag: R } });
    check("... the pulls list shows its source", listed.body.runs.some((x) => x.id === r.body.run?.id && x.source === "linkedin"));
    const lk = row?.filters.linkedin?.keywords;
    check("O1: the pull keeps keywords.sent and keywords.checked_after in filters.linkedin, and the whole union it checks after the pull",
      Array.isArray(lk?.sent) && Array.isArray(lk?.checked_after) && lk.checked_after.length > 0 && Array.isArray(lk?.union) && lk.checked_after.every((k) => lk.union.includes(k)) &&
        !("not_applied" in (lk ?? {})), JSON.stringify(Object.keys(lk ?? {})));
    check("O2: the pull keeps the places searched and those not searched, with why", Array.isArray(row?.filters.linkedin?.places) && row.filters.linkedin.places.length === 2 &&
      row.filters.linkedin.places_not_searched?.length === 1 && /outside the client's sending rules/.test(JSON.stringify(row.filters.linkedin.places_not_searched)),
      JSON.stringify({ places: row?.filters.linkedin?.places?.length, out: row?.filters.linkedin?.places_not_searched }));
    const again = await pull({ linkedinVersion: li.version });
    check("... a second pull while it is queued: 409", again.status === 409 && /already has a company pull going/.test(again.body.error));
    await pool.query(`UPDATE aiark_company_runs SET status = 'cancelled', finished_at = now() WHERE client_tag = $1 AND status IN ('queued', 'running')`, [R]);
    const sc0 = (await call(routes.setup.GET, { query: { tag: R } })).body;
    const ai = await call(routes.runs.POST, { body: { tag: R, mode: "demo", size: 5, matchCount: 10, rulesVersion: sc0.targeting.version, filtersVersion: sc0.filters.version } });
    check("a pull with no source is an AI Ark pull, as before 128", ai.status === 201 && ai.body.run.source === "ai_ark", JSON.stringify(ai.body).slice(0, 300));
    await pool.query(`UPDATE aiark_company_runs SET status = 'cancelled', finished_at = now() WHERE client_tag = $1 AND status IN ('queued', 'running')`, [R]);
    // Over the largest pull, a LinkedIn pull runs in parts as an AI Ark one does.
    const big = settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).company_pipeline.max_pull_size + 1;
    T.worker = heartbeat({ parts: false });
    r = await pull({ linkedinVersion: li.version, size: big });
    check("a LinkedIn pull over the largest pull, with a worker that can't pull in parts: 409", r.status === 409 && /can't pull in parts yet/.test(r.body.error ?? ""), JSON.stringify(r.body));
    T.worker = heartbeat();
    r = await pull({ linkedinVersion: li.version, size: big });
    check("... with one that can: 201, source linkedin, part 1 of a pull in parts the size of the largest pull",
      r.status === 201 && r.body.run.source === "linkedin" && r.body.run.size_requested === big - 1 && r.body.run.series?.part === 1 && r.body.run.series.total === big,
      JSON.stringify(r.body).slice(0, 300));
    await pool.query(`UPDATE aiark_company_runs SET status = 'cancelled', finished_at = now() WHERE client_tag = $1 AND status IN ('queued', 'running')`, [R]);

    section("R4. LinkedIn people runs: POST /api/companies/people/runs with source linkedin (409s, not the 400 of before 128)");
    const pli = (await call(routes.peopleSetup.GET, { query: { tag: R } })).body.linkedin;
    const prun = (body) => call(routes.peopleRuns.POST, { body: { tag: R, mode: "demo", source: "linkedin", maxPeople: 5, linkedinVersion: pli.version, ...body } });
    await switches({ cp: true, pp: false, ls: true, tags: [R] });
    r = await prun({});
    check("people runs off: 409", r.status === 409 && /People runs are off/.test(r.body.error), JSON.stringify(r.body));
    await switches({ cp: true, pp: true, ls: true, tags: [], lsTags: [R] });
    r = await prun({});
    check("the client not on the people runs' list: 409", r.status === 409 && /not on the people runs' client list/.test(r.body.error));
    await switches({ cp: true, pp: true, ls: false, tags: [R] });
    r = await prun({});
    check("LinkedIn searches off: 409", r.status === 409 && /LinkedIn searches are off/.test(r.body.error));
    await switches({ cp: true, pp: true, ls: true, tags: [R], lsTags: [] });
    r = await prun({});
    check("the client not on the LinkedIn searches' list: 409", r.status === 409 && /not on the LinkedIn searches' client list/.test(r.body.error));
    await switches({ cp: true, pp: true, ls: true, tags: [R] });
    T.worker = heartbeat({ linkedin: false });
    r = await prun({});
    check("a worker that doesn't do LinkedIn searches: 409", r.status === 409 && /doesn't do LinkedIn searches/.test(r.body.error));
    T.worker = heartbeat();
    r = await prun({ linkedinVersion: "row:old|filters:none" });
    check("its LinkedIn search changed: 409 with changed", r.status === 409 && r.body.changed === true, JSON.stringify(r.body));
    const goingRun = await one(`INSERT INTO aiark_people_runs (client_tag, mode, max_people, filters, source) VALUES ($1, 'demo', 1, '{}', 'ai_ark') RETURNING id`, [R]);
    r = await prun({});
    check("a people run of either source going for the client: 409", r.status === 409 && /already has a people run going/.test(r.body.error));
    await pool.query(`DELETE FROM aiark_people_runs WHERE id = $1`, [goingRun.id]);
    try {
      process.env.AIARK_DEMO_CREDITS = "100";
      r = await prun({});
    } finally {
      delete process.env.AIARK_DEMO_CREDITS;
    }
    check("AI Ark's balance under the people runs' minimum: 409, read free", r.status === 409 && /under the people runs' minimum/.test(r.body.error), JSON.stringify(r.body));
    check("a source that is not one: still 400", (await prun({ source: "clay" })).status === 400);
    r = await prun({});
    const prow = r.body.run ? await one(`SELECT source, filters FROM aiark_people_runs WHERE id = $1`, [r.body.run.id]) : null;
    check("a LinkedIn people run starts: 201, source linkedin, the version it was asked with and every keyword in its stored filters",
      r.status === 201 && r.body.run?.source === "linkedin" && prow?.source === "linkedin" && prow.filters.linkedin?.version === pli.version &&
        Array.isArray(prow.filters.linkedin?.keywords?.union) && Array.isArray(prow.filters.linkedin?.keywords?.checked_after),
      JSON.stringify(r.body).slice(0, 300));
    await pool.query(`UPDATE aiark_people_runs SET status = 'cancelled', finished_at = now() WHERE client_tag = $1 AND status IN ('queued', 'running', 'looked')`, [R]);
    // The Buy of a LinkedIn run that waits for it: refused while LinkedIn is off for the client or the worker lacks it.
    const looked = await one(`INSERT INTO aiark_people_runs (client_tag, mode, max_people, filters, source, status) VALUES ($1, 'demo', 1, '{}', 'linkedin', 'looked') RETURNING id`, [R]);
    const approvedAt = async () => (await one(`SELECT buy_approved_at FROM aiark_people_runs WHERE id = $1`, [looked.id])).buy_approved_at;
    await switches({ cp: true, pp: true, ls: false, tags: [R] });
    let b = await call(routes.buy.POST, { body: { id: looked.id } });
    check("Buy of a LinkedIn run while LinkedIn searches are off for the client: 409, nothing approved",
      b.status === 409 && /LinkedIn searches are off/.test(b.body.error ?? "") && (await approvedAt()) === null, JSON.stringify(b.body));
    await switches({ cp: true, pp: true, ls: true, tags: [R] });
    T.worker = heartbeat({ linkedin: false });
    b = await call(routes.buy.POST, { body: { id: looked.id } });
    check("... and with a worker that doesn't do LinkedIn searches: 409, nothing approved",
      b.status === 409 && /doesn't do LinkedIn searches/.test(b.body.error ?? "") && (await approvedAt()) === null, JSON.stringify(b.body));
    T.worker = heartbeat();
    await pool.query(`DELETE FROM aiark_people_runs WHERE id = $1`, [looked.id]);

    section("R5. The settings sheet: linkedin_sources");
    await resetSwitches();
    T.role = "manager";
    check("managers can't read or save the settings (403)", (await call(routes.settings.GET)).status === 403);
    T.role = "admin";
    const got = await call(routes.settings.GET);
    const input = serverLib.settingsInputOf(got.body.value);
    const lsNow = got.body.value?.linkedin_sources;
    check("the settings carry the LinkedIn switch, its client list and the people a company",
      got.status === 200 && typeof lsNow?.enabled === "boolean" && Array.isArray(lsNow.tags) && Number.isInteger(lsNow.people_per_company) &&
        JSON.stringify(input.linkedin_sources) === JSON.stringify(lsNow), JSON.stringify(lsNow));
    const edit = (body, f) => {
      const x = structuredClone(serverLib.settingsInputOf(body.value));
      f(x);
      return { body: { version: body.version, ...x } };
    };
    for (const [label, f, re] of [
      ["people a company out of range: 400", (x) => { x.linkedin_sources.people_per_company = 0; }, /People a company \(LinkedIn people runs\) must be a whole number from 1 to 100/],
      ["a client list with something that is not a tag: 400", (x) => { x.linkedin_sources.tags = ["not a tag!"]; }, /LinkedIn searches: not a tag! is not a client tag/],
      ["a switch that is not on or off: 400", (x) => { x.linkedin_sources.enabled = "yes"; }, /LinkedIn searches must be on or off/],
      ["not the block's shape: 400", (x) => { x.linkedin_sources = [1]; }, /LinkedIn searches: must be the switch/],
    ]) {
      const bad = await call(routes.settings.PUT, edit(got.body, f));
      check(label, bad.status === 400 && re.test(bad.body.error ?? ""), `${bad.status} ${bad.body.error ?? ""}`);
    }
    const lsRow = async () => one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = 'linkedin_sources'`);
    const lsBefore = await lsRow();
    const keep = await call(routes.settings.PUT, edit(got.body, (x) => {
      delete x.linkedin_sources;
      x.people_pipeline.max_people_per_run = x.people_pipeline.max_people_per_run === 299 ? 298 : 299;
    }));
    const lsKept = await lsRow();
    check("a save without linkedin_sources keeps it as stored, not written",
      keep.status === 200 && keep.body.changes?.some((c) => c.startsWith("most people a run")) && JSON.stringify(lsKept.value) === JSON.stringify(lsBefore.value) && lsKept.at === lsBefore.at,
      JSON.stringify(keep.body.changes ?? keep.body));
    const now2 = await call(routes.settings.GET);
    const L = tagOf("R_SHEET");
    const ppc = now2.body.value.linkedin_sources.people_per_company === 8 ? 9 : 8;
    T.audits.length = 0;
    const saved = await call(routes.settings.PUT, edit(now2.body, (x) => {
      x.linkedin_sources = { enabled: true, tags: [` ${L.toLowerCase()} `, L], people_per_company: ppc };
    }));
    const lsSaved = (await lsRow()).value;
    check("a save of the LinkedIn block: each change listed, and logged",
      saved.status === 200 && saved.body.changes.includes("LinkedIn searches off to on") && saved.body.changes.includes(`LinkedIn searches' clients no client to ${L}`) &&
        saved.body.changes.includes(`people a company (LinkedIn) ${now2.body.value.linkedin_sources.people_per_company} to ${ppc}`) && T.audits.some((a) => a.action === "enrich_settings"),
      JSON.stringify(saved.body.changes ?? saved.body));
    check("... tags upper case, once each, and the worker reads it",
      lsSaved.enabled === true && JSON.stringify(lsSaved.tags) === JSON.stringify([L]) && lsSaved.people_per_company === ppc &&
        settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).flagOn("linkedin_sources", L));
    T.role = "manager";
    await resetSwitches();

    section("R6. The setup routes' LinkedIn plans");
    T.worker = heartbeat();
    const sc = (await call(routes.setup.GET, { query: { tag: R } })).body;
    const eff = await linkedinSettingsFor(pool, { tag: R, kind: "companies" });
    check("GET /api/companies/setup: the LinkedIn company search, its switch (off), counts and version",
      sc.linkedin?.kind === "companies" && sc.linkedin.version === eff.version && sc.linkedin.from === "row" && sc.linkedin.switch.enabled === false &&
        sc.linkedin.places === 3 && sc.linkedin.unplaced === 1 && sc.linkedin.searches >= 1 && sc.linkedin.keywords.union === eff.keywords.union.length && sc.linkedin.keywords.checkedAfter > 0,
      JSON.stringify(sc.linkedin));
    check("... the worker's LinkedIn capability, and without it", sc.worker?.linkedin === true &&
      await (async () => {
        T.worker = heartbeat({ linkedin: false });
        const w = (await call(routes.setup.GET, { query: { tag: R } })).body.worker;
        T.worker = heartbeat();
        return w?.linkedin === false;
      })());
    check("... no client picked: no LinkedIn plan", (await call(routes.setup.GET)).body.linkedin === null);
    const ps = (await call(routes.peopleSetup.GET, { query: { tag: tags.norow } })).body;
    check("GET /api/companies/people/setup: the LinkedIn people search (a client with no row: rules and starter)",
      ps.linkedin?.kind === "people" && ps.linkedin.from === "rules_and_starter" && ps.linkedin.places === 2 && ps.linkedin.keywords.union >= 2 && ps.linkedin.searches >= 1,
      JSON.stringify(ps.linkedin));
    // Migration 147: the row client's people search with its own Clay lists (put back after).
    await pool.query(`UPDATE client_linkedin_settings SET clay_filters = $2 WHERE client_tag = $1 AND kind = 'people'`, [
      R, JSON.stringify({ ...EMPTY_PEOPLE_FILTERS, titles: ["Quux Wrangler"], people_per_company: 6, not_sent: [{ field: "industries_exclude", value: "Quux Courts", why: "made up" }], renamed: [] }),
    ]);
    const psClay = (await call(routes.peopleSetup.GET, { query: { tag: R } })).body;
    const lsClay = (await get({ tag: R, kind: "people" })).body;
    await pool.query(`UPDATE client_linkedin_settings SET clay_filters = NULL WHERE client_tag = $1 AND kind = 'people'`, [R]);
    check("a client with its own Clay lists: the people panel's plan shows its people a company; the AI Ark tab shows the lists and what is not sent (147)",
      psClay.linkedin?.switch?.peoplePerCompany === 6 && lsClay.people?.standard?.from === "clay" && lsClay.people.standard.peoplePerCompany === 6 &&
        lsClay.people.standard.titles === 1 && lsClay.people.standard.notSent.length === 1 && lsClay.switch?.peoplePerCompany !== undefined,
      JSON.stringify({ plan: psClay.linkedin?.switch, standard: lsClay.people?.standard ? { from: lsClay.people.standard.from, ppc: lsClay.people.standard.peoplePerCompany } : null }));
    const psBack = (await call(routes.peopleSetup.GET, { query: { tag: R } })).body;
    const sheetPpc = settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).linkedin_sources.people_per_company;
    check("... and without them, the settings sheet's people a company again",
      sheetPpc !== 6 && psBack.linkedin?.switch?.peoplePerCompany === sheetPpc, JSON.stringify({ back: psBack.linkedin?.switch, sheetPpc }));

    section("R7. O1 and O2 as the page and the routes show them");
    // How the page reads the engine's answer, on a made-up one (the made-up geo of part A): the
    // resolver's search (O2, narrowPlaces) and keywords.checkedAfter (O1), read in one function each.
    const view = await srcModule("lib/linkedin/server.ts");
    const simRow = { client_tag: "LITEST_SIM", kind: "companies", include_locations: [place("Quuxville"), place("Farville"), place(null)],
      exclude_locations: [], unplaced: [], exclude_keywords: ownWords(120), version: "v" };
    const simOf = (targeting) => resolveLinkedin({ tag: "LITEST_SIM", kind: "companies", targeting, saved: null, clientType: "OS", starter: { items: [], version: 1, updatedAt: "s", loaded: true }, row: simRow });
    const base = simOf({ include_locations: [place("Quuxville"), place("Barville")], version: "r" });
    const sim = view.areaView(base, GEO);
    check("the page reads O2 from the resolver's search: places sent, not searched, and the state searched as the rules' places inside it",
      JSON.stringify(sim.placesSent.map((p) => p.text)) === JSON.stringify(["Quuxville, Zedland", "Barville, Zedland"]) &&
        JSON.stringify(sim.notSearched.map((p) => p.text)) === JSON.stringify(["Farville, Zedland"]) &&
        sim.narrowed.length === 1 && sim.narrowed[0].entry.text === "Zedland" && sim.narrowed[0].into.length === 2 &&
        JSON.stringify(sim.placesSent.map((p) => p.entry)) === JSON.stringify(base.search.include), JSON.stringify(sim));
    const noRules = view.areaView(simOf(null), GEO);
    check("... a client whose rules hold no places: its own places sent as they are, nothing narrowed or left out",
      noRules.placesSent.length === 3 && noRules.narrowed.length === 0 && noRules.notSearched.length === 0, JSON.stringify(noRules));
    check("the page reads O1's list from the resolver's keywords.checkedAfter",
      JSON.stringify(view.checkedAfterOf(base)) === JSON.stringify(base.keywords.checkedAfter) && view.checkedAfterOf(base).length > 0 &&
        view.keywordsView(base).checkedAfter.length === base.keywords.checkedAfter.length);
    const rv = (await get({ tag: R, kind: "companies" })).body.companies;
    // The built-in competitors list as the database holds it (the 069 seed when it has none) adds its new terms to the union.
    const listAdded = keywordsFor([], await readCompetitors(pool)).list.added.length;
    check("O1: the keywords AI Ark's request can't hold are listed, to be checked after the pull, none dropped",
      rv.keywords.checkedAfter.length > 0 && rv.keywords.union === CLEANING_EXCLUDE_KEYWORDS.length + listAdded + 120 && rv.keywords.checkedAfter.every((k) => rv.own.exclude_keywords.includes(k)),
      `${rv.keywords.union} with ${listAdded} from the list`);
    const texts = [...rv.plan.notes, ...(await plan()).notes, ...(await preview({ tag: R, kind: "companies", value: { include_locations: rv.own.include_locations.map((p) => p.entry), exclude_locations: [], unplaced: [], exclude_keywords: rv.own.exclude_keywords } })).body.plan.notes];
    check("O1: nothing on the page or the Companies tab says 'not applied'; the notes say 'checked after the pull (AI Ark limit)'",
      !texts.some((n) => /not applied/i.test(n)) && texts.some((n) => n.includes("checked after the pull (AI Ark limit)")), texts.join(" | ").slice(0, 300));
    check("O2: a city the rules cover is searched; the state they don't cover is searched as the rules' cities inside it",
      JSON.stringify(rv.placesSent.map((p) => p.text)) === JSON.stringify([txt(CITY.kept), txt(CITY.rule)]) && rv.narrowed.length === 1 && rv.narrowed[0].entry.text === txt(null) &&
        JSON.stringify(rv.narrowed[0].into.map((p) => p.text)) === JSON.stringify([txt(CITY.kept), txt(CITY.rule)]), JSON.stringify([rv.placesSent, rv.narrowed]));
    check("O2: a city outside the rules is not searched, and listed, with the way to bring it in",
      JSON.stringify(rv.notSearched.map((p) => p.text)) === JSON.stringify([txt(CITY.out)]) && rv.plan.notes.some((n) => n.includes("not searched: outside the client's sending rules") && n.includes("Clients page or onboarding sheet")),
      JSON.stringify([rv.notSearched, rv.plan.notes]));
    const sp = await plan();
    check("O2: the Companies tab counts the same", sp.placesSent === 2 && sp.notSearched === 1 && sp.narrowed === 1 && sp.places === 3, JSON.stringify(sp));
    const nrv = (await get({ tag: tags.norules, kind: "companies" })).body.companies;
    check("O2: a client whose rules hold no places is not narrowed", nrv.rules.places === 0 && nrv.notSearched.length === 0 && nrv.placesSent.length === 1 && nrv.plan.blockers.length === 0);
    const ev = (await get({ tag: tags.empty, kind: "companies" })).body.companies;
    check("O2: nothing left inside the rules: blocked, with the reason, never a search without places",
      ev.placesSent.length === 0 && ev.notSearched.length === 1 && ev.plan.searches === 0 && ev.plan.blockers.length > 0, JSON.stringify(ev.plan));
    await switches({ cp: true, pp: true, ls: true, tags: [tags.empty] });
    const evc = await count({ linkedinVersion: ev.searchVersion }, tags.empty);
    check("... and its count: 400 with that reason, nothing counted", evc.status === 400 && evc.body.error === ev.plan.blockers.join(" "), JSON.stringify(evc.body));
    await resetSwitches();
    const after = await all(`SELECT client_tag, kind, include_locations FROM client_linkedin_settings WHERE client_tag = ANY($1::text[]) ORDER BY client_tag, kind`, [[tags.row, tags.norules, tags.empty]]);
    // jsonb keeps its own key order, so entries are compared part by part, in list order.
    const canon = (list) => JSON.stringify(list.map((e) => [e.country, e.state ?? null, e.city ?? null]));
    check("the stored lists never change for a view, a count or a pull",
      after.length === 4 && after.filter((x) => x.client_tag === R).every((x) => canon(x.include_locations) === canon(rowPlaces)) &&
        after.filter((x) => x.client_tag !== R).every((x) => canon(x.include_locations) === canon([at(CITY.out)])), JSON.stringify(after));
  } finally {
    T.role = "manager";
    T.worker = null;
    delete process.env.AIARK_DEMO_CREDITS;
    const runIds = (await all(`SELECT id FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((x) => x.id);
    await pool.query(`DELETE FROM aiark_companies WHERE run_id = ANY($1::uuid[])`, [runIds]);
    await pool.query(`DELETE FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
    const peopleRunIds = (await all(`SELECT id FROM aiark_people_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((x) => x.id);
    await pool.query(`DELETE FROM aiark_people WHERE people_run_id = ANY($1::uuid[])`, [peopleRunIds]);
    await pool.query(`DELETE FROM aiark_people_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
    const tables = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((x) => x.id);
    await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tables]);
    await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
    await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
    for (const v of made.variants) await pool.query(`DELETE FROM enrich_originals WHERE variant = $1`, [v]);
    await pool.query(`DELETE FROM geo_locations WHERE geoname_id = ANY($1::bigint[])`, [made.geo]);
    await restoreSettings();
  }
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function cleanup() {
  await pool.query(`UPDATE enrich_tables SET is_paused = false WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const pulls = (await all(`SELECT id FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  const runs = (await all(`SELECT id FROM aiark_people_runs WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM aiark_companies WHERE run_id = ANY($1::uuid[]) OR company_id = ANY($2::text[])`, [pulls, created.registry ?? []]);
  await pool.query(`DELETE FROM aiark_people WHERE people_run_id = ANY($1::uuid[])`, [runs]);
  await pool.query(`DELETE FROM aiark_people_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM aiark_company_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const tables = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tables]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_worker_state WHERE id = $1`, [WORKER_ID]);
  await pool.query(`DELETE FROM enrich_originals WHERE starts_with(variant, 'litest')`);
  await pool.query(`DELETE FROM geo_locations WHERE geoname_id >= 9990100000 AND geoname_id < 9990200000`);
  await pool.query(`DELETE FROM client_linkedin_settings_log WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_linkedin_settings WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, $1)`, [PREFIX]);
}

const ready = await one(
  `SELECT to_regclass('public.client_linkedin_settings') IS NOT NULL AND to_regclass('public.aiark_people_runs') IS NOT NULL AS ok`
);
if (!ready.ok) {
  console.error("Refusing to run: migrations 125 to 128 are not all in this database.");
  await pool.end();
  process.exit(1);
}
const busy = await one(
  `SELECT (SELECT count(*)::int FROM aiark_company_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1))
        + (SELECT count(*)::int FROM aiark_people_runs WHERE status IN ('queued', 'running') AND NOT starts_with(client_tag, $1)) AS n`,
  [PREFIX]
);
if (busy.n) {
  console.error(`Refusing to run: ${busy.n} company pull(s) or people run(s) are queued or running in this database. Let them finish or cancel them first.`);
  await pool.end();
  process.exit(1);
}
const t0 = Date.now();
const settingsBefore = JSON.stringify(await all(`SELECT key, value FROM enrich_settings ORDER BY key`));
const countsBefore = await one(`SELECT (SELECT count(*)::int FROM leads) AS leads, (SELECT count(*)::int FROM push_items) AS push_items, (SELECT count(*)::int FROM upload_batches) AS uploads`);
try {
  await cleanup();
  partA();
  partO3();
  partQ();
  const geo = await loadGeo(pool);
  await partB(geo);
  await partQdb(geo);
  await partC();
  await partR();
  section("Z. Nothing left the machine, and the database's sends are as they were");
  check("nothing tried to reach any address", net.refused === 0, `${net.refused} refused`);
  check("no test address reached leads", (await one(`SELECT count(*)::int AS n FROM leads WHERE email LIKE $1`, [`%.${TEST_HOST}`])).n === 0);
  const countsAfter = await one(`SELECT (SELECT count(*)::int FROM leads) AS leads, (SELECT count(*)::int FROM push_items) AS push_items, (SELECT count(*)::int FROM upload_batches) AS uploads`);
  check("leads, push items and uploads did not move", JSON.stringify(countsAfter) === JSON.stringify(countsBefore), JSON.stringify({ countsBefore, countsAfter }));
} catch (e) {
  failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const leftover = await one(
    `SELECT (SELECT count(*)::int FROM client_tags WHERE starts_with(tag, $1)) AS clients,
            (SELECT count(*)::int FROM client_linkedin_settings WHERE starts_with(client_tag, $1)) AS rows,
            (SELECT count(*)::int FROM geo_locations WHERE geoname_id >= 9990000000) AS cities,
            (SELECT count(*)::int FROM aiark_company_runs WHERE starts_with(client_tag, $1)) AS pulls,
            (SELECT count(*)::int FROM aiark_people_runs WHERE starts_with(client_tag, $1)) AS runs,
            (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, $1)) AS tables,
            (SELECT count(*)::int FROM enrich_originals WHERE starts_with(variant, 'litest')) AS originals`,
    [PREFIX]
  );
  const settingsBack = JSON.stringify(await all(`SELECT key, value FROM enrich_settings ORDER BY key`)) === settingsBefore;
  const clean = Object.values(leftover).every((n) => n === 0) && settingsBack;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...leftover, settingsBack })}`}`);
  console.log(`${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await pool.end();
  process.exit(failed || !clean ? 1 : 0);
}
