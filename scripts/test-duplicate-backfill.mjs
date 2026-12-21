#!/usr/bin/env node
// Checks for today's duplicates under the street rule (C6 option B, the
// owner's decision of 2026-12-18: rows at two or more different streets are
// different companies): the backfill's rules (scripts/lib/enrich/duplicate-backfill.mjs)
// and its command (scripts/mark-duplicate-companies.mjs), on the review
// sample's shapes, made up (G1, G3, G12, G13, G35, G44 and G21: names,
// streets and websites all invented, each shape's structure kept).
// LOCAL DATABASE ONLY: made-up clients (tags starting DBFTEST_), their tables,
// rows, cells, summaries and contacts on made-up .example domains, removed at
// the end; the global state the command touches (company_pipeline, the shared
// sites and their stamp, a test heartbeat, the audit rows) is put back.
//
//   node scripts/test-duplicate-backfill.mjs   (DATABASE_URL: the local database, migration 164 applied)
//
// The live step's decision is company-street.mjs's decideBase (the live claim
// decides with it): "--apply equals the live step" is checked by deciding
// every worked row of every base again on the database as --apply left it,
// and the rows with no city or state by the live rule-4 lookup as the spec
// gives it (records of the name by claim time, then holder id); then by the
// live claim itself (company-records.mjs claimCompanyRecord), run on every
// worked row as the step runs it: it changes nothing.
//
//   F0  (no database) the review file under the street rule: the strata (the street rule's riskiest merges first, each
//       to its quota, the same draw twice), the verdicts (a file drawn before the rule refused whole; "no" a row split on
//       the base; "all different" a row split for every row line of that company, never a whole-key split; each with
//       its line's company and street key; a client's lines only)
//   F1  (no database) the plan's own cases: a live claim kept, a holder in error replaced, a base left whole while a row
//       whose office cell is not done holds a record, a deleted holder's record taken over by compare-and-set (its
//       answers with it) or dropped, a moved holder's record dropped, rule 4 over the planned records (claim time,
//       holder id, key; under K when the holder holds it); a base or key left whole while a row the scan can't judge
//       holds its record (a row in its first pass, queued or being worked) or would get it (being worked), its marked
//       rows not queued; the no-place rows' own row a done one; a row with no city or state whose office cell is not
//       done left to the live step (the review's NF1)
//   F2  the dry run: the street rule's new lines on the made-up shapes, nothing written; the review file's new columns,
//       never written inside the repository
//   F3  the refusals, each writing nothing: a review file drawn before the street rule (exit 2), the worker without
//       company_records_street, a Companies table whose "Duplicate of" lacks the street input, the bulk write limit;
//       the verdicts of clients outside --client left out, and a line whose row's street has changed since the review
//   F4  --apply with a reviewer's "all different" and "no" (row splits only): the claims, the marks, the switch, nothing
//       deleted, the catch-up writing nothing, every row decided again by the live step's decision (and by the live claim
//       itself) giving exactly what --apply wrote; a second run writing nothing; the dry run after it; a running row
//       caught by the next run
//   F5  writeClaims under the live claim's base locks: it waits for a base locked elsewhere (the live claim's key space
//       and ids), and takes a page's locks in ascending order; a base changed since the scan is left; the catch-up then
//       writes nothing
//   F6  writeMarks decides each mark again: a row whose street changed since the scan is left; marks of the 12-16 rule
//       decided again (re-marked under the street's record, keeping the was their cell kept, or queued as no longer
//       duplicates); a failing row at a street whose passing row is itself a duplicate is marked in the same page (the
//       page reads its own marks); a row the live step marked first (no was) marked with neither was nor marked
//   F7  --undo: the marks put back, the records dropped, the contact back where it was found, the splits kept
//   F8  writeMarks under the live claim's base locks: it waits for a base locked elsewhere and writes nothing stale; a
//       lock held past its retries stops it with that page unwritten; a page at a time; the page's transaction runs no
//       relist (they follow its commit)
//   F9  a run stopped after a page's commit, before its relists: the next run finds the rows marked already, and its
//       listing check puts them right (the duplicate unlisted, its own row listed, a freed key's waiting row listed);
//       a deleted own row's record taken over with its general email answers (a base's street record and an ns1 key);
//       the base read leaving a rule-4 row's mark out (CC5), and a rule-4 mark not written once the row's office step
//       has failed since the scan (NF1); the verdicts against the rows as they are now (a row's street changed, its
//       office cell not done)
//   F10 the website refinement (streets whose rows share a website of their own are one company): the plan (one own row
//       holding each street's record, a row with no website at a joined street marked under its street's record), the
//       dry run's new lines and the listing check's count (the re-review's NF4), the review file's company_streets and
//       company_websites and its new stratum, a reviewer's "all different" giving row splits, --apply equal to the live
//       step, a shared website's streets kept apart, the out-of-step row relisted, --undo

import pg from "pg";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { companyKeyOf, isSplit, listingKeyOf, noPlaceRange } from "./lib/enrich/company-key.mjs";
import { keyLists, resetKeyListsCache, SHARED_SITES_STAMP_KEY } from "./lib/enrich/company-key-lists.mjs";
import {
  BASE_LOCK_SPACE, claimCompanyRecord, COMPANY_RECORDS_CAPABILITY, COMPANY_SITE_CAPABILITY, COMPANY_STREET_CAPABILITY, readBaseSnapshots,
} from "./lib/enrich/company-records.mjs";
import { decideBase, homeKeyOf, parseRecordKey, siteKeyOf, streetKey, sweepBase } from "./lib/enrich/company-street.mjs";
import { DUPLICATE_ROW_OUTCOME } from "./lib/enrich/company-template-v2.mjs";
import {
  checkVerdicts, listingCheckDryRun, lockBases, parseCsv, parseVerdicts, planClient, PRE_RULE_FILE, readRecords, repairListing, requeueStale, REVIEW_COLUMNS, reviewSample,
  rowOf, scanRows, STRATA, verdictsOf, withSplits, writeClaims, writeMarks, writeVerdicts,
} from "./lib/enrich/duplicate-backfill.mjs";
import { bareDomain } from "./lib/enrich/domain.mjs";
import { relist } from "./lib/enrich/project-contacts.mjs";
import { FIRST_SEARCH, GENERAL_SEARCH_CAPABILITY, GENERAL_SEARCH_KIND, readLedger } from "./lib/enrich/search-ledger.mjs";

const url = localDatabaseUrl();
const count = checker();
const { check, section } = count;

