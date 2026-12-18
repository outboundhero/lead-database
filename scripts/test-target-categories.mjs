#!/usr/bin/env node
// The onboarding categories (migration 168, G4): the targeting sync's include
// pass (scripts/sync-client-targeting-from-sheet.mjs, with the rules of
// scripts/lib/target-categories.mjs) and client_targeting.target_categories.
// LOCAL DATABASE ONLY: made-up clients TCTEST_<part> with made-up rules and
// made-up lead_categories names "TCTEST ...", removed at the start and the end;
// it refuses to run while another session's TCTEST rows exist. 168 must be
// applied (the g4 gate applies it around each suite and backs it out after):
//
//   lockf -k <the local-db lock> sh -c 'node scripts/fixtures/migration-168.mjs apply &&
//     node scripts/test-target-categories.mjs; node scripts/fixtures/migration-168.mjs back-out'
//
// Nothing here reaches a network: fetch is the chat-completions stub of
// scripts/fixtures/chat-stub.mjs (each made-up client's categories answer is
// set per part), every other address is refused and counted, and every paid
// key is dropped, after the sync is imported too (it reads .env.local).
//
//   M. 168 in a transaction that is rolled back: the back-out takes exactly
//      its objects out, it applies, a second run changes nothing, its check's
//      refusals, one marked family per name in any case, the back-out again
//   S1. a real target with a non-answer exclusion (Pass B skipped such clients
//      before): ok, names in lead_categories' spelling, unknown names and names
//      on both sides out, code-unit order; a target-only change, so nothing
//      else moves (places, terms, include lists, updated_at, sheet_synced_at)
//      and sheet_raw's target moves on
//   S2. a target of N/A, blank or "Already Provided": no_answer, no AI call;
//      a real answer later is parsed
//   S3. a failed pass (HTTP 400, a client left out, a reply cut short): pending
//      over nothing, an ok list kept exactly, sheet_raw's target held back,
//      a full-path client's sheet_raw not held back; the next runs try again
//   S4. a locations-only edit: the full path, the categories not written
//   S5. a target-only edit: one categories call, no places or exclusion call,
//      the reply's exclude side never written, only the categories and
//      sheet_raw's target move
//   S6. an exclusion-only edit: the full path as before, the categories made
//      again with the new exclusion
//   S7. no categories-only or target-only write moves updated_at or
//      sheet_synced_at (checked in each part's rows)
//   H. a target that becomes a non-answer keeps its ok list (target-only and
//      full path)
//   S8. --categories-only (the backfill): every stale client once, only
//      target_categories written, clients with no rules row skipped and named,
//      a second run asks nothing; then an ordinary run parses no list again
//   R. --force and --client parse in full and never make a current list again;
//      --recompute-categories does, alone or with --categories-only; a
//      target-only change under --force or a job's tags takes the full path
//   X. a list another run wrote while this one waited on its reply is never
//      replaced (the compare-and-set), and a target-only change waits with it
//   T. lead_categories with no name: no categories are made, target-only
//      changes wait, the full path is as before
//   J. a job's snapshot holds every row the run writes (full, target-only,
//      categories-only), and its log every line
//   S9. the dry runs (ordinary and --categories-only): each client's path and
//      plan, no AI call, no write
//   W. before 168 (backed out in a transaction that is rolled back): one line
//      says so, nothing reads or writes the categories, a target-only change
//      is parsed in full as before
//   S10. nothing reached another address, and no call carried a key

import pg from "pg";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { installChatStub } from "./fixtures/chat-stub.mjs";
import { backOutStatements, migrationBody, status168 } from "./fixtures/migration-168.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
const count = checker();
const { check, section } = count;
const ai = installChatStub();
const { JOB, syncSheetClients } = await import("./sync-client-targeting-from-sheet.mjs");
dropPaidKeys(); // the script reads .env.local when imported

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const norm = (v) =>
  Array.isArray(v) ? v.map(norm) : v && typeof v === "object" && !(v instanceof Date) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v;
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

// ── The made-up data ────────────────────────────────────────────────────────

const PARTS = {
  S1: ["A"], S2: ["B1", "B2", "B3"], S3: ["C1", "C2", "C3", "C4"], S4: ["D"], S5: ["E"], S6: ["F"], H: ["H1", "H2"],
  S8: ["G1", "G2", "G3", "G4", "G5", "G6", "G7"], R: ["R1", "R2", "R3"], X: ["X1", "X2"], T: ["T1", "T2"], J: ["J1", "J2", "J3", "J4"],
  S9: ["V1", "V2", "V3", "V4", "V5"], W: ["W1", "W2"],
};
const TAGS = Object.values(PARTS).flat().map((s) => `TCTEST_${s}`); // G4 and V5 are sheet clients with no rules row
// Made-up lead_categories names; Zeta sorts before alpha in code-unit order. M's two only live inside its transaction.
const CATS = ["TCTEST Beta", "TCTEST Delta", "TCTEST Gamma", "TCTEST Zeta", "TCTEST alpha"];
const M_CATS = ["TCTEST M Family", "tctest m family"];
const M_TAG = "TCTEST_M";
const JOB_MARK = "TCTEST made-up job"; // the made-up job row's error text: how cleanup finds it
const PLACES = [{ country: "US", state: "IL", city: "Springfield" }];
const HERE = "Springfield, Illinois";
const THERE = "Decatur and Peoria, Illinois";
const DECATUR_PEORIA = [{ country: "US", state: "IL", city: "Decatur" }, { country: "US", state: "IL", city: "Peoria" }];
const OLD_AT = "2026-12-01T00:00:00.000Z";

/** A sheet row; its cells as the sync reads them (trimmed). */
const cellOf = (tag, target, { exclusion = "No bars", locations = HERE } = {}) => ({ tag, target, exclusion, locations });
const rawOf = (c) => ({ target: c.target, exclusion: c.exclusion, locations: c.locations });
/** A stored ok list made from this text, before this run. */
const okOf = (categories, text, exclusion = "No bars") => ({ status: "ok", categories, text, exclusion, at: OLD_AT, model: "gpt-6-luna" });

/**
 * A client's rules row as an earlier run left it: made-up places, terms and include lists (which the full write would
 * set empty), updated_at two days back and sheet_synced_at one day back, so any write to them shows.
 */
