#!/usr/bin/env node
// Checks for the places feed for the GMaps scraper (GET /api/targeting/places,
// src/lib/targeting/places-feed.ts). LOCAL DATABASE ONLY: it makes made-up
// clients (tags starting PFTEST_) whose rules name real places from the geo
// reference, and made-up taxonomy rows (lead_categories names starting
// "PFTEST "), and removes them at the end (and any an earlier run left, at the
// start). The only other write is the feed's flip setting (the enrich_settings
// row places_feed): taken away for the run, set and taken away again in U, and
// put back exactly as it was at the end, whatever happens. Run it under the
// shared local-database lock:
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-places-feed.mjs
//
// The geo reference (scripts/load-geo-reference.mjs) and migration 162 (city
// aliases, accents; scripts/fixtures/migration-162.mjs applies it) must be in the
// local database. Migration 168 (client_targeting.target_categories and
// lead_categories.on_category_tab) is read when it is there, and G and J then
// check the categories in full; until the shared database keeps 168 applied,
// apply it for the run and back it out after, under the same lock
// (scripts/fixtures/migration-168.mjs).
// Without it they check the read before 168: every client not_parsed, the log
// line saying why, an old snapshot's revert. Nothing here reaches a network:
// fetch is replaced and refuses every address. The routes run for real through
// the TypeScript loader (scripts/fixtures/test-support.mjs), the feed with the
// real Bearer key check, both with a pool on the local database that records
// every statement; the revert's session and service client are stand-ins.
// Other clients' rows in the local database are read (the feed lists every
// client) but never printed: only counts (their tags, terms, categories and
// answers never).
//
//   K. the key: 503 with none set (or one under 32 characters); 401 for no
//      key, a wrong one, another scheme; 200 with it; no-store on each answer
//   S. the payload's shape: generated_at, every client_targeting row once in
//      tag order, the fields of a client (the terms, terms_version and
//      terms_rule too, and the four categories keys after them, each client's
//      JSON up to include_terms the twelve keys sent before 168) and of a
//      place, JSON as sent
//   R. ref_id: known cities in the US and Canada (accents folded) resolve to
//      the reference city the place checks pick, the most populous of a shared
//      name, the lowest id on a tie; an unknown city, a state and a country
//      give null; "St. Paul" and "Saint Paul" stay different names; "New
//      York" and "Bronx" in NY are New York City and The Bronx, Texas' New
//      York is its own (migration 162); an NYC entry brings its boroughs as
//      places of their own, each with its ref_id, a borough already listed
//      not twice (169); every city's ref_id is one of the ids the send gate
//      gives its entry; entries trimmed and sorted, one with no country left
//      out; lat and lng null
//   P. the parts (169, feedWithParts): an included NYC without some
//      boroughs gains them, less those the client excludes; one listing all
//      five gains none and keeps its version; an excluded NYC excludes its
//      boroughs too
//   L. the locked flag
//   V. the version: the sha256 of what is sent; stable across reads, through a
//      write that leaves the places alone, a new stored order, the lock; it
//      changes with a place added or removed, an exclusion, the countries
//   E. exclude_places, resolved the same way
//   N. a client with no places
//   T. the terms: exclude_terms and include_terms as the pipeline reads them
//      (client-checks.mjs: trimmed, lower case, blanks and nulls dropped), once
//      each, sorted in code-unit order; a well-formed list sent exactly as
//      stored; every client's against its stored lists; terms_version the
//      sha256 of what is sent, stable across reads, stored orders and writes
//      that leave the terms alone, moving with a term added, removed or moved
//      to the other list; version never moves with the terms; empty lists []
//      with the one terms_version of empty lists
//   G. the categories (168): categories_version the sha256 of JSON
//      {categories, categories_status} as sent, with the contract's three
//      values for no list; nothing stored and "pending" not_parsed, no_answer
//      [] whatever is stored with it, ok the stored names trimmed and matched
//      to the families (lead_categories rows marked on_category_tab) with case
//      ignored, in the families' current spelling, once each, in code-unit
//      order, a name that is no family left out and counted in a log line
//      (counts only); the stored order and the answer's text moving no
//      version; a family respelled, unmarked, gone or newly marked followed on
//      the next read; no family marked: every client not_parsed and one line
//      saying why; values the sync never writes not_parsed (the pure
//      functions); every client's names families, [] and null unless ok; the
//      twelve keys sent before 168 byte-identical through every write of the
//      part. Without 168: every client not_parsed, and the line
//   J. a rules sync's revert (POST /api/clients/sync-rules/revert) puts
//      target_categories back only from a snapshot row that holds the key: a
//      list as it was, SQL NULL for null (168's check refuses JSON null), a
//      snapshot from before 168 leaving the client's categories alone, the feed
//      then sending what was put back; a value 168's check refuses: 500 and no
//      client put back. Without 168: an old snapshot reverts as before
//   U. terms_rule and its flip setting: "contains" for every client with no
//      setting, and terms_version then exactly what it was before the field
//      (no bump when the field ships); the setting naming "contains" the same;
//      the flip ("short-whole-word-5", the pipeline's WHOLE_WORD_MAX) moves
//      every client's terms_version once, to the sha256 with the rule in it,
//      and nothing else (the categories included); a value the feed doesn't
//      know sends "contains" and is logged; taking the row away gives every
//      first terms_version back; the contract names the pipeline's word class
//      and flags (source check)
//   Q. read only: four SELECTs (the setting, client_targeting, lead_categories,
//      the geo lookup) in one READ ONLY transaction, whatever the number of
//      places; the terms and the stored categories in the one SELECT of
//      client_targeting, both new reads through to_jsonb
//   F. a failed read (the geo lookup, the setting, the families): 500 with no
//      detail, the connection back in the pool (or thrown away when even the
//      rollback fails); no connection at all: 500
//   M. the middleware leaves the route to its key (source check)

import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl, ROUTE_STUBS, routeLoader } from "./fixtures/test-support.mjs";
import { cityKey, cityKeyIn } from "./lib/aiark/geo.mjs";
import { CITY_PARTS, placeParts } from "./lib/city-aliases.mjs";
import { TERM_FLAGS, WHOLE_WORD_MAX, WORD_CHAR } from "./lib/enrich/client-checks.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
delete process.env.PLACES_FEED_KEY;
const count = checker();
const { check, section } = count;

// No network at all.
let refused = 0;
globalThis.fetch = async () => {
  refused++;
  throw Object.assign(new TypeError("fetch failed: test-places-feed allows no network"), { cause: { code: "ECONNREFUSED" } });
};

// ── The routes, loaded through the TypeScript loader ────────────────────────
// The real Bearer key check (auth.ts), and a pool on the local database (the
// web app's own insists on TLS) that records each statement and can be made to
// fail. The Supabase clients refuse, but for J's revert: an owner's session
// and a service client that answers with the job (T.session, T.admin).
const require = createRequire(import.meta.url);
const T = (globalThis.__placesTest = { sql: [], failOn: null, noConnection: false, pool: null, session: null, admin: null });
ROUTE_STUBS["@/lib/enrich/auth"] = `export { intakeKeyStatus } from "${new URL("../src/lib/enrich/auth.ts", import.meta.url).href}";`;
ROUTE_STUBS["@/lib/supabase/server"] = `export async function createClient() {
  const s = globalThis.__placesTest.session;
  if (!s) throw new Error("no session client in this test");
  return s;
}`;
ROUTE_STUBS["@/lib/supabase/admin"] = `export function createAdminClient() {
  const a = globalThis.__placesTest.admin;
  if (!a) throw new Error("no service client in this test");
  return a;
}`;
ROUTE_STUBS["@/lib/db/pool"] = `import pg from "${pathToFileURL(require.resolve("pg")).href}";
let p = null;
export function getPool() {
  const t = globalThis.__placesTest;
  if (t.noConnection) return { connect: async () => { throw new Error("made-up: no connection"); } };
  if (!p) {
    p = t.pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    const connect = p.connect.bind(p);
    p.connect = async () => {
      const c = await connect();
      if (!c.__recorded) {
        const query = c.query.bind(c);
        c.query = (sql, ...rest) => {
          const text = typeof sql === "string" ? sql : sql && sql.text;
          t.sql.push(text);
          if (t.failOn && t.failOn.test(text)) return Promise.reject(new Error("made-up failure: " + text.slice(0, 20)));
          return query(sql, ...rest);
        };
        c.__recorded = true;
      }
      return c;
    };
  }
  return p;
}`;
const { route, srcModule } = routeLoader(randomUUID());
const { GET } = await route("targeting/places");
const { POST: revert } = await route("clients/sync-rules/revert");
const feedLib = await srcModule("lib/targeting/places-feed.ts");

/** The handler with a request stand-in; status, body (through JSON, as sent) and headers. */
async function ask(authorization) {
  const headers = new Headers();
  if (authorization !== undefined) headers.set("authorization", authorization);
  const res = await GET({ headers, nextUrl: new URL("http://routes.test/api/targeting/places"), json: async () => ({}), text: async () => "" });
  return { status: res.status, raw: res.body, body: JSON.parse(JSON.stringify(res.body)), headers: res.headers ?? {} };
}

const KEY = "pftest-made-up-key-0123456789-abcdefghij"; // a placeholder, 40 characters
const asKey = () => ask(`Bearer ${KEY}`);