const pool = new pg.Pool({ connectionString: url, max: 5 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;

const PREFIX = "DBFTEST_";
const RUN = randomUUID().slice(0, 6);
const T = `${PREFIX}A`; // the command's client (F2 to F4, F7)
const U = `${PREFIX}B`; // the module's client (F5, F6: writeClaims and writeMarks called directly)
const RV = `${PREFIX}C`; // the module's client of the 2026-12-19 review's cases (F8, F9)
const HOST = "dbftest.example";
const site = (/** @type {string} */ slug) => `${slug}-${RUN}.${HOST}`;
const WORKER = "dbftest-worker";
const SCRIPTS = fileURLToPath(new URL(".", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));
const TODAY = () => new Date().toISOString().slice(0, 10);
const ALL_CAPS = [COMPANY_RECORDS_CAPABILITY, GENERAL_SEARCH_CAPABILITY, COMPANY_STREET_CAPABILITY, COMPANY_SITE_CAPABILITY];
/** The lists with no shared site, exclusion or split (the pure parts; F5 and F6 key only names). */
const NO_LISTS = Object.freeze({ freemail: new Set(), excluded: new Set(), shared: new Set(), splits: new Map() });

const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** A base (n1|<name>|IL|springfield) of a made-up name, as companyKeyOf keys it. */
const baseOf = (/** @type {string} */ name, city = "Springfield", state = "IL") => /** @type {string} */ (companyKeyOf({ company: `${name} ${RUN}`, city, state })?.key);
const sk = (/** @type {string} */ street) => streetKey(street, { state: "IL" });

// ── F0. The review file (no database) ───────────────────────────────────────

/** The review file's columns before the street rule (2026-12-18's file): no street, street_key or company; "addresses". */
const PRE_RULE_COLUMNS = ["group", "kind", "why", "client", "cleaned_name", "city", "state", "key", "rows", "addresses", "websites", "sources", "passing", "listed",
  "row_id", "role", "match", "name", "address", "website", "source", "outcome_now", "listed_now", "passes", "status", "your_verdict"];

function partReview() {
  section("F0. The review file under the street rule (no database): the strata, the verdicts");
  const row = (/** @type {number} */ n, listed = false) => ({ id: String(n), n, listed, passes: true });
  const groups = [];
  for (let i = 0; i < 400; i++) {
    const size = i % 9 === 0 ? 25 : i % 7 === 0 ? 8 : i % 3 === 0 ? 4 : 2;
    const street = i % 6 === 5 ? "" : `${i}dbftestst`;
    groups.push({
      tag: `${PREFIX}S${i % 4}`, key: `n1|dbftestsample${i}|IL|springfield`, company: street ? `n1|dbftestsample${i}|IL|springfield|a${street}` : `n1|dbftestsample${i}|IL|springfield`,
      rule: "n1", own: row(i * 100, i % 20 === 0), dups: Array.from({ length: size - 1 }, (_, k) => row(i * 100 + k + 1, i % 20 === 0 && k === 0)),
      matched: i % 23 === 0 ? [row(i * 100 + 99)] : [], kind: "placed", street, streets: i % 6 === 5 ? (i % 12 === 5 ? 2 : 0) : 1 + (i % 4 === 0 ? 1 : 0),
      companyStreets: !street ? [] : i % 13 === 1 ? [street, `${i}dbftestave`] : [street], companySites: i % 13 === 1 ? [site(`chain${i}`)] : [],
      noStreetRows: street && i % 5 === 0 ? 1 : 0, sites: i % 5 === 0 || i % 8 === 0 ? 2 : 1, srcs: i % 29 === 0 ? 2 : 1, listedRows: i % 20 === 0 ? 2 : 0,
      chain: i % 31 === 0, generic: i % 37 === 0, risky: i % 5 === 0 || i % 8 === 0,
    });
  }
  const s1 = reviewSample(groups);
  const companies = s1.map((x) => x.group.company);
  const kinds = s1.reduce((m, x) => ({ ...m, [x.kind]: (m[x.kind] ?? 0) + 1 }), /** @type {Record<string, number>} */ ({}));
  check("55 companies on a fixed seed: the same draw twice, each once, another seed another draw", s1.length === 55 && new Set(companies).size === 55 &&
    same(reviewSample(groups).map((x) => x.group.company), companies) && !same(reviewSample(groups, { seed: 7 }).map((x) => x.group.company), companies), JSON.stringify(kinds));
  check("the strata are the street rule's: streets joined into one company by a website of their own (5: a chain's branches in one town, the owner's first " +
    "call), rows with no street joining a street company with two or more websites (10), a company with no street where the name has two or more " +
    "companies (5), one street with two or more websites (5), then generic names, no city or state, mixed sources, same-street pairs and the sizes, 55 in all",
    same(STRATA.map((s) => [s.kind, s.quota]), [["streets_joined_by_website", 5], ["no_street_joined", 10], ["no_street_company", 5], ["one_street_websites", 5],
      ["generic_name", 5], ["no_city_or_state", 5], ["mixed_sources", 4], ["same_street_pair", 4], ["rows_3_to_5", 4], ["rows_6_to_20", 4], ["over_20_rows", 4]]) &&
      STRATA.reduce((n, s) => n + s.quota, 0) === 55, JSON.stringify(STRATA.map((s) => s.kind)));
  const chainOf = s1.find((x) => x.kind === "streets_joined_by_website");
  check("... each to its quota here, rows with no street joining a company with two or more websites taking half from companies with two or more listed rows; " +
    "a company of two streets says so",
    STRATA.every((s) => kinds[s.kind] === s.quota) && s1.filter((x) => x.kind === "no_street_joined" && x.group.listedRows >= 2).length >= 5 &&
      / 2 streets joined by the same website; /.test(chainOf?.why ?? ""), JSON.stringify([kinds, chainOf?.why]));
  const firstOf = s1.find((x) => x.kind === "no_street_company");
  check("the 'why' counts companies: a company with no street says the name's companies there", /^\d+ rows; no street, and the name at 2 companies there; /.test(firstOf?.why ?? ""),
    firstOf?.why);

  const head = REVIEW_COLUMNS.join(",");
  const k1 = "n1|dbftestacme|IL|springfield";
  const c1 = `${k1}|a100mainst`;
  const k2 = "n1|dbftestbeta|IL|springfield";
  const c2 = `${k2}|a9elmst`;
  const line = (/** @type {Record<string, string>} */ o) => REVIEW_COLUMNS.map((c) => o[c] ?? "").join(",");
  const lines = [
    line({ client: `${PREFIX}x`, key: k1, company: c1, row_id: "11", match: "key", your_verdict: "no" }),
    line({ client: `${PREFIX}X`, key: k1, company: c1, row_id: "12", match: "key", your_verdict: "Yes" }),
    line({ client: `${PREFIX}X`, key: k1, company: c1, row_id: "13", match: "key" }),
    line({ client: `${PREFIX}X`, key: k2, company: c2, row_id: "21", match: "key", your_verdict: "All different" }),
    line({ client: `${PREFIX}X`, key: k2, company: c2, row_id: "22", match: "key" }),
    line({ client: `${PREFIX}X`, key: k2, company: c2, row_id: "23", match: "name_and_site", your_verdict: "yes" }),
  ];
  const v = parseVerdicts([head, ...lines].join("\n"));
  check("'no' takes that row out of its base (a row split on the key column); blank and yes change nothing",
    v.bad.length === 0 && same(v.splits.filter((s) => s.why === "no").map((s) => [s.clientTag, s.key, s.rowId, s.line]), [[`${PREFIX}X`, k1, "11", 2]]), JSON.stringify(v));
  const streetLine = parseVerdicts([head, line({ client: `${PREFIX}X`, key: k1, company: c1, row_id: "11", match: "key", street_key: "100mainst", your_verdict: "no" }),
    line({ client: `${PREFIX}X`, key: k1, company: c1, row_id: "14", match: "key", street_key: "", your_verdict: "no" })].join("\n"));
  check("... each split carries its line's company and street key (the street the reviewer saw; none for a row with no street), which writeVerdicts " +
    "compares with the row as it is now",
    same(streetLine.splits.map((s) => [s.rowId, s.company, s.street]), [["11", c1, "100mainst"], ["14", c1, ""]]), JSON.stringify(streetLine));
  const scoped = verdictsOf([...v.splits, { clientTag: `${PREFIX}Y`, key: k2, rowId: "31", line: 9, match: "key" }], [`${PREFIX}x`]);
  check("... the command's --client reads only those clients' lines (the others counted, left out), the dry run and --apply alike; with no --client, all",
    scoped.other === 1 && scoped.splits.length === v.splits.length && scoped.splits.every((s) => s.clientTag === `${PREFIX}X`) &&
      verdictsOf(v.splits, null).splits.length === v.splits.length, JSON.stringify(scoped));
  check("'all different' on one line takes every row line of that company out, a row split each (the row matched by name and website too), never the whole key",
    same(v.splits.filter((s) => s.why === "all different").map((s) => [s.key, s.rowId, s.match]), [[k2, "21", "key"], [k2, "22", "key"], [k2, "23", "name_and_site"]]) &&
      v.splits.every((s) => s.rowId !== "0"), JSON.stringify(v.splits));
  const pre = parseVerdicts([PRE_RULE_COLUMNS.join(","), PRE_RULE_COLUMNS.map((c) => ({ client: `${PREFIX}X`, key: k1, row_id: "11", match: "key", your_verdict: "no" })[c] ?? "").join(",")].join("\n"));
  check("a file drawn before the street rule (no 'company' column, as the 2026-12-18 file) is refused whole: no split read, its message says to draw a new one",
    pre.splits.length === 0 && same(pre.bad, [PRE_RULE_FILE]) && PRE_RULE_FILE.includes("drawn before the street rule; draw a new review file"), JSON.stringify(pre));
  const bad = parseVerdicts([head, line({ client: `${PREFIX}X`, key: k1, company: c1, row_id: "11", match: "key", your_verdict: "maybe" }),
    line({ client: `${PREFIX}X`, key: k1, company: c2, row_id: "12", match: "key", your_verdict: "no" }),
    line({ client: `${PREFIX}X`, key: `${k1}|r12`, company: c1, row_id: "12", match: "key", your_verdict: "no" })].join("\n"));
  check("... any other word, a company that is not the key or one of its streets, or a split key, is refused with its line; a file without the columns too",
    bad.bad.length === 3 && /^line 2: "maybe" is not a verdict/.test(bad.bad[0]) && /^line 3: the client, key, company or row id/.test(bad.bad[1]) && /^line 4:/.test(bad.bad[2]) &&
      /lacks the column\(s\)/.test(parseVerdicts("a,b\n1,2").bad[0] ?? ""), JSON.stringify(bad.bad));
  check("the review file's columns: the company's record key after the key, the base's streets, each row's street and street key",
    REVIEW_COLUMNS.indexOf("company") === REVIEW_COLUMNS.indexOf("key") + 1 && REVIEW_COLUMNS.includes("streets") && !REVIEW_COLUMNS.includes("addresses") &&
      REVIEW_COLUMNS.indexOf("street") === REVIEW_COLUMNS.indexOf("address") + 1 && REVIEW_COLUMNS.indexOf("street_key") === REVIEW_COLUMNS.indexOf("street") + 1,
    JSON.stringify(REVIEW_COLUMNS));
  const noStreetKey = REVIEW_COLUMNS.filter((c) => c !== "street_key");
  const cut = parseVerdicts([noStreetKey.join(","), noStreetKey.map((c) => ({ client: `${PREFIX}X`, key: k1, company: c1, row_id: "11", match: "key", your_verdict: "no" })[c] ?? "").join(",")].join("\n"));
  check("... a file with the company column but no street key (cut by hand) is refused whole: a verdict is never written without the street it was given at",
    cut.splits.length === 0 && same(cut.bad, ["the file lacks the column(s) street_key"]), JSON.stringify(cut));
}

// ── F1. The plan's own cases (no database) ──────────────────────────────────

let fakeId = 9_000_000;
/** A SCAN_SQL row, made up (rowOf reads these). office: the office cell's status; street: its street (null: none). */
function scanned(/** @type {string} */ name, { street = /** @type {string | null} */ (null), office = "done", passes = true, status = "done", listed = false, slug = "x",
  city = /** @type {string | null} */ ("Springfield"), state = /** @type {string | null} */ ("IL"), mark = /** @type {{ key: string, holder: string } | null} */ (null) } = {}) {
  return {
    id: String(++fakeId), tag: T, table_id: "00000000-0000-0000-0000-000000000000", company: `${name} ${RUN}`, city, state, address: null, domain: site(slug),
    source: "Google Maps", passes, never_contact: false, listed, outcome: "No general email found", listing_key: null, dup_of: mark?.holder ?? null, run_status: status,
    domain_input: site(slug), own_outcome: null, dup_cell: null, office_status: office, office_street: street, mark_key: mark?.key ?? null, mark_holder: mark?.holder ?? null,
  };
}

function partPlan() {
  section("F1. The plan's own cases (no database): a claim kept or replaced, a base left whole, gone and moved holders, rule 4 over the planned records");
  const at0 = Date.parse("2026-12-01T00:00:00Z");
  const claimAt = Date.parse("2026-12-18T00:00:00Z");
  // A live claim wins: the passing row holding its street's record stays the own row.
  const l1 = scanned("Plan Lark Books", { street: "12 Reed St", slug: "pl1" });
  const l2 = scanned("Plan Lark Books", { street: "12 Reed Street", slug: "pl2" });
  // A holder parked in error is replaced (a takeover, as the live step's), and marked.
  const e1 = scanned("Plan Ember Glass", { street: "40 Kiln Rd", slug: "pe1", status: "error" });
  const e2 = scanned("Plan Ember Glass", { street: "40 Kiln Road", slug: "pe2" });
  // A row whose office cell is not done holds the base's record: the base is left whole.
  const w1 = scanned("Plan Wren Tailors", { street: "8 Spool Ln", slug: "pw1" });
  const w2 = scanned("Plan Wren Tailors", { office: "error", slug: "pw2", status: "error" });
  // A deleted holder's record is taken over by compare-and-set (its answers go with it), or dropped when no company keeps it.
  const g1 = scanned("Plan Gale Movers", { street: "5 Haul Way", slug: "pg1" });
  // A holder that moved to another town: the old base's record is dropped.
  const m1 = scanned("Plan Moss Dental", { street: "70 Root Ave", slug: "pm1", city: "Peoria" });
  // Rule 4: two towns of one name, both with their own row; a row with no city or state with the second's website.
  const n1 = scanned("Plan Nook Cafe", { street: "1 First St", slug: "pn1" });
  const n2 = scanned("Plan Nook Cafe", { street: "2 Second St", slug: "pn2", city: "Peoria" });
  const n3 = scanned("Plan Nook Cafe", { slug: "pn2", city: "Peoria" }); // no street: joins Peoria's one street; its own row holds K too
  const nx = scanned("Plan Nook Cafe", { slug: "pn2", city: null, state: null, passes: false });
  const rows = [l1, l2, e1, e2, w1, w2, g1, m1, n1, n2, n3, nx].map((r) => rowOf(r, NO_LISTS));
  const L = baseOf("Plan Lark Books");
  const E = baseOf("Plan Ember Glass");
  const W = baseOf("Plan Wren Tailors");
  const G = baseOf("Plan Gale Movers");
  const Z = baseOf("Plan Moss Dental");
  const N1 = baseOf("Plan Nook Cafe");
  const N2 = baseOf("Plan Nook Cafe", "Peoria");
  const records = new Map([
    [homeKeyOf(L, sk("12 Reed St")), { row_id: l2.id, passes: true, at: at0 }],
    [homeKeyOf(E, sk("40 Kiln Rd")), { row_id: e1.id, passes: true, at: at0 }],
    [homeKeyOf(W, sk("8 Spool Ln")), { row_id: w2.id, passes: true, at: at0 }],
    [homeKeyOf(G, sk("5 Haul Way")), { row_id: "8999999", passes: true, at: at0, gone: true }],
    [homeKeyOf(G, sk("9 Old Mill Rd")), { row_id: "8999996", passes: true, at: at0, gone: true }],
    [homeKeyOf(Z, sk("70 Root Ave")), { row_id: m1.id, passes: true, at: at0 }],
  ]);
  const p = planClient({ tag: T, rows, records, lists: NO_LISTS, claimAt });
  const base = (/** @type {string} */ b) => p.bases.find((w) => w.base === b);
  const markOf = (/** @type {string} */ id) => p.marks.find((m) => m.row.id === id) ?? null;
  check("a live claim wins: the passing holder of the street's record stays the own row; the other row is marked under that record",
    !base(L) && markOf(l1.id)?.key === homeKeyOf(L, sk("12 Reed St")) && markOf(l1.id)?.holder === l2.id, JSON.stringify({ w: base(L), m: markOf(l1.id) }));
  check("a holder parked in error is replaced by compare-and-set (the planned own row passes and is not in error), and is marked itself",
    same(base(E)?.claims, [{ key: homeKeyOf(E, sk("40 Kiln Rd")), row: e2.id, replace: e1.id }]) && markOf(e1.id)?.holder === e2.id, JSON.stringify(base(E)));
  check("a base whose record a row with no done office cell holds is left whole to the live step: no claim, no mark, counted",
    !base(W) && !markOf(w1.id) && p.stats.officeHeld === 1 && p.stats.noOffice === 1, JSON.stringify(p.stats));
  check("a record whose holder is deleted is taken over by compare-and-set from that row (gone: its general email answers go to the new holder, as the " +
    "live claim gives them), and one no company keeps (its street has no row now) is dropped; both are in what the scan saw",
    same(base(G)?.claims, [{ key: homeKeyOf(G, sk("5 Haul Way")), row: g1.id, replace: "8999999", gone: true }]) &&
      same(base(G)?.releases, [{ key: homeKeyOf(G, sk("9 Old Mill Rd")), holder: "8999996" }]) && base(G)?.seen.every((x) => x.gone) && base(G)?.seen.length === 2 &&
      p.stats.fromGone === 1, JSON.stringify(base(G)));
  check("a base no row of which is left (its holder moved to another town): its record is dropped, the new town's claimed",
    same(base(Z)?.releases, [{ key: homeKeyOf(Z, sk("70 Root Ave")), holder: m1.id }]) &&
      same(base(baseOf("Plan Moss Dental", "Peoria"))?.claims, [{ key: homeKeyOf(baseOf("Plan Moss Dental", "Peoria"), sk("70 Root Ave")), row: m1.id, replace: null }]),
    JSON.stringify(p.bases.filter((w) => w.base === Z || w.base === baseOf("Plan Moss Dental", "Peoria"))));
  check("rule 4 over the planned records: the row with no city or state joins the record with its website (Peoria's), marked under K, which its own row holds",
    markOf(nx.id)?.key === N2 && markOf(nx.id)?.holder === n2.id && markOf(nx.id)?.matched === "name_and_site" && markOf(nx.id)?.rule === "ns1" &&
      same(base(N2)?.claims.map((c) => c.key).sort(), [N2, homeKeyOf(N2, sk("2 Second St"))]) && !markOf(n1.id), JSON.stringify({ m: markOf(nx.id), b: base(N2) }));
  // The same row when Springfield's own row has its website, claimed earlier (an older record): the oldest wins.
  const n1b = scanned("Plan Nook Cafe", { street: "1 First St", slug: "pn2" });
  const rows2 = [n1b, n2, n3, nx].map((r) => rowOf(r, NO_LISTS));
  const p2 = planClient({ tag: T, rows: rows2, records: new Map([[homeKeyOf(N1, sk("1 First St")), { row_id: n1b.id, passes: true, at: at0 }]]), lists: NO_LISTS, claimAt });
  const m2 = p2.marks.find((m) => m.row.id === nx.id);
  check("... with two records of its website, the older claim wins (Springfield's, claimed before the backfill's time), under its street's record (its own row holds no K)",
    m2?.key === homeKeyOf(N1, sk("1 First St")) && m2?.holder === n1b.id, JSON.stringify(m2));
  // A row with no city or state whose office cell is not done (its last pass failed there; its summary has no place either
  // way): whether it has a place is not known, and a rule-4 mark must stand beside the done office cell the base's read
  // tells it by (the review's NF1). Left to the live step: not joined, not grouped on its ns1 key, counted.
  const nz = scanned("Plan Nook Cafe", { slug: "pn2", city: null, state: null, office: "error", status: "error" });
  const pz = planClient({ tag: T, rows: [n2, n3, nx, nz].map((r) => rowOf(r, NO_LISTS)), records: null, lists: NO_LISTS, claimAt });
  check("a row with no city or state whose office cell is not done is left to the live step (neither joined by name and website nor grouped on its ns1 key, " +
    "counted with the rows whose office cell is not done); the same row with its office cell done is joined as before",
    !pz.marks.some((m) => m.row.id === nz.id) && !pz.claims.some((c) => c.row === nz.id) && !pz.matched.some((m) => m.row.id === nz.id) &&
      pz.stats.noOffice === 1 && pz.marks.find((m) => m.row.id === nx.id)?.matched === "name_and_site",
    JSON.stringify({ stats: pz.stats, marks: pz.marks.map((m) => [m.row.id, m.key]) }));
  check("the self-check left nothing (the plan is the live decision's fixed point)", p.stats.selfCheck === 0 && p2.stats.selfCheck === 0);
  // A reviewer's row splits, as the dry run reads the verdicts (withSplits): each row its own company on its split key.
  const v1 = scanned("Plan Vale Bindery", { street: "3 Ink St", slug: "pv1" });
  const v2 = scanned("Plan Vale Bindery", { slug: "pv2" });
  const V = baseOf("Plan Vale Bindery");
  const split = withSplits(NO_LISTS, [{ clientTag: T, key: V, rowId: v1.id }, { clientTag: T, key: V, rowId: v2.id }]);
  const p3 = planClient({ tag: T, rows: [v1, v2].map((r) => rowOf(r, split)), records: null, lists: split, claimAt });
  check("a reviewer's row splits (as the dry run reads them): each row its own company on <base>|r<row id>, its street not read, nothing marked, no base planned",
    same(p3.claims.map((c) => c.key).sort(), [`${V}|r${v1.id}`, `${V}|r${v2.id}`].sort()) && !p3.marks.length && !p3.bases.length && p3.stats.bases === 0,
    JSON.stringify(p3.claims));

  // The review's C-01: a record the scan can't judge. A row in its first pass has no summary yet (the scan never sees it)
  // though its live claim holds its street's record, and the live step marked a done row at that street its duplicate.
  const UB = baseOf("Plan Umber Kilns");
  const u1 = scanned("Plan Umber Kilns", { street: "6 Glaze Rd", slug: "pu1", mark: { key: homeKeyOf(UB, sk("6 Glaze Rd")), holder: "8999995" } });
  // A holder being worked (its summary is its last pass's: here it failed then), and a queued one.
  const RB = baseOf("Plan Rowan Clocks");
  const r1 = scanned("Plan Rowan Clocks", { street: "3 Tick St", slug: "pr1", status: "running", passes: false });
  const r2 = scanned("Plan Rowan Clocks", { street: "3 Tick Street", slug: "pr2" });
  const QB = baseOf("Plan Quill Press");
  const q1 = scanned("Plan Quill Press", { street: "9 Ink Way", slug: "pq1", status: "queued", passes: false });
  const q2 = scanned("Plan Quill Press", { street: "9 Ink Way", slug: "pq2" });
  // No record, and the only passing row of the company is being worked: its claim may have run in this pass already.
  const HB = baseOf("Plan Hazel Looms");
  const h1 = scanned("Plan Hazel Looms", { street: "2 Weft Ln", slug: "ph1", status: "running" });
  const h2 = scanned("Plan Hazel Looms", { street: "2 Weft Ln", slug: "ph2", passes: false });
  // A base with no planned row whose holder, queued, reads as another town's now (its summary is its last pass's).
  const YB = baseOf("Plan Yarrow Tea");
  const y1 = scanned("Plan Yarrow Tea", { street: "1 Leaf St", slug: "py1", status: "queued", city: "Peoria" });
  // An ns1 key a row the scan didn't see holds, beside a no-place row of it the scan did.
  const z1 = scanned("Plan Zinc Forge", { slug: "pz1", city: null, state: null });
  const zKey = /** @type {string} */ (rowOf(z1, NO_LISTS).key);
  // The review's C-05: two no-place rows of one name and website, the lower id waiting (paid steps still to run), the other done.
  const k1 = scanned("Plan Kestrel Candles", { slug: "pk1", city: null, state: null, status: "waiting" });
  const k2 = scanned("Plan Kestrel Candles", { slug: "pk1", city: null, state: null });
  const p4 = planClient({
    tag: T, rows: [u1, r1, r2, q1, q2, h1, h2, y1, z1, k1, k2].map((r) => rowOf(r, NO_LISTS)), lists: NO_LISTS, claimAt,
    records: new Map([
      [homeKeyOf(UB, sk("6 Glaze Rd")), { row_id: "8999995", passes: true, at: at0 }],
      [homeKeyOf(RB, sk("3 Tick St")), { row_id: r1.id, passes: true, at: at0 }],
      [homeKeyOf(QB, sk("9 Ink Way")), { row_id: q1.id, passes: true, at: at0 }],
      [homeKeyOf(YB, sk("1 Leaf St")), { row_id: y1.id, passes: true, at: at0 }],
      [zKey, { row_id: "8999994", passes: true, at: at0 }],
    ]),
  });
  const base4 = (/** @type {string} */ b) => p4.bases.find((w) => w.base === b);
  const mark4 = (/** @type {string} */ id) => p4.marks.find((m) => m.row.id === id) ?? null;
  check("a base whose street's record a row in its first pass holds (no summary yet: the scan never sees it) is left whole to the live step: the record " +
    "is not dropped or moved, the done row the live step marked under it stays marked and is not queued (it would be the own row, and pay again)",
    !base4(UB) && !mark4(u1.id) && !p4.stale.some((r) => r.id === u1.id), JSON.stringify({ w: base4(UB), stale: p4.stale.map((r) => r.id) }));
  check("... and so is a base whose record's holder is being worked or queued (its summary, failing, is its last pass's): no replacement, no mark",
    !base4(RB) && !mark4(r2.id) && !base4(QB) && !mark4(q2.id), JSON.stringify({ r: base4(RB), q: base4(QB) }));
  check("... and a base whose company would go to a row being worked (no record; its claim may have run in this pass): no claim, no mark",
    !base4(HB) && !mark4(h2.id), JSON.stringify(base4(HB)));
  check("... a base with no planned row keeps the record of a queued holder that reads as another town's now (not dropped); 4 bases counted (a queued " +
    "row may still be given a company: its claim runs when it is worked, on the record written)",
    !base4(YB) && p4.stats.busyBases === 4 && same(base4(baseOf("Plan Yarrow Tea", "Peoria"))?.claims.map((c) => c.row), [y1.id]), JSON.stringify(p4.stats));
  check("... an ns1 key a row the scan didn't see holds is left to the live step too: no claim or release of it, its no-place row not marked",
    !p4.claims.some((c) => c.key === zKey) && !p4.releases.some((x) => x.key === zKey) && !mark4(z1.id) && p4.stats.busyKeys === 1,
    JSON.stringify({ claims: p4.claims, releases: p4.releases }));
  check("the no-place rows' own row is a done one before a waiting one with a lower id (the review's C-05: the waiting row's paid steps still to run " +
    "are then skipped as a duplicate's)",
    p4.claims.some((c) => c.key === rowOf(k2, NO_LISTS).key && c.row === k2.id) && mark4(k1.id)?.holder === k2.id, JSON.stringify(p4.claims));
}

// ── The database ────────────────────────────────────────────────────────────

/** @type {Record<string, { companies: string, inboxes: string }>} */
const tables = {};
const DUP_INPUTS = { company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}", domain: "{{domain}}", passes: "{{passes_filters}}", street: "{{office}}?.office?.street" };

/** A client's made-up Companies table (with the "Duplicate of" column and its street input) and Inboxes table. */
async function addTables(/** @type {string} */ tag) {
  const table = async (/** @type {string} */ kind, /** @type {string} */ template) =>
    String((await one(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, $2, $3, $4) RETURNING id`, [tag, kind, `Backfill street test ${kind}`, template])).id);
  tables[tag] = { companies: await table("companies", "companies_v2"), inboxes: await table("inboxes", "inboxes_v1") };
  await pool.query(`INSERT INTO enrich_columns (table_id, key, name, position, kind, action, inputs) VALUES ($1, 'duplicate_of', 'Duplicate of', 40, 'action', 'company_record', $2::jsonb)`,
    [tables[tag].companies, JSON.stringify(DUP_INPUTS)]);
}

let seq = 0;
/**
 * A worked company row as the pipeline leaves it: its row (done unless said), its domain, Outcome and office cells (the
 * chosen office's street, office.office.street; null: none, as Clay gives), and its summary. office: the office cell's
 * status (null: no cell).
 */
async function addRow(/** @type {string} */ tag, /** @type {string} */ name, { street = /** @type {string | null} */ (null), office = /** @type {string | null} */ ("done"),
  passes = true, status = "done", slug = "x", city = /** @type {string | null} */ ("Springfield"), state = /** @type {string | null} */ ("IL"), source = "Google Maps",
  web = /** @type {string | null | undefined} */ (undefined) } = {}) {
  const t = tables[tag];
  const id = String((await one(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, $3) RETURNING id`, [t.companies, `dbftest:${RUN}:${++seq}`, status])).id);
  // web: the row's input domain as given (null: none), else its own made-up site.
  const domain = web === undefined ? site(slug) : web;
  const outcome = passes ? "No general email found" : "Excluded by the client's rules";
  for (const [k, v] of [["domain", domain], ["company_outcome", outcome], ["passes_filters", passes]]) {
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [id, k, t.companies, JSON.stringify(v)]);
  }
  if (office) {
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'office', $2, $3, $4::jsonb)`,
      [id, t.companies, office, JSON.stringify(office === "done" ? { inside: true, hq: true, office: { street, city, state, country: "US" }, offices_inside: 1 } : null)]);
  }
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, city, state, address, passes, never_contact, outcome, listed, company_key, template)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, $11, false, $12, 'companies_v2')`,
    [id, t.companies, tag, source, `${name} ${RUN}`, domain, city, state, street ? `${street}, ${city ?? ""}` : null, passes, outcome, listingKeyOf({ domain, state, city })]
  );
  return id;
}

