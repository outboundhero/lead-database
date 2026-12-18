#!/usr/bin/env node
// The owner's second NYC answer (2026-12-19: count a "New York" lead with no
// ZIP for Manhattan) for the rows stored before the code that places new ones
// so (zipPlace in scripts/lib/city-aliases.mjs). Three parts, each with a dry
// run, an apply in batches that writes an undo file first, and an undo:
//
//   leads     leads on New York City (5128581) in US NY, 'resolved', whose
//             city keys to "newyork" (fn_city_key: "New York", "New york",
//             "NEW YORK" ...) and whose ZIP is blank (NULL or spaces only:
//             left(btrim(postal_code), 5) is empty) move to Manhattan
//             (5125771). Only location_id changes (updated_at moves, by the
//             trigger): the city text, the codes and location_source stay, so
//             a client that refuses company-inferred places still refuses the
//             company-inferred ones. "New York City" written out, and "New
//             York" with another ZIP, stay on New York City.
//   cache     company_locations rows on New York City in US NY whose city
//             keys to "newyork" (the propagation cache) move to Manhattan:
//             the company inference copies a cached place to the company's
//             leads, which carry no ZIP.
//   registry  aiark_companies whose place_keys or hq_keys hold
//             'US|NY|newyorkcity' get the keys the code gives each stored
//             record now (companyPlaceKeys, companyHqKeys: a "New York, New
//             York" office is 'US|NY|manhattan'). Only a company whose keys
//             change by losing 'US|NY|newyorkcity' and gaining
//             'US|NY|manhattan' is written; any other difference is left alone
//             and counted.
//
// Every write is guarded by the row's state as the dry run read it (leads and
// cache: the whole condition again; registry: the old keys), takes its rows
// with FOR UPDATE SKIP LOCKED in key order, and is refused unless the batch
// writes exactly the rows it locked. --apply refuses unless --expect is the
// number the part would write now (the dry run's), and writes the ids or keys
// of each batch to the undo file (a new file, never overwritten) before the
// batch commits. --undo puts back only the rows the file lists that are still
// as the apply left them. Re-runnable: rows already done are no longer
// candidates. The dry run prints counts and shapes only, never a name.
//
// ORDER (CLAUDE.md "New York, the Bronx and accents"): migration 169 applied
// (each part's dry run and apply refuse without it: an NYC client must keep
// these leads), then the code deployed, then leads, cache, registry, each its
// own go. Rolling back: undo the registry, cache and leads parts from their
// files while 169 is still applied (an NYC client keeps the moved leads
// meanwhile), then 169's back-out; the undo needs 162 only, so it still runs
// if 169 went first. Undo the leads part before the 2026-12-17 backfill's undo
// (that one skips leads this one moved).
//
//   node --env-file=.env.local scripts/backfill-nyc-manhattan.mjs --part=leads --dry-run
//   node --env-file=.env.local scripts/backfill-nyc-manhattan.mjs --part=leads --apply --expect=<the dry run's count> --undo-file=<new file>
//   node --env-file=.env.local scripts/backfill-nyc-manhattan.mjs --part=leads --undo --undo-file=<that file>
//   (--part=cache and --part=registry alike; --batch=N: 2,000 rows a batch, 200 companies for the registry)

import pg from "pg";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CITY_ALIASES, MANHATTAN_ID } from "./lib/city-aliases.mjs";
import { loadGeo } from "./lib/aiark/geo.mjs";
import { companyHqKeys, companyPlaceKeys } from "./lib/aiark/company-filters.mjs";

export const NYC_ID = CITY_ALIASES.find((a) => a.country === "US" && a.state === "NY" && a.alias === "newyork").id;
export const PARTS = Object.freeze(["leads", "cache", "registry"]);
export const NYC_KEY = "US|NY|newyorkcity";
export const MANHATTAN_KEY = "US|NY|manhattan";
const BATCH = { leads: 2000, cache: 2000, registry: 200 };

/** A lead the leads part moves (on `on`: New York City to apply, Manhattan to undo), as SQL over leads under `a`. */
export const leadWhere = (a, on = NYC_ID) =>
  `${a}.location_id = ${Number(on)} AND ${a}.country_code = 'US' AND ${a}.state_code = 'NY' AND ${a}.location_status = 'resolved'
   AND public.fn_city_key(${a}.city) = 'newyork' AND coalesce(left(btrim(${a}.postal_code), 5), '') = ''`;