async function rules(tag, raw, cats = null) {
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, include_industries, include_keywords,
                                   exclude_industries, exclude_keywords, exclude_terms, include_terms, source, sheet_raw,
                                   sheet_synced_at, updated_at, target_categories)
     VALUES ($1, '{US}', $2::jsonb, '[]', '{xq tc kept industry}', '{xq tc kept keyword}', '{TCTEST Delta}', '{xq tc bar}',
             '{tctest delta,xq tc bar}', '{xq tc kept include}', 'sheet', $3::jsonb, now() - interval '1 day', now() - interval '2 days', $4::jsonb)`,
    [tag, JSON.stringify(PLACES), raw === null ? null : JSON.stringify(raw), cats === null ? null : JSON.stringify(cats)]
  );
}

/** A client's row: every other column (timestamps to the microsecond), its categories and its sheet_raw apart. */
const rowOf = (tag) =>
  one(
    `SELECT to_jsonb(t) - 'target_categories' - 'sheet_raw' AS rest, t.target_categories AS cats, t.target_categories::text AS cats_text,
            t.sheet_raw AS raw, t.updated_at::text AS updated, t.sheet_synced_at::text AS synced, t.include_locations AS places,
            t.exclude_industries, t.exclude_keywords, t.exclude_terms, t.include_terms, t.include_industries, t.include_keywords
       FROM client_targeting t WHERE client_tag = $1`,
    [tag]
  );
const rowsOf = async (tags) => Object.fromEntries(await Promise.all(tags.map(async (t) => [t, await rowOf(t)])));

/** What fn printed (console.log, warn and error), as one text. */
async function captured(fn) {
  const lines = [];
  const was = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    Object.assign(console, was);
  }
  return lines.join("\n");
}
/** The lines of out that hold any of the needles (for a failed check's detail). */
const pick = (out, ...needles) => out.split("\n").filter((l) => needles.some((n) => l.includes(n))).join(" / ");

/** One run of the sync over these sheet rows; what it printed, the calls it made and the clients each categories call asked. */
async function run(cells, opts = {}, db = pool) {
  const calls0 = { ...ai.calls };
  const asked0 = ai.categoriesAsked.length;
  const out = await captured(() => syncSheetClients(db, new Map(cells.map((c) => [c.tag, { ...c }])), opts));
  const calls = Object.fromEntries(Object.keys(calls0).map((k) => [k, ai.calls[k] - calls0[k]]));
  return { out, calls, asked: ai.categoriesAsked.slice(asked0) };
}
const noCalls = (r) => r.calls.location === 0 && r.calls.categories === 0 && r.calls.exclusion === 0;
const callsAre = (r, location, categories, exclusion) => r.calls.location === location && r.calls.categories === categories && r.calls.exclusion === exclusion;
const askedTags = (r) => r.asked.flat().map((b) => b.tag);
const isIso = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s);

/** The value an ok pass stores now: its fields, with at a fresh ISO time. */
const okNow = (r, categories, text, exclusion) =>
  r?.cats?.status === "ok" && same(r.cats.categories, categories) && r.cats.text === text && r.cats.exclusion === exclusion &&
  r.cats.model === "gpt-6-luna" && isIso(r.cats.at) && r.cats.at > OLD_AT && same(Object.keys(r.cats).sort(), ["at", "categories", "exclusion", "model", "status", "text"]);

// ── Setup and cleanup ───────────────────────────────────────────────────────

async function cleanup() {
  await pool.query(`DELETE FROM targeting_sync_jobs WHERE error = $1`, [JOB_MARK]);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = ANY($1::text[])`, [[...TAGS, M_TAG]]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM lead_categories WHERE name = ANY($1::text[])`, [[...CATS, ...M_CATS]]);
}

async function setup() {
  await pool.query(
    `INSERT INTO client_tags (tag, name, status, client_type) SELECT t, 'Categories test ' || t, 'Active', 'Non-Cleaning' FROM unnest($1::text[]) t`,
    [TAGS]
  );
  await pool.query(`INSERT INTO lead_categories (name) SELECT unnest($1::text[])`, [CATS]);
}

// ── M. Migration 168 ────────────────────────────────────────────────────────

const OBJECTS_SQL = `
  SELECT 'column' AS kind, a.attrelid::regclass::text || '.' || a.attname AS name,
         format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
           || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS def, a.attnum AS n
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid IN ('public.client_targeting'::regclass, 'public.lead_categories'::regclass) AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid), 0
    FROM pg_constraint WHERE conrelid IN ('public.client_targeting'::regclass, 'public.lead_categories'::regclass)
  UNION ALL
  SELECT 'index', indexrelid::regclass::text, pg_get_indexdef(indexrelid), 0
    FROM pg_index WHERE indrelid IN ('public.client_targeting'::regclass, 'public.lead_categories'::regclass)
  ORDER BY 1, 4, 2`;
const OWN_168 = ["client_targeting.target_categories", "client_targeting.client_targeting_target_categories_check",
  "lead_categories.on_category_tab", "lead_categories.category_tab_read_at", "lead_categories_category_tab_lower_key"];

async function partM() {
  section("M. Migration 168 in a transaction that is rolled back: the back-out, applied twice, its check");
  const c = await pool.connect();
  const notices = [];
  const onNotice = (n) => notices.push(n.message);
  c.on("notice", onNotice);
  const objects = async () => (await c.query(OBJECTS_SQL)).rows;
  let start = null;
  try {
    start = await status168(c);
    await c.query("BEGIN");
    const found = await objects();
    // What the two tables are without 168: as found here, less 168's own objects (none when it was not applied).
    const without168 = found.filter((o) => !OWN_168.includes(o.name)).map(({ kind, name, def }) => ({ kind, name, def }));
    const shape = (list) => list.map(({ kind, name, def }) => ({ kind, name, def }));
    for (const s of backOutStatements()) await c.query(s);
    const out1 = await objects();
    check("the back-out in 168's comment takes out exactly 168's objects (the three columns, the check, the index) and nothing else",
      same(shape(out1), without168) && (await status168(c)).absent, JSON.stringify(shape(out1).filter((o) => !without168.some((w) => same(w, o)))));

    await c.query(migrationBody());
    const s1 = await status168(c);
    const in1 = await objects();
    check("applied: the three columns, the check (validated) and the index as 168 makes them", s1.applied, JSON.stringify(s1.objects));
    check("... and nothing else moved: the tables are as before plus 168's objects",
      same(shape(in1).filter((o) => !OWN_168.includes(o.name)), without168) && OWN_168.every((n) => in1.some((o) => o.name === n)));
    check("... its end check notes counts only", notices.some((n) => /^168: client_targeting \d+ row\(s\): \d+ with no include pass yet, \d+ ok, \d+ no_answer, \d+ pending; lead_categories \d+ row\(s\), \d+ marked/.test(n)),
      notices.join(" / "));
    const { rows: [priv] } = await c.query(
      `SELECT has_table_privilege('anon', 'public.client_targeting', 'SELECT') OR has_table_privilege('authenticated', 'public.client_targeting', 'SELECT')
                OR has_any_column_privilege('anon', 'public.client_targeting', 'SELECT') AS open,
              EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.client_targeting'::regclass AND polname = 'read client_targeting') AS before148`
    );
    check("... client_targeting is server-only, or (a database 148 never ran on, as the local one) its check says so in a note",
      priv.open ? priv.before148 && notices.some((n) => n.startsWith("168: note, 148 never ran here")) : true, JSON.stringify(priv));

    await c.query(migrationBody());
    check("applied again: nothing changes (the same columns, check and index)", same(await objects(), in1) && (await status168(c)).applied);

    // The check, on a made-up row inside this transaction; each value in a savepoint.
    await c.query(`INSERT INTO client_targeting (client_tag) VALUES ($1)`, [M_TAG]);
    const tryValue = async (v) => {
      await c.query("SAVEPOINT m_value");
      try {
        await c.query(`UPDATE client_targeting SET target_categories = $2::jsonb WHERE client_tag = $1`, [M_TAG, v]);
        await c.query("RELEASE SAVEPOINT m_value");
        return "taken";
      } catch (e) {
        await c.query("ROLLBACK TO SAVEPOINT m_value");
        return e.code;
      }
    };
    const TAKES = [null, JSON.stringify(okOf(["TCTEST Beta"], "Gyms")), JSON.stringify({ status: "no_answer", categories: [], text: null, exclusion: "", at: OLD_AT, model: null }),
      JSON.stringify({ status: "pending", categories: [], text: "Gyms", exclusion: "", at: OLD_AT, model: "gpt-6-luna" })];
    const REFUSES = ["{}", '{"status":"ok"}', '{"categories":[]}', '{"status":"not_parsed","categories":[]}', '{"status":"OK","categories":[]}',
      '{"status":"ok","categories":"TCTEST Beta"}', '{"status":null,"categories":[]}', "null", "[]", '"ok"'];
    const took = [];
    for (const v of TAKES) took.push(await tryValue(v));
    const refused = [];
    for (const v of REFUSES) refused.push(await tryValue(v));
    check("the check takes NULL and the three statuses' values the sync writes", took.every((r) => r === "taken"), JSON.stringify(took));
    check("... and refuses (23514) an empty object, a missing status or list, another status, a list that is not one, JSON null, an array, a string",
      refused.every((r) => r === "23514"), JSON.stringify(REFUSES.map((v, i) => [v, refused[i]])));
    await c.query("SAVEPOINT m_marks");
    let twice = null;
    try {
      await c.query(`INSERT INTO lead_categories (name, on_category_tab) VALUES ($1, true)`, [M_CATS[0]]);
      await c.query(`INSERT INTO lead_categories (name, on_category_tab) VALUES ($1, true)`, [M_CATS[1]]);
    } catch (e) {
      twice = e.code;
    }
    await c.query("ROLLBACK TO SAVEPOINT m_marks");
    check("one marked family per name in any case: a second, in another case, is refused (23505)", twice === "23505", String(twice));
    await c.query(`INSERT INTO lead_categories (name) VALUES ($1), ($2)`, M_CATS);
    check("... unmarked rows may still differ only by case", (await c.query(`SELECT count(*)::int AS n FROM lead_categories WHERE name = ANY($1)`, [M_CATS])).rows[0].n === 2);

    for (const s of backOutStatements()) await c.query(s);
    check("the back-out again: the two tables exactly as without 168 (columns, types, defaults, order, constraints, indexes)",
      same(shape(await objects()), without168) && (await status168(c)).absent);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.off("notice", onNotice);
    c.release();
  }
  const end = await status168(pool);
  check("rolled back: 168 as the run found it", same(end, start), JSON.stringify(end.objects));
}