/** A General row's summary found under a company row (usable, new), and the company relisted (listed with it). */
async function addContact(/** @type {string} */ tag, /** @type {string} */ companyRowId, /** @type {string} */ email) {
  const t = tables[tag];
  const id = String((await one(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [t.inboxes, `dbftest:${RUN}:c${++seq}`])).id);
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, email, verdict, usable, held, has_question, outcome)
     VALUES ($1, $2, $3, $4, 'general', $5, 'approved', true, false, true, 'Approved')`,
    [id, companyRowId, t.inboxes, tag, email]
  );
  await relist(pool, companyRowId);
  return id;
}

const setOffice = (/** @type {string} */ rowId, /** @type {string | null} */ street) =>
  pool.query(`UPDATE enrich_cells SET value = jsonb_set(value, '{office,street}', to_jsonb($2::text)) WHERE row_id = $1 AND column_key = 'office'`, [rowId, street]);
const statusOf = async (/** @type {string} */ rowId) => (await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [rowId]))?.run_status;
const markOf = (/** @type {string} */ rowId) => one(`SELECT key, holder_row_id::text AS holder, passes FROM enrich_company_duplicates WHERE row_id = $1`, [rowId]);
const cellOf = (/** @type {string} */ rowId, /** @type {string} */ key) => one(`SELECT status, value, note FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [rowId, key]);
const recordsOf = async (/** @type {string} */ tag) =>
  Object.fromEntries((await all(`SELECT key, row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 ORDER BY key`, [tag])).map((r) => [r.key, r.row_id]));
const marksOf = async (/** @type {string} */ tag) =>
  Object.fromEntries((await all(`SELECT row_id::text AS id, key, holder_row_id::text AS holder FROM enrich_company_duplicates WHERE client_tag = $1 ORDER BY row_id`, [tag]))
    .map((r) => [r.id, `${r.key} <- ${r.holder}`]));

/**
 * One base as the live claim reads it (company-records.mjs readBaseSnapshots: BASES_READ_SQL, the holders with their office
 * cells and input domains; BASES_MARKS_SQL, the base's rows' passing marks by key and website, never a rule-4 row's:
 * BASE_ROW_MARK), the websites cleaned with the lists.
 */
async function liveBase(/** @type {string} */ tag, /** @type {string} */ base, /** @type {any} */ lists) {
  return /** @type {any} */ ((await readBaseSnapshots(pool, [{ tag, base }], { lists })).get(`${tag}|${base}`));
}

/**
 * The live step's decision for every worked (done or waiting) row of a client on the database as it is: a street rule
 * row by decideBase (no write, the records it holds kept, its mark as written); a split row holding its own key; a row
 * with no city or state by the live rule-4 lookup (the name's rule-1 records by claim time, then holder id, never a
 * holder in error or a split; under K when the hit's holder holds it). Then each base's sweep look (nothing to queue).
 */
async function liveCheck(/** @type {string} */ tag) {
  resetKeyListsCache();
  const lists = await keyLists(pool);
  const rows = await all(
    `SELECT e.row_id::text AS id, e.company, e.city, e.state, coalesce(e.passes, false) AS passes, r.run_status,
            (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input,
            o.status AS office_status, o.value #>> '{office,street}' AS office_street
       FROM enrich_companies e JOIN enrich_rows r ON r.id = e.row_id LEFT JOIN enrich_cells o ON o.row_id = e.row_id AND o.column_key = 'office'
      WHERE e.client_tag = $1 ORDER BY e.row_id`,
    [tag]
  );
  const records = await all(`SELECT key, row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1`, [tag]);
  const marks = new Map((await all(`SELECT row_id::text AS id, key, holder_row_id::text AS holder FROM enrich_company_duplicates WHERE client_tag = $1`, [tag]))
    .map((m) => [m.id, { key: m.key, holder: m.holder }]));
  const out = { looked: 0, street: 0, split: 0, noPlace: 0, bad: /** @type {any[]} */ ([]), sweeps: 0, sweepQueue: /** @type {string[]} */ ([]) };
  const bases = new Set();
  for (const r of rows) {
    if (r.run_status !== "done" && r.run_status !== "waiting") continue;
    const k = companyKeyOf({ company: r.company, city: r.city, state: r.state, domain: r.domain_input, clientTag: tag, rowId: r.id }, lists);
    if (!k) continue;
    const held = records.filter((x) => x.row_id === r.id).map((x) => x.key).sort();
    const mark = marks.get(r.id) ?? null;
    if (k.rule === "ns1") {
      const range = noPlaceRange(r.company, r.state);
      const cands = range && k.site
        ? await all(
          `SELECT rr.key, rr.row_id::text AS row_id, c.value #>> '{}' AS domain
             FROM enrich_company_records rr JOIN enrich_rows x ON x.id = rr.row_id AND x.run_status <> 'error'
             LEFT JOIN enrich_cells c ON c.row_id = rr.row_id AND c.column_key = 'domain' AND c.status = 'done'
            WHERE rr.client_tag = $1 AND rr.key >= $2 AND rr.key < $3 AND rr.row_id <> $4 ORDER BY rr.claimed_at, rr.row_id, rr.key LIMIT 200`,
          [tag, range.from, range.to, r.id])
        : [];
      const hit = cands.find((x) => {
        const p = parseRecordKey(x.key);
        return p && p.rule === "n1" && !p.splitRow && !isSplit(lists, tag, p.base, r.id) && bareDomain(x.domain) === k.site;
      });
      const hitBase = hit ? parseRecordKey(hit.key)?.base : null;
      const want = hit ? { key: records.some((x) => x.key === hitBase && x.row_id === hit.row_id) ? hitBase : hit.key, holder: hit.row_id } : null;
      const ok = want ? same(mark, want) && !held.length : true;
      out.noPlace++;
      out.looked++;
      if (!ok) out.bad.push({ id: r.id, rule4: want, mark, held });
      continue;
    }
    if (k.split) {
      out.split++;
      out.looked++;
      if (!(r.passes ? same(held, [k.key]) && !mark : !held.length && !mark)) out.bad.push({ id: r.id, split: k.key, held, mark });
      continue;
    }
    if (r.office_status !== "done") continue;
    const st = streetKey(r.office_street, { state: k.state });
    const d = decideBase(await liveBase(tag, k.key, lists), { id: r.id, st, passes: r.passes, site: siteKeyOf(r.domain_input, lists) });
    bases.add(k.key);
    out.street++;
    out.looked++;
    const ok = d.writes.length === 0 && !d.recheckSelf && same(d.keep, held) && (d.mark ? same(mark, d.mark) : !mark);
    if (!ok) out.bad.push({ id: r.id, d: { kind: d.kind, how: d.how, writes: d.writes, keep: d.keep, mark: d.mark }, held, mark });
  }
  for (const b of bases) {
    const s = sweepBase(await liveBase(tag, b, lists));
    out.sweeps++;
    if (s.holders.length) out.sweepQueue.push(b);
  }
  return out;
}

/**
 * The live claim itself (company-records.mjs claimCompanyRecord), run on every worked (done or waiting) row of a client
 * whose office cell is done, as the "Duplicate of" step runs it (the street input is the office cell's street): its
 * decisions by kind, and the rows whose decision is not the mark as it is written (a duplicate of another key or own
 * row, or a mark on a row it does not call a duplicate).
 */
async function liveClaims(/** @type {string} */ tag) {
  resetKeyListsCache();
  const lists = await keyLists(pool);
  const rows = await all(
    `SELECT e.row_id::text AS id, e.company, e.city, e.state, coalesce(e.passes, false) AS passes,
            (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = e.row_id AND c.column_key = 'domain' AND c.status = 'done') AS domain_input,
            o.status AS office_status, o.value #>> '{office,street}' AS office_street
       FROM enrich_companies e JOIN enrich_rows r ON r.id = e.row_id LEFT JOIN enrich_cells o ON o.row_id = e.row_id AND o.column_key = 'office'
      WHERE e.client_tag = $1 AND r.run_status IN ('done', 'waiting') ORDER BY e.row_id`,
    [tag]
  );
  const marks = new Map((await all(`SELECT row_id::text AS id, key, holder_row_id::text AS holder FROM enrich_company_duplicates WHERE client_tag = $1`, [tag]))
    .map((m) => [m.id, m]));
  /** @type {Record<string, number>} */
  const kinds = {};
  const bad = [];
  for (const r of rows) {
    if (r.office_status !== "done") continue;
    const c = /** @type {any} */ (await claimCompanyRecord(pool, {
      clientTag: tag, rowId: r.id, company: r.company, city: r.city, state: r.state, domain: r.domain_input, street: r.office_street, passes: r.passes, lists,
    }));
    kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
    const m = marks.get(r.id) ?? null;
    if (c.kind === "duplicate" ? !(m && m.key === c.key && m.holder === c.holder) : Boolean(m)) bad.push({ id: r.id, kind: c.kind, key: c.key, holder: c.holder, mark: m });
  }
  return { kinds, bad };
}

// ── The global state the command changes, and its runs ──────────────────────

const storedCompanyPipeline = async () => (await one(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`))?.value ?? null;
async function globalState() {
  return {
    cp: await storedCompanyPipeline(),
    stamp: (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))?.value ?? null,
    sites: await all(`SELECT domain, names, refreshed_at::text AS refreshed_at FROM enrich_shared_sites ORDER BY domain`),
  };
}
async function putBack(/** @type {Awaited<ReturnType<typeof globalState>>} */ g) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (g.cp) await c.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline' AND value IS DISTINCT FROM $1::jsonb`, [JSON.stringify(g.cp)]);
    if (g.stamp) {
      await c.query(`INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [SHARED_SITES_STAMP_KEY, JSON.stringify(g.stamp)]);
    } else await c.query(`DELETE FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]);
    await c.query(`DELETE FROM enrich_shared_sites`);
    await c.query(
      `INSERT INTO enrich_shared_sites (domain, names, refreshed_at)
       SELECT x.domain, x.names, x.refreshed_at::timestamptz FROM jsonb_to_recordset($1::jsonb) AS x(domain text, names int, refreshed_at text)`,
      [JSON.stringify(g.sites)]
    );
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  resetKeyListsCache();
}

