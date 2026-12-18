#!/usr/bin/env node
// Migration 168 (G4: client_targeting.target_categories, the onboarding
// categories the places feed sends, and lead_categories' "Category:" tab
// marker) on the shared LOCAL test database (127.0.0.1 only), until the
// shared database keeps 168 applied. Other sessions share the database and
// run main's tests, so 168 is applied only for this branch's runs and backed
// out after, under the same lock (the g4 gate does it around every suite):
//
//   lockf -k <the local-db lock> sh -c 'node scripts/fixtures/migration-168.mjs apply &&
//     node scripts/test-places-feed.mjs; node scripts/fixtures/migration-168.mjs back-out'
//
//   apply      168 as the file is (idempotent: a second run changes nothing
//              and takes no lock beyond a read's)
//   back-out   the back-out in 168's own comment, in one transaction; it
//              commits only when none of 168's objects is left (status
//              absent). Nothing else is touched, and nothing is done when 168
//              is absent already.
//   status     applied, absent or partly there, read from the catalogue
//              (exit 1 when partly there, with what is there)
//
// The local database never had 148, so 168's end check only notes there that
// anon and authenticated can use client_targeting (on production it refuses).
// Each apply and back-out leaves three dropped columns in the catalogue, which
// PostgreSQL counts against a table's 1,600 (one on client_targeting, two on
// lead_categories): hundreds of cycles are fine, not thousands.
// test-target-categories.mjs reads 168's body, its back-out and status168 from
// this file. Once 168 is on main, the local database keeps it like any other
// migration; those checks keep using this file, so it stays.

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDatabaseUrl } from "./test-support.mjs";

export const M168 = new URL("../../supabase/migrations/168_target_categories.sql", import.meta.url);

/**
 * 168's objects as the catalogue gives them once it is applied: each column's type, NOT NULL and default, the check
 * (pg_get_constraintdef, which ends in " NOT VALID" when it is not validated) and the index's shape.
 */
export const SHAPES_168 = Object.freeze({
  targetCategories: "jsonb DEFAULT none",
  check:
    "CHECK (((target_categories IS NULL) OR (((jsonb_typeof(target_categories) = 'object'::text) AND ((target_categories ->> 'status'::text) = ANY (ARRAY['ok'::text, 'no_answer'::text, 'pending'::text])) AND (jsonb_typeof((target_categories -> 'categories'::text)) = 'array'::text)) IS TRUE)))",
  onCategoryTab: "boolean NOT NULL DEFAULT false",
  categoryTabReadAt: "timestamp with time zone DEFAULT none",
  index: "UNIQUE btree (lower(name)) WHERE on_category_tab",
});

/** A column as 168's end check reads it: its type, NOT NULL and default ("none" for none); null when missing. */
const COLUMN_SQL = (table, column) => `(
  SELECT format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
         || ' DEFAULT ' || coalesce(pg_get_expr(d.adbin, d.adrelid), 'none')
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = to_regclass('public.${table}') AND a.attname = '${column}' AND NOT a.attisdropped)`;

/**
 * The index's shape as 168's end check reads it: UNIQUE or not, its method, its columns and its WHERE (no schema in
 * it), and what is wrong besides: on another table, or not valid.
 */
const INDEX_SQL = `(
  SELECT CASE WHEN i.indisunique THEN 'UNIQUE ' ELSE '' END || am.amname || ' ('
         || (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ', ' ORDER BY k) FROM generate_series(1, i.indnkeyatts) k)
         || ') WHERE ' || coalesce(pg_get_expr(i.indpred, i.indrelid), 'true')
         || CASE WHEN i.indrelid = to_regclass('public.lead_categories') THEN '' ELSE ' ON ' || i.indrelid::regclass::text END
         || CASE WHEN i.indisvalid THEN '' ELSE ' NOT VALID' END
    FROM pg_index i JOIN pg_class ix ON ix.oid = i.indexrelid JOIN pg_am am ON am.oid = ix.relam
   WHERE i.indexrelid = to_regclass('public.lead_categories_category_tab_lower_key'))`;

/**
 * What the database holds of 168 now: each object (null when missing), and whether that is 168's whole end state
 * (applied) or none of it (absent).
 *
 * @param db anything with query(sql) -> { rows }
 */