// ── S1. A real target, a non-answer exclusion ───────────────────────────────

async function partS1() {
  section("S1. A real target with a non-answer exclusion, a target-only change: ok, and nothing else moves");
  const A = "TCTEST_A";
  const cell = cellOf(A, "Dental offices, gyms and schools", { exclusion: "N/A" });
  await rules(A, { ...rawOf(cell), target: "Gyms" });
  const before = await rowOf(A);
  ai.categoriesReply = { [A]: { include: ["tctest zeta", "  TCTEST alpha ", "TCTEST Beta", "TCTEST Gamma", "TCTEST Nowhere", "tctest BETA"], exclude: ["tctest gamma", "TCTEST Delta"] } };
  const r = await run([cell]);
  const after = await rowOf(A);
  check("one categories call, no places or exclusion call; the target asked with EXCLUDE: (none) (Pass B skipped a non-answer exclusion before)",
    callsAre(r, 0, 1, 0) && same(r.asked, [[{ tag: A, include: cell.target, exclude: "(none)" }]]), JSON.stringify({ calls: r.calls, asked: r.asked }));
  check("ok: names in lead_categories' spelling, trimmed, each once, the unknown one and the one on both sides left out, code-unit order (Zeta before alpha)",
    okNow(after, ["TCTEST Beta", "TCTEST Zeta", "TCTEST alpha"], cell.target, ""), JSON.stringify(after.cats));
  check("... nothing else moved: places, terms, include lists, source, updated_at, sheet_synced_at (S7)",
    same(after.rest, before.rest) && after.updated === before.updated && after.synced === before.synced, JSON.stringify({ before: before.rest, after: after.rest }));
  check("... and sheet_raw's target moved on with it, its exclusion and places text as they were", same(after.raw, rawOf(cell)), JSON.stringify(after.raw));
  check("its lines: the change counted as before, the path, the list's size, the run's categories line",
    r.out.includes("1 changed, 0 unchanged (skipped).") && r.out.includes("categories: 1 to parse, 0 with no target answer, 1 target-only change(s) (no places or exclusion pass)") &&
      r.out.includes(`${A}: only the target answer changed (no places or exclusion pass) | 3 categories`) && r.out.includes("categories: 1 parsed, 0 no answer, 0 kept, 0 failed"),
    pick(r.out, A, "categories", "changed"));
  const again = await run([cell]);
  check("the next run has nothing to do and asks nothing", noCalls(again) && again.out.includes("Nothing to do.") && (await rowOf(A)).cats_text === after.cats_text, again.out);
}

// ── S2. No answer ───────────────────────────────────────────────────────────

async function partS2() {
  section("S2. A target of N/A, blank or Already Provided: no_answer, with no AI call");
  const cells = [cellOf("TCTEST_B1", "N/A"), cellOf("TCTEST_B2", ""), cellOf("TCTEST_B3", "Already Provided")];
  for (const c of cells) await rules(c.tag, { ...rawOf(c), target: "Offices" });
  const before = await rowsOf(cells.map((c) => c.tag));
  const r = await run(cells);
  const after = await rowsOf(cells.map((c) => c.tag));
  check("no AI call at all", noCalls(r), JSON.stringify(r.calls));
  check("each: no_answer, an empty list, no text, the exclusion it was made with, no model",
    cells.every((c) => {
      const v = after[c.tag].cats;
      return v?.status === "no_answer" && same(v.categories, []) && v.text === null && v.exclusion === "No bars" && v.model === null && isIso(v.at);
    }), JSON.stringify(cells.map((c) => after[c.tag].cats)));
  check("... sheet_raw's target moved on to the cell, nothing else moved (S7)",
    cells.every((c) => same(after[c.tag].raw, rawOf(c)) && same(after[c.tag].rest, before[c.tag].rest)));
  check("... their lines and the run's line",
    cells.every((c) => r.out.includes(`${c.tag}: only the target answer changed (no places or exclusion pass) | no target answer`)) &&
      r.out.includes("categories: 0 parsed, 3 no answer, 0 kept, 0 failed"), pick(r.out, "TCTEST_B", "categories"));
  const later = cellOf("TCTEST_B1", "Gyms");
  ai.categoriesReply = { TCTEST_B1: { include: ["TCTEST Beta"], exclude: [] } };
  const r2 = await run([later, cells[1], cells[2]]);
  check("a real answer later is parsed (one call, only that client), the others left as they are",
    callsAre(r2, 0, 1, 0) && same(askedTags(r2), ["TCTEST_B1"]) && okNow(await rowOf("TCTEST_B1"), ["TCTEST Beta"], "Gyms", "No bars") &&
      (await rowOf("TCTEST_B2")).cats_text === after.TCTEST_B2.cats_text, pick(r2.out, "TCTEST_B"));
}

// ── S3. A failed pass ───────────────────────────────────────────────────────

