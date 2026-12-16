#!/usr/bin/env node
// A lead's place outside the location job's passes, with migration 163's rules:
// a lead's edit (PATCH /api/leads/edit) and the company inference
// (scripts/infer-company-locations.mjs). LOCAL DATABASE ONLY: made-up leads
// under lpt163.example and made-up company_locations rows (company keys
// "lpt163 ..."), removed at the end and before the start (a cut-off run's).
// The inference runs once (--skip-ai, no OpenAI key) over every lead of the
// local database with no place at all, as its cron would.
//
//   node --env-file=.env.local scripts/test-lead-places.mjs
//
// Run it under the shared local-database lock. Migration 163 must be in the
// local database (scripts/fixtures/migration-163.mjs apply; back it out after,
// until 163 is on main). Nothing reaches a network: fetch is replaced and
// refuses every address, and the inference gets --skip-ai and no key. The route
// runs for real through the TypeScript loader (scripts/fixtures/test-support.mjs)
// with stand-ins for the session, the service client (a pg-backed one for the
// route's four calls) and the shared pool.
//
//   E. the edit: a ZIP edit of a "New York", NY lead whose country text is
//      "USA" (as the location job writes it) moves it between Manhattan and
//      New York City and keeps its codes, its texts and the source of its
//      place; a city edit with country "USA" re-resolves (it used to find no
//      state and send the lead to the Unresolved queue); "new york" typed with
//      a Manhattan ZIP; Texas' New York left alone by a ZIP edit; a country
//      typed by name; a country no one has
//   I. the inference: a cached "New York" / "Bronx" with no id placed on New
//      York City / The Bronx; a cached city the reference doesn't hold left
//      partial, never 'resolved' with no id; a propagated "New York" from
//      partial leads placed on New York City, with its new cache row; a cached
//      place with an id as before

import pg from "pg";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl, ROUTE_STUBS, routeLoader } from "./fixtures/test-support.mjs";
import { CITY_ALIASES, MANHATTAN_ID } from "./lib/city-aliases.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
const count = checker();
const { check, section } = count;
const DOMAIN = "lpt163.example";
const KEYS = "lpt163 %";
const NYC = CITY_ALIASES.find((a) => a.alias === "newyork").id;
const BRONX = CITY_ALIASES.find((a) => a.alias === "bronx").id;

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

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
const { T, route, call } = routeLoader(randomUUID());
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
  const row = { email: `lead${++n}@${DOMAIN}`, company: "lpt163 edit", ...fields };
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