/** The command run as a person runs it, on client T: the local database, no key, no network, no wait for the worker. */
function backfill(/** @type {string[]} */ ...args) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, "mark-duplicate-companies.mjs"), `--client=${T}`, "--settle-seconds=0", ...args],
    { env: { PATH: process.env.PATH, DATABASE_URL: url }, encoding: "utf8", timeout: 300_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const heartbeat = (/** @type {string[]} */ caps) =>
  pool.query(
    `INSERT INTO enrich_worker_state (id, started_at, last_seen, info) VALUES ($1, now(), now(), $2::jsonb)
     ON CONFLICT (id) DO UPDATE SET last_seen = now(), info = EXCLUDED.info`,
    [WORKER, JSON.stringify({ capabilities: caps, test: "dbftest" })]
  );

/** Everything of client T the command could write, and the global state it would change. */
async function tState() {
  const ids = [tables[T].companies, tables[T].inboxes];
  return JSON.stringify({
    records: await all(`SELECT key, row_id::text AS row_id, claimed_at::text AS at FROM enrich_company_records WHERE client_tag = $1 ORDER BY key`, [T]),
    marks: await all(`SELECT row_id::text AS row_id, key, holder_row_id::text AS holder, passes, marked_at::text AS at, recheck_at::text AS recheck
                        FROM enrich_company_duplicates WHERE client_tag = $1 ORDER BY row_id`, [T]),
    splits: await all(`SELECT key, row_id::text AS row_id FROM enrich_company_splits WHERE client_tag = $1 ORDER BY key, row_id`, [T]),
    cells: await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_cells WHERE table_id = ANY($1::uuid[])`, [ids]),
    companies: await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at, count(*) FILTER (WHERE listed)::int AS listed FROM enrich_companies WHERE client_tag = $1`, [T]),
    rows: await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_rows WHERE table_id = ANY($1::uuid[])`, [ids]),
    contacts: await all(`SELECT row_id::text AS id, company_row_id::text AS under, moved_from::text AS moved, updated_at::text AS at FROM enrich_contacts WHERE client_tag = $1 ORDER BY row_id`, [T]),
    cp: await storedCompanyPipeline(),
    stamp: (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))?.value ?? null,
    sites: (await one(`SELECT count(*)::int AS n FROM enrich_shared_sites`)).n,
  });
}
const withoutRefresh = (/** @type {string} */ s) => JSON.stringify({ ...JSON.parse(s), stamp: null, sites: null });

/** Client T's rows, the review sample's shapes made up. @type {Record<string, string>} */
const R = {};
/** Their bases. @type {Record<string, string>} */
const KB = {};

async function setupT() {
  await addTables(T);
  // G1: a Clay row with no street first (the own row: it holds the street and K), a Maps row at the one street.
  R.a1 = await addRow(T, "Lantern Bakery", { slug: "lb1", source: "Clay" });
  R.a2 = await addRow(T, "Lantern Bakery", { street: "77 Orchard Hill St Ste 210", slug: "lb2" });
  // G3: an AI Ark row at a street first, then a Clay row with no street.
  R.b1 = await addRow(T, "Mill Pond Hardware", { street: "640 N. Quince Street", slug: "mp1", source: "AI Ark" });
  R.b2 = await addRow(T, "Mill Pond Hardware", { slug: "mp2", source: "Clay" });
  // G12: a pin with no street and two streets: three companies.
  R.c1 = await addRow(T, "Ready Teller Kiosk", { slug: "qc1" });
  R.c2 = await addRow(T, "Ready Teller Kiosk", { street: "2290 Fenwick Rd", slug: "qc2" });
  R.c3 = await addRow(T, "Ready Teller Kiosk", { street: "517 S Lakeview Blvd", slug: "qc3" });
  // G13: a passing row at one street, a failing one at another: the failing row is in no company.
  R.d1 = await addRow(T, "Bayside Storage", { street: "1810 US-9 #12", slug: "bs1" });
  R.d2 = await addRow(T, "Bayside Storage", { street: "4420 W Crown St", slug: "bs2", passes: false });
  // G35: one suite, one website (two pages of it: one domain), one company (the owner's default writes no split); a third
  // row of that website being worked.
  R.e1 = await addRow(T, "Ridgeway Underwriters", { street: "7350 Commerce Blvd Ste. 410", slug: "ri1" });
  R.e2 = await addRow(T, "Ridgeway Underwriters", { street: "7350 Commerce Blvd Ste. 410", slug: "ri1" });
  R.e3 = await addRow(T, "Ridgeway Underwriters", { street: "7350 Commerce Blvd", slug: "ri1", status: "running" });
  // G44: eight rows at one street behind a building's name; a ninth whose office cell failed (its street not known).
  for (let i = 1; i <= 8; i++) R[`f${i}`] = await addRow(T, "Tannery Framing", { street: "Tannery Hall, 3318 Kestrel Brook Rd", slug: "tf" });
  R.f9 = await addRow(T, "Tannery Framing", { office: "error", slug: "tf", status: "error" });
  // G21: a row with no city or state (it fails) and the street row with its website: joined by name and website.
  R.g1 = await addRow(T, "Larkin Vet Clinic", { street: "128 Larkin Ln", slug: "lv", city: null, state: null, passes: false });
  R.g2 = await addRow(T, "Larkin Vet Clinic", { street: "128 Larkin Ln", slug: "lv" });
  // Two streets and a row with no street (G12's shape with a duplicate): both rows at the first street listed.
  R.k1 = await addRow(T, "Copper Kettle Diner", { street: "15 Birch Rd", slug: "ck1" });
  R.k2 = await addRow(T, "Copper Kettle Diner", { street: "15 Birch Road", slug: "ck2" });
  R.k3 = await addRow(T, "Copper Kettle Diner", { street: "900 Alder Ave", slug: "ck3" });
  R.k4 = await addRow(T, "Copper Kettle Diner", { slug: "ck4", source: "Clay" });
  R.ck1 = await addContact(T, R.k1, `office@${site("ck1")}`);
  R.ck2 = await addContact(T, R.k2, `office@${site("ck2")}`);
  for (const [k, name] of [["a", "Lantern Bakery"], ["b", "Mill Pond Hardware"], ["c", "Ready Teller Kiosk"], ["d", "Bayside Storage"], ["e", "Ridgeway Underwriters"],
    ["f", "Tannery Framing"], ["g", "Larkin Vet Clinic"], ["k", "Copper Kettle Diner"]]) KB[k] = baseOf(name);
}

// ── F2. The dry run and the review file ─────────────────────────────────────

async function partDryRun(/** @type {string} */ tmp) {
  section("F2. The dry run (scripts/mark-duplicate-companies.mjs): the street rule's lines on the made-up shapes, nothing written; the review file's columns");
  const listed = await all(`SELECT row_id::text AS id, listed FROM enrich_companies WHERE row_id = ANY($1::bigint[]) ORDER BY row_id`, [[R.k1, R.k2]]);
  check("(setup) both rows at the first street of the two-street name are listed, each with its general email", listed.length === 2 && listed.every((x) => x.listed));
  const before = await tState();
  const dry = backfill();
  check("the counts: 6 companies of two or more rows, 12 rows to mark (11 pass; 1 listed), 1 row with no city or state joined by name and website",
    dry.code === 0 && /^Dry run: 6 groups; 12 rows would be marked as duplicates \(11 pass the client's rules; 1 are listed today and would be unlisted\); 1 rows with no city or state match by name and website\.$/m.test(dry.out),
    dry.out);
  check("the street rule's line: 8 bases, 11 streets, 10 street companies, 2 rows with no street joined to their one street, 2 companies with no street " +
    "where the name has two streets, 3 bases the 12-16 rule merged now kept apart (G12's, G13's and the two-street name's), 1 row in no company (G13's failing row)",
    /^ {2}The street rule: 8 bases \(a name, or a website, in a town\); 11 streets; 10 street companies; 2 rows with no street joined to their base's one company; 2 companies with no street in bases with two or more companies; 3 bases the 12-16 rule merged are now kept apart; 1 rows in no company \(/m.test(dry.out) &&
      /^ {2}Streets joined by a website of their own: 0 companies of two or more streets \(0 rows, 0 streets in all\); 0 bases are one company only through a website/m.test(dry.out),
    dry.out);
  check("... left to the live step: the running row, the row whose office cell is not done, and nothing by the self-check",
    /Left to the live step \(they check themselves when worked\): 0 queued, 1 running, 0 held; 1 rows whose office cell is not done; 0 rows left by the self-check \(expected 0\)\. Groups with no row that passes the client's rules \(nothing marked\): 0\. Rows with no company key: 0\./.test(dry.out),
    dry.out);
  check("... 14 records to claim (G1's own row the street and K, G3's the same, three for G12, three for the two-street name), none to replace or drop",
    /^ {2}Company records: 14 to claim, 0 to replace, 0 to drop\. Marked before but not a duplicate now \(queued to check again\): 0\.$/m.test(dry.out), dry.out);
  check("... the riskiest merges are companies with two or more websites (3: G1's, G3's and the two-street name's, with two listed rows; G35 has one " +
    "website); the listed duplicate folds into its street's own row",
    /Riskiest merges: 3 companies have two or more websites of their own, or two or more streets joined by one \(1 with two or more listed rows\)\. Of the 1 listed rows that would be unlisted, 1 fold into an own row with another website of its own and 0 into one with none\./.test(dry.out) &&
      /1 general and 0 people under the rows it would mark; 1 general and 0 people emails usable and new/.test(dry.out), dry.out);
  const file = join(tmp, "review.csv");
  const withFile = backfill(`--review-out=${file}`);
  const csv = existsSync(file) ? parseCsv(readFileSync(file, "utf8")) : [];
  const col = (/** @type {string} */ n) => csv[0]?.indexOf(n) ?? -1;
  const lines = csv.slice(1);
  const lineOf = (/** @type {string} */ id) => lines.find((l) => l[col("row_id")] === id);
  check("the review file: the new columns, one line a row of the 6 companies (19 lines), a blank verdict",
    withFile.code === 0 && /Review file written \(6 groups, 19 rows: /.test(withFile.out) && same(csv[0], [...REVIEW_COLUMNS]) && lines.length === 19 &&
      lines.every((l) => l[col("your_verdict")] === "" && l[col("client")] === T), withFile.out);
  const ga = lines.filter((l) => l[col("key")] === KB.a);
  check("G1's lines: the key is the base, the company its street's record, the base's 1 street; the Clay own row first, with no street; the Maps row's street and key",
    ga.length === 2 && ga[0][col("row_id")] === R.a1 && ga[0][col("role")] === "own row" && ga[0][col("street")] === "" && ga[0][col("street_key")] === "" &&
      ga.every((l) => l[col("company")] === homeKeyOf(KB.a, "77orchardhillst") && l[col("streets")] === "1") &&
      ga[1][col("street")] === "77 Orchard Hill St Ste 210" && ga[1][col("street_key")] === "77orchardhillst" && ga[0][col("kind")] === "no_street_joined",
    JSON.stringify(ga));
  check("the two-street name's company at its first street (2 streets in the base); G21's row with no city or state matched by name and website; G44's 8 rows",
    lineOf(R.k2)?.[col("streets")] === "2" && lineOf(R.k2)?.[col("company")] === homeKeyOf(KB.k, "15birchrd") && lineOf(R.k2)?.[col("listed_now")] === "yes" &&
      lineOf(R.g1)?.[col("role")] === "no city or state" && lineOf(R.g1)?.[col("match")] === "name_and_site" &&
      lineOf(R.g1)?.[col("company")] === homeKeyOf(KB.g, "128larkinln") && lines.filter((l) => l[col("key")] === KB.f).length === 8 &&
      !lineOf(R.c1) && !lineOf(R.d2) && !lineOf(R.f9),
    JSON.stringify([lineOf(R.k2), lineOf(R.g1)]));
  const inRepo = join(REPO, "dbftest-review.csv");
  const refusedFile = backfill(`--review-out=${inRepo}`);
  check("... never inside the repository (it names clients): refused, no file", refusedFile.code === 2 && /never written inside this public repository/.test(refusedFile.out) &&
    !existsSync(inRepo), refusedFile.out);
  check("the dry runs wrote nothing: records, marks, splits, cells, rows, summaries, contacts, settings and the shared sites as they were", (await tState()) === before);
  return { csv, col, lines, before };
}

// ── F3. The refusals ────────────────────────────────────────────────────────

const writeCsv = (/** @type {string} */ file, /** @type {string[][]} */ rows) =>
  writeFileSync(file, rows.map((l) => l.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n"));

async function partRefusals(/** @type {string} */ tmp, /** @type {Awaited<ReturnType<typeof partDryRun>>} */ f) {
  section("F3. The refusals, each writing nothing: a review file drawn before the street rule, the worker without the street rule, no street input, " +
    "the bulk write limit");
  const { csv, col, lines } = f;
  // The reviewer's verdicts on the new file: G3's company all different, G44's third row not the same company.
  const verdicts = join(tmp, "verdicts.csv");
  writeCsv(verdicts, [csv[0], ...lines.map((l) => {
    const v = l[col("row_id")] === R.b1 ? "all different" : l[col("row_id")] === R.f3 ? "no" : "";
    return l.map((c, i) => (i === col("your_verdict") ? v : c));
  })]);
  // The same verdicts in a file drawn before the street rule: no company, street or street key, "addresses".
  const old = join(tmp, "pre-rule.csv");
  const keep = PRE_RULE_COLUMNS.map((c) => (c === "addresses" ? col("streets") : col(c)));
  writeCsv(old, [PRE_RULE_COLUMNS, ...lines.map((l) => keep.map((i) => (i === col("your_verdict") ? (l[col("row_id")] === R.f3 ? "no" : "") : l[i] ?? "")))]);
  const before = await tState();
  await heartbeat(ALL_CAPS);
  const preApply = backfill("--apply", `--verdicts=${old}`);
  const preDry = backfill(`--verdicts=${old}`);
  check("a review file drawn before the street rule (the 2026-12-18 file's columns) is refused, the dry run and --apply alike: exit 2, nothing written",
    preApply.code === 2 && preDry.code === 2 && /Stopped: the review file's verdicts can't all be read:\n {2}the file was drawn before the street rule; draw a new review file/.test(preApply.out) &&
      /Nothing written\./.test(preApply.out) && (await tState()) === before, `${preApply.out}\n${preDry.out}`);
  await heartbeat([COMPANY_RECORDS_CAPABILITY, GENERAL_SEARCH_CAPABILITY]);
  const noCap = backfill("--apply", `--verdicts=${verdicts}`);
  check("--apply refuses while the worker running lists company_records and general_search but not company_records_street (the street rule): exit 2, nothing written",
    noCap.code === 2 && /does not list company_records_street, so it would not run the street rule/.test(noCap.out) && (await tState()) === before, noCap.out);
  await heartbeat([COMPANY_RECORDS_CAPABILITY, GENERAL_SEARCH_CAPABILITY, COMPANY_STREET_CAPABILITY]);
  const noSite = backfill("--apply", `--verdicts=${verdicts}`);
  check("... and while it lists the street rule but not company_records_site (its website joining: such a worker would take a company of two streets apart again, and pay)",
    noSite.code === 2 && /does not list company_records_site, so it would not run the street rule's website joining/.test(noSite.out) && (await tState()) === before, noSite.out);
  await heartbeat(ALL_CAPS);
  await pool.query(`UPDATE enrich_columns SET inputs = inputs - 'street' WHERE table_id = $1 AND key = 'duplicate_of'`, [tables[T].companies]);
  const noInput = backfill("--apply", `--verdicts=${verdicts}`);
  const dryNoInput = backfill();
  check("... and while the Companies table's 'Duplicate of' lacks the street input (the recompile with --kinds=companies first); the dry run says so",
    noInput.code === 2 && new RegExp(`Stopped: 1 Companies table\\(s\\) lack the "Duplicate of" column or its street input \\(${T}\\): run scripts/recompile-pipeline-tables\\.mjs --apply --kinds=companies first\\. Nothing written\\.`).test(noInput.out) &&
      dryNoInput.code === 0 && /1 Companies table\(s\) lack the "Duplicate of" column or its street input: --apply refuses until the recompile/.test(dryNoInput.out),
    `${noInput.out}\n${dryNoInput.out}`);
  await pool.query(`UPDATE enrich_columns SET inputs = $2::jsonb WHERE table_id = $1 AND key = 'duplicate_of'`, [tables[T].companies, JSON.stringify(DUP_INPUTS)]);
  // The shared settings put back whatever happens here (a run killed meanwhile is put right by the next one's clean-up).
  const cpBefore = await storedCompanyPipeline();
  let tight;
  let tightUndo;
  try {
    await pool.query(`UPDATE enrich_settings SET value = value || '{"bulk_write_limit_gib": 1}'::jsonb WHERE key = 'company_pipeline'`);
    tight = backfill("--apply", `--verdicts=${verdicts}`);
    tightUndo = backfill("--undo");
  } finally {
    await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(cpBefore)]);
  }
  check("... and at or over the bulk write limit, printing the numbers: --apply and --undo both",
    tight.code === 2 && /^Stopped: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, at or over the limit of 1 GiB/m.test(tight.out) &&
      tightUndo.code === 2 && /at or over the limit of 1 GiB/.test(tightUndo.out), `${tight.out}\n${tightUndo.out}`);
  check("... nothing written by any of them (the switch still off for the client, no split, no shared sites refreshed)", (await tState()) === before);
  const dryVerdicts = backfill(`--verdicts=${verdicts}`);
  check("the new file's verdicts read in the dry run: 3 row splits (G3's two rows for 'all different', G44's third row for 'no'), 5 companies, 10 rows to mark, nothing written",
    dryVerdicts.code === 0 && /^The review file's verdicts: 3 row split\(s\) \(2 for companies all different\)\.$/m.test(dryVerdicts.out) &&
      /^Dry run: 5 groups; 10 rows would be marked as duplicates/m.test(dryVerdicts.out) && /Company records: 15 to claim, 0 to replace, 0 to drop\./.test(dryVerdicts.out) &&
      !/left out/.test(dryVerdicts.out) && (await tState()) === before, dryVerdicts.out);
  // The same file with a line of another client, and one whose row's street is not the one the reviewer saw (its street key
  // as if the row had moved since: the review's C-03).
  const other = join(tmp, "verdicts-other.csv");
  const moved = lines.map((l) => (l[col("row_id")] === R.f3 ? l.map((c, i) => (i === col("street_key") ? "1otherst" : i === col("your_verdict") ? "no" : c)) : null)).find(Boolean);
  writeCsv(other, [csv[0], ...lines.map((l) => {
    const v = l[col("row_id")] === R.b1 ? "all different" : "";
    return l.map((c, i) => (i === col("your_verdict") ? v : c));
  }), /** @type {string[]} */ (moved), csv[0].map((c) => ({ client: U, key: KB.a, company: homeKeyOf(KB.a, "77orchardhillst"), row_id: "999999999", match: "key", your_verdict: "no" })[c] ?? "")]);
  const scoped = backfill(`--verdicts=${other}`);
  check("with --client, a verdict line of another client is left out (counted), and a line whose row is not at the street the reviewer saw is left out, " +
    "named (it would be another company now): the dry run plans as if neither were there (G44 one company), and writes nothing",
    scoped.code === 0 && /^The review file's verdicts: 3 row split\(s\) \(2 for companies all different\)\.$/m.test(scoped.out) &&
      /^ {2}1 verdict line\(s\) of clients outside --client left out\.$/m.test(scoped.out) &&
      new RegExp(`^ {2}1 verdict line\\(s\\) whose row has changed since the review left out \\(--apply leaves them out too\\): line \\d+: the row's street has changed since the review\\.$`, "m").test(scoped.out) &&
      /^Dry run: 5 groups; 11 rows would be marked as duplicates/m.test(scoped.out) && (await tState()) === before, scoped.out);
  return { verdicts };
}

// ── F4. --apply ─────────────────────────────────────────────────────────────

async function partApply(/** @type {{ verdicts: string }} */ v) {
  section("F4. --apply: row splits, claims and marks by the street rule, the catch-up writing nothing, equal to the live step's decision; a second run, a running row");
  await heartbeat(ALL_CAPS);
  const ids = [tables[T].companies, tables[T].inboxes];
  const cellKeys = async () => new Set((await all(`SELECT row_id::text || ':' || column_key AS k FROM enrich_cells WHERE table_id = ANY($1::uuid[])`, [ids])).map((r) => r.k));
  const countsOf = async () => JSON.stringify(await one(
    `SELECT (SELECT count(*)::int FROM enrich_rows WHERE table_id = ANY($1::uuid[])) AS rows, (SELECT count(*)::int FROM enrich_companies WHERE client_tag = $2) AS companies,
            (SELECT count(*)::int FROM enrich_contacts WHERE client_tag = $2) AS contacts`, [ids, T]));
  const keysBefore = await cellKeys();
  const countsBefore = await countsOf();
  // The day the command stamps is its own (UTC): a run across midnight stamps either side of it.
  const day0 = TODAY();
  const applied = backfill("--apply", `--verdicts=${v.verdicts}`);
  const days = [day0, TODAY()];
  check("--apply: the 3 row splits written, the records claimed (15), 10 rows marked in 5 groups, the listed duplicate unlisted, its contact moved, the check on",
    applied.code === 0 && /^The review's verdicts: 3 split\(s\) written, 0 already there, 0 left out\.$/m.test(applied.out) &&
      /^Company records: 15 claimed, 0 replaced, 0 dropped; 0 bases changed since the scan, left to the live step\.$/m.test(applied.out) &&
      /^Marked 10 row\(s\); 1 unlisted, 0 relisted; 1 contact\(s\) moved to their company's own row; 0 busy and 0 changed since the scan, left to the live step\.$/m.test(applied.out) &&
      new RegExp(`^Marked 10 rows as duplicates in 5 groups; 1 unlisted, 0 relisted\\. The duplicate check is on for ${T}\\.$`, "m").test(applied.out),
    applied.out);
  check("the catch-up pass writes nothing: no record claimed, replaced or dropped, no row marked",
    /^Catch-up: company records: 0 claimed, 0 replaced, 0 dropped; 0 bases changed since the scan, left to the live step\.$/m.test(applied.out) &&
      /^Catch-up: marked 0 row\(s\); 0 unlisted, 0 relisted; 0 contact\(s\) moved/m.test(applied.out), applied.out);
  check("... and the listing check after it finds every listing in step (the pages' relists all ran): nothing relisted",
    /^Listings checked: 0 rows relisted \(out of step with their contacts or their mark\), 0 listed on a key no row held\.$/m.test(applied.out), applied.out);
  const recs = await recordsOf(T);
  const A = (/** @type {string} */ k, /** @type {string} */ st) => homeKeyOf(KB[k], st);
  check("the records: G1's Clay row holds its street and K; G3's two rows each their split key; G12 three companies; G13 one; G35 one; G44 its street and the split row; " +
    "G21 its street; the two-street name both streets and K (the row with no street)",
    same(recs, {
      [A("a", "77orchardhillst")]: R.a1, [KB.a]: R.a1, [`${KB.b}|r${R.b1}`]: R.b1, [`${KB.b}|r${R.b2}`]: R.b2,
      [A("c", "2290fenwickrd")]: R.c2, [A("c", "517slakeviewblvd")]: R.c3, [KB.c]: R.c1, [A("d", "1810us9")]: R.d1, [A("e", "7350commerceblvd")]: R.e1,
      [A("f", "3318kestrelbrookrd")]: R.f1, [`${KB.f}|r${R.f3}`]: R.f3, [A("g", "128larkinln")]: R.g2,
      [A("k", "15birchrd")]: R.k1, [A("k", "900alderave")]: R.k3, [KB.k]: R.k4,
    }), JSON.stringify(recs));
  const marks = await marksOf(T);
  check("the marks: each row under its own street's record and that record's holder; G21's row under the street record (its holder holds no K); none for G13's failing row, " +
    "the running row, the split rows, the row whose office cell is not done",
    same(marks, {
      [R.a2]: `${A("a", "77orchardhillst")} <- ${R.a1}`, [R.e2]: `${A("e", "7350commerceblvd")} <- ${R.e1}`,
      ...Object.fromEntries(["f2", "f4", "f5", "f6", "f7", "f8"].map((x) => [R[x], `${A("f", "3318kestrelbrookrd")} <- ${R.f1}`])),
      [R.g1]: `${A("g", "128larkinln")} <- ${R.g2}`, [R.k2]: `${A("k", "15birchrd")} <- ${R.k1}`,
    }), JSON.stringify(marks));
  const a2 = await cellOf(R.a2, "duplicate_of");
  const k2 = await cellOf(R.k2, "duplicate_of");
  const stamped = a2?.value?.marked;
  check("the cells: { row_id, key (the record key), rule, was, marked } and the street rule's words (G1: its own row has no street; the two-street name: the same street)",
    a2?.status === "done" && days.includes(stamped) && same(a2.value, { row_id: Number(R.a1), key: A("a", "77orchardhillst"), rule: "n1", was: "No general email found", marked: stamped }) &&
      a2.note === `Marked on ${stamped} with today's duplicates: same company as row ${R.a1} (same name, city and state; its own row has no street, and this is the name's only company there). Its outcome before was 'No general email found'. This row makes no paid step; nothing on it is deleted.` &&
      /\(same name, city and state, at the same street\)\. Its outcome before was 'Has a general email'\./.test(k2?.note ?? "") &&
      /\(same name and website; no city or state\)/.test((await cellOf(R.g1, "duplicate_of"))?.note ?? ""),
    JSON.stringify({ a2, k2 }));
  const ck2 = await one(`SELECT company_row_id::text AS under, moved_from::text AS moved FROM enrich_contacts WHERE row_id = $1`, [R.ck2]);
  const k2s = await one(`SELECT listed, outcome, duplicate_of::text AS dup FROM enrich_companies WHERE row_id = $1`, [R.k2]);
  check("the listed duplicate's contact is listed under its street's own row (not the row with no street, not the other street's), and it is unlisted",
    ck2?.under === R.k1 && ck2.moved === R.k2 && k2s?.listed === false && k2s.dup === R.k1 && k2s.outcome === "Duplicate of another row", JSON.stringify({ ck2, k2s }));
  const cp = await storedCompanyPipeline();
  check("the switch: company_pipeline.duplicates on, with the client listed (an audit row says so)",
    cp?.duplicates?.enabled === true && cp.duplicates.tags.includes(T) &&
      Boolean(await one(`SELECT 1 AS x FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE $1`, [`company_pipeline.duplicates on (mark-duplicate-companies --apply)%${T}%`])),
    JSON.stringify(cp?.duplicates));
  const keysAfter = await cellKeys();
  check("nothing deleted: every cell is still there (the marks add their own), the rows, summaries and contacts as many; a failing duplicate keeps its own Outcome",
    [...keysBefore].every((k) => keysAfter.has(k)) && (await countsOf()) === countsBefore &&
      (await cellOf(R.g1, "company_outcome"))?.value === "Excluded by the client's rules" && (await cellOf(R.a2, "company_outcome"))?.value === "Duplicate of another row",
    JSON.stringify({ counts: await countsOf(), countsBefore }));
  const live = await liveCheck(T);
  check(`--apply equals the live step: every worked row decided again by the street rule's decision on the database as --apply left it changes nothing ` +
    `(${live.street} street rule rows, ${live.split} split rows, ${live.noPlace} row with no city or state by the live rule-4 lookup); no base's sweep queues anything`,
    live.bad.length === 0 && live.street === 21 && live.split === 3 && live.noPlace === 1 && live.sweeps === 7 && live.sweepQueue.length === 0,
    JSON.stringify(live));

  const beforeClaims = await tState();
  const claimed = await liveClaims(T);
  check("... and the live claim itself (claimCompanyRecord, the step's own code) run on every worked row: 14 own rows, 10 duplicates of the very rows and keys " +
    "--apply marked, 1 free row; it writes nothing (no record, mark, recheck or queue)",
    claimed.bad.length === 0 && same(claimed.kinds, { own: 14, duplicate: 10, free: 1 }) && (await tState()) === beforeClaims, JSON.stringify(claimed));

  const state = await tState();
  await heartbeat(ALL_CAPS);
  const second = backfill("--apply", `--verdicts=${v.verdicts}`);
  check("a second run writes nothing: no record, mark, split, cell, summary, row or contact changes (only the shared sites' refresh time)",
    second.code === 0 && /^The review's verdicts: 0 split\(s\) written, 3 already there, 0 left out\.$/m.test(second.out) && /^Marked 0 rows as duplicates/m.test(second.out) &&
      withoutRefresh(await tState()) === withoutRefresh(state), second.out);
  const dryAfter = backfill();
  check("the dry run after it: already marked 10, nothing to claim, replace or drop, nothing marked before and not a duplicate now, nothing left by the self-check",
    dryAfter.code === 0 && /^Dry run: 5 groups; 0 rows would be marked/m.test(dryAfter.out) && /Already marked: 10\./.test(dryAfter.out) &&
      /Company records: 0 to claim, 0 to replace, 0 to drop\. Marked before but not a duplicate now \(queued to check again\): 0\./.test(dryAfter.out) &&
      /0 rows left by the self-check/.test(dryAfter.out), dryAfter.out);
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [R.e3]);
  await heartbeat(ALL_CAPS);
  const third = backfill("--apply");
  check("the row that was being worked is caught by the next run, under its street's record (its street without the suite)",
    third.code === 0 && /^Marked 1 rows as duplicates/m.test(third.out) && same(await markOf(R.e3), { key: A("e", "7350commerceblvd"), holder: R.e1, passes: true }), third.out);
  const live2 = await liveCheck(T);
  check("... and the live step agrees again (22 street rule rows)", live2.bad.length === 0 && live2.street === 22 && live2.sweepQueue.length === 0, JSON.stringify(live2));
}