async function partS3() {
  section("S3. A failed category pass: pending over nothing, an ok list kept, tried again until it succeeds");
  const [C1, C2, C3, C4] = PARTS.S3.map((s) => `TCTEST_${s}`);
  const c1 = cellOf(C1, "Gyms and pools");
  const c2 = cellOf(C2, "Gyms and spas");
  const c3 = cellOf(C3, "Schools", { exclusion: "N/A", locations: THERE });
  const c2ok = okOf(["TCTEST Beta"], "Gyms");
  await rules(C1, { ...rawOf(c1), target: "Gyms" });
  await rules(C2, { ...rawOf(c2), target: "Gyms" }, c2ok);
  await rules(C3, { ...rawOf(c3), locations: HERE });
  const before = await rowsOf([C1, C2, C3]);
  ai.categoriesStatus = 400;
  let r1;
  try {
    r1 = await run([c1, c2, c3]);
  } finally {
    ai.categoriesStatus = null;
  }
  const a1 = await rowsOf([C1, C2, C3]);
  check("the one categories call failed (HTTP 400); C3, a full-path client with a non-answer exclusion, got its places call only",
    callsAre(r1, 1, 1, 0) && same(askedTags(r1), [C1, C2, C3]), JSON.stringify({ calls: r1.calls, asked: askedTags(r1) }));
  const pending = (r, text, exclusion) => r.cats?.status === "pending" && same(r.cats.categories, []) && r.cats.text === text && r.cats.exclusion === exclusion &&
    r.cats.model === "gpt-6-luna" && isIso(r.cats.at);
  check("nothing stored before: pending, with the text it tried (the feed sends not_parsed for it); sheet_raw's target held back",
    pending(a1[C1], c1.target, "No bars") && same(a1[C1].raw, before[C1].raw) && same(a1[C1].rest, before[C1].rest), JSON.stringify(a1[C1].cats));
  check("an ok list stored: kept exactly, sheet_raw's target held back, nothing else moved",
    a1[C2].cats_text === before[C2].cats_text && same(a1[C2].raw, before[C2].raw) && same(a1[C2].rest, before[C2].rest));
  check("the full-path client: its places written and its sheet_raw moved on all the same (a category failure is not a failed pass), its categories pending",
    same(a1[C3].places, DECATUR_PEORIA) && same(a1[C3].raw, rawOf(c3)) && a1[C3].updated !== before[C3].updated && pending(a1[C3], "Schools", "") &&
      same(a1[C3].exclude_terms, before[C3].exclude_terms),
    JSON.stringify({ raw: a1[C3].raw, cats: a1[C3].cats }));
  check("... the lines say so at their end, and the full-path line is not partial",
    r1.out.includes(`${C1}: only the target answer changed (no places or exclusion pass) | categories pending (the category pass failed), will retry`) &&
      r1.out.includes(`${C2}: only the target answer changed (no places or exclusion pass) | categories kept (the category pass failed), will retry`) &&
      r1.out.includes(`${C3}: 2 locations, exclusions kept (no answer in the sheet) | categories pending (the category pass failed), will retry`) &&
      !pick(r1.out, `${C3}:`).includes("PARTIAL") && r1.out.includes("categories: 0 parsed, 0 no answer, 0 kept, 3 failed"),
    pick(r1.out, "TCTEST_C", "categories"));

  ai.categoriesReply = { [C1]: { include: ["TCTEST Delta"], exclude: [] }, [C3]: { include: ["TCTEST Gamma"], exclude: [] } };
  ai.categoriesDrop = new Set([C2]);
  let r2;
  try {
    r2 = await run([c1, c2, c3]);
  } finally {
    ai.categoriesDrop = null;
  }
  const a2 = await rowsOf([C1, C2, C3]);
  check("the next run asks the three again in one call, and no places or exclusion call (C3 is unchanged now: its categories alone)",
    callsAre(r2, 0, 1, 0) && same(askedTags(r2), [C1, C2, C3]), JSON.stringify({ calls: r2.calls, asked: askedTags(r2) }));
  check("... C1 ok, sheet_raw's target moved on; C3 ok by the categories-only path, nothing else of it moved",
    okNow(a2[C1], ["TCTEST Delta"], c1.target, "No bars") && same(a2[C1].raw, rawOf(c1)) &&
      okNow(a2[C3], ["TCTEST Gamma"], "Schools", "") && same(a2[C3].rest, a1[C3].rest) && same(a2[C3].raw, a1[C3].raw),
    JSON.stringify({ c1: a2[C1].cats, c3: a2[C3].cats }));
  check("... C2, left out of the reply, kept exactly again, its sheet_raw held back",
    a2[C2].cats_text === before[C2].cats_text && same(a2[C2].raw, before[C2].raw) &&
      r2.out.includes(`${C2}: missing from AI batch response`) && r2.out.includes(`${C3}: categories only | 1 category`) &&
      r2.out.includes("categories: 2 parsed, 0 no answer, 0 kept, 1 failed"),
    pick(r2.out, "TCTEST_C", "categories"));

  ai.categoriesReply = { [C2]: { include: ["TCTEST Delta", "TCTEST Beta"], exclude: [] } };
  const r3 = await run([c1, c2, c3]);
  const a3 = await rowsOf([C1, C2, C3]);
  check("the run after: only C2 is asked, and its list replaces the old one; sheet_raw's target moves on",
    callsAre(r3, 0, 1, 0) && same(askedTags(r3), [C2]) && okNow(a3[C2], ["TCTEST Beta", "TCTEST Delta"], c2.target, "No bars") && same(a3[C2].raw, rawOf(c2)) &&
      same(a3[C2].rest, before[C2].rest) && a3[C1].cats_text === a2[C1].cats_text && a3[C3].cats_text === a2[C3].cats_text,
    JSON.stringify({ calls: r3.calls, asked: askedTags(r3), c2: a3[C2].cats }));
  const r4 = await run([c1, c2, c3]);
  check("... and then nothing is left to do", noCalls(r4) && r4.out.includes("Nothing to do."), r4.out);

  // A reply cut short (finish_reason "length") on a one-client batch is a failed pass too.
  const c4 = cellOf(C4, "Warehouses");
  await rules(C4, { ...rawOf(c4), target: "Offices" });
  const b4 = await rowOf(C4);
  ai.categoriesFinish = "length";
  let r5;
  try {
    r5 = await run([c4]);
  } finally {
    ai.categoriesFinish = null;
  }
  const a4 = await rowOf(C4);
  check("a reply cut short for one client: pending, sheet_raw held back, nothing else moved",
    r5.calls.categories === 1 && pending(a4, "Warehouses", "No bars") && same(a4.raw, b4.raw) && same(a4.rest, b4.rest), JSON.stringify(a4.cats));
}

// ── S4. A locations-only edit ───────────────────────────────────────────────

async function partS4() {
  section("S4. A locations-only edit: the full path as before, the categories not written");
  const D = "TCTEST_D";
  const cell = cellOf(D, "Gyms", { locations: THERE });
  await rules(D, { ...rawOf(cell), locations: HERE }, okOf(["TCTEST Beta"], "Gyms"));
  const before = await rowOf(D);
  const r = await run([cell]);
  const after = await rowOf(D);
  check("places, categories (for the exclusions, as before) and exclusion calls, one each", callsAre(r, 1, 1, 1) && same(askedTags(r), [D]), JSON.stringify(r.calls));
  check("the row written by the full path (places, sheet_raw, updated_at), the categories byte for byte as they were",
    same(after.places, DECATUR_PEORIA) && same(after.raw, rawOf(cell)) && after.updated !== before.updated && after.cats_text === before.cats_text,
    JSON.stringify({ cats: after.cats, raw: after.raw }));
  check("... its line ends with it", r.out.includes(`${D}: 2 locations, 0 excl-cats, 3 excl-keywords | categories unchanged`) &&
    r.out.includes("categories: 0 parsed, 0 no answer, 1 kept, 0 failed"), pick(r.out, D, "categories"));
}

// ── S5. A target-only edit ──────────────────────────────────────────────────

async function partS5() {
  section("S5. A target-only edit: one categories call, no places or exclusion call, only the categories and sheet_raw's target move");
  const E = "TCTEST_E";
  const cell = cellOf(E, "Gyms and dental offices");
  await rules(E, { ...rawOf(cell), target: "Gyms" }, okOf(["TCTEST Beta"], "Gyms"));
  const before = await rowOf(E);
  ai.categoriesReply = { [E]: { include: ["TCTEST Beta", "TCTEST Zeta"], exclude: ["TCTEST Gamma", "TCTEST Delta"] } };
  const r = await run([cell]);
  const after = await rowOf(E);
  check("one categories call, with the client's own exclusion; no places or exclusion call",
    callsAre(r, 0, 1, 0) && same(r.asked, [[{ tag: E, include: cell.target, exclude: "No bars" }]]), JSON.stringify({ calls: r.calls, asked: r.asked }));
  check("the new list (the reply's include side less its exclude side)", okNow(after, ["TCTEST Beta", "TCTEST Zeta"], cell.target, "No bars"), JSON.stringify(after.cats));
  check("... the reply's exclude side was never written: exclusions, terms, include lists and places byte for byte",
    same(after.exclude_industries, ["TCTEST Delta"]) && same(after.exclude_terms, before.exclude_terms) && same(after.exclude_keywords, before.exclude_keywords) &&
      same(after.include_terms, before.include_terms) && same(after.places, before.places) && same(after.rest, before.rest));
  check("... updated_at and sheet_synced_at as they were (S7); sheet_raw's target moved on",
    after.updated === before.updated && after.synced === before.synced && same(after.raw, rawOf(cell)));
}

