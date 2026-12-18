#!/usr/bin/env node
// The taxonomy sync (scripts/sync-taxonomy-from-sheet.mjs, G4: the "Category:" families and their mark,
// migration 168) and the client-sync cron's runner (scripts/client-sync-cron.mjs).
// LOCAL DATABASE ONLY. Made-up families and lead_categories rows named "TXTEST ...", a made-up workbook,
// made-up leads (@txtest.example) and companies (.txtest.example) for --prune.
// NOTHING IS EVER COMMITTED: each part runs inside one transaction that is rolled back at its end, and
// the sync's own begin, commit and rollback become savepoints inside it (nested(), as in
// scripts/test-churn-dates.mjs), so the sync reads and writes exactly what it would and then it is all
// undone. Each part first takes every other row out of lead_categories inside its transaction, so the
// made-up workbook is the whole taxonomy (the rows come back with the rollback). While a part runs it
// holds row locks on lead_categories (and part D on its made-up leads and companies): run it under the
// shared local-database lock.
//
//   lockf -k -t 3600 <the lock file> node --env-file=.env.local scripts/test-taxonomy-sync.mjs
//   node scripts/test-taxonomy-sync.mjs --no-database    (parts F and C only: no database, no network)
//
// With or without migration 168 (a placeholder number) in the local database: a part that needs the
// marker and finds it missing applies 168 inside its transaction (the file found by its name, so a
// renumber does not matter), and part W takes the marker columns out inside its transaction when they
// are there. So the suite makes the same checks with 168 applied (the g4 gate applies it) and without
// (the gate's NO168=1), and never changes the schema for good.
//
// Nothing here reaches a network: fetch answers a made-up Google token address and the Sheets API from
// stubs and refuses every other address; the service account's key is made here. The runner's steps
// are made-up node one-liners with an environment of their own (no database URL, no key).
//
//   F. familiesFromTabs and planTaxonomy (pure): the "Category:" filter on the raw title, near-misses,
//      tabs with no name, overflow folding, the base tab's spelling, two base tabs in another case, the
//      keyword cells; the row chosen for a family
//   R. a real run with 168: one batchGet of the family tabs only, every request with a timeout; the
//      families written and marked; a case-only rename keeping its id, description and created_at; the
//      marked row preferred, then the oldest; the exact spelling preferred and the mark moved to it; new
//      families marked; rows on no "Category:" tab unmarked, kept and listed; the advisory lock; a second
//      run changes only the read time; a tab renamed in case renames the row in place
//   W. without 168: the families written without the marker, "marker not written: migration 168 not
//      applied", no failure; its dry run too
//   G. the guards, each writing nothing: no family, more marked families losing their mark than the cap
//      (--max-removals, TAXONOMY_MAX_REMOVALS; a mark that moves is no loss), a missing env var, a bad
//      flag, --prune without --replace, a 403, a request that never answers (the timeout), a short
//      batchGet answer, a write that fails part-way
//   D. --dry-run prints the plan, takes no lock and writes nothing, and a real run then does what it
//      said; --replace deletes under the same cap; --prune clears only the names that run deleted;
//      --merge and --no-prune change nothing
//   C. the runner with made-up steps: the order, the taxonomy step's failure and its kill not stopping
//      the rest, a failing step stopping the ones after it, a stop, the summary line; the real steps run
//      the npm scripts' commands, and package.json runs the runner
//   N. nothing reached a network, nothing was left, lead_categories and 168 as before

import pg from "pg";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import {
  FAMILY_PREFIX, FETCH_TIMEOUT_MS, MAX_REMOVALS, familiesFromTabs, main as syncTaxonomy, planTaxonomy,
} from "./sync-taxonomy-from-sheet.mjs";
import { STEPS, TAXONOMY_KILL_MS, runSteps } from "./client-sync-cron.mjs";

const NO_DB = process.argv.includes("--no-database");
dropPaidKeys();
const t = checker();
const { check, section } = t;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const eq = (name, got, want) => check(name, same(got, want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
const q = (s) => JSON.stringify(s);

// ── The made-up Google side ─────────────────────────────────────────────────

const TOKEN_URI = "https://oauth2.txtest.example/token";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets/";
const SHEET_ID = "txtest-taxonomy";
const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = {
  client_email: "txtest-sync@txtest.example",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  token_uri: TOKEN_URI,
};

const net = { refused: [], requests: [] };
let book = []; // the made-up workbook: [{ title, values }] in sheet order
let fault = null; // a made-up failure: "403" (the titles call), "hang" or "short" (the batchGet)
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** A range as the sync quotes it ('Title', a quote doubled) -> the title; null when not quoted so. */
const unquote = (r) => (/^'.*'$/s.test(r) ? r.slice(1, -1).replace(/''/g, "'") : null);
globalThis.fetch = async (input, init = {}) => {
  const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = String(init.method ?? "GET").toUpperCase();
  const signal = init.signal instanceof AbortSignal ? init.signal : null;
  if (u === TOKEN_URI && method === "POST") {
    net.requests.push({ kind: "token", signal: Boolean(signal) });
    return json(200, { access_token: "txtest-token", expires_in: 3600 });
  }
  if (u.startsWith(SHEETS) && method === "GET") {
    const auth = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])).authorization;
    if (auth !== "Bearer txtest-token") return json(401, { error: "no token" });
    const parsed = new URL(u);
    const p = parsed.pathname.slice("/v4/spreadsheets/".length);
    if (p === SHEET_ID) {
      net.requests.push({ kind: "titles", fields: parsed.searchParams.get("fields"), signal: Boolean(signal) });
      if (fault === "403") return json(403, { error: { code: 403, message: "made-up: the sheet is not shared" } });
      return json(200, { sheets: book.map((tab) => ({ properties: { title: tab.title } })) });
    }
    if (p === `${SHEET_ID}/values:batchGet`) {
      const ranges = parsed.searchParams.getAll("ranges");
      net.requests.push({ kind: "batchGet", ranges, signal: Boolean(signal) });
      if (fault === "hang") {
        // Never answers: only the request's own timeout ends it.
        if (!signal) throw new TypeError("made-up hang: the request carries no signal, so it would wait for ever");
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      const valueRanges = [];
      for (const r of ranges) {
        const tab = book.find((x) => x.title === unquote(r));
        if (!tab) return json(400, { error: `the made-up workbook has no tab ${r}` });
        // As the API: an empty tab's range has no values.
        valueRanges.push({ range: `${r}!A1:Z1000`, majorDimension: "ROWS", ...(tab.values?.length ? { values: tab.values } : {}) });
      }
      return json(200, { spreadsheetId: SHEET_ID, valueRanges: fault === "short" ? valueRanges.slice(1) : valueRanges });
    }
    net.requests.push({ kind: "other", path: p });
    return json(400, { error: `the made-up Sheets API has no ${p}` });
  }
  net.refused.push(u);
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

/** console output of fn, kept instead of printed. */
async function quiet(fn) {
  const lines = [];
  const keep = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.map(String).join(" "));
  try {
    const result = await fn();
    return { result, lines, error: null };
  } catch (e) {
    return { result: null, lines, error: e };
  } finally {
    Object.assign(console, keep);
  }
}

// ── The made-up workbook and rows ───────────────────────────────────────────

