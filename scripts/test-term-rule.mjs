#!/usr/bin/env node
// Checks for the client term rule (migration 164, 2026-12-17): one rule for
// every matcher of a client's exclusion and inclusion terms. A term of 5
// characters or fewer stands as a whole word (no letter or digit on either
// side, one plural "s", or "es" after s, x, z, ch or sh; a run of spaces in the
// term matches any run of white space; every other character as written); a
// longer term matches anywhere. The SQL helper (fn_exclusion_term_regex, which
// the push gate and the Leads page's 'rule' mode use) and the JavaScript one
// (clientTermTest in scripts/lib/enrich/client-checks.mjs, which the pipeline's
// client_exclusions and client_inclusions use) run one table of made-up cases
// (scripts/fixtures/term-rule-cases.json) and must agree case by case.
//
//   A. no database: every case through clientTermTest; the regular expression
//      it builds; companyTermHit (the rule in the name and industry, whole
//      words in the description for every term); client_exclusions' and
//      client_inclusions' answers and notes
//   B. the SQL helper as the migration file writes it (a temporary copy, in a
//      transaction that is rolled back): every case; every term of the table
//      against every text of it, SQL and JavaScript alike; the documented
//      differences (character tables and case folding), each on its own side;
//      and the two character tables, code point by code point, each as its
//      matcher runs it: Postgres' [[:alnum:]] under ~* against [\p{L}\p{Nd}]
//      under the flags "iu", and Postgres' \s against JavaScript's, which may
//      differ only as the table's "differences" say
//   C. the migration itself, in a transaction that is rolled back: the two
//      functions brought to the bodies it was written from when the local
//      database lags (127's and 141's, from their files), the migration run
//      twice (its guard and its end-state check pass both times, so a re-run
//      passes), its guard refusing a body it was not written from; then the
//      helper's attributes and grants, and made-up clients and leads (tags
//      starting TRTEST_, addresses @term-rule.example): for every term of the
//      table the push gate keeps or refuses each made-up lead as clientTermTest
//      says over the gate's six columns, the Leads filter's 'rule' mode does
//      the same over its seven (company_overview too) and selects the same
//      leads on the include side, and 'contains' still matches inside words;
//      and (C4) the Leads page's client view as the page's own TypeScript
//      builds it (its reducer, normalizeFilterState, buildRpcFilters) sends
//      'rule' and keeps exactly the made-up leads the gate keeps
//
// LOCAL DATABASE ONLY, under the shared local-database lock. Nothing is
// committed: B and C run inside transactions that are rolled back, so the
// local database is left as it was, whether or not 164 is applied to it.
// Nothing reaches a network (fetch refuses every address).
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-term-rule.mjs
//   node scripts/test-term-rule.mjs --no-db      (part A only)

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { checker, dropPaidKeys, localDatabaseUrl, routeLoader } from "./fixtures/test-support.mjs";
import {
  CLIENT_ACTIONS, clientTermTest, companyTermHit, resetClientChecks, shortTermSource, TERM_FLAGS, WHOLE_WORD_MAX, WORD_CHAR,
} from "./lib/enrich/client-checks.mjs";