// ── F5. writeClaims under the base locks ────────────────────────────────────

/** Client U's rows (F5 and F6). @type {Record<string, string>} */
const S = {};

async function scanU(/** @type {number} */ claimAt) {
  const lists = { ...NO_LISTS, splits: new Map() };
  const scannedRows = (await scanRows(pool, { tags: [U], lists })).get(U) ?? [];
  const records = (await readRecords(pool, { tags: [U] })).get(U) ?? null;
  return { lists, plan: planClient({ tag: U, rows: scannedRows, records, lists, claimAt }) };
}

async function partClaims() {
  section("F5. writeClaims under the live claim's base locks: a base locked elsewhere waited for; a base changed since the scan left; the catch-up writes nothing");
  await addTables(U);
  S.p1 = await addRow(U, "Pinecrest Laundry", { street: "41 Cobble Ln", slug: "pl1" });
  S.p2 = await addRow(U, "Pinecrest Laundry", { street: "41 Cobble Lane", slug: "pl2" });
  S.q1 = await addRow(U, "Quarry Tile", { street: "9 Slate Ave", slug: "qt1" });
  S.r1 = await addRow(U, "Rookwood Optics", { street: "306 Lens Way", slug: "ro1" });
  const P = baseOf("Pinecrest Laundry");
  const Q = baseOf("Quarry Tile");
  const Rb = baseOf("Rookwood Optics");
  const claimAt = Date.now();
  const { plan } = await scanU(claimAt);
  check("(setup) the plan claims each base's street record", same(plan.bases.map((w) => w.base).sort(), [P, Q, Rb].sort()) && plan.bases.every((w) => w.claims.length === 1));
  // A live claim on Quarry Tile's base after the scan.
  await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [U, homeKeyOf(Q, sk("9 Slate Ave")), S.q1]);
  // Rookwood's base locked elsewhere, as a live claim of that base holds it (company-records.mjs: its key space, and
  // hashtext of "<tag>|<base>"), taken here on its own so the backfill's lock is checked against the live claim's.
  const other = await pool.connect();
  let took = 0;
  let res = null;
  try {
    await other.query("BEGIN");
    await other.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))`, [BASE_LOCK_SPACE, `${U}|${Rb}`]);
    const t0 = Date.now();
    const pending = writeClaims(pool, [plan], { claimAt, tags: [U], retryMs: 10 }).then((x) => {
      took = Date.now() - t0;
      return x;
    });
    await sleep(1200);
    const during = await recordsOf(U);
    await other.query("COMMIT");
    res = await pending;
    check("writeClaims waits for a base locked as the live claim locks it (key space 164, hashtext of tag and base): nothing written while it waits",
      took >= 1100 && !during[homeKeyOf(P, sk("41 Cobble Ln"))] && !during[homeKeyOf(Rb, sk("306 Lens Way"))], JSON.stringify({ took, during }));
  } finally {
    await other.query("ROLLBACK").catch(() => {});
    other.release();
  }
  const recs = await recordsOf(U);
  check("... then writes the bases that are as the scan read them, and leaves the one a live claim changed since (counted)",
    res?.claimed === 2 && res.skipped === 1 && res.replaced === 0 && res.released === 0 &&
      same(recs, { [homeKeyOf(P, sk("41 Cobble Ln"))]: S.p1, [homeKeyOf(Q, sk("9 Slate Ave"))]: S.q1, [homeKeyOf(Rb, sk("306 Lens Way"))]: S.r1 }),
    JSON.stringify({ res, recs }));
  // lockBases takes a page's locks in one statement, in ascending order as the live claim does: with the higher of two
  // bases' locks held elsewhere, it holds the lower one while it waits (in another order it would hold neither).
  const ids = await all(`SELECT b, hashtext($1::text || '|' || b) AS id FROM unnest($2::text[]) AS b ORDER BY 2`, [U, [P, Q]]);
  const [lo, hi] = ids;
  const held = await pool.connect();
  const taker = await pool.connect();
  let lowFree = null;
  try {
    await held.query("BEGIN");
    await held.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [BASE_LOCK_SPACE, hi.id]);
    await taker.query("BEGIN");
    await taker.query("SET LOCAL lock_timeout = '5s'");
    const pid = (await taker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const taking = lockBases(taker, U, [hi.b, lo.b]);
    // Until the taker waits on a lock (its statement has reached the higher id, held here), however slow the machine.
    for (let i = 0; i < 100 && !(await one(`SELECT 1 AS x FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND NOT granted`, [pid])); i++) await sleep(50);
    lowFree = (await one(`SELECT pg_try_advisory_lock($1::int, $2::int) AS ok`, [BASE_LOCK_SPACE, lo.id])).ok;
    if (lowFree) await pool.query(`SELECT pg_advisory_unlock($1::int, $2::int)`, [BASE_LOCK_SPACE, lo.id]);
    await held.query("COMMIT");
    await taking;
  } finally {
    await held.query("ROLLBACK").catch(() => {});
    await taker.query("ROLLBACK").catch(() => {});
    held.release();
    taker.release();
  }
  check("lockBases takes a page's base locks in ascending order (one statement): waiting for the higher id held elsewhere, it already holds the lower one",
    lowFree === false, JSON.stringify({ lo, hi, lowFree }));
  const again = await scanU(Date.now());
  const res2 = await writeClaims(pool, [again.plan], { claimAt: Date.now(), tags: [U], retryMs: 10 });
  check("the catch-up's plan finds every base as it should be: nothing claimed, replaced, dropped or left", again.plan.bases.length === 0 &&
    res2.claimed === 0 && res2.replaced === 0 && res2.released === 0 && res2.skipped === 0, JSON.stringify(res2));
  return { claimAt, plan };
}

// ── F6. writeMarks decides each mark again ──────────────────────────────────

async function partMarks() {
  section("F6. writeMarks decides each mark again: a street changed since the scan; the 12-16 rule's marks decided again; a page reading its own marks");
  const P = baseOf("Pinecrest Laundry");
  // The 12-16 rule's state of another name: one record K, every other row marked under it, whatever its street.
  S.s1 = await addRow(U, "Sunbeam Cafe", { street: "10 Sun St", slug: "sc1" });
  S.s2 = await addRow(U, "Sunbeam Cafe", { street: "10 Sun Street", slug: "sc2" });
  S.s3 = await addRow(U, "Sunbeam Cafe", { street: "20 Moon Ave", slug: "sc3" });
  S.s4 = await addRow(U, "Sunbeam Cafe", { street: "20 Moon Ave", slug: "sc4", passes: false });
  S.s5 = await addRow(U, "Sunbeam Cafe", { street: "30 Star Rd", slug: "sc5", passes: false });
  S.s6 = await addRow(U, "Sunbeam Cafe", { street: "10 Sun St", slug: "sc6" });
  const SB = baseOf("Sunbeam Cafe");
  await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [U, SB, S.s1]);
  // As those marks leave a row (the review's E1): a passing one's Outcome "Duplicate of another row", its outcome before in
  // the cell's was (made distinct here); s6 marked by the live step first (its cell keeps no was).
  const WAS = { [S.s2]: "General emails sent to checks", [S.s3]: "No general email found", [S.s4]: "No general email found", [S.s5]: "No general email found" };
  for (const id of [S.s2, S.s3, S.s4, S.s5, S.s6]) {
    const pass = id === S.s2 || id === S.s3 || id === S.s6;
    await pool.query(`INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id, passes) VALUES ($1, $2, $3, $4, $5)`, [id, U, SB, S.s1, pass]);
    await pool.query(`UPDATE enrich_companies SET duplicate_of = $2, outcome = CASE WHEN $3 THEN $4 ELSE outcome END WHERE row_id = $1`, [id, S.s1, pass, DUPLICATE_ROW_OUTCOME]);
    if (pass) await pool.query(`UPDATE enrich_cells SET value = $2::jsonb WHERE row_id = $1 AND column_key = 'company_outcome'`, [id, JSON.stringify(DUPLICATE_ROW_OUTCOME)]);
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display, note) VALUES ($1, 'duplicate_of', $2, 'done', $3::jsonb, $4, $5)`,
      [id, tables[U].companies, JSON.stringify(id === S.s6 ? { row_id: Number(S.s1), key: SB, rule: "n1" } : { row_id: Number(S.s1), key: SB, rule: "n1", was: WAS[id], marked: "2026-12-17" }),
        `Duplicate of row ${S.s1}`, id === S.s6 ? `Same company as row ${S.s1}: the same name, city and state.` : "Marked on 2026-12-17 with today's duplicates: same company as row (same name, city and state)."]);
  }
  // A row with no street holding the company of the name's one street, a passing row and a failing row at that street.
  S.v1 = await addRow(U, "Velvet Mill", { slug: "vm1", source: "Clay" });
  S.v2 = await addRow(U, "Velvet Mill", { street: "5 Weave St", slug: "vm2" });
  S.v3 = await addRow(U, "Velvet Mill", { street: "5 Weave Street", slug: "vm3", passes: false });
  const V = baseOf("Velvet Mill");
  const claimAt = Date.now();
  const { lists, plan } = await scanU(claimAt);
  const planned = Object.fromEntries(plan.marks.map((m) => [m.row.id, `${m.key} <- ${m.holder}`]));
  check("(setup) the plan: Pinecrest's second row, the 12-16 marks under their streets' records, Velvet's two street rows under the row with no street's street record",
    same(planned, {
      [S.p2]: `${homeKeyOf(P, sk("41 Cobble Ln"))} <- ${S.p1}`, [S.s2]: `${homeKeyOf(SB, sk("10 Sun St"))} <- ${S.s1}`, [S.s4]: `${homeKeyOf(SB, sk("20 Moon Ave"))} <- ${S.s3}`,
      [S.s6]: `${homeKeyOf(SB, sk("10 Sun St"))} <- ${S.s1}`, [S.v2]: `${homeKeyOf(V, sk("5 Weave St"))} <- ${S.v1}`, [S.v3]: `${homeKeyOf(V, sk("5 Weave St"))} <- ${S.v1}`,
    }) && same(plan.stale.map((r) => r.id).sort(), [S.s3, S.s5].sort()) && plan.marks[plan.marks.length - 1].row.id === S.v3,
    JSON.stringify({ planned, stale: plan.stale.map((r) => r.id) }));
  const claims = await writeClaims(pool, [plan], { claimAt, tags: [U], retryMs: 10 });
  check("(setup) the claims: Sunbeam's K given up, its two streets claimed; Velvet's row with no street holds its street and K",
    claims.claimed === 4 && claims.released === 1 && claims.skipped === 0 && !(await recordsOf(U))[SB], JSON.stringify(claims));
  // Pinecrest's second row moved to another street after the scan (its office cell changed; the live step has not run).
  await setOffice(S.p2, "77 Other St");
  const day = TODAY();
  const w = await writeMarks(pool, plan, { lists, day, retryMs: 10 });
  check("a row whose street changed since the scan is decided again and left to the live step (changed), its planned mark not written",
    w.changed === 1 && w.marked === 5 && !(await markOf(S.p2)), JSON.stringify(w));
  const s2 = await cellOf(S.s2, "duplicate_of");
  const s4 = await cellOf(S.s4, "duplicate_of");
  check("a 12-16 mark decided again: the row is marked under its street's record and its cell says so (the key, the street words); its Outcome reading " +
    "'Duplicate of another row', the was its cell kept stays (for --undo) and the note names that outcome, not 'Duplicate of another row'",
    same(await markOf(S.s2), { key: homeKeyOf(SB, sk("10 Sun St")), holder: S.s1, passes: true }) && s2?.value?.key === homeKeyOf(SB, sk("10 Sun St")) &&
      /\(same name, city and state, at the same street\)/.test(s2?.note ?? "") && s2?.value?.was === WAS[S.s2] && s2?.value?.marked === day &&
      (s2?.note ?? "").includes(`Its outcome before was '${WAS[S.s2]}'.`) && !(s2?.note ?? "").includes(`'${DUPLICATE_ROW_OUTCOME}'`) &&
      same(await markOf(S.s4), { key: homeKeyOf(SB, sk("20 Moon Ave")), holder: S.s3, passes: false }), JSON.stringify(s2));
  check("... a failing one, whose Outcome a mark never changes, keeps its own Outcome as was (the client's rules' reason)",
    s4?.value?.was === "Excluded by the client's rules" && (await cellOf(S.s4, "company_outcome"))?.value === "Excluded by the client's rules", JSON.stringify(s4));
  const s6 = await cellOf(S.s6, "duplicate_of");
  check("... a row the live step marked first (its Outcome 'Duplicate of another row', no was kept) is marked with neither was nor marked, and says why: " +
    "its outcome before the check is not known, so --undo queues it as it queues the live step's marks",
    same(s6?.value, { row_id: Number(S.s1), key: homeKeyOf(SB, sk("10 Sun St")), rule: "n1" }) && !(s6?.note ?? "").startsWith("Marked on ") &&
      (s6?.note ?? "").includes("Its outcome before the duplicate check is not known, so --undo queues it.") &&
      same(await markOf(S.s6), { key: homeKeyOf(SB, sk("10 Sun St")), holder: S.s1, passes: true }), JSON.stringify(s6));
  const stale = await requeueStale(pool, plan.stale);
  check("... the rows the street rule no longer marks are queued for the live step: the other street's own row and the failing row at a street no passing row has",
    stale === 2 && (await statusOf(S.s3)) === "queued" && (await statusOf(S.s5)) === "queued" && (await statusOf(S.s2)) === "done", String(stale));
  check("a failing row at a street whose passing row is itself a duplicate (of a row with no street) is marked in the same page: the page decides again once that mark is written",
    same(await markOf(S.v2), { key: homeKeyOf(V, sk("5 Weave St")), holder: S.v1, passes: true }) &&
      same(await markOf(S.v3), { key: homeKeyOf(V, sk("5 Weave St")), holder: S.v1, passes: false }) &&
      /its own row has no street, and this is the name's only company there/.test((await cellOf(S.v3, "duplicate_of"))?.note ?? ""));
  // Its street back: the next run (the catch-up) marks it.
  await setOffice(S.p2, "41 Cobble Ln");
  const again = await scanU(Date.now());
  const w2 = await writeMarks(pool, again.plan, { lists, day: TODAY(), retryMs: 10 });
  check("... once its street is back, the next run marks it, and writes nothing else (the other marks already there, no record to write)",
    w2.marked === 1 && w2.changed === 0 && again.plan.bases.length === 0 && same(await markOf(S.p2), { key: homeKeyOf(P, sk("41 Cobble Ln")), holder: S.p1, passes: true }),
    JSON.stringify(w2));
  const live = await liveCheck(U);
  check("the live step agrees with every mark written (the queued rows left to it)", live.bad.length === 0 && live.street === 11 && live.sweepQueue.length === 0,
    JSON.stringify(live));
  const uState = async () => JSON.stringify({
    records: await all(`SELECT key, row_id::text AS row_id, claimed_at::text AS at FROM enrich_company_records WHERE client_tag = $1 ORDER BY key`, [U]),
    marks: await all(`SELECT row_id::text AS row_id, key, holder_row_id::text AS holder, passes, marked_at::text AS at, recheck_at::text AS recheck
                        FROM enrich_company_duplicates WHERE client_tag = $1 ORDER BY row_id`, [U]),
    rows: await all(`SELECT id::text AS id, run_status, updated_at::text AS at FROM enrich_rows WHERE table_id = $1 ORDER BY id`, [tables[U].companies]),
  });
  const beforeClaims = await uState();
  const claimed = await liveClaims(U);
  check("... and the live claim itself run on each of those rows writes nothing: 5 own rows, 6 duplicates of the rows and keys marked",
    claimed.bad.length === 0 && same(claimed.kinds, { own: 5, duplicate: 6 }) && (await uState()) === beforeClaims, JSON.stringify(claimed));
}

