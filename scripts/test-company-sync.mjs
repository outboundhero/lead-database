#!/usr/bin/env node
// Migration 172 (the categorize worker's company sync in short, resumable units,
// C22) against the live fn_sync_companies(integer), on made-up leads: the
// parity suite.
//
// LOCAL TEST SERVER ONLY (DATABASE_URL on 127.0.0.1), and it leaves the
// server's own databases alone: it creates a temporary database of its own
// (c22_test_sync_<pid>_<ms>; leftovers of a run that died, with that prefix,
// are dropped first), loads the minimal schema and the live function body as
// captured (scripts/fixtures/company-sync/; the body's md5 checked), applies
// 172 from supabase/migrations, works only there and drops it at the end. Run
// it under the shared local-database lock (about a minute):
//
//   lockf -k <the local-db lock> node --env-file=<local .env.local> scripts/test-company-sync.mjs
//
//   A. the live function, unbounded (the reference)
//   B. one range over the whole heap: exactly the live result
//   C. the rolling sweep, 7- and 40-block ranges, two passes
//   D. a propagation limit of 7 a call: leads_left reported, repeated calls finish it
//   E. new leads only, newest first: the name winner exactly the live one
//   F. new leads, then two sweep passes (the worker's order)
//   G. idempotent; a limit of 0 writes no lead
//   H. fn_propagate_companies
//   I. the clay hold: held leads seed nothing, held companies propagate nothing,
//      the rest equals the live function on the same data with the held leads blanked
//
// A-H run with no hold (NULL, NULL). Every scenario runs in a transaction that
// is rolled back, from the same starting data (40,000 made-up leads; N=<count>
// changes it).

import pg from "pg";
import { buildBase, temporaryDatabases } from "./fixtures/company-sync/db.mjs";
import { loadMadeUpLeads, madeUpLeads } from "./fixtures/company-sync/made-up-leads.mjs";