const NO_DB = process.argv.includes("--no-db");
dropPaidKeys();
let refused = 0;
globalThis.fetch = async () => {
  refused++;
  throw Object.assign(new TypeError("fetch failed: test-term-rule allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const t0 = Date.now();
const count = checker();
const { check, section } = count;
const source = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const TABLE = JSON.parse(source("scripts/fixtures/term-rule-cases.json"));
const CASES = TABLE.cases;
const DIFFS = TABLE.differences;
const jsHit = (term, text) => {
  const test = clientTermTest(term);
  return test ? test(text) : false;
};
const show = (s) => JSON.stringify(s);

// ── A. JavaScript ─────────────────────────────────────────────────────────────
section("A1. Every case of the table through clientTermTest");
{
  const wrong = CASES.filter((c) => jsHit(c.term, c.text) !== c.hit);
  check(`all ${CASES.length} cases answer as the table says`, CASES.length >= 200 && wrong.length === 0,
    wrong.slice(0, 8).map((c) => `${show(c.term)} in ${show(c.text)}: want ${c.hit}`).join("; "));
  const groups = [...new Set(CASES.map((c) => c.group))];
  for (const g of groups) {
    const of = CASES.filter((c) => c.group === g);
    check(`  ${g} (${of.length})`, of.every((c) => jsHit(c.term, c.text) === c.hit));
  }
  const wrongDiff = DIFFS.cases.filter((c) => jsHit(c.term, c.text) !== c.javascript);
  check("the documented differences answer as the table says for JavaScript", DIFFS.cases.length >= 5 && wrongDiff.length === 0, show(wrongDiff));
}

section("A2. The regular expression and the 5-character line");
check("a letter or digit is \\p{L} or \\p{Nd} (not \\p{No}, \\p{Nl} or a mark), and the line is 5 characters", WORD_CHAR === "[\\p{L}\\p{Nd}]" && WHOLE_WORD_MAX === 5);
check("a short term: no letter or digit before or after, an optional s",
  shortTermSource("bar") === "(?<![\\p{L}\\p{Nd}])bars?(?![\\p{L}\\p{Nd}])", shortTermSource("bar"));
check("es after s, x, z, ch and sh, and only there",
  ["bus", "box", "quiz", "lunch", "dish", "glass"].every((t) => shortTermSource(t).includes(`${t}(?:es)?(?!`)) &&
    ["bar", "spa", "deli", "party", "hoa"].every((t) => shortTermSource(t).includes(`${t}s?(?!`)));
check("spaces inside become \\s+, metacharacters are escaped, the rest is as written",
  shortTermSource("pre k").includes("pre\\s+ks?") && shortTermSource("a+b").includes("a\\+bs?") && shortTermSource("at&t").includes("at&ts?") &&
    shortTermSource("co-op").includes("co-ops?") && shortTermSource("(c)").includes("\\(c\\)s?"));
check("counted on the trimmed term, every character: 5 is short, 6 is not (spaces and punctuation count)",
  shortTermSource("hotel") !== null && shortTermSource("hostel") === null && shortTermSource("a & b") !== null && shortTermSource("at & t") === null &&
    shortTermSource("  bar  ") === shortTermSource("bar") && shortTermSource("naïve") !== null && shortTermSource("café") !== null);
check("a blank term has no expression and no test", shortTermSource("") === null && shortTermSource("   ") === null && clientTermTest("") === null &&
  clientTermTest("  ") === null && clientTermTest(null) === null);
check("one test per term, kept", clientTermTest("bar") === clientTermTest("bar") && clientTermTest("cleaning") === clientTermTest("cleaning"));
check("a test takes any value: null and numbers are read as text", clientTermTest("bar")(null) === false && clientTermTest("12")(12) === true);
check("every expression compiles under the u flag (JavaScript refuses a needless escape there)",
  [...new Set(CASES.map((c) => c.term))].every((t) => { const s = shortTermSource(t); try { return s === null || new RegExp(s, TERM_FLAGS) instanceof RegExp; } catch { return false; } }));

section("A3. companyTermHit: the rule in the name and industry, whole words in the description");
{
  const terms = ["pub", "bar", "cleaning", "pre k"];
  check('"pub" in "Riverside Public Library", "bar" in "Joe\'s Barbershop": no hit in the name or industry',
    companyTermHit({ company: "Riverside Public Library", industry: "Joe's Barbershop" }, terms) === null);
  check("a whole word in the name, with its label",
    show(companyTermHit({ company: "Joe's Pub & Grill", industry: "" }, terms)) === show({ term: "pub", label: "company name" }));
  check("a plural in the industry",
    show(companyTermHit({ company: "Acme", industry: "Sports Bars" }, terms)) === show({ term: "bar", label: "industry" }));
  check("a long term anywhere in the name",
    show(companyTermHit({ company: "Drycleaning Express", industry: "" }, terms)) === show({ term: "cleaning", label: "company name" }));
  check("the name is read as the database holds it (the first \"|\" part, spaces collapsed)",
    show(companyTermHit({ company: "Acme | Pub Supply", industry: "" }, terms)) === "null" &&
      show(companyTermHit({ company: "Pre   K | Acme", industry: "" }, terms)) === show({ term: "pre k", label: "company name" }));
  check("the first term in the list's order wins, the name before the industry",
    show(companyTermHit({ company: "Bar Pub", industry: "Pub" }, ["pub", "bar"])) === show({ term: "pub", label: "company name" }) &&
      show(companyTermHit({ company: "Bar Pub", industry: "Pub" }, ["bar", "pub"])) === show({ term: "bar", label: "company name" }));
  check("the description: every term as whole words, so a long term no longer matches inside a word there",
    companyTermHit({ company: "Acme", industry: "", description: "Drycleaning and laundry" }, terms) === null &&
      show(companyTermHit({ company: "Acme", industry: "", description: "Commercial cleaning since 1990" }, terms)) === show({ term: "cleaning", label: "company description" }) &&
      companyTermHit({ company: "Acme", industry: "", description: "A publicly traded company" }, terms) === null);
  check("a blank term in the list matches nothing", companyTermHit({ company: "Acme", industry: "Dental" }, ["", "  "]) === null);
}

section("A4. client_exclusions and client_inclusions use it, and say how it matched");
{
  /** A fake database whose client_targeting holds one row per tag. */
  const dbWith = (rows) => ({
    async query(_sql, params) {
      const r = rows[params?.[0]];
      return { rows: [{ read_at: new Date(), client_tag: r ? params[0] : null, include_terms: r?.include_terms ?? [], exclude_terms: r?.exclude_terms ?? [], countries: [], include_locations: [], exclude_locations: [], commercial_cleaning: false }] };
    },
  });
  const run = async (action, tag, row, inputs) => {
    resetClientChecks();
    return CLIENT_ACTIONS[action].run({ inputs, table: { client_tag: tag }, row: { next_run_at: new Date() }, db: dbWith({ [tag]: row }) });
  };
  const ex = { exclude_terms: ["pub", "Bar ", "drycleaning"] };
  const clear = await run("client_exclusions", "TRTEST_X", ex, { company: "Republic Glass Works", industry: "Joe's Barbershop" });
  check('exclusions: "Republic Glass Works" and "Joe\'s Barbershop" are clear of "pub" and "bar"', clear.status === "empty", show(clear));
  const word = await run("client_exclusions", "TRTEST_X", ex, { company: "Sports Bar & Grill", industry: "" });
  check("a short term: excluded, the note says it matched as a whole word", word.status === "done" && word.display === '"bar" in the company name' &&
    /as a whole word/.test(word.note) && /5 characters or fewer/.test(word.note), show(word));
  const any = await run("client_exclusions", "TRTEST_X", ex, { company: "Acme", industry: "Drycleaning Services" });
  check("a long term: excluded, the note says it matched anywhere", any.status === "done" && any.display === '"drycleaning" in the industry' &&
    /anywhere in the text/.test(any.note) && /6 characters or more/.test(any.note), show(any));
  const inc = { include_terms: ["spa", "dentistry"] };
  const incNo = await run("client_inclusions", "TRTEST_I", inc, { company: "Aerospace Machining", industry: "" });
  check('inclusions: "spa" does not let "Aerospace Machining" through', incNo.status === "done" && incNo.value === false, show(incNo));
  const incYes = await run("client_inclusions", "TRTEST_I", inc, { company: "Acme", industry: "Day Spas" });
  check('... and lets "Day Spas" through, naming the term', incYes.status === "done" && incYes.value === true && incYes.display === '"spa" in the industry', show(incYes));
  const incLong = await run("client_inclusions", "TRTEST_I", inc, { company: "Family Dentistry Group", industry: "" });
  check("... and a long inclusion term anywhere", incLong.value === true && incLong.display === '"dentistry" in the company name', show(incLong));
}

if (NO_DB) finish();

// ── B. The SQL helper ─────────────────────────────────────────────────────────
const url = localDatabaseUrl();
const pool = new pg.Pool({ connectionString: url, max: 2 });
// The Leads page's own code (its TypeScript, compiled as it is imported), for C4.
const { srcModule } = routeLoader(randomUUID());
const web = {
  ...(await srcModule("lib/hooks/use-filters.ts")),
  ...(await srcModule("types/filters.ts")),
  ...(await srcModule("lib/filters/build-rpc-filters.ts")),
};
const MIGRATION_FILE = readdirSync(new URL("../supabase/migrations/", import.meta.url)).find((f) => /^\d+_client_term_rule\.sql$/.test(f));
const MIGRATION = MIGRATION_FILE ? source(`supabase/migrations/${MIGRATION_FILE}`) : "";
const NUM = MIGRATION_FILE?.split("_")[0] ?? "164"; // a placeholder number until the push: its messages say "<NUM>: ..."
check(`the migration file is there (${MIGRATION_FILE ?? "missing"})`, Boolean(MIGRATION));

/** The helper's CREATE statement in the migration file, made a temporary function. */
function tempHelper() {
  const at = MIGRATION.indexOf("CREATE OR REPLACE FUNCTION public.fn_exclusion_term_regex(");
  const end = MIGRATION.indexOf("$fn$;", at);
  if (at < 0 || end < 0) throw new Error("the migration holds no fn_exclusion_term_regex");
  return MIGRATION.slice(at, end + 5).replace("public.fn_exclusion_term_regex(", "pg_temp.fn_exclusion_term_regex(");
}

/** text ~* regex for each pair, in one statement: [{ hit, rx }]. */
async function sqlHits(db, fn, pairs) {
  const { rows } = await db.query(
    `SELECT u.i, (u.txt ~* ${fn}(u.term)) IS TRUE AS hit, ${fn}(u.term) AS rx
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY u(term, txt, i) ORDER BY u.i`,
    [pairs.map((p) => p.term), pairs.map((p) => p.text)]
  );
  return rows;
}

const codes = (ranges) => ranges.flatMap((r) => {
  const [a, b = a] = r.split("-").map((h) => parseInt(h, 16));
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
});

{
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(tempHelper());

    section("B1. Every case of the table through the SQL helper (the migration's own text)");
    const got = await sqlHits(db, "pg_temp.fn_exclusion_term_regex", CASES);
    const wrong = CASES.filter((c, i) => got[i].hit !== c.hit);
    check(`all ${CASES.length} cases answer as the table says`, wrong.length === 0,
      wrong.slice(0, 8).map((c) => `${show(c.term)} in ${show(c.text)}: want ${c.hit}`).join("; "));
    const disagree = CASES.filter((c, i) => got[i].hit !== jsHit(c.term, c.text));
    check("SQL and JavaScript agree on every one of them", disagree.length === 0, show(disagree.slice(0, 5)));
    const diffGot = await sqlHits(db, "pg_temp.fn_exclusion_term_regex", DIFFS.cases);
    check("the documented differences answer as the table says for Postgres (and so differ from JavaScript)",
      DIFFS.cases.every((c, i) => diffGot[i].hit === c.postgres && c.postgres !== c.javascript), show(diffGot));
    const { rows: [blank] } = await db.query(`SELECT pg_temp.fn_exclusion_term_regex('') AS a, pg_temp.fn_exclusion_term_regex(E' \\t ') AS b, pg_temp.fn_exclusion_term_regex(NULL) AS c`);
    check("a blank term gives no regex (string_agg leaves it out)", blank.a === null && blank.b === null && blank.c === null, show(blank));
    const { rows: [long] } = await db.query(
      `SELECT bool_and(pg_temp.fn_exclusion_term_regex(t) = public.fn_regex_escape(t)) AS same FROM unnest($1::text[]) t WHERE char_length(btrim(t)) > 5`,
      [[...new Set(CASES.map((c) => c.term))]]
    );
    check("a term of 6 characters or more is fn_regex_escape's substring match, unchanged since 093", long.same === true);
    const { rows: [rx] } = await db.query(`SELECT pg_temp.fn_exclusion_term_regex('bar') AS bar, pg_temp.fn_exclusion_term_regex('bus') AS bus, pg_temp.fn_exclusion_term_regex('pre k') AS prek`);
    check("the short-term expression, written out", rx.bar === "(?<![[:alnum:]])bars?(?![[:alnum:]])" && rx.bus === "(?<![[:alnum:]])bus(?:es)?(?![[:alnum:]])" &&
      rx.prek === "(?<![[:alnum:]])pre\\s+ks?(?![[:alnum:]])", show(rx));

    section("B2. Every term of the table against every text of it: SQL = JavaScript");
    const terms = [...new Set(CASES.map((c) => c.term))];
    const texts = [...new Set(CASES.map((c) => c.text))];
    const pairs = terms.flatMap((term) => texts.map((text) => ({ term, text })));
    const all = await sqlHits(db, "pg_temp.fn_exclusion_term_regex", pairs);
    const differ = pairs.filter((p, i) => all[i].hit !== jsHit(p.term, p.text));
    check(`${terms.length} terms x ${texts.length} texts = ${pairs.length} pairs, ${all.filter((r) => r.hit).length} hits, no disagreement`,
      pairs.length > 10_000 && differ.length === 0, show(differ.slice(0, 6)));

    section("B3. The character tables, code point by code point, each as its matcher runs it");
    // One character per code point: 1 yes, 0 no, - a surrogate (no character). Case-insensitive (~*), as the gate
    // and the Leads filter match; JavaScript's class with the flags clientTermTest builds its expressions with
    // (TERM_FLAGS, "iu"), since "i" widens a class to every character that folds into it.
    const bits = async (cls) => (await db.query(
      `SELECT string_agg(CASE WHEN cp BETWEEN 55296 AND 57343 THEN '-' WHEN chr(cp) ~* $1 THEN '1' ELSE '0' END, '' ORDER BY cp) AS b
         FROM generate_series(1, 1114111) cp`, [cls])).rows[0].b;
    const word = new RegExp(`^${WORD_CHAR}$`, TERM_FLAGS);
    check('the matcher\'s flags are "iu"', TERM_FLAGS === "iu" && clientTermTest("Bar")("SPORTS BARS") === true);
    const alnum = await bits("[[:alnum:]]");
    const pgOnly = [];
    const jsOnly = [];
    for (let i = 0; i < alnum.length; i++) {
      if (alnum[i] === "-") continue;
      const js = word.test(String.fromCodePoint(i + 1));
      if (alnum[i] === "1" && !js) pgOnly.push(i + 1);
      if (alnum[i] === "0" && js) jsOnly.push(i + 1);
    }
    const hex = (cps) => cps.slice(0, 12).map((c) => c.toString(16).toUpperCase()).join(" ");
    check("no character is a letter or digit to Postgres and a word break to JavaScript", pgOnly.length === 0, hex(pgOnly));
    const allowed = new Set(codes(DIFFS.javascript_only_word_ranges));
    const unlisted = jsOnly.filter((c) => !allowed.has(c));
    check(`JavaScript's extra word characters (${jsOnly.length}) are only U+0345 and the letters and digits Unicode 16.0 added, as the table lists`,
      unlisted.length === 0 && jsOnly.includes(0x345),
      `not listed: ${hex(unlisted)} (a newer Unicode in Node or the database: check the GMaps copy, then update the list)`);
    const keys = ["00B2", "00B9", "00BC", "00BD", "2160", "216B", "2460", "0301", "200B", "00AD", "005F"];
    check("superscripts, fractions, Roman numerals, circled digits, combining marks, format characters and \"_\" are word breaks to both",
      keys.every((h) => alnum[parseInt(h, 16) - 1] === "0" && !word.test(String.fromCodePoint(parseInt(h, 16)))));
    check("... but for U+0345, a combining Greek mark: a break to Postgres, a letter to JavaScript, whose \"i\" folds it to iota (the class without \"i\" leaves it out)",
      alnum[0x345 - 1] === "0" && word.test(String.fromCodePoint(0x345)) && !new RegExp(`^${WORD_CHAR}$`, "u").test(String.fromCodePoint(0x345)));
    check("letters and digits of other scripts are word characters to both",
      ["00E9", "00DF", "0431", "03B1", "4E2D", "0661", "096D", "FF10", "0130"].every((h) => alnum[parseInt(h, 16) - 1] === "1" && word.test(String.fromCodePoint(parseInt(h, 16)))));
    const space = await bits("\\s");
    const pgSpaceOnly = [];
    const jsSpaceOnly = [];
    for (let i = 0; i < space.length; i++) {
      if (space[i] === "-") continue;
      const js = /^\s$/u.test(String.fromCodePoint(i + 1));
      if (space[i] === "1" && !js) pgSpaceOnly.push(i + 1);
      if (space[i] === "0" && js) jsSpaceOnly.push(i + 1);
    }
    check("white space (\\s) differs only as the table says: U+001C-U+001F and U+0085 in Postgres, U+FEFF in JavaScript",
      show(pgSpaceOnly) === show(codes(DIFFS.postgres_only_space)) && show(jsSpaceOnly) === show(codes(DIFFS.javascript_only_space)),
      `Postgres only ${hex(pgSpaceOnly)}; JavaScript only ${hex(jsSpaceOnly)}`);
    check("the tab, the no-break space and the ideographic space are white space to both",
      ["0009", "00A0", "3000"].every((h) => space[parseInt(h, 16) - 1] === "1" && /^\s$/u.test(String.fromCodePoint(parseInt(h, 16)))));
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    db.release();
  }
}

// ── C. The migration, rolled back ────────────────────────────────────────────
const bodyMd5 = `SELECT md5(regexp_replace(btrim(p.prosrc), '\\s+', ' ', 'g')) AS h FROM pg_proc p WHERE p.oid = $1::regprocedure`;
/** A CREATE OR REPLACE FUNCTION statement out of a migration file. */
function statementOf(text, sig) {
  const at = text.indexOf(`CREATE OR REPLACE FUNCTION public.${sig}`);
  const open = text.indexOf("AS $function$", at);
  const close = text.indexOf("$function$", open + "AS $function$".length);
  const end = text.indexOf(";", close);
  if (at < 0 || open < 0 || close < 0 || end < 0) throw new Error(`no ${sig} in the file`);
  return text.slice(at, end + 1);
}
/** The migration without its own BEGIN, COMMIT and NOTIFY, to run inside a transaction of the test's. */
function migrationBody() {
  let m = MIGRATION;
  for (const line of ["BEGIN;", "COMMIT;", "NOTIFY pgrst, 'reload schema';"]) {
    const re = new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m");
    if ((m.match(new RegExp(re.source, "gm")) ?? []).length !== 1) throw new Error(`the migration should hold "${line}" once`);
    m = m.replace(re, "");
  }
  return m;
}
const hashesIn = (sigHint) => {
  const m = new RegExp(`${sigHint} IN \\('([0-9a-f]{32})', '([0-9a-f]{32})'\\)`).exec(MIGRATION);
  return m ? [m[1], m[2]] : [];
};
const GATE_COLUMNS = ["category", "subcategory", "additional_category", "company", "general_industry", "specific_industry"];
const DOMAIN = "term-rule.example";
const TAG = "TRTEST_";

{
  const db = await pool.connect();
  const notices = [];
  db.on("notice", (n) => notices.push(n.message));
  try {
    await db.query("BEGIN");
    section("C1. The migration runs, twice, and refuses a body it was not written from");
    const [gateLive, gateNew] = hashesIn("h_elig");
    const [filterLive, filterNew] = hashesIn("h_filter");
    check("its guard names the live bodies (127's gate, 141's Leads filter) and its own", gateLive === "99f93d5a8d5c99d5a3f3444f5d355f4a" &&
      filterLive === "12bff1a8d5ff68c171ebb08f31d974c5" && /^[0-9a-f]{32}$/.test(gateNew ?? "") && /^[0-9a-f]{32}$/.test(filterNew ?? ""));
    // The local database may lag production: bring the two functions to the bodies the migration was written from.
    const gateNow = (await db.query(bodyMd5, ["public.fn_client_eligibility_conditions(text)"])).rows[0].h;
    const filterNow = (await db.query(bodyMd5, ["public.fn_lead_filter_conditions(jsonb)"])).rows[0].h;
    if (![gateLive, gateNew].includes(gateNow)) await db.query(statementOf(source("supabase/migrations/127_fit_gate.sql"), "fn_client_eligibility_conditions(p_tag text)"));
    if (![filterLive, filterNew].includes(filterNow)) await db.query(source("supabase/migrations/141_job_title_exclude_not_exists.sql"));
    const before = (await db.query(bodyMd5, ["public.fn_client_eligibility_conditions(text)"])).rows[0].h;
    console.log(`        (local bodies: gate ${gateNow === gateLive ? "127's" : gateNow === gateNew ? "already 164's" : "brought to 127's"}, ` +
      `Leads filter ${filterNow === filterLive ? "141's" : filterNow === filterNew ? "already 164's" : "brought to 141's"})`);
    /** One run of the migration in a savepoint: null, or the error it raised (and then nothing of it is kept). */
    const runMigration = async () => {
      await db.query("SAVEPOINT m164");
      try {
        await db.query(migrationBody());
        await db.query("DROP TABLE _term_rule_clients, _term_rule_before, _term_rule_attrs"); // ON COMMIT DROP: as a commit would
        await db.query("RELEASE SAVEPOINT m164");
        return null;
      } catch (e) {
        await db.query("ROLLBACK TO SAVEPOINT m164");
        return e.message;
      }
    };
    await db.query("SAVEPOINT foreign_body");
    await db.query(statementOf(source("supabase/migrations/093_client_exclusions_contains.sql"), "fn_client_eligibility_conditions(p_tag text)"));
    const refusedRun = await runMigration();
    await db.query("ROLLBACK TO SAVEPOINT foreign_body");
    check("over a body it was not written from (093's gate) it refuses and changes nothing", (refusedRun ?? "").startsWith(`${NUM}: the live bodies differ from 127/141`), refusedRun);
    check("... the gate is as it was", (await db.query(bodyMd5, ["public.fn_client_eligibility_conditions(text)"])).rows[0].h === before);
    const first = await runMigration();
    check("it runs: guard, functions, grants and its end-state check over every local client", first === null, first);
    if (first !== null) throw new Error("the migration did not run, so part C stops here");
    check("... its end-state check reports what it checked", notices.some((n) => new RegExp(`^${NUM}: \\d+ clients checked; the term rule changed the gate of \\d+ of them$`).test(n)), show(notices));
    console.log(`        (${notices.at(-1)})`);
    check("... and leaves its own bodies in place", (await db.query(bodyMd5, ["public.fn_client_eligibility_conditions(text)"])).rows[0].h === gateNew &&
      (await db.query(bodyMd5, ["public.fn_lead_filter_conditions(jsonb)"])).rows[0].h === filterNew);
    const second = await runMigration();
    check("run again (a re-run after it committed): it passes again", second === null, second);
    const lastNotice = notices.at(-1) ?? "";
    check("... and the second time the term rule changes no client's gate", /changed the gate of 0 of them$/.test(lastNotice), lastNotice);

    section("C2. The helper: IMMUTABLE, the migration's text, for postgres and service_role only");
    const { rows: [h] } = await db.query(
      `SELECT p.provolatile, p.prosecdef, p.proisstrict, p.proparallel, pg_get_userbyid(p.proowner) AS owner,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
         FROM pg_proc p WHERE p.oid = 'public.fn_exclusion_term_regex(text)'::regprocedure`
    );
    check("IMMUTABLE, STRICT, PARALLEL SAFE, owned by postgres, not SECURITY DEFINER", h.provolatile === "i" && h.proisstrict && h.proparallel === "s" && h.owner === "postgres" && !h.prosecdef, show(h));
    check("anon and authenticated may not run it; service_role may", !h.anon && !h.auth && h.service, show(h));
    await db.query(tempHelper());
    const { rows: [same] } = await db.query(
      `SELECT bool_and(public.fn_exclusion_term_regex(t) IS NOT DISTINCT FROM pg_temp.fn_exclusion_term_regex(t)) AS ok FROM unnest($1::text[]) t`,
      [[...new Set(CASES.map((c) => c.term)), "", " "]]
    );
    check("the installed helper gives the file's regex for every term of the table", same.ok === true);

    section("C3. Made-up clients and leads: the gate and the Leads filter against clientTermTest");
    const terms = [...new Set(CASES.map((c) => c.term))];
    const texts = [...new Set(CASES.map((c) => c.text))].filter((t) => t.trim());
    // One lead per text, the text in one of the gate's six columns in turn; a second set with the text only in
    // company_overview, which the Leads filter reads and the gate does not.
    const leads = [];
    for (const [i, text] of texts.entries()) {
      for (const where of [GATE_COLUMNS[i % GATE_COLUMNS.length], "company_overview"]) {
        const email = `trtest-${leads.length}@${DOMAIN}`;
        const { rows: [r] } = await db.query(
          `INSERT INTO leads (email, country_code, ${where}) VALUES ($1, 'US', $2) RETURNING id, ${[...GATE_COLUMNS, "company_overview"].join(", ")}`,
          [email, text]
        );
        leads.push({ id: r.id, where, row: r });
      }
    }
    const ids = leads.map((l) => l.id);
    const tagOf = (i) => `${TAG}${String(i).padStart(3, "0")}`;
    for (const [i, term] of terms.entries()) {
      await db.query(
        `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, require_location)
         VALUES ($1, '{US}', '[]', '[]', $2, false)`,
        [tagOf(i), [term]]
      );
    }
    const pick = async (conds) => new Set((await db.query(`SELECT l.id FROM leads l WHERE l.id = ANY($1::uuid[]) AND ${conds.join(" AND ")}`, [ids])).rows.map((r) => r.id));
    const filter = async (f) => (await db.query(`SELECT public.fn_lead_filter_conditions($1::jsonb) AS c`, [JSON.stringify(f)])).rows[0].c;
    const hitsIn = (lead, term, columns) => columns.some((c) => jsHit(term, lead.row[c] ?? ""));
    let gateWrong = [];
    let ruleWrong = [];
    let includeWrong = [];
    let refusedSomewhere = 0;
    for (const [i, term] of terms.entries()) {
      const gate = await pick((await db.query(`SELECT public.fn_client_eligibility_conditions($1) AS c`, [tagOf(i)])).rows[0].c);
      const rule = await pick(await filter({ categorySearch: { include: [], exclude: [term], excludeMode: "rule" } }));
      const inc = await pick(await filter({ categorySearch: { include: [term], exclude: [], includeMode: "rule" } }));
      for (const l of leads) {
        const inGate = hitsIn(l, term, GATE_COLUMNS);
        const inAll = hitsIn(l, term, [...GATE_COLUMNS, "company_overview"]);
        if (gate.has(l.id) === inGate) gateWrong.push(`${show(term)} / ${show(l.row[l.where])} (${l.where})`);
        if (rule.has(l.id) === inAll) ruleWrong.push(`${show(term)} / ${show(l.row[l.where])} (${l.where})`);
        if (inc.has(l.id) !== inAll) includeWrong.push(`${show(term)} / ${show(l.row[l.where])} (${l.where})`);
        if (inGate) refusedSomewhere++;
      }
    }
    check(`the push gate keeps or refuses each of ${leads.length} made-up leads for each of ${terms.length} made-up clients as clientTermTest says (six columns)`,
      gateWrong.length === 0 && refusedSomewhere > 100, gateWrong.slice(0, 6).join("; "));
    check("the Leads filter's 'rule' mode, exclude side: the same, over its seven columns (company_overview too)", ruleWrong.length === 0, ruleWrong.slice(0, 6).join("; "));
    check("... include side: exactly the leads the rule matches", includeWrong.length === 0, includeWrong.slice(0, 6).join("; "));
    const overviewOnly = leads.filter((l) => l.where === "company_overview" && jsHit("bar", l.row.company_overview));
    const gateBar = await pick((await db.query(`SELECT public.fn_client_eligibility_conditions($1) AS c`, [tagOf(terms.indexOf("bar"))])).rows[0].c);
    const ruleBar = await pick(await filter({ categorySearch: { include: [], exclude: ["bar"], excludeMode: "rule" } }));
    check("company_overview: the gate does not read it, the Leads filter does (a known difference, the column is empty today)",
      overviewOnly.length > 5 && overviewOnly.every((l) => gateBar.has(l.id) && !ruleBar.has(l.id)));
    const byText = (t, where) => leads.find((l) => l.where === where && l.row[where] === t);
    const barber = byText("Joe's Barbershop", "company_overview");
    const containsBar = await pick(await filter({ categorySearch: { include: [], exclude: ["bar"], excludeMode: "contains" } }));
    check("'contains' mode is unchanged: \"bar\" still refuses \"Joe's Barbershop\" there, where 'rule' keeps it",
      Boolean(barber) && !containsBar.has(barber.id) && ruleBar.has(barber.id));
    const matchRule = await filter({ categorySearch: { include: ["bar"], exclude: ["pub"], matchMode: "rule" } });
    const sidesRule = await filter({ categorySearch: { include: ["bar"], exclude: ["pub"], includeMode: "rule", excludeMode: "rule" } });
    check("matchMode 'rule' is both sides' 'rule'", show(matchRule) === show(sidesRule));
    const apply = await filter({ applyClientTargeting: tagOf(terms.indexOf("pub")) });
    const gatePub = (await db.query(`SELECT public.fn_client_eligibility_conditions($1) AS c`, [tagOf(terms.indexOf("pub"))])).rows[0].c;
    check("applyClientTargeting on the Leads page carries the gate's conditions", gatePub.every((c) => apply.includes(c)));

    section("C4. The Leads page's client view, built by the page's own code, keeps exactly what the gate keeps");
    // What the page sends for a selected client: its reducer's APPLY_CLIENT_TARGETING with the patch leads/page.tsx
    // makes from the client's rules, the page state as JSON through normalizeFilterState (as every server route reads
    // it: the count, exports, send-preview, the direct push, push-batch), then buildRpcFilters. Every read built from
    // it applies its exclusion, and the sending ones AND it with the gate, so a different rule there drops leads the
    // gate lets through.
    const pageFilters = (patch) =>
      web.buildRpcFilters(web.normalizeFilterState(JSON.parse(JSON.stringify(
        web.filterReducer(web.DEFAULT_FILTER_STATE, { type: "APPLY_CLIENT_TARGETING", patch: { locations: { include: [], exclude: [] }, keywordExclude: [], ...patch } })))));
    const gateLeads = leads.filter((l) => l.where !== "company_overview");
    const none = await pick(await filter(pageFilters({ categorySearchInclude: [], categorySearchExclude: [] })));
    check("the page's filters with no terms keep every made-up lead (so only the terms can tell the page and the gate apart)", leads.every((l) => none.has(l.id)));
    const pageWrong = [];
    const pageIncludeWrong = [];
    let modes = true;
    for (const [i, term] of terms.entries()) {
      const { rows: [row] } = await db.query(`SELECT include_terms, exclude_terms FROM client_targeting WHERE client_tag = $1`, [tagOf(i)]);
      const f = pageFilters({ categorySearchInclude: row.include_terms ?? [], categorySearchExclude: row.exclude_terms ?? [] });
      if (f.categorySearch?.excludeMode !== "rule") modes = false;
      const page = await pick(await filter(f));
      const gate = await pick((await db.query(`SELECT public.fn_client_eligibility_conditions($1) AS c`, [tagOf(i)])).rows[0].c);
      for (const l of gateLeads) if (page.has(l.id) !== gate.has(l.id)) pageWrong.push(`${show(term)} / ${show(l.row[l.where])} (${l.where})`);
      const inc = await pick(await filter(pageFilters({ categorySearchInclude: [term], categorySearchExclude: [] })));
      for (const l of leads) if (inc.has(l.id) !== hitsIn(l, term, [...GATE_COLUMNS, "company_overview"])) pageIncludeWrong.push(`${show(term)} / ${show(l.row[l.where])} (${l.where})`);
    }
    check(`picking a client sends its terms in 'rule' mode (each of the ${terms.length} made-up clients)`, modes);
    check(`... and the page then keeps exactly the made-up leads the gate keeps, for every one of them (${gateLeads.length} leads, the text in one of the gate's six columns)`,
      pageWrong.length === 0, pageWrong.slice(0, 6).join("; "));
    check("... include side: a client's include term selects exactly the leads the rule matches in one of the seven columns",
      pageIncludeWrong.length === 0, pageIncludeWrong.slice(0, 6).join("; "));
    const barTag = tagOf(terms.indexOf("bar"));
    const { rows: [barRow] } = await db.query(`SELECT exclude_terms FROM client_targeting WHERE client_tag = $1`, [barTag]);
    const pageBar = await pick(await filter(pageFilters({ categorySearchInclude: [], categorySearchExclude: barRow.exclude_terms })));
    const inGate = (t) => gateLeads.find((l) => l.row[l.where] === t);
    const [shop, sportsBar] = [inGate("Joe's Barbershop"), inGate("Sports Bars")];
    check("so a client excluding \"bar\" sees \"Joe's Barbershop\" on the Leads page and not \"Sports Bars\", as its pushes do",
      Boolean(shop && sportsBar) && pageBar.has(shop.id) && !pageBar.has(sportsBar.id), show({ shop: Boolean(shop), sportsBar: Boolean(sportsBar) }));
  } catch (e) {
    check("part C ran to its end", false, e.message);
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    db.release();
  }
  const { rows: [left] } = await pool.query(
    `SELECT (SELECT count(*)::int FROM leads WHERE email LIKE $1) AS leads, (SELECT count(*)::int FROM client_targeting WHERE client_tag LIKE $2) AS clients`,
    [`%@${DOMAIN}`, `${TAG}%`]
  );
  check("rolled back: no made-up lead or client is left", left.leads === 0 && left.clients === 0, show(left));
}

await pool.end();
finish();

function finish() {
  check("no network was asked for", refused === 0, `${refused} refused`);
  console.log(`\n${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(count.failed ? 1 : 0);
}