const pool = new pg.Pool({ connectionString: url, max: 2 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha16 = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
/** Only what JSON carries as it is: null, strings, finite numbers, booleans, arrays and plain objects (no Date, undefined or BigInt). */
const plainJson = (v) =>
  v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ||
  (Array.isArray(v) && v.every(plainJson)) ||
  (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every(plainJson));
// The twelve keys the feed sent before 168, in order: each client's JSON up to include_terms stays exactly theirs.
const OLD_KEYS = ["tag", "updated_at", "sheet_synced_at", "locked", "version", "countries", "places", "exclude_places", "terms_version", "terms_rule", "exclude_terms", "include_terms"];
/** A client's twelve keys sent before 168, as JSON, in the feed's order. */
const headOf = (c) => JSON.stringify(Object.fromEntries(OLD_KEYS.map((k) => [k, c[k]])));
/** categories_status as sent, and categories_version with no list: the contract's three values. */
const STATUSES = ["ok", "no_answer", "not_parsed"];
const NO_LIST = { not_parsed: "722d712ef5dd681b", no_answer: "f9b88b95832648cd", ok: "1095bca31c3cc766" };
// Field by field, in code-unit order, a missing part first: the feed's own order.
const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
const byPlace = (x, y) => cmp(x.country, y.country) || cmp(x.state ?? "", y.state ?? "") || cmp(x.city ?? "", y.city ?? "");

/** What console.error printed while fn ran. */
async function quietErrors(fn) {
  const lines = [];
  const was = console.error;
  console.error = (...a) => lines.push(a.map(String).join(" "));
  try {
    return { out: await fn(), logged: lines.join("\n") };
  } finally {
    console.error = was;
  }
}

// ── The made-up clients ─────────────────────────────────────────────────────

const PREFIX = "PFTEST_";
const [A, B, C, D] = ["A", "B", "C", "D"].map((s) => `${PREFIX}${s}`);
const city = (country, state, name) => ({ country, state, city: name });

// Made-up taxonomy rows (lead_categories): families (marked on_category_tab, 168) and one row that is no family.
// Every name starts CAT_PREFIX, a respelling too. "PFTEST Zeta Bars" comes before "PFTEST alpha Gyms" in code-unit
// order (a locale order puts it after), "PFTEST Élan Spas" after both.
const CAT_PREFIX = "PFTEST ";
const FAMILIES = ["PFTEST Cafes", "PFTEST Zeta Bars", "PFTEST alpha Gyms", "PFTEST Élan Spas"];
const NOT_A_FAMILY = "PFTEST Shops";

async function cleanup() {
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM lead_categories WHERE starts_with(name, $1)`, [CAT_PREFIX]);
}

/** Whether 168 is in the local database: client_targeting.target_categories and lead_categories.on_category_tab. */
async function has168Now() {
  const r = await one(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND ((table_name = 'client_targeting' AND column_name = 'target_categories')
         OR (table_name = 'lead_categories' AND column_name = 'on_category_tab'))`
  );
  return r.n === 2;
}

/** The made-up taxonomy rows: FAMILIES marked (as the taxonomy sync marks them), NOT_A_FAMILY not. Before 168 there is no mark. */
async function addCategories(with168) {
  for (const name of [...FAMILIES, NOT_A_FAMILY]) {
    if (with168) {
      await pool.query(
        `INSERT INTO lead_categories (name, on_category_tab, category_tab_read_at) VALUES ($1, $2, CASE WHEN $2 THEN now() END)`,
        [name, name !== NOT_A_FAMILY]
      );
    } else await pool.query(`INSERT INTO lead_categories (name) VALUES ($1)`, [name]);
  }
}

/** A client's stored categories (168) as the targeting sync stores them; null for none (SQL NULL). Nothing else moves. */
async function setCategories(tag, value) {
  await pool.query(`UPDATE client_targeting SET target_categories = $2::jsonb WHERE client_tag = $1`, [tag, value === null ? null : JSON.stringify(value)]);
}

// ── The flip setting (enrich_settings.places_feed) ──────────────────────────
// Taken away for the run (as shipped) and put back exactly at the end: deleted
// and inserted again with its own updated_by and updated_at (an UPDATE would
// stamp updated_at now), or left absent when there was none.

const SETTING_KEY = "places_feed";
const FLIPPED = `short-whole-word-${WHOLE_WORD_MAX}`;
/** The row as it was before the run: undefined until read, null for no row. */
let settingSaved;
const readSettingRow = () =>
  one(`SELECT value, updated_by, updated_at FROM enrich_settings WHERE key = $1`, [SETTING_KEY]).then((r) => r ?? null);

/** The setting's value (any JSON), or null to take the row away. */
async function setSetting(value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [SETTING_KEY]);
  else {
    await pool.query(
      `INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [SETTING_KEY, JSON.stringify(value)]
    );
  }
}

async function restoreSetting(row) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`DELETE FROM enrich_settings WHERE key = $1`, [SETTING_KEY]);
    if (row) {
      await c.query(`INSERT INTO enrich_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, $4)`,
        [SETTING_KEY, JSON.stringify(row.value), row.updated_by, row.updated_at]);
    }
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** The reference city the place checks pick (targeting-validate.ts: fn_city_ids, 162), with the lowest id on a tie: what ref_id must be. */
async function placeCheckPick(country, state, name) {
  const r = await one(
    `SELECT g.geoname_id::text AS id FROM geo_locations g
      WHERE g.geoname_id = ANY(fn_city_ids($1, $2, $3))
      ORDER BY g.population DESC NULLS LAST, g.geoname_id LIMIT 1`,
    [country, state, name]
  );
  return r ? Number(r.id) : null;
}

async function setClient(tag, { countries = ["US"], include = [], exclude = [], locked = false, synced = null, excludeTerms = [], includeTerms = [] } = {}) {
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, locations_locked, sheet_synced_at, exclude_terms, include_terms)
     VALUES ($1, $2::text[], $3::jsonb, $4::jsonb, $5, $6, $7::text[], $8::text[])
     ON CONFLICT (client_tag) DO UPDATE SET countries = EXCLUDED.countries, include_locations = EXCLUDED.include_locations,
       exclude_locations = EXCLUDED.exclude_locations, locations_locked = EXCLUDED.locations_locked,
       sheet_synced_at = EXCLUDED.sheet_synced_at, exclude_terms = EXCLUDED.exclude_terms, include_terms = EXCLUDED.include_terms,
       updated_at = now()`,
    [tag, countries, JSON.stringify(include), JSON.stringify(exclude), locked, synced, excludeTerms, includeTerms]
  );
}

/** A stored term list read as the pipeline reads it (client_exclusions, client_inclusions in client-checks.mjs). */
const pipelineRead = (list) => (Array.isArray(list) ? list : []).map((s) => (s == null ? "" : String(s).trim()).toLowerCase()).filter(Boolean);
/** ... and as the feed must send it: that, once each, in code-unit order. */
const termsAsSent = (list) => [...new Set(pipelineRead(list))].sort((x, y) => cmp(x, y));
/** Made-up terms only (placeholders, all "pftest"); B's stored the way no writer stores them. */
const B_EXCLUDE_TERMS = ["  PFTEST Zeta Clean ", "pftest alpha", "PFTEST ALPHA", "", "   ", null, "pftest-beta", "pftest beta", "pftestb", "pftest élan", "pftest beta"];
const B_EXCLUDE_SENT = ["pftest alpha", "pftest beta", "pftest zeta clean", "pftest élan", "pftest-beta", "pftestb"];
const B_INCLUDE_TERMS = [" PFTEST Inclus ", "pftest inclus", null, ""];
const C_EXCLUDE_TERMS = ["pftest one", "pftest two"]; // well formed, as a writer stores them
const C_INCLUDE_TERMS = ["pftest three"];

const clientIn = (feed, tag) => feed.clients.find((c) => c.tag === tag);
const placeIn = (list, name, state) => list.find((p) => p.city === name && (state === undefined || p.state === state));