const t0 = Date.now();
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? " : " + String(detail).slice(0, 500) : ""}`);
};
const N = Number(process.env.N || 40000);

/** @type {pg.Client} */
let db;

const KEY = `lower(TRIM(company)) || '|' || lower(TRIM(COALESCE(city, ''))) || '|' || upper(TRIM(COALESCE(state, '')))`;
async function snapshot() {
  const co = (await db.query(`SELECT company_key AS k, name, city, state, domain, category, subcategory, additional_category, category_source,
                               (categorized_at IS NOT NULL) AS has_cat_at FROM companies`)).rows;
  const ld = (await db.query(`SELECT id::text AS id, category, subcategory, additional_category, category_source, category_confidence,
                               categorized_at::text AS cat_at FROM leads`)).rows;
  return { co: new Map(co.map((r) => [r.k, r])), ld: new Map(ld.map((r) => [r.id, r])) };
}
const nblocks = async () => Number((await db.query(`SELECT (pg_relation_size('leads') / 8192)::int AS n`)).rows[0].n);

async function scenario(name, fn) {
  await db.query("BEGIN");
  try { await fn(); return await snapshot(); } finally { await db.query("ROLLBACK"); }
}
async function sweepAll(blocks, limit, cycles = 2, hold = [null, null]) {
  const n = await nblocks(); const tot = { ins: 0, seed: 0, prop: 0, calls: 0 };
  for (let c = 0; c < cycles; c++)
    for (let b = 0; b < n; b += blocks) {
      for (;;) {
        const r = (await db.query(`SELECT * FROM fn_sync_companies_range($1, $2, $3, $4, $5)`, [b, b + blocks, limit, hold[0], hold[1]])).rows[0];
        tot.ins += r.companies_inserted; tot.seed += r.companies_seeded; tot.prop += r.leads_propagated; tot.calls++;
        if (r.leads_left === 0 || limit === 0) break;
      }
    }
  return tot;
}
async function newAll(batch, limit) {
  let below = ["infinity", "ffffffff-ffff-ffff-ffff-ffffffffffff"]; const tot = { ins: 0, seed: 0, prop: 0, units: 0 };
  for (;;) {
    const r = (await db.query(`SELECT batch_rows, next_at::text AS next_at, next_id::text AS next_id, companies_inserted, companies_seeded, leads_propagated, leads_left
                               FROM fn_sync_companies_new('-infinity', $1::timestamptz, $2::uuid, $3, $4, NULL, NULL)`, [below[0], below[1], batch, limit])).rows[0];
    tot.units++; tot.ins += r.companies_inserted; tot.seed += r.companies_seeded; tot.prop += r.leads_propagated;
    if (r.batch_rows < batch) break;
    below = [r.next_at, r.next_id];
  }
  return tot;
}

// Explanation data: per key, which blocks its leads are in and whether values disagree
async function keyFacts(blocks) {
  // per key: the units (block ranges) its leads fall in, its distinct name rows, its distinct seed tuples,
  // and whether the most recent categorized_at (NULLS LAST) is shared by leads that disagree (a tie: arbitrary in both).
  const rows = (await db.query(`
    SELECT ${KEY} AS k, ((ctid::text::point)[0]::int / $1) AS chunk, TRIM(company) AS name, city, state, domain, category, subcategory, additional_category,
           COALESCE(category_source, 'bison') AS src, categorized_at::text AS cat_at
    FROM leads WHERE company IS NOT NULL AND TRIM(company) <> ''`, [blocks])).rows;
  const f = new Map();
  for (const r of rows) {
    const x = f.get(r.k) ?? { chunks: new Set(), names: new Set(), cats: new Set(), top: null, topCats: new Set() };
    x.chunks.add(r.chunk); x.names.add(JSON.stringify([r.name, r.city, r.state, r.domain]));
    if (r.category != null) {
      const t = JSON.stringify([r.category, r.subcategory, r.additional_category, r.src]);
      x.cats.add(t);
      const at = r.cat_at ?? "";  // NULL sorts last: "" is below any timestamp text
      if (x.top === null || at > x.top) { x.top = at; x.topCats = new Set([t]); } else if (at === x.top) x.topCats.add(t);
    }
    f.set(r.k, x);
  }
  return f;
}
const coCols = ["name", "city", "state", "domain"], catCols = ["category", "subcategory", "additional_category", "category_source", "has_cat_at"];
const ldCols = ["category", "subcategory", "additional_category", "category_source", "category_confidence"];
function compare(label, live, other, facts, { exact = false, nameExact = false, catsAnyUnit = false } = {}) {
  const missing = [...live.co.keys()].filter((k) => !other.co.has(k)), extra = [...other.co.keys()].filter((k) => !live.co.has(k));
  check(`${label}: same company keys (${live.co.size})`, missing.length === 0 && extra.length === 0, `missing ${missing.slice(0, 3)} extra ${extra.slice(0, 3)}`);
  let nameDiff = 0, nameUnexpl = 0, catDiff = 0, catUnexpl = 0; const catDiffKeys = new Set();
  for (const [k, a] of live.co) {
    const b = other.co.get(k); if (!b) continue;
    const f = facts.get(k);
    if (coCols.some((c) => a[c] !== b[c])) { nameDiff++; if (exact || nameExact || !f || f.chunks.size < 2 || f.names.size < 2) nameUnexpl++; }
    if (catCols.some((c) => a[c] !== b[c])) {
      catDiff++; catDiffKeys.add(k);
      const tie = f && f.topCats.size > 1;                       // arbitrary in the live function too
      const split = f && f.cats.size > 1 && (catsAnyUnit || f.chunks.size > 1); // leads that disagree, in different units
      if (!(tie || (!exact && split))) catUnexpl++;
    }
  }
  check(`${label}: name/city/state/domain differ for ${nameDiff} companies, none unexplained`, nameUnexpl === 0, `${nameUnexpl} unexplained`);
  check(`${label}: category columns differ for ${catDiff} companies, none unexplained`, catUnexpl === 0, `${catUnexpl} unexplained`);
  let ldDiff = 0;
  const keyOf = new Map(); // lead id -> key (only needed for diffs)
  for (const [id, a] of live.ld) {
    const b = other.ld.get(id);
    const same = ldCols.every((c) => a[c] === b[c]) && ((a.cat_at === null) === (b.cat_at === null));
    if (!same) { ldDiff++; keyOf.set(id, null); }
  }
  return { nameDiff, catDiff, ldDiff, catDiffKeys, ldIds: [...keyOf.keys()] };
}
async function leadDiffsExplained(label, res) {
  if (!res.ldIds.length) { check(`${label}: every lead identical to the live result`, true); return; }
  const rows = (await db.query(`SELECT id::text AS id, ${KEY} AS k FROM leads WHERE id = ANY($1::uuid[])`, [res.ldIds])).rows;
  const unexpl = rows.filter((r) => !res.catDiffKeys.has(r.k));
  check(`${label}: ${res.ldIds.length} leads differ, all under a company whose category differs`, unexpl.length === 0, `${unexpl.length} unexplained, e.g. ${JSON.stringify(unexpl.slice(0, 2))}`);
}

async function parity() {
  await loadMadeUpLeads(db, madeUpLeads(N));
  const n = await nblocks();
  console.log(`made-up leads: ${N} in ${n} heap blocks; companies before: ${(await db.query("SELECT count(*)::int n FROM companies")).rows[0].n}`);

  console.log("\nA. the live function, unbounded (the reference)");
  let liveTot;
  const live = await scenario("live", async () => { liveTot = (await db.query("SELECT * FROM fn_sync_companies(NULL)")).rows[0]; });
  console.log(`   live: ${JSON.stringify(liveTot)}`);
  const manualId = (await db.query(`SELECT id::text FROM leads WHERE category_source = 'manual'`)).rows[0].id;
  check("live: manual lead untouched", live.ld.get(manualId).category === "Manual Cat");

  console.log("\nB. one range covering the whole heap: must equal the live function exactly");
  const one = await scenario("one", async () => { await sweepAll(n + 1, 1e9, 1); });
  const resOne = compare("B", live, one, await keyFacts(n + 1), { exact: true });
  await leadDiffsExplained("B", resOne);

  for (const blocks of [7, 40]) {
    console.log(`\nC. rolling sweep, ${blocks}-block ranges, two passes, unlimited propagation`);
    let tot;
    const sw = await scenario("sweep", async () => { tot = await sweepAll(blocks, 1e9, 2); });
    console.log(`   sweep: ${JSON.stringify(tot)}`);
    const facts = await keyFacts(blocks);
    const res = compare(`C${blocks}`, live, sw, facts);
    await leadDiffsExplained(`C${blocks}`, res);
    check(`C${blocks}: manual lead untouched`, sw.ld.get(manualId).category === "Manual Cat");
  }

  console.log("\nD. propagation limit 7 per call: leads_left reported, repeated calls finish it");
  let totD;
  const lim = await scenario("limit", async () => { totD = await sweepAll(40, 7, 2); });
  const resD = compare("D", live, lim, await keyFacts(40));
  await leadDiffsExplained("D", resD);
  console.log(`   calls ${totD.calls}, propagated ${totD.prop}`);

  console.log("\nE. new leads only, newest first in batches of 500: name/city/state/domain exactly the live winner; categories differ only where leads disagree");
  let totE;
  const nw = await scenario("new", async () => { totE = await newAll(500, 1e9); });
  console.log(`   new: ${JSON.stringify(totE)}`);
  const factsE = await keyFacts(1e9); // chunking is by created_at here, so only "names differ" is tested exactly
  compare("E", live, nw, factsE, { nameExact: true, catsAnyUnit: true });

  console.log("\nF. new leads then two sweep passes (the worker's order)");
  const both = await scenario("both", async () => { await newAll(500, 1e9); await sweepAll(40, 1e9, 2); });
  const resF = compare("F", live, both, await keyFacts(40), { nameExact: true, catsAnyUnit: true });
  await leadDiffsExplained("F", resF);

  console.log("\nG. idempotent: a third pass changes nothing; limit 0 writes no lead");
  await db.query("BEGIN");
  try {
    await sweepAll(40, 1e9, 2);
    const again = await sweepAll(40, 1e9, 1);
    check("G: third pass inserts, seeds and propagates nothing", again.ins === 0 && again.seed === 0 && again.prop === 0, JSON.stringify(again));
    await db.query("ROLLBACK"); await db.query("BEGIN");
    const before = (await db.query("SELECT count(*)::int n FROM leads WHERE category IS NULL")).rows[0].n;
    const z = await sweepAll(40, 0, 1);
    const after = (await db.query("SELECT count(*)::int n FROM leads WHERE category IS NULL")).rows[0].n;
    check("G: limit 0 updates no lead (companies still inserted)", before === after && z.prop === 0 && z.ins > 0, `${before} -> ${after}, ${JSON.stringify(z)}`);
  } finally { await db.query("ROLLBACK"); }

  const LKEY = KEY.replaceAll("company", "l.company").replaceAll("city", "l.city").replaceAll("state", "l.state");
  console.log("\nH. fn_propagate_companies: a company categorized later reaches all its uncategorized leads");
  await db.query("BEGIN");
  try {
    await sweepAll(40, 1e9, 1);
    // The uncategorized company with the most uncategorized leads that one call may write (1000), the same one every run.
    const { rows: [co] } = await db.query(`SELECT c.id::text AS id, c.company_key FROM companies c
       JOIN leads l ON ${LKEY} = c.company_key AND l.category IS NULL
       WHERE c.category IS NULL
       GROUP BY c.id, c.company_key HAVING count(*) <= 1000
       ORDER BY count(*) DESC, c.company_key COLLATE "C" LIMIT 1`);
    await db.query(`UPDATE companies SET category = 'Roofing', category_source = 'keyword', categorized_at = now() WHERE id = $1`, [co.id]);
    const exp = (await db.query(`SELECT count(*)::int n FROM leads WHERE ${KEY} = $1 AND category IS NULL`, [co.company_key])).rows[0].n;
    const r = (await db.query(`SELECT * FROM fn_propagate_companies($1::uuid[], 1000, NULL, NULL)`, [[co.id]])).rows[0];
    const left = (await db.query(`SELECT count(*)::int n FROM leads WHERE ${KEY} = $1 AND category IS NULL`, [co.company_key])).rows[0].n;
    const src = (await db.query(`SELECT DISTINCT category_source, category_confidence FROM leads WHERE ${KEY} = $1 AND category = 'Roofing'`, [co.company_key])).rows;
    check(`H: ${exp} leads propagated, none left`, r.leads_propagated === exp && left === 0 && r.leads_left === 0, JSON.stringify({ r, exp, left }));
    check("H: source keyword, confidence 0.9", src.length === 1 && src[0].category_source === "keyword" && Math.abs(src[0].category_confidence - 0.9) < 1e-6, JSON.stringify(src));
  } finally { await db.query("ROLLBACK"); }

  console.log("\nI. clay hold [2026-08-01, 2026-09-01): held leads seed nothing, held companies propagate nothing; the rest equals the live function");
  const HF = "2026-08-01 00:00+00", HT = "2026-09-01 00:00+00";
  const HELD_L = `(category_source = 'clay' AND categorized_at >= '${HF}' AND categorized_at < '${HT}')`;
  // Some companies stamped 'clay' inside the window, as the Companies load does.
  const MARK_CO = `UPDATE companies SET category_source = 'clay', categorized_at = '2026-08-15 12:00+00' WHERE category IS NOT NULL AND (hashtext(company_key) % 4) = 0`;
  const heldLeadIds = new Set((await db.query(`SELECT id::text AS id FROM leads WHERE ${HELD_L}`)).rows.map((r) => r.id));
  let refFacts, heldCoKeys;
  const ref = await scenario("ref", async () => {
    await db.query(MARK_CO);
    heldCoKeys = new Set((await db.query(`SELECT company_key AS k FROM companies WHERE category_source = 'clay' AND categorized_at >= '${HF}' AND categorized_at < '${HT}'`)).rows.map((r) => r.k));
    await db.query(`UPDATE leads SET category = NULL, subcategory = NULL, additional_category = NULL, category_source = NULL, categorized_at = NULL WHERE ${HELD_L}`);
    refFacts = await keyFacts(n + 1);
    await db.query("SELECT * FROM fn_sync_companies(NULL)");
  });
  const origLeads = (await snapshot()).ld;
  let heldRun;
  const hold = await scenario("hold", async () => { await db.query(MARK_CO); heldRun = await sweepAll(n + 1, 1e9, 1, [HF, HT]); });
  console.log(`   ${heldLeadIds.size} held leads, ${heldCoKeys.size} held companies; hold run ${JSON.stringify(heldRun)}`);
  check(`I: some leads and companies are held (${heldLeadIds.size}, ${heldCoKeys.size})`, heldLeadIds.size > 50 && heldCoKeys.size > 50);
  const resI = compare("I", ref, hold, refFacts, { exact: true });
  let iHeldChanged = 0, iUnderHeld = 0, iUnderHeldChanged = 0, iOtherDiff = 0;
  const keyOfLead = new Map((await db.query(`SELECT id::text AS id, ${KEY} AS k FROM leads`)).rows.map((r) => [r.id, r.k]));
  for (const [id, h] of hold.ld) {
    const o = origLeads.get(id), r = ref.ld.get(id);
    const same = (a, b) => ldCols.every((c) => a[c] === b[c]);
    if (heldLeadIds.has(id)) { if (!same(h, o) || h.cat_at !== o.cat_at) iHeldChanged++; continue; }
    if (o.category === null && heldCoKeys.has(keyOfLead.get(id))) { iUnderHeld++; if (!same(h, o)) iUnderHeldChanged++; continue; }
    if (!same(h, r) && !resI.catDiffKeys.has(keyOfLead.get(id))) iOtherDiff++;
  }
  check("I: every held lead keeps its own category, untouched", iHeldChanged === 0, iHeldChanged);
  check(`I: no uncategorized lead under a held company is propagated (${iUnderHeld} such leads)`, iUnderHeld > 0 && iUnderHeldChanged === 0, `${iUnderHeldChanged} changed`);
  check("I: every other lead equals the live function on the same data with held leads blanked", iOtherDiff === 0, iOtherDiff);
  const seededFromHeld = await (async () => {
    await db.query("BEGIN");
    try {
      await db.query(MARK_CO); await sweepAll(n + 1, 1e9, 1, [HF, HT]);
      return (await db.query(`SELECT count(*)::int AS n FROM companies c WHERE c.categorized_at > now() - interval '1 hour' AND c.category IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM leads l WHERE ${LKEY} = c.company_key
                        AND l.category IS NOT DISTINCT FROM c.category AND NOT COALESCE(l.category_source = 'clay' AND l.categorized_at >= '${HF}' AND l.categorized_at < '${HT}', false))`)).rows[0].n;
    } finally { await db.query("ROLLBACK"); }
  })();
  check("I: no company is seeded with a category that only held leads carry", seededFromHeld === 0, seededFromHeld);
  await db.query("BEGIN");
  try {
    await db.query(MARK_CO);
    const { rows: [hc] } = await db.query(`SELECT c.id::text AS id, c.company_key FROM companies c WHERE c.category_source = 'clay' AND c.categorized_at >= '${HF}' AND c.categorized_at < '${HT}'
       AND EXISTS (SELECT 1 FROM leads l WHERE ${LKEY} = c.company_key AND l.category IS NULL) LIMIT 1`);
    const a = (await db.query(`SELECT * FROM fn_propagate_companies($1::uuid[], 1000, $2, $3)`, [[hc.id], HF, HT])).rows[0];
    const b = (await db.query(`SELECT * FROM fn_propagate_companies($1::uuid[], 1000, NULL, NULL)`, [[hc.id]])).rows[0];
    check("I: fn_propagate_companies skips a held company, and propagates it with the hold off", a.leads_propagated === 0 && a.leads_left === 0 && b.leads_propagated > 0, JSON.stringify({ a, b }));
    // hold_to NULL means now(): a 'clay' category stamped just now is held; one stamped after an explicit hold_to is not.
    const { rows: [nl] } = await db.query(`SELECT l.id::text AS id, ${LKEY} AS k FROM leads l
       WHERE l.category IS NULL AND l.company IS NOT NULL AND TRIM(l.company) <> '' AND NOT EXISTS (SELECT 1 FROM companies c WHERE c.company_key = ${LKEY}) LIMIT 1`);
    await db.query(`UPDATE leads SET category = 'Roofing', category_source = 'clay', categorized_at = now() - interval '1 minute' WHERE id = $1`, [nl.id]);
    const blk = (await db.query(`SELECT (ctid::text::point)[0]::int AS b FROM leads WHERE id = $1`, [nl.id])).rows[0].b;
    await db.query(`SAVEPOINT s1`);
    await db.query(`SELECT * FROM fn_sync_companies_range($1, $2, 0, now() - interval '1 day', NULL)`, [blk, blk + 1]);
    const c1 = (await db.query(`SELECT category FROM companies WHERE company_key = $1`, [nl.k])).rows[0];
    await db.query(`ROLLBACK TO SAVEPOINT s1`);
    await db.query(`SELECT * FROM fn_sync_companies_range($1, $2, 0, now() - interval '1 day', now() - interval '2 minutes')`, [blk, blk + 1]);
    const c2 = (await db.query(`SELECT category, category_source FROM companies WHERE company_key = $1`, [nl.k])).rows[0];
    check("I: hold_to NULL = now(): a clay lead stamped a minute ago seeds nothing; with hold_to before its stamp it seeds", c1 && c1.category === null && c2?.category === "Roofing" && c2.category_source === "clay", JSON.stringify({ c1, c2 }));
  } finally { await db.query("ROLLBACK"); }
}

// ── The run: a temporary database of its own, dropped at the end ──
const dbs = await temporaryDatabases("c22_test_sync_");
if (dbs.leftovers.length) console.log(`(dropped ${dbs.leftovers.length} leftover temporary database(s) of an earlier run: ${dbs.leftovers.join(", ")})`);
let crashed = null;
const stopOnSignal = (sig) => {
  console.log(`\n${sig}: dropping the temporary database and stopping`);
  db?.end().catch(() => {});
  dbs.dropAll().finally(() => process.exit(1));
};
process.once("SIGINT", stopOnSignal);
process.once("SIGTERM", stopOnSignal);
try {
  await dbs.create(dbs.stem);
  await buildBase(dbs.url(dbs.stem));
  console.log(`temporary database ${dbs.stem}: schema, the live fn_sync_companies (md5 checked), 172 applied`);
  db = new pg.Client({ connectionString: dbs.url(dbs.stem) });
  db.on("error", () => {});
  await db.connect();
  await parity();
} catch (err) {
  crashed = err;
  check(`the suite stopped early: ${err?.stack ?? err}`, false);
} finally {
  await db?.end().catch(() => {});
  const still = await dbs.dropAll();
  if (still.length) check(`the temporary database is dropped (${still.join(", ")} still there)`, false);
  else console.log(`\n(temporary database ${dbs.stem} dropped)`);
}

console.log(`\n${pass} passed, ${fail} failed${crashed ? " (stopped early)" : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(fail ? 1 : 0);