// ── F7. --undo ──────────────────────────────────────────────────────────────

async function partUndo() {
  section("F7. --undo: the marks put back, the records dropped, the contact back where it was found, the splits kept");
  const undoDry = backfill("--undo", "--dry-run");
  check("--undo's dry run: 11 marks of this script put back, none of the worker's, 15 records dropped, 1 contact moved back",
    undoDry.code === 0 && new RegExp(`would switch the duplicate check off for ${T}, put 11 marks of this script back \\(no row queued\\), clear 0 marks of the worker's and queue those rows, and drop 15 company records\\. Nothing written\\.`).test(undoDry.out) &&
      /^It would move 1 contacts \(1 general, 0 people\) back under the rows they were found under\./m.test(undoDry.out), undoDry.out);
  const undone = backfill("--undo");
  const k2 = await one(`SELECT listed, outcome, duplicate_of FROM enrich_companies WHERE row_id = $1`, [R.k2]);
  const ck2 = await one(`SELECT company_row_id::text AS under, moved_from FROM enrich_contacts WHERE row_id = $1`, [R.ck2]);
  check("--undo: the check off for the client, 11 marks cleared and put back, no row queued, the records dropped (street records too), the splits kept",
    undone.code === 0 && new RegExp(`^Duplicate check off for ${T}; 11 marks cleared and their outcomes put back \\(11 of this script's, no row queued\\); 0 rows marked by the worker queued again; 15 company records dropped\\.`, "m").test(undone.out) &&
      !(await storedCompanyPipeline())?.duplicates?.tags?.includes(T) && !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE client_tag = $1`, [T])) &&
      !(await one(`SELECT 1 AS x FROM enrich_company_duplicates WHERE client_tag = $1`, [T])) &&
      (await one(`SELECT count(*)::int AS n FROM enrich_company_splits WHERE client_tag = $1`, [T])).n === 3, undone.out);
  check("... the listed duplicate's contact back under it (moved_from cleared), and it is listed again with its outcome back",
    ck2?.under === R.k2 && ck2.moved_from === null && k2?.listed === true && k2.duplicate_of === null && k2.outcome === "Has a general email" &&
      (await cellOf(R.k2, "company_outcome"))?.value === "No general email found" && (await cellOf(R.k2, "duplicate_of"))?.note === "Switched off: company_duplicates",
    JSON.stringify({ k2, ck2 }));
}

// ── F8. writeMarks under the base locks ─────────────────────────────────────

/** Client RV's rows (F8, F9). @type {Record<string, string>} */
const M = {};
const listingOf = (/** @type {string} */ rowId) =>
  one(`SELECT listed, outcome, general_emails, duplicate_of::text AS dup, updated_at::text AS at FROM enrich_companies WHERE row_id = $1`, [rowId]);

async function scanRV() {
  const lists = { ...NO_LISTS, splits: new Map() };
  const scannedRows = (await scanRows(pool, { tags: [RV], lists })).get(RV) ?? [];
  const records = (await readRecords(pool, { tags: [RV] })).get(RV) ?? null;
  return { lists, plan: planClient({ tag: RV, rows: scannedRows, records, lists, claimAt: Date.now() }) };
}

/** The pool, with every statement written down: on the pool itself, or on which client (a transaction's). */
function recordingPool(/** @type {Array<{ on: string, sql: string }>} */ log) {
  let n = 0;
  return {
    query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
      log.push({ on: "pool", sql });
      return pool.query(sql, params);
    },
    connect: async () => {
      const c = await pool.connect();
      const on = `client ${++n}`;
      return {
        query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
          log.push({ on, sql });
          return c.query(sql, params);
        },
        release: (/** @type {any} */ e) => c.release(e),
      };
    },
  };
}
/** The statement relist() runs (project-contacts.mjs RELIST): it sets the counts from the contacts. */
const RELIST_SQL = /general_emails = w\.general_emails/;

async function partMarkLocks() {
  section("F8. writeMarks under the live claim's base locks (the review's E5 and C-02): it waits for a base locked elsewhere and writes nothing stale; " +
    "a lock held past its retries stops it, that page unwritten; a page at a time; no relist while a page holds its locks");
  await addTables(RV);
  // One street's company: the own row and three duplicates (two passing, one failing); the own row and the first
  // duplicate listed, each with its general email at its own website.
  M.t1 = await addRow(RV, "Thimble Works", { street: "8 Pin St", slug: "tw1" });
  M.t2 = await addRow(RV, "Thimble Works", { street: "8 Pin Street", slug: "tw2" });
  M.t3 = await addRow(RV, "Thimble Works", { street: "8 Pin St", slug: "tw3" });
  M.t4 = await addRow(RV, "Thimble Works", { street: "8 Pin St", slug: "tw4", passes: false });
  M.ct1 = await addContact(RV, M.t1, `office@${site("tw1")}`);
  M.ct2 = await addContact(RV, M.t2, `office@${site("tw2")}`);
  const TB = baseOf("Thimble Works");
  const rec = homeKeyOf(TB, sk("8 Pin St"));
  const { lists, plan } = await scanRV();
  const planned = Object.fromEntries(plan.marks.map((m) => [m.row.id, `${m.key} <- ${m.holder}`]));
  check("(setup) one street's company: its own row the listed one with the lowest id, the other three marked under its record, the listed duplicate first",
    same(planned, { [M.t2]: `${rec} <- ${M.t1}`, [M.t3]: `${rec} <- ${M.t1}`, [M.t4]: `${rec} <- ${M.t1}` }) && plan.marks[0].row.id === M.t2 &&
      (await listingOf(M.t2))?.listed === true && (await listingOf(M.t1))?.listed === true, JSON.stringify(planned));
  await writeClaims(pool, [plan], { claimAt: Date.now(), retryMs: 10 });

  // A live claim holds the base's lock and, under it, gives the street's record to the second row (as a takeover would).
  const other = await pool.connect();
  let took = 0;
  /** @type {any} */
  let w = null;
  /** @type {any} */
  let during = null;
  try {
    await other.query("BEGIN");
    await other.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))`, [BASE_LOCK_SPACE, `${RV}|${TB}`]);
    await other.query(`UPDATE enrich_company_records SET row_id = $3 WHERE client_tag = $1 AND key = $2`, [RV, rec, M.t2]);
    const t0 = Date.now();
    const pending = writeMarks(pool, plan, { lists, day: TODAY(), retryMs: 10, pageRows: 1 }).then((x) => {
      took = Date.now() - t0;
      return x;
    });
    await sleep(1200);
    during = await marksOf(RV);
    await other.query("COMMIT");
    w = await pending;
  } finally {
    await other.query("ROLLBACK").catch(() => {});
    other.release();
  }
  check("writeMarks waits for a base a live claim holds locked, then decides each row on the base as that claim left it: none of the plan's marks " +
    "(under the record's earlier holder) is written, every row left to the live step, the listed row as it was",
    took >= 1100 && Object.keys(during ?? {}).length === 0 && w?.marked === 0 && w?.changed === 3 && Object.keys(await marksOf(RV)).length === 0 &&
      (await listingOf(M.t2))?.listed === true, JSON.stringify({ took, w }));
  await pool.query(`UPDATE enrich_company_records SET row_id = $3 WHERE client_tag = $1 AND key = $2`, [RV, rec, M.t1]);

  // The base's lock held past writeMarks' retries (3 waits of 5 s each, inTransaction's).
  const held = await pool.connect();
  /** @type {any} */
  let err = null;
  const t1 = Date.now();
  const cellsBefore = await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_cells WHERE table_id = $1`, [tables[RV].companies]);
  try {
    await held.query("BEGIN");
    await held.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))`, [BASE_LOCK_SPACE, `${RV}|${TB}`]);
    err = await writeMarks(pool, plan, { lists, day: TODAY(), retryMs: 10 }).then(() => null, (e) => e);
  } finally {
    await held.query("ROLLBACK").catch(() => {});
    held.release();
  }
  check("a base lock held past writeMarks' retries (three lock waits of 5 s) stops it with the lock's error, and nothing of that page is written " +
    "(no mark, no cell, the listed row still listed): the command fails, and a run again goes on",
    err?.code === "55P03" && Date.now() - t1 >= 14_000 && Object.keys(await marksOf(RV)).length === 0 && (await listingOf(M.t2))?.listed === true &&
      same(await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_cells WHERE table_id = $1`, [tables[RV].companies]), cellsBefore),
    `${err?.code} ${err?.message} after ${Date.now() - t1} ms`);

  // Free again: a page at a time, each page's statements written down.
  /** @type {Array<{ on: string, sql: string }>} */
  const statements = [];
  /** @type {string[]} */
  const logs = [];
  const w3 = await writeMarks(/** @type {any} */ (recordingPool(statements)), plan, { lists, day: TODAY(), retryMs: 10, pageRows: 1, log: (l) => logs.push(l) });
  /** @type {Map<string, string[][]>} each client's transactions, BEGIN to COMMIT */
  const txs = new Map();
  for (const s of statements) {
    if (s.on === "pool") continue;
    const list = txs.get(s.on) ?? [];
    if (/^BEGIN/.test(s.sql)) list.push([]);
    list[list.length - 1]?.push(s.sql);
    txs.set(s.on, list);
  }
  const pages = [...txs.values()].flat().filter((t) => t.some((sql) => /pg_advisory_xact_lock/.test(sql)));
  check("... a page at a time (pageRows 1: three pages, three transactions, each taking the base's lock): the three marks written",
    w3.marked === 3 && pages.length === 3 && logs.length === 2 && /: 1 of 3 marks looked at$/.test(logs[0] ?? "") &&
      same(await marksOf(RV), { [M.t2]: `${rec} <- ${M.t1}`, [M.t3]: `${rec} <- ${M.t1}`, [M.t4]: `${rec} <- ${M.t1}` }), JSON.stringify({ w3, logs }));
  check("... each page's transaction, from its lock to its commit, runs a few statements and no relist (one statement a row, from far away they held " +
    "the locks for seconds); the relists run on the pool after the commit",
    pages.every((t) => !t.some((sql) => RELIST_SQL.test(sql)) && t.length <= 20) &&
      statements.filter((s) => s.on === "pool" && RELIST_SQL.test(s.sql)).length >= 3, JSON.stringify(pages.map((t) => t.length)));
  const [l1, l2] = [await listingOf(M.t1), await listingOf(M.t2)];
  check("... and the listings follow: the listed duplicate unlisted ('Duplicate of another row'), its general email listed under its own row (2 now)",
    l2?.listed === false && l2.outcome === DUPLICATE_ROW_OUTCOME && l2.general_emails === 0 && l1?.listed === true && l1.general_emails === 2,
    JSON.stringify({ l1, l2 }));
}

// ── F9. A run stopped part way, deleted own rows, verdicts as the rows are now ─

async function partRepairs() {
  section("F9. A run stopped after a page's commit, put right by the next (repairListing); a deleted own row's record taken over with its answers; " +
    "the verdicts against the rows as they are now");
  // Two listed rows of one street's company, and a row of another name with the second one's website (its listing key),
  // waiting "Listed under another row" on it.
  M.b1 = await addRow(RV, "Burrow Lamps", { street: "5 Wick Ln", slug: "bl1" });
  M.b2 = await addRow(RV, "Burrow Lamps", { street: "5 Wick Lane", slug: "bl2" });
  await addContact(RV, M.b1, `office@${site("bl1")}`);
  await addContact(RV, M.b2, `office@${site("bl2")}`);
  M.b3 = await addRow(RV, "Burrow Lamps Annex", { street: "7 Flame St", slug: "bl2" });
  await addContact(RV, M.b3, `desk@${site("bl2")}`);
  check("(setup) the two rows listed, the other name's row waiting 'Listed under another row' on the second one's listing key",
    (await listingOf(M.b1))?.listed === true && (await listingOf(M.b2))?.listed === true && (await listingOf(M.b3))?.outcome === "Listed under another row");
  const first = await scanRV();
  await writeClaims(pool, [first.plan], { claimAt: Date.now(), retryMs: 10 });
  // The run stops right after the page's commit, at its first relist (as Ctrl-C, a crash or a lost connection there would).
  let fired = false;
  const stopping = {
    query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => {
      if (!fired && RELIST_SQL.test(sql)) {
        fired = true;
        return Promise.reject(new Error("stopped here (made up)"));
      }
      return pool.query(sql, params);
    },
    connect: () => pool.connect(),
  };
  const stopped = await writeMarks(/** @type {any} */ (stopping), first.plan, { lists: first.lists, day: TODAY(), retryMs: 10 }).then(() => null, (e) => e);
  const BB = baseOf("Burrow Lamps");
  check("(setup) a run stopped after the page's commit, before its relists: the duplicate marked and its contact under its own row, but still listed",
    stopped?.message === "stopped here (made up)" && same(await markOf(M.b2), { key: homeKeyOf(BB, sk("5 Wick Ln")), holder: M.b1, passes: true }) &&
      (await listingOf(M.b2))?.listed === true && (await listingOf(M.b1))?.general_emails === 1, String(stopped?.message));
  const rerun = await scanRV();
  const w = await writeMarks(pool, rerun.plan, { lists: rerun.lists, day: TODAY(), retryMs: 10 });
  check("... the next run finds that row marked already: nothing to mark, so its own relists would never run again",
    rerun.plan.marks.length === 0 && rerun.plan.stats.already >= 4 && w.marked === 0, JSON.stringify(rerun.plan.stats));
  const rep = await repairListing(pool, { tags: [RV], retryMs: 10 });
  const [b1, b2, b3] = [await listingOf(M.b1), await listingOf(M.b2), await listingOf(M.b3)];
  check("its listing check puts it right: the duplicate unlisted ('Duplicate of another row', its counts 0), its own row listed with both general emails, " +
    "and the other name's row waiting on the key it gave up listed",
    rep.relisted === 2 && rep.freedListed === 1 && b2?.listed === false && b2.outcome === DUPLICATE_ROW_OUTCOME && b2.general_emails === 0 &&
      b1?.listed === true && b1.general_emails === 2 && b3?.listed === true, JSON.stringify({ rep, b1, b2, b3 }));
  const companies = () => one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_companies WHERE client_tag = $1`, [RV]);
  const before = await companies();
  const rep2 = await repairListing(pool, { tags: [RV], retryMs: 10 });
  check("... and a second check finds every listing in step: nothing relisted, no row written", rep2.relisted === 0 && rep2.freedListed === 0 && same(await companies(), before) &&
    rep2.looked === Number(before.n), JSON.stringify(rep2));

  // A deleted own row (the review's D3): its street's record, and an ns1 key's, taken over with its recorded answers.
  M.g0 = await addRow(RV, "Garnet Mills", { street: "4 Spindle St", slug: "gm0" });
  M.g1 = await addRow(RV, "Garnet Mills", { street: "4 Spindle Street", slug: "gm1" });
  M.n0 = await addRow(RV, "Garnet Mills", { slug: "gm9", city: null, state: null });
  M.n1 = await addRow(RV, "Garnet Mills", { slug: "gm9", city: null, state: null });
  const GB = baseOf("Garnet Mills");
  const gRec = homeKeyOf(GB, sk("4 Spindle St"));
  const nKey = /** @type {string} */ (companyKeyOf({ company: `Garnet Mills ${RUN}`, domain: site("gm9") }, NO_LISTS)?.key);
  const answer = (/** @type {string} */ rowId) =>
    ({ status: "done", value: { company_emails_found: `info@${site("gm0")}` }, display: null, at: new Date(Date.now() - 86_400_000).toISOString(), found: true, emails: 1, row_id: Number(rowId) });
  for (const [key, holder] of [[gRec, M.g0], [nKey, M.n0]]) {
    await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [RV, key, holder]);
    await pool.query(`INSERT INTO enrich_search_ledger (kind, client_tag, key, searched_at, answers) VALUES ($1, $2, $3, now() - interval '1 day', $4::jsonb)`,
      [GENERAL_SEARCH_KIND, RV, key === gRec ? GB : key, JSON.stringify({ [FIRST_SEARCH]: answer(holder) })]);
  }
  await pool.query(`DELETE FROM enrich_rows WHERE id = ANY($1::bigint[])`, [[M.g0, M.n0]]);
  const g = await scanRV();
  const gWrite = g.plan.bases.find((x) => x.base === GB);
  check("the plan takes a deleted own row's record over by compare-and-set (gone), a street's and an ns1 key's alike",
    same(gWrite?.claims, [{ key: gRec, row: M.g1, replace: M.g0, gone: true }]) && same(g.plan.claims.filter((c) => c.key === nKey), [{ key: nKey, row: M.n1, replace: M.n0, gone: true }]) &&
      g.plan.stats.fromGone === 2, JSON.stringify({ gWrite, claims: g.plan.claims }));
  const gc = await writeClaims(pool, [g.plan], { claimAt: Date.now(), retryMs: 10 });
  const [lg, ln] = [await readLedger(pool, { tag: RV, key: GB }), await readLedger(pool, { tag: RV, key: nKey })];
  check("writeClaims takes both records, and in the same transaction gives the deleted rows' recorded general email answers to the new own rows " +
    "(row_id the new holder, searched_by the row that searched), as the live claim does: the company's next own row takes them with no new search",
    gc.fromGone === 2 && gc.answersMoved === 2 && (await recordsOf(RV))[gRec] === M.g1 && (await recordsOf(RV))[nKey] === M.n1 &&
      lg?.answers?.[FIRST_SEARCH]?.row_id === Number(M.g1) && lg.answers[FIRST_SEARCH].searched_by === Number(M.g0) &&
      ln?.answers?.[FIRST_SEARCH]?.row_id === Number(M.n1) && ln.answers[FIRST_SEARCH].searched_by === Number(M.n0), JSON.stringify({ gc, lg, ln }));

  // The backfill's base read leaves out a rule-4 row's mark (the review's CC5): a deleted row's street record still there (a
  // base whose records the claims have not written), and a row with no city or state marked under it, passing.
  M.o1 = await addRow(RV, "Oriel Glass", { street: "3 Lens Rd", slug: "og1" });
  M.o2 = await addRow(RV, "Oriel Glass", { slug: "og2" });
  M.o3 = await addRow(RV, "Oriel Glass", { street: "9 Prism Ave", slug: "og3" });
  M.o4 = await addRow(RV, "Oriel Glass", { street: "9 Prism Ave", slug: "og3", city: null, state: null });
  const OB = baseOf("Oriel Glass");
  for (const [key, holder] of [[homeKeyOf(OB, sk("3 Lens Rd")), M.o1], [OB, M.o1], [homeKeyOf(OB, sk("9 Prism Ave")), M.o3]]) {
    await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [RV, key, holder]);
  }
  await pool.query(`INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id, passes) VALUES ($1, $2, $3, $4, true)`,
    [M.o4, RV, homeKeyOf(OB, sk("9 Prism Ave")), M.o3]);
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [M.o3]);
  const o = await scanRV();
  const oMark = o.plan.marks.find((m) => m.row.id === M.o2);
  const wo = await writeMarks(pool, { ...o.plan, marks: o.plan.marks.filter((m) => m.row.id === M.o2) }, { lists: o.lists, day: TODAY(), retryMs: 10 });
  check("the backfill's base read leaves out a rule-4 row's mark (no city or state; marked, passing, under a deleted row's street record still there): " +
    "the row with no street is marked under the name's one live street's company, as the plan has it (counted, that mark would make two streets " +
    "live, and the row with no street the company with no street's own row)",
    oMark?.key === OB && oMark.holder === M.o1 && wo.marked === 1 && wo.changed === 0 && same(await markOf(M.o2), { key: OB, holder: M.o1, passes: true }),
    JSON.stringify({ oMark, wo }));

  // A rule-4 mark stands only beside the row's office cell done with no city or state, the cell the base's read tells it by
  // (the review's NF1): one whose office step failed since the scan is left to the live step, and the next scan leaves it.
  M.k1 = await addRow(RV, "Dapple Kiln", { street: "6 Ember St", slug: "dk1" });
  M.k2 = await addRow(RV, "Dapple Kiln", { street: "6 Ember St", slug: "dk1", city: null, state: null });
  const DKB = baseOf("Dapple Kiln");
  const dkRec = homeKeyOf(DKB, sk("6 Ember St"));
  await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [RV, dkRec, M.k1]);
  const dk = await scanRV();
  const dkMark = dk.plan.marks.find((m) => m.row.id === M.k2);
  // Its next pass's office step failed (the cell in error, the row parked), after the scan and before the marks are written.
  await pool.query(`UPDATE enrich_cells SET status = 'error', value = NULL, note = 'made-up outage' WHERE row_id = $1 AND column_key = 'office'`, [M.k2]);
  await pool.query(`UPDATE enrich_rows SET run_status = 'error' WHERE id = $1`, [M.k2]);
  const wk = await writeMarks(pool, { ...dk.plan, marks: dk.plan.marks.filter((m) => m.row.id === M.k2) }, { lists: dk.lists, day: TODAY(), retryMs: 10 });
  const dk2 = await scanRV();
  check("a row with no city or state the plan joins by name and website (its office cell done with no city or state) whose office step fails before its mark " +
    "is written: left to the live step (counted changed, no mark), and the next scan leaves it too (its place is not known: counted with the rows whose " +
    "office cell is not done), so no rule-4 mark stands beside an office cell that is not done, which the base's read would count",
    dkMark?.matched === "name_and_site" && dkMark.key === dkRec && dkMark.holder === M.k1 && wk.marked === 0 && wk.changed === 1 && !(await markOf(M.k2)) &&
      !dk2.plan.marks.some((m) => m.row.id === M.k2) && !dk2.plan.matched.some((m) => m.row.id === M.k2) && dk2.plan.stats.noOffice === dk.plan.stats.noOffice + 1,
    JSON.stringify({ dkMark, wk, noOffice: [dk.plan.stats.noOffice, dk2.plan.stats.noOffice] }));

  // The verdicts against the rows as they are now (the review's C-03).
  M.t5 = await addRow(RV, "Thimble Works", { office: "error", slug: "tw5", status: "error" });
  const TB = baseOf("Thimble Works");
  const verdict = (/** @type {string} */ rowId, /** @type {string} */ street, /** @type {number} */ line, match = "key", key = TB) =>
    ({ clientTag: RV, key, rowId, line, match, why: /** @type {const} */ ("no"), company: homeKeyOf(key, street), street });
  const lines = [verdict(M.t3, "8pinst", 2), verdict(M.t2, "99otherst", 3), verdict(M.t5, "", 4), verdict(M.n1, "", 5, "name_and_site", GB),
    verdict(S.p1, "41cobbleln", 6)];
  const fit = await checkVerdicts(pool, lines, { lists: NO_LISTS });
  check("checkVerdicts keeps a line whose row is still at the street the reviewer saw (and a row matched by name and website, whose street is never " +
    "read), and leaves out, named, a row now at another street (another company, never compared), one whose office cell is not done, another client's",
    same(fit.ok.map((s) => s.line), [2, 5]) && same(fit.skipped, [
      { line: 3, why: "the row's street has changed since the review" }, { line: 4, why: "the row's street is not known now (its office cell is not done)" },
      { line: 6, why: "the row is gone, or is another client's" },
    ]), JSON.stringify(fit));
  const wv = await writeVerdicts(pool, [lines[0], lines[1]], { lists: NO_LISTS });
  check("... and writeVerdicts writes only the lines that fit (one split; the moved row's line left out, counted)",
    wv.added === 1 && wv.kept === 0 && wv.skipped.length === 1 && wv.skipped[0].line === 3 &&
      same(await all(`SELECT key, row_id::text AS row_id FROM enrich_company_splits WHERE client_tag = $1`, [RV]), [{ key: TB, row_id: M.t3 }]), JSON.stringify(wv));
}

