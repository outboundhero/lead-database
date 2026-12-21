#!/usr/bin/env node
// Migration 170 (fn_refresh_filter_cache in one scan of leads) against the
// body it replaces (113's), on made-up leads, and the refresh script's
// daily window (scripts/lib/filter-cache-window.mjs).
//
// LOCAL DATABASE ONLY, and it leaves the database exactly as it found it:
// everything runs in ONE transaction that is rolled back (the made-up leads
// at .fctest.example, both function bodies, the cache rows). Run it under the
// shared local-database lock:
//
//   lockf -k <the local-db lock> node --env-file=<local .env.local> scripts/test-filter-cache.mjs
//
//   A. the window: pure
//   B. both bodies over the same leads: every cache row identical
//   C. the expected lists, so both bodies cannot be wrong the same way
//   D. one read of leads instead of eleven or more
//   E. 170 applied twice, called twice in one transaction, its attributes kept
//   Z. rolled back: the function and the leads as they were

import pg from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { refreshWindow } from "./lib/filter-cache-window.mjs";

const url = process.env.DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  console.error("Refusing to run: DATABASE_URL must point at the local database (127.0.0.1 / localhost).");
  process.exit(1);
}
let passed = 0, failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${String(detail).slice(0, 600)}` : ""}`);
};
const section = (s) => console.log(`\n${s}`);

const fnOf = (file) => {
  const sql = readFileSync(fileURLToPath(new URL(`../supabase/migrations/${file}`, import.meta.url)), "utf8");
  const a = sql.indexOf("CREATE OR REPLACE FUNCTION public.fn_refresh_filter_cache()");
  const b = sql.indexOf("$function$;", a);
  if (a < 0 || b < 0) throw new Error(`${file}: no fn_refresh_filter_cache body`);
  return sql.slice(a, b + "$function$;".length);
};
const OLD = fnOf("113_filter_cache_bracket_titles.sql");
const NEW = fnOf("170_filter_cache_single_scan.sql");
const COLS = ["general_industry", "specific_industry", "title", "country", "state", "source", "category",
  "additional_category", "seniority", "esp", "city"];

// ── A. the window ──
section("A. the daily window (pure)");
{
  const at = (iso) => new Date(iso);
  check("06:00 UTC firing is in the window", refreshWindow(at("2026-12-22T06:00:05Z")).open);
  check("08:59 UTC still in it (a slow firing's last step)", refreshWindow(at("2026-12-22T08:59:00Z")).open);
  check("00:00, 12:00 and 18:00 firings are not",
    ["00:00:05", "12:00:05", "18:30:00"].every((t) => !refreshWindow(at(`2026-12-22T${t}Z`)).open));
  check("09:00 is not", !refreshWindow(at("2026-12-22T09:00:00Z")).open);
  check("05:59 is not", !refreshWindow(at("2026-12-22T05:59:59Z")).open);
  check("FILTER_CACHE_HOUR_UTC moves it", refreshWindow(at("2026-12-22T13:10:00Z"), "13").open
    && !refreshWindow(at("2026-12-22T06:10:00Z"), "13").open);
  check("a window across midnight works", refreshWindow(at("2026-12-23T00:30:00Z"), "22").open
    && refreshWindow(at("2026-12-22T23:30:00Z"), "22").open && !refreshWindow(at("2026-12-23T01:00:00Z"), "22").open);
  for (const bad of ["24", "-1", "6.5", "six", ""]) {
    check(`a bad hour (${JSON.stringify(bad)}) falls back to 06`, refreshWindow(at("2026-12-22T06:10:00Z"), bad).open
      && refreshWindow(at("2026-12-22T06:10:00Z"), bad).hour === 6);
  }
  check("it says when it opens", /06:00/.test(refreshWindow(at("2026-12-22T12:00:00Z")).text));
}

const db = new pg.Client({ connectionString: url });
await db.connect();
const before = (await db.query(
  `select md5(pg_get_functiondef('public.fn_refresh_filter_cache()'::regprocedure)) as h,
          (select count(*)::int from leads) as leads,
          (select count(*)::int from filter_options_cache) as cache`)).rows[0];
