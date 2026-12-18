// A lead's place outside the location job's passes, with migration 162's rules
// and the lead rule of 2026-12-19 (a "New York", NY lead with no ZIP or a
// Manhattan ZIP is Manhattan, with another ZIP New York City): a lead's edit
// (PATCH /api/leads/edit), the company inference
// (scripts/infer-company-locations.mjs), the Unresolved queue's save (POST
// /api/locations/unresolved) and its AI resolver
// (scripts/resolve-unresolved-locations.mjs), the backfill of the stored
// rows (scripts/backfill-nyc-manhattan.mjs), and the writes that change a
// placed lead's ZIP (an upload's merge and replace, the leads API, the Bison
// import). LOCAL DATABASE ONLY: made-up leads under lpt162.example, made-up
// company_locations rows (company keys "lpt162 ..."), made-up upload batches
// (files "lpt162-zip-..."), removed at the end and before the start (a cut-off run's);
// the location_aliases row the queue and the resolver write for "newyork" is
// put back as it was. The inference and the resolver run once each over every
// lead of the local database they take, as their crons would, with OpenAI's
// answers from a stub (scripts/fixtures/openai-stub.mjs, a made-up key).
//
//   node --env-file=.env.local scripts/test-lead-places.mjs
//
// Run it under the shared local-database lock, with migrations 162 and 169 in
// the local database (169: scripts/fixtures/migration-169.mjs apply, and
// back-out after, until 169 is on main); B2 backs 169 out through that fixture
// for a moment and applies it again. Nothing reaches a network: fetch is
// replaced here and in the child processes, and refuses every address but the
// stub's. The routes run for real through the TypeScript loader
// (scripts/fixtures/test-support.mjs) with stand-ins for the session, the
// service client (a pg-backed one for the routes' calls) and the shared pool.
//
//   E. the edit: a ZIP edit of a "New York", NY lead whose country text is
//      "USA" (as the location job writes it) moves it between Manhattan and
//      New York City and keeps its codes, its texts and the source of its
//      place; clearing its ZIP puts it on Manhattan (the lead rule); a city
//      edit with country "USA" re-resolves (it used to find no state and send
//      the lead to the Unresolved queue); "new york" typed with a Manhattan
//      ZIP; Texas' New York left alone by a ZIP edit; a country typed by name;
//      a country no one has
//   I. the inference: a cached "New York" with no id, a propagated "New York"
//      from partial leads and an AI answer "New York", NY placed on Manhattan
//      (the lead rule, no ZIP: the AI's text kept), "New York City" on New York
//      City, a cached "Bronx" on The Bronx; a cached city the reference doesn't
//      hold left partial, never 'resolved' with no id; a cached place with an
//      id as before
//   U. the Unresolved queue's save: a "New York" variation saved as New York
//      City in NY places each lead by its own ZIP and keeps its text, its
//      city_pre_clean's too; a lead whose variation is only its state_pre_clean
//      goes on New York City as before; another place as before
//   R. the AI resolver: a "New York" variation resolved to New York City (its
//      first pass, and its per-lead pass) places each lead by its own ZIP, a
//      lead whose variation is only its state_pre_clean on New York City
//   B. the backfill of stored rows: the leads part's dry run (counts and
//      shapes), apply (refused without the dry run's number, or over an undo
//      file that exists; in batches, only the expected leads, the undo file
//      first), undo (only the leads still as it left them); the cache part's
//      dry run, apply and undo
//   B2. the backfill's undo with 169 backed out first: the command's undo of
//      the leads and cache parts runs (only the rows still as the apply left
//      them; nothing more a second time; refused without its file or with
//      another part's), its dry run and apply refuse; 169 applied again
//   W. a write that changes a placed "New York", NY lead's ZIP moves it by
//      the lead rule in the same statement (zipChangeSql): an upload's merge
//      (a ZIP filled where there was none or a placeholder; a stored ZIP kept)
//      and replace (the ZIP chosen, or not), the leads API's upsert
//      (POST /api/v1/leads, its city too) and the Bison import
//      (scripts/import-bison-drive.mjs, run on a made-up export); New York
//      City written out, Texas' New York, a lead the location job has not
//      placed and a write that leaves the ZIP stay where they are

