#!/usr/bin/env node
// Migration 166 (C10 step 2: what a clay_runs row is for, its size by that,
// the one-open rules, the counted records' index) on the shared LOCAL test
// database (127.0.0.1 only), until the shared database keeps 166 applied. Other
// sessions share the database and run main's tests, so 166 is applied only
// for this branch's runs and backed out after, under the same lock:
//
//   lockf -k <the local-db lock> sh -c 'node scripts/fixtures/migration-166.mjs apply &&
//     node scripts/test-clay.mjs; node scripts/fixtures/migration-166.mjs back-out'
//
//   apply      166 as the file is (idempotent: a second run changes nothing)
//   back-out   the back-out in 166's own comment, in one transaction; it
//              commits only when clay_runs and clay_client_records are as 158
//              left them (status absent). Nothing else is touched.
//   status     applied, absent or partly there
//
// test-clay M6 checks the same back-out on the file (rolled back there). Once
// 166 is on main, the local database keeps it like any other migration and
// this file can go.

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { localDatabaseUrl } from "./test-support.mjs";

export const M166 = new URL("../../supabase/migrations/166_clay_count_add.sql", import.meta.url);

/** The checks and indexes as 158 left them and as 166 makes them (pg_get_constraintdef; the shape below for an index). */
export const SHAPES_158 = Object.freeze({
  size: "CHECK (((size_requested >= 1) AND (size_requested <= 50000)))",
  oneOpen: "UNIQUE btree (client_tag, kind) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))",
});
export const SHAPES_166 = Object.freeze({
  column: "text NOT NULL DEFAULT 'pull'::text",
  purpose: "CHECK ((purpose = ANY (ARRAY['pull'::text, 'count'::text, 'add'::text])))",
  size: "CHECK (((size_requested >= 1) AND (size_requested <= 1000000)))",
  pullSize: "CHECK (((purpose <> 'pull'::text) OR (size_requested <= 50000)))",
  oneOpen: "UNIQUE btree (client_tag, kind) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text])) AND (purpose = ANY (ARRAY['pull'::text, 'count'::text])))",
  oneOpenAdd: "UNIQUE btree (client_tag, kind) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text])) AND (purpose = 'add'::text))",
  counted: "btree (client_tag, kind, demo, last_seen_at) WHERE ((outcome = 'counted'::text) AND (row_id IS NULL))",
});

/** An index's shape as 166 reads it: UNIQUE or not, its method, its columns and its WHERE (no schema in it). */
const SHAPE_SQL = (name) => `(
  SELECT CASE WHEN i.indisunique THEN 'UNIQUE ' ELSE '' END || am.amname || ' ('
         || (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ', ' ORDER BY k) FROM generate_series(1, i.indnkeyatts) k)
         || ') WHERE ' || coalesce(pg_get_expr(i.indpred, i.indrelid), 'true')
    FROM pg_index i JOIN pg_class ix ON ix.oid = i.indexrelid JOIN pg_am am ON am.oid = ix.relam
   WHERE i.indexrelid = to_regclass('public.${name}'))`;
const CHECK_SQL = (name) =>
  `(SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.clay_runs'::regclass AND conname = '${name}')`;

/**
 * What the database holds of 166 now: each object's definition (null when missing), and whether that is 166's
 * whole end state (applied) or 158's (absent).
 *
 * @param db anything with query(sql) -> { rows }
 */
export async function status166(db) {
  const { rows: [r] } = await db.query(
    `SELECT (SELECT format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
                    || ' DEFAULT ' || coalesce(pg_get_expr(d.adbin, d.adrelid), 'none')
               FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
              WHERE a.attrelid = 'public.clay_runs'::regclass AND a.attname = 'purpose' AND NOT a.attisdropped) AS column,
            ${CHECK_SQL("clay_runs_purpose_check")} AS purpose,
            ${CHECK_SQL("clay_runs_size_requested_check")} AS size,
            ${CHECK_SQL("clay_runs_pull_size_check")} AS pull_size,
            ${SHAPE_SQL("clay_runs_one_open")} AS one_open,
            ${SHAPE_SQL("clay_runs_one_open_add")} AS one_open_add,
            ${SHAPE_SQL("clay_client_records_counted_idx")} AS counted`
  );
  const S = SHAPES_166;
  const applied = r.column === S.column && r.purpose === S.purpose && r.size === S.size && r.pull_size === S.pullSize && r.one_open === S.oneOpen &&
    r.one_open_add === S.oneOpenAdd && r.counted === S.counted;
  const absent = r.column === null && r.purpose === null && r.pull_size === null && r.one_open_add === null && r.counted === null &&
    r.size === SHAPES_158.size && r.one_open === SHAPES_158.oneOpen;
  return { applied, absent, objects: r };
}

/**
 * The back-out as 166's comment gives it: the lines after "-- Back-out" that start "--   " (two more spaces for a
 * line that carries a statement on), each without its "--   ", in order. Run between BEGIN and COMMIT.
 */
export function backOutSql() {
  const lines = readFileSync(M166, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("-- Back-out"));
  if (at < 0) throw new Error("166's back-out not found: no line starting '-- Back-out' in its comment");
  const out = [];
  let i = at + 1;
  while (i < lines.length && !lines[i].startsWith("--   ")) i++;
  for (; i < lines.length && lines[i].startsWith("--   "); i++) out.push(lines[i].slice(5));
  const sql = out.join("\n");
  if (!/^SET LOCAL lock_timeout = '5s';/.test(sql) || !/DROP COLUMN IF EXISTS purpose;/.test(sql) || !/CREATE UNIQUE INDEX clay_runs_one_open /.test(sql)) {
    throw new Error("166's back-out in its comment is not the one this file knows");
  }
  return sql;
}

/** @param {pg.Client} client */
export async function apply166(client) {
  await client.query(readFileSync(M166, "utf8"));
}

/** @param {pg.Client} client  outside a transaction: the back-out is one of its own */
export async function backOut166(client) {
  await client.query("BEGIN");
  try {
    await client.query(backOutSql());
    const st = await status166(client);
    if (!st.absent) throw new Error(`the back-out did not leave clay_runs and clay_client_records as 158 left them (${JSON.stringify(st.objects)}): rolled back`);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2];
  if (!["apply", "back-out", "status"].includes(mode)) {
    console.error("usage: node scripts/fixtures/migration-166.mjs apply | back-out | status");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: localDatabaseUrl() });
  await client.connect();
  const word = (s) => (s.applied ? "applied" : s.absent ? "absent" : "partly there");
  try {
    const before = await status166(client);
    if (mode === "apply") await apply166(client);
    else if (mode === "back-out" && !before.absent) await backOut166(client);
    const after = await status166(client);
    console.log(`166 ${mode}: before ${word(before)}, now ${word(after)}`);
    if ((mode === "apply" && !after.applied) || (mode === "back-out" && !after.absent)) {
      console.log(JSON.stringify(after.objects));
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}