/** A company_locations row the cache part moves (on `on`), as SQL under `a`. */
export const cacheWhere = (a, on = NYC_ID) =>
  `${a}.geoname_id = ${Number(on)} AND ${a}.country_code = 'US' AND ${a}.state_code = 'NY' AND ${a}.granularity = 'city'
   AND public.fn_city_key(${a}.city) = 'newyork'`;

/** A lead its client can be sent: an email, not bounced or suppressed, valid, catch-all or not checked yet. */
const CONTACTABLE = `l.email IS NOT NULL AND l.email <> '' AND NOT coalesce(l.is_bounced, false) AND NOT coalesce(l.is_suppressed, false)
  AND (l.validation_status IN ('valid', 'catch_all') OR l.validation_status IS NULL)`;

const fmt = (n) => Number(n).toLocaleString("en-US");

/** One statement in a read-only transaction with its own timeout (SET LOCAL only: the pooler shares sessions). */
async function readOnly(pool, sql, params = [], timeout = "120s") {
  const c = await pool.connect();
  try {
    await c.query("BEGIN READ ONLY");
    await c.query(`SET LOCAL statement_timeout = '${timeout}'`);
    const r = await c.query(sql, params);
    await c.query("COMMIT");
    return r.rows;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * The checks a part makes first: 162 applied, New York in NY is New York City, the two places are the ones named,
 * and 169 applied (fn_entry_city_ids gives New York City's entry Manhattan, so an NYC client keeps what moves). An
 * undo (`undo`) skips 169's: it puts rows back on New York City, which an NYC entry takes with or without 169, so it
 * still runs when 169 was backed out first (the rollback's order is the undo first, while 169 is still applied).
 * @param {{ undo?: boolean }} [opts]
 * @returns {Promise<string[]>} why not, or [] when all hold
 */
export async function preconditions(pool, { undo = false } = {}) {
  const [r] = await readOnly(pool, `
    SELECT to_regprocedure('public.fn_city_key(text)') IS NOT NULL AND to_regprocedure('public.fn_city_ids(text,text,text)') IS NOT NULL AS has162,
           to_regprocedure('public.fn_entry_city_ids(text,text,text)') IS NOT NULL AND to_regclass('public.geo_city_parts') IS NOT NULL AS has169,
           (SELECT city FROM geo_locations WHERE geoname_id = $1) AS nyc, (SELECT city FROM geo_locations WHERE geoname_id = $2) AS manhattan`,
    [NYC_ID, MANHATTAN_ID]);
  const why = [];
  if (!r.has162) why.push("migration 162 (fn_city_key, fn_city_ids) is not applied");
  if (!undo && !r.has169) why.push("migration 169 (geo_city_parts, fn_entry_city_ids) is not applied: an NYC client would lose these leads; apply 169 first");
  if (r.nyc !== "New York City" || r.manhattan !== "Manhattan") why.push(`the geo reference does not hold New York City (${NYC_ID}) and Manhattan (${MANHATTAN_ID}) as named`);
  if (why.length) return why;
  const [g] = await readOnly(pool, `SELECT fn_city_ids('US', 'NY', 'New York')::text AS ny`);
  if (g.ny !== `{${NYC_ID}}`) why.push(`fn_city_ids('US', 'NY', 'New York') is ${g.ny}, not {${NYC_ID}}`);
  if (undo) return why;
  const [c] = await readOnly(pool, `SELECT $1::bigint = ANY(fn_entry_city_ids('US', 'NY', 'New York City')) AS covered`, [MANHATTAN_ID]);
  if (!c.covered) why.push("fn_entry_city_ids does not give an NYC entry Manhattan: 169 is not as this script knows it");
  return why;
}

// ── The undo file ───────────────────────────────────────────────────────────

/** A new undo file (refused when one is there): its header line, then each batch's line as it is taken. */
function undoWriter(path, header) {
  if (!path) throw new Error("--apply needs --undo-file=<a new file>");
  if (existsSync(path)) throw new Error(`the undo file ${path} exists already: give a new one (it is never overwritten)`);
  const fd = openSync(path, "wx");
  const line = (obj) => {
    writeSync(fd, `${JSON.stringify(obj)}\n`);
    fsyncSync(fd);
  };
  line({ undo: "nyc-manhattan", ...header, at: new Date().toISOString() });
  return { line, close: () => closeSync(fd) };
}

/** An undo file's header and its batches' lines. */
export function readUndo(path, part) {
  if (!path || !existsSync(path)) throw new Error(`--undo needs --undo-file=<the apply's file>; ${path ?? "none"} is not there`);
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const [head, ...rest] = lines;
  if (head?.undo !== "nyc-manhattan" || head.part !== part) throw new Error(`${path} is not an undo file of this script's ${part} part`);
  return { head, rest };
}

// ── leads and cache ─────────────────────────────────────────────────────────

/** What a dry run of the leads part reads: the leads that move, by shape, and what stays on New York City. */
export async function dryRunLeads(pool) {
  const moving = await readOnly(pool, `
    SELECT coalesce(l.location_source LIKE 'company-%', false) AS inferred,
           CASE WHEN l.city = 'New York' THEN 'New York' WHEN lower(btrim(l.city)) = 'new york' THEN 'other case or spaces' ELSE 'other punctuation' END AS text,
           CASE WHEN l.postal_code IS NULL THEN 'no ZIP' WHEN l.postal_code = '' THEN 'empty ZIP' ELSE 'spaces only' END AS zip,
           count(*)::int AS n, count(*) FILTER (WHERE ${CONTACTABLE})::int AS contactable
      FROM leads l WHERE ${leadWhere("l")}
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
  const staying = await readOnly(pool, `
    SELECT CASE WHEN public.fn_city_key(l.city) = 'newyorkcity' THEN 'written New York City'
                WHEN public.fn_city_key(l.city) = 'newyork' AND coalesce(left(btrim(l.postal_code), 5), '') <> '' THEN 'written New York, another ZIP'
                WHEN public.fn_city_key(l.city) = 'newyork' THEN 'written New York, not resolved in US NY'
                ELSE 'other text' END AS why,
           count(*)::int AS n
      FROM leads l WHERE l.location_id = $1 AND (${leadWhere("l")}) IS NOT TRUE
     GROUP BY 1 ORDER BY 1`, [NYC_ID]);
  const total = moving.reduce((s, r) => s + r.n, 0);
  return {
    total,
    inferred: moving.filter((r) => r.inferred).reduce((s, r) => s + r.n, 0),
    contactable: moving.reduce((s, r) => s + r.contactable, 0),
    shapes: moving,
    staying,
  };
}

/** What a dry run of the cache part reads: the rows that move, by source and text shape, and what stays. */
export async function dryRunCache(pool) {
  const moving = await readOnly(pool, `
    SELECT c.source, CASE WHEN c.city = 'New York' THEN 'New York' ELSE 'another spelling' END AS text, count(*)::int AS n
      FROM company_locations c WHERE ${cacheWhere("c")} GROUP BY 1, 2 ORDER BY 1, 2`);
  const staying = await readOnly(pool, `
    SELECT CASE WHEN public.fn_city_key(c.city) = 'newyorkcity' THEN 'written New York City' ELSE 'other text' END AS why, count(*)::int AS n
      FROM company_locations c WHERE c.geoname_id = $1 AND (${cacheWhere("c")}) IS NOT TRUE GROUP BY 1 ORDER BY 1`, [NYC_ID]);
  return { total: moving.reduce((s, r) => s + r.n, 0), shapes: moving, staying };
}

const TABLES = {
  leads: { table: "leads", key: "id", cast: "uuid", where: leadWhere },
  cache: { table: "company_locations", key: "company_key", cast: "text", where: cacheWhere },
};

/**
 * Moves the part's rows from `from` to `to` in batches (apply: New York City to Manhattan; undo: back), each batch
 * locking its rows (FOR UPDATE SKIP LOCKED, key order), writing exactly those and nothing else, or rolled back.
 * `onBatch` hears each batch's locked keys before it commits (the apply writes them to the undo file).
 */
async function moveRows(pool, part, keys, { from, to, batch, onBatch = null }) {
  const t = TABLES[part];
  const col = part === "leads" ? "location_id" : "geoname_id";
  let moved = 0;
  let skipped = 0;
  for (let i = 0; i < keys.length; i += batch) {
    const slice = keys.slice(i, i + batch);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL statement_timeout = '60s'");
      await c.query("SET LOCAL lock_timeout = '5s'");
      const { rows } = await c.query(
        `SELECT x.${t.key}::text AS k FROM ${t.table} x WHERE x.${t.key} = ANY($1::${t.cast}[]) AND ${t.where("x", from)} ORDER BY x.${t.key} FOR UPDATE SKIP LOCKED`,
        [slice]
      );
      const locked = rows.map((r) => r.k);
      if (locked.length) {
        onBatch?.(locked);
        const up = await c.query(
          `UPDATE ${t.table} x SET ${col} = $2 WHERE x.${t.key} = ANY($1::${t.cast}[]) AND ${t.where("x", from)} RETURNING x.${t.key}::text AS k`,
          [locked, to]
        );
        if (up.rowCount !== locked.length) throw new Error(`a batch would write ${up.rowCount} rows, not the ${locked.length} it locked: rolled back, stopped`);
      }
      await c.query("COMMIT");
      moved += locked.length;
      skipped += slice.length - locked.length;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw Object.assign(e, { moved, skipped });
    } finally {
      c.release();
    }
  }
  return { moved, skipped };
}

/** The keys the part would write now, in key order. */
async function candidates(pool, part) {
  const t = TABLES[part];
  const rows = await readOnly(pool, `SELECT x.${t.key}::text AS k FROM ${t.table} x WHERE ${t.where("x")} ORDER BY x.${t.key}`);
  return rows.map((r) => r.k);
}

/**
 * The leads or cache part's apply: refused unless `expect` is the number it would write now; the undo file is
 * written batch by batch before each commits.
 */
export async function applyRows(pool, part, { expect, undoFile, batch = BATCH[part] }) {
  const keys = await candidates(pool, part);
  if (!Number.isInteger(expect) || keys.length !== expect) {
    throw new Error(`refused: ${fmt(keys.length)} ${part === "leads" ? "leads" : "cache rows"} would move now, not --expect=${expect}; run --dry-run again`);
  }
  const undo = undoWriter(undoFile, { part, from: NYC_ID, to: MANHATTAN_ID, expect });
  try {
    const r = await moveRows(pool, part, keys, { from: NYC_ID, to: MANHATTAN_ID, batch, onBatch: (k) => undo.line({ keys: k }) });
    const left = (await candidates(pool, part)).length;
    return { ...r, listed: keys.length, left };
  } finally {
    undo.close();
  }
}

/** The leads or cache part's undo: the rows the file lists that are still as the apply left them, back on New York City. */
export async function undoRows(pool, part, { undoFile, batch = BATCH[part] }) {
  const { rest } = readUndo(undoFile, part);
  const keys = [...new Set(rest.flatMap((l) => l.keys ?? []))].sort();
  const r = await moveRows(pool, part, keys, { from: MANHATTAN_ID, to: NYC_ID, batch });
  return { ...r, listed: keys.length };
}

// ── registry ────────────────────────────────────────────────────────────────

const same = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
const diff = (a, b) => ({ gone: (a ?? []).filter((k) => !(b ?? []).includes(k)), added: (b ?? []).filter((k) => !(a ?? []).includes(k)) });

/**
 * Each registry company keyed 'US|NY|newyorkcity' (place_keys or hq_keys) with the keys the code gives its stored
 * record now, and what that is: "rekey" (only 'US|NY|newyorkcity' lost and/or 'US|NY|manhattan' gained), "same"
 * (nothing changes) or "other" (any other difference: left alone). hq_keys stays NULL when it is (filled later).
 */
export async function registryPlan(pool) {
  const rows = await readOnly(pool, `
    SELECT company_id, demo, place_keys, hq_keys, record FROM aiark_companies
     WHERE place_keys && ARRAY[$1]::text[] OR hq_keys && ARRAY[$1]::text[] ORDER BY company_id`, [NYC_KEY]);
  const geo = await loadGeo(pool);
  return rows.map((r) => {
    const place = companyPlaceKeys(r.record, geo);
    const hq = r.hq_keys == null ? null : companyHqKeys(r.record, geo);
    const changes = [diff(r.place_keys, place), diff(r.hq_keys ?? [], hq ?? [])];
    const allowed = changes.every((d) => d.gone.every((k) => k === NYC_KEY) && d.added.every((k) => k === MANHATTAN_KEY));
    const kind = same(r.place_keys, place) && same(r.hq_keys ?? [], hq ?? []) ? "same" : allowed ? "rekey" : "other";
    return { id: r.company_id, demo: r.demo, oldPlace: r.place_keys, oldHq: r.hq_keys, newPlace: place, newHq: hq, kind, changes };
  });
}

/** What a dry run of the registry part reads: counts only (keys are places, never a company). */
export async function dryRunRegistry(pool) {
  const plan = await registryPlan(pool);
  const n = (f) => plan.filter(f).length;
  const has = (keys, k) => (keys ?? []).includes(k);
  return {
    keyed: plan.length,
    demo: n((p) => p.demo),
    rekey: n((p) => p.kind === "rekey"),
    gainManhattan: n((p) => p.kind === "rekey" && has(p.newPlace, MANHATTAN_KEY) && !has(p.oldPlace, MANHATTAN_KEY)),
    keepNyc: n((p) => p.kind === "rekey" && has(p.newPlace, NYC_KEY)),
    loseNyc: n((p) => p.kind === "rekey" && !has(p.newPlace, NYC_KEY)),
    same: n((p) => p.kind === "same"),
    other: n((p) => p.kind === "other"),
    otherShapes: [...new Map(plan.filter((p) => p.kind === "other").map((p) => {
      const s = JSON.stringify(p.changes);
      return [s, s];
    })).values()].slice(0, 5),
  };
}

/** Writes registry rows' keys in batches, each guarded by the keys it expects there now; exactly those, or rolled back. */
async function writeKeys(pool, rows, { batch, onBatch = null }) {
  let moved = 0;
  let skipped = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const slice = rows.slice(i, i + batch);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL statement_timeout = '60s'");
      await c.query("SET LOCAL lock_timeout = '5s'");
      const { rows: lockedRows } = await c.query(
        `SELECT c.company_id FROM aiark_companies c
           JOIN jsonb_to_recordset($1::jsonb) AS x(id text, expect_place text[], expect_hq text[]) ON x.id = c.company_id
          WHERE c.place_keys = x.expect_place AND c.hq_keys IS NOT DISTINCT FROM x.expect_hq
          ORDER BY c.company_id FOR UPDATE OF c SKIP LOCKED`,
        [JSON.stringify(slice.map((r) => ({ id: r.id, expect_place: r.expectPlace, expect_hq: r.expectHq })))]
      );
      const locked = new Set(lockedRows.map((r) => r.company_id));
      const take = slice.filter((r) => locked.has(r.id));
      if (take.length) {
        onBatch?.(take);
        const up = await c.query(
          `UPDATE aiark_companies c SET place_keys = x.place, hq_keys = x.hq
             FROM jsonb_to_recordset($1::jsonb) AS x(id text, expect_place text[], expect_hq text[], place text[], hq text[])
            WHERE c.company_id = x.id AND c.place_keys = x.expect_place AND c.hq_keys IS NOT DISTINCT FROM x.expect_hq
            RETURNING c.company_id`,
          [JSON.stringify(take.map((r) => ({ id: r.id, expect_place: r.expectPlace, expect_hq: r.expectHq, place: r.place, hq: r.hq })))]
        );
        if (up.rowCount !== take.length) throw new Error(`a batch would write ${up.rowCount} companies, not the ${take.length} it locked: rolled back, stopped`);
      }
      await c.query("COMMIT");
      moved += take.length;
      skipped += slice.length - take.length;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw Object.assign(e, { moved, skipped });
    } finally {
      c.release();
    }
  }
  return { moved, skipped };
}

/** The registry part's apply: refused unless `expect` is the number of companies it would re-key now. */
export async function applyRegistry(pool, { expect, undoFile, batch = BATCH.registry }) {
  const plan = (await registryPlan(pool)).filter((p) => p.kind === "rekey");
  if (!Number.isInteger(expect) || plan.length !== expect) {
    throw new Error(`refused: ${fmt(plan.length)} companies would be re-keyed now, not --expect=${expect}; run --dry-run again`);
  }
  const undo = undoWriter(undoFile, { part: "registry", expect });
  try {
    const rows = plan.map((p) => ({ id: p.id, expectPlace: p.oldPlace, expectHq: p.oldHq, place: p.newPlace, hq: p.newHq }));
    const r = await writeKeys(pool, rows, {
      batch,
      onBatch: (take) => undo.line({ rows: take.map((t) => ({ id: t.id, old: { place: t.expectPlace, hq: t.expectHq }, new: { place: t.place, hq: t.hq } })) }),
    });
    const left = (await registryPlan(pool)).filter((p) => p.kind === "rekey").length;
    return { ...r, listed: rows.length, left };
  } finally {
    undo.close();
  }
}

/** The registry part's undo: each company the file lists whose keys are still the apply's, back to its old keys. */
export async function undoRegistry(pool, { undoFile, batch = BATCH.registry }) {
  const { rest } = readUndo(undoFile, "registry");
  const rows = rest.flatMap((l) => l.rows ?? []).map((r) => ({ id: r.id, expectPlace: r.new.place, expectHq: r.new.hq, place: r.old.place, hq: r.old.hq }));
  const r = await writeKeys(pool, rows, { batch });
  return { ...r, listed: rows.length };
}

// ── The command ─────────────────────────────────────────────────────────────

function printDry(part, d) {
  if (part === "leads") {
    console.log(`leads to move from New York City (${NYC_ID}) to Manhattan (${MANHATTAN_ID}): ${fmt(d.total)} (${fmt(d.total - d.inferred)} placed from their own text, ${fmt(d.inferred)} company-inferred; ${fmt(d.contactable)} contactable)`);
    for (const s of d.shapes) console.log(`  ${s.inferred ? "company-inferred" : "own text"} | city ${s.text === "New York" ? `"New York"` : s.text} | ${s.zip}: ${fmt(s.n)} (${fmt(s.contactable)} contactable)`);
    console.log("staying on New York City:");
    for (const s of d.staying) console.log(`  ${s.why}: ${fmt(s.n)}`);
  } else if (part === "cache") {
    console.log(`company_locations rows to move from New York City to Manhattan: ${fmt(d.total)}`);
    for (const s of d.shapes) console.log(`  source ${s.source} | city ${s.text === "New York" ? `"New York"` : s.text}: ${fmt(s.n)}`);
    console.log("staying on New York City:");
    for (const s of d.staying) console.log(`  ${s.why}: ${fmt(s.n)}`);
  } else {
    console.log(`registry companies keyed '${NYC_KEY}': ${fmt(d.keyed)} (${fmt(d.demo)} demo)`);
    console.log(`  to re-key: ${fmt(d.rekey)} (gain '${MANHATTAN_KEY}': ${fmt(d.gainManhattan)}; keep '${NYC_KEY}': ${fmt(d.keepNyc)}; lose it: ${fmt(d.loseNyc)})`);
    console.log(`  no change: ${fmt(d.same)}; other differences, left alone: ${fmt(d.other)}`);
    for (const s of d.otherShapes) console.log(`    other: ${s}`);
  }
  const n = part === "registry" ? d.rekey : d.total;
  console.log(`\n--apply needs --expect=${n} (and --undo-file=<a new file>)`);
}

async function main() {
  const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
  const part = arg("part");
  const apply = process.argv.includes("--apply");
  const undo = process.argv.includes("--undo");
  if (!PARTS.includes(part) || (apply && undo)) {
    console.error("usage: backfill-nyc-manhattan.mjs --part=leads|cache|registry [--dry-run | --apply --expect=N --undo-file=F | --undo --undo-file=F] [--batch=N]");
    process.exit(2);
  }
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  const batch = arg("batch") ? Math.max(1, Math.floor(Number(arg("batch")))) : BATCH[part];
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  pool.on("error", (e) => console.warn(`pool error (ignored): ${e.message}`));
  try {
    const why = await preconditions(pool, { undo });
    if (why.length) {
      console.error(`refused:\n${why.map((w) => `  - ${w}`).join("\n")}`);
      process.exitCode = 1;
      return;
    }
    if (apply) {
      const expect = arg("expect") == null ? NaN : Number(arg("expect"));
      const r = part === "registry" ? await applyRegistry(pool, { expect, undoFile: arg("undo-file"), batch }) : await applyRows(pool, part, { expect, undoFile: arg("undo-file"), batch });
      console.log(`${part}: ${fmt(r.moved)} written of ${fmt(r.listed)} listed; ${fmt(r.skipped)} skipped (locked by another writer or changed since: run --dry-run, then --apply again for them); ${fmt(r.left)} left to write. Undo file: ${arg("undo-file")}`);
    } else if (undo) {
      const r = part === "registry" ? await undoRegistry(pool, { undoFile: arg("undo-file"), batch }) : await undoRows(pool, part, { undoFile: arg("undo-file"), batch });
      console.log(`${part} undo: ${fmt(r.moved)} put back of ${fmt(r.listed)} the file lists; ${fmt(r.skipped)} left as they are (changed since, or locked: run --undo again)`);
    } else {
      const d = part === "leads" ? await dryRunLeads(pool) : part === "cache" ? await dryRunCache(pool) : await dryRunRegistry(pool);
      printDry(part, d);
    }
  } catch (e) {
    const done = e && typeof e === "object" && "moved" in e ? ` (${fmt(e.moved)} written before it stopped)` : "";
    console.error(`${part}: ${e instanceof Error ? e.message : e}${done}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