export async function status168(db) {
  const { rows: [r] } = await db.query(
    `SELECT ${COLUMN_SQL("client_targeting", "target_categories")} AS target_categories,
            (SELECT pg_get_constraintdef(oid) FROM pg_constraint
              WHERE conrelid = to_regclass('public.client_targeting') AND conname = 'client_targeting_target_categories_check'
                AND contype = 'c') AS check,
            ${COLUMN_SQL("lead_categories", "on_category_tab")} AS on_category_tab,
            ${COLUMN_SQL("lead_categories", "category_tab_read_at")} AS category_tab_read_at,
            ${INDEX_SQL} AS index`
  );
  const S = SHAPES_168;
  const applied = r.target_categories === S.targetCategories && r.check === S.check && r.on_category_tab === S.onCategoryTab &&
    r.category_tab_read_at === S.categoryTabReadAt && r.index === S.index;
  const absent = r.target_categories === null && r.check === null && r.on_category_tab === null && r.category_tab_read_at === null &&
    r.index === null;
  return { applied, absent, objects: r };
}

/** 168 without its own BEGIN, COMMIT and NOTIFY, to run inside a transaction of the caller's (a test's, rolled back). */
export function migrationBody() {
  let m = readFileSync(M168, "utf8");
  for (const line of ["BEGIN;", "COMMIT;", "NOTIFY pgrst, 'reload schema';"]) {
    const re = new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "gm");
    if ((m.match(re) ?? []).length !== 1) throw new Error(`168 should hold the line "${line}" once`);
    m = m.replace(re, "");
  }
  return m;
}

/**
 * The back-out as 168's comment gives it: the lines after "-- Back-out" that start "--   ", each without its "--   ".
 * They are BEGIN;, the statements, COMMIT; and the NOTIFY; this returns the statements only, to run between a BEGIN and
 * a COMMIT (or a ROLLBACK) of the caller's.
 */
export function backOutStatements() {
  const lines = readFileSync(M168, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("-- Back-out"));
  const out = [];
  let i = at + 1;
  while (at >= 0 && i < lines.length && !lines[i].startsWith("--   ")) i++;
  for (; at >= 0 && i < lines.length && lines[i].startsWith("--   "); i++) out.push(lines[i].slice(5));
  const statements = out.slice(1, -2);
  const drops = [
    /^ALTER TABLE client_targeting DROP CONSTRAINT IF EXISTS client_targeting_target_categories_check;$/,
    /^ALTER TABLE client_targeting DROP COLUMN IF EXISTS target_categories;$/,
    /^DROP INDEX IF EXISTS lead_categories_category_tab_lower_key;$/,
    /^ALTER TABLE lead_categories DROP COLUMN IF EXISTS category_tab_read_at;$/,
    /^ALTER TABLE lead_categories DROP COLUMN IF EXISTS on_category_tab;$/,
  ];
  if (out[0] !== "BEGIN;" || out.at(-2) !== "COMMIT;" || out.at(-1) !== "NOTIFY pgrst, 'reload schema';" || statements.length !== 6 ||
      statements[0] !== "SET LOCAL lock_timeout = '5s';" || !drops.every((re) => statements.filter((s) => re.test(s)).length === 1)) {
    throw new Error("168's back-out in its comment is not the one this file knows: BEGIN;, the lock wait, the five drops, COMMIT; and the NOTIFY");
  }
  return statements;
}

/** @param {pg.Client} client  outside a transaction: the file is one of its own */
export async function apply168(client) {
  try {
    await client.query(readFileSync(M168, "utf8"));
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {}); // the file's own transaction, left open by the error
    throw e;
  }
}

/** @param {pg.Client} client  outside a transaction: the back-out is one of its own */
export async function backOut168(client) {
  const statements = backOutStatements();
  await client.query("BEGIN");
  try {
    for (const s of statements) await client.query(s);
    const st = await status168(client);
    if (!st.absent) throw new Error(`the back-out left some of 168 (${JSON.stringify(st.objects)}): rolled back`);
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
    console.error("usage: node scripts/fixtures/migration-168.mjs apply | back-out | status");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  const word = (s) => (s.applied ? "applied" : s.absent ? "absent" : "partly there");
  try {
    const before = await status168(client);
    if (mode === "apply") await apply168(client);
    else if (mode === "back-out" && !before.absent) await backOut168(client);
    const after = await status168(client);
    console.log(mode === "status" ? `168 status: ${word(after)}` : `168 ${mode}: before ${word(before)}, now ${word(after)}`);
    if ((mode === "apply" && !after.applied) || (mode === "back-out" && !after.absent) || (mode === "status" && !after.applied && !after.absent)) {
      console.log(JSON.stringify(after.objects));
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(`168 ${mode} failed: ${/** @type {any} */ (e)?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
