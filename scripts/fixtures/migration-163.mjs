#!/usr/bin/env node
// Migration 163 on the shared LOCAL test database (127.0.0.1 only), until 163
// is on main. 163 changes the send gate (fn_location_entry_condition folds
// accents and reads the city aliases), and main's tests compare main's code
// with that gate: test-aiark C4 there expects an accented entry to match
// nobody, as 066's gate does. Another session sharing the database runs main's
// tests, so a 163 left applied fails their runs for no fault of theirs. Apply
// it for this branch's runs and back it out after, under the same lock:
//
//   lockf -k <the local-db lock> sh -c 'node scripts/fixtures/migration-163.mjs apply &&
//     node scripts/test-client-location.mjs && ...; node scripts/fixtures/migration-163.mjs back-out'
//
//   apply      163 as the file is (idempotent: a second run changes nothing)
//   back-out   the back-out in 163's own comment, in one transaction: 066's
//              fn_location_entry_condition (066_location_targeting.sql, its
//              first definition), then fn_city_ids, fn_city_key and
//              geo_city_aliases dropped; it commits only when the gate is 066's
//              again (md5) and the three are gone. Nothing else is touched.
//   status     applied or not, and whether the gate is 066's
//
// test-client-location G checks the same back-out on the file (rolled back
// there). Once 163 is on main, the local database keeps it like any other
// migration and this file can go.

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDatabaseUrl } from "./test-support.mjs";

export const M163 = new URL("../../supabase/migrations/163_city_aliases_accents.sql", import.meta.url);
const M066 = new URL("../../supabase/migrations/066_location_targeting.sql", import.meta.url);
/** fn_location_entry_condition as 066 made it (and as production held it on 2026-12-16). */
export const ENTRY_066_MD5 = "6e535d130ba933deac1715fcb981a268";

/** @param db anything with query(sql) -> { rows } */
export async function status163(db) {
  const { rows: [r] } = await db.query(
    `SELECT to_regprocedure('public.fn_city_ids(text,text,text)') IS NOT NULL AS ids,
            to_regprocedure('public.fn_city_key(text)') IS NOT NULL AS key,
            to_regclass('public.geo_city_aliases') IS NOT NULL AS aliases,
            md5(pg_get_functiondef('public.fn_location_entry_condition(jsonb,boolean)'::regprocedure)) AS gate`
  );
  return { applied: r.ids && r.key && r.aliases, absent: !r.ids && !r.key && !r.aliases, gate066: r.gate === ENTRY_066_MD5, gate: r.gate };
}

/** The back-out's statements, as 163's comment gives them: 066's gate, then the three drops. */
export function backOutStatements() {
  const def066 = /CREATE OR REPLACE FUNCTION public\.fn_location_entry_condition[\s\S]*?\n\$fn\$;/.exec(readFileSync(M066, "utf8"))?.[0];
  const drops = readFileSync(M163, "utf8").split("\n").map((l) => /^--\s{3}(DROP \S.*;)$/.exec(l)?.[1]).filter(Boolean);
  if (!def066 || drops.length !== 3) throw new Error("163's back-out not found: 066's fn_location_entry_condition or the three DROP lines in 163's comment");
  return [def066, ...drops];
}

/** @param {pg.Client} client */
export async function apply163(client) {
  await client.query(readFileSync(M163, "utf8"));
}

/** @param {pg.Client} client */
export async function backOut163(client) {
  await client.query("BEGIN");
  try {
    for (const s of backOutStatements()) await client.query(s);
    const st = await status163(client);
    if (!st.absent || !st.gate066) throw new Error(`the back-out did not leave 066's gate alone (${JSON.stringify(st)}): rolled back`);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2];
  if (!["apply", "back-out", "status"].includes(mode)) {
    console.error("usage: node scripts/fixtures/migration-163.mjs apply | back-out | status");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  try {
    const before = await status163(client);
    if (mode === "apply") await apply163(client);
    else if (mode === "back-out" && !before.absent) await backOut163(client);
    const after = await status163(client);
    console.log(`163 ${mode}: before ${before.applied ? "applied" : before.absent ? "absent" : "partly there"}, now ${after.applied ? "applied" : after.absent ? "absent" : "partly there"}; the gate is ${after.gate066 ? "066's" : "not 066's"}`);
    if ((mode === "apply" && !after.applied) || (mode === "back-out" && (!after.absent || !after.gate066))) process.exitCode = 1;
  } finally {
    await client.end();
  }
}