// ── S6. An exclusion-only edit ──────────────────────────────────────────────

async function partS6() {
  section("S6. An exclusion-only edit: the full path as before, and the categories made again");
  const F = "TCTEST_F";
  const cell = cellOf(F, "Gyms", { exclusion: "No bars or schools" });
  await rules(F, { ...rawOf(cell), exclusion: "No bars" }, okOf(["TCTEST Beta", "TCTEST Gamma"], "Gyms"));
  const before = await rowOf(F);
  ai.categoriesReply = { [F]: { include: ["TCTEST Beta", "TCTEST Gamma"], exclude: ["TCTEST Gamma"] } };
  const r = await run([cell]);
  const after = await rowOf(F);
  check("places, categories and exclusion calls, one each (the client asked once)", callsAre(r, 1, 1, 1) && same(askedTags(r), [F]), JSON.stringify(r.calls));
  check("the full write as before: the places, the exclusions from the replies, the include lists empty, sheet_raw, updated_at",
    same(after.places, DECATUR_PEORIA) && same(after.exclude_industries, []) && same(after.exclude_keywords, ["restaurant", "restaurants", "xq2 diner"]) &&
      same(after.exclude_terms, ["restaurant", "restaurants", "xq2 diner"]) && same(after.include_terms, []) && same(after.include_industries, []) &&
      same(after.raw, rawOf(cell)) && after.updated !== before.updated,
    JSON.stringify({ excl: after.exclude_industries, kw: after.exclude_keywords, terms: after.exclude_terms }));
  check("... and the categories made again with the new exclusion: Gamma, now on both sides, is in neither list",
    okNow(after, ["TCTEST Beta"], "Gyms", "No bars or schools") && r.out.includes(`${F}: 2 locations, 0 excl-cats, 3 excl-keywords | 1 category`),
    JSON.stringify(after.cats) + " " + pick(r.out, F));
}

// ── H. A target that becomes a non-answer ───────────────────────────────────

async function partH() {
  section("H. A target that becomes a non-answer keeps its ok list (no answer, no change)");
  const [H1, H2] = ["TCTEST_H1", "TCTEST_H2"];
  const c1 = cellOf(H1, "N/A");
  const c2 = cellOf(H2, "None", { locations: THERE });
  await rules(H1, { ...rawOf(c1), target: "Gyms" }, okOf(["TCTEST Beta"], "Gyms"));
  await rules(H2, { ...rawOf(c2), target: "Gyms", locations: HERE }, okOf(["TCTEST Zeta"], "Gyms"));
  const before = await rowsOf([H1, H2]);
  const r1 = await run([c1]);
  const a1 = await rowOf(H1);
  check("a target-only change to N/A: no AI call, the ok list byte for byte, sheet_raw's target moved on (settled), nothing else moved",
    noCalls(r1) && a1.cats_text === before[H1].cats_text && same(a1.raw, rawOf(c1)) && same(a1.rest, before[H1].rest) &&
      r1.out.includes(`${H1}: only the target answer changed (no places or exclusion pass) | categories kept (no target answer in the sheet)`) &&
      r1.out.includes("categories: 0 parsed, 0 no answer, 1 kept, 0 failed"),
    pick(r1.out, H1, "categories"));
  const r2 = await run([c1, c2]);
  const a2 = await rowOf(H2);
  check("the full path with a target of None: the categories call only for its exclusions, the ok list byte for byte",
    callsAre(r2, 1, 1, 1) && same(askedTags(r2), [H2]) && a2.cats_text === before[H2].cats_text && same(a2.raw, rawOf(c2)) &&
      r2.out.includes(`${H2}: 2 locations, 0 excl-cats, 3 excl-keywords | categories kept (no target answer in the sheet)`),
    pick(r2.out, H2));
  const r3 = await run([c1, c2]);
  check("... and the next run has nothing to do", noCalls(r3) && r3.out.includes("Nothing to do."), r3.out);
}

// ── S8. --categories-only ───────────────────────────────────────────────────

async function partS8() {
  section("S8. --categories-only (the backfill): every stale client once, only target_categories written; then nothing to do");
  const g = Object.fromEntries(PARTS.S8.map((s) => [s, `TCTEST_${s}`]));
  const cells = [
    cellOf(g.G1, "Gyms"), // nothing stored, unchanged: an ordinary run leaves it
    cellOf(g.G2, "TBD"), // nothing stored, no answer
    cellOf(g.G3, "Gyms"), // current
    cellOf(g.G4, "Gyms"), // no rules row: skipped
    cellOf(g.G5, "Schools"), // pending
    cellOf(g.G6, "Offices", { locations: THERE }), // its places text changed too: still only its categories
    cellOf(g.G7, "New answer"), // a target-only change
  ];
  const [c1, c2, c3, , c5, c6, c7] = cells;
  await rules(g.G1, rawOf(c1));
  await rules(g.G2, rawOf(c2));
  await rules(g.G3, rawOf(c3), okOf(["TCTEST Beta"], "Gyms"));
  await rules(g.G5, rawOf(c5), { status: "pending", categories: [], text: "Schools", exclusion: "No bars", at: OLD_AT, model: "gpt-6-luna" });
  await rules(g.G6, { ...rawOf(c6), locations: HERE });
  await rules(g.G7, { ...rawOf(c7), target: "Old answer" });
  const withRows = PARTS.S8.filter((s) => s !== "G4").map((s) => g[s]);
  const before = await rowsOf(withRows);

  const dry = await run(cells, { dry: true });
  check("an ordinary run leaves an unchanged client with nothing stored to the backfill (its dry run says so)",
    noCalls(dry) && dry.out.includes(`${g.G1}: none; categories: none (none stored yet: --categories-only makes them)`) &&
      dry.out.includes(`${g.G2}: none; categories: none (none stored yet: --categories-only makes them)`), pick(dry.out, g.G1, g.G2));

  ai.categoriesReply = { [g.G1]: { include: ["TCTEST Beta"], exclude: [] }, [g.G5]: { include: ["TCTEST alpha"], exclude: [] },
    [g.G6]: { include: ["TCTEST Zeta", "TCTEST Beta"], exclude: [] }, [g.G7]: { include: ["TCTEST Gamma"], exclude: [] } };
  const r = await run(cells, { categoriesOnly: true });
  const after = await rowsOf(withRows);
  check("one categories call, each stale client once; no places or exclusion call",
    callsAre(r, 0, 1, 0) && same(askedTags(r), [g.G1, g.G5, g.G6, g.G7]), JSON.stringify({ calls: r.calls, asked: askedTags(r) }));
  check("each stale client's list: ok (G1, G5, G6 from the current text, G7 too), no_answer for TBD (no call), the current one byte for byte",
    okNow(after[g.G1], ["TCTEST Beta"], "Gyms", "No bars") && okNow(after[g.G5], ["TCTEST alpha"], "Schools", "No bars") &&
      okNow(after[g.G6], ["TCTEST Beta", "TCTEST Zeta"], "Offices", "No bars") && okNow(after[g.G7], ["TCTEST Gamma"], "New answer", "No bars") &&
      after[g.G2].cats?.status === "no_answer" && after[g.G3].cats_text === before[g.G3].cats_text,
    JSON.stringify(withRows.map((t) => after[t].cats?.status)));
  check("only target_categories was written: every other column, sheet_raw too (G6's and G7's text changed), updated_at and sheet_synced_at (S7)",
    withRows.every((t) => same(after[t].rest, before[t].rest) && same(after[t].raw, before[t].raw)));
  check("the client with no rules row is skipped, named, and gets none", !(await rowOf(g.G4)) &&
    r.out.includes(`--categories-only: 6 client(s) with rules, 1 without (skipped): ${g.G4}`), pick(r.out, "--categories-only"));
  check("its lines: no changed count, the plan, each client, the run's two lines",
    !/\d+ changed, \d+ unchanged/.test(r.out) && r.out.includes("categories: 4 to parse, 1 with no target answer") &&
      r.out.includes(`${g.G1}: categories only | 1 category`) && r.out.includes(`${g.G2}: categories only | no target answer`) &&
      r.out.includes("categories: 4 parsed, 1 no answer, 0 kept, 0 failed") && /\ncategories only: 5 client\(s\) written \| \d+ AI calls/.test(r.out),
    pick(r.out, "categories", "TCTEST_G"));
  const again = await run(cells, { categoriesOnly: true });
  check("a second backfill asks nothing and writes nothing", noCalls(again) && again.out.includes("Nothing to do.") &&
    same(await rowsOf(withRows), after), again.out);

  const later = await run([c6, c7]);
  const l = await rowsOf([g.G6, g.G7]);
  check("then an ordinary run: G6's changed places take the full path, its list (made by the backfill from this text) not made again",
    callsAre(later, 1, 1, 1) && same(askedTags(later), [g.G6]) && l[g.G6].cats_text === after[g.G6].cats_text && same(l[g.G6].raw, rawOf(c6)) &&
      later.out.includes(`${g.G6}: 2 locations, 0 excl-cats, 3 excl-keywords | categories unchanged`),
    pick(later.out, "TCTEST_G"));
  check("... G7's target-only change, its list current, only moves sheet_raw's target on (no call for it)",
    l[g.G7].cats_text === after[g.G7].cats_text && same(l[g.G7].raw, rawOf(c7)) && same(l[g.G7].rest, before[g.G7].rest) &&
      later.out.includes(`${g.G7}: only the target answer changed (no places or exclusion pass) | categories unchanged`),
    pick(later.out, g.G7));
}