async function main() {
  await cleanup();
  settingSaved = await readSettingRow();
  await setSetting(null);
  // The families are there from the start, so the reads before G have some (with none, the feed logs why on every
  // read). Before 168 the rows have no mark: lead_categories holds names, none a family.
  const has168 = await has168Now();
  await addCategories(has168);
  console.log(`  info  migration 168 ${has168 ? "applied: G and J check the categories in full" : "not applied: G and J check the read before it"}`);

  const loaded = await one(`SELECT (SELECT count(*) FROM geo_locations)::int AS places, (SELECT count(*) FROM geo_admin1)::int AS states`);
  if (!loaded.places || !loaded.states) {
    check("the geo reference is loaded in the local database (scripts/load-geo-reference.mjs)", false, JSON.stringify(loaded));
    return;
  }

  // Real names from the reference, found here rather than assumed: one name
  // several US cities in a state share with different populations, and one
  // they share with no population at all (a tie).
  const shared = await one(
    `SELECT g.country_code AS country, a.state_code AS state, g.city_key AS key,
            (array_agg(g.city ORDER BY g.population DESC, g.geoname_id))[1] AS city,
            (array_agg(g.geoname_id::text ORDER BY g.population DESC, g.geoname_id))[1] AS top_id,
            (array_agg(g.geoname_id::text ORDER BY g.population ASC, g.geoname_id DESC))[1] AS low_pop_id
       FROM geo_locations g JOIN geo_admin1 a ON a.country_code = g.country_code AND a.admin1_code = g.admin1_code
      WHERE g.country_code = 'US'
      GROUP BY 1, 2, 3 HAVING count(*) >= 2 AND count(DISTINCT g.population) >= 2
      ORDER BY 3, 2 LIMIT 1`
  );
  const tie = await one(
    `SELECT g.country_code AS country, a.state_code AS state, g.city_key AS key, min(g.city) AS city,
            min(g.geoname_id)::text AS low_id, max(g.geoname_id)::text AS high_id
       FROM geo_locations g JOIN geo_admin1 a ON a.country_code = g.country_code AND a.admin1_code = g.admin1_code
      WHERE g.country_code = 'US'
      GROUP BY 1, 2, 3 HAVING count(*) >= 2 AND max(g.population) = 0 AND count(DISTINCT g.city) = 1
      ORDER BY 3, 2 LIMIT 1`
  );

  const A_INCLUDE = [
    city("US", "WA", "Spokane"),
    city("CA", "ON", "Toronto"),
    city("CA", "QC", "Montréal"),
    city("US", "MN", "Saint Paul"),
    city("US", "MN", "St. Paul"),
    city("US", "WA", "Pftestville"),
    { country: " us ", state: " wa ", city: "  Tacoma " },
    { country: "US", state: "OR" },
    { country: "CA" },
    { state: "WA", city: "Seattle" },
    "Spokane, WA",
    city("US", "NY", "New York"),
    city("US", "NY", "Bronx"),
    city("US", "TX", "New York"),
    city("US", "CO", "Canon City"),
    ...(shared ? [city("US", shared.state, shared.city)] : []),
    ...(tie ? [city("US", tie.state, tie.city)] : []),
  ];
  await setClient(A, { countries: ["US", "CA"], include: A_INCLUDE, synced: new Date("2026-12-01T04:30:00Z") });
  await setClient(B, { include: [city("US", "WA", "Spokane")], locked: true, excludeTerms: B_EXCLUDE_TERMS, includeTerms: B_INCLUDE_TERMS });
  await setClient(C, {
    include: [city("US", "WA", "Spokane")],
    exclude: [city("US", "WA", "Spokane Valley"), city("US", "WA", "Pftest Nowhere"), { country: "US", state: "ID" }],
    excludeTerms: C_EXCLUDE_TERMS,
    includeTerms: C_INCLUDE_TERMS,
  });
  await setClient(D, { include: [], exclude: [] });

  // ── K ──
  section("K. The key");
  const none = await asKey();
  check("no PLACES_FEED_KEY: 503 with the set-up words, no-store", none.status === 503 && none.body.error === "The places feed is not set up (PLACES_FEED_KEY)." &&
    none.headers["Cache-Control"] === "no-store" && !("clients" in none.body), JSON.stringify(none));
  process.env.PLACES_FEED_KEY = "pftest-short-made-up-key";
  const short = await ask("Bearer pftest-short-made-up-key");
  check("a key under 32 characters is no key: 503", short.status === 503 && short.body.error === none.body.error, JSON.stringify(short));
  process.env.PLACES_FEED_KEY = KEY;
  const refusals = {
    missing: await ask(undefined),
    empty: await ask(""),
    wrong: await ask("Bearer pftest-wrong-made-up-key-0123456789-abcdef"),
    longer: await ask(`Bearer ${KEY}x`),
    shorter: await ask(`Bearer ${KEY.slice(0, -1)}`),
    "another scheme": await ask(`Basic ${KEY}`),
    "the bare key": await ask(KEY),
    "no token": await ask("Bearer "),
  };
  const bad = Object.entries(refusals).filter(([, r]) =>
    !(r.status === 401 && r.body.error === "Unauthorized" && r.headers["WWW-Authenticate"] === "Bearer" && r.headers["Cache-Control"] === "no-store" && !("clients" in r.body)));
  check("no key, a wrong key, a longer or shorter one, another scheme, the bare key: 401 Unauthorized, WWW-Authenticate Bearer, no-store, no places",
    bad.length === 0, bad.map(([k, r]) => `${k}:${r.status}`).join(" "));
  const good = await asKey();
  check("the right key: 200, no-store", good.status === 200 && good.headers["Cache-Control"] === "no-store" && Array.isArray(good.body.clients), `${good.status}`);
  process.env.PLACES_FEED_KEY = `  ${KEY}\n`;
  const padded = await ask(`bearer ${KEY}`);
  process.env.PLACES_FEED_KEY = KEY;
  check("the key as pasted (spaces, a newline) and the scheme in lower case: 200", padded.status === 200, `${padded.status}`);

  // ── S ──
  section("S. The payload's shape");
  const t0 = Date.now();
  const first = await asKey();
  const ms = Date.now() - t0;
  const feed = first.body;
  check("the answer is plain JSON as it is: no Date, no BigInt, nothing undefined", plainJson(first.raw));
  check("top level: generated_at (now, ISO) and clients, nothing else",
    same(Object.keys(feed), ["generated_at", "clients"]) && new Date(feed.generated_at).toISOString() === feed.generated_at &&
      Math.abs(Date.parse(feed.generated_at) - Date.now()) < 60_000, Object.keys(feed).join(","));
  const rows = await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE starts_with(client_tag, $1))::int AS ours FROM client_targeting`, [PREFIX]);
  const tags = feed.clients.map((c) => c.tag);
  const byteOrder = [...tags].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  check("every client_targeting row once, in tag order (byte order), our four among them",
    tags.length === rows.n && new Set(tags).size === tags.length && same(tags, byteOrder) && [A, B, C, D].every((t) => tags.includes(t)) && rows.ours === 4,
    `${tags.length} listed, ${rows.n} rows`);
  const CLIENT_KEYS = ["tag", "updated_at", "sheet_synced_at", "locked", "version", "countries", "places", "exclude_places", "terms_version", "terms_rule", "exclude_terms", "include_terms",
    "categories_version", "categories_status", "categories", "categories_text"];
  const PLACE_KEYS = ["country", "state", "city", "ref_id", "lat", "lng"];
  // A term list as sent: strings, each trimmed, lower case and not blank, once each, in code-unit order.
  const termsOk = (list) =>
    Array.isArray(list) && list.every((t) => typeof t === "string" && t.length > 0 && t === t.trim() && t === t.toLowerCase()) &&
    new Set(list).size === list.length && same(list, [...list].sort((x, y) => cmp(x, y)));
  const isoOrNull = (v) => v === null || (typeof v === "string" && new Date(v).toISOString() === v);
  const placeOk = (p) =>
    same(Object.keys(p), PLACE_KEYS) && typeof p.country === "string" && /^[A-Z]{2}$/.test(p.country) &&
    (p.state === null || (typeof p.state === "string" && p.state.length > 0)) && (p.city === null || (typeof p.city === "string" && p.city.length > 0)) &&
    (p.ref_id === null || (Number.isSafeInteger(p.ref_id) && p.ref_id > 0)) && p.lat === null && p.lng === null;
  // The categories as sent: a status of the three; names that are strings, not blank, once each, in code-unit order;
  // [] and a null text unless "ok" (then the text a string, or null when none is stored).
  const categoriesOk = (c) =>
    /^[0-9a-f]{16}$/.test(c.categories_version) && STATUSES.includes(c.categories_status) && Array.isArray(c.categories) &&
    c.categories.every((n) => typeof n === "string" && n.length > 0) && new Set(c.categories).size === c.categories.length &&
    same(c.categories, [...c.categories].sort((x, y) => cmp(x, y))) &&
    (c.categories_status === "ok" ? c.categories_text === null || typeof c.categories_text === "string" : c.categories.length === 0 && c.categories_text === null);
  const clientOk = (c) =>
    same(Object.keys(c), CLIENT_KEYS) && typeof c.tag === "string" && c.tag.length > 0 && isoOrNull(c.updated_at) && isoOrNull(c.sheet_synced_at) &&
    typeof c.locked === "boolean" && /^[0-9a-f]{16}$/.test(c.version) && Array.isArray(c.countries) && c.countries.every((x) => typeof x === "string") &&
    Array.isArray(c.places) && c.places.every(placeOk) && Array.isArray(c.exclude_places) && c.exclude_places.every(placeOk) &&
    /^[0-9a-f]{16}$/.test(c.terms_version) && ["contains", FLIPPED].includes(c.terms_rule) && termsOk(c.exclude_terms) && termsOk(c.include_terms) && categoriesOk(c);
  const badClients = feed.clients.filter((c) => !clientOk(c));
  // Other clients' tags are never printed: only how many fail, and our own tags.
  check("every client: tag, updated_at, sheet_synced_at, locked, version, countries, places, exclude_places, terms_version, terms_rule, exclude_terms, include_terms, " +
    "categories_version, categories_status, categories, categories_text in that order " +
    "(terms_rule one of the two rules; the terms trimmed, lower case, not blank, once each, in code-unit order; categories_status ok, no_answer or not_parsed, " +
    "the categories not blank, once each, in code-unit order, [] and a null text unless ok); every place: country, state, city, ref_id, lat, lng",
    badClients.length === 0, `${badClients.length} clients off shape${badClients.some((c) => String(c.tag).startsWith(PREFIX)) ? ` (ours: ${badClients.filter((c) => String(c.tag).startsWith(PREFIX)).map((c) => c.tag).join(",")})` : ""}`);
  // gmaps-ui reads the keys it knows as before: each client's JSON, up to and with include_terms, is the JSON of the twelve keys sent before 168.
  const headOff = feed.clients.filter((c) => !JSON.stringify(c).startsWith(`${headOf(c).slice(0, -1)},"categories_version":`));
  check("the categories come after every key sent before 168: each client's JSON up to include_terms is just those twelve keys' JSON",
    headOff.length === 0, `${headOff.length} clients differ (${headOff.filter((c) => String(c.tag).startsWith(PREFIX)).length} of ours)`);
  const offCategoriesVersion = feed.clients.filter((c) => c.categories_version !== sha16({ categories: c.categories, categories_status: c.categories_status }));
  check("every client's categories_version is the first 16 hex of the sha256 of JSON {categories, categories_status} as sent",
    offCategoriesVersion.length === 0, `${offCategoriesVersion.length} differ`);
  const sums = await one(
    `SELECT count(*)::int AS places
       FROM client_targeting t
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.include_locations) = 'array' THEN t.include_locations ELSE '[]'::jsonb END) e
      WHERE jsonb_typeof(e) = 'object' AND jsonb_typeof(e->'country') = 'string' AND btrim(e->>'country') <> ''`
  );
  // The parts an included place with parts brings (169), counted apart from the feed's code: each part of an NYC entry
  // that no entry of the client names in that state (included or excluded).
  const storedPlaces = await all(`SELECT include_locations AS inc, exclude_locations AS exc FROM client_targeting`);
  const listOf = (v) => (Array.isArray(v) ? v.filter((e) => e && typeof e === "object" && typeof e.country === "string" && e.country.trim()) : []);
  const keyOf = (e) => {
    const country = String(e.country ?? "").trim().toUpperCase();
    const state = String(e.state ?? "").trim().toUpperCase();
    const town = String(e.city ?? "").trim();
    return state && town ? `${country}|${state}|${cityKeyIn(country, state, town)}` : null;
  };
  const partsAdded = storedPlaces.reduce((n, r) => {
    const named = new Set([...listOf(r.inc), ...listOf(r.exc)].map(keyOf).filter(Boolean));
    const wanted = new Set();
    for (const k of listOf(r.inc).map(keyOf).filter(Boolean)) {
      const [country, state, town] = k.split("|");
      for (const part of placeParts(country, state, town)) if (!named.has(`${country}|${state}|${part.key}`)) wanted.add(`${country}|${state}|${part.key}`);
    }
    return n + wanted.size;
  }, 0);
  const sent = feed.clients.reduce((n, c) => n + c.places.length, 0);
  const resolved = feed.clients.reduce((n, c) => n + c.places.filter((p) => p.ref_id !== null).length, 0);
  check("every stored place with a country is sent, once, with the boroughs an NYC entry brings (169)", sent === sums.places + partsAdded,
    `${sent} sent, ${sums.places} stored, ${partsAdded} parts`);
  console.log(`  info  the whole local table: ${feed.clients.length} clients, ${sent} places, ${resolved} with a ref_id; read in ${ms} ms`);

  // ── R ──
  section("R. ref_id, lat and lng");
  const a = clientIn(feed, A);
  const expect = {
    spokane: await placeCheckPick("US", "WA", "Spokane"),
    toronto: await placeCheckPick("CA", "ON", "Toronto"),
    montreal: await placeCheckPick("CA", "QC", "Montréal"),
    saintPaul: await placeCheckPick("US", "MN", "Saint Paul"),
    stPaul: await placeCheckPick("US", "MN", "St. Paul"),
    tacoma: await placeCheckPick("US", "WA", "Tacoma"),
    texasNewYork: await placeCheckPick("US", "TX", "New York"),
    canonCity: await placeCheckPick("US", "CO", "Cañon City"),
  };
  check("the test's known cities are in the reference (Spokane, Toronto, Montréal, Saint Paul, Tacoma)",
    [expect.spokane, expect.toronto, expect.montreal, expect.saintPaul, expect.tacoma].every((v) => Number.isSafeInteger(v)), JSON.stringify(expect));
  check("a US city resolves to the reference city the place checks pick", placeIn(a.places, "Spokane")?.ref_id === expect.spokane, JSON.stringify(placeIn(a.places, "Spokane")));
  check("a Canadian city too: the province code (ON) reaches GeoNames' admin1 code (08)", placeIn(a.places, "Toronto")?.ref_id === expect.toronto, JSON.stringify(placeIn(a.places, "Toronto")));
  check("accents are folded, as the resolver does (Montréal)", placeIn(a.places, "Montréal")?.ref_id === expect.montreal && cityKey("Montréal") === "montreal",
    JSON.stringify(placeIn(a.places, "Montréal")));
  check('"St. Paul" and "Saint Paul" stay different names: each gets its own key\'s city',
    cityKey("St. Paul") !== cityKey("Saint Paul") && placeIn(a.places, "Saint Paul")?.ref_id === expect.saintPaul &&
      (placeIn(a.places, "St. Paul")?.ref_id ?? null) === expect.stPaul && expect.stPaul !== expect.saintPaul,
    JSON.stringify([placeIn(a.places, "Saint Paul"), placeIn(a.places, "St. Paul"), expect.stPaul]));
  check("an unknown city: ref_id null", placeIn(a.places, "Pftestville")?.ref_id === null, JSON.stringify(placeIn(a.places, "Pftestville")));
  check('"New York" and "Bronx" in NY are New York City and The Bronx (162), the city sent as stored; Texas\' New York is its own',
    placeIn(a.places, "New York", "NY")?.ref_id === 5128581 && placeIn(a.places, "Bronx", "NY")?.ref_id === 5110266 &&
      Number.isSafeInteger(expect.texasNewYork) && expect.texasNewYork !== 5128581 && placeIn(a.places, "New York", "TX")?.ref_id === expect.texasNewYork,
    JSON.stringify([placeIn(a.places, "New York", "NY"), placeIn(a.places, "Bronx", "NY"), placeIn(a.places, "New York", "TX"), expect.texasNewYork]));
  const partOf = (key) => CITY_PARTS.find((p) => p.key === key);
  check(`an NYC entry ("New York", NY) brings its boroughs as places of their own, each with its ref_id; The Bronx, listed as "Bronx", not twice (169)`,
    ["manhattan", "brooklyn", "queens", "statenisland"].every((k) => placeIn(a.places, partOf(k).name, "NY")?.ref_id === partOf(k).id) &&
      !placeIn(a.places, "The Bronx", "NY") && a.places.filter((p) => p.state === "NY").length === 6,
    JSON.stringify(a.places.filter((p) => p.state === "NY")));
  check('an accent left out of the entry: "Canon City", CO is the reference\'s Cañon City', Number.isSafeInteger(expect.canonCity) &&
    placeIn(a.places, "Canon City")?.ref_id === expect.canonCity, JSON.stringify([placeIn(a.places, "Canon City"), expect.canonCity]));
  // The send gate's ids for each city place as the feed sends it (fn_location_entry_condition): the feed and the gate read places alike.
  const cityPlaces = feed.clients.flatMap((c) => [...c.places, ...c.exclude_places].map((p) => ({ ...p, ours: c.tag.startsWith(PREFIX) }))).filter((p) => p.state && p.city);
  const gate = await all(
    `SELECT x.i::int AS i, fn_location_entry_condition(jsonb_build_object('country', x.c, 'state', x.s, 'city', x.t), false) AS cond
       FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS x(c, s, t, i) ORDER BY x.i`,
    [cityPlaces.map((p) => p.country), cityPlaces.map((p) => p.state), cityPlaces.map((p) => p.city)]
  );
  const gateIds = (cond) => (cond === "false" ? [] : (/'\{([0-9,]*)\}'::bigint\[\]/.exec(cond ?? "")?.[1] ?? "").split(",").filter(Boolean).map(Number));
  const off = cityPlaces.filter((p, k) => (p.ref_id === null ? gateIds(gate[k]?.cond).length !== 0 : !gateIds(gate[k]?.cond).includes(p.ref_id)));
  check(`every city place's ref_id is one of the ids the send gate gives that entry, and null exactly when the gate matches nothing (${cityPlaces.length} places)`,
    gate.length === cityPlaces.length && cityPlaces.length > 0 && off.length === 0,
    `${off.length} places off${off.some((p) => p.ours) ? `; ours: ${JSON.stringify(off.filter((p) => p.ours))}` : ""}`);
  const stateOnly = a.places.find((p) => p.country === "US" && p.state === "OR");
  const countryOnly = a.places.find((p) => p.country === "CA" && p.state === null);
  check("a whole state: city null, ref_id null", same(stateOnly, { country: "US", state: "OR", city: null, ref_id: null, lat: null, lng: null }), JSON.stringify(stateOnly));
  check("a whole country: state and city null, ref_id null", same(countryOnly, { country: "CA", state: null, city: null, ref_id: null, lat: null, lng: null }), JSON.stringify(countryOnly));
  check("an entry trimmed and its codes upper-cased before it is matched", same(placeIn(a.places, "Tacoma"), { country: "US", state: "WA", city: "Tacoma", ref_id: expect.tacoma, lat: null, lng: null }),
    JSON.stringify(placeIn(a.places, "Tacoma")));
  check("an entry with no country and an entry that is no object are left out; the rest are sent, sorted by country, state, city",
    !a.places.some((p) => p.city === "Seattle") && a.places.length === A_INCLUDE.length - 2 + 4 && same(a.places, [...a.places].sort(byPlace)) &&
      a.places[0].country === "CA" && a.places[0].state === null,
    `${a.places.length} of ${A_INCLUDE.length}`);
  if (shared) {
    check(`a name several cities in one state share (${shared.city}, ${shared.state}): the most populous`,
      placeIn(a.places, shared.city, shared.state)?.ref_id === Number(shared.top_id) && shared.top_id !== shared.low_pop_id, JSON.stringify([placeIn(a.places, shared.city, shared.state), shared]));
  } else check("the reference has a name several cities in one state share", false);
  if (tie) {
    check(`a shared name with no population on either (${tie.city}, ${tie.state}): the lowest id, the same every read`,
      placeIn(a.places, tie.city, tie.state)?.ref_id === Number(tie.low_id) && tie.low_id !== tie.high_id, JSON.stringify([placeIn(a.places, tie.city, tie.state), tie]));
  } else check("the reference has a shared name with no population", false);
  const coords = await all(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'geo_locations' AND column_name ~* '^(lat|lng|lon|latitude|longitude)$'`
  );
  check("lat and lng are null everywhere: the geo reference holds no coordinates (when it does, send them)",
    coords.length === 0 && feed.clients.every((c) => [...c.places, ...c.exclude_places].every((p) => p.lat === null && p.lng === null)), JSON.stringify(coords));

  // ── L ──
  section("L. The locked flag");
  check("locked true for places edited by hand (locations_locked), false otherwise", clientIn(feed, B).locked === true && a.locked === false && clientIn(feed, C).locked === false);
  check("sheet_synced_at and updated_at as stored", a.sheet_synced_at === "2026-12-01T04:30:00.000Z" && clientIn(feed, B).sheet_synced_at === null &&
    a.updated_at === (await one(`SELECT updated_at FROM client_targeting WHERE client_tag = $1`, [A])).updated_at.toISOString(), JSON.stringify([a.sheet_synced_at, a.updated_at]));

  // ── V ──
  section("V. The version");
  const vOf = async (tag) => clientIn((await asKey()).body, tag);
  const recomputed = feed.clients.filter((c) => c.version !== sha16({ countries: c.countries, places: c.places, exclude_places: c.exclude_places }));
  check("every client's version is the first 16 hex of the sha256 of JSON {countries, places, exclude_places} as sent", recomputed.length === 0, `${recomputed.length} differ`);
  const v1 = a.version;
  check("the same on a second read", (await vOf(A)).version === v1);
  await pool.query(`UPDATE client_targeting SET notes = 'pftest note', exclude_terms = '{pftest-term}', sheet_synced_at = now(), updated_at = now() + interval '1 second' WHERE client_tag = $1`, [A]);
  const touched = await vOf(A);
  check("a write that leaves the places alone (terms, notes, a sync time): the same version, the new times (the terms and terms_version new too)",
    touched.version === v1 && touched.updated_at !== a.updated_at && touched.sheet_synced_at !== a.sheet_synced_at &&
      same(touched.exclude_terms, ["pftest-term"]) && touched.terms_version !== a.terms_version);
  await pool.query(
    `UPDATE client_targeting SET include_locations = (SELECT jsonb_agg(e ORDER BY i DESC) FROM jsonb_array_elements(include_locations) WITH ORDINALITY x(e, i)),
            countries = ARRAY['CA', 'US', 'us '] WHERE client_tag = $1`, [A]);
  const reordered = await vOf(A);
  check("the places stored in another order, the countries too (and a duplicate): the same version and the same places", reordered.version === v1 && same(reordered.places, a.places) && same(reordered.countries, ["CA", "US"]));
  await pool.query(`UPDATE client_targeting SET locations_locked = true WHERE client_tag = $1`, [A]);
  const lockedA = await vOf(A);
  check("locking the places: locked true, the same version", lockedA.locked === true && lockedA.version === v1);
  await pool.query(`UPDATE client_targeting SET include_locations = include_locations || $2::jsonb WHERE client_tag = $1`, [A, JSON.stringify([city("US", "WA", "Olympia")])]);
  const added = await vOf(A);
  check("a place added: a new version, and the place in the list", added.version !== v1 && Boolean(placeIn(added.places, "Olympia")));
  await pool.query(`UPDATE client_targeting SET include_locations = (SELECT jsonb_agg(e) FROM jsonb_array_elements(include_locations) e WHERE e->>'city' IS DISTINCT FROM 'Olympia') WHERE client_tag = $1`, [A]);
  const removed = await vOf(A);
  check("the place removed again: the first version back (it hangs on the places alone)", removed.version === v1);
  await pool.query(`UPDATE client_targeting SET include_locations = (SELECT jsonb_agg(e) FROM jsonb_array_elements(include_locations) e WHERE e->>'city' IS DISTINCT FROM 'Pftestville') WHERE client_tag = $1`, [A]);
  const fewer = await vOf(A);
  check("a place taken away: a new version", fewer.version !== v1 && !placeIn(fewer.places, "Pftestville"));
  await pool.query(`UPDATE client_targeting SET exclude_locations = $2::jsonb WHERE client_tag = $1`, [A, JSON.stringify([city("US", "WA", "Pftestville")])]);
  const excluded = await vOf(A);
  check("an exclusion added: a new version", excluded.version !== fewer.version && excluded.exclude_places.length === 1);
  await pool.query(`UPDATE client_targeting SET countries = ARRAY['US'] WHERE client_tag = $1`, [A]);
  const countries = await vOf(A);
  check("the countries changed: a new version", countries.version !== excluded.version && same(countries.countries, ["US"]));
  check("the other clients' versions did not move", (await vOf(B)).version === clientIn(feed, B).version && (await vOf(C)).version === clientIn(feed, C).version);

  // ── E ──
  section("E. exclude_places");
  const c = clientIn(feed, C);
  const valley = await placeCheckPick("US", "WA", "Spokane Valley");
  check("the reference has Spokane Valley", Number.isSafeInteger(valley), String(valley));
  check("exclusions resolved as places are: a city, an unknown city (null), a whole state; sorted",
    same(c.exclude_places, [
      { country: "US", state: "ID", city: null, ref_id: null, lat: null, lng: null },
      { country: "US", state: "WA", city: "Pftest Nowhere", ref_id: null, lat: null, lng: null },
      { country: "US", state: "WA", city: "Spokane Valley", ref_id: valley, lat: null, lng: null },
    ]), JSON.stringify(c.exclude_places));
  check("and kept apart from the places", same(c.places, [{ country: "US", state: "WA", city: "Spokane", ref_id: expect.spokane, lat: null, lng: null }]), JSON.stringify(c.places));

  // ── P ──
  section("P. The places an entry covers (169): New York City's boroughs");
  const NYP = (c) => city("US", "NY", c);
  const parts = feedLib.feedWithParts;
  const placesOf = (list) => list.map((p) => `${p.state}|${p.city}`);
  const nycAll = feedLib.feedEntries([NYP("New York City"), NYP("Manhattan"), NYP("Brooklyn"), NYP("Queens"), NYP("The Bronx"), NYP("Staten Island")]);
  check("an NYC entry listing all five boroughs already: nothing added, the very list feedEntries sends (so its version does not move)",
    parts(nycAll) === nycAll && nycAll.length === 6);
  const four = feedLib.feedEntries([NYP("New York City"), NYP("Manhattan"), NYP("Brooklyn"), NYP("Queens"), NYP("The Bronx")]);
  check("an NYC entry listing four boroughs gains the fifth, Staten Island, in sorted order",
    same(placesOf(parts(four)), ["NY|Brooklyn", "NY|Manhattan", "NY|New York City", "NY|Queens", "NY|Staten Island", "NY|The Bronx"]), JSON.stringify(parts(four)));
  check("... less a borough the client excludes, and with no exclusion the five, The Bronx once however it is written",
    same(placesOf(parts(feedLib.feedEntries([NYP("New York")]), feedLib.feedEntries([NYP("Staten Island")]))),
      ["NY|Brooklyn", "NY|Manhattan", "NY|New York", "NY|Queens", "NY|The Bronx"]) &&
      same(placesOf(parts(feedLib.feedEntries([NYP("New York"), NYP("Bronx")]))), ["NY|Bronx", "NY|Brooklyn", "NY|Manhattan", "NY|New York", "NY|Queens", "NY|Staten Island"]));
  check("an entry with no parts (Brooklyn, Texas' New York, a state) brings nothing",
    same(parts(feedLib.feedEntries([NYP("Brooklyn"), city("US", "TX", "New York"), { country: "US", state: "NY" }])),
      feedLib.feedEntries([NYP("Brooklyn"), city("US", "TX", "New York"), { country: "US", state: "NY" }])));
  await setClient(D, { include: [NYP("New York City"), NYP("Brooklyn")], exclude: [NYP("Queens")] });
  const dP = clientIn((await asKey()).body, D);
  check("read through the feed: places New York City, Brooklyn and the three boroughs not excluded, each with its ref_id; the excluded Queens only in exclude_places",
    same(placesOf(dP.places), ["NY|Brooklyn", "NY|Manhattan", "NY|New York City", "NY|Staten Island", "NY|The Bronx"]) &&
      placeIn(dP.places, "New York City", "NY")?.ref_id === 5128581 && placeIn(dP.places, "Staten Island", "NY")?.ref_id === partOf("statenisland").id &&
      same(placesOf(dP.exclude_places), ["NY|Queens"]) &&
      dP.version === sha16({ countries: dP.countries, places: dP.places, exclude_places: dP.exclude_places }), JSON.stringify(dP));
  await setClient(D, { include: [{ country: "US", state: "NY" }], exclude: [NYP("New York City")] });
  const dX = clientIn((await asKey()).body, D);
  check("an excluded NYC excludes its five boroughs too, as the send gate does",
    same(placesOf(dX.exclude_places), ["NY|Brooklyn", "NY|Manhattan", "NY|New York City", "NY|Queens", "NY|Staten Island", "NY|The Bronx"]), JSON.stringify(dX.exclude_places));
  await setClient(D, { include: [] });

  // ── N ──
  section("N. A client with no places");
  const d = clientIn(feed, D);
  check("listed, with places [] and exclude_places [], its version that of empty lists",
    Boolean(d) && same(d.places, []) && same(d.exclude_places, []) && same(d.countries, ["US"]) && d.version === sha16({ countries: ["US"], places: [], exclude_places: [] }),
    JSON.stringify(d));

  // ── T ──
  section("T. The terms");
  const checksSource = source("scripts/lib/enrich/client-checks.mjs");
  check("the pipeline reads the terms as the feed does (client-checks.mjs: each term trimmed, a null one blank, lower case, blanks dropped)",
    /const text = \(v\) => \(v == null \? "" : String\(v\)\.trim\(\)\);/.test(checksSource) &&
      /\(Array\.isArray\(t\.exclude_terms\) \? t\.exclude_terms : \[\]\)\.map\(\(s\) => text\(s\)\.toLowerCase\(\)\)\.filter\(Boolean\)/.test(checksSource) &&
      /\(Array\.isArray\(t\.include_terms\) \? t\.include_terms : \[\]\)\.map\(\(s\) => text\(s\)\.toLowerCase\(\)\)\.filter\(Boolean\)/.test(checksSource));
  const b = clientIn(feed, B);
  check("terms stored untidily (padded, upper case, blank, null, twice): sent trimmed, lower case, without blanks, once each, in code-unit order",
    same(b.exclude_terms, B_EXCLUDE_SENT) && same(b.include_terms, ["pftest inclus"]) &&
      same(b.exclude_terms, termsAsSent(B_EXCLUDE_TERMS)) && same(b.include_terms, termsAsSent(B_INCLUDE_TERMS)),
    JSON.stringify([b.exclude_terms, b.include_terms]));
  check("code-unit order, the same on every machine (no locale): \"pftest élan\" after \"pftest zeta clean\", a space before a hyphen before a letter",
    b.exclude_terms.indexOf("pftest élan") === b.exclude_terms.indexOf("pftest zeta clean") + 1 &&
      b.exclude_terms.indexOf("pftest beta") < b.exclude_terms.indexOf("pftest-beta") && b.exclude_terms.indexOf("pftest-beta") < b.exclude_terms.indexOf("pftestb"),
    JSON.stringify(b.exclude_terms));
  const c0 = clientIn(feed, C);
  check("a well-formed list (as the writers store it) is sent exactly as stored", same(c0.exclude_terms, C_EXCLUDE_TERMS) && same(c0.include_terms, C_INCLUDE_TERMS),
    JSON.stringify([c0.exclude_terms, c0.include_terms]));
  // The whole local table, read now (V changed A's terms since the first read): other clients' terms are compared, never printed.
  const stored = await all(`SELECT client_tag, exclude_terms, include_terms FROM client_targeting`);
  const fresh = (await asKey()).body;
  const storedBy = new Map(stored.map((r) => [r.client_tag, r]));
  let lists = 0;
  let wellFormed = 0;
  const offRead = [];
  const offWellFormed = [];
  for (const cl of fresh.clients) {
    const r = storedBy.get(cl.tag);
    for (const [sent, list] of [[cl.exclude_terms, r?.exclude_terms], [cl.include_terms, r?.include_terms]]) {
      lists++;
      if (!r || !same(sent, termsAsSent(list))) offRead.push(cl.tag);
      if (Array.isArray(list) && same(list, termsAsSent(list))) {
        wellFormed++;
        if (!same(sent, list)) offWellFormed.push(cl.tag);
      }
    }
  }
  const ourCount = (tags) => tags.filter((t) => String(t).startsWith(PREFIX)).length;
  check("every client's terms are its stored lists as the pipeline reads them, once each, sorted",
    offRead.length === 0 && fresh.clients.length === stored.length, `${offRead.length} lists differ (${ourCount(offRead)} of ours)`);
  check("every well-formed stored list in the table is sent exactly as stored", offWellFormed.length === 0 && wellFormed > 0,
    `${offWellFormed.length} of ${wellFormed} differ (${ourCount(offWellFormed)} of ours)`);
  const withTerms = fresh.clients.filter((cl) => cl.exclude_terms.length > 0).length;
  console.log(`  info  the whole local table: ${withTerms} clients with exclusion terms; ${wellFormed} of ${lists} stored term lists already well formed`);
  const recomputedTerms = fresh.clients.filter((cl) => cl.terms_rule !== "contains" || cl.terms_version !== sha16({ exclude_terms: cl.exclude_terms, include_terms: cl.include_terms }));
  check("with no flip setting every client's terms_rule is \"contains\", and its terms_version the first 16 hex of the sha256 of JSON {exclude_terms, include_terms} as sent",
    recomputedTerms.length === 0, `${recomputedTerms.length} differ`);
  const EMPTY_TERMS = sha16({ exclude_terms: [], include_terms: [] });
  check("no terms: exclude_terms [] and include_terms [], and the terms_version of empty lists",
    same(d.exclude_terms, []) && same(d.include_terms, []) && d.terms_version === EMPTY_TERMS, JSON.stringify([d.exclude_terms, d.include_terms, d.terms_version]));
  const emptyOnes = fresh.clients.filter((cl) => cl.exclude_terms.length === 0 && cl.include_terms.length === 0);
  check("... one terms_version for every client with no terms, whatever its places", emptyOnes.length > 0 && emptyOnes.every((cl) => cl.terms_version === EMPTY_TERMS),
    `${emptyOnes.filter((cl) => cl.terms_version !== EMPTY_TERMS).length} of ${emptyOnes.length} differ`);

  // C's terms and places edited one at a time: terms_version moves with the terms and only them, version with the places and only them.
  const t1 = c0.terms_version;
  const pv1 = c0.version;
  const setTerms = (exclude, include) =>
    pool.query(`UPDATE client_targeting SET exclude_terms = $2::text[], include_terms = $3::text[], updated_at = now() WHERE client_tag = $1`, [C, exclude, include]);
  check("terms_version the same on a second read", (await vOf(C)).terms_version === t1);
  await setTerms(["PFTEST TWO ", "", " pftest one", null, "pftest two"], [" pftest three", "PFTEST THREE"]);
  const restored = await vOf(C);
  check("the terms stored in another order, padded, upper case, with blanks and a duplicate: the same lists and the same terms_version",
    same(restored.exclude_terms, C_EXCLUDE_TERMS) && same(restored.include_terms, C_INCLUDE_TERMS) && restored.terms_version === t1 && restored.version === pv1,
    JSON.stringify([restored.exclude_terms, restored.include_terms]));
  await pool.query(`UPDATE client_targeting SET include_locations = include_locations || $2::jsonb, notes = 'pftest note', sheet_synced_at = now(),
                       locations_locked = true, updated_at = now() WHERE client_tag = $1`, [C, JSON.stringify([city("US", "WA", "Olympia")])]);
  const placesEdit = await vOf(C);
  check("a write that leaves the terms alone (a place added, notes, a sync time, the lock): a new version, the same terms_version",
    placesEdit.version !== pv1 && placesEdit.terms_version === t1 && Boolean(placeIn(placesEdit.places, "Olympia")));
  const pv2 = placesEdit.version;
  await setTerms([...C_EXCLUDE_TERMS, "pftest zz"], C_INCLUDE_TERMS);
  const termAdded = await vOf(C);
  check("an exclusion term added: a new terms_version, the term in the list, the same version",
    termAdded.terms_version !== t1 && same(termAdded.exclude_terms, [...C_EXCLUDE_TERMS, "pftest zz"]) && termAdded.version === pv2);
  await setTerms(C_EXCLUDE_TERMS, C_INCLUDE_TERMS);
  const termRemoved = await vOf(C);
  check("the term removed again: the first terms_version back (it hangs on the terms alone), the same version", termRemoved.terms_version === t1 && termRemoved.version === pv2);
  await setTerms(C_EXCLUDE_TERMS, [...C_INCLUDE_TERMS, "pftest four"]);
  const includeAdded = await vOf(C);
  check("an inclusion term added: a new terms_version, the same version",
    includeAdded.terms_version !== t1 && includeAdded.terms_version !== termAdded.terms_version && same(includeAdded.include_terms, ["pftest four", "pftest three"]) && includeAdded.version === pv2);
  await setTerms(["pftest one"], ["pftest three", "pftest two"]);
  const moved = await vOf(C);
  check("a term moved from one list to the other: a new terms_version, the same version",
    moved.terms_version !== t1 && same(moved.exclude_terms, ["pftest one"]) && same(moved.include_terms, ["pftest three", "pftest two"]) && moved.version === pv2);
  await setTerms([], []);
  const cleared = await vOf(C);
  check("every term removed: [] and [], the terms_version of empty lists, the same version",
    same(cleared.exclude_terms, []) && same(cleared.include_terms, []) && cleared.terms_version === EMPTY_TERMS && cleared.version === pv2);
  await setTerms(["", "   ", null], [null, " "]);
  const blanks = await vOf(C);
  check("lists of only blanks and nulls: [] and [], the terms_version of empty lists", same(blanks.exclude_terms, []) && same(blanks.include_terms, []) && blanks.terms_version === EMPTY_TERMS);
  check("the other clients' terms_versions did not move", (await vOf(B)).terms_version === b.terms_version && (await vOf(D)).terms_version === d.terms_version);

  // ── G ──
  // The categories (168): the targeting sync's include pass stores each client's list (target_categories), the
  // taxonomy sync marks the families (lead_categories.on_category_tab), and the feed sends a stored name only while it
  // is a family, in the family's spelling now. Made-up clients in each status, the made-up families; every other
  // client's categories are checked and counted, never printed.
  section("G. The categories");
  check("the statuses are ok, no_answer and not_parsed (CATEGORIES_STATUSES)", same(feedLib.CATEGORIES_STATUSES, STATUSES), JSON.stringify(feedLib.CATEGORIES_STATUSES));
  check("categories_version with no list: not_parsed 722d712ef5dd681b, no_answer f9b88b95832648cd, ok with [] 1095bca31c3cc766, the sha256 of JSON {categories, categories_status}",
    Object.entries(NO_LIST).every(([s, v]) => feedLib.categoriesVersion({ categories: [], categories_status: s }) === v && sha16({ categories: [], categories_status: s }) === v));
  // The pure functions, on values 168's check keeps out of the column (or that only a database without it could hold).
  const fams = feedLib.categoryFamilies([
    { name: "PFTEST Cafes", family: true },
    { name: NOT_A_FAMILY, family: false },
    { name: "PFTEST CAFES", family: true },
    { name: "   ", family: true },
    { name: null, family: true },
  ]);
  check("the families: marked rows only, by name in lower case, the first of two that read the same, no blank or missing name",
    same([...fams], [["pftest cafes", "PFTEST Cafes"]]), JSON.stringify([...fams]));
  const fc = (value, families = fams) => feedLib.feedCategories(value, families);
  const noList = (r, malformed) => r.status === "not_parsed" && same(r.categories, []) && r.text === null && r.dropped === 0 && r.malformed === malformed;
  check('nothing stored (NULL, or no column before 168) and the sync\'s "pending": not_parsed, [] and null, not counted as malformed',
    noList(fc(null), false) && noList(fc(undefined), false) && noList(fc({ status: "pending", categories: [], text: "PFTEST made-up answer" }), false));
  const MALFORMED = [["PFTEST Cafes"], "PFTEST Cafes", 7, true, {}, { status: "done", categories: [] }, { status: "OK", categories: ["PFTEST Cafes"] },
    { status: "ok" }, { status: "ok", categories: "PFTEST Cafes" }];
  check("a value the sync never writes (a list, a string, a number, a boolean, no status, another status, one in capitals, an ok with no categories list): not_parsed, counted as malformed",
    MALFORMED.every((v) => noList(fc(v), true)), JSON.stringify(MALFORMED.map((v) => fc(v).status)));
  const naPure = fc({ status: "no_answer", categories: ["PFTEST Cafes"], text: "PFTEST made-up answer" });
  check("no_answer: [] and null, whatever is stored with it", naPure.status === "no_answer" && same(naPure.categories, []) && naPure.text === null && !naPure.malformed,
    JSON.stringify(naPure));
  const okPure = fc({ status: "ok", categories: [" pftest CAFES ", "PFTEST Cafes", NOT_A_FAMILY, "", 7, null], text: "PFTEST made-up answer" });
  check("ok: each name trimmed and matched with case ignored, sent once in the family's spelling; a name that is no family, a blank one and a non-string left out and counted",
    okPure.status === "ok" && same(okPure.categories, ["PFTEST Cafes"]) && okPure.text === "PFTEST made-up answer" && okPure.dropped === 4 && !okPure.malformed, JSON.stringify(okPure));
  const okKnown = feedLib.feedCategories({ status: "ok", categories: [" pftest CAFES ", "PFTEST Cafes", NOT_A_FAMILY, "PFTEST Nowhere", "", 7], text: "PFTEST made-up answer" },
    fams, new Set(["pftest cafes", NOT_A_FAMILY.toLowerCase()]));
  check("... with the read's names given, a name of a row that is no family (unmarked) is left out without a count; one no row holds, a blank and a non-string are counted",
    same(okKnown.categories, ["PFTEST Cafes"]) && okKnown.dropped === 3, JSON.stringify(okKnown));
  check("ok with no answer stored, or one that is not a string: categories_text null",
    fc({ status: "ok", categories: [] }).status === "ok" && fc({ status: "ok", categories: [] }).text === null && fc({ status: "ok", categories: [], text: 5 }).text === null);
  check("no family at all (no lead_categories row marked): not_parsed whatever is stored, an ok list and a no_answer too, not counted",
    noList(fc({ status: "ok", categories: ["PFTEST Cafes"], text: "PFTEST made-up answer" }, new Map()), false) && noList(fc({ status: "no_answer", categories: [] }, new Map()), false));

  /** A client sent with no list: not_parsed, [] and null, and the not_parsed categories_version. */
  const isNotParsed = (cl) => cl?.categories_status === "not_parsed" && same(cl.categories, []) && cl.categories_text === null && cl.categories_version === NO_LIST.not_parsed;
  const catsOf = (cl) => [cl?.categories_version, cl?.categories_status, cl?.categories, cl?.categories_text];
  const categoriesLines = (logged) => logged.split("\n").filter((l) => l.startsWith("[places feed] categories:"));
  const LEFT_OUT = /^\[places feed\] categories: (\d+) stored name\(s\) of (\d+) client\(s\) left out \(no lead_categories row by that name now\); (\d+) stored value\(s\) not as the targeting sync writes them, sent as not_parsed$/;
  const NO_FAMILY = /^\[places feed\] categories: no lead_categories row is marked as a family on a "Category:" tab \((\d+) row\(s\) read; the taxonomy sync has not marked one yet, or migration 168 is not applied\): every client's categories are sent as not_parsed, (\d+) client\(s\) with a stored value among them$/;
  const categoryRowsNow = async () => (await one(`SELECT count(*)::int AS n FROM lead_categories`)).n;
  if (has168) {
    const G_TAGS = ["G_EMPTY", "G_NOANSWER", "G_NONE", "G_OK", "G_PENDING"].map((s) => `${PREFIX}${s}`);
    const [G_EMPTY, G_NOANSWER, G_NONE, G_OK, G_PENDING] = G_TAGS;
    for (const tag of G_TAGS) await setClient(tag, { include: [city("US", "WA", "Spokane")], excludeTerms: ["pftest g"] });
    // Every read of the part, its log kept: the twelve keys sent before 168 must not move through any of its writes
    // (they touch only target_categories and lead_categories).
    const reads = [];
    const readG = async () => {
      const r = await quietErrors(() => asKey());
      reads.push(r.out.body);
      return { feed: r.out.body, lines: categoriesLines(r.logged), logged: r.logged };
    };
    // Other clients' stored lists (none on the local database while 168 is applied only for a run): the exact counts
    // of the log lines are checked only when there are none.
    const othersHold = (await one(`SELECT count(*)::int AS n FROM client_targeting WHERE target_categories IS NOT NULL AND NOT starts_with(client_tag, $1)`, [PREFIX])).n;
    const g0 = await readG();
    check("our clients with nothing stored: not_parsed, [] and null, the not_parsed categories_version", G_TAGS.every((t) => isNotParsed(clientIn(g0.feed, t))));
    check("with families marked and no stored name left out, nothing logged about the categories", othersHold > 0 || g0.lines.length === 0, g0.lines.join(" | ").slice(0, 300));

    const OK_TEXT = "PFTEST made-up answer: cafes, bars and gyms";
    const OK_STORED = ["pftest cafes", "  PFTEST Zeta Bars ", "PFTEST alpha Gyms", "PFTEST Cafes", NOT_A_FAMILY, "PFTEST Nowhere", "", 7];
    const OK_SENT = ["PFTEST Cafes", "PFTEST Zeta Bars", "PFTEST alpha Gyms"];
    const asStored = (status, categories, answer) =>
      ({ status, categories, text: answer, exclusion: "", at: "2026-12-18T00:00:00.000Z", model: status === "no_answer" ? null : "pftest-model" });
    await setCategories(G_PENDING, asStored("pending", [], "PFTEST made-up answer, not parsed yet"));
    await setCategories(G_NOANSWER, asStored("no_answer", ["PFTEST Cafes"], null));
    await setCategories(G_OK, asStored("ok", OK_STORED, OK_TEXT));
    await setCategories(G_EMPTY, asStored("ok", [], "PFTEST made-up answer naming no family"));
    const g1 = await readG();
    const ok1 = clientIn(g1.feed, G_OK);
    check("nothing stored: not_parsed", isNotParsed(clientIn(g1.feed, G_NONE)), JSON.stringify(catsOf(clientIn(g1.feed, G_NONE))));
    check('"pending" (tried and failed with nothing stored before): not_parsed, its answer not sent', isNotParsed(clientIn(g1.feed, G_PENDING)),
      JSON.stringify(catsOf(clientIn(g1.feed, G_PENDING))));
    const na1 = clientIn(g1.feed, G_NOANSWER);
    check("no_answer: [] and null and the no_answer categories_version, the list stored with it not sent",
      na1.categories_status === "no_answer" && same(na1.categories, []) && na1.categories_text === null && na1.categories_version === NO_LIST.no_answer, JSON.stringify(catsOf(na1)));
    check('ok: the stored names trimmed, matched with case ignored, sent in the families\' spelling, once each, in code-unit order ("PFTEST Zeta Bars" before "PFTEST alpha Gyms"); ' +
      "a name that is no family (not marked, unknown, blank, not a string) left out",
    ok1.categories_status === "ok" && same(ok1.categories, OK_SENT), JSON.stringify(catsOf(ok1)));
    check("... categories_text the answer stored with the list, categories_version the sha256 of JSON {categories, categories_status} as sent",
      ok1.categories_text === OK_TEXT && ok1.categories_version === sha16({ categories: OK_SENT, categories_status: "ok" }), JSON.stringify(catsOf(ok1)));
    const empty1 = clientIn(g1.feed, G_EMPTY);
    check("ok with no family in the answer: [], its answer, and the categories_version of an empty ok list",
      empty1.categories_status === "ok" && same(empty1.categories, []) && empty1.categories_text === "PFTEST made-up answer naming no family" && empty1.categories_version === NO_LIST.ok,
      JSON.stringify(catsOf(empty1)));
    const left1 = LEFT_OUT.exec(g1.lines[0] ?? "");
    check("the names left out are logged in one line, as counts only (here 3 names of 1 client: no row holds one, one is blank, one no string; the unmarked row's name is left out without a count; no value malformed), never a name or an answer",
      g1.lines.length === 1 && Boolean(left1) && !/pftest/i.test(g1.logged) && (othersHold > 0 || (left1[1] === "3" && left1[2] === "1" && left1[3] === "0")), g1.logged.slice(0, 300));
    const marked = new Set((await all(`SELECT name FROM lead_categories WHERE on_category_tab`)).map((r) => r.name));
    const offVersion = g1.feed.clients.filter((cl) => cl.categories_version !== sha16({ categories: cl.categories, categories_status: cl.categories_status }));
    const offFamily = g1.feed.clients.filter((cl) => cl.categories.some((n) => !marked.has(n)));
    check(`every client (${g1.feed.clients.length}): categories_version the sha256 of what is sent, and every name sent a family now, in its current spelling`,
      offVersion.length === 0 && offFamily.length === 0,
      `${offVersion.length} versions and ${offFamily.length} lists off (${ourCount([...offVersion, ...offFamily].map((cl) => cl.tag))} of ours)`);

    await setCategories(G_OK, asStored("ok", [...OK_STORED].reverse(), `${OK_TEXT}, edited`));
    const g2 = await readG();
    const ok2 = clientIn(g2.feed, G_OK);
    check("the list stored in another order, with an edited answer that gives the same list: the same categories and categories_version, the new categories_text",
      same(ok2.categories, OK_SENT) && ok2.categories_version === ok1.categories_version && ok2.categories_text === `${OK_TEXT}, edited`, JSON.stringify(catsOf(ok2)));

    const RESPELT = ["PFTEST CAFES", "PFTEST Zeta Bars", "PFTEST alpha Gyms"];
    await pool.query(`UPDATE lead_categories SET name = $2 WHERE name = $1`, ["PFTEST Cafes", "PFTEST CAFES"]);
    const g3 = await readG();
    const ok3 = clientIn(g3.feed, G_OK);
    check("a family respelled in lead_categories (the taxonomy sync renames in place): its new spelling sent from the next read, a new categories_version, no new parse",
      same(ok3.categories, RESPELT) && ok3.categories_version === sha16({ categories: RESPELT, categories_status: "ok" }) && ok3.categories_version !== ok2.categories_version,
      JSON.stringify(catsOf(ok3)));
    check("... and no other client's categories moved", g3.feed.clients.every((cl) => cl.tag === G_OK || same(catsOf(cl), catsOf(clientIn(g2.feed, cl.tag)))));

    await pool.query(`UPDATE lead_categories SET on_category_tab = false, category_tab_read_at = NULL WHERE name = $1`, ["PFTEST Zeta Bars"]);
    await pool.query(`DELETE FROM lead_categories WHERE name = $1`, ["PFTEST alpha Gyms"]);
    await pool.query(`UPDATE lead_categories SET on_category_tab = true, category_tab_read_at = now() WHERE name = $1`, [NOT_A_FAMILY]);
    const g4 = await readG();
    const ok4 = clientIn(g4.feed, G_OK);
    const NOW_SENT = ["PFTEST CAFES", NOT_A_FAMILY];
    check('a family unmarked (on no "Category:" tab now) or gone from lead_categories: left out from the next read; a stored name that becomes a family: sent',
      same(ok4.categories, NOW_SENT) && ok4.categories_version === sha16({ categories: NOW_SENT, categories_status: "ok" }), JSON.stringify(catsOf(ok4)));
    const left4 = LEFT_OUT.exec(g4.lines[0] ?? "");
    check("... and the line counts them (now 4 names of 1 client: the deleted family now counts, the unmarked one does not)", g4.lines.length === 1 && Boolean(left4) && (othersHold > 0 || (left4[1] === "4" && left4[2] === "1")),
      g4.lines.join(" | ").slice(0, 300));

    const otherMarked = (await one(`SELECT count(*)::int AS n FROM lead_categories WHERE on_category_tab AND NOT starts_with(name, $1)`, [CAT_PREFIX])).n;
    if (otherMarked === 0) {
      await pool.query(`UPDATE lead_categories SET on_category_tab = false WHERE starts_with(name, $1)`, [CAT_PREFIX]);
      const g5 = await readG();
      check("no lead_categories row marked (the taxonomy sync has not marked one yet): every client not_parsed with [], null and the not_parsed categories_version, an ok list and a no_answer too",
        g5.feed.clients.length > 0 && g5.feed.clients.every(isNotParsed), `${g5.feed.clients.filter((cl) => !isNotParsed(cl)).length} not so`);
      const why5 = NO_FAMILY.exec(g5.lines[0] ?? "");
      const rows5 = await categoryRowsNow();
      check("... and one line says why, as counts only (the lead_categories rows read; the clients with a stored value, our 4 here)",
        g5.lines.length === 1 && Boolean(why5) && Number(why5?.[1]) === rows5 && !/pftest/i.test(g5.logged) && (othersHold > 0 || why5?.[2] === "4"), g5.logged.slice(0, 300));
    } else console.log(`  info  ${otherMarked} other lead_categories row(s) marked as families: the read with none marked is not checked here`);

    // Back as at the start of the part, every stored name a family, so the reads after it log nothing about the categories.
    await pool.query(`DELETE FROM lead_categories WHERE starts_with(name, $1)`, [CAT_PREFIX]);
    await addCategories(true);
    await setCategories(G_OK, asStored("ok", OK_SENT, OK_TEXT));
    const g6 = await readG();
    check("the families back and every stored name one: the first list and categories_version again, nothing logged about the categories",
      same(clientIn(g6.feed, G_OK).categories, OK_SENT) && clientIn(g6.feed, G_OK).categories_version === ok1.categories_version && (othersHold > 0 || g6.lines.length === 0),
      g6.lines.join(" | ").slice(0, 300));
    const heads = reads.map((fd) => fd.clients.map(headOf));
    check(`the twelve keys sent before 168 byte-identical for every client through every write of the part (${reads.length} reads; target_categories and lead_categories written)`,
      reads.length >= 6 && heads.every((h) => same(h, heads[0])), `${heads.filter((h) => !same(h, heads[0])).length} reads differ`);
  } else {
    const g0 = await quietErrors(() => asKey());
    const lines = categoriesLines(g0.logged);
    check("before 168 (no target_categories, no on_category_tab): 200, and every client not_parsed with [], null and the not_parsed categories_version",
      g0.out.status === 200 && g0.out.body.clients.length > 0 && g0.out.body.clients.every(isNotParsed), `${g0.out.status}`);
    const why = NO_FAMILY.exec(lines[0] ?? "");
    check("... and one line says why, as counts only: no row marked (every lead_categories row read, ours among them), no client with a stored value",
      lines.length === 1 && Boolean(why) && Number(why?.[1]) === (await categoryRowsNow()) && why?.[2] === "0" && !/pftest/i.test(g0.logged), g0.logged.slice(0, 300));
  }

  // ── J ──
  // A sync job of the targeting worker snapshots the client_targeting rows it is about to write (select *), and the
  // revert route writes them back. Since 168 the snapshot holds target_categories: it goes back too, but only from a
  // row that holds the key (a snapshot from before 168 has none, and that client's categories stay as they are), and a
  // null as SQL NULL. The route runs for real on the local database (our clients only); its session is an owner's and
  // its service client answers with the job (stand-ins).
  section("J. A rules sync's revert and the categories");
  const J_TAGS = ["J1", "J2", "J3"].map((s) => `${PREFIX}${s}`);
  const [J1, J2, J3] = J_TAGS;
  for (const tag of J_TAGS) await setClient(tag, { include: [city("US", "WA", "Spokane")], excludeTerms: ["pftest after the job"] });
  const jStored = (categories, answer) => ({ status: "ok", categories, text: answer, exclusion: "", at: "2026-12-18T00:00:00.000Z", model: "pftest-model" });
  const BEFORE_J1 = jStored(["PFTEST Élan Spas"], "PFTEST made-up answer before the job");
  const AFTER_J3 = jStored(["PFTEST alpha Gyms"], "PFTEST made-up answer after the job");
  if (has168) {
    await setCategories(J1, jStored(["PFTEST Cafes"], "PFTEST made-up answer after the job"));
    await setCategories(J2, jStored(["PFTEST Zeta Bars"], "PFTEST made-up answer after the job"));
    await setCategories(J3, AFTER_J3);
  }
  // The rows as the job's snapshot holds them (select *, through JSON), as they were before the job wrote.
  const snapshot = JSON.parse(JSON.stringify(await all(`SELECT * FROM client_targeting WHERE client_tag = ANY($1::text[]) ORDER BY client_tag`, [J_TAGS])))
    .map((r) => ({ ...r, exclude_terms: ["pftest before the job"] }));
  if (has168) {
    snapshot[0].target_categories = BEFORE_J1; // a list before the job
    snapshot[1].target_categories = null; // no include pass before the job
    delete snapshot[2].target_categories; // a snapshot taken before 168
  }
  const jobsMarked = [];
  /** The service client as the revert route uses it: the user's profile (an owner), the job, the job marked reverted (kept here). */
  const serviceFor = (job) => ({
    from(table) {
      if (table === "user_profiles") {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { email: "pftest-owner@example.invalid", role: "owner" }, error: null }) }) }) };
      }
      if (table !== "targeting_sync_jobs") throw new Error(`no stand-in for ${table}`);
      return {
        select: () => ({ eq: (_column, id) => ({ maybeSingle: async () => ({ data: id === job.id ? job : null, error: null }) }) }),
        update: (values) => ({
          eq: async (_column, id) => {
            jobsMarked.push({ id, ...values });
            return { data: null, error: null };
          },
        }),
      };
    },
  });
  const askRevert = async (job) => {
    T.session = { auth: { getUser: async () => ({ data: { user: { id: randomUUID() } } }) } };
    T.admin = serviceFor(job);
    try {
      const res = await revert({ json: async () => ({ jobId: job.id }), headers: new Headers() });
      return { status: res.status, body: res.body };
    } finally {
      T.session = null;
      T.admin = null;
    }
  };
  const job = { id: randomUUID(), status: "complete", snapshot, reverted_at: null };
  T.sql = [];
  const reverted = await askRevert(job);
  const updates = T.sql.map((s) => String(s).trim().replace(/\s+/g, " ")).filter((s) => /^update client_targeting set\b/i.test(s));
  const termsBack = await all(`SELECT exclude_terms FROM client_targeting WHERE client_tag = ANY($1::text[])`, [J_TAGS]);
  check("the revert: 200, every client put back (restored 3) with the fields it always put back (exclude_terms here), the job marked reverted",
    reverted.status === 200 && reverted.body?.restored === 3 && termsBack.length === 3 && termsBack.every((r) => same(r.exclude_terms, ["pftest before the job"])) &&
      jobsMarked.some((m) => m.id === job.id && m.reverted_at), JSON.stringify(reverted));
  if (has168) {
    const back = await all(
      `SELECT client_tag, target_categories IS NULL AS sql_null, target_categories = $2::jsonb AS before_j1, target_categories = $3::jsonb AS after_j3
         FROM client_targeting WHERE client_tag = ANY($1::text[]) ORDER BY client_tag`,
      [J_TAGS, JSON.stringify(BEFORE_J1), JSON.stringify(AFTER_J3)]
    );
    check("a snapshot row with a list: that list back, as it was", back[0]?.before_j1 === true, JSON.stringify(back[0]));
    check("a snapshot row with null (no include pass before the job): SQL NULL back, not JSON null (which 168's check refuses)", back[1]?.sql_null === true, JSON.stringify(back[1]));
    check("a snapshot row with no target_categories (taken before 168): that client's categories left as they are", back[2]?.after_j3 === true, JSON.stringify(back[2]));
    check("... in the statements: target_categories set for the two rows that hold it, not for the old one",
      updates.length === 3 && /\btarget_categories = \$\d+/.test(updates[0]) && /\btarget_categories = \$\d+/.test(updates[1]) && !/target_categories/.test(updates[2]),
      updates.map((s) => s.slice(0, 60)).join(" | "));
    const fj = (await asKey()).body;
    const j1 = clientIn(fj, J1);
    check("the feed then sends what was put back: the list from before the job with its answer, not_parsed for the null, the later list left",
      j1?.categories_status === "ok" && same(j1.categories, ["PFTEST Élan Spas"]) && j1.categories_text === BEFORE_J1.text && isNotParsed(clientIn(fj, J2)) &&
        same(clientIn(fj, J3)?.categories, ["PFTEST alpha Gyms"]),
      JSON.stringify(J_TAGS.map((t) => catsOf(clientIn(fj, t)))));
    // A value 168's check refuses: the revert is one transaction, so no client goes back.
    const refusedJob = {
      id: randomUUID(),
      status: "complete",
      reverted_at: null,
      snapshot: [{ ...snapshot[0], target_categories: jStored(["PFTEST Cafes"], "PFTEST made-up answer") }, { ...snapshot[1], target_categories: "PFTEST not an object" }],
    };
    const refused = await askRevert(refusedJob);
    const j1Now = await one(`SELECT target_categories = $2::jsonb AS kept FROM client_targeting WHERE client_tag = $1`, [J1, JSON.stringify(BEFORE_J1)]);
    check("a snapshot value 168's check refuses (not an object): 500, and no client put back (J1 keeps its list), the job not marked",
      refused.status === 500 && /client_targeting_target_categories_check/.test(String(refused.body?.error)) && j1Now?.kept === true &&
        !jobsMarked.some((m) => m.id === refusedJob.id),
      JSON.stringify(refused));
  } else {
    check("before 168: the snapshot holds no target_categories, and no statement names it",
      updates.length === 3 && snapshot.every((r) => !("target_categories" in r)) && !updates.some((s) => /target_categories/.test(s)),
      updates.map((s) => s.slice(0, 60)).join(" | "));
  }

  // ── U ──
  // The flip (a later go on production): gmaps-ui ships the client term rule first and matches by "contains" until
  // the feed names the new rule. The field ships with no setting, so no terms_version moves then; the flip moves
  // each one once, so gmaps-ui re-checks every client; taking the row away is the undo.
  section("U. terms_rule and its flip setting");
  const feedSource = source("src/lib/targeting/places-feed.ts");
  check(`the feed knows two rules, "contains" and "${FLIPPED}", whose number is the pipeline's WHOLE_WORD_MAX (client-checks.mjs), and sends "contains" with no setting`,
    feedSource.includes(`export const TERMS_RULES = ["contains", "${FLIPPED}"] as const;`) &&
      feedSource.includes(`export const DEFAULT_TERMS_RULE: TermsRule = "contains";`) && feedSource.includes(`export const FEED_SETTING_KEY = "${SETTING_KEY}";`));
  check(`... and its contract for gmaps-ui names the pipeline's word class ${WORD_CHAR} and flags "${TERM_FLAGS}" (WORD_CHAR, TERM_FLAGS) and the table of differences`,
    feedSource.includes(`the class ${WORD_CHAR}`) && feedSource.includes(`the flags "${TERM_FLAGS}"`) &&
      feedSource.includes("scripts/fixtures/term-rule-cases.json"));
  const termVersionsOf = (fd) => fd.clients.map((cl) => [cl.tag, cl.terms_rule, cl.terms_version]);
  const contentsOf = (fd) => fd.clients.map((cl) => Object.fromEntries(Object.entries(cl).filter(([k]) => k !== "terms_rule" && k !== "terms_version")));
  // What the reads log besides the categories' own line (G checks it; before 168 it comes with every read).
  const notCategories = (logged) => logged.split("\n").filter((l) => !l.startsWith("[places feed] categories:")).join("\n");
  const rowsNow = (await one(`SELECT count(*)::int AS n FROM client_targeting`)).n; // G and J added clients since S
  const shipped = await quietErrors(() => asKey());
  const offFeed = shipped.out.body;
  const offBy = new Map(offFeed.clients.map((cl) => [cl.tag, cl]));
  check('no setting (as shipped): every client "contains", nothing logged',
    shipped.out.status === 200 && offFeed.clients.length === rowsNow && offFeed.clients.every((cl) => cl.terms_rule === "contains") && notCategories(shipped.logged) === "",
    shipped.logged.slice(0, 200));
  check("... and every terms_version just what it was before terms_rule was sent (the sha256 of JSON {exclude_terms, include_terms}): shipping the field moves none",
    offFeed.clients.every((cl) => cl.terms_version === sha16({ exclude_terms: cl.exclude_terms, include_terms: cl.include_terms })));
  await setSetting({ terms_rule: "contains" });
  const named = await quietErrors(() => asKey());
  check('the setting naming "contains": the same rule and terms_version for every client, nothing logged',
    same(termVersionsOf(named.out.body), termVersionsOf(offFeed)) && notCategories(named.logged) === "", named.logged.slice(0, 200));
  await setSetting({ terms_rule: FLIPPED });
  const flip = await quietErrors(() => asKey());
  const on = flip.out.body;
  check(`the flip (the setting naming "${FLIPPED}"): every client says so, nothing logged`,
    flip.out.status === 200 && on.clients.length === offFeed.clients.length && on.clients.every((cl) => cl.terms_rule === FLIPPED) && notCategories(flip.logged) === "",
    flip.logged.slice(0, 200));
  const unmoved = on.clients.filter((cl) => cl.terms_version === offBy.get(cl.tag)?.terms_version);
  check("... every client's terms_version moved, to the sha256 of JSON {exclude_terms, include_terms, terms_rule} as sent",
    unmoved.length === 0 && on.clients.every((cl) => cl.terms_version === sha16({ exclude_terms: cl.exclude_terms, include_terms: cl.include_terms, terms_rule: cl.terms_rule })),
    `${unmoved.length} did not move`);
  const EMPTY_FLIPPED = sha16({ exclude_terms: [], include_terms: [], terms_rule: FLIPPED });
  const emptyOn = on.clients.filter((cl) => cl.exclude_terms.length === 0 && cl.include_terms.length === 0);
  check("... a client with no terms too: one terms_version for all of them, not the one of empty lists",
    emptyOn.length > 0 && emptyOn.every((cl) => cl.terms_version === EMPTY_FLIPPED) && EMPTY_FLIPPED !== EMPTY_TERMS, `${emptyOn.length} with no terms`);
  check("... and nothing else moved: the same clients, times, places, versions, terms and categories", same(contentsOf(on), contentsOf(offFeed)));
  check("... the same on a second read", same(termVersionsOf((await asKey()).body), termVersionsOf(on)));
  const UNKNOWN = [
    ["a rule the feed doesn't know", { terms_rule: "short-whole-word-6" }],
    ["the rule in capitals", { terms_rule: FLIPPED.toUpperCase() }],
    ["a number", { terms_rule: WHOLE_WORD_MAX }],
    ["the rule as a bare string, not {terms_rule}", FLIPPED],
    ["no terms_rule in it", { rule: FLIPPED }],
  ];
  for (const [label, value] of UNKNOWN) {
    await setSetting(value);
    const r = await quietErrors(() => asKey());
    check(`a setting that names no rule the feed knows (${label}): 200, "contains" and the terms_versions of no setting, and the log says so`,
      r.out.status === 200 && same(termVersionsOf(r.out.body), termVersionsOf(offFeed)) &&
        r.logged.includes(`[places feed] enrich_settings.${SETTING_KEY} names no terms rule the feed knows`) && r.logged.includes('sending "contains"'),
      `${r.out.status} ${r.logged.slice(0, 200)}`);
  }
  await setSetting(null);
  const undone = await quietErrors(() => asKey());
  check('the row taken away again (the undo): "contains" and every first terms_version back, nothing logged',
    same(termVersionsOf(undone.out.body), termVersionsOf(offFeed)) && notCategories(undone.logged) === "", undone.logged.slice(0, 200));

  // ── Q ──
  section("Q. Read only");
  T.sql = [];
  const q = await asKey();
  const statements = T.sql.map((s) => String(s).trim().replace(/\s+/g, " "));
  const selects = statements.filter((s) => /^SELECT\b/i.test(s));
  check("one read: BEGIN READ ONLY, SET LOCAL statement_timeout, four SELECTs (the flip setting, client_targeting, lead_categories, then the geo lookup), COMMIT",
    q.status === 200 && statements.length === 7 && /^BEGIN READ ONLY\b/i.test(statements[0]) && /^SET LOCAL statement_timeout\b/i.test(statements[1]) &&
      selects.length === 4 && /^SELECT value FROM enrich_settings WHERE key = \$1$/.test(selects[0]) && /FROM client_targeting t\b/.test(selects[1]) &&
      /FROM lead_categories lc\b/.test(selects[2]) && /geo_locations/.test(selects[3]) && statements[6] === "COMMIT",
    statements.map((s) => s.slice(0, 40)).join(" | "));
  check("the same four SELECTs for every client and place in the table, not one a place", selects.length === 4 && sent > 100, `${sent} places`);
  check("the terms come in the one SELECT of client_targeting (exclude_terms, include_terms), not a read of their own",
    selects.length === 4 && /\bexclude_terms\b/.test(selects[1]) && /\binclude_terms\b/.test(selects[1]) && [0, 2, 3].every((i) => !/_terms\b/.test(selects[i])));
  check("the stored categories in that same SELECT, through to_jsonb (a database without 168 reads none: not_parsed); the families in one read of lead_categories, " +
    "on_category_tab through to_jsonb too (before 168 no row is one), in the same READ ONLY snapshot",
    selects.length === 4 && selects[1].includes(`to_jsonb(t) -> 'target_categories' AS target_categories`) && !/target_categories/.test(selects[3]) &&
      selects[2] === `SELECT name, coalesce((to_jsonb(lc) ->> 'on_category_tab')::boolean, false) AS family FROM lead_categories lc ORDER BY name COLLATE "C"`,
    selects.slice(1, 3).map((s) => s.slice(0, 200)).join(" | "));
  check("no statement writes, and no session-level SET",
    !statements.some((s) => /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|TRUNCATE|CREATE|ALTER|DROP|GRANT|COPY|CALL)\b/i.test(s)) && statements.filter((s) => /^SET\b/i.test(s)).every((s) => /^SET LOCAL\b/i.test(s)));
  const routeSource = source("src/app/api/targeting/places/route.ts");
  check("the feed's and the route's source hold no write statement",
    ![feedSource, routeSource].some((s) => /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE)\b/i.test(s)));
  check("the route checks the key with intakeKeyStatus and PLACES_FEED_KEY before anything else",
    /export async function GET\(req: NextRequest\) \{\s*const key = intakeKeyStatus\(req\.headers\.get\("authorization"\), process\.env\.PLACES_FEED_KEY\);/.test(routeSource));

  // ── F ──
  section("F. A failed read");
  const p0 = T.pool;
  T.failOn = /geo_locations/;
  T.sql = [];
  const failed = await quietErrors(() => asKey());
  T.failOn = null;
  check("the lookup fails: 500, no-store, no detail; logged; rolled back",
    failed.out.status === 500 && same(failed.out.body, { error: "The places feed could not be read." }) && failed.out.headers["Cache-Control"] === "no-store" &&
      /targeting\/places/.test(failed.logged) && T.sql.includes("ROLLBACK"), JSON.stringify(failed.out));
  check("the connection is back in the pool, and the next read answers", p0.waitingCount === 0 && p0.idleCount === p0.totalCount && (await asKey()).status === 200,
    JSON.stringify([p0.totalCount, p0.idleCount, p0.waitingCount]));
  T.failOn = /enrich_settings/;
  T.sql = [];
  const settingFailed = await quietErrors(() => asKey());
  T.failOn = null;
  check("the flip setting's read fails: the same 500, rolled back, nothing read after it",
    settingFailed.out.status === 500 && same(settingFailed.out.body, failed.out.body) && T.sql.includes("ROLLBACK") && !T.sql.some((s) => /client_targeting/.test(String(s))),
    JSON.stringify(settingFailed.out));
  T.failOn = /lead_categories/;
  T.sql = [];
  const familiesFailed = await quietErrors(() => asKey());
  T.failOn = null;
  check("the families' read (lead_categories) fails: the same 500, rolled back, nothing read after it (no geo lookup), the connection back in the pool",
    familiesFailed.out.status === 500 && same(familiesFailed.out.body, failed.out.body) && T.sql.includes("ROLLBACK") &&
      !T.sql.some((s) => /geo_locations/.test(String(s))) && p0.waitingCount === 0 && p0.idleCount === p0.totalCount,
    JSON.stringify([familiesFailed.out, p0.totalCount, p0.idleCount]));
  const before = p0.totalCount;
  T.failOn = /geo_locations|^ROLLBACK/;
  const lost = await quietErrors(() => asKey());
  T.failOn = null;
  check("the rollback fails too: 500, and that connection is thrown away, not handed back", lost.out.status === 500 && p0.totalCount === before - 1,
    JSON.stringify([lost.out.status, before, p0.totalCount]));
  T.noConnection = true;
  const noConn = await quietErrors(() => asKey());
  T.noConnection = false;
  check("no connection at all: 500, no-store", noConn.out.status === 500 && noConn.out.headers["Cache-Control"] === "no-store" && same(noConn.out.body, failed.out.body));
  check("and the feed answers again after", (await asKey()).status === 200);

  // ── M ──
  section("M. The middleware");
  const mw = source("src/middleware.ts");
  const matcher = /"(\/\(\(\?![^"]+)"/.exec(mw)?.[1]?.replace(/\\\\/g, "\\");
  const re = new RegExp(`^${matcher}$`);
  check("the feed is outside the session middleware, its Bearer key its only auth", !re.test("/api/targeting/places") && /\|api\/targeting\/places\|/.test(mw), matcher);
  check("... with its comment line", /- api\/targeting\/places \(the GMaps Scraper app's read of every client's\s+\*\s+places, read only: Bearer PLACES_FEED_KEY only\)/.test(mw));
  check("... and nothing else came out: the pages and the other targeting routes stay under it",
    ["/api/clients/targeting", "/api/clients/location", "/api/targeting", "/clients", "/leads"].every((p) => re.test(p)));
  check("... and the other key routes are still outside", ["/api/costing", "/api/aiark/add/auto", "/api/sharing/push/auto", "/api/client-runs/auto/push"].every((p) => !re.test(p)));
  check("nothing reached the network", refused === 0, String(refused));
}