const PREFIX = "TXTEST ";
const P = "TXTEST";
// In sheet order. The family tabs are read; the others are skipped or warned about.
const BOOK_A = [
  { title: `Category: ${P} Dental`, values: [["Keywords"], ["Dentist", "", "Dental Clinic"], ["orthodontist"], ["TRUE"], ["https://txtest.example/dental"], ["dentist"], [`category: ${P.toLowerCase()} dental`]] },
  { title: "Notes", values: [["not a family"]] },
  { title: `category: ${P} Pets`, values: [["pet groomer"]] }, // near-miss: the prefix in lower case
  { title: `${P} Hollow Ridge`, values: [["hollow"]] }, // no prefix: skipped
  { title: `Category: ${P} cars (3)`, values: [["Tyre Shop"], ["Auto Repair"]] }, // an overflow tab before its base tab
  { title: `Category: ${P} Dental (2)`, values: [["implants"], ["dentist"], ["12345"]] },
  { title: ` Category: ${P} Boats`, values: [["marina"]] }, // near-miss: a space before the prefix
  { title: `Category: ${P} Cars`, values: [["auto repair"], ["Car Dealer"]] },
  { title: "Categories", values: [["an index"]] }, // skipped
  { title: `Category: ${P} Gym`, values: [["gym"], ["Fitness Center"]] },
  { title: "Category:", values: [["orphan"]] }, // no name
  { title: `Category: ${P} GYM`, values: [["CrossFit"], ["gym"]] }, // the same family again, in another case
  { title: "Category:  (2)", values: [["orphan"]] }, // no name once "(2)" is gone
  { title: `Category: ${P} Spa`, values: [] }, // a family with no keyword
  { title: `Category:${P} Yoga`, values: [["yoga studio", "Pilates"]] }, // no space after the colon
  { title: `Category : ${P} Golf`, values: [["golf course"]] }, // near-miss: a space before the colon
  { title: `Category: ${P} Kids' Clubs`, values: [["kids club"], ["an after school club for the kids of the area"]] }, // a quote in the title
];
const READ_A = [`Category: ${P} Dental`, `Category: ${P} cars (3)`, `Category: ${P} Dental (2)`, `Category: ${P} Cars`, `Category: ${P} Gym`,
  `Category: ${P} GYM`, `Category: ${P} Spa`, `Category:${P} Yoga`, `Category: ${P} Kids' Clubs`];
const SKIPPED_A = ["Notes", `${P} Hollow Ridge`, "Categories"];
const NEAR_A = [`category: ${P} Pets`, ` Category: ${P} Boats`, `Category : ${P} Golf`];
const NONAME_A = ["Category:", "Category:  (2)"];
const FAMILIES_A = [`${P} Dental`, `${P} Cars`, `${P} Gym`, `${P} Spa`, `${P} Yoga`, `${P} Kids' Clubs`];
const KEYWORDS_A = [
  ["dentist", "dental clinic", "orthodontist", "implants"],
  ["tyre shop", "auto repair", "car dealer"],
  ["gym", "fitness center", "crossfit"],
  [],
  ["yoga studio", "pilates"],
  ["kids club"],
];
/** BOOK_A with the Dental tabs renamed in case, as an editor would. */
const BOOK_A3 = BOOK_A.map((tab) => (tab.title === `Category: ${P} Dental` ? { ...tab, title: `Category: ${P} DENTAL` }
  : tab.title === `Category: ${P} Dental (2)` ? { ...tab, title: `Category: ${P} dental (2)` } : tab));
/** No family: no "Category:" tab with a name. */
const BOOK_NONE = [{ title: "Notes", values: [["x"]] }, { title: `category: ${P} Pets`, values: [["x"]] }, { title: "Category:", values: [["x"]] }, { title: "Category: (3)", values: [["x"]] }];

// The rows before a read (marked: on_category_tab, its read time the sentinel).
const SEED_A = [
  { name: `${P} dental`, keywords: ["old keyword", "dentist"], description: "a made-up description", created_at: "2020-01-01T00:00:00Z" },
  { name: `${P} Cars`, keywords: ["car dealer"], created_at: "2021-01-01T00:00:00Z" }, // the exact name
  { name: `${P} CARS`, keywords: [], created_at: "2019-01-01T00:00:00Z", marked: true }, // marked, in another case
  { name: `${P} gym`, keywords: [], created_at: "2019-01-01T00:00:00Z" }, // older, not marked
  { name: `${P} GYM`, keywords: ["gym"], created_at: "2022-01-01T00:00:00Z", marked: true }, // newer, marked
  { name: `${P} yoga`, keywords: [], created_at: "2018-01-01T00:00:00Z" }, // the oldest of two, neither marked
  { name: `${P} YOGA`, keywords: [], created_at: "2019-06-01T00:00:00Z" },
  { name: `${P} Hollow Ridge`, keywords: ["hollow"], created_at: "2023-01-01T00:00:00Z" }, // on no "Category:" tab
  { name: `${P} Old Family`, keywords: ["old"], created_at: "2023-02-01T00:00:00Z", marked: true }, // its tab is gone
  { name: `${P} Pets`, keywords: ["pet groomer"], created_at: "2023-03-01T00:00:00Z", marked: true }, // its tab is a near-miss
];
const SEED_W = [
  { name: `${P} dental`, keywords: ["old keyword"], description: "a made-up description", created_at: "2020-01-01T00:00:00Z" },
  { name: `${P} Hollow Ridge`, keywords: ["hollow"], created_at: "2023-01-01T00:00:00Z" },
];
const LOST = [1, 2, 3, 4, 5, 6].map((n) => `${P} Lost ${n}`);
const SEED_LOST = LOST.map((name, i) => ({ name, keywords: ["lost"], created_at: `2023-0${i + 1}-01T00:00:00Z`, marked: true }));
const SENTINEL = "2000-01-01T00:00:00.000Z";

// Made-up leads and companies for --prune: cleared, only when a keyword or ai category is a name the run deleted.
const LEADS = [
  { email: "l1@txtest.example", category: `${P} Hollow Ridge`, source: "keyword", cleared: true },
  { email: "l2@txtest.example", category: `${P.toLowerCase()} hollow ridge`, source: "ai", cleared: true },
  { email: "l3@txtest.example", category: `${P} Hollow Ridge`, source: "manual", cleared: false },
  { email: "l4@txtest.example", category: `${P} Nowhere`, source: "keyword", cleared: false }, // no row ever had it
  { email: "l5@txtest.example", category: `${P} Dental`, source: "keyword", cleared: false }, // a family
  { email: "l6@txtest.example", category: `${P} gym`, source: "ai", cleared: false }, // a kept row (a family's name in another case)
];
const COMPANIES = [
  { domain: "c1.txtest.example", category: `${P} Old Family`, source: "keyword", cleared: true },
  { domain: "c2.txtest.example", category: `${P} Nowhere`, source: "ai", cleared: false },
  { domain: "c3.txtest.example", category: `${P} Pets`, source: "manual", cleared: false },
];

// ── F. Pure ─────────────────────────────────────────────────────────────────

