#!/usr/bin/env node
// Migration 169 (New York City's parts: geo_city_parts, fn_entry_city_ids and
// the send gate through it; a placeholder number) on the shared LOCAL test
// database (127.0.0.1 only), until the shared database keeps 169 applied.
// Other sessions share the database and run main's tests, whose gate is
// 162's, so 169 is applied only for this branch's runs and backed out after,
// under the same lock (the nycb gate does it around every suite):
//
//   lockf -k <the local-db lock> sh -c 'node scripts/fixtures/migration-169.mjs apply &&
//     node scripts/test-client-location.mjs; node scripts/fixtures/migration-169.mjs back-out'
//
//   apply      169 as the file is (idempotent: a second run changes nothing)
//   back-out   the back-out in 169's own comment, in one transaction: 162's
//              fn_location_entry_condition (162_city_aliases_accents.sql, its
//              definition), then fn_entry_city_ids and geo_city_parts dropped;
//              it commits only when the gate is 162's again (md5) and the two
//              are gone. Nothing else is touched (162, 141, 163, 164, 166,
//              167 and 168 stay as they are), and nothing is done when 169 is
//              absent already.
//   status     applied, absent or partly there, and whose the gate is
//
// test-client-location H checks the same back-out on the file (rolled back
// there). Once 169 is on main, the local database keeps it like any other
// migration and this file can go (or stay for those checks).

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDatabaseUrl } from "./test-support.mjs";

export const M169 = new URL("../../supabase/migrations/169_city_parts.sql", import.meta.url);
const M162 = new URL("../../supabase/migrations/162_city_aliases_accents.sql", import.meta.url);
/** fn_location_entry_condition as 162 made it (production's live definition on 2026-12-19, and the local database's). */
export const ENTRY_162_MD5 = "369112f47e5c59f8b90a4daafaf4b24c";
/** fn_location_entry_condition as 169 makes it. */
export const ENTRY_169_MD5 = "a66143ebd2b30cbeb812be76634e52fe";

/** @param db anything with query(sql) -> { rows } */
export async function status169(db) {
  const { rows: [r] } = await db.query(
    `SELECT to_regclass('public.geo_city_parts') IS NOT NULL AS parts,
            to_regprocedure('public.fn_entry_city_ids(text,text,text)') IS NOT NULL AS entry_ids,
            md5(pg_get_functiondef('public.fn_location_entry_condition(jsonb,boolean)'::regprocedure)) AS gate`
  );
  return {
    applied: r.parts && r.entry_ids && r.gate === ENTRY_169_MD5,
    absent: !r.parts && !r.entry_ids && r.gate === ENTRY_162_MD5,
    gate162: r.gate === ENTRY_162_MD5,
    gate169: r.gate === ENTRY_169_MD5,
    objects: r,
  };
}

/** The back-out's statements, as 169's comment gives them: 162's gate (from 162's file), then the two drops. */
export function backOutStatements() {
  const def162 = /CREATE OR REPLACE FUNCTION public\.fn_location_entry_condition[\s\S]*?\n\$function\$;/.exec(readFileSync(M162, "utf8"))?.[0];
  const drops = readFileSync(M169, "utf8").split("\n").map((l) => /^--\s{3}(DROP \S.*;)$/.exec(l)?.[1]).filter(Boolean);
  if (!def162 || !/fn_city_ids\(v_country, UPPER\(v_state\), v_city\)/.test(def162) || drops.length !== 2 ||
      drops[0] !== "DROP FUNCTION IF EXISTS public.fn_entry_city_ids(text, text, text);" || drops[1] !== "DROP TABLE IF EXISTS geo_city_parts;") {
    throw new Error("169's back-out not found: 162's fn_location_entry_condition, or the two DROP lines in 169's comment");
  }
  return [def162, ...drops];
}

/** @param {pg.Client} client  outside a transaction: the file is one of its own */
export async function apply169(client) {
  try {
    await client.query(readFileSync(M169, "utf8"));
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {}); // the file's own transaction, left open by the error
    throw e;
  }
}

/** @param {pg.Client} client  outside a transaction: the back-out is one of its own */
export async function backOut169(client) {
  const statements = backOutStatements();
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    for (const s of statements) await client.query(s);
    const st = await status169(client);
    if (!st.absent) throw new Error(`the back-out did not leave 162's gate alone (${JSON.stringify(st.objects)}): rolled back`);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
  await client.query("NOTIFY pgrst, 'reload schema'");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2];
  if (!["apply", "back-out", "status"].includes(mode)) {
    console.error("usage: node scripts/fixtures/migration-169.mjs apply | back-out | status");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  const word = (s) => (s.applied ? "applied" : s.absent ? "absent" : "partly there");
  const whose = (s) => (s.gate169 ? "169's" : s.gate162 ? "162's" : "neither 162's nor 169's");
  try {
    const before = await status169(client);
    if (mode === "apply") await apply169(client);
    else if (mode === "back-out" && !before.absent) await backOut169(client);
    const after = await status169(client);
    console.log(`169 ${mode}: before ${word(before)}, now ${word(after)}; the gate is ${whose(after)}`);
    if ((mode === "apply" && !after.applied) || (mode === "back-out" && !after.absent) || (mode === "status" && !after.applied && !after.absent)) {
      console.log(JSON.stringify(after.objects));
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(`169 ${mode} failed: ${/** @type {any} */ (e)?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