async function cleanup() {
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%@${DOMAIN}`]);
  await pool.query(`DELETE FROM company_locations WHERE company_key LIKE $1`, [KEYS]);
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
  check("... and no ZIP at all leaves it on New York City", p.location_id === NYC && p.postal_code === null && same(p, a0, KEPT), JSON.stringify(p));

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

async function partI(ids) {
  section("I. The company inference: a city with no id looked up as the gate reads it; never 'resolved' with no id");
  const cache = async (key, city, id, source) =>
    pool.query(`INSERT INTO company_locations (company_key, geoname_id, city, state_code, country_code, granularity, source)
                VALUES ($1, $2, $3, 'NY', 'US', 'city', $4)`, [key, id, city, source]);
  await cache("lpt163 cache ny", "New york", null, "propagation");
  await cache("lpt163 cache bronx", "Bronx", null, "propagation");
  await cache("lpt163 cache nowhere", "Xqnowhere", null, "propagation");
  await cache("lpt163 cache placed", "Albany", ids.albany, "ai");
  const none = { city: null, state: null, country: null, state_code: null, country_code: null, location_status: null };
  const cny = await lead({ ...none, company: "LPT163 Cache NY" });
  const cbx = await lead({ ...none, company: "LPT163  cache bronx " });
  const cnw = await lead({ ...none, company: "LPT163 Cache Nowhere" });
  const cpl = await lead({ ...none, company: "LPT163 Cache Placed" });
  // Three placed-in-state leads of one company with no id (as "New York", NY leads were before 163), and one with no place.
  for (let i = 0; i < 3; i++) {
    await lead({ company: "LPT163 Prop", city: "New York", state: "New York", country: "USA", state_code: "NY", country_code: "US", location_status: "partial", location_source: "source" });
  }
  const prop = await lead({ ...none, company: "LPT163 Prop" });

  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./infer-company-locations.mjs", import.meta.url)), "--skip-ai"], {
    env: { ...process.env, DATABASE_URL: url, OPENAI_API_KEY: "" },
    encoding: "utf8",
    timeout: 180_000,
  });
  const out = `${run.stdout}\n${run.stderr}`;
  check("the inference ran (--skip-ai)", run.status === 0, out.slice(-600));
  check("... and found 4 companies' cities with no id, 3 of them by name", /cities with no geoname id: 4 companies, 3 placed by name/.test(out), out.slice(-600));

  const at = (id) => placeOf(id);
  let p = await at(cny);
  check('a cached "New york", NY with no id: New York City, resolved, the cached text and the company source',
    p.location_id === NYC && p.location_status === "resolved" && p.city === "New york" && p.state_code === "NY" && p.location_source === "company-propagation",
    JSON.stringify(p));
  p = await at(cbx);
  check('a cached "Bronx", NY with no id: The Bronx, resolved', p.location_id === BRONX && p.location_status === "resolved", JSON.stringify(p));
  p = await at(cnw);
  check("a cached city the reference doesn't hold: partial at state level, never resolved with no id",
    p.location_id === null && p.location_status === "partial" && p.state_code === "NY" && p.country_code === "US", JSON.stringify(p));
  p = await at(cpl);
  check("a cached place with an id: placed on it as before", p.location_id === ids.albany && p.location_status === "resolved", JSON.stringify(p));
  p = await at(prop);
  check('a company whose placed leads are "New York", NY with no id: its lead on New York City, resolved, company-propagation',
    p.location_id === NYC && p.location_status === "resolved" && p.city === "New York" && p.location_source === "company-propagation", JSON.stringify(p));
  const rows = (await pool.query(`SELECT company_key, geoname_id::int AS id FROM company_locations WHERE company_key LIKE $1 ORDER BY 1`, [KEYS])).rows;
  const byKey = Object.fromEntries(rows.map((r) => [r.company_key, r.id]));
  check("... its new cache row holds the id; cache rows already stored keep what they held (the prepared SQL sets those)",
    byKey["lpt163 prop"] === NYC && byKey["lpt163 cache ny"] === null && byKey["lpt163 cache bronx"] === null && byKey["lpt163 cache placed"] === ids.albany,
    JSON.stringify(byKey));
  const bad = await one(`SELECT count(*)::int AS n FROM leads WHERE email LIKE $1 AND location_status = 'resolved' AND location_id IS NULL`, [`%@${DOMAIN}`]);
  check("no made-up lead is 'resolved' with no id", bad.n === 0, JSON.stringify(bad));
}

// ── Run ─────────────────────────────────────────────────────────────────────

let failedHard = false;
try {
  if (!(await one(`SELECT to_regprocedure('public.fn_city_ids(text,text,text)') IS NOT NULL AS ok`)).ok) {
    console.error("Refusing to run: migration 163 (fn_city_ids) is not in this database: node scripts/fixtures/migration-163.mjs apply (and back-out after, until 163 is on main).");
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
  section("N. The network");
  check("nothing reached a network", refused === 0, String(refused));
} catch (e) {
  failedHard = true;
  console.error(e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const left = await one(`SELECT (SELECT count(*)::int FROM leads WHERE email LIKE $1) AS leads, (SELECT count(*)::int FROM company_locations WHERE company_key LIKE $2) AS cache`,
    [`%@${DOMAIN}`, KEYS]).catch(() => null);
  check("everything made up was removed", left?.leads === 0 && left?.cache === 0, JSON.stringify(left));
  await pool.end();
}
console.log(`\n${count.passed} passed, ${count.failed} failed`);
process.exit(failedHard || count.failed ? 1 : 0);