section("F. familiesFromTabs and planTaxonomy (pure)");
{
  const f = familiesFromTabs(BOOK_A);
  eq("the families, in the sheet order of their first tab, in their base tab's spelling", f.families.map((x) => x.name), FAMILIES_A);
  eq('read: the "Category:" tabs with a name (the raw title, case-sensitive), in sheet order', f.read, READ_A);
  eq("skipped: the titles without the prefix", f.skipped, SKIPPED_A);
  eq('near-misses: lower case, a space before "Category:", a space before the colon', f.nearMisses, NEAR_A);
  eq('no name: "Category:" alone, and "Category:  (2)"', f.noName, NONAME_A);
  eq("two base tabs of one family in another case: the first spelling kept, the second named", f.sameName, [{ name: `${P} Gym`, title: `Category: ${P} GYM` }]);
  eq("keywords: trimmed, lower-cased, once each, header-like and junk cells dropped, overflow and second base tabs added in sheet order",
    f.families.map((x) => x.keywords), KEYWORDS_A);
  eq("each family's tabs", f.families.map((x) => x.tabs.length), [2, 2, 2, 1, 1, 1]);
  eq("junk counted per tab (a checkbox, a URL, a number, a sentence)", f.junk,
    [{ title: `Category: ${P} Dental`, dropped: 2 }, { title: `Category: ${P} Dental (2)`, dropped: 1 }, { title: `Category: ${P} Kids' Clubs`, dropped: 1 }]);
  eq("an overflow tab with no base tab names its family; trailing spaces and a '(2)' with no space go",
    familiesFromTabs([{ title: "Category: Solo (4)", values: [["aa"]] }, { title: "Category: Trim  ", values: [["bb"]] }, { title: "Category: Trim(2)", values: [["cc"]] }])
      .families.map((x) => [x.name, x.keywords]), [["Solo", ["aa"]], ["Trim", ["bb", "cc"]]]);
  eq("no tab, no family", familiesFromTabs([]).families, []);
  eq("BOOK_NONE has no family", familiesFromTabs(BOOK_NONE).families, []);

  const row = (id, name, created_at, marked = false, keywords = []) => ({ id, name, created_at, marked, keywords });
  const fam = [{ name: "Ab", keywords: ["k"] }];
  const pick = (rows) => planTaxonomy(fam, rows).updates[0]?.id ?? null;
  eq("the exact name first, even unmarked and newer", pick([row("1", "AB", "2019-01-01", true), row("2", "Ab", "2024-01-01")]), "2");
  eq("else the marked row, even newer", pick([row("1", "ab", "2019-01-01"), row("2", "AB", "2024-01-01", true)]), "2");
  eq("else the oldest", pick([row("1", "ab", "2024-01-01"), row("2", "AB", "2019-01-01")]), "2");
  eq("the same time: the lower id", pick([row("b", "ab", "2020-01-01"), row("a", "AB", "2020-01-01")]), "a");
  const moved = planTaxonomy(fam, [row("1", "AB", "2019-01-01", true), row("2", "Ab", "2024-01-01"), row("3", "Zz", "2019-01-01", true)]);
  eq("the mark moves to the exact row (no loss); a marked row off every tab loses it",
    [moved.moved.map((r) => [r.name, r.to]), moved.lost.map((r) => r.name), moved.unmark.map((r) => r.name).sort(), moved.removals.length],
    [[["AB", "Ab"]], ["Zz"], ["AB", "Zz"], 1]);
  const rep = planTaxonomy(fam, [row("1", "AB", "2019-01-01", true), row("2", "Ab", "2024-01-01"), row("3", "Zz", "2019-01-01", true), row("4", "Yy", "2019-01-01")],
    { replace: true, maxRemovals: 1 });
  eq("--replace: deletes the rows off every tab, unmarks only the moved one, the cap counts the deletes",
    [rep.deletes.map((r) => r.name), rep.unmark.map((r) => r.name), rep.kept.length, rep.tooMany], [["Zz", "Yy"], ["AB"], 0, true]);
  const zero = planTaxonomy([], [row("1", "A", "2019-01-01", true), row("2", "B", "2019-01-01")]);
  eq("no family: every marked row would lose its mark", [zero.lost.map((r) => r.name), zero.kept.length], [["A"], 2]);
  eq("the constants: the prefix, the cap, the request timeout", [FAMILY_PREFIX, MAX_REMOVALS, FETCH_TIMEOUT_MS], ["Category:", 5, 30_000]);
}

// ── The database ────────────────────────────────────────────────────────────

const url = NO_DB ? null : localDatabaseUrl();
const pool = NO_DB ? null : new pg.Pool({ connectionString: url, max: 3 });
pool?.on("error", (e) => console.log(`   pg pool: ${e.message}`));
const ENV = {
  GOOGLE_SERVICE_ACCOUNT_B64: Buffer.from(JSON.stringify(SA)).toString("base64"),
  TAXONOMY_SHEET_ID: SHEET_ID,
  DATABASE_URL: url ?? "", // each run gets the test's own client through connect
};

/**
 * A database client for the sync: its begin, commit and rollback become savepoints in the test's open
 * transaction on c, so nothing it writes is ever committed. end() leaves c open. intercept(sql) may answer
 * a statement instead of the database (null: the database answers).
 */
function nested(c, intercept = null) {
  const stack = [];
  let n = 0;
  const done = { rows: [], rowCount: null };
  return {
    async query(sql, params) {
      const s = typeof sql === "string" ? sql.trim().toLowerCase() : "";
      if (s === "begin" || s === "begin read only") {
        const sp = `txtest_run_${++n}`;
        stack.push(sp);
        await c.query(`SAVEPOINT ${sp}`);
        if (s === "begin read only") await c.query("SET LOCAL transaction_read_only = on");
        return done;
      }
      if (s === "commit") {
        await c.query(`RELEASE SAVEPOINT ${stack.pop()}`);
        return done;
      }
      if (s === "rollback") {
        const sp = stack.pop();
        if (sp) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
        }
        return done;
      }
      return intercept?.(sql) ?? c.query(sql, params);
    },
    async end() {},
    release() {},
  };
}

/** Runs fn(c) inside one transaction that is always rolled back. */
async function rolledBack(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '10s'");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

const MIGRATIONS = new URL("../supabase/migrations/", import.meta.url);
const M168_FILE = readdirSync(MIGRATIONS).find((f) => /^\d+_target_categories\.sql$/.test(f)) ?? null;
/** 168 without its own BEGIN, COMMIT and NOTIFY, to run inside a part's transaction. */
function m168Body() {
  if (!M168_FILE) throw new Error("migration 168's file (supabase/migrations/<n>_target_categories.sql) is not there");
  let m = readFileSync(new URL(M168_FILE, MIGRATIONS), "utf8");
  for (const line of ["BEGIN;", "COMMIT;", "NOTIFY pgrst, 'reload schema';"]) {
    const re = new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "gm");
    if ((m.match(re) ?? []).length !== 1) throw new Error(`${M168_FILE} should hold the line "${line}" once`);
    m = m.replace(re, "");
  }
  return m;
}
/** Whether 168's marker columns are there (as the sync checks). */
const markerThere = async (db) => (await db.query(
  `SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'lead_categories' AND column_name IN ('on_category_tab', 'category_tab_read_at')`)).rows[0].n === 2;

/** Made-up rows, marked as given when the marker is there; their ids by name. */
async function seed(c, rows, marker) {
  const ids = {};
  for (const r of rows) {
    const params = [r.name, r.keywords ?? [], r.description ?? null, r.created_at ?? "2023-06-01T00:00:00Z"];
    const { rows: [x] } = await c.query(
      marker
        ? `INSERT INTO lead_categories (name, keywords, description, created_at, on_category_tab, category_tab_read_at)
           VALUES ($1, $2::text[], $3, $4, $5, $6) RETURNING id`
        : `INSERT INTO lead_categories (name, keywords, description, created_at) VALUES ($1, $2::text[], $3, $4) RETURNING id`,
      marker ? [...params, Boolean(r.marked), r.marked ? SENTINEL : null] : params);
    ids[r.name] = x.id;
  }
  return ids;
}

/**
 * A part's start, inside its transaction: 168's marker there or not, as asked (applied from its file, or its
 * columns dropped), lead_categories holding only the made-up rows. Returns their ids by name.
 */
async function stage(c, { marker, rows = [] }) {
  const has = await markerThere(c);
  if (marker && !has) await c.query(m168Body());
  if (!marker && has) {
    await c.query("DROP INDEX IF EXISTS lead_categories_category_tab_lower_key");
    await c.query("ALTER TABLE lead_categories DROP COLUMN IF EXISTS category_tab_read_at, DROP COLUMN IF EXISTS on_category_tab");
  }
  await c.query(`DELETE FROM lead_categories WHERE NOT starts_with(name, $1)`, [PREFIX]);
  return seed(c, rows, marker);
}