import pg from "pg";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl, ROUTE_STUBS, routeLoader } from "./fixtures/test-support.mjs";
import { CITY_ALIASES, MANHATTAN_ID, zipChangeSql, zipPlace } from "./lib/city-aliases.mjs";
import { cityKey } from "./lib/aiark/geo.mjs";
import {
  applyRegistry, applyRows, dryRunCache, dryRunLeads, preconditions, readUndo, undoRows,
} from "./backfill-nyc-manhattan.mjs";
import { apply169, backOut169, status169 } from "./fixtures/migration-169.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
const count = checker();
const { check, section } = count;
const DOMAIN = "lpt162.example";
const KEYS = "lpt162 %";
const NYC = CITY_ALIASES.find((a) => a.alias === "newyork").id;
const BRONX = CITY_ALIASES.find((a) => a.alias === "bronx").id;

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let refused = 0;
globalThis.fetch = async () => {
  refused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// ── The route, with stand-ins for the session, the service client and the pool ─
ROUTE_STUBS["@/lib/supabase/server"] = `export async function createClient() {
  const t = globalThis.__routeTest;
  return { auth: { getUser: async () => ({ data: { user: t.role ? { id: t.userId, email: "editor@${DOMAIN}" } : null } }) } };
}`;
ROUTE_STUBS["@/lib/supabase/admin"] = `export function createAdminClient() { return globalThis.__routeTest.admin; }`;
ROUTE_STUBS["@/lib/db/pool"] = `export function getPool() { return globalThis.__routeTest.pool; }`;
// The leads API (part W): any token is a made-up one, and its request log is not kept.
ROUTE_STUBS["@/lib/api/validate-token"] = `export async function validateApiToken() { return { valid: true, tokenId: "lpt162-token", tokenName: "lpt162" }; }`;
ROUTE_STUBS["@/lib/api/log-request"] = `export async function logApiRequest() {}`;
const { T, route, call, srcModule } = routeLoader(randomUUID());
const history = [];
// The four calls the edit route makes through the service client, on the local database.
T.pool = pool;
T.admin = {
  from(table) {
    if (table === "user_profiles") {
      return { select: () => ({ eq: () => ({ single: async () => ({ data: T.role ? { role: T.role, full_name: "Test editor", email: `editor@${DOMAIN}` } : null }) }) }) };
    }
    if (table === "lead_history") return { insert: async (row) => (history.push(row), { error: null }) };
    if (table !== "leads") throw new Error(`no stand-in for ${table}`);
    return {
      select: () => ({
        eq: (col, val) => ({
          maybeSingle: async () => ({ data: (await pool.query(`SELECT * FROM leads WHERE ${col} = $1`, [val])).rows[0] ?? null, error: null }),
        }),
      }),
      update: (obj) => ({
        eq: (col, val) => ({
          select: () => ({
            single: async () => {
              const keys = Object.keys(obj);
              try {
                const { rows } = await pool.query(
                  `UPDATE leads SET ${keys.map((k, i) => `"${k}" = $${i + 2}`).join(", ")} WHERE ${col} = $1 RETURNING *`,
                  [val, ...keys.map((k) => obj[k])]
                );
                return { data: rows[0] ?? null, error: rows[0] ? null : { message: "no row" } };
              } catch (e) {
                return { data: null, error: { message: e.message } };
              }
            },
          }),
        }),
      }),
    };
  },
};

// ── Made-up leads ───────────────────────────────────────────────────────────

let n = 0;
async function lead(fields) {
  const row = { email: `lead${++n}@${DOMAIN}`, company: "lpt162 edit", ...fields };
  const cols = Object.keys(row);
  return (await one(`INSERT INTO leads (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id::text AS id`,
    cols.map((c) => row[c]))).id;
}
const placeOf = (id) =>
  one(`SELECT city, state, country, postal_code, state_code, country_code, location_id::int AS location_id, location_status, location_source
         FROM leads WHERE id = $1`, [id]);
const idIn = async (country, state, city) =>
  (await one(`SELECT (SELECT g.geoname_id FROM geo_locations g WHERE g.geoname_id = ANY(fn_city_ids($1, $2, $3))
                       ORDER BY g.population DESC NULLS LAST, g.geoname_id LIMIT 1)::int AS id`, [country, state, city])).id;

const BATCH_FILES = "lpt162-zip-%";
async function cleanup() {
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%@${DOMAIN}`]);
  await pool.query(`DELETE FROM company_locations WHERE company_key LIKE $1`, [KEYS]);
  await pool.query(`DELETE FROM upload_batches WHERE filename LIKE $1`, [BATCH_FILES]);
}

// ── E. The edit ─────────────────────────────────────────────────────────────

async function partE(ids) {
  section("E. A lead's edit: the country text read as a code, a ZIP edit moving only a \"New York\", NY lead within its state");
  const R = await route("leads/edit");
  const edit = async (id, fields) => {
    history.length = 0;
    const res = await call(R.PATCH, { body: { id, fields } });
    return { ...res, note: history[0]?.notes ?? "" };
  };
  const same = (a, b, keys) => keys.every((k) => a[k] === b[k]);
  const KEPT = ["city", "state", "country", "state_code", "country_code", "location_source"];

  // The reviewed case: a "New York", NY lead as the location job left it (country "USA"), no place yet.
  const b = await lead({ city: "New York", state: "New York", country: "USA", state_code: "NY", country_code: "US", location_status: "partial", location_source: "source" });
  const b0 = await placeOf(b);
  let r = await edit(b, { postal_code: "10013" });
  let p = await placeOf(b);
  check('a ZIP edit (10013) of a "New York", NY lead whose country is "USA" puts it on Manhattan, resolved',
    r.status === 200 && p.location_id === MANHATTAN_ID && p.location_status === "resolved", JSON.stringify({ r: r.body?.error ?? r.note, p }));
  check("... keeping its codes, its city, state and country text and the source of its place ('source')",
    same(p, b0, KEPT) && p.postal_code === "10013", JSON.stringify({ p, b0 }));
  check("... and says so in the lead's history", /re-resolved from the ZIP/.test(r.note), r.note);

  // A company-inferred lead already on New York City: the ZIP moves it, and it stays company-inferred.
  const a = await lead({ city: "New York", state: "New York", country: "USA", state_code: "NY", country_code: "US",
    location_id: NYC, location_status: "resolved", location_source: "company-propagation" });
  const a0 = await placeOf(a);
  r = await edit(a, { postal_code: " 10279-1234 " });
  p = await placeOf(a);
  check("a company-inferred New York City lead given a Manhattan ZIP (with +4) moves to Manhattan and stays company-propagation",
    p.location_id === MANHATTAN_ID && p.location_status === "resolved" && same(p, a0, KEPT), JSON.stringify(p));
  r = await edit(a, { postal_code: "11201" });
  p = await placeOf(a);
  check("... a ZIP outside Manhattan (11201) puts it back on New York City, the same columns kept",
    p.location_id === NYC && p.location_status === "resolved" && same(p, a0, KEPT), JSON.stringify(p));
  r = await edit(a, { postal_code: "" });
  p = await placeOf(a);
  check("... and clearing its ZIP puts it on Manhattan (the lead rule: a \"New York\", NY lead with no ZIP is Manhattan's), the same columns kept",
    p.location_id === MANHATTAN_ID && p.location_status === "resolved" && p.postal_code === null && same(p, a0, KEPT) && /re-resolved from the ZIP/.test(r.note),
    JSON.stringify({ p, note: r.note }));
  r = await edit(a, { postal_code: "10301" });
  p = await placeOf(a);
  check("... a Staten Island ZIP (10301) puts it back on New York City: a ZIP outside Manhattan is the city's, never a borough's",
    p.location_id === NYC && p.location_status === "resolved" && same(p, a0, KEPT), JSON.stringify(p));

  // A city edit on a lead whose country text is "USA": the state lookup now reads it as US.
  const c = await lead({ city: "Dallas", state: "TX", country: "USA", state_code: "TX", country_code: "US", location_id: ids.dallas, location_status: "resolved", location_source: "source" });
  r = await edit(c, { city: "austin" });
  p = await placeOf(c);
  check('a city edit with country "USA" re-resolves in the lead\'s state (it used to find no state: Unresolved queue)',
    r.status === 200 && p.location_id === ids.austin && p.location_status === "resolved" && p.state_code === "TX" && p.country_code === "US" &&
      p.city === "Austin" && p.location_source === "manual-edit", JSON.stringify({ p, note: r.note }));

  // "new york" typed in NY on a lead with a Manhattan ZIP: Manhattan, the typed text kept.
  const d = await lead({ city: "Albany", state: "NY", country: "United States", postal_code: "10013", state_code: "NY", country_code: "US",
    location_id: ids.albany, location_status: "resolved", location_source: "source" });
  r = await edit(d, { city: "new york" });
  p = await placeOf(d);
  check('"new york" typed on a lead with a Manhattan ZIP (country "United States"): Manhattan, the text kept as typed',
    p.location_id === MANHATTAN_ID && p.location_status === "resolved" && p.city === "new york" && p.location_source === "manual-edit", JSON.stringify(p));

  // Texas' New York: a ZIP edit is no reason to re-read it.
  const e = await lead({ city: "New York", state: "TX", country: "USA", state_code: "TX", country_code: "US", location_id: ids.txNewYork, location_status: "resolved", location_source: "source" });
  const e0 = await placeOf(e);
  r = await edit(e, { postal_code: "75770" });
  p = await placeOf(e);
  check("Texas' New York: a ZIP edit leaves its place as it was (no re-read)",
    p.location_id === ids.txNewYork && p.location_status === "resolved" && same(p, e0, KEPT) && !/re-resolved/.test(r.note), JSON.stringify({ p, note: r.note }));

  // A country typed by name, on a lead the location job could not place.
  const f = await lead({ city: "Toronto", state: "ON", country: "USA", location_status: "unresolved" });
  r = await edit(f, { country: "Canada" });
  p = await placeOf(f);
  check('a country typed by name ("Canada") places the lead in that country',
    p.location_id === ids.toronto && p.location_status === "resolved" && p.state_code === "ON" && p.country_code === "CA", JSON.stringify(p));

  // A country no one has, typed: it still finds no state, as before.
  const g = await lead({ city: "Austin", state: "TX", country: "USA", state_code: "TX", country_code: "US", location_id: ids.austin, location_status: "resolved", location_source: "source" });
  r = await edit(g, { country: "Xqland" });
  p = await placeOf(g);
  check("a country no one has, typed, still finds no state (Unresolved queue, as before)",
    p.location_status === "unresolved" && p.location_id === null && /Unresolved/.test(r.note), JSON.stringify({ p, note: r.note }));

  // No country text at all: the stored code is used.
  const h = await lead({ city: "Dallas", state: "TX", state_code: "TX", country_code: "US", location_id: ids.dallas, location_status: "resolved", location_source: "source" });
  r = await edit(h, { city: "Austin" });
  p = await placeOf(h);
  check("no country text: the city edit resolves in the stored country", p.location_id === ids.austin && p.country_code === "US", JSON.stringify(p));
}

// ── I. The company inference ────────────────────────────────────────────────

const STUB = fileURLToPath(new URL("./fixtures/openai-stub.mjs", import.meta.url));
/** A script of this folder run as a child process with OpenAI's answers from the stub and a made-up key: { status, out }. */
function runScript(name, args, answers) {
  const run = spawnSync(process.execPath, ["--import", STUB, fileURLToPath(new URL(`./${name}`, import.meta.url)), ...args], {
    env: { ...process.env, DATABASE_URL: url, OPENAI_API_KEY: "made-up-for-the-stub", OPENAI_STUB: JSON.stringify(answers) },
    encoding: "utf8",
    timeout: 180_000,
  });
  return { status: run.status, out: `${run.stdout}\n${run.stderr}` };
}

async function partI(ids) {
  section("I. The company inference: a city with no id looked up as a lead with no ZIP is placed; never 'resolved' with no id");
  const cache = async (key, city, id, source) =>
    pool.query(`INSERT INTO company_locations (company_key, geoname_id, city, state_code, country_code, granularity, source)
                VALUES ($1, $2, $3, 'NY', 'US', 'city', $4)`, [key, id, city, source]);
  await cache("lpt162 cache ny", "New york", null, "propagation");
  await cache("lpt162 cache bronx", "Bronx", null, "propagation");
  await cache("lpt162 cache nowhere", "Xqnowhere", null, "propagation");
  await cache("lpt162 cache placed", "Albany", ids.albany, "ai");
  const none = { city: null, state: null, country: null, state_code: null, country_code: null, location_status: null };
  const cny = await lead({ ...none, company: "LPT162 Cache NY" });
  const cbx = await lead({ ...none, company: "LPT162  cache bronx " });
  const cnw = await lead({ ...none, company: "LPT162 Cache Nowhere" });
  const cpl = await lead({ ...none, company: "LPT162 Cache Placed" });
  // Three placed-in-state leads of one company with no id (as "New York", NY leads were before 162), and one with no place.
  for (let i = 0; i < 3; i++) {
    await lead({ company: "LPT162 Prop", city: "New York", state: "New York", country: "USA", state_code: "NY", country_code: "US", location_status: "partial", location_source: "source" });
  }
  const prop = await lead({ ...none, company: "LPT162 Prop" });
  // Companies only the AI pass places (no phone, a .com domain): its answers from the stub.
  const aiNy = await lead({ ...none, company: "LPT162 AI NY", domain: "lpt162-ai-ny.example" });
  const aiNyc = await lead({ ...none, company: "LPT162 AI NYC", domain: "lpt162-ai-nyc.example" });
  const aiBronx = await lead({ ...none, company: "LPT162 AI Bronx", domain: "lpt162-ai-bronx.example" });

  const run = runScript("infer-company-locations.mjs", [], {
    byName: {
      "LPT162 AI NY": { city: "New York", state_code: "NY", country: "US", confidence: "high" },
      "LPT162 AI NYC": { city: "New York City", state_code: "NY", country: "US", confidence: "high" },
      "LPT162 AI Bronx": { city: "Bronx", state_code: "NY", country: "US", confidence: "high" },
    },
  });
  check("the inference ran, its AI pass answered by the stub and nothing else reached", run.status === 0 && !/\[openai-stub\] refused/.test(run.out) &&
    /\[openai-stub\] [1-9]\d* call\(s\) answered/.test(run.out), run.out.slice(-600));
  check("... and found 4 companies' cities with no id, 3 of them placed", /cities with no geoname id: 4 companies, 3 placed by name/.test(run.out), run.out.slice(-600));

  const at = (id) => placeOf(id);
  let p = await at(cny);
  check('a cached "New york", NY with no id: Manhattan (the lead rule, no ZIP), resolved, the cached text and the company source',
    p.location_id === MANHATTAN_ID && p.location_status === "resolved" && p.city === "New york" && p.state_code === "NY" && p.location_source === "company-propagation",
    JSON.stringify(p));
  p = await at(cbx);
  check('a cached "Bronx", NY with no id: The Bronx, resolved', p.location_id === BRONX && p.location_status === "resolved", JSON.stringify(p));
  p = await at(cnw);
  check("a cached city the reference doesn't hold: partial at state level, never resolved with no id",
    p.location_id === null && p.location_status === "partial" && p.state_code === "NY" && p.country_code === "US", JSON.stringify(p));
  p = await at(cpl);
  check("a cached place with an id: placed on it as before", p.location_id === ids.albany && p.location_status === "resolved", JSON.stringify(p));
  p = await at(prop);
  check('a company whose placed leads are "New York", NY with no id: its lead on Manhattan, resolved, company-propagation',
    p.location_id === MANHATTAN_ID && p.location_status === "resolved" && p.city === "New York" && p.location_source === "company-propagation", JSON.stringify(p));
  const ai = [await at(aiNy), await at(aiNyc), await at(aiBronx)];
  check('the AI pass: "New York", NY is Manhattan, its text kept; "New York City" New York City; "Bronx" The Bronx in the reference\'s spelling; all company-ai',
    ai[0].location_id === MANHATTAN_ID && ai[0].city === "New York" && ai[1].location_id === NYC && ai[1].city === "New York City" &&
      ai[2].location_id === BRONX && ai[2].city === "The Bronx" && ai.every((x) => x.location_status === "resolved" && x.location_source === "company-ai"),
    JSON.stringify(ai));
  const rows = (await pool.query(`SELECT company_key, geoname_id::int AS id, city FROM company_locations WHERE company_key LIKE $1 ORDER BY 1`, [KEYS])).rows;
  const byKey = Object.fromEntries(rows.map((r) => [r.company_key, r.id]));
  check("... the new cache rows hold those ids; cache rows already stored keep what they held (the backfill's cache part sets those)",
    byKey["lpt162 prop"] === MANHATTAN_ID && byKey["lpt162 ai ny"] === MANHATTAN_ID && byKey["lpt162 ai nyc"] === NYC && byKey["lpt162 ai bronx"] === BRONX &&
      byKey["lpt162 cache ny"] === null && byKey["lpt162 cache bronx"] === null && byKey["lpt162 cache placed"] === ids.albany,
    JSON.stringify(byKey));
  const bad = await one(`SELECT count(*)::int AS n FROM leads WHERE email LIKE $1 AND location_status = 'resolved' AND location_id IS NULL`, [`%@${DOMAIN}`]);
  check("no made-up lead is 'resolved' with no id", bad.n === 0, JSON.stringify(bad));
}

// ── The location_aliases row the queue and the resolver write ───────────────

/** The row of location_aliases under this key now (null when none), to put back after. */
const aliasRow = (key) => one(`SELECT * FROM location_aliases WHERE alias_key = $1`, [key]).then((r) => r ?? null);
async function putAliasBack(key, row) {
  await pool.query(`DELETE FROM location_aliases WHERE alias_key = $1`, [key]);
  if (!row) return;
  const cols = Object.keys(row);
  await pool.query(`INSERT INTO location_aliases (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map((c) => row[c]));
}

/** Made-up unresolved leads of one variation text, each with its ZIP: [{ id, zip }]. */
async function unresolved(text, zips, company) {
  const out = [];
  for (const zip of zips) {
    out.push({ zip, id: await lead({ company, city: text, state: null, country: null, postal_code: zip, location_status: "unresolved" }) });
  }
  return out;
}

/** A made-up unresolved lead whose queue text comes from raw_data (city_pre_clean or state_pre_clean), its city blank: its id. */
const prefilled = (raw, company, zip = null, city = null) =>
  lead({ company, city, state: null, country: null, postal_code: zip, location_status: "unresolved", raw_data: raw });

// ── U. The Unresolved queue's save ──────────────────────────────────────────

async function partU() {
  section('U. The Unresolved queue\'s save: a "New York" variation saved as New York City in NY goes by each lead\'s ZIP, its text kept');
  const R = await route("locations/unresolved");
  T.role = "admin";
  const before = await aliasRow("newyork");
  try {
    const text = "New-York";
    const leads = await unresolved(text, [null, "   ", "10013", "11201", "10301-1234"], "lpt162 queue");
    // The same variation from a lead's city_pre_clean (its city blank), and from a lead's state_pre_clean alone.
    const cityPre = await prefilled({ city_pre_clean: text }, "lpt162 queue");
    const statePre = [await prefilled({ state_pre_clean: text }, "lpt162 queue"), await prefilled({ state_pre_clean: text }, "lpt162 queue", "10013", "  ")];
    const res = await call(R.POST, { body: { variation: text, country: "US", state: "NY", city: "New York City" } });
    const got = await Promise.all(leads.map(async (l) => ({ zip: l.zip, ...(await placeOf(l.id)) })));
    const want = [MANHATTAN_ID, MANHATTAN_ID, MANHATTAN_ID, NYC, NYC];
    check("each lead by its own ZIP: none, spaces only or a Manhattan ZIP is Manhattan; a Brooklyn or Staten Island ZIP New York City",
      res.status === 200 && res.body?.updated === 8 && res.body?.byZip === true && same(got.map((g) => g.location_id), want), JSON.stringify({ body: res.body, got }));
    check("... each keeps its city text, resolved in NY, US, saved by hand",
      got.every((g) => g.city === text && g.location_status === "resolved" && g.state_code === "NY" && g.country_code === "US" && g.location_source === "manual" &&
        g.state === "New York"), JSON.stringify(got));
    const cp = await placeOf(cityPre);
    check('a lead whose city_pre_clean is that "New York" (its city blank), no ZIP: Manhattan by the lead rule, the variation\'s text, saved by hand',
      cp.location_id === MANHATTAN_ID && cp.city === text && cp.location_status === "resolved" && cp.state_code === "NY" && cp.location_source === "manual",
      JSON.stringify(cp));
    const sp = await Promise.all(statePre.map((id) => placeOf(id)));
    check('a lead whose only "New York" is its state_pre_clean (no city text): New York City under the reference\'s name, as before the lead rule, with no ZIP or a Manhattan one',
      sp.every((p) => p.location_id === NYC && p.city === "New York City" && p.location_status === "resolved" && p.state_code === "NY" && p.location_source === "manual"),
      JSON.stringify(sp));
    const other = await unresolved("Lpt Albny", [null], "lpt162 queue");
    const res2 = await call(R.POST, { body: { variation: "Lpt Albny", country: "US", state: "NY", city: "Albany" } });
    const o = await placeOf(other[0].id);
    check("another variation saved as another place is placed as before: the reference's spelling, every lead the same",
      res2.status === 200 && res2.body?.byZip === undefined && o.city === "Albany" && o.location_status === "resolved" && Number.isInteger(o.location_id) && o.location_id !== NYC,
      JSON.stringify({ body: res2.body, o }));
  } finally {
    await putAliasBack("newyork", before);
    await putAliasBack("lptalbny", null);
  }
  check("... and the location_aliases row it wrote for \"newyork\" is put back as it was", same(await aliasRow("newyork"), before));
}

// ── R. The AI resolver ──────────────────────────────────────────────────────

async function partR() {
  section('R. The AI resolver: a "New York" variation resolved to New York City goes by each lead\'s ZIP, its text kept');
  const before = await aliasRow("newyork");
  try {
    // First pass: "NEW-YORK" answered as the city "New York City" (one state holds that name). Per-lead pass: "New York"
    // (several states hold that name) answered lead by lead, by company.
    const first = await unresolved("NEW-YORK", [null, "10021", "11375"], "lpt162 first");
    const perLead = await unresolved("New York", [null, "10013", "10451"], "lpt162 per lead");
    // Each text also from a lead's city_pre_clean (its city blank) and from a lead's state_pre_clean alone, no ZIP.
    const firstPre = [await prefilled({ city_pre_clean: "NEW-YORK" }, "lpt162 first"), await prefilled({ state_pre_clean: "NEW-YORK" }, "lpt162 first")];
    const perLeadPre = [await prefilled({ city_pre_clean: "New York" }, "lpt162 per lead"), await prefilled({ state_pre_clean: "New York" }, "lpt162 per lead")];
    const run = runScript("resolve-unresolved-locations.mjs", [], {
      byText: {
        "NEW-YORK": { kind: "city", country: "US", state_code: "NY", city: "New York City" },
        "New York": { kind: "city", country: "US", state_code: "NY", city: "New York" },
      },
      byCompany: { "lpt162 per lead": { country: "US", state_code: "NY", confidence: "high" } },
    });
    check("the resolver ran on the stub's answers, nothing else reached", run.status === 0 && !/\[openai-stub\] refused/.test(run.out), run.out.slice(-600));
    const a = await Promise.all(first.map((l) => placeOf(l.id)));
    check("first pass: no ZIP or a Manhattan ZIP is Manhattan, a Queens ZIP New York City; the text kept, resolved, ai-queue",
      same(a.map((x) => x.location_id), [MANHATTAN_ID, MANHATTAN_ID, NYC]) &&
        a.every((x) => x.city === "NEW-YORK" && x.location_status === "resolved" && x.state_code === "NY" && x.location_source === "ai-queue"),
      JSON.stringify(a));
    const b = await Promise.all(perLead.map((l) => placeOf(l.id)));
    check("per-lead pass: no ZIP or a Manhattan ZIP is Manhattan, a Bronx ZIP New York City (a ZIP never names a borough); the text kept, ai-queue-lead",
      same(b.map((x) => x.location_id), [MANHATTAN_ID, MANHATTAN_ID, NYC]) &&
        b.every((x) => x.city === "New York" && x.location_status === "resolved" && x.state_code === "NY" && x.location_source === "ai-queue-lead"),
      JSON.stringify(b));
    const [fp, pp] = [await Promise.all(firstPre.map((id) => placeOf(id))), await Promise.all(perLeadPre.map((id) => placeOf(id)))];
    check('both passes, no ZIP: a lead whose city_pre_clean is that "New York" (its city blank) is Manhattan with that text; one whose only "New York" is its state_pre_clean New York City under the reference\'s name, as before the lead rule',
      fp[0].location_id === MANHATTAN_ID && fp[0].city === "NEW-YORK" && pp[0].location_id === MANHATTAN_ID && pp[0].city === "New York" &&
        fp[1].location_id === NYC && fp[1].city === "New York City" && pp[1].location_id === NYC && pp[1].city === "New York City" &&
        [...fp, ...pp].every((x) => x.location_status === "resolved" && x.state_code === "NY") &&
        fp.every((x) => x.location_source === "ai-queue") && pp.every((x) => x.location_source === "ai-queue-lead"),
      JSON.stringify({ fp, pp }));
  } finally {
    await putAliasBack("newyork", before);
  }
}

// ── B. The backfill of stored rows ──────────────────────────────────────────

/** The leads part's counts, as a delta from a baseline (the local database may hold other leads). */
const minus = (a, b) => ({ total: a.total - b.total, inferred: a.inferred - b.inferred, contactable: a.contactable - b.contactable });

async function partB(ids) {
  section("B. The backfill of stored rows (scripts/backfill-nyc-manhattan.mjs): dry run, apply and undo, leads and cache");
  const dir = join(tmpdir(), `lpt169-${randomUUID()}`);
  const undoLeads = `${dir}-leads.jsonl`;
  const undoCache = `${dir}-cache.jsonl`;
  try {
    check("its checks pass with 162 and 169 applied", same(await preconditions(pool), []), JSON.stringify(await preconditions(pool)));
    const base = await dryRunLeads(pool);
    const at = { state: "New York", country: "USA", state_code: "NY", country_code: "US", location_status: "resolved", location_source: "source" };
    const nyc = (fields) => lead({ ...at, location_id: NYC, company: "lpt162 backfill", ...fields });
    const move = [
      await nyc({ city: "New York", postal_code: null, validation_status: "valid" }),
      await nyc({ city: "New york", postal_code: "   ", is_bounced: true }),
      await nyc({ city: "NEW YORK", postal_code: "", location_source: "company-propagation", is_suppressed: true }),
    ];
    const stay = [
      await nyc({ city: "New York City", postal_code: null }),
      await nyc({ city: "New York", postal_code: "11201" }),
      await nyc({ city: "New York", postal_code: "10013" }),
      await nyc({ city: "New York", postal_code: null, location_status: "partial" }),
      await lead({ ...at, state_code: "TX", state: "Texas", city: "New York", location_id: ids.txNewYork, postal_code: null, company: "lpt162 backfill" }),
      await lead({ ...at, city: "New York", location_id: MANHATTAN_ID, postal_code: null, company: "lpt162 backfill" }),
    ];
    const snap = async (list) => Promise.all(list.map(async (id) => one(
      `SELECT city, postal_code, state_code, country_code, location_id::int AS location_id, location_status, location_source, updated_at::text AS at
         FROM leads WHERE id = $1`, [id])));
    const stayBefore = await snap(stay);
    const moveBefore = await snap(move);
    const d = await dryRunLeads(pool);
    check("dry run: the 3 made-up leads on New York City written \"New York\" (any case) with no ZIP (none, empty, spaces), 1 company-inferred, 1 contactable",
      same(minus(d, base), { total: 3, inferred: 1, contactable: 1 }), JSON.stringify({ d, base }));
    check("... by shape only (inferred or not, the text's shape, the ZIP's): never a name",
      d.shapes.every((x) => Object.keys(x).sort().join() === "contactable,inferred,n,text,zip") &&
        ["New York", "other case or spaces"].every((t) => d.shapes.some((x) => x.text === t)) && JSON.stringify(d).indexOf("lpt162") < 0,
      JSON.stringify(d.shapes));
    check("... and what stays on New York City, by why: written New York City, another ZIP, not resolved",
      ["written New York City", "written New York, another ZIP", "written New York, not resolved in US NY"].every((w) => d.staying.some((x) => x.why === w)),
      JSON.stringify(d.staying));
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL("./backfill-nyc-manhattan.mjs", import.meta.url)), "--part=leads", "--dry-run"], {
      env: { ...process.env, DATABASE_URL: url }, encoding: "utf8", timeout: 120_000,
    });
    check("the command's dry run says the count and the --expect to give, and writes nothing",
      cli.status === 0 && cli.stdout.includes(`--apply needs --expect=${d.total}`) && /leads to move from New York City \(5128581\) to Manhattan \(5125771\)/.test(cli.stdout) &&
        same(await snap(move), moveBefore), `${cli.stdout}\n${cli.stderr}`.slice(-800));

    let refusedWhy = "";
    try {
      await applyRows(pool, "leads", { expect: d.total + 1, undoFile: undoLeads });
    } catch (e) {
      refusedWhy = e.message;
    }
    check("apply refuses an --expect that is not the dry run's number, and makes no undo file",
      /^refused: .* would move now, not --expect=/.test(refusedWhy) && !existsSync(undoLeads) && same(await snap(move), moveBefore), refusedWhy);
    writeFileSync(undoLeads, "");
    refusedWhy = "";
    try {
      await applyRows(pool, "leads", { expect: d.total, undoFile: undoLeads });
    } catch (e) {
      refusedWhy = e.message;
    }
    check("... and an undo file that exists already (it is never overwritten)", /exists already/.test(refusedWhy) && same(await snap(move), moveBefore), refusedWhy);
    rmSync(undoLeads, { force: true });

    const r = await applyRows(pool, "leads", { expect: d.total, undoFile: undoLeads, batch: 2 });
    const moved = await snap(move);
    check("apply (batches of 2): every expected lead moved, none skipped, none left",
      r.moved === d.total && r.skipped === 0 && r.left === 0 && r.listed === d.total, JSON.stringify(r));
    check("... the made-up ones on Manhattan, only location_id changed (and updated_at moved): text, ZIP, codes, status and source kept",
      moved.every((m, i) => m.location_id === MANHATTAN_ID && m.at !== moveBefore[i].at &&
        ["city", "postal_code", "state_code", "country_code", "location_status", "location_source"].every((k) => m[k] === moveBefore[i][k])),
      JSON.stringify(moved));
    check("... and every other lead as it was (New York City written out, another ZIP, a Manhattan ZIP on the city, partial, Texas, Manhattan)",
      same(await snap(stay), stayBefore), JSON.stringify(await snap(stay)));
    const { head, rest } = readUndo(undoLeads, "leads");
    const listed = rest.flatMap((l) => l.keys);
    check("the undo file: its header, then each batch's ids, written before the batch committed",
      head.part === "leads" && head.from === NYC && head.to === MANHATTAN_ID && head.expect === d.total && rest.every((l) => l.keys.length <= 2) &&
        move.every((id) => listed.includes(id)) && listed.length === d.total,
      JSON.stringify({ head, n: listed.length }));
    check("a second dry run finds none left of the made-up ones", minus(await dryRunLeads(pool), base).total === 0);

    // One moved lead gets a ZIP meanwhile: the undo leaves it where it is.
    await pool.query(`UPDATE leads SET postal_code = '10013' WHERE id = $1`, [move[0]]);
    const u = await undoRows(pool, "leads", { undoFile: undoLeads });
    const back = await snap(move);
    check("undo: the leads the file lists that are still as the apply left them go back to New York City; one given a ZIP since stays on Manhattan",
      u.listed === d.total && u.moved === d.total - 1 && u.skipped === 1 && back[0].location_id === MANHATTAN_ID &&
        back.slice(1).every((m) => m.location_id === NYC), JSON.stringify({ u, back }));
    check("... and every other lead still as it was", same(await snap(stay), stayBefore));
    const u2 = await undoRows(pool, "leads", { undoFile: undoLeads });
    check("... an undo run again changes nothing more", u2.moved === 0 && u2.skipped === d.total, JSON.stringify(u2));
    await pool.query(`UPDATE leads SET location_id = $2 WHERE id = $1`, [move[0], NYC]);

    // The cache part.
    const cacheBase = await dryRunCache(pool);
    const row = (key, city, id, source = "propagation", state = "NY") =>
      pool.query(`INSERT INTO company_locations (company_key, geoname_id, city, state_code, country_code, granularity, source) VALUES ($1, $2, $3, $4, 'US', 'city', $5)`,
        [key, id, city, state, source]);
    await row("lpt162 bf ny", "New York", NYC);
    await row("lpt162 bf ny2", "new york", NYC, "ai");
    await row("lpt162 bf nyc", "New York City", NYC);
    await row("lpt162 bf tx", "New York", ids.txNewYork, "propagation", "TX");
    const cacheOf = async () => Object.fromEntries((await pool.query(
      `SELECT company_key, geoname_id::int AS id FROM company_locations WHERE company_key LIKE 'lpt162 bf %'`)).rows.map((x) => [x.company_key, x.id]));
    const dc = await dryRunCache(pool);
    check("cache dry run: the 2 made-up \"New York\" NY rows on New York City (any source), by source and text shape; \"New York City\" stays",
      dc.total - cacheBase.total === 2 && dc.staying.some((x) => x.why === "written New York City"), JSON.stringify({ dc, cacheBase }));
    const rc = await applyRows(pool, "cache", { expect: dc.total, undoFile: undoCache });
    const c1 = await cacheOf();
    check("cache apply: those two on Manhattan, New York City written out and Texas as they were",
      rc.moved === dc.total && rc.left === 0 && c1["lpt162 bf ny"] === MANHATTAN_ID && c1["lpt162 bf ny2"] === MANHATTAN_ID && c1["lpt162 bf nyc"] === NYC &&
        c1["lpt162 bf tx"] === ids.txNewYork, JSON.stringify({ rc, c1 }));
    const uc = await undoRows(pool, "cache", { undoFile: undoCache });
    const c2 = await cacheOf();
    check("cache undo: both back on New York City", uc.moved === dc.total && c2["lpt162 bf ny"] === NYC && c2["lpt162 bf ny2"] === NYC, JSON.stringify({ uc, c2 }));
    let wrongPart = "";
    try {
      await undoRows(pool, "leads", { undoFile: undoCache });
    } catch (e) {
      wrongPart = e.message;
    }
    check("an undo refuses another part's file", /is not an undo file of this script's leads part/.test(wrongPart), wrongPart);
    check("the registry part is tested with the registry's made-up companies (scripts/test-companies.mjs)", typeof applyRegistry === "function");
  } finally {
    for (const f of [undoLeads, undoCache]) rmSync(f, { force: true });
  }
}