try {
  await db.query("BEGIN");
  await db.query("SET LOCAL statement_timeout = '300s'");

  // ── made-up leads ──
  const rows = [];
  const add = (n, v) => { for (let i = 0; i < n; i++) rows.push(v); };
  // industries
  add(3, { general_industry: "Construction" });
  add(2, { general_industry: "  Construction  " });          // same value once trimmed
  add(1, { general_industry: "Page Not Found - 404" });       // gate
  add(1, { general_industry: "(555) 123-4567" });             // gate: area code
  add(1, { general_industry: "+1 555 123 4567" });            // gate: phone
  add(1, { general_industry: "\t(555) 1" });                  // gate: \s before the parenthesis
  add(1, { general_industry: "IT" });                         // gate: length 2
  add(1, { general_industry: "   " });                        // empty
  add(1, { general_industry: "Real Estate" });
  add(1, { specific_industry: "Roofing" });
  add(1, { specific_industry: "(212) Roofing" });              // gate
  add(1, { specific_industry: "+1 555 123 4567 Roofing" });   // NOT gated for specific (no phone rule)
  add(1, { specific_industry: "AB" });                         // gate: length 2
  // titles: >= 3 leads, <= 120 characters, JSON arrays split, bracketed text kept
  add(3, { title: "Owner" });
  add(2, { title: "Founder" });                                // 2 leads: out
  add(1, { title: '["Founder", "CEO"]' });                     // Founder -> 3: in; CEO 1 + below
  add(2, { title: "CEO" });                                    // CEO 3: in
  add(3, { title: "[Interim] Chief Operations Officer" });     // bracketed, not JSON: plain text
  add(3, { title: "x".repeat(121) });                           // too long
  add(3, { title: "y".repeat(120) });                           // exactly 120: in
  add(3, { title: '[" ", "VP Sales"]' });                      // a blank element and VP Sales x3
  add(1, { title: "[]" });                                     // an empty JSON array
  add(1, { title: "[null, \"Manager\"]" });                    // a JSON null element
  add(2, { title: "Manager" });                                // Manager 3: in
  add(3, { title: "  Director  " });
  // country, source, category, additional category, seniority
  add(2, { country: "United States" }); add(1, { country: " Canada " }); add(1, { country: "" });
  add(1, { source: "Clay" }); add(1, { source: "Bison" }); add(1, { source: " Clay" });
  add(1, { category: "Plumber" }); add(1, { category: "Electrician" });
  add(1, { additional_category: "Drain cleaning" }); add(1, { additional_category: "  " });
  add(1, { seniority: "Owner" }); add(1, { seniority: "C-Level" });
  // esp: Microsoft and Outlook merge
  add(2, { esp: "Microsoft" }); add(1, { esp: " Outlook " }); add(1, { esp: "Google" }); add(1, { esp: "" });
  // state: geo_admin1 names and codes only, counted
  const geo = (await db.query(`select name, state_code from geo_admin1 order by name limit 2`)).rows;
  if (geo.length < 2) throw new Error("geo_admin1 is empty in this database");
  add(4, { state: geo[0].name }); add(2, { state: ` ${geo[0].state_code} ` }); add(1, { state: geo[1].name });
  add(5, { state: "555-1234 Main St" });                       // junk: out
  add(1, { state: "X" });                                      // one character: out
  // city: >= 5 leads, no digits, 2-60 characters
  add(5, { city: "Springfield" }); add(1, { city: " Springfield " });
  add(4, { city: "Shelbyville" });                             // 4: out
  add(6, { city: "Area 51" });                                 // digits: out
  add(5, { city: "Z" });                                       // one character: out
  add(5, { city: "Q".repeat(61) });                            // too long: out
  add(5, { city: "R".repeat(60) });                            // exactly 60: in
  add(5, { city: "Ünïcödé Town" });
  // a lead with everything empty
  add(2, {});

  const cols = [...COLS];
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const vals = [], args = [];
    chunk.forEach((r, j) => {
      const base = args.length;
      args.push(`fc${i + j}@lead${i + j}.fctest.example`, ...cols.map((c) => r[c] ?? null));
      vals.push(`(${Array.from({ length: cols.length + 1 }, (_, k) => `$${base + k + 1}`).join(",")})`);
    });
    await db.query(`INSERT INTO leads (email, ${cols.join(", ")}) VALUES ${vals.join(", ")}`, args);
  }

  const snapshot = async () => {
    const r = await db.query(
      `select col_name, options, option_counts from filter_options_cache where col_name = any($1::text[]) order by col_name`,
      [COLS]);
    return Object.fromEntries(r.rows.map((x) => [x.col_name, { options: x.options, counts: x.option_counts }]));
  };
  const scans = async () => (await db.query(
    `select coalesce(seq_scan, 0) + coalesce(idx_scan, 0) as n from pg_stat_xact_user_tables where relid = 'public.leads'::regclass`
  )).rows[0]?.n ?? 0;
  const stable = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

  // ── B. both bodies ──
  section("B. the old body (113) and the new one (170) over the same leads");
  await db.query("DELETE FROM filter_options_cache WHERE col_name = any($1::text[])", [COLS]);
  await db.query(OLD);
  let s0 = Number(await scans());
  await db.query("select fn_refresh_filter_cache()");
  const oldScans = Number(await scans()) - s0;
  const oldCache = await snapshot();

  await db.query("DELETE FROM filter_options_cache WHERE col_name = any($1::text[])", [COLS]);
  await db.query(NEW);
  s0 = Number(await scans());
  await db.query("select fn_refresh_filter_cache()");
  const newScans = Number(await scans()) - s0;
  const newCache = await snapshot();

  check("the old body wrote all 11 rows", COLS.every((c) => oldCache[c]), Object.keys(oldCache).join(","));
  check("the new body wrote all 11 rows", COLS.every((c) => newCache[c]), Object.keys(newCache).join(","));
  for (const c of COLS) {
    check(`${c}: options identical`, stable(oldCache[c]?.options) === stable(newCache[c]?.options),
      `old ${stable(oldCache[c]?.options)} new ${stable(newCache[c]?.options)}`);
    check(`${c}: option_counts identical`, stable(oldCache[c]?.counts) === stable(newCache[c]?.counts),
      `old ${stable(oldCache[c]?.counts)} new ${stable(newCache[c]?.counts)}`);
  }

  // ── C. the expected lists ──
  section("C. the expected lists");
  const o = (c) => newCache[c].options;
  check("general_industry: trimmed, gated", stable(o("general_industry")) === stable(["Construction", "Real Estate"]), stable(o("general_industry")));
  check("specific_industry: only the area-code and length gates",
    stable(o("specific_industry")) === stable(["+1 555 123 4567 Roofing", "Roofing"].sort()), stable(o("specific_industry")));
  const t = o("title");
  check("title: 3+ leads kept, 2 dropped, JSON elements counted",
    t.includes("Owner") && t.includes("Founder") && t.includes("CEO") && t.includes("Manager") && t.includes("VP Sales"), stable(t));
  check("title: the bracketed non-JSON title kept as text", t.includes("[Interim] Chief Operations Officer"));
  check("title: 121 characters out, 120 in", !t.includes("x".repeat(121)) && t.includes("y".repeat(120)));
  check("title: trimmed, no blanks, no raw JSON", t.includes("Director") && !t.includes("") && !t.some((x) => x.startsWith('["')));
  check("country", stable(o("country")) === stable(["Canada", "United States"]), stable(o("country")));
  check("source: trimmed duplicates merged", stable(o("source")) === stable(["Bison", "Clay"]), stable(o("source")));
  check("esp: Microsoft and Outlook merged", stable(o("esp")) === stable(["Google", "Microsoft / Outlook"]), stable(o("esp")));
  check("additional_category: blanks out", stable(o("additional_category")) === stable(["Drain cleaning"]));
  const st = newCache.state;
  check("state: geo names and codes, junk and one letter out",
    st.options.includes(geo[0].name) && st.options.includes(geo[0].state_code) && st.options.includes(geo[1].name)
      && !st.options.includes("555-1234 Main St") && !st.options.includes("X"), stable(st.options));
  check("state: counts", st.counts[geo[0].name] === 4 && st.counts[geo[0].state_code] === 2 && st.counts[geo[1].name] === 1
    && !("555-1234 Main St" in st.counts), stable(st.counts));
  const ci = newCache.city;
  check("city: 5+ leads, no digits, 2-60 characters",
    stable(ci.options) === stable(["R".repeat(60), "Springfield", "Ünïcödé Town"].sort((a, b) => (a < b ? -1 : 1)))
      || (ci.options.length === 3 && ci.options.includes("Springfield") && ci.options.includes("R".repeat(60))), stable(ci.options));
  check("city: counts (trimmed duplicates added up)", ci.counts.Springfield === 6 && !("Shelbyville" in ci.counts), stable(ci.counts));

  // ── D. reads of leads ──
  section("D. reads of leads");
  check(`the old body read leads 11 or more times (${oldScans})`, oldScans >= 11, oldScans);
  check(`the new body reads leads once (${newScans})`, newScans === 1, newScans);

  // ── E. idempotence and attributes ──
  section("E. 170 applied twice, called twice, attributes kept");
  await db.query(NEW);
  await db.query("select fn_refresh_filter_cache()");
  await db.query("select fn_refresh_filter_cache()");
  check("called twice in one transaction: same rows", stable(await snapshot()) === stable(newCache));
  const attrs = (await db.query(
    `select prosecdef, proconfig from pg_proc where oid = 'public.fn_refresh_filter_cache()'::regprocedure`)).rows[0];
  check("still SECURITY DEFINER", attrs.prosecdef === true);
  check("still SET statement_timeout 300s", (attrs.proconfig ?? []).includes("statement_timeout=300s"), stable(attrs.proconfig));
  const tmp = (await db.query(`select count(*)::int n from pg_class where relname = '_filter_cache_vals' and relpersistence = 't'`)).rows[0].n;
  check("its temp table is dropped when it returns", tmp === 0, tmp);
} catch (e) {
  check("no error", false, e instanceof Error ? e.stack : e);
} finally {
  await db.query("ROLLBACK").catch(() => {});
}

// ── Z. rolled back ──
section("Z. the database as it was");
const after = (await db.query(
  `select md5(pg_get_functiondef('public.fn_refresh_filter_cache()'::regprocedure)) as h,
          (select count(*)::int from leads) as leads,
          (select count(*)::int from filter_options_cache) as cache`)).rows[0];
check("the function body is the one it found", after.h === before.h);
check("leads and the cache as they were", after.leads === before.leads && after.cache === before.cache, stable2(before, after));
await db.end();
function stable2(a, b) { return `${JSON.stringify(a)} -> ${JSON.stringify(b)}`; }

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