/** lead_categories by name: each row, its mark, and whether its read time is now, the sentinel or none. */
async function table(c) {
  const marker = await markerThere(c);
  const { rows } = await c.query(
    `SELECT id, name, keywords, description, created_at::text AS created_at,
            ${marker
              ? "on_category_tab AS marked, category_tab_read_at = now() AS read_now, category_tab_read_at = $1::timestamptz AS read_sentinel"
              : "NULL::boolean AS marked, NULL::boolean AS read_now, NULL::boolean AS read_sentinel"}
       FROM lead_categories ORDER BY name COLLATE "C"`, marker ? [SENTINEL] : []);
  return new Map(rows.map((r) => [r.name, r]));
}
const fingerprint = async (db) => (await db.query(
  `SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t.id), '')) AS h FROM lead_categories t`)).rows[0];
/** The table's content without the ids (two runs insert the same new families under new ids). */
const content = async (db) => (await db.query(
  `SELECT md5(coalesce(string_agg((to_jsonb(t) - 'id')::text, '|' ORDER BY t.name COLLATE "C"), '')) AS h FROM lead_categories t`)).rows[0].h;
/** Whether another session can take the sync's lock now. */
const lockFree = async () => (await pool.query(`SELECT pg_try_advisory_xact_lock(hashtext('lead-categories-sync')) AS got`)).rows[0].got;
const leftovers = async () => (await pool.query(
  `SELECT (SELECT count(*) FROM lead_categories WHERE starts_with(upper(name), $1))::int AS categories,
          (SELECT count(*) FROM leads WHERE email LIKE '%@txtest.example')::int AS leads,
          (SELECT count(*) FROM companies WHERE domain LIKE '%.txtest.example')::int AS companies`, [PREFIX])).rows[0];

let connects = 0;
/** One run of the sync on the test's transaction, its output kept: what it threw, read and said. */
async function sync(c, { argv = [], env = ENV, timeoutMs, intercept = null } = {}) {
  const from = net.requests.length;
  const before = connects;
  const r = await quiet(() => syncTaxonomy({ env, argv, timeoutMs, connect: async () => { connects++; return nested(c, intercept); } }));
  return {
    ...r,
    requests: net.requests.slice(from),
    connected: connects - before,
    line: (start) => r.lines.find((l) => l.startsWith(start)) ?? "",
    has: (s) => r.lines.some((l) => l.includes(s)),
  };
}

async function seedLeads(c) {
  for (const l of LEADS) {
    await c.query(
      `INSERT INTO leads (email, company, category, subcategory, additional_category, category_source, category_confidence, categorized_at)
       VALUES ($1, 'txtest co', $2, 'txtest sub', 'txtest extra', $3, 0.9, now())`, [l.email, l.category, l.source]);
  }
  // companies' company_key is name|city|state (049): a name of its own each.
  for (const co of COMPANIES) {
    await c.query(
      `INSERT INTO companies (name, domain, category, subcategory, additional_category, category_source, categorized_at)
       VALUES ($1, $1, $2, 'txtest sub', 'txtest extra', $3, now())`, [co.domain, co.category, co.source]);
  }
}
/** The made-up leads' and companies' category fields, by email and domain. */
async function madeUp(c) {
  const leads = (await c.query(
    `SELECT email AS k, category, subcategory, additional_category, category_source, category_confidence, categorized_at IS NULL AS no_time
       FROM leads WHERE email LIKE '%@txtest.example' ORDER BY email`)).rows;
  const companies = (await c.query(
    `SELECT domain AS k, category, subcategory, additional_category, category_source, NULL::real AS category_confidence, categorized_at IS NULL AS no_time
       FROM companies WHERE domain LIKE '%.txtest.example' ORDER BY domain`)).rows;
  return new Map([...leads, ...companies].map((r) => [r.k, r]));
}