// ── B2. The backfill's undo with 169 backed out first ───────────────────────

async function partB2() {
  section("B2. The backfill's undo with 169 backed out first (the rollback's order the other way round): the undo runs; the dry run and the apply refuse");
  const dir = join(tmpdir(), `lpt169-${randomUUID()}`);
  const undoLeads = `${dir}-leads.jsonl`;
  const undoCache = `${dir}-cache.jsonl`;
  const applyFile = `${dir}-apply.jsonl`;
  const cmd = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./backfill-nyc-manhattan.mjs", import.meta.url)), ...args], {
    env: { ...process.env, DATABASE_URL: url }, encoding: "utf8", timeout: 120_000,
  });
  const at = { state: "New York", country: "USA", state_code: "NY", country_code: "US", location_status: "resolved", location_source: "source", company: "lpt162 backfill 169" };
  const move = [await lead({ ...at, location_id: NYC, city: "New York", postal_code: null }), await lead({ ...at, location_id: NYC, city: "new york", postal_code: " " })];
  await pool.query(`INSERT INTO company_locations (company_key, geoname_id, city, state_code, country_code, granularity, source)
                    VALUES ('lpt162 b2 ny', $1, 'New York', 'NY', 'US', 'city', 'propagation')`, [NYC]);
  const cacheId = async () => (await one(`SELECT geoname_id::int AS id FROM company_locations WHERE company_key = 'lpt162 b2 ny'`)).id;
  // Applied with 169 there, as the deploy does.
  const rl = await applyRows(pool, "leads", { expect: (await dryRunLeads(pool)).total, undoFile: undoLeads });
  const rc = await applyRows(pool, "cache", { expect: (await dryRunCache(pool)).total, undoFile: undoCache });
  const moved = await Promise.all(move.map((id) => placeOf(id)));
  check("set up with 169 applied: the made-up leads and cache row moved to Manhattan, each part's undo file written",
    rl.left === 0 && rc.left === 0 && moved.every((m) => m.location_id === MANHATTAN_ID) && (await cacheId()) === MANHATTAN_ID && existsSync(undoLeads) && existsSync(undoCache),
    JSON.stringify({ rl, rc, moved }));
  // 169's back-out through its fixture (committed, under the run's lock), applied again in the finally, but only when
  // it was applied here (the gate's inner.sh applies it before the suite): a run outside the gate, with 169 absent,
  // leaves the shared database's gate as it found it.
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const was169 = await status169(c).catch((e) => ({ error: e.message }));
  try {
    await backOut169(c);
    check("169 backed out (its fixture's back-out: 162's gate, fn_entry_city_ids and geo_city_parts gone)", (await status169(c)).absent);
    const why = await preconditions(pool);
    check("without 169 the dry run's and the apply's checks refuse (an NYC client would lose the leads); the undo's pass (162, the two places, New York's alias)",
      why.length === 1 && /^migration 169 .* is not applied/.test(why[0]) && same(await preconditions(pool, { undo: true }), []), JSON.stringify(why));
    const dry = cmd("--part=leads", "--dry-run");
    const apply = cmd("--part=cache", "--apply", "--expect=0", `--undo-file=${applyFile}`);
    check("... the command's dry run and apply say so, write nothing and make no undo file",
      [dry, apply].every((x) => x.status === 1 && /refused:\n {2}- migration 169 /.test(x.stderr)) && !existsSync(applyFile) &&
        (await cacheId()) === MANHATTAN_ID && (await placeOf(move[1])).location_id === MANHATTAN_ID,
      `${dry.stderr}\n${apply.stderr}`.slice(-800));
    // A moved lead given a ZIP meanwhile: the undo leaves it where it is.
    await pool.query(`UPDATE leads SET postal_code = '10013' WHERE id = $1`, [move[0]]);
    const ul = cmd("--part=leads", "--undo", `--undo-file=${undoLeads}`);
    const back = await Promise.all(move.map((id) => placeOf(id)));
    check("the command's undo of the leads part runs without 169: the leads the file lists that are still as the apply left them back on New York City; one given a ZIP since stays on Manhattan",
      ul.status === 0 && /^leads undo: [\d,]+ put back of [\d,]+ the file lists; 1 left as they are/m.test(ul.stdout) &&
        back[0].location_id === MANHATTAN_ID && back[1].location_id === NYC, `${ul.stdout}\n${ul.stderr}\n${JSON.stringify(back)}`.slice(-800));
    const uc = cmd("--part=cache", "--undo", `--undo-file=${undoCache}`);
    check("... and the cache part's: its row back on New York City", uc.status === 0 && /^cache undo: [\d,]+ put back/m.test(uc.stdout) && (await cacheId()) === NYC,
      `${uc.stdout}\n${uc.stderr}`.slice(-600));
    const again = cmd("--part=leads", "--undo", `--undo-file=${undoLeads}`);
    const noFile = cmd("--part=leads", "--undo");
    const wrong = cmd("--part=leads", "--undo", `--undo-file=${undoCache}`);
    check("... an undo run again puts nothing more back; the undo still refuses without its file, or with another part's",
      again.status === 0 && /^leads undo: 0 put back/m.test(again.stdout) && noFile.status === 1 && /--undo needs --undo-file/.test(noFile.stderr) &&
        wrong.status === 1 && /is not an undo file of this script's leads part/.test(wrong.stderr) && (await placeOf(move[0])).location_id === MANHATTAN_ID,
      `${again.stdout}\n${noFile.stderr}\n${wrong.stderr}`.slice(-800));
  } finally {
    let after = null;
    if (was169?.applied === true) {
      try {
        await apply169(c);
        after = await status169(c);
      } catch (e) {
        after = { error: e.message };
      }
    }
    await c.end();
    check("169 applied again (its fixture's apply)", was169?.applied === true && after?.applied === true, JSON.stringify({ was169, after }));
    for (const f of [undoLeads, undoCache, applyFile]) rmSync(f, { force: true });
  }
}