// ── R. --force, --client, --recompute-categories ────────────────────────────

async function partR() {
  section("R. --force and --client never make a current list again; --recompute-categories does");
  const [R1, R2] = ["TCTEST_R1", "TCTEST_R2"];
  const c1 = cellOf(R1, "Gyms");
  const c2 = cellOf(R2, "Schools");
  await rules(R1, rawOf(c1), okOf(["TCTEST Beta"], "Gyms"));
  await rules(R2, rawOf(c2), { status: "pending", categories: [], text: "Schools", exclusion: "No bars", at: OLD_AT, model: "gpt-6-luna" });
  const before = await rowsOf([R1, R2]);
  const f = await run([c1], { force: true });
  const a1 = await rowOf(R1);
  check("--force: the full path (places, exclusions), the current list byte for byte",
    callsAre(f, 1, 1, 1) && a1.cats_text === before[R1].cats_text && a1.updated !== before[R1].updated && f.out.includes(`${R1}: 2 locations, 0 excl-cats, 3 excl-keywords | categories unchanged`),
    pick(f.out, R1));
  const k = await run([c1, c2], { onlyClient: R1, force: true });
  check("--client (as the script runs it, with --force): that client in full, its list kept; another client's stale list not touched",
    callsAre(k, 1, 1, 1) && same(askedTags(k), [R1]) && (await rowOf(R1)).cats_text === before[R1].cats_text && (await rowOf(R2)).cats_text === before[R2].cats_text,
    JSON.stringify({ calls: k.calls, asked: askedTags(k) }));
  const a2 = await rowOf(R1);
  ai.categoriesReply = { [R1]: { include: ["TCTEST Delta"], exclude: [] } };
  const x = await run([c1], { recomputeCategories: true });
  const a3 = await rowOf(R1);
  check("--recompute-categories: the unchanged client's list made again by the categories-only path (one call), nothing else moved",
    callsAre(x, 0, 1, 0) && okNow(a3, ["TCTEST Delta"], "Gyms", "No bars") && same(a3.rest, a2.rest) && same(a3.raw, a2.raw) && x.out.includes(`${R1}: categories only | 1 category`),
    pick(x.out, R1));
  ai.categoriesReply = { [R1]: { include: ["TCTEST Delta", "TCTEST alpha"], exclude: [] } };
  const y = await run([c1], { recomputeCategories: true, categoriesOnly: true });
  const a4 = await rowOf(R1);
  check("... with --categories-only too", callsAre(y, 0, 1, 0) && okNow(a4, ["TCTEST Delta", "TCTEST alpha"], "Gyms", "No bars") && same(a4.rest, a2.rest), JSON.stringify(a4.cats));
  // A target-only change under --force (and so --client, or a job's tags) is parsed in full, as before 168.
  const R3 = "TCTEST_R3";
  const c3 = cellOf(R3, "Gyms and pools");
  await rules(R3, { ...rawOf(c3), target: "Gyms" });
  ai.categoriesReply = { [R3]: { include: ["TCTEST Beta"], exclude: [] } };
  const z = await run([c3], { force: true });
  const a5 = await rowOf(R3);
  check("a target-only change under --force takes the full path (places and exclusions too), its categories made with it",
    callsAre(z, 1, 1, 1) && same(a5.raw, rawOf(c3)) && same(a5.places, DECATUR_PEORIA) && okNow(a5, ["TCTEST Beta"], "Gyms and pools", "No bars") &&
      z.out.includes(`${R3}: 2 locations, 0 excl-cats, 3 excl-keywords | 1 category`), pick(z.out, R3));
  const j = await run([c3], { job: { client_tags: [R3] } });
  check("... and so does a job naming the client (the Sync-rules button), its current list not made again",
    callsAre(j, 1, 1, 1) && (await rowOf(R3)).cats_text === a5.cats_text && j.out.includes(`${R3}: 2 locations, 0 excl-cats, 3 excl-keywords | categories unchanged`),
    pick(j.out, R3));
}

// ── X. Another run wrote meanwhile ──────────────────────────────────────────

async function partX() {
  section("X. A list another run wrote while this one worked is never replaced (compare-and-set)");
  const [X1, X2] = ["TCTEST_X1", "TCTEST_X2"];
  const c1 = cellOf(X1, "Gyms and pools");
  const c2 = cellOf(X2, "Gyms", { locations: THERE });
  await rules(X1, { ...rawOf(c1), target: "Gyms" });
  await rules(X2, { ...rawOf(c2), locations: HERE });
  const before = await rowsOf([X1, X2]);
  // While the sync waits on its categories reply, another run (the cron, a Sync-rules job) stores both clients' lists.
  const theirs = { [X1]: okOf(["TCTEST Delta"], "Gyms and pools"), [X2]: okOf(["TCTEST alpha"], "Gyms") };
  ai.onCategories = async () => {
    for (const [tag, v] of Object.entries(theirs)) await pool.query(`UPDATE client_targeting SET target_categories = $2::jsonb WHERE client_tag = $1`, [tag, JSON.stringify(v)]);
  };
  ai.categoriesReply = { [X1]: { include: ["TCTEST Beta"], exclude: [] }, [X2]: { include: ["TCTEST Beta"], exclude: [] } };
  let r;
  try {
    r = await run([c1, c2]);
  } finally {
    ai.onCategories = null;
  }
  const after = await rowsOf([X1, X2]);
  check("both lists are the other run's, byte for byte: this run's list did not replace them",
    same(after[X1].cats, theirs[X1]) && same(after[X2].cats, theirs[X2]), JSON.stringify({ x1: after[X1].cats, x2: after[X2].cats }));
  check("... the target-only client's sheet_raw held back with it (its next run looks again); the full-path client's row written as before",
    same(after[X1].raw, before[X1].raw) && same(after[X1].rest, before[X1].rest) && same(after[X2].places, DECATUR_PEORIA) && same(after[X2].raw, rawOf(c2)));
  check("... their lines and the run's line say so",
    r.out.includes(`${X1}: only the target answer changed (no places or exclusion pass) | categories not written (another run changed them meanwhile)`) &&
      r.out.includes(`${X2}: 2 locations, 0 excl-cats, 3 excl-keywords | categories not written (another run changed them meanwhile)`) &&
      r.out.includes("categories: 0 parsed, 0 no answer, 2 kept, 0 failed"), pick(r.out, "TCTEST_X", "categories"));
  const next = await run([c1, c2]);
  const n = await rowsOf([X1, X2]);
  check("the next run: the other run's list is current for its text, so nothing is parsed again; sheet_raw's target moves on",
    noCalls(next) && same(n[X1].cats, theirs[X1]) && same(n[X1].raw, rawOf(c1)) && same(n[X2].cats, theirs[X2]) &&
      next.out.includes(`${X1}: only the target answer changed (no places or exclusion pass) | categories unchanged`),
    pick(next.out, "TCTEST_X"));
}