try {
  await main();
} catch (err) {
  check("the run finished", false, err?.stack ?? String(err));
} finally {
  await cleanup().catch((e) => check("cleanup", false, e.message));
  const left = await one(`SELECT count(*)::int AS n FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]).catch(() => ({ n: -1 }));
  check("nothing of the test's own is left (PFTEST_ rows)", left.n === 0, String(left.n));
  const leftCategories = await one(`SELECT count(*)::int AS n FROM lead_categories WHERE starts_with(name, $1)`, [CAT_PREFIX]).catch(() => ({ n: -1 }));
  check('nothing of the test\'s own is left in lead_categories ("PFTEST " names)', leftCategories.n === 0, String(leftCategories.n));
  if (settingSaved !== undefined) {
    await restoreSetting(settingSaved).catch((e) => check("the flip setting put back", false, e.message));
    const now = await readSettingRow().catch(() => "unreadable");
    check("the flip setting (enrich_settings.places_feed) is exactly as it was before the run", same(now, settingSaved),
      `${settingSaved === null ? "no row" : "a row"} before, ${now === null ? "no row" : "a row"} now`);
  }
  await T.pool?.end().catch(() => {});
  await pool.end().catch(() => {});
}
console.log(`\n${count.passed} passed, ${count.failed} failed`);
process.exit(count.failed ? 1 : 0);