// ── W. Writes that change a ZIP ─────────────────────────────────────────────

async function partW(ids) {
  section('W. A write that changes a placed "New York", NY lead\'s ZIP moves it by the lead rule: an upload\'s merge and replace, the leads API, the Bison import');
  // What only the place may change around: as on a ZIP edit, the codes, texts, status and source of a place are the write's.
  const KEPT = ["city", "state", "country", "state_code", "country_code", "location_status", "location_source"];
  const kept = (a, b) => KEPT.every((k) => a[k] === b[k]);
  const ny = (fields) => lead({ city: "New York", state: "New York", country: "USA", state_code: "NY", country_code: "US",
    location_status: "resolved", location_source: "source", company: "lpt162 zip", ...fields });
  const texas = () => lead({ city: "New York", state: "Texas", country: "USA", state_code: "TX", country_code: "US", location_id: ids.txNewYork,
    location_status: "resolved", location_source: "source", company: "lpt162 zip" });
  const emailOf = async (id) => (await one(`SELECT email FROM leads WHERE id = $1`, [id])).email;
  const places = (list) => Promise.all(list.map(placeOf));

  // zipChangeSql against zipPlace, row by row: the stored row (codes, place, city, ZIP) and the city and ZIP after a write.
  const at = (location_id, city, postal_code, new_city, new_zip, country_code = "US", state_code = "NY") =>
    ({ country_code, state_code, location_id, city, postal_code, new_city, new_zip });
  const cases = [
    ...[null, "", "   ", " 10013 ", "10013-1234", "100131", "10279", "1001", "11201", "10301", "N/A"].map((z) => at(MANHATTAN_ID, "New York", null, "New York", z)),
    at(NYC, "New York", "11201", "New York", "10279"), at(NYC, "New York", "11201", "New York", null), at(NYC, "NEW YORK", "11201", "new york", "10013"),
    at(NYC, "New York", "11201", "New York", "11201"), at(NYC, "New York City", null, "New York City", "10013"),
    at(ids.txNewYork, "New York", null, "New York", "11201", "US", "TX"), at(null, "New York", null, "New York", "11201"),
    at(5110302, "New York", null, "New York", "11201"), at(MANHATTAN_ID, "New York", null, "Brooklyn", "11201"),
  ];
  const want = (c) => (c.country_code === "US" && c.state_code === "NY" && [MANHATTAN_ID, NYC].includes(c.location_id) &&
    cityKey(c.new_city ?? "") === "newyork" && c.new_zip !== c.postal_code ? zipPlace("US", "NY", "newyork", c.new_zip) ?? NYC : c.location_id);
  const got = (await pool.query(
    `SELECT x.i, (${zipChangeSql("x", "x.new_city", "x.new_zip")})::int AS id
       FROM jsonb_to_recordset($1::jsonb) AS x(i int, country_code text, state_code text, location_id bigint, city text, postal_code text, new_city text, new_zip text)
      ORDER BY x.i`, [JSON.stringify(cases.map((c, i) => ({ i, ...c })))])).rows;
  const disagree = cases.flatMap((c, i) => (got[i]?.id ?? null) === want(c) ? [] : [`${JSON.stringify(c)}: sql ${got[i]?.id} js ${want(c)}`]);
  check(`zipChangeSql gives zipPlace's place in ${cases.length} cases (no ZIP, spaces, +4, six digits, a placeholder, Staten Island; New York City written out, Texas, no place, Brooklyn, a city changed)`,
    got.length === cases.length && disagree.length === 0, disagree.slice(0, 3).join("; "));

  // The upload: the real import (src/lib/uploads/import-rows.ts) of a file with an email and a ZIP column, its batch made up.
  const importer = await srcModule("lib/uploads/import-rows.ts");
  let files = 0;
  const upload = async (strategy, rows, override = []) => {
    const filename = `lpt162-zip-${++files}-${strategy}.csv`;
    const { id } = await one(`INSERT INTO upload_batches (filename, total_rows, status, duplicate_strategy, batch_type)
                              VALUES ($1, $2, 'processing', $3, 'leads') RETURNING id::text AS id`, [filename, rows.length, strategy]);
    return importer.importRows(pool, rows, {
      batchId: id, filename, headers: ["Email", "Zip"], fieldMapping: { 0: "email", 1: "postal_code" },
      duplicateStrategy: strategy, overrideFields: override, detectEsp: false,
    });
  };

  // Merge: a ZIP is filled only where there is none (or a placeholder).
  const m = {
    blankToOther: await ny({ location_id: MANHATTAN_ID }),
    blankToManhattan: await ny({ location_id: MANHATTAN_ID }),
    placeholder: await ny({ location_id: NYC, postal_code: "N/A" }),
    stored: await ny({ location_id: MANHATTAN_ID, postal_code: "10013" }),
    written: await ny({ city: "New York City", location_id: NYC }),
    texas: await texas(),
    inferred: await ny({ location_id: MANHATTAN_ID, location_source: "company-propagation" }),
    unplaced: await lead({ city: "New York", state: "NY", company: "lpt162 zip" }),
    noZip: await ny({ location_id: MANHATTAN_ID }),
  };
  const zips = { blankToOther: "11201", blankToManhattan: "10013", placeholder: "10013", stored: "11201", written: "10013", texas: "75770",
    inferred: "11201", unplaced: "11201", noZip: "" };
  const keys = Object.keys(m);
  const before = await places(keys.map((k) => m[k]));
  const merged = await upload("merge", await Promise.all(keys.map(async (k) => [await emailOf(m[k]), zips[k]])));
  const after = Object.fromEntries((await places(keys.map((k) => m[k]))).map((p, i) => [keys[i], p]));
  const was = Object.fromEntries(before.map((p, i) => [keys[i], p]));
  check("the merge ran with no error", merged.errors === 0 && merged.merged > 0, JSON.stringify({ errors: merged.error_log, merged: merged.merged }));
  check('merge: a "New York", NY lead on Manhattan with no ZIP given one outside Manhattan (11201) moves to New York City, everything else of its place kept',
    after.blankToOther.location_id === NYC && after.blankToOther.postal_code === "11201" && kept(after.blankToOther, was.blankToOther), JSON.stringify(after.blankToOther));
  check("... given a Manhattan ZIP (10013), it stays on Manhattan with the ZIP",
    after.blankToManhattan.location_id === MANHATTAN_ID && after.blankToManhattan.postal_code === "10013" && kept(after.blankToManhattan, was.blankToManhattan),
    JSON.stringify(after.blankToManhattan));
  check("... one on New York City whose ZIP was a placeholder (N/A) given a Manhattan ZIP moves to Manhattan",
    after.placeholder.location_id === MANHATTAN_ID && after.placeholder.postal_code === "10013" && kept(after.placeholder, was.placeholder), JSON.stringify(after.placeholder));
  check("... a stored ZIP is kept by a merge, and so is the place",
    after.stored.location_id === MANHATTAN_ID && after.stored.postal_code === "10013", JSON.stringify(after.stored));
  check('... a company-inferred lead moves as well and stays company-propagation',
    after.inferred.location_id === NYC && after.inferred.location_source === "company-propagation" && kept(after.inferred, was.inferred), JSON.stringify(after.inferred));
  check('... "New York City" written out keeps New York City whatever its new ZIP, and Texas\' New York its own place',
    after.written.location_id === NYC && after.written.postal_code === "10013" && after.texas.location_id === ids.txNewYork && after.texas.postal_code === "75770",
    JSON.stringify({ written: after.written, texas: after.texas }));
  check("... a lead the location job has not placed yet is left to it (its ZIP filled, no place)",
    after.unplaced.location_id === null && after.unplaced.state_code === null && after.unplaced.postal_code === "11201", JSON.stringify(after.unplaced));
  check("... and a row with no ZIP leaves the place as it was", after.noZip.location_id === MANHATTAN_ID && after.noZip.postal_code === null, JSON.stringify(after.noZip));
  const hist = await one(`SELECT count(*)::int AS n FROM lead_history WHERE lead_id = $1 AND event_type = 'updated' AND notes LIKE 'Merged from upload: lpt162-zip-%'`,
    [m.blankToOther]);
  check("... the lead's history says the upload merged it", hist.n === 1, JSON.stringify(hist));

  // Replace: the chosen fields take the file's values.
  const r = {
    toOther: await ny({ location_id: MANHATTAN_ID, postal_code: "10013" }),
    toManhattan: await ny({ location_id: NYC, postal_code: "11201" }),
  };
  const replaced = await upload("replace", [[await emailOf(r.toOther), "11201"], [await emailOf(r.toManhattan), "10001-2345"]], ["postal_code"]);
  const [ro, rm] = await places([r.toOther, r.toManhattan]);
  check("replace (the ZIP chosen): Manhattan with 10013 given 11201 moves to New York City; New York City with 11201 given 10001-2345 to Manhattan",
    replaced.errors === 0 && replaced.replaced === 2 && ro.location_id === NYC && ro.postal_code === "11201" && rm.location_id === MANHATTAN_ID && rm.postal_code === "10001-2345",
    JSON.stringify({ errors: replaced.error_log, ro, rm }));
  const untouched = await ny({ location_id: MANHATTAN_ID, postal_code: "10013" });
  const other = await upload("replace", [[await emailOf(untouched), "11201"]], ["email_type"]);
  const u = await placeOf(untouched);
  check("... a replace whose chosen fields leave the ZIP keeps the ZIP and the place",
    other.errors === 0 && u.location_id === MANHATTAN_ID && u.postal_code === "10013", JSON.stringify({ errors: other.error_log, u }));

  // The leads API: an existing lead's non-empty fields are overwritten.
  const R = await route("v1/leads");
  const api = async (body) => call(R.POST, { body, headers: { Authorization: "Bearer lpt162-made-up" } });
  const a = {
    toOther: await ny({ location_id: MANHATTAN_ID }),
    toManhattan: await ny({ location_id: NYC, postal_code: "11201" }),
    noZip: await ny({ location_id: MANHATTAN_ID }),
    texas: await texas(),
    withCity: await ny({ city: "NEW YORK", location_id: MANHATTAN_ID }),
  };
  const aBefore = Object.fromEntries(await Promise.all(Object.entries(a).map(async ([k, id]) => [k, await placeOf(id)])));
  const res = await api({ leads: [
    { email: await emailOf(a.toOther), postal_code: "11201" },
    { email: await emailOf(a.toManhattan), postal_code: "10013" },
    { email: await emailOf(a.noZip), first_name: "Made" },
    { email: await emailOf(a.texas), postal_code: "75770" },
    { email: await emailOf(a.withCity), city: "New York", postal_code: "11201" },
    { email: `api-new@${DOMAIN}`, city: "New York", state: "NY", postal_code: "11201" },
  ] });
  const aAfter = Object.fromEntries(await Promise.all(Object.entries(a).map(async ([k, id]) => [k, await placeOf(id)])));
  check("the leads API took the six (five updated, one created)", res.status === 200 && res.body?.updated === 5 && res.body?.created === 1 && !res.body?.failed,
    JSON.stringify(res.body));
  check("leads API: a ZIP outside Manhattan moves a Manhattan lead to New York City, a Manhattan ZIP a New York City one to Manhattan, the rest of the place kept",
    aAfter.toOther.location_id === NYC && aAfter.toManhattan.location_id === MANHATTAN_ID && kept(aAfter.toOther, aBefore.toOther) && kept(aAfter.toManhattan, aBefore.toManhattan),
    JSON.stringify({ toOther: aAfter.toOther, toManhattan: aAfter.toManhattan }));
  check("... a call with no ZIP and Texas' New York leave the place as it was",
    aAfter.noZip.location_id === MANHATTAN_ID && aAfter.texas.location_id === ids.txNewYork && aAfter.texas.postal_code === "75770", JSON.stringify({ noZip: aAfter.noZip, texas: aAfter.texas }));
  check('... a city sent with the ZIP is read as written after the call ("New York" with 11201: New York City)',
    aAfter.withCity.location_id === NYC && aAfter.withCity.city === "New York" && aAfter.withCity.postal_code === "11201", JSON.stringify(aAfter.withCity));
  const created = await one(`SELECT location_id, state_code, postal_code FROM leads WHERE email = $1`, [`api-new@${DOMAIN}`]);
  check("... and a new lead is left to the location job, as before", created?.location_id === null && created?.state_code === null && created?.postal_code === "11201",
    JSON.stringify(created));

  // The Bison import, run on a made-up export: a normalized lead keeps its city and state, its ZIP comes from the address.
  const b = {
    toOther: await ny({ location_id: MANHATTAN_ID }),
    toManhattan: await ny({ location_id: NYC, postal_code: "11201" }),
    texas: await texas(),
  };
  const bBefore = Object.fromEntries(await Promise.all(Object.entries(b).map(async ([k, id]) => [k, await placeOf(id)])));
  const cv = (address) => `"${JSON.stringify([{ name: "city", value: "Brooklyn" }, { name: "state", value: "NY" }, { name: "address", value: address }]).replace(/"/g, '""')}"`;
  const dir = mkdtempSync(join(tmpdir(), "lpt162-bison-"));
  const csv = join(dir, "export.csv");
  try {
    writeFileSync(csv, [
      "email,first_name,custom_variables",
      `${await emailOf(b.toOther)},Made,${cv("1 Made Up St, Brooklyn, NY 11201")}`,
      `${await emailOf(b.toManhattan)},Made,${cv("2 Made Up Ave, New York, NY 10013")}`,
      `${await emailOf(b.texas)},Made,${cv("3 Made Up Rd, New York, TX 75770")}`,
    ].join("\n") + "\n");
    const run = spawnSync(process.execPath, [fileURLToPath(new URL("./import-bison-drive.mjs", import.meta.url)), csv, "--instance=lpt162.example"], {
      env: { ...process.env, DATABASE_URL: url }, encoding: "utf8", timeout: 120_000,
    });
    const bAfter = Object.fromEntries(await Promise.all(Object.entries(b).map(async ([k, id]) => [k, await placeOf(id)])));
    check("the Bison import ran over the three", run.status === 0 && /updated=3 inserted=0/.test(run.stdout), `${run.stdout}\n${run.stderr}`.slice(-600));
    check('Bison import: a Manhattan lead whose address gives 11201 moves to New York City, a New York City one given 10013 to Manhattan; city, state and the rest kept',
      bAfter.toOther.location_id === NYC && bAfter.toOther.postal_code === "11201" && bAfter.toManhattan.location_id === MANHATTAN_ID &&
        bAfter.toManhattan.postal_code === "10013" && kept(bAfter.toOther, bBefore.toOther) && kept(bAfter.toManhattan, bBefore.toManhattan),
      JSON.stringify({ toOther: bAfter.toOther, toManhattan: bAfter.toManhattan }));
    check("... and Texas' New York keeps its place", bAfter.texas.location_id === ids.txNewYork && bAfter.texas.postal_code === "75770", JSON.stringify(bAfter.texas));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── Run ─────────────────────────────────────────────────────────────────────

let failedHard = false;
try {
  if (!(await one(`SELECT to_regprocedure('public.fn_city_ids(text,text,text)') IS NOT NULL AND to_regprocedure('public.fn_entry_city_ids(text,text,text)') IS NOT NULL AS ok`)).ok) {
    console.error("Refusing to run: migrations 162 and 169 (fn_city_ids, fn_entry_city_ids) are not both in this database: node scripts/fixtures/migration-169.mjs apply (and back-out after, until 169 is on main).");
    process.exit(1);
  }
  await cleanup();
  const ids = {
    dallas: await idIn("US", "TX", "Dallas"),
    austin: await idIn("US", "TX", "Austin"),
    albany: await idIn("US", "NY", "Albany"),
    txNewYork: await idIn("US", "TX", "New York"),
    toronto: await idIn("CA", "ON", "Toronto"),
  };
  check("the geo reference holds the made-up leads' places", Object.values(ids).every((v) => Number.isInteger(v)) && !Object.values(ids).includes(NYC), JSON.stringify(ids));
  await partE(ids);
  await partI(ids);
  await partU();
  await partR();
  await partB(ids);
  await partB2();
  await partW(ids);
  section("N. The network");
  check("nothing reached a network", refused === 0, String(refused));
} catch (e) {
  failedHard = true;
  console.error(e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const left = await one(`SELECT (SELECT count(*)::int FROM leads WHERE email LIKE $1) AS leads, (SELECT count(*)::int FROM company_locations WHERE company_key LIKE $2) AS cache,
                                (SELECT count(*)::int FROM upload_batches WHERE filename LIKE $3) AS batches`,
    [`%@${DOMAIN}`, KEYS, BATCH_FILES]).catch(() => null);
  check("everything made up was removed", left?.leads === 0 && left?.cache === 0 && left?.batches === 0, JSON.stringify(left));
  await pool.end();
}
console.log(`\n${count.passed} passed, ${count.failed} failed`);
process.exit(failedHard || count.failed ? 1 : 0);