let before = null;
let had168 = null;
if (!NO_DB) {
  // ── P. Before ────────────────────────────────────────────────────────────

  section("P. the local database");
  had168 = await markerThere(pool);
  console.log(`  (168's marker columns are ${had168 ? "" : "not "}in the local database; each part sets what it needs in its own transaction)`);
  const left0 = await leftovers();
  check("nothing of this test is in the database (it never commits: a TXTEST row is another session's or a leftover)",
    Object.values(left0).every((n) => n === 0), JSON.stringify(left0));
  check(`migration 168's file is there, found by its name (${M168_FILE ?? "missing"})`, Boolean(M168_FILE));
  if (!Object.values(left0).every((n) => n === 0)) {
    console.log("\nStopping: made-up TXTEST rows are in the database.");
    await pool.end();
    process.exit(1);
  }
  before = await fingerprint(pool);

  // ── R. A real run with 168 ───────────────────────────────────────────────

  section("R. a real run with 168: the families written and marked");
  await rolledBack(async (c) => {
    const ids = await stage(c, { marker: true, rows: SEED_A });
    const seeded = await table(c);
    book = BOOK_A;
    const r1 = await sync(c);
    check("run 1 finishes", !r1.error, r1.error?.message ?? r1.lines.slice(-3).join(" / "));
    eq("what is read: a token, the titles, then ONE batchGet", r1.requests.map((x) => x.kind), ["token", "titles", "batchGet"]);
    check("the titles call asks for the titles only", r1.requests[1]?.fields === "sheets.properties.title", JSON.stringify(r1.requests[1]));
    eq('the batchGet asks for the "Category:" tabs with a name only, quoted, in sheet order (no near-miss, no tab without a name)',
      (r1.requests[2]?.ranges ?? []).map(unquote), READ_A);
    check("every request carries its timeout signal", r1.requests.length === 3 && r1.requests.every((x) => x.signal), JSON.stringify(r1.requests));

    const s = await table(c);
    const marked = [...s.values()].filter((x) => x.marked).map((x) => x.name);
    eq("marked: exactly the six families, in the tabs' spelling", marked.sort(), [...FAMILIES_A].sort());
    check("each family's mark was read now", FAMILIES_A.every((n) => s.get(n)?.read_now === true));
    const d = s.get(`${P} Dental`);
    const d0 = seeded.get(`${P} dental`);
    check(`a case-only rename keeps the row: same id, description and created_at (${q(`${P} dental`)} -> ${q(`${P} Dental`)})`,
      Boolean(d && d0) && d.id === d0.id && d.description === "a made-up description" && d.created_at === d0.created_at && !s.has(`${P} dental`),
      JSON.stringify([d, d0]));
    check("the marked row is chosen over an older unmarked one (GYM renamed Gym; gym kept, unmarked)",
      s.get(`${P} Gym`)?.id === ids[`${P} GYM`] && !s.has(`${P} GYM`) && s.get(`${P} gym`)?.marked === false);
    check("with none marked, the oldest is chosen (yoga renamed Yoga; YOGA kept, unmarked)",
      s.get(`${P} Yoga`)?.id === ids[`${P} yoga`] && s.get(`${P} YOGA`)?.marked === false);
    check("the exact spelling is chosen over a marked row in another case, and the mark moves to it (Cars marked, CARS unmarked)",
      s.get(`${P} Cars`)?.id === ids[`${P} Cars`] && s.get(`${P} Cars`)?.marked === true && s.get(`${P} CARS`)?.marked === false);
    check("new families are inserted marked (Spa with no keyword, Kids' Clubs)",
      [`${P} Spa`, `${P} Kids' Clubs`].every((n) => s.get(n)?.marked === true && !Object.values(ids).includes(s.get(n)?.id)));
    eq("each family's keywords as read", FAMILIES_A.map((n) => s.get(n)?.keywords), KEYWORDS_A);
    const kept = [`${P} Hollow Ridge`, `${P} Old Family`, `${P} Pets`];
    check('rows on no "Category:" tab are unmarked and kept as they were (Old Family and Pets keep their last read time)',
      kept.every((n) => s.get(n)?.marked === false && s.get(n)?.id === seeded.get(n)?.id && same(s.get(n)?.keywords, seeded.get(n)?.keywords))
        && s.get(`${P} Hollow Ridge`)?.read_sentinel === null && s.get(`${P} Old Family`)?.read_sentinel === true && s.get(`${P} Pets`)?.read_sentinel === true,
      JSON.stringify(kept.map((n) => s.get(n))));
    eq("rows: 10 made up and 2 new; none deleted", s.size, 12);

    const W = (start) => r1.lines.find((l) => l.startsWith(start)) ?? "";
    check("the skipped tabs are listed", SKIPPED_A.every((x) => W("  skipped").includes(q(x))), W("  skipped"));
    check("a warning names each near-miss", NEAR_A.every((x) => W("WARNING: not read").includes(q(x))), W("WARNING: not read"));
    check("a warning names each tab with no name", NONAME_A.every((x) => W('WARNING: "Category:" tab(s) with no family name').includes(q(x))));
    check("a warning names the second base tab in another case",
      W(`WARNING: ${q(`Category: ${P} GYM`)}`).includes(`the spelling stays ${q(`${P} Gym`)}`), r1.lines.filter((l) => l.startsWith("WARNING")).join(" / "));
    check("the renames are listed", [[`${P} dental`, `${P} Dental`], [`${P} GYM`, `${P} Gym`], [`${P} yoga`, `${P} Yoga`]]
      .every(([a, b]) => W("renamed to the tab's spelling, same row (3)").includes(`${q(a)} -> ${q(b)}`)), W("renamed"));
    check("the families losing their mark, and the mark that moves, are listed",
      W("losing the mark, on no \"Category:\" tab now (2)").includes(`${P} Old Family`) && W("losing the mark").includes(`${P} Pets`)
        && W("the mark moves to the row in the tab's spelling (1)").includes(`${q(`${P} CARS`)} -> ${q(`${P} Cars`)}`),
      r1.lines.filter((l) => /mark/.test(l)).join(" / "));
    check("the rows kept unmarked are listed",
      kept.every((n) => W('kept unmarked, on no "Category:" tab (3)').includes(n))
        && [`${P} CARS`, `${P} gym`, `${P} YOGA`].every((n) => W("kept unmarked, a family's name in another case (3)").includes(n)),
      r1.lines.filter((l) => l.startsWith("kept")).join(" / "));
    check("the summary line", r1.has(`synced: 6 families marked (2 new, 3 renamed, 4 with keyword changes); 3 unmarked; 6 other row(s) kept; lead_categories now holds 12 rows.`),
      r1.lines.slice(-2).join(" / "));
    check('no "marker not written" line with 168', !r1.has("marker not written"));
    check("the run's transaction took the sync's advisory lock (another session cannot take it until the end)", (await lockFree()) === false);

    // A second run with the same sheet: only the families' read time moves.
    await c.query(`UPDATE lead_categories SET category_tab_read_at = $1`, [SENTINEL]);
    const k1 = await c.query(`SELECT md5(string_agg(concat_ws('/', id, name, keywords::text, description, created_at, on_category_tab), '|' ORDER BY id)) AS h FROM lead_categories`);
    const r2 = await sync(c);
    const k2 = await c.query(`SELECT md5(string_agg(concat_ws('/', id, name, keywords::text, description, created_at, on_category_tab), '|' ORDER BY id)) AS h FROM lead_categories`);
    const s2 = await table(c);
    check("run 2 (the same sheet): finishes; nothing renamed, new, unmarked or changed", !r2.error && k2.rows[0].h === k1.rows[0].h
      && r2.has("synced: 6 families marked (0 new, 0 renamed, 0 with keyword changes); 0 unmarked; 6 other row(s) kept"), r2.error?.message ?? r2.lines.slice(-1)[0]);
    check("run 2: the families' read time is now, the other rows' is as it was",
      FAMILIES_A.every((n) => s2.get(n)?.read_now === true) && [...s2.values()].filter((x) => !x.marked).every((x) => x.read_sentinel === true));

    // The editor renames the Dental tabs in case: the row follows, in place.
    book = BOOK_A3;
    const r3 = await sync(c);
    const s3 = await table(c);
    check(`a tab renamed in case renames its row in place (same id, marked): ${q(`${P} Dental`)} -> ${q(`${P} DENTAL`)}`,
      !r3.error && s3.get(`${P} DENTAL`)?.id === ids[`${P} dental`] && s3.get(`${P} DENTAL`)?.marked === true && !s3.has(`${P} Dental`)
        && r3.line("renamed to the tab's spelling, same row (1)").includes(`${q(`${P} Dental`)} -> ${q(`${P} DENTAL`)}`),
      r3.error?.message ?? r3.line("renamed"));
  });

  // ── W. Without 168 ───────────────────────────────────────────────────────

  section("W. without 168: the families written without the marker");
  await rolledBack(async (c) => {
    const ids = await stage(c, { marker: false, rows: SEED_W });
    check("the marker columns are not there in this part's transaction", !(await markerThere(c)));
    const seeded = await table(c);
    book = BOOK_A;
    const fp0 = await fingerprint(c);
    const dry = await sync(c, { argv: ["--dry-run"] });
    check("dry run: finishes, says the marker would not be written, writes nothing",
      !dry.error && dry.lines.includes("--dry-run: marker not written: migration 168 not applied") && same(await fingerprint(c), fp0),
      dry.error?.message ?? dry.lines.join(" / ").slice(-300));
    const r = await sync(c);
    check("the run finishes: no failure for the missing marker", !r.error, r.error?.message);
    check('it says "marker not written: migration 168 not applied"', r.lines.includes("marker not written: migration 168 not applied"), r.lines.join(" / ").slice(-400));
    const s = await table(c);
    check("a case-only rename keeps the row (same id and description)",
      s.get(`${P} Dental`)?.id === ids[`${P} dental`] && s.get(`${P} Dental`)?.description === "a made-up description" && !s.has(`${P} dental`));
    eq("the families are written, renamed or new, with their keywords", FAMILIES_A.map((n) => s.get(n)?.keywords), KEYWORDS_A);
    check("a row on no tab is kept as it was (Hollow Ridge)", same(s.get(`${P} Hollow Ridge`), seeded.get(`${P} Hollow Ridge`)));
    eq("rows: 2 made up and 5 new", s.size, 7);
    check("the summary line has no mark in it", r.has("synced: 6 families (5 new, 1 renamed, 1 with keyword changes); 1 other row(s) kept; lead_categories now holds 7 rows."),
      r.lines.slice(-1)[0]);
  });

  // ── G. The guards ────────────────────────────────────────────────────────

  section("G. the guards: each refusal or failure writes nothing");
  await rolledBack(async (c) => {
    await stage(c, { marker: true, rows: SEED_LOST }); // six marked families the sheet no longer has
    const fp0 = await fingerprint(c);
    const unchanged = async () => same(await fingerprint(c), fp0);

    book = BOOK_NONE;
    const none = await sync(c);
    check("no family: refused after reading the titles, with no batchGet and no database",
      /^no family: the sheet has no "Category:" tab with a name \(4 tab\(s\) in it\)/.test(none.error?.message ?? "")
        && same(none.requests.map((x) => x.kind), ["token", "titles"]) && none.connected === 0 && (await unchanged()),
      none.error?.message ?? "no error");
    const noneDry = await sync(c, { argv: ["--dry-run"] });
    check("no family, dry run: says a real run would refuse; writes nothing",
      !noneDry.error && noneDry.lines.includes("--dry-run: no family, so a real run would refuse and write nothing.")
        && noneDry.line("--dry-run: cap:").includes("a real run refuses") && (await unchanged()),
      noneDry.error?.message ?? noneDry.lines.join(" / ").slice(-300));

    book = BOOK_A;
    const cap = await sync(c);
    check("6 marked families losing their mark: refused, naming them and the flag that allows it",
      /^Refusing to unmark 6 families in one run \(more than 5\)/.test(cap.error?.message ?? "") && LOST.every((n) => cap.error.message.includes(n))
        && cap.error.message.includes("--max-removals=6") && cap.connected === 1 && (await unchanged()),
      cap.error?.message ?? "no error");
    await c.query("SAVEPOINT txtest_cap");
    const allowed = await sync(c, { argv: ["--max-removals=6"] });
    const sa = await table(c);
    check("--max-removals=6 allows it: the six unmarked and kept, the families marked",
      !allowed.error && LOST.every((n) => sa.get(n)?.marked === false) && FAMILIES_A.every((n) => sa.get(n)?.marked === true), allowed.error?.message);
    await c.query("ROLLBACK TO SAVEPOINT txtest_cap");
    const byEnv = await sync(c, { env: { ...ENV, TAXONOMY_MAX_REMOVALS: "6" } });
    check("TAXONOMY_MAX_REMOVALS=6 allows it too", !byEnv.error, byEnv.error?.message);
    await c.query("ROLLBACK TO SAVEPOINT txtest_cap");
    const flagWins = await sync(c, { env: { ...ENV, TAXONOMY_MAX_REMOVALS: "6" }, argv: ["--max-removals=5"] });
    check("--max-removals=5 wins over TAXONOMY_MAX_REMOVALS=6: refused", /more than 5\)/.test(flagWins.error?.message ?? "") && (await unchanged()), flagWins.error?.message);
    const badEnv = await sync(c, { env: { ...ENV, TAXONOMY_MAX_REMOVALS: "lots" } });
    check("TAXONOMY_MAX_REMOVALS=lots: a warning, 5 used, refused",
      /more than 5\)/.test(badEnv.error?.message ?? "") && badEnv.lines.some((l) => l.startsWith('WARNING: TAXONOMY_MAX_REMOVALS "lots"')) && (await unchanged()),
      badEnv.error?.message);
    await c.query(`UPDATE lead_categories SET on_category_tab = false WHERE name = $1`, [LOST[5]]);
    const five = await sync(c);
    check("5 losing their mark is within the cap (more than 5 is refused): the run writes", !five.error && five.line("cap:").startsWith("cap: 5 losing the mark"),
      five.error?.message ?? five.line("cap:"));
    await c.query("ROLLBACK TO SAVEPOINT txtest_cap");
    // Six marks that move to their family's exact spelling are no loss.
    await c.query(`UPDATE lead_categories SET on_category_tab = false WHERE starts_with(name, $1)`, [PREFIX]);
    await seed(c, FAMILIES_A.map((name) => ({ name: name.toUpperCase(), marked: true })), true);
    await seed(c, FAMILIES_A.map((name) => ({ name })), true);
    const moves = await sync(c);
    check("six marks moving to the exact spelling are no loss: the run writes",
      !moves.error && moves.result?.plan.moved.length === 6 && moves.result?.plan.lost.length === 0, moves.error?.message);
    await c.query("ROLLBACK TO SAVEPOINT txtest_cap");
    await c.query("RELEASE SAVEPOINT txtest_cap");

    for (const [what, env, want, skipped] of [
      ["no GOOGLE_SERVICE_ACCOUNT_B64", { ...ENV, GOOGLE_SERVICE_ACCOUNT_B64: "" }, "taxonomy sync skipped: GOOGLE_SERVICE_ACCOUNT_B64 not set on this service", true],
      ["no TAXONOMY_SHEET_ID", { ...ENV, TAXONOMY_SHEET_ID: undefined }, "taxonomy sync skipped: TAXONOMY_SHEET_ID not set on this service", true],
      ["neither", { DATABASE_URL: url }, "taxonomy sync skipped: GOOGLE_SERVICE_ACCOUNT_B64 and TAXONOMY_SHEET_ID not set on this service", true],
      ["no DATABASE_URL", { ...ENV, DATABASE_URL: "" }, "DATABASE_URL is not set", false],
    ]) {
      const r = await sync(c, { env });
      check(`${what}: refused before any request or connection (${q(want.slice(0, 48))}…)`,
        (r.error?.message ?? "").startsWith(want) && Boolean(r.error?.skipped) === skipped && r.requests.length === 0 && r.connected === 0 && (await unchanged()),
        r.error?.message ?? "no error");
    }
    for (const [argv, want] of [
      [["--dryrun"], /^unknown option --dryrun /],
      [["--prune"], /^--prune works only with --replace/],
      [["--max-removals=-1"], /^--max-removals needs a whole number of 0 or more/],
      [["--max-removals="], /^--max-removals needs a whole number of 0 or more/],
      [["--max-removals", "6"], /^unknown option --max-removals /],
    ]) {
      const r = await sync(c, { argv });
      check(`${argv.join(" ")}: refused before any request`, want.test(r.error?.message ?? "") && r.requests.length === 0 && r.connected === 0, r.error?.message ?? "no error");
    }

    fault = "403";
    const f403 = await sync(c);
    fault = null;
    check("a 403: refused with 'share the sheet', nothing written", /share the sheet with the service account email/.test(f403.error?.message ?? "")
      && f403.connected === 0 && (await unchanged()), f403.error?.message);
    fault = "hang";
    const t0 = Date.now();
    const hung = await sync(c, { timeoutMs: 150 });
    fault = null;
    check("a request that never answers fails at its timeout (0.15 s here, 30 s for real), nothing written",
      /^sheets\.googleapis\.com: no answer in 0\.15 s$/.test(hung.error?.message ?? "") && Date.now() - t0 < 10_000 && hung.connected === 0 && (await unchanged()),
      hung.error?.message ?? "no error");
    fault = "short";
    const short = await sync(c);
    fault = null;
    check("a batchGet answering fewer tabs than asked: refused, nothing written",
      /^the Sheets API answered 8 of the 9 "Category:" tabs asked for/.test(short.error?.message ?? "") && short.connected === 0 && (await unchanged()),
      short.error?.message);
    const failing = await sync(c, {
      argv: ["--max-removals=6"],
      intercept: (sql) => (/^\s*INSERT INTO lead_categories/.test(sql) ? Promise.reject(new Error("made-up write failure")) : null),
    });
    check("a write that fails part-way (an insert, after the unmarks): the whole run is rolled back",
      /made-up write failure/.test(failing.error?.message ?? "") && failing.connected === 1 && (await unchanged()), failing.error?.message ?? "no error");
  });

  // ── D. --dry-run, --replace, --prune, --merge ────────────────────────────

  section("D. --dry-run, --replace, --prune, --merge");
  await rolledBack(async (c) => {
    await stage(c, { marker: true, rows: SEED_A });
    book = BOOK_A;
    const fp0 = await fingerprint(c);
    const dry = await sync(c, { argv: ["--dry-run"] });
    check("dry run: finishes and says it wrote nothing", !dry.error && dry.lines.includes("--dry-run: no DB writes."), dry.error?.message);
    check("dry run: wrote nothing", same(await fingerprint(c), fp0));
    check("dry run: took no lock (another session can take the sync's lock)", (await lockFree()) === true);
    eq("dry run: reads the sheet as a real run does", dry.requests.map((x) => x.kind), ["token", "titles", "batchGet"]);
    const D = (start) => dry.line(`--dry-run: ${start}`);
    eq("dry run: the tabs read, skipped, near-misses and with no name", dry.line("tabs:"),
      'tabs: 17 in the sheet; 9 "Category:" tab(s) read, 3 skipped, 3 near-miss(es), 2 with no name');
    eq("dry run: the families and the new ones", D("families:"), `--dry-run: families: 6; new (2): ${P} Spa, ${P} Kids' Clubs`);
    check("dry run: the renames", D("renamed").startsWith("--dry-run: renamed to the tab's spelling, same row (3):"), D("renamed"));
    check("dry run: the keyword changes", D("keywords changed (4):").includes(`${P} Dental +3 -1 (+dental clinic, +orthodontist, +implants, -old keyword)`), D("keywords"));
    check("dry run: the marks lost, moved and new",
      D("losing the mark").includes("(2)") && D("the mark moves").includes("(1)") && D("marked for the first time (3):").includes(`${P} Yoga`),
      [D("losing"), D("the mark moves"), D("marked for")].join(" / "));
    check("dry run: the rows kept unmarked", D('kept unmarked, on no "Category:" tab (3)').includes(`${P} Hollow Ridge`), D("kept unmarked"));
    eq("dry run: the cap", D("cap:"), "--dry-run: cap: 2 losing the mark, at most 5 in one run: ok");
    const planOf = (p) => p && {
      renames: p.renames.map((u) => [u.from, u.name]), inserts: p.inserts.map((f) => f.name), lost: p.lost.map((r) => r.name),
      moved: p.moved.map((r) => [r.name, r.to]), kept: p.kept.map((r) => r.name).sort(), sameName: p.sameName.map((r) => r.name).sort(),
      keywords: p.updates.map((u) => [u.name, u.keywords]),
    };
    const real = await sync(c);
    check("a real run then does what the dry run said", !real.error && same(planOf(real.result?.plan), planOf(dry.result?.plan)) && Boolean(dry.result?.plan),
      JSON.stringify([planOf(real.result?.plan), planOf(dry.result?.plan)]).slice(0, 600));
  });

  await rolledBack(async (c) => {
    await stage(c, { marker: true, rows: SEED_A });
    await seedLeads(c);
    book = BOOK_A;
    const fp0 = await fingerprint(c);
    const leads0 = await madeUp(c);
    const dry = await sync(c, { argv: ["--replace", "--prune", "--dry-run"] });
    check("--replace --prune --dry-run: the 3 rows it would delete, the prune, the cap on deletions; nothing written",
      !dry.error && dry.line('--dry-run: deleted (--replace), on no "Category:" tab (3):').includes(`${P} Hollow Ridge`)
        && dry.has("--dry-run: --prune: the keyword or ai category of companies and leads holding one of the 3 deleted names would be cleared")
        && dry.line("--dry-run: cap:") === "--dry-run: cap: 3 to delete, at most 5 in one run: ok" && same(await fingerprint(c), fp0)
        && same([...(await madeUp(c)).values()], [...leads0.values()]),
      dry.error?.message ?? dry.lines.filter((l) => /deleted|cap|prune/.test(l)).join(" / "));

    await c.query("SAVEPOINT txtest_extra");
    await seed(c, [1, 2, 3].map((n) => ({ name: `${P} Extra ${n}` })), true);
    const fpx = await fingerprint(c);
    const over = await sync(c, { argv: ["--replace"] });
    check("--replace with 6 rows to delete: refused under the same cap, nothing written",
      /^Refusing to delete 6 rows in one run \(more than 5\)/.test(over.error?.message ?? "") && over.error.message.includes("--replace --max-removals=6")
        && same(await fingerprint(c), fpx), over.error?.message ?? "no error");
    const allowed = await sync(c, { argv: ["--replace", "--max-removals=6"] });
    const sx = await table(c);
    check("--replace --max-removals=6: the 6 deleted", !allowed.error && [1, 2, 3].every((n) => !sx.has(`${P} Extra ${n}`)) && !sx.has(`${P} Hollow Ridge`), allowed.error?.message);
    await c.query("ROLLBACK TO SAVEPOINT txtest_extra");
    await c.query("RELEASE SAVEPOINT txtest_extra");

    await c.query("SAVEPOINT txtest_replace");
    const rep = await sync(c, { argv: ["--replace"] });
    const s = await table(c);
    check('--replace: deletes the rows on no "Category:" tab (Hollow Ridge, Old Family, Pets)',
      !rep.error && [`${P} Hollow Ridge`, `${P} Old Family`, `${P} Pets`].every((n) => !s.has(n)) && rep.has("3 deleted; lead_categories now holds 9 rows."),
      rep.error?.message ?? rep.lines.slice(-1)[0]);
    check("--replace: keeps a family's name in another case (CARS, gym, YOGA), unmarked",
      [`${P} CARS`, `${P} gym`, `${P} YOGA`].every((n) => s.get(n)?.marked === false));
    eq("--replace: the families marked as a default run marks them", [...s.values()].filter((x) => x.marked).map((x) => x.name).sort(), [...FAMILIES_A].sort());
    check("--replace without --prune: no made-up lead or company changed", same([...(await madeUp(c)).values()], [...leads0.values()]));
    await c.query("ROLLBACK TO SAVEPOINT txtest_replace");

    const pr = await sync(c, { argv: ["--replace", "--prune"] });
    const after = await madeUp(c);
    const isCleared = (r) => r && r.category === null && r.subcategory === null && r.additional_category === null && r.category_source === null
      && r.category_confidence === null && r.no_time === true;
    const all = [...LEADS.map((l) => [l.email, l.cleared]), ...COMPANIES.map((co) => [co.domain, co.cleared])];
    check("--prune: clears the keyword- and ai-assigned category of the names the run deleted, in any case (l1, l2, c1)",
      !pr.error && all.filter(([, cl]) => cl).every(([k]) => isCleared(after.get(k))), pr.error?.message ?? JSON.stringify([...after.values()]));
    check("--prune: leaves a manual one, a name no row ever had, a family's and a kept row's as they were",
      all.filter(([, cl]) => !cl).every(([k]) => same(after.get(k), leads0.get(k))), JSON.stringify([...after.values()]));
    check("--prune: its line counts them", pr.has("pruned (--prune): 1 companies and 2 leads had a keyword or ai category among the deleted names; cleared."),
      pr.lines.filter((l) => l.startsWith("pruned")).join(" / "));
    await c.query("RELEASE SAVEPOINT txtest_replace");
  });

  await rolledBack(async (c) => {
    await stage(c, { marker: true, rows: SEED_A });
    book = BOOK_A;
    await c.query("SAVEPOINT txtest_merge");
    const plain = await sync(c);
    const want = await content(c);
    for (const flag of ["--merge", "--no-prune"]) {
      await c.query("ROLLBACK TO SAVEPOINT txtest_merge");
      const r = await sync(c, { argv: [flag] });
      check(`${flag}: accepted; the same writes as a default run (nothing deleted), with a note`,
        !plain.error && !r.error && (await content(c)) === want && r.has("--merge / --no-prune: nothing to change") && r.has("6 other row(s) kept"),
        r.error?.message ?? r.lines.slice(-1)[0]);
    }
    await c.query("RELEASE SAVEPOINT txtest_merge");
  });
}

