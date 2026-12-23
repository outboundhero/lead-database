// What scripts/test-company-sync.mjs and scripts/test-categorize-worker.mjs share
// (migration 172, the categorize worker's company sync): the local server guard
// (127.0.0.1 only), temporary databases of their own on that server, and the base
// build (schema.sql, the live fn_sync_companies as captured, 172 as the file is).
//
// The server's own databases are never changed: the admin connection, on the
// database DATABASE_URL names, only reads pg_database and creates and drops the
// temporary databases, all named <prefix><pid>_<ms>[_<suffix>]. Leftovers of a
// run that died, with the same prefix, are dropped first.

import pg from "pg";
import { readFileSync } from "node:fs";

/** md5(pg_get_functiondef) of the live fn_sync_companies(integer) that 172 was built against. */
export const LIVE_FN_MD5 = "ccd5463443f02e334d91edbb27f90442";
export const SCHEMA = new URL("./schema.sql", import.meta.url);
export const LIVE_FN = new URL("./live-fn-sync-companies.sql", import.meta.url);
export const FAKE_CLOCK = new URL("./fake-clock.mjs", import.meta.url);
export const MIGRATION_172 = new URL("../../../supabase/migrations/172_company_sync_incremental.sql", import.meta.url);
export const BACKOUT_172 = new URL("../../../supabase/backout/172_categorize_data_backout.sql", import.meta.url);

/**
 * DATABASE_URL, refused (exit 1) unless pg itself would connect to 127.0.0.1: a
 * postgres:// or postgresql:// URL whose host is 127.0.0.1, with no host, hostaddr
 * or port query parameter (pg takes host and port over the URL's own, libpq-based
 * tools take hostaddr, and urlFor() keeps the query), and the same host in
 * new pg.Client(...).host, which is what pg connects to (pg's parser reads some
 * strings differently from new URL(): leading blanks, or a tab or newline in the
 * host or after the scheme when the string also has a blank or a stray %; where
 * it reads no host, pg takes PGHOST). Constructing a pg.Client does not connect.
 */
export function localServerUrl() {
  const raw = process.env.DATABASE_URL;
  let host = null;
  let pgHost = null;
  let overrides = [];
  try {
    const u = raw ? new URL(raw) : null;
    host = u && ["postgres:", "postgresql:"].includes(u.protocol) ? u.hostname : null;
    overrides = u ? [...u.searchParams.keys()].filter((k) => ["host", "hostaddr", "port"].includes(k.toLowerCase())) : [];
    pgHost = raw ? new pg.Client({ connectionString: raw }).host : null;
  } catch {
    // new URL() threw (host stays null) or pg's own parser did (pgHost stays null)
  }
  if (host !== "127.0.0.1" || pgHost !== "127.0.0.1" || overrides.length > 0) {
    const why = overrides.length > 0 ? `its query sets ${overrides.join(", ")}` : host !== "127.0.0.1" ? `host: ${host ?? "none"}` : pgHost === null ? "pg cannot parse it" : "pg reads another host from it";
    console.error(`Refusing to run: DATABASE_URL must be a postgres:// or postgresql:// URL on the local test server 127.0.0.1, with no host, hostaddr or port query parameter (${why}).`);
    process.exit(1);
  }
  return raw;
}

/** The same server, user and password; another database. */
export function urlFor(serverUrl, database) {
  const u = new URL(serverUrl);
  u.pathname = `/${database}`;
  return u.toString();
}

/**
 * This run's temporary databases. stem is the run's own name (<prefix><pid>_<ms>);
 * create() and recreate() take it or stem + "_<suffix>"; dropAll() drops every one
 * this run made and returns the names still on the server with the run's stem.
 *
 * @param {string} prefix c22_test_<word>_
 */
export async function temporaryDatabases(prefix) {
  if (!/^c22_test_[a-z]+_$/.test(prefix)) throw new Error(`not a temporary-database prefix: ${prefix}`);
  const serverUrl = localServerUrl();
  const admin = new pg.Client({ connectionString: serverUrl });
  admin.on("error", () => {});
  await admin.connect();
  const ident = (name) => {
    if (!name.startsWith(prefix) || !/^[a-z0-9_]+$/.test(name)) throw new Error(`not a temporary database of this test: ${name}`);
    return admin.escapeIdentifier(name);
  };
  const drop = (name) => admin.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
  const { rows } = await admin.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY datname", [prefix]);
  for (const { datname } of rows) await drop(datname);
  const stem = `${prefix}${process.pid}_${Date.now()}`;
  const made = new Set();
  const create = async (name, template = null) => {
    if (name !== stem && !name.startsWith(`${stem}_`)) throw new Error(`not this run's database: ${name}`);
    made.add(name);
    await admin.query(`CREATE DATABASE ${ident(name)}${template ? ` TEMPLATE ${ident(template)}` : ""}`);
  };
  return {
    admin,
    stem,
    leftovers: rows.map((r) => r.datname),
    url: (name) => urlFor(serverUrl, name),
    create,
    async recreate(name, template = null) {
      await drop(name);
      await create(name, template);
    },
    async dropAll() {
      for (const name of [...made].reverse()) await drop(name).catch(() => {});
      const { rows: still } = await admin
        .query("SELECT datname FROM pg_database WHERE starts_with(datname, $1)", [stem])
        .catch(() => ({ rows: [{ datname: "(could not check)" }] }));
      await admin.end().catch(() => {});
      return still.map((r) => r.datname);
    },
  };
}

/**
 * A run's base, in an empty database: schema.sql, the live fn_sync_companies as
 * captured (its md5 checked), then 172 from supabase/migrations as the file is (its
 * own BEGIN / COMMIT and after-checks). Throws if anything is not as expected.
 *
 * @param {string} url the empty database
 */
export async function buildBase(url) {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {});
  await c.connect();
  try {
    const { rows: [roles] } = await c.query("SELECT count(*)::int AS n FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')");
    if (roles.n !== 3) throw new Error("the server has no anon / authenticated / service_role roles (172 revokes from them; the local stack has them, and these tests create no role)");
    await c.query(readFileSync(SCHEMA, "utf8"));
    await c.query(readFileSync(LIVE_FN, "utf8"));
    const { rows: [fn] } = await c.query("SELECT md5(pg_get_functiondef('public.fn_sync_companies(integer)'::regprocedure)) AS md5");
    if (fn.md5 !== LIVE_FN_MD5) throw new Error(`the captured fn_sync_companies loads with md5 ${fn.md5}, not ${LIVE_FN_MD5}`);
    await c.query(readFileSync(MIGRATION_172, "utf8"));
    const { rows: [st] } = await c.query("SELECT count(*)::int AS n FROM company_sync_state");
    if (st.n !== 1) throw new Error("172 left no company_sync_state row");
  } finally {
    await c.end().catch(() => {});
  }
}
