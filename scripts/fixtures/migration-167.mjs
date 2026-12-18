#!/usr/bin/env node
// Migration 167 (C8: enrich_companies.found_by may say 'facebook'; a
// placeholder number) on the shared LOCAL test database (127.0.0.1 only),
// until 167 is on main. Other sessions share the database and run main's
// tests, so 167 is applied only for this branch's runs and backed out after,
// under the same lock:
//
//   lockf -k <the local-db lock> sh -c 'node scripts/fixtures/migration-167.mjs apply &&
//     node scripts/test-companies.mjs; node scripts/fixtures/migration-167.mjs back-out'
//
//   apply      167 as the file is (idempotent: a second run changes nothing;
//              from a check left not validated, by a cut-off VALIDATE of 167
//              or of its back-out, it completes 167)
//   back-out   the back-out in 167's own comment, its statements as written
//              there; it refuses while a company says found by facebook, and
//              ends with 125's check, validated (status absent). Nothing else
//              is touched.
//   status     applied, absent or partly there
//
// test-companies.mjs (E4) runs 167 through apply167 and reads status167, from
// the states a cut-off run leaves (each check not validated), and refuses the
// Facebook switch on the settings route while the check lacks 'facebook'.
// Once 167 is on main, the local database keeps it like any other migration;
// those checks keep using this file, so it stays (renamed with 167).

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDatabaseUrl } from "./test-support.mjs";

export const M167 = new URL("../../supabase/migrations/167_facebook_found_by.sql", import.meta.url);

/** The check as 125 made it and as 167 makes it (pg_get_constraintdef). */
export const CHECK_125 = "CHECK ((found_by = ANY (ARRAY['database'::text, 'aiark'::text, 'search_1'::text, 'search_2'::text, 'claygent_1'::text, 'claygent_2'::text])))";
export const CHECK_167 = "CHECK ((found_by = ANY (ARRAY['database'::text, 'aiark'::text, 'search_1'::text, 'search_2'::text, 'claygent_1'::text, 'claygent_2'::text, 'facebook'::text])))";

/** @param db anything with query(sql) -> { rows } */
export async function status167(db) {
  const { rows: [r] } = await db.query(
    `SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint
      WHERE conrelid = 'public.enrich_companies'::regclass AND conname = 'enrich_companies_found_by_check'`
  );
  return { applied: r?.def === CHECK_167 && r.convalidated === true, absent: r?.def === CHECK_125 && r.convalidated === true, def: r?.def ?? null, validated: r?.convalidated ?? null };
}

/** The back-out's statements, as 167's comment gives them (each line after "-- Back-out" that starts "--   "). */
export function backOutStatements() {
  const sql = readFileSync(M167, "utf8");
  const at = sql.indexOf("-- Back-out");
  const lines = sql.slice(at).split("\n").map((l) => /^--\s{3}(\S.*)$/.exec(l)?.[1]).filter(Boolean);
  if (at < 0 || lines.length !== 8 || lines[0] !== "BEGIN;" || lines[6] !== "COMMIT;") throw new Error("167's back-out not found: the eight lines after '-- Back-out' in its comment");
  return lines;
}

/** @param {pg.Client} client */
export async function apply167(client) {
  await client.query(readFileSync(M167, "utf8"));
}

/** @param {pg.Client} client */
export async function backOut167(client) {
  const lines = backOutStatements();
  try {
    await client.query(lines.slice(0, 7).join("\n")); // BEGIN ... COMMIT: refuses (and rolls back) while a company says facebook
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
  await client.query(lines.slice(7).join("\n")); // the VALIDATE, outside that transaction
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2];
  if (!["apply", "back-out", "status"].includes(mode)) {
    console.error("usage: node scripts/fixtures/migration-167.mjs apply | back-out | status");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  try {
    const before = await status167(client);
    if (mode === "apply") await apply167(client);
    else if (mode === "back-out" && !before.absent) await backOut167(client);
    const after = await status167(client);
    const word = (s) => (s.applied ? "applied" : s.absent ? "absent" : "partly there");
    console.log(`167 ${mode}: before ${word(before)}, now ${word(after)}`);
    if ((mode === "apply" && !after.applied) || (mode === "back-out" && !after.absent)) process.exitCode = 1;
  } catch (e) {
    console.error(`167 ${mode} failed: ${/** @type {any} */ (e)?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
