#!/usr/bin/env node
// Migration 171 (the held inbox at the same website in the same town: the
// index enrich_companies_site_town_general_idx) on the shared LOCAL test
// database (127.0.0.1 only). The local database does not keep 171, and other
// sessions share it and run main's tests, so test-companies.mjs (C3b) builds
// the index inside its run and leaves the database as it found it after, under
// the same lock (an index it built is dropped; one that was there is built
// again if a check dropped it):
//
//   lockf -k <the local-db lock> node scripts/fixtures/migration-171.mjs status
//
//   apply     171 as the file is: its one CREATE INDEX CONCURRENTLY, alone,
//             outside any transaction (a second run changes nothing; an INVALID
//             index is left as it is, as the file says)
//   drop      171's back-out: DROP INDEX CONCURRENTLY IF EXISTS
//   status    absent, built (valid and ready) or INVALID
//
// invalid171 leaves the index as a stopped build leaves it (INVALID), under
// 171's name, for the checks of the worker's index check and of the file's
// note on a build that was stopped.

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SITE_INBOX_INDEX } from "../lib/enrich/same-site-inboxes.mjs";
import { localDatabaseUrl } from "./test-support.mjs";

export const M171 = new URL("../../supabase/migrations/171_held_inbox_site_town_idx.sql", import.meta.url);

/**
 * The index as the catalogue has it. built: valid and ready (what the worker's check asks).
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 */
export async function status171(db) {
  const { rows: [r] } = await db.query(
    `SELECT i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i WHERE i.indexrelid = to_regclass($1::text)`,
    [`public.${SITE_INBOX_INDEX}`]
  );
  return { present: Boolean(r), built: r?.valid === true && r?.ready === true, valid: r?.valid ?? null, ready: r?.ready ?? null, def: r?.def ?? null };
}

/** 171 as the file is: one statement (its comments aside), CREATE INDEX CONCURRENTLY, run alone. */
export function migration171() {
  const sql = readFileSync(M171, "utf8");
  const body = sql.split("\n").filter((l) => !l.startsWith("--")).join("\n").trim();
  if (!body.startsWith(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${SITE_INBOX_INDEX}\n`) || body.indexOf(";") !== body.length - 1) {
    throw new Error("171 is not one CREATE INDEX CONCURRENTLY of the index the worker checks for");
  }
  return sql;
}

/** @param {{ query: (sql: string) => Promise<unknown> }} db  a pool or a client outside any transaction */
export async function apply171(db) {
  await db.query(migration171());
}

/** @param {{ query: (sql: string) => Promise<unknown> }} db  a pool or a client outside any transaction */
export async function drop171(db) {
  await db.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${SITE_INBOX_INDEX}`);
}

/**
 * The index under 171's name, left INVALID as a stopped build leaves it: a concurrent build that fails part way (a
 * division by zero on a row with a general email and a domain; the table must hold one). Returns the build's error.
 *
 * @param {{ query: (sql: string) => Promise<unknown> }} db  a pool or a client outside any transaction
 */
export async function invalid171(db) {
  try {
    await db.query(
      `CREATE INDEX CONCURRENTLY ${SITE_INBOX_INDEX} ON public.enrich_companies ((1 / (length(domain) - length(domain))))
        WHERE general_email IS NOT NULL`
    );
  } catch (e) {
    return /** @type {Error} */ (e);
  }
  return null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2];
  if (!["apply", "drop", "status"].includes(mode)) {
    console.error("usage: node scripts/fixtures/migration-171.mjs apply | drop | status");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  try {
    const word = (/** @type {{ present: boolean, built: boolean }} */ s) => (s.built ? "built" : s.present ? "INVALID" : "absent");
    const before = await status171(client);
    if (mode === "apply") await apply171(client);
    else if (mode === "drop") await drop171(client);
    const after = await status171(client);
    console.log(`171 ${mode}: before ${word(before)}, now ${word(after)}`);
    if ((mode === "apply" && !after.built) || (mode === "drop" && after.present)) process.exitCode = 1;
  } catch (e) {
    console.error(`171 ${mode} failed: ${/** @type {any} */ (e)?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