// ── T. lead_categories with no name ─────────────────────────────────────────

async function partT() {
  section("T. lead_categories with no name: no categories are made, target-only changes wait, the full path is as before");
  const [T1, T2] = ["TCTEST_T1", "TCTEST_T2"];
  const c1 = cellOf(T1, "Gyms and pools");
  const c2 = cellOf(T2, "Gyms", { locations: THERE });
  await rules(T1, { ...rawOf(c1), target: "Gyms" });
  await rules(T2, { ...rawOf(c2), locations: HERE });
  const before = await rowsOf([T1, T2]);
  // The pool, with lead_categories read as empty (no row of the shared table is touched).
  const empty = { query: (sql, params) => (/FROM lead_categories/.test(String(sql)) ? Promise.resolve({ rows: [], rowCount: 0 }) : pool.query(sql, params)), connect: () => pool.connect() };
  const r = await run([c1, c2], {}, empty);
  const after = await rowsOf([T1, T2]);
  check("one line says why; no categories line of counts",
    r.out.includes("categories: lead_categories holds no name, so none are made this run; 1 target-only change(s) wait for it") && !/categories: \d+ parsed/.test(r.out),
    pick(r.out, "categories"));
  check("the target-only change waits: its row untouched (no list, sheet_raw's target held back), no call for it",
    same(after[T1].rest, before[T1].rest) && same(after[T1].raw, before[T1].raw) && after[T1].cats === null && !askedTags(r).includes(T1));
  check("the full path as before (its places, exclusions, sheet_raw), and no list stored: never ok with an empty list",
    callsAre(r, 1, 1, 1) && same(after[T2].places, DECATUR_PEORIA) && same(after[T2].raw, rawOf(c2)) && after[T2].cats === null &&
      r.out.includes(`${T2}: 2 locations, 0 excl-cats, 3 excl-keywords | categories not made (lead_categories holds no name)`),
    pick(r.out, T2));
}

// ── J. A job's snapshot ─────────────────────────────────────────────────────

async function partJ() {
  section("J. A job's snapshot holds every row the run writes; its log every line");
  const [J1, J2, J3, J4] = PARTS.J.map((s) => `TCTEST_${s}`);
  const cells = [cellOf(J1, "Gyms", { locations: THERE }), cellOf(J2, "Gyms and pools"), cellOf(J3, "Schools"), cellOf(J4, "Offices")];
  await rules(J1, { ...rawOf(cells[0]), locations: HERE });
  await rules(J2, { ...rawOf(cells[1]), target: "Gyms" }, okOf(["TCTEST Beta"], "Gyms"));
  await rules(J3, rawOf(cells[2]), { status: "pending", categories: [], text: "Schools", exclusion: "No bars", at: OLD_AT, model: "gpt-6-luna" });
  await rules(J4, rawOf(cells[3]), okOf(["TCTEST Delta"], "Offices"));
  // The rows as a job's snapshot keeps them (select *, through JSON).
  const before = JSON.parse(JSON.stringify(await all(`SELECT * FROM client_targeting WHERE client_tag = ANY($1::text[]) ORDER BY client_tag`, [[J1, J2, J3]])));
  const { id } = await one(`INSERT INTO targeting_sync_jobs (status, client_tags, error) VALUES ('cancelled', '{}', $1) RETURNING id`, [JOB_MARK]);
  Object.assign(JOB, { id, pool, total: 0, processed: 0 });
  let r;
  try {
    r = await run(cells, { job: { client_tags: [] } });
  } finally {
    Object.assign(JOB, { id: null, pool: null });
  }
  const job = await one(`SELECT snapshot, log, total, synced, phase FROM targeting_sync_jobs WHERE id = $1`, [id]);
  const snap = [...(job?.snapshot ?? [])].sort((a, b) => (a.client_tag < b.client_tag ? -1 : 1));
  check("the snapshot: the full-path, target-only and categories-only rows as they were before the run (their categories too), not the untouched one",
    same(snap, before) && snap.length === 3 && "target_categories" in snap[2] && snap[2].target_categories?.status === "pending",
    JSON.stringify(snap.map((s) => s.client_tag)));
  check("the job's log: one line a written client, the categories at its end",
    same(job.log, [`${J1}: 2 locations, 0 excl-cats, 3 excl-keywords | 0 categories`,
      `${J2}: only the target answer changed (no places or exclusion pass) | 0 categories`, `${J3}: categories only | 0 categories`]),
    JSON.stringify(job.log));
  check("... its counts: the work units of the full path, every client written", job.total === 3 && job.synced === 3 && job.phase === "Saved",
    JSON.stringify({ total: job.total, synced: job.synced, phase: job.phase }));
  check("... and the run said it saved them", r.out.includes("snapshot: 3 client row(s) saved for revert"), pick(r.out, "snapshot"));
}

// ── S9. The dry runs ────────────────────────────────────────────────────────

async function partS9() {
  section("S9. The dry runs: each client's path and plan, no AI call, no write");
  const v = Object.fromEntries(PARTS.S9.map((s) => [s, `TCTEST_${s}`]));
  const cells = [cellOf(v.V1, "Gyms and pools"), cellOf(v.V2, "Gyms", { locations: THERE }), cellOf(v.V3, "Gyms"), cellOf(v.V4, "Schools"), cellOf(v.V5, "Offices")];
  await rules(v.V1, { ...rawOf(cells[0]), target: "Gyms" });
  await rules(v.V2, { ...rawOf(cells[1]), locations: HERE });
  await rules(v.V3, rawOf(cells[2]));
  await rules(v.V4, rawOf(cells[3]), { status: "pending", categories: [], text: "Schools", exclusion: "No bars", at: OLD_AT, model: "gpt-6-luna" });
  const print = async () => (await one(`SELECT json_agg(to_jsonb(t) ORDER BY client_tag)::text AS p FROM client_targeting t WHERE client_tag = ANY($1::text[])`, [Object.values(v)])).p;
  const p0 = await print();
  const d1 = await run(cells.slice(0, 4), { dry: true });
  check("an ordinary dry run: no call, no write", noCalls(d1) && (await print()) === p0 && d1.out.includes("--dry-run: no AI calls, no DB writes."), JSON.stringify(d1.calls));
  check("... each client's path and plan",
    d1.out.includes(`${v.V1}: target-only; categories: parse (not parsed yet)`) && d1.out.includes(`${v.V2}: full; categories: parse (not parsed yet)`) &&
      d1.out.includes(`${v.V3}: none; categories: none (none stored yet: --categories-only makes them)`) &&
      d1.out.includes(`${v.V4}: categories-only; categories: parse (the last pass failed)`) && d1.out.includes(`=== ${v.V2} ===`),
    pick(d1.out, "TCTEST_V"));
  const d2 = await run(cells, { dry: true, categoriesOnly: true });
  check("a --categories-only dry run: no call, no write, every client with rules on that path, the one without skipped",
    noCalls(d2) && (await print()) === p0 && [v.V1, v.V2, v.V3].every((t) => d2.out.includes(`${t}: categories-only; categories: parse (not parsed yet)`)) &&
      d2.out.includes(`${v.V4}: categories-only; categories: parse (the last pass failed)`) && d2.out.includes(`${v.V5}: skipped (no client_targeting row)`) &&
      !d2.out.includes("=== TCTEST_V"),
    pick(d2.out, "TCTEST_V"));
  const d3 = await run(cells, { dry: true, categoriesOnly: true, onlyClient: v.V4, force: true });
  check("... with --client: that client alone",
    noCalls(d3) && (await print()) === p0 && d3.out.includes(`${v.V4}: categories-only; categories: parse (the last pass failed)`) &&
      d3.out.split("\n").filter((l) => /^\s+TCTEST_V\d: /.test(l)).length === 1 && d3.out.includes("--categories-only: 1 client(s) with rules\n"),
    pick(d3.out, "TCTEST_V", "--categories-only"));
}