// ── F10. The website refinement ─────────────────────────────────────────────

const WEB = `${PREFIX}D`; // F10's client: the website refinement end to end
/** The command run on WEB, as backfill() runs it on T. */
function backfillWeb(/** @type {string[]} */ ...args) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, "mark-duplicate-companies.mjs"), `--client=${WEB}`, "--settle-seconds=0", ...args],
    { env: { PATH: process.env.PATH, DATABASE_URL: url }, encoding: "utf8", timeout: 300_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

async function partWebsite(/** @type {string} */ tmp) {
  section("F10. The website refinement (streets whose rows share a website of their own are one company): the plan, the dry run's lines, the review file and its new stratum, " +
    "a reviewer's 'all different', --apply equal to the live step, a shared website left apart, the listing check counted and put right, --undo");
  await addTables(WEB);
  /** @type {Record<string, string>} */
  const H = {};
  // A chain's branches in one town on one website: three streets, and a row with no website at the second street.
  H.h1 = await addRow(WEB, "Harborline Pharmacy", { street: "10 Pier St", slug: "hp" });
  H.h2 = await addRow(WEB, "Harborline Pharmacy", { street: "220 Dock Ave", slug: "hp" });
  H.h3 = await addRow(WEB, "Harborline Pharmacy", { street: "35 Wharf Rd", slug: "hp" });
  H.h4 = await addRow(WEB, "Harborline Pharmacy", { street: "220 Dock Avenue", web: null });
  // Two streets of a name on a website more than 3 names use (a shared site): never joined, two companies.
  H.s1 = await addRow(WEB, "Seaview Tackle", { street: "5 Gull Ln", slug: "sharedtk" });
  H.s2 = await addRow(WEB, "Seaview Tackle", { street: "80 Tern Way", slug: "sharedtk" });
  for (const n of ["Two", "Three", "Four"]) H[`s${n}`] = await addRow(WEB, `Seaview Bait ${n}`, { street: "1 Other St", slug: "sharedtk", city: "Peoria" });
  // A row whose stored counts are out of step with its contacts (none): a row none of the run's marks touch.
  await pool.query(`UPDATE enrich_companies SET general_emails = 5 WHERE row_id = $1`, [H.sTwo]);
  const HB = baseOf("Harborline Pharmacy");
  const SB = baseOf("Seaview Tackle");
  const hk = (/** @type {string} */ st) => homeKeyOf(HB, sk(st));

  resetKeyListsCache();
  const lists = { ...(await keyLists(pool)), shared: new Set([site("sharedtk")]) };
  const scannedRows = (await scanRows(pool, { tags: [WEB], lists })).get(WEB) ?? [];
  const plan = planClient({ tag: WEB, rows: scannedRows, records: null, lists, claimAt: Date.now() });
  const hBase = plan.bases.find((w) => w.base === HB);
  const g = plan.groups.find((x) => x.key === HB);
  check("the plan: the chain's three streets one company, its own row holding each street's record, the other rows marked under their own street's record " +
    "(the row with no website at the second street too); the shared website's two streets two companies, nothing marked",
    same(hBase?.claims.map((c) => [c.key, c.row]).sort(), [[hk("10 Pier St"), H.h1], [hk("220 Dock Ave"), H.h1], [hk("35 Wharf Rd"), H.h1]].sort()) &&
      same(plan.marks.filter((m) => m.base === HB).map((m) => [m.row.id, m.key, m.holder]).sort(),
        [[H.h2, hk("220 Dock Ave"), H.h1], [H.h3, hk("35 Wharf Rd"), H.h1], [H.h4, hk("220 Dock Ave"), H.h1]].sort()) &&
      same(g?.companyStreets, [sk("10 Pier St"), sk("220 Dock Ave"), sk("35 Wharf Rd")]) && same(g?.companySites, [site("hp")]) && g?.risky === true &&
      same(plan.bases.find((w) => w.base === SB)?.claims.map((c) => c.row).sort(), [H.s1, H.s2].sort()) && !plan.marks.some((m) => m.base === SB) &&
      plan.stats.siteCompanies === 1 && plan.stats.siteCompanyRows === 4 && plan.stats.siteStreets === 3 && plan.stats.siteBases === 1 && plan.stats.selfCheck === 0,
    JSON.stringify({ claims: hBase?.claims, marks: plan.marks.map((m) => [m.row.id, m.key, m.holder]), g: g && { s: g.companyStreets, w: g.companySites }, stats: plan.stats }));

  const before = JSON.stringify([await recordsOf(WEB), await marksOf(WEB)]);
  const file = join(tmp, "review-web.csv");
  const dry = backfillWeb(`--review-out=${file}`);
  const csv = existsSync(file) ? parseCsv(readFileSync(file, "utf8")) : [];
  const col = (/** @type {string} */ n) => csv[0]?.indexOf(n) ?? -1;
  const lines = csv.slice(1);
  check("the dry run: one company of three streets joined by a website (4 rows), one base one company only through it; the shared website's base kept apart",
    dry.code === 0 && /^Dry run: 1 groups; 3 rows would be marked as duplicates/m.test(dry.out) &&
      /^ {2}Streets joined by a website of their own: 1 companies of two or more streets \(4 rows, 3 streets in all\); 1 bases are one company only through a website \(option B would have kept their streets apart\)\.$/m.test(dry.out) &&
      /Riskiest merges: 1 companies have two or more websites of their own, or two or more streets joined by one/.test(dry.out), dry.out);
  check("... the listing check counted, read only (the re-review's NF4): the one row whose stored counts are not its contacts', which --apply relists though no mark touches it",
    /^ {2}Listing check: 1 of the 9 Companies rows in scope are out of step with their contacts or their mark now \(0 duplicates still listed, 0 with an Outcome that disagrees about "Duplicate of another row", 1 whose stored counts are not their contacts'/m.test(dry.out) &&
      (await listingCheckDryRun(pool, { tags: [WEB] })).counts === 1, dry.out);
  check("the review file: the company's lines with its streets and websites (company_streets, company_websites), in the stratum the owner reviews first (streets joined by a website)",
    lines.length === 4 && lines.every((l) => l[col("kind")] === "streets_joined_by_website" && l[col("company_streets")] === [sk("10 Pier St"), sk("220 Dock Ave"), sk("35 Wharf Rd")].join(" ") &&
      l[col("company_websites")] === site("hp") && l[col("company")] === hk("10 Pier St")) && /3 streets joined by the same website/.test(lines[0]?.[col("why")] ?? ""),
    JSON.stringify(lines.map((l) => [l[col("kind")], l[col("company_streets")], l[col("company_websites")], l[col("why")]])));
  const verdicts = join(tmp, "verdicts-web.csv");
  writeCsv(verdicts, [csv[0], ...lines.map((l) => l.map((c, i) => (i === col("your_verdict") ? (l[col("row_id")] === H.h1 ? "all different" : "") : c)))]);
  const split = backfillWeb(`--verdicts=${verdicts}`);
  check("a reviewer's 'all different' on a company the website joined: a row split for each of its rows (the owner's tool to take branches apart), so nothing of it is marked",
    split.code === 0 && /^The review file's verdicts: 4 row split\(s\) \(4 for companies all different\)\.$/m.test(split.out) && /^Dry run: 0 groups; 0 rows would be marked/m.test(split.out),
    split.out);
  check("... the dry runs wrote nothing", JSON.stringify([await recordsOf(WEB), await marksOf(WEB)]) === before);

  await heartbeat(ALL_CAPS);
  const applied = backfillWeb("--apply");
  const recs = await recordsOf(WEB);
  const marks = await marksOf(WEB);
  check("--apply: the chain's own row holds its three streets' records, its other rows marked under their streets' records; the shared website's streets each their own row",
    applied.code === 0 && recs[hk("10 Pier St")] === H.h1 && recs[hk("220 Dock Ave")] === H.h1 && recs[hk("35 Wharf Rd")] === H.h1 &&
      marks[H.h2] === `${hk("220 Dock Ave")} <- ${H.h1}` && marks[H.h3] === `${hk("35 Wharf Rd")} <- ${H.h1}` && marks[H.h4] === `${hk("220 Dock Ave")} <- ${H.h1}` &&
      recs[homeKeyOf(SB, sk("5 Gull Ln"))] === H.s1 && recs[homeKeyOf(SB, sk("80 Tern Way"))] === H.s2 && !marks[H.s1] && !marks[H.s2],
    JSON.stringify({ recs, marks, out: applied.out.slice(-1500) }));
  const h3cell = await cellOf(H.h3, "duplicate_of");
  check("... the cell says the same name, city and state and website, at another street",
    h3cell?.status === "done" && /same name, city and state and website \(.*\), at another street/.test(h3cell?.note ?? ""), JSON.stringify(h3cell));
  check("... the catch-up writes nothing, and the listing check relisted the row out of step (no mark of the run touched it)",
    /^Catch-up: company records: 0 claimed, 0 replaced, 0 dropped/m.test(applied.out) && /^Catch-up: marked 0 row\(s\)/m.test(applied.out) &&
      /^Listings checked: 1 rows relisted/m.test(applied.out) && (await listingCheckDryRun(pool, { tags: [WEB] })).rows === 0, applied.out);
  const lc = await liveCheck(WEB);
  const claims = await liveClaims(WEB);
  check("--apply equals the live step: every worked row decided again by decideBase on the base as it is changes nothing (the websites read as the claim reads them), " +
    "the sweep's look queues no holder, and the live claim itself agrees",
    lc.bad.length === 0 && lc.street === 9 && lc.sweepQueue.length === 0 && claims.bad.length === 0, JSON.stringify({ lc, claims }));
  check("... and after the live claims the records and marks are as --apply wrote them", same(await recordsOf(WEB), recs) && same(await marksOf(WEB), marks));
  const undone = backfillWeb("--undo");
  check("--undo: the marks cleared and their outcomes put back, the records dropped",
    undone.code === 0 && Object.keys(await marksOf(WEB)).length === 0 && Object.keys(await recordsOf(WEB)).length === 0 &&
      (await cellOf(H.h3, "company_outcome"))?.value === "No general email found", undone.out);
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function cleanup() {
  const tbl = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tbl]);
  for (const t of ["enrich_company_records", "enrich_company_duplicates", "enrich_company_splits", "enrich_search_ledger"]) {
    await pool.query(`DELETE FROM ${t} WHERE starts_with(client_tag, $1)`, [PREFIX]);
  }
  await pool.query(`DELETE FROM enrich_shared_sites WHERE domain LIKE $1`, [`%.${HOST}`]);
  await pool.query(`DELETE FROM enrich_worker_state WHERE id = $1`, [WORKER]);
  await pool.query(`DELETE FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE $1`, [`%${PREFIX}%`]);
  // A run killed part way (the gate's timeout, Ctrl-C) may have left its clients on the duplicate check (F4's --apply) or
  // F3's 1 GiB bulk write limit in the shared settings: both taken out, before the global state is saved (the review's E9;
  // a limit of 1 GiB is only ever a test's, and without it the default holds).
  await pool.query(
    `UPDATE enrich_settings
        SET value = jsonb_set(value, '{duplicates,tags}', coalesce((SELECT jsonb_agg(t) FROM jsonb_array_elements(value -> 'duplicates' -> 'tags') AS t
                                                                     WHERE NOT starts_with(upper(t #>> '{}'), $1)), '[]'::jsonb))
      WHERE key = 'company_pipeline' AND jsonb_typeof(value -> 'duplicates' -> 'tags') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(value -> 'duplicates' -> 'tags') AS t WHERE starts_with(upper(t #>> '{}'), $1))`,
    [PREFIX]
  );
  await pool.query(`UPDATE enrich_settings SET value = value - 'bulk_write_limit_gib' WHERE key = 'company_pipeline' AND value -> 'bulk_write_limit_gib' = '1'::jsonb`);
  resetKeyListsCache();
}

const t0 = Date.now();
/** @type {Awaited<ReturnType<typeof globalState>> | null} */
let saved = null;
const tmp = mkdtempSync(join(tmpdir(), "dbftest-"));
// Killed (the gate's timeout sends SIGTERM; Ctrl-C), the shared state is put back before the process ends, as the
// finally below would (the next run's clean-up catches anything this misses).
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
  process.once(signal, () => {
    console.error(`\n${signal}: putting the shared state back`);
    rmSync(tmp, { recursive: true, force: true });
    cleanup()
      .then(() => (saved ? putBack(saved) : undefined))
      .catch((e) => console.error("cleanup failed:", e.message))
      .finally(() => process.exit(1));
  });
}
try {
  partReview();
  partPlan();
  const ready = await one(`SELECT to_regclass('public.enrich_company_records') IS NOT NULL AND to_regclass('public.enrich_company_duplicates') IS NOT NULL
                             AND to_regclass('public.enrich_company_splits') IS NOT NULL AND to_regclass('public.enrich_shared_sites') IS NOT NULL AS ok`);
  if (!ready.ok) throw new Error("migration 164 is not in this database: apply supabase/migrations/164_company_records_search_ledger.sql first");
  await cleanup(); // anything an interrupted run left behind
  saved = await globalState();
  check("(setup) the review file is never written inside the repository", !tmp.startsWith(REPO));
  check("(setup) the shared settings saved hold nothing a killed run of this script left (no test client on the check, no 1 GiB limit)",
    !(saved.cp?.duplicates?.tags ?? []).some((t) => String(t).toUpperCase().startsWith(PREFIX)) && saved.cp?.bulk_write_limit_gib !== 1, JSON.stringify(saved.cp));
  await setupT();
  const f = await partDryRun(tmp);
  const v = await partRefusals(tmp, f);
  await partApply(v);
  await partClaims();
  await partMarks();
  await partUndo();
  await partMarkLocks();
  await partRepairs();
  await partWebsite(tmp);
} catch (e) {
  count.failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  rmSync(tmp, { recursive: true, force: true });
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  if (saved) await putBack(saved).catch((e) => console.error("putting the global state back failed:", e.message));
  const left = await one(
    `SELECT (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, $1)) AS tables,
            (SELECT count(*)::int FROM enrich_companies WHERE starts_with(client_tag, $1)) AS companies,
            (SELECT count(*)::int FROM enrich_contacts WHERE starts_with(client_tag, $1)) AS contacts,
            (SELECT count(*)::int FROM enrich_company_records WHERE starts_with(client_tag, $1)) AS records,
            (SELECT count(*)::int FROM enrich_company_duplicates WHERE starts_with(client_tag, $1)) AS marks,
            (SELECT count(*)::int FROM enrich_company_splits WHERE starts_with(client_tag, $1)) AS splits,
            (SELECT count(*)::int FROM enrich_search_ledger WHERE starts_with(client_tag, $1)) AS search_record,
            (SELECT count(*)::int FROM enrich_shared_sites WHERE domain LIKE $2) AS shared_sites,
            (SELECT count(*)::int FROM enrich_worker_state WHERE id = $3) AS heartbeat,
            (SELECT count(*)::int FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE $4) AS audits`,
    [PREFIX, `%.${HOST}`, WORKER, `%${PREFIX}%`]
  );
  const now = saved ? await globalState() : null;
  const back = !saved || (same(now?.cp, saved.cp) && same(now?.stamp, saved.stamp) && same(now?.sites, saved.sites));
  const clean = Object.values(left).every((n) => n === 0) && back;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...left, globalStateBack: back })}`}`);
  console.log(`${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await pool.end();
  process.exit(count.failed || !clean ? 1 : 0);
}