// ── C. The runner ───────────────────────────────────────────────────────────

section("C. the client-sync runner (scripts/client-sync-cron.mjs) with made-up steps");
{
  const dir = mkdtempSync(path.join(os.tmpdir(), "txtest-runner-"));
  const ranFile = path.join(dir, "ran.txt");
  // The made-up steps' whole environment: no database URL, no key.
  const stepEnv = { PATH: process.env.PATH ?? "", TXTEST_RAN: ranFile };
  const step = (name, js = "", more = {}) => ({
    name,
    chained: true,
    ...more,
    argv: ["-e", `require("node:fs").appendFileSync(process.env.TXTEST_RAN, ${q(`${name}\n`)});${js}`],
  });
  const HANG = "setInterval(() => {}, 1000);";
  const tax = (js = "", more = {}) => step("tax", js, { chained: false, ...more });
  const chain = () => ["a", "b", "c", "d"].map((n) => step(n));
  const ran = () => (existsSync(ranFile) ? readFileSync(ranFile, "utf8").split("\n").filter(Boolean) : []);
  async function fire(steps, opts = {}) {
    rmSync(ranFile, { force: true });
    const lines = [];
    const t0 = Date.now();
    const out = await runSteps(steps, { env: stepEnv, log: (l) => lines.push(l), graceMs: 300, stdio: "ignore", ...opts });
    return { ...out, lines, ran: ran(), ms: Date.now() - t0, state: Object.fromEntries(out.results.map((r) => [r.name, r.state])) };
  }

  const ok = await fire([tax(), ...chain()]);
  check("all ok: every step runs once, in order; ok; the summary line says so and comes last",
    ok.ok && same(ok.ran, ["tax", "a", "b", "c", "d"]) && /^client-sync-cron: ok, 5 steps in \d+ s: tax ok \(\d+ s\), a ok \(\d+ s\), b ok/.test(ok.summary)
      && ok.lines.at(-1) === ok.summary, JSON.stringify(ok.lines));
  check("each step's start and end are logged", ok.lines.filter((l) => /^client-sync-cron: step \d\/5 /.test(l)).length === 5
    && ok.lines.filter((l) => /^client-sync-cron: \w+ ok \(\d+ s\)$/.test(l)).length === 5, JSON.stringify(ok.lines));

  const taxFails = await fire([tax("process.exitCode = 1;"), ...chain()]);
  check("the taxonomy step fails: the rest still run, and the firing fails",
    !taxFails.ok && same(taxFails.ran, ["tax", "a", "b", "c", "d"]) && taxFails.state.tax === "failed" && ["a", "b", "c", "d"].every((n) => taxFails.state[n] === "ok")
      && taxFails.summary.startsWith("client-sync-cron: FAILED (exit 1), 5 steps") && /tax FAILED \(exit 1, \d+ s\)/.test(taxFails.summary), taxFails.summary);

  const taxHangs = await fire([tax(HANG, { killAfterMs: 600 }), ...chain()]);
  check("the taxonomy step still running at its limit is killed (SIGTERM); the rest still run; the firing fails",
    !taxHangs.ok && taxHangs.state.tax === "killed" && taxHangs.results[0].signal === "SIGTERM" && same(taxHangs.ran, ["tax", "a", "b", "c", "d"])
      && /tax killed after \d+ s \(still running at 1 s\)/.test(taxHangs.summary) && taxHangs.ms < 15_000, `${taxHangs.summary} (${taxHangs.ms} ms)`);

  // Its handler is in place long before the kill (node starts in well under the 1.5 s).
  const stubborn = await fire([tax(`process.on("SIGTERM", () => {});${HANG}`, { killAfterMs: 1500 }), step("a")]);
  check("a step that ignores SIGTERM gets SIGKILL after the grace; the next still runs",
    stubborn.state.tax === "killed" && stubborn.results[0].signal === "SIGKILL" && stubborn.state.a === "ok", JSON.stringify(stubborn.results));

  const bFails = await fire([tax(), step("a"), step("b", "process.exit(2);"), step("c"), step("d")]);
  check("a chained step fails: the ones after it do not run (&&), and the firing fails",
    !bFails.ok && same(bFails.ran, ["tax", "a", "b"]) && bFails.state.c === "not run" && bFails.state.d === "not run"
      && /b FAILED \(exit 2, \d+ s\), c not run, d not run$/.test(bFails.summary)
      && bFails.lines.some((l) => l.includes("b FAILED") && l.endsWith("the chained steps after it do not run")), bFails.summary);

  const missing = await fire([tax(), { name: "a", chained: true, argv: [path.join(dir, "no-such-step.mjs")] }, step("b")]);
  check("a step whose script is missing fails (node exits 1) and stops the chain",
    !missing.ok && missing.state.a === "failed" && missing.state.b === "not run" && missing.results[1].code === 1, JSON.stringify(missing.results));

  const stop = new AbortController();
  const poll = setInterval(() => {
    if (ran().includes("a")) {
      clearInterval(poll);
      stop.abort("SIGTERM");
    }
  }, 50);
  const stopped = await fire([tax(), step("a", HANG), step("b")], { signal: stop.signal });
  clearInterval(poll);
  check("a stop (SIGTERM to the runner): the running step is stopped, nothing after it runs, the firing fails",
    !stopped.ok && stopped.state.tax === "ok" && stopped.state.a === "stopped" && stopped.state.b === "not run"
      && /a stopped by SIGTERM after \d+ s, b not run$/.test(stopped.summary), stopped.summary);

  const early = new AbortController();
  early.abort("SIGTERM");
  const none = await fire([tax(), step("a")], { signal: early.signal });
  check("stopped before it starts: nothing runs", same(none.ran, []) && none.results.every((r) => r.state === "not run") && !none.ok, none.summary);

  // The real steps: never run here, only read.
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  eq("the real steps: the taxonomy sync first, then the start command's chain",
    STEPS.map((s) => s.name), ["sync-taxonomy", "sync-clients", "sync-targeting", "coverage-refresh", "filter-cache-refresh"]);
  check("the taxonomy step is not chained and is killed after 5 minutes; the others are chained, with no limit",
    STEPS[0].chained === false && STEPS[0].killAfterMs === 300_000 && TAXONOMY_KILL_MS === 300_000
      && STEPS.slice(1).every((s) => s.chained === true && !s.killAfterMs), JSON.stringify(STEPS));
  check("each step runs its npm script's command (node scripts/<file>), and the file is there",
    STEPS.every((s) => s.argv.length === 1 && path.isAbsolute(s.argv[0]) && existsSync(s.argv[0]) && pkg.scripts[s.name] === `node scripts/${path.basename(s.argv[0])}`),
    JSON.stringify(STEPS.map((s) => [s.name, pkg.scripts[s.name], path.basename(s.argv[0])])));
  eq('package.json: "client-sync-cron" runs the runner', pkg.scripts["client-sync-cron"], "node scripts/client-sync-cron.mjs");
  const src = readFileSync(new URL("./client-sync-cron.mjs", import.meta.url), "utf8");
  check("each step is node and its script, never through a shell", /spawn\(process\.execPath, step\.argv, \{ env, stdio \}\)/.test(src) && !/shell\s*:/.test(src));
  rmSync(dir, { recursive: true, force: true });
}

// ── N. Nothing left ─────────────────────────────────────────────────────────

section("N. nothing reached a network, nothing was left");
check("no request left for the network", net.refused.length === 0, JSON.stringify(net.refused));
check("no Sheets call but the titles and the batchGet (no call per tab)", net.requests.every((r) => r.kind !== "other"),
  JSON.stringify(net.requests.filter((r) => r.kind === "other")));
if (!NO_DB) {
  const left = await leftovers();
  check("nothing of this test is in the database", Object.values(left).every((n) => n === 0), JSON.stringify(left));
  const after = await fingerprint(pool);
  check("lead_categories exactly as before (every row, every column)", same(after, before), `${before.n} rows before, ${after.n} after`);
  check("168's marker columns as before the test", (await markerThere(pool)) === had168);
  check("the sync's lock is free", (await lockFree()) === true);
  await pool.end();
}

console.log(`\n${t.passed} passed, ${t.failed} failed`);
process.exit(t.failed ? 1 : 0);