// ── W. Before 168 ───────────────────────────────────────────────────────────

/**
 * A database client for the sync inside the test's open transaction on c: its begin, commit and rollback become
 * savepoints, so nothing it writes is ever committed (as scripts/test-churn-dates.mjs's nested()). Every statement is
 * also given to seen().
 */
function nested(c, seen) {
  const stack = [];
  let n = 0;
  const done = { rows: [], rowCount: null };
  return {
    async query(sql, params) {
      const s = typeof sql === "string" ? sql.trim().toLowerCase() : "";
      if (s === "begin") {
        stack.push(`tctest_sync_${++n}`);
        await c.query(`SAVEPOINT ${stack.at(-1)}`);
        return done;
      }
      if (s === "commit") {
        await c.query(`RELEASE SAVEPOINT ${stack.pop()}`);
        return done;
      }
      if (s === "rollback") {
        const sp = stack.pop();
        if (sp) await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        return done;
      }
      seen(String(sql));
      return c.query(sql, params);
    },
    release() {},
  };
}
/** The sync's pool on c: its queries take turns on the one connection. */
function poolOn(c, seen) {
  let last = Promise.resolve();
  return {
    query(sql, params) {
      seen(String(sql));
      const next = last.then(() => c.query(sql, params));
      last = next.catch(() => {});
      return next;
    },
    connect: async () => nested(c, seen),
  };
}

async function partW() {
  section("W. Before 168 (backed out in a transaction that is rolled back): the run is as it was, with one line saying so");
  const [W1, W2] = ["TCTEST_W1", "TCTEST_W2"];
  const c1 = cellOf(W1, "Gyms", { locations: THERE });
  const c2 = cellOf(W2, "Gyms and pools");
  await rules(W1, { ...rawOf(c1), locations: HERE });
  await rules(W2, { ...rawOf(c2), target: "Gyms" });
  const c = await pool.connect();
  const seen = [];
  let r = null;
  let rows = null;
  try {
    await c.query("BEGIN");
    for (const s of backOutStatements()) await c.query(s);
    r = await run([c1, c2], {}, poolOn(c, (sql) => seen.push(sql)));
    rows = (await c.query(`SELECT client_tag, sheet_raw, include_locations FROM client_targeting WHERE client_tag = ANY($1::text[]) ORDER BY 1`, [[W1, W2]])).rows;
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
  check("one line says 168 is not applied, and no other categories line, nor a note at the end of a client's line",
    r.out.split("\n").filter((l) => l.includes("categories")).length === 1 && r.out.includes("categories: migration 168 not applied (none are read or written this run)") &&
      r.out.includes(`${W1}: 2 locations, 0 excl-cats, 3 excl-keywords\n`) && !r.out.split("\n").some((l) => /^\s+TCTEST_W\d: /.test(l) && l.includes(" | ")),
    pick(r.out, "categories", "TCTEST_W"));
  check("the target-only change is parsed in full, as before: both clients changed, places and exclusions asked for each",
    r.out.includes("2 changed, 0 unchanged (skipped).") && callsAre(r, 2, 1, 2) && same(askedTags(r), [W1, W2]) &&
      rows.every((x) => same(x.include_locations, DECATUR_PEORIA)) && same(rows.map((x) => x.sheet_raw), [rawOf(c1), rawOf(c2)]),
    JSON.stringify({ calls: r.calls, rows }));
  const naming = seen.filter((s) => s.includes("target_categories"));
  check("no statement writes the categories: only the read (through to_jsonb) and the column check name them",
    naming.length === 2 && naming.some((s) => s.includes("to_jsonb(t) -> 'target_categories'")) && naming.some((s) => s.includes("information_schema.columns")) &&
      !seen.some((s) => /^\s*UPDATE client_targeting SET (target_categories|sheet_raw)/.test(s)), naming.join(" / "));
  check("rolled back: 168 applied again, the rows as they were", (await status168(pool)).applied && same((await rowOf(W1)).raw, { ...rawOf(c1), locations: HERE }));
}

// ── Run ─────────────────────────────────────────────────────────────────────

const t0 = Date.now();
try {
  if (!(await status168(pool)).applied) throw new Error("migration 168 is not applied here (the g4 gate applies it: scripts/fixtures/migration-168.mjs apply)");
  const taken = await one(
    `SELECT (SELECT count(*)::int FROM client_tags WHERE tag LIKE 'TCTEST\\_%' AND NOT (tag = ANY($1::text[]))) +
            (SELECT count(*)::int FROM client_targeting WHERE client_tag LIKE 'TCTEST\\_%' AND NOT (client_tag = ANY($1::text[]))) +
            (SELECT count(*)::int FROM lead_categories WHERE lower(name) LIKE 'tctest %' AND NOT (name = ANY($2::text[]))) AS n`,
    [[...TAGS, M_TAG], [...CATS, ...M_CATS]]
  );
  if (taken.n) throw new Error(`rows starting TCTEST exist that this test did not make: ${taken.n}`);
  await cleanup(); // anything an interrupted run left behind
  await setup();
  await partM();
  await partS1();
  await partS2();
  await partS3();
  await partS4();
  await partS5();
  await partS6();
  await partH();
  await partS8();
  await partR();
  await partX();
  await partT();
  await partJ();
  await partS9();
  await partW();
  section("S10. The network");
  check("nothing tried to reach another address, and no call carried a key", ai.refused === 0 && ai.keyed === 0, JSON.stringify({ refused: ai.refused, keyed: ai.keyed }));
} catch (e) {
  count.failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  ai.categoriesReply = null;
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const left = await one(
    `SELECT (SELECT count(*)::int FROM client_tags WHERE tag = ANY($1::text[])) AS clients,
            (SELECT count(*)::int FROM client_targeting WHERE client_tag = ANY($1::text[]) OR client_tag = $3) AS rules,
            (SELECT count(*)::int FROM lead_categories WHERE name = ANY($2::text[])) AS categories,
            (SELECT count(*)::int FROM targeting_sync_jobs WHERE error = $4) AS jobs`,
    [TAGS, [...CATS, ...M_CATS], M_TAG, JOB_MARK]
  );
  const clean = Object.values(left).every((n) => n === 0);
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify(left)}`}`);
  console.log(`${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await pool.end();
  process.exit(count.failed || !clean ? 1 : 0);
}
