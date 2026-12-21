#!/usr/bin/env node
// Checks for the company key and migration 164 (C6 and C7, build stages 1
// and 2): the one key both use, the lists it reads, the settings, the bulk
// write limit and the migration itself; and the rules of the 3-month general
// email rule (C7, build stages 8 and 9) that need no pipeline: its merge, its
// decisions, the taken cell, its words and its statements. The "Duplicate of"
// step, the gate, the rule in the engine and the scripts are checked in
// scripts/test-pipeline-v2.mjs.
// LOCAL DATABASE ONLY: made-up clients (tags starting KRTEST_), one made-up
// Companies table of rows and summaries on made-up .example domains, removed
// at the end; enrich_shared_sites, its stamp and the company_pipeline setting
// are put back as they were (both are global).
//
//   node scripts/test-company-records.mjs   (DATABASE_URL: the local database, migration 164 applied)
//
//   C12a  (no database) names: case, punctuation and spaces only; NFC; accents kept
//   C12b  (no database) keys: the four forms and none, shared sites, phone and street never read,
//         C7's key is C6's, the r1 fallback, the listing key unchanged (companySummaryV2's)
//   K     (no database) long names, placeholders, a reviewer's splits, a key's parts, the no-city range
//   B1-B7 (no database) the street rule (option B, company-street.mjs): the street key (the spec's table and pairs on
//         made-up streets, and the 2026-12-19 review's spellings: U.S. and county and state routes, PO boxes and
//         placeholders, Sainte, a road's '#', long unit words, a bare number part, 'Fl 2'), record keys,
//         parseRecordKey, the base's range, the longest keys and 164's checks; C7's keys byte for byte (a golden, with
//         a street in the input) and who may import the module; the decision table's cases (with the review's: an
//         adopter in error not marked under a street it lost, an unsure row keeping its street's record, K's holder
//         parked in error with its office cell not done), the look after a claim, the sweep's look, the cell's words
//         and each refusal's message; random interleaved passes (the model's property test, ported: 20,000 scenarios
//         in each read, harsher settings, office steps failing, rows with no city or state, both together, a street
//         paid twice counted; a claim that changed nothing queues no marks of K's holder, as the claim does since the
//         review's B3; the read as BASE_ROW_MARK computes it, with the worker's two rules of the re-review's NF1, and
//         without them a duplicate paying); since the website refinement (streets whose rows share a website of their own
//         are one company) the decision's new cases (adopted by the company, two own rows merged, the yield to a good row,
//         the glue lost and the sweep splitting, a shared website, an s1 base never split, a row with no street beside two
//         companies, the reservation, a mark under a released key, hypotheses over two holders) and the model of record's
//         runs (websites changing and made shared; no websites, option B's; each mechanism taken out breaking a property);
//         the backfill's plan as a fixed point (30,000 bases with websites; a done own row first); the review sample's
//         shapes, made up with their websites (37 of 50, the 13 differences pinned, replayed through the claim's decision)
//   B8    (no database) the website (siteKeyOf): cleaned as the key's site, '' for none or a site not the business's own,
//         the lists not loaded; an s1 row's site its key's; a deleted holder's answers with its company's record (NF2)
//   S     (no database) the settings: defaults, kept values, out of range, the switch, the sheet's sentences
//   R1-R2 (no database) the recompile's rules: C8's paid columns added only behind their switch; an input of the
//         "Duplicate of" column never taken away (the C6 review's D2: KEPT_INPUTS, inputsTakenAway)
//   H     the bulk write limit: the verdict (no database) and the local database's size
//   M     migration 164: the end state, a second run changes nothing, a kept value stays, its checks,
//         the primary key's range scan, the switch's SQL twin
//   L     the key lists: refreshSharedSites, keyLists' cache and stamp, splits read back, a missing table
//   C13   (no database) C7's rules: what is recorded (found, its addresses), the per-column merge, the
//         decisions (take, step aside, search; another row's answer only with the duplicate check on), the
//         taken cell and its notes, the cell panel's and the Companies tab's words, the Outcome's line; a
//         deleted own row's answer the C6 claim gave to the row that took its company over (the row's own, its
//         words naming the row that searched); a record as one row's company sees it under the street rule
//         (answersForRow: its own company's answers only, with the check on)
//   C12t  (no database) the street rule's claim on a made-up pool: a base that keeps changing read again 4 times
//         then the error, every client handed back (a broken one with its error), a lock timeout not read again; a claim
//         that goes through reading the base and its marks once for the decision and once for the look after it
//   C13s  C7's statements: the merge in SQL (the same as the JS), the reuse count, pruning keeps the date; a
//         deleted row's answers given to the row that took its record (moveGoneRowAnswers)
//   C12s  contacts follow the company's own row (build stage 10), in SQL on made-up rows: followOwnRows moves a
//         duplicate's General and People summaries under its own row and back exactly, a second call changes
//         nothing, the duplicate's counts drop to 0, the rows' relists (a listing key given up), projectContact
//         puts a new contact there, promotion sees them under the listed own row, a mark not settled (the own row
//         itself a duplicate) and a found row deleted leave them where they are; a contact written while its found
//         row's mark is written in another transaction (it waits for the row's lock) still ends under the own row;
//         a takeover projected out of order (a duplicate before the new own row) leaves nothing waiting
//         (keyDuplicateRows)
//   D1    (no database) CLAUDE.md's C6 and C7 sections (build stage 11): there once each, the deploy order's
//         gos in order, the file map's files, every file and script flag they name, the capabilities,
//         the settings and the engine's writes as the code has them
//   D2    the statements in those sections, each in a rolled-back transaction on a made-up client and key:
//         the switch on, off for one client and for all, a split by hand and taken back, the days, the bulk
//         write limit, every read, the rows parked for a missing street input queued (the C6 review's D2), and
//         the next day's C7 check (D5): its counts, read through enrich_cells_filter_idx, and the request as
//         written leaving no setting behind

import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import {
  capKeyPart, cleanCompanyName, companyKeyOf, isSplit, KEY_MAX, KEY_PART_MAX, KEY_RULES, keyName, ledgerKeyOf, listingKeyOf, noKeyReason,
  noPlaceRange, parseCompanyKey, siteProblem,
} from "./lib/enrich/company-key.mjs";
import {
  countSharedSites, KEY_LISTS_STAMP_MS, KEY_LISTS_TTL_MS, keyLists, refreshSharedSites, resetKeyListsCache, SHARED_SITE_NAMES, SHARED_SITES_STAMP_KEY,
} from "./lib/enrich/company-key-lists.mjs";
import {
  baseCheck, baseRange, baseSnapshot, checkPlan, decideBase, goneAnswerMoves, HYP_CAP, homeKeyOf, markShort, parseRecordKey, planBase, recordKeyOf, siteKeyOf,
  STREET_KEY_MAX, streetKey, streetNote, sweepBase,
} from "./lib/enrich/company-street.mjs";
import * as domainLists from "./lib/enrich/domain.mjs";
import { DIRECTORY_BLOCKLIST } from "./lib/enrich/company-template.mjs";
import { hostProblem as clayHostProblem, WEBSITE_BUILDERS as CLAY_BUILDERS } from "./lib/clay/companies.mjs";
import { companySummaryV2, projectCompanyV2 } from "./lib/enrich/project-company.mjs";
import { COMPANY_RECORD_RANGES, FLAGS, flagOn, SETTINGS_DEFAULTS, settingsFrom } from "./lib/enrich/settings.mjs";
import { bulkWriteSentence, companyRecordSentences, duplicatesSentence, generalSearchSentence } from "./lib/enrich/company-records-words.mjs";
import { checkHeadroom, databaseSize, GIB, headroomVerdict } from "./lib/enrich/headroom.mjs";
import { cityKey } from "./lib/aiark/geo.mjs";
import {
  answerFrom, asideCell, asideOf, countReuse, decide, FIRST_SEARCH, GENERAL_SEARCH_CAPABILITY, GENERAL_SEARCH_KIND, LEDGER_UPSERT, markerOf,
  mergeAnswer, pruneAnswers, readLedger, recordAnswers, SECOND_SEARCH, takenCell,
} from "./lib/enrich/search-ledger.mjs";
import {
  addCompanySplit, claimCompanyRecord, COMPANY_RECORDS_CAPABILITY, COMPANY_SITE_CAPABILITY, COMPANY_STREET_CAPABILITY, DUPLICATE_COLUMN, keyDuplicateRows, moveGoneRowAnswers,
  STREET_INPUT_MISSING,
} from "./lib/enrich/company-records.mjs";
import { followOwnRows, projectContact, relist, relistLeft } from "./lib/enrich/project-contacts.mjs";
import { promotable } from "./lib/enrich/promote.mjs";
import {
  answersForRow, FIRST_SEARCH as WORDS_FIRST, GENERAL_SEARCH_KIND as WORDS_KIND, generalSearchedText, generalSearchLine, generalSearchSummary, searchedAgainNote,
  searchedNote, SEARCHED_ON_REQUEST, SECOND_SEARCH as WORDS_SECOND,
} from "./lib/enrich/search-ledger-words.mjs";
import { companyOutcomeFormula, FACEBOOK_COLUMN_KEYS, SEARCHED_BEFORE_OUTCOME } from "./lib/enrich/company-template-v2.mjs";
import { inputsTakenAway, KEPT_INPUTS, newColumnAllowed, RECOMPILE_NEW_PAID } from "./lib/enrich/recompile.mjs";
import { compileTemplates } from "./lib/enrich/templates.mjs";
import { originalRows, originalsMap } from "./lib/enrich/seed-originals.mjs";
import { fixtureSeedExports } from "./fixtures/clay-originals/fixtures.mjs";
import { evaluate, makeContext } from "./lib/enrich/formula.mjs";

const url = localDatabaseUrl();
const count = checker();
const { check, section } = count;

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;

const PREFIX = "KRTEST_";
const RUN = randomUUID().slice(0, 6);
const A = `${PREFIX}A`;
const B = `${PREFIX}B`;
/** A made-up domain of its own (its own registrable domain under .example). */
const dom = (slug) => `krtest-${slug}-${RUN}.example`;
const MIGRATION = fileURLToPath(new URL("../supabase/migrations/164_company_records_search_ledger.sql", import.meta.url));
const NEW_TABLES = ["enrich_company_records", "enrich_company_duplicates", "enrich_company_splits", "enrich_search_ledger", "enrich_shared_sites"];
/** Objects compared with their keys sorted (jsonb hands keys back in its own order). */
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

/** Lists as keyLists gives them, made up: one free-mail domain, one exclusion, two shared sites, no split. */
const LISTS = Object.freeze({
  freemail: new Set(["krtest-freemail.example"]),
  excluded: new Set(["krtest-excluded.example"]),
  shared: new Set([dom("shared"), "krtest-hosted.example"]),
  splits: new Map(),
});

// ── C12a, C12b, K: the key (no database) ────────────────────────────────────

function partKey() {
  section("C12a. Names: case, punctuation and spaces only (NFC; accents kept; no word dropped)");
  const c = cleanCompanyName;
  check("'Q. Fizzlewick Company' = 'Q.Fizzlewick Company' = 'QFizzlewick Company' (made-up names)",
    c("Q. Fizzlewick Company") === "qfizzlewickcompany" && c("Q.Fizzlewick Company") === "qfizzlewickcompany" && c("QFizzlewick Company") === "qfizzlewickcompany");
  check("'4-Fizzlewick' = '4 Fizzlewick'", c("4-Fizzlewick") === c("4 Fizzlewick") && c("4-Fizzlewick") === "4fizzlewick");
  check("'Pool Inc' is not 'The Pool'; 'A & B' is not 'A and B'; 'Cafe' with an accent is not 'Cafe'",
    c("Pool Inc") !== c("The Pool") && c("A & B") !== c("A and B") && c("Caf\u00e9") !== c("Cafe"));
  check("a decomposed accented e equals a precomposed one (NFC)", c("Cafe\u0301 Fizzlewick") === c("Caf\u00e9 Fizzlewick"));
  check("case and runs of spaces don't matter", c("  ACME   Dental  ") === c("acme dental") && c("Acme\tDental\n") === "acmedental");
  check("punctuation only gives ''", c("- . & ,") === "" && c("") === "" && c(null) === "" && c(undefined) === "");
  check("digits and letters of any script are kept", c("Zahn\u00e4rzte 24/7") === "zahn\u00e4rzte247" && c("B\u00fcro M\u00fcnchen") === "b\u00fcrom\u00fcnchen");
  const k1 = companyKeyOf({ company: "Q. Fizzlewick Company", city: "Springfield", state: "IL" });
  const k2 = companyKeyOf({ company: "QFizzlewick Company", city: "Springfield", state: "IL" });
  check("names that clean the same give the same key", k1 !== null && k1.key === k2?.key && k1.key === "n1|qfizzlewickcompany|IL|springfield", JSON.stringify([k1, k2]));

  section("C12b. Keys: the four forms and none");
  const st = companyKeyOf({ company: "Acme Dental", city: "St. Louis", state: "mo" }, LISTS);
  check("rule 1: 'St. Louis' reads stlouis (cityKey) and the state is upper case",
    st?.key === "n1|acmedental|MO|stlouis" && st.rule === "n1" && st.state === "MO" && st.city === "stlouis" && !st.split, JSON.stringify(st));
  check("the city is cityKey's, pinned: 'Saint Louis' stays another city, accents fold ('Montreal' with an accent = 'Montreal')",
    companyKeyOf({ company: "Acme", city: "Saint Louis", state: "MO" })?.key !== companyKeyOf({ company: "Acme", city: "St. Louis", state: "MO" })?.key &&
      companyKeyOf({ company: "Acme", city: "Montr\u00e9al", state: "QC" })?.key === companyKeyOf({ company: "Acme", city: "Montreal", state: "QC" })?.key &&
      companyKeyOf({ company: "Acme", city: "St. Louis", state: "MO" })?.city === cityKey("St. Louis"));
  check("a state with dots or spaces reads as its code ('N.Y.' = 'NY')",
    companyKeyOf({ company: "Acme", city: "Albany", state: "N.Y." })?.key === companyKeyOf({ company: "Acme", city: "Albany", state: "ny" })?.key);
  const s1 = companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: `https://www.${dom("own")}/contact` }, LISTS);
  check("rule 2: no name, its own website (bareDomain of the input), a city and a state: s1",
    s1?.key === `s1|${dom("own")}|IL|springfield` && s1.rule === "s1" && s1.site === dom("own"), JSON.stringify(s1));
  const noName = (domain) => companyKeyOf({ company: " ", city: "Springfield", state: "IL", domain }, LISTS);
  check("no name on facebook.com, a builder, a link page, an IP, a shared site (or a page under one), a free-mail or an excluded domain: no key",
    [ "https://facebook.com/acme", "joe.wixsite.com", "linktr.ee/acme", "192.0.2.10", dom("shared"), `branch.${dom("shared")}`, "krtest-freemail.example",
      "krtest-excluded.example", "sites.google.com" ].every((d) => noName(d) === null));
  check("... and each says why: a shared site, or not a website of its own",
    noKeyReason({ company: "", city: "Springfield", state: "IL", domain: "facebook.com" }, LISTS) === "no name, and facebook.com is a shared site." &&
      noKeyReason({ company: "", city: "Springfield", state: "IL", domain: "192.0.2.10" }, LISTS) === "no name, and 192.0.2.10 is not a website of its own." &&
      noKeyReason({ company: "", city: "Springfield", state: "IL" }, LISTS) === "no name, and no website of its own.");
  check("siteProblem names each list", siteProblem("facebook.com", LISTS) === "directory" && siteProblem("joe.wixsite.com", LISTS) === "builder" &&
    siteProblem("bio.link", LISTS) === "link_page" && siteProblem("192.0.2.10", LISTS) === "ip" && siteProblem("krtest-freemail.example", LISTS) === "freemail" &&
    siteProblem("krtest-excluded.example", LISTS) === "excluded" && siteProblem(`x.${dom("shared")}`, LISTS) === "shared" && siteProblem("", LISTS) === "none" &&
    siteProblem(dom("own"), LISTS) === null && siteProblem(`shop.${dom("own")}`, LISTS) === null && siteProblem(dom("own"), null) === "unchecked" &&
    siteProblem(dom("own"), { ...LISTS, shared: null }) === "unchecked");
  const ns1 = companyKeyOf({ company: "Acme Dental", city: "Springfield", state: "", domain: dom("own") }, LISTS);
  const ns1b = companyKeyOf({ company: "Acme Dental", city: "", state: "IL", domain: dom("own") }, LISTS);
  check("rule 4: a name and its own website but no state (or no city): ns1, the same either way",
    ns1?.key === `ns1|acmedental|${dom("own")}` && ns1.rule === "ns1" && ns1b?.key === ns1.key && ns1b.state === "IL", JSON.stringify([ns1, ns1b]));
  check("no state, a name and no website: no key (never the name alone), with the screen's words",
    companyKeyOf({ company: "Acme Dental", city: "Springfield", state: "" }, LISTS) === null &&
      noKeyReason({ company: "Acme Dental", city: "Springfield", state: "" }, LISTS) === "no city or state, and no website of its own (a name alone is never matched).");
  check("no state, a name and a shared website: no key",
    companyKeyOf({ company: "Acme Dental", city: "", state: "", domain: dom("shared") }, LISTS) === null &&
      noKeyReason({ company: "Acme Dental", domain: dom("shared") }, LISTS) === `no city or state, and ${dom("shared")} is a shared site (a name alone is never matched).`);
  check("no name and no place: no key", companyKeyOf({ domain: dom("own") }, LISTS) === null && noKeyReason({ domain: dom("own") }, LISTS) === "no name, and no city or state.");
  check("a placed row with a name keys by its name whatever its website", companyKeyOf({ company: "Acme Dental", city: "Springfield", state: "IL", domain: "facebook.com" }, LISTS)?.key === "n1|acmedental|IL|springfield");
  const base = { company: "Acme Dental", city: "Springfield", state: "IL", domain: dom("own") };
  check("phone and street are never read",
    same(companyKeyOf({ ...base, phone: "(217) 555-0100", address: "100 Main St" }, LISTS), companyKeyOf({ ...base, phone: "(312) 555-0199", address: "200 Oak Ave" }, LISTS)) &&
      same(companyKeyOf({ ...base, phone: "1" }, LISTS), companyKeyOf(base, LISTS)));
  check("without lists only rule 1 makes a key; the shared sites not loaded yet make no site key (fails closed)",
    companyKeyOf(base)?.key === "n1|acmedental|IL|springfield" && companyKeyOf({ ...base, company: "" }) === null &&
      companyKeyOf({ ...base, company: "" }, { ...LISTS, shared: null }) === null &&
      /can't be checked yet: the list of shared websites is not loaded/.test(noKeyReason({ ...base, company: "" }, { ...LISTS, shared: null }) ?? ""));
  check("KEY_RULES says each form in words", ["n1", "s1", "ns1", "r1"].every((r) => typeof KEY_RULES[r] === "string" && KEY_RULES[r].length > 10) &&
    KEY_RULES.n1 === "the same name, city and state");

  section("C12b. C7's key is C6's; the r1 fallback");
  const led = ledgerKeyOf({ ...base, rowKey: "maps:place-1" }, LISTS);
  check("a keyed row's search record key is its company key", led?.key === companyKeyOf(base, LISTS)?.key && led.rule === "n1" && led.company?.key === led.key);
  const r1 = ledgerKeyOf({ company: "", city: "Springfield", state: "il", domain: dom("own"), rowKey: "maps:place|9%" }, { ...LISTS, shared: null });
  check("a keyless row falls back to r1|<row key>|<ST>|<city>|<site>: '|' and '%' in the row key escaped, the site '-' until the shared sites are loaded",
    r1?.key === "r1|maps:place%7C9%25|IL|springfield|-" && r1.rule === "r1" && r1.company === null, JSON.stringify(r1));
  const r1a = ledgerKeyOf({ company: "Acme Dental", city: "", state: "", domain: dom("own2"), rowKey: "aiark:42" }, { ...LISTS, shared: new Set() });
  const r1b = ledgerKeyOf({ company: "Acme Dental", city: "Peoria", state: "", domain: dom("own2"), rowKey: "aiark:42" }, { ...LISTS, shared: new Set() });
  const r1c = ledgerKeyOf({ company: "", city: "", state: "", domain: dom("own2"), rowKey: "aiark:42" }, { ...LISTS, shared: new Set() });
  check("ns1 when it can; with no key at all, an office or website change gives a new r1 key",
    r1a?.rule === "ns1" && r1c?.key === `r1|aiark:42|-|-|${dom("own2")}` &&
      ledgerKeyOf({ company: "", city: "Peoria", state: "", domain: dom("own2"), rowKey: "aiark:42" }, LISTS)?.key !== r1c?.key &&
      ledgerKeyOf({ company: "", domain: dom("own3"), rowKey: "aiark:42" }, LISTS)?.key !== r1c?.key && r1b?.rule === "ns1",
    JSON.stringify([r1a, r1b, r1c]));
  check("no company key and no row key: null", ledgerKeyOf({ company: "", city: "", state: "" }, LISTS) === null);

  section("C12b. The listing key is unchanged (companySummaryV2's company_key)");
  const cases = [
    { company: "Acme", use_domain: "https://www.Acme-Dental.example/x", use_city: "St. Louis", use_state: "mo" },
    { company: "Acme", domain: "acme.example", office: { office: { city: "Peoria", state: "IL", country: "US" } } },
    { company: "Acme", use_domain: "N/A", domain: "fallback.example", use_city: "Montr\u00e9al", use_state: "QC" },
    { company: "Acme", domain: "acme.example", use_city: "Springfield" },
    { company: "Acme", use_city: "Springfield", use_state: "IL" },
    { company: "Acme", domain: "acme.example", use_state: "IL" },
  ];
  const sums = cases.map((v) => companySummaryV2(v));
  const old = (s) => (s.domain && s.state ? `${s.domain}|${s.state.toUpperCase()}|${cityKey(s.city)}` : null);
  check("listingKeyOf(domain, state, city) equals companySummaryV2's company_key and the old formula on every case",
    sums.every((s) => s.company_key === listingKeyOf({ domain: s.domain, state: s.state, city: s.city }) && s.company_key === old(s)) &&
      sums[0].company_key === "acme-dental.example|MO|stlouis" && sums[3].company_key === null && sums[4].company_key === null && sums[5].company_key === "acme.example|IL|",
    JSON.stringify(sums.map((s) => s.company_key)));
  check("the host lists moved to domain.mjs unchanged: company-template's DIRECTORY_BLOCKLIST and run 2's hostProblem and WEBSITE_BUILDERS are domain.mjs's",
    DIRECTORY_BLOCKLIST === domainLists.DIRECTORY_BLOCKLIST && clayHostProblem === domainLists.hostProblem && CLAY_BUILDERS === domainLists.WEBSITE_BUILDERS &&
      DIRECTORY_BLOCKLIST.length === 78 && CLAY_BUILDERS.length === 17 && domainLists.LINK_PAGES.length === 18 && Object.isFrozen(CLAY_BUILDERS));

  section("K1. Long names, placeholders");
  const long = "Acme ".repeat(80);
  const lk = companyKeyOf({ company: long, city: "Springfield", state: "IL" });
  const lk2 = companyKeyOf({ company: `${long}X`, city: "Springfield", state: "IL" });
  const lk3 = companyKeyOf({ company: long, city: "Springfield", state: "IL" });
  check("a 400-character name is cut to 200 with a hash ending it: the key fits 164's check, stays the same, and differs from a name differing past the cut",
    lk !== null && Array.from(lk.name).length === KEY_PART_MAX.name && /~[0-9a-f]{14}$/.test(lk.name) && lk.key.length <= KEY_MAX.record &&
      lk3?.key === lk.key && lk2?.key !== lk.key && lk2 !== null && Array.from(lk2.name).length === KEY_PART_MAX.name, JSON.stringify(lk?.key.length));
  const astral = companyKeyOf({ company: "\u{1D504}".repeat(250), city: "Springfield", state: "IL" });
  check("a cut never splits a character (no lone surrogate reaches Postgres)", astral !== null && astral.key.isWellFormed() && Array.from(astral.name).length === KEY_PART_MAX.name);
  const longest = ledgerKeyOf({ company: "", city: "c".repeat(400), state: "S".repeat(40), domain: `${"d".repeat(60)}.${"e".repeat(60)}.${"f".repeat(60)}.${"g".repeat(60)}.example`,
    rowKey: "k".repeat(900) }, { ...LISTS, shared: new Set() });
  const longIn = { company: long, city: "c".repeat(400), state: "S".repeat(40), clientTag: A, rowId: "9223372036854775807" };
  const longBase = companyKeyOf(longIn, LISTS)?.key ?? "";
  const longestN = companyKeyOf(longIn, { ...LISTS, splits: new Map([[A, { keys: new Set([longBase]), rows: new Set() }]]) });
  check("every part is cut, so the longest keys fit 164's checks (600 a record, 800 the search record)",
    longest !== null && longest.key.length <= KEY_MAX.ledger && longestN?.split === true && longestN.key === `${longBase}|r9223372036854775807` &&
      longestN.key.length <= KEY_MAX.record, JSON.stringify([longest?.key.length, longestN?.key.length]));
  check("a placeholder name ('N/A', 'None', 'unknown', 'NULL') counts as no name: s1 with its own site, else no key",
    ["N/A", "None", "unknown", "NULL", "n.a."].every((n) => companyKeyOf({ company: n, city: "Springfield", state: "IL", domain: dom("own") }, LISTS)?.rule === "s1") &&
      companyKeyOf({ company: "N/A", city: "Springfield", state: "IL" }, LISTS) === null && keyName("N/A") === "" && keyName("Nonesuch Bakery") === "nonesuchbakery");

  section("K2. A reviewer's splits: the whole key, or one row");
  const splits = new Map([[A, { keys: new Set(["n1|splitco|IL|springfield"]), rows: new Set(["n1|rowco|IL|springfield#1001"]) }]]);
  const SL = { ...LISTS, splits };
  const whole = companyKeyOf({ company: "Split Co.", city: "Springfield", state: "IL", clientTag: " krtest_a ", rowId: "77" }, SL);
  check("a key split whole: every row keys as <key>|r<row id> (the client tag read as upper case)",
    whole?.key === "n1|splitco|IL|springfield|r77" && whole.split && whole.base === "n1|splitco|IL|springfield" &&
      companyKeyOf({ company: "Split Co", city: "Springfield", state: "IL", clientTag: A, rowId: 78 }, SL)?.key === "n1|splitco|IL|springfield|r78", JSON.stringify(whole));
  check("a row taken out: only that row splits; the group's other rows keep the key",
    companyKeyOf({ company: "Row Co", city: "Springfield", state: "IL", clientTag: A, rowId: 1001 }, SL)?.key === "n1|rowco|IL|springfield|r1001" &&
      companyKeyOf({ company: "Row Co", city: "Springfield", state: "IL", clientTag: A, rowId: 1002 }, SL)?.key === "n1|rowco|IL|springfield");
  check("splits are per client: another client's same company is not split",
    companyKeyOf({ company: "Split Co", city: "Springfield", state: "IL", clientTag: B, rowId: 77 }, SL)?.key === "n1|splitco|IL|springfield" &&
      isSplit(SL, A, "n1|splitco|IL|springfield", 5) && !isSplit(SL, B, "n1|splitco|IL|springfield", 5));
  check("a split key with no row id makes no key (an in-memory row is never keyed), and says why",
    companyKeyOf({ company: "Split Co", city: "Springfield", state: "IL", clientTag: A, rowId: 0 }, SL) === null &&
      /a reviewer marked this company's rows as different companies/.test(noKeyReason({ company: "Split Co", city: "Springfield", state: "IL", clientTag: A }, SL) ?? ""));
  check("C7 reads the split too: the split row's search record is its own",
    ledgerKeyOf({ company: "Split Co", city: "Springfield", state: "IL", clientTag: A, rowId: 77, rowKey: "maps:x" }, SL)?.key === "n1|splitco|IL|springfield|r77");

  section("K3. A key's parts, and the no-city range");
  const parsed = [
    parseCompanyKey("n1|acmedental|IL|springfield"), parseCompanyKey("n1|acmedental|IL|springfield|r42"), parseCompanyKey(`s1|${dom("own")}|IL|springfield`),
    parseCompanyKey(`ns1|acmedental|${dom("own")}`), parseCompanyKey(`ns1|acmedental|${dom("own")}|r7`), parseCompanyKey("r1|maps:x%7Cy|IL|-|-"),
  ];
  check("parseCompanyKey reads every form, a split's row and its base",
    parsed[0]?.rule === "n1" && parsed[0].name === "acmedental" && parsed[0].state === "IL" && parsed[0].city === "springfield" && parsed[0].splitRow === null &&
      parsed[1]?.splitRow === "42" && parsed[1].base === "n1|acmedental|IL|springfield" && parsed[2]?.site === dom("own") && parsed[3]?.name === "acmedental" &&
      parsed[3].site === dom("own") && parsed[4]?.splitRow === "7" && parsed[5]?.rule === "r1" && parsed[5].rowKey === "maps:x%7Cy" && parsed[5].city === null,
    JSON.stringify(parsed));
  check("... and refuses what is not a key", ["x|y", "n1|a|b", "n1||IL|x", "n1|a|IL|x|r0", "n1|a|IL|x|r12a", "ns1|a", "", null, 7, "r1|a|b"].every((k) => parseCompanyKey(k) === null));
  check("every key companyKeyOf makes reads back with its own parts",
    [st, s1, ns1, whole, lk].every((k) => k && parseCompanyKey(k.key)?.rule === k.rule && parseCompanyKey(k.key)?.base === k.base));
  const rg = noPlaceRange("Acme", null);
  const rgIL = noPlaceRange(" ACME ", "il");
  const inRange = (r, k) => k >= r.from && k < r.to; // JS compares by code unit, as the C collation does for these characters
  check("noPlaceRange: every rule-1 key of the name (splits too), none of a longer name, a state narrowing it",
    rg?.from === "n1|acme|" && rg.to === "n1|acme}" && rgIL?.from === "n1|acme|IL|" && rgIL.to === "n1|acme|IL}" &&
      ["n1|acme|IL|springfield", "n1|acme|IL|springfield|r5", "n1|acme|MO|stlouis"].every((k) => inRange(rg, k)) &&
      !["n1|acmedental|IL|springfield", "n1|acm|IL|x", "ns1|acme|x.example", "s1|acme.example|IL|x"].some((k) => inRange(rg, k)) &&
      inRange(rgIL, "n1|acme|IL|springfield") && !inRange(rgIL, "n1|acme|MO|stlouis") && noPlaceRange("", "IL") === null && noPlaceRange("N/A") === null);
}

// ── B: the street rule (option B, company-street.mjs; no database) ─────────

/** A made-up base (a name, a city and a state) and the made-up streets of its rows, as street keys. */
const KB = "n1|krteststreetbakery|IL|springfield";
const recAt = (/** @type {string} */ st) => homeKeyOf(KB, st);
const SA = "100mainst";
const SB = "200oakave";
const SC0 = "310elmst";

function partStreetKey() {
  section("B1. The street key (company-street.mjs): the spec's table and pairs, on made-up streets of the sample's shapes");
  const table = [
    ["482 S Maple St Ste 310", "482smaplest"], ["Oak Ave & Linden Ave, 1406 Oak Ave", "1406oakave"],
    ["HARBORVIEW PROFESSIONAL BUILDING, 318 Kestrel Ave #6", "318kestrelave"], ["Harbor Gallery, 2741 Wexley River Rd", "2741wexleyriverrd"],
    ["3600 US-9 #142", "3600us9"], ["2222 Fifth Ave", "2222-5thave"], ["317 E Garden St 3rd floor", "317egardenst"],
    ["7350 Commerce Blvd Ste. 410", "7350commerceblvd"], ["860 N. Elm Street", "860nelmst"], ["15200 West Ridge Drive", "15200wridgedr"],
    ["2700 E. Wexford Road", "2700ewexfordrd"], ["1765 Northwest Lark Blvd", "1765nwlarkblvd"], ["1300 Westbrook Wy", "1300westbrookway"],
  ];
  const wrong = table.filter(([s, k]) => streetKey(s) !== k).map(([s, k]) => [s, k, streetKey(s)]);
  check("each street gives its key: a unit, a '#', a floor, a building's or a gallery's name and the place before a number go; directions, ordinals and street types fold; a '-' between digit runs",
    wrong.length === 0, JSON.stringify(wrong));
  /** @type {Array<[string, string, string?]>} */
  const equal = [
    ["482 S Maple St Ste 310", "482 South Maple Street, Suite 310"], ["3600 US-9 #142", "3600 US Highway 9, Suite 142"], ["1904 FL-528", "1904 State Road 528", "FL"],
    ["482 S Maple St Ste310", "482 S Maple St"], ["Unit 5 & 6, 140 Birch St", "140 Birch St"], ["Suite 200, 456 Cedar St", "456 Cedar St"],
    ["One Harbor Plaza", "1 Harbor Plz"], ["1408-B Pine St", "1408B Pine St"], ["Café Plaza, 12 Rue Saint-Félix", "12 Rue St Felix"],
    ["57 Saint Ann St", "57 St. Ann Street"], ["P.O. Box 77, 90 Quarry Rd", "90 Quarry Rd"],
  ];
  const notEqual = equal.filter(([a, b, st]) => streetKey(a, { state: st }) !== streetKey(b, { state: st }) || !streetKey(a, { state: st }));
  check("the same street written two ways is one key (a suite glued or not, a unit before the street, 'One', '1202-A', a state road on its own state's row, accents)",
    notEqual.length === 0, JSON.stringify(notEqual.map(([a, b, st]) => [streetKey(a, { state: st }), streetKey(b, { state: st })])));
  const apart = [["1771 Juniper St", "1763 Juniper St"], ["8600 Commerce Dr", "8740 Commerce Dr"], ["277 N Elm St", "318 N Elm St"], ["2222 5th Ave", "222 25th Ave"],
    ["100 Science Center Blvd", "100 Center Blvd"], ["Highway 34", "Highway 47"]];
  const joined = apart.filter(([a, b]) => streetKey(a) === streetKey(b));
  check("different streets stay apart (neighbouring numbers, another word, another highway)", joined.length === 0, JSON.stringify(joined));
  check("digit runs keep a '-' between them, so '2222 Fifth Ave' is never '222 25th Ave' (joined blindly, both would read 22225thave)",
    streetKey("2222 Fifth Ave") === "2222-5thave" && streetKey("222 25th Ave") === "222-25thave" &&
      streetKey("2222 Fifth Ave").replace("-", "") === streetKey("222 25th Ave").replace("-", ""));
  // The C6 review's street key findings (A2 to A5): each spelling below is one key, or none, or apart, as said.
  /** Each list one key (and not ""), on a row of the state given. */
  const oneKey = (/** @type {string[]} */ l, /** @type {string | null} */ state = null) => new Set(l.map((s) => streetKey(s, { state }))).size === 1 && streetKey(l[0], { state }) !== "";
  const keys = (/** @type {string[]} */ l, /** @type {string | null} */ state = null) => JSON.stringify(l.map((s) => streetKey(s, { state })));
  const us = ["3600 US-9 #142", "3600 US Highway 9, Suite 142", "3600 U.S. Highway 9, Suite 142", "3600 U.S. Hwy. 9", "3600 U.S. Route 9", "3600 US Route 9",
    "3600 U S Highway 9", "3600 United States Highway 9", "3600 U.S. 9"];
  check("'U.S.' and 'United States' fold like 'US': every way of writing US-9 is one key (3600us9), so one office written two ways is one company",
    oneKey(us, "FL") && streetKey(us[0], { state: "FL" }) === "3600us9", keys(us, "FL"));
  const county = ["480 County Route 517", "480 CR 517", "480 County Road 517", "480 Co Rd 517", "480 Co Rte 517"];
  const stateRoute = ["480 PA Route 611", "480 PA-611", "480 State Route 611", "480 SR 611"];
  check("a county route is a county road ('cr'), and the row's own state code before 'Route' and a number is a state road ('sr'); a 'Route' of no kind, or another state's code, stays apart",
    oneKey(county) && streetKey(county[0]) === "480cr517" && oneKey(stateRoute, "PA") && streetKey(stateRoute[0], { state: "PA" }) === "480sr611" &&
      streetKey("480 Route 611", { state: "PA" }) !== "480sr611" && streetKey("480 PA Route 611", { state: "NJ" }) !== streetKey("480 SR 611", { state: "NJ" }),
    `${keys(county)} ${keys(stateRoute, "PA")}`);
  const noStreet = ["PO Box123", "P.O. Box123", "POB 123", "Box 123", "PO Drawer 9", "Drawer 9", "N/A", "None", "Unknown", "Not available", "TBD", "Unnamed Road",
    "Unnamed Rd", "General Delivery", "null"];
  check("no street either: a PO box with its number glued on, 'POB', 'Box' or a drawer starting a part, and a placeholder ('N/A', 'Unknown', 'TBD', Google's 'Unnamed Road')",
    noStreet.every((s) => streetKey(s) === ""), keys(noStreet));
  check("... a PO box after the street in the same part goes like a unit; a street named with the word 'Box' stays a street",
    streetKey("317 Elm St PO Box 5") === "317elmst" && streetKey("317 Elm St P.O. Box 5") === "317elmst" && streetKey("120 Box Hill Rd") === "120boxhillrd" &&
      streetKey("N/A, 317 Elm St") === "317elmst", keys(["317 Elm St PO Box 5", "120 Box Hill Rd", "N/A, 317 Elm St"]));
  const sainte = ["100 Ste. Rosalie Ave", "100 Ste Rosalie Ave", "100 Sainte Rosalie Ave", "100 St. Rosalie Ave"];
  check("'Ste.' between the house number and a name is Sainte (read 'st', as Saint is), not a suite: the street keeps its key, and two numbers on it stay apart; after the street it is still a suite",
    oneKey(sainte) && streetKey(sainte[0]) === "100strosalieave" && streetKey("200 Ste. Rosalie Ave") === "200strosalieave" &&
      streetKey("100 Linden Rd Ste. 200") === "100lindenrd" && streetKey("100 Linden Rd Ste A") === "100lindenrd", keys(sainte));
  check("a '#' after words that only name a numbered road is the road's number ('County Road #12' is County Road 12, never County Road 15); after a named road it is still a unit",
    oneKey(["100 County Road #12", "100 County Road 12", "100 CR 12"]) && streetKey("100 County Road #12") !== streetKey("100 County Road #15") &&
      oneKey(["100 Highway #7", "100 Highway 7"]) && streetKey("100 Highway #7") !== streetKey("100 Highway #9") && streetKey("100 Linden Rd #5") === "100lindenrd" &&
      streetKey("100 US Hwy #1") === streetKey("100 US-1"),
    keys(["100 County Road #12", "100 County Road #15", "100 Highway #7", "100 Highway #9", "100 Linden Rd #5", "100 US Hwy #1"]));
  check("space, trailer, department and lot are units before a unit's id (as spc, trlr and dept are), and stay words of a street's name otherwise",
    ["100 Elm St Space 4", "100 Elm St Spc 4", "100 Elm St Trailer 4", "100 Elm St Trlr 4", "100 Elm St Department 4", "100 Elm St Dept 4", "100 Elm St Lot 4",
      "100 Elm St Lot B", "Lot 4, 100 Elm St"].every((s) => streetKey(s) === "100elmst") &&
      streetKey("100 Space Harbor Blvd") === "100spaceharborblvd" && streetKey("100 Parking Lot Rd") === "100parkinglotrd" && streetKey("100 Trailer Park Rd") === "100trailerparkrd",
    keys(["100 Elm St Space 4", "100 Elm St Trailer 4", "100 Space Harbor Blvd", "100 Parking Lot Rd"]));
  check("a part of numbers alone joins the street after it ('100, Main St' is '100 Main St'), so two numbers written so stay apart",
    streetKey("100, Main St") === "100mainst" && streetKey("200, Main St") === "200mainst" && streetKey("100-110, Main St") === streetKey("100-110 Main St") &&
      streetKey("Unit 5 & 6, 140 Birch St") === "140birchst", keys(["100, Main St", "200, Main St", "100-110, Main St"]));
  const floors = ["317 Elm St Fl 2", "317 Elm St, Fl 2", "317 Elm St 2nd Floor", "317 Elm St Floor 2", "317 Elm St"];
  check("'Fl' and a number after a street type is a floor, on any state's row (Florida's too); right after the house number, 'FL-528' is still Florida's state road",
    oneKey(floors, "OH") && oneKey(floors, "FL") && streetKey(floors[0], { state: "FL" }) === "317elmst" &&
      streetKey("1904 FL-528", { state: "FL" }) === streetKey("1904 State Road 528", { state: "FL" }), `${keys(floors, "OH")} ${keys(floors, "FL")}`);
  const none = ["PO Box 1234", "P.O. Box 77", "Post Office Box 9", "Suite 100", ", ,", "", "   ", null, undefined, "#4", "Ste220"];
  check("no street: a PO box, a unit alone, punctuation, blank or null", none.every((s) => streetKey(s) === ""), JSON.stringify(none.map((s) => streetKey(s))));
  check("a state code before a number reads as a state road only on that state's row, and a direction code (Nebraska's NE) never",
    streetKey("1904 FL-528", { state: "FL" }) === "1904sr528" && streetKey("1904 FL-528", { state: "GA" }) === "1904fl528" &&
      streetKey("240 NE 7th Ave", { state: "NE" }) === "240ne7thave" && streetKey("300 NE 12", { state: "NE" }) === "300ne12");
  const long = `12345 ${"Longmeadow ".repeat(20)}Street`;
  const cut = streetKey(long);
  check("a key over 120 characters is cut as company-key.mjs cuts a part (its start, '~' and a hash of the whole), stays the same, and differs from a street differing past the cut",
    cut.length === STREET_KEY_MAX && /~[0-9a-f]{14}$/.test(cut) && cut === capKeyPart(`12345${"longmeadow".repeat(20)}st`, STREET_KEY_MAX) && streetKey(long) === cut &&
      streetKey(`${long} Extension`) !== cut && streetKey(`${long} Extension`).length === STREET_KEY_MAX, cut);
  check("a key never holds '|' (letters, digits, '-' and the cut's '~' only), and a word of Object's ('Constructor') is a word like any other",
    [...table.map(([s]) => s), long, "1 | 2 Pipe St", "東京 3-1 Chome"].every((s) => /^[\p{L}\p{N}~-]*$/u.test(streetKey(s)) && !streetKey(s).includes("|")) &&
      streetKey("100 Constructor Way") === "100constructorway" && streetKey("Constructor Plaza") === "constructorplz");
  check("a lone carriage return parts a street like a newline", streetKey("140 Birch St\rRear") === "140birchst" && streetKey("140 Birch St\nRear") === "140birchst");
}

function partStreetRecords() {
  section("B2. Record keys: a street's record, the company with no street, the base's range, the longest keys and 164's checks");
  const k = /** @type {NonNullable<ReturnType<typeof companyKeyOf>>} */ (companyKeyOf({ company: "KrTest Street Bakery", city: "Springfield", state: "IL" }));
  const s1 = companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: dom("street") }, LISTS);
  const ns1 = companyKeyOf({ company: "KrTest Street Bakery", city: "Springfield", domain: dom("street") }, LISTS);
  const split = companyKeyOf({ company: "Split Co", city: "Springfield", state: "IL", clientTag: A, rowId: 77 },
    { ...LISTS, splits: new Map([[A, { keys: new Set(["n1|splitco|IL|springfield"]), rows: new Set() }]]) });
  check("homeKeyOf: <base>|a<street key> at a street, the base itself with no street", homeKeyOf(KB, SA) === `${KB}|a${SA}` && homeKeyOf(KB, "") === KB);
  check("recordKeyOf: an unsplit n1 or s1 key with a street gets |a<street key>; no street, a split key and an ns1 key keep the company key; no key, null",
    k.key === KB && recordKeyOf(k, SA) === `${KB}|a${SA}` && recordKeyOf(k, "") === KB && recordKeyOf(s1, SA) === `${s1?.key}|a${SA}` &&
      recordKeyOf(split, SA) === "n1|splitco|IL|springfield|r77" && recordKeyOf(ns1, SA) === ns1?.key && ns1?.rule === "ns1" && recordKeyOf(null, SA) === null);
  const p = parseRecordKey(`${KB}|a${SA}`);
  const ps = parseRecordKey(`${s1?.key}|a${SA}`);
  check("parseRecordKey: a street record gives its base's parts, the base and the street; any other key parseCompanyKey's parts with street null",
    p?.rule === "n1" && p.base === KB && p.street === SA && p.name === "krteststreetbakery" && p.state === "IL" && p.city === "springfield" && p.splitRow === null &&
      ps?.rule === "s1" && ps.site === dom("street") && ps.street === SA && parseRecordKey(KB)?.street === null && parseRecordKey(KB)?.base === KB &&
      parseRecordKey(`${KB}|r7`)?.splitRow === "7" && parseRecordKey(`${KB}|r7`)?.street === null && parseRecordKey(ns1?.key)?.rule === "ns1" &&
      parseRecordKey("r1|maps:x|IL|-|-")?.rule === "r1", JSON.stringify([p, ps]));
  check("... and refuses a street on an ns1 key, '|a' with nothing after it, a street after a split, a split after a street, and what is not a key",
    [`${ns1?.key}|a${SA}`, `${KB}|a`, `${KB}|a${SA}|r5`, `${KB}|r5|a${SA}`, "n1||IL|x|a1main", "x|y", "", null, 7].every((x) => parseRecordKey(x) === null));
  const inRange = (/** @type {{ from: string, to: string }} */ r, /** @type {string} */ x) => x >= r.from && x < r.to; // JS compares code units, as COLLATE "C" does here
  const spring = "n1|krtestbakery|IL|spring";
  const field = "n1|krtestbakery|IL|springfield";
  const r = baseRange(spring);
  check("baseRange: [<base>|a, <base>|b) holds the base's street records only: not the base, not its split keys ('a' sorts before 'r'), not a longer base's ('spring' is not 'springfield')",
    r.from === `${spring}|a` && r.to === `${spring}|b` && [homeKeyOf(spring, SA), homeKeyOf(spring, "9-1stave"), homeKeyOf(spring, "東京")].every((x) => inRange(r, x)) &&
      ![spring, `${spring}|r7`, `${spring}|r123456789`, homeKeyOf(field, SA), field, `${field}|r7`].some((x) => inRange(r, x)) &&
      ![homeKeyOf(spring, SA), spring, `${spring}|r7`].some((x) => inRange(baseRange(field), x)) && `${spring}|r7` >= `${spring}|r` && `${spring}|r7` < `${spring}|s`);
  const n1Long = companyKeyOf({ company: "Acme ".repeat(80), city: "c".repeat(400), state: "S".repeat(40) });
  const s1Long = companyKeyOf({ company: "", city: "c".repeat(400), state: "S".repeat(40), domain: `${"d".repeat(61)}.${"e".repeat(61)}.${"f".repeat(61)}.${"g".repeat(61)}.example` },
    { ...LISTS, shared: new Set() });
  const st = streetKey(`12345 ${"Longmeadow ".repeat(20)}Street`);
  const rn = recordKeyOf(n1Long, st);
  const rs = recordKeyOf(s1Long, st);
  const mig = readFileSync(MIGRATION, "utf8");
  const checks = mig.split("key ~ '^(n1|s1|ns1)\\|.' AND length(key) <= 600").length - 1;
  check("the longest record keys: n1 325 + 2 + 120 = 447 and s1 378 + 2 + 120 = 500, within 164's check on records and marks (key ~ '^(n1|s1|ns1)\\|.' AND length(key) <= 600)",
    n1Long?.key.length === 325 && s1Long?.key.length === 378 && rn?.length === 447 && rs?.length === 500 && checks === 2 &&
      [rn, rs].every((x) => typeof x === "string" && x.length <= KEY_MAX.record && /^(n1|s1|ns1)\|./.test(x)) && parseRecordKey(rn)?.street === st && parseRecordKey(rs)?.base === s1Long?.key,
    JSON.stringify({ n1: n1Long?.key.length, s1: s1Long?.key.length, rn: rn?.length, rs: rs?.length, checks }));
}

/** Made-up lists of fixed domains: the golden must not depend on this run's names. */
const GOLD_LISTS = Object.freeze({
  freemail: new Set(["krgold-freemail.example"]),
  excluded: new Set(["krgold-excluded.example"]),
  shared: new Set(["krgold-shared.example"]),
  splits: new Map([["KRTEST_G", { keys: new Set(["n1|goldsplit|IL|springfield"]), rows: new Set(["n1|goldrow|IL|springfield#501"]) }]]),
});
/** C7's keys as d8c0fbb gave them (the sha256 of goldenLines({})): about 156,000 seeded search records depend on them. */
const C7_GOLDEN = "8c003867f09993163e1ca1fd2ad93cb87cee6b6fd70df15bc5a49c86a015f2ca";

/** What the key functions answer on made-up inputs, one line each (`extra` added to every input). */
function goldenLines(/** @type {Record<string, unknown>} */ extra) {
  const names = ["Acme Dental", "Q. Fizzlewick Company", "N/A", "", "Cafe\u0301 Bloom", "Gold Split", "Gold Row", "Acme ".repeat(60), "\u{1D504}".repeat(210)];
  const places = [["Springfield", "IL"], ["St. Louis", "mo"], ["", "IL"], ["Springfield", ""], ["", ""], ["c".repeat(150), "S".repeat(30)]];
  const domains = [null, "krgold-own.example", "https://www.krgold-own.example/contact", "krgold-shared.example", "shop.krgold-shared.example",
    "krgold-freemail.example", "facebook.com/acme", "192.0.2.10", `${"d".repeat(70)}.${"e".repeat(70)}.${"f".repeat(70)}.${"g".repeat(70)}.example`];
  const lines = [];
  for (const company of names) for (const [city, state] of places) for (const domain of domains) for (const rowId of [501, 502]) {
    const input = { company, city, state, domain, clientTag: " krtest_g ", rowId, rowKey: "maps:gold|1%", ...extra };
    for (const lists of [GOLD_LISTS, null, { ...GOLD_LISTS, shared: null }]) {
      const k = companyKeyOf(input, lists);
      const led = ledgerKeyOf(input, lists);
      lines.push(JSON.stringify([k, led, noKeyReason(input, lists), parseCompanyKey(k?.key), parseCompanyKey(led?.key), isSplit(lists, input.clientTag, k?.base ?? "", rowId),
        noPlaceRange(company, state), listingKeyOf({ domain: k?.site ?? null, state: k?.state || null, city })]));
    }
  }
  lines.push(JSON.stringify([KEY_PART_MAX, KEY_MAX, KEY_RULES]));
  return lines;
}

function partStreetC7() {
  section("B3. C7's keys are unchanged, byte for byte, with a street, an address and an office in the input; who may import the street rule");
  const digest = (/** @type {string[]} */ lines) => createHash("sha256").update(lines.join("\n")).digest("hex");
  const plain = goldenLines({});
  const withStreet = goldenLines({ street: "100 Main St Ste 2", address: "100 Main St Ste 2, Springfield, IL 62701",
    office: { office: { street: "100 Main St", city: "Elsewhere", state: "MO" } } });
  check(`the key functions' answers on ${plain.length} made-up inputs are d8c0fbb's (companyKeyOf, ledgerKeyOf, noKeyReason, parseCompanyKey, isSplit, noPlaceRange, listingKeyOf, KEY_PART_MAX, KEY_MAX, KEY_RULES)`,
    digest(plain) === C7_GOLDEN, digest(plain));
  check("... and the same with a street, an address and an office in every input: no key reads them", digest(withStreet) === C7_GOLDEN && plain.length === 2917);
  check("the key lists' settings are as they were", SHARED_SITE_NAMES === 3 && SHARED_SITES_STAMP_KEY === "shared_sites" && KEY_LISTS_TTL_MS === 600_000 && KEY_LISTS_STAMP_MS === 30_000);
  const keyText = repoText("scripts/lib/enrich/company-key.mjs");
  check("company-key.mjs only lends its cut to the street key (export { capped as capKeyPart }), the same cut every part gets",
    (keyText.match(/^export \{ capped as capKeyPart \};$/gm) ?? []).length === 1 && capKeyPart("x".repeat(300), 120).length === 120 && capKeyPart("short", 120) === "short");
  const c7 = ["scripts/lib/enrich/search-ledger.mjs", "scripts/lib/enrich/ledger-seed.mjs", "src/lib/enrich/search-ledger.ts", "scripts/lib/enrich/company-key.mjs",
    "scripts/lib/enrich/company-key-lists.mjs"];
  const importers = c7.filter((f) => /company-street/.test(repoText(f)));
  check("company-street.mjs is never imported by C7 (search-ledger.mjs, ledger-seed.mjs, src/lib/enrich/search-ledger.ts) or by the key modules",
    importers.length === 0, importers.join(", "));
  const own = [...repoText("scripts/lib/enrich/company-street.mjs").matchAll(/^import [^;]* from "([^"]+)";$/gm)].map((m) => m[1]);
  check("... and it imports company-key.mjs and domain.mjs alone (no database, no node module: siteKeyOf cleans a website with companyKeyOf's own helpers)",
    same(own, ["./company-key.mjs", "./domain.mjs"]), JSON.stringify(own));
}

/**
 * The rule from scratch over rows of one base (the model's rule.mjs): the live streets (a passing row there), each one's
 * websites (its passing rows'), the companies (connected components of the live streets, two joined when their
 * websites meet, each named by its first street), and each row's company: "c:<first street>", "nost" (the company with
 * no street: the base has none, or two or more, companies and a row with no street passes) or "free:<id>".
 *
 * @param {Array<{ id: string, st: string, pass: boolean, site: string }>} rows
 */
function ruleOf(rows) {
  const S = [...new Set(rows.filter((r) => r.st && r.pass).map((r) => r.st))].sort();
  const W = new Map(S.map((x) => [x, new Set(rows.filter((r) => r.st === x && r.pass && r.site).map((r) => r.site))]));
  const parent = new Map(S.map((x) => [x, x]));
  const find = (/** @type {string} */ x) => {
    let y = x;
    while (parent.get(y) !== y) y = parent.get(y);
    return y;
  };
  for (let i = 0; i < S.length; i++) {
    for (let j = i + 1; j < S.length; j++) {
      if (![...W.get(S[i])].some((s) => W.get(S[j]).has(s))) continue;
      const a = find(S[i]);
      const b = find(S[j]);
      if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
    }
  }
  const comp = new Map(S.map((x) => [x, find(x)]));
  const n = new Set(comp.values()).size;
  const nostPass = rows.some((r) => !r.st && r.pass);
  /** @type {Map<string, string>} */
  const label = new Map(rows.map((r) => [r.id, r.st ? (comp.has(r.st) ? `c:${comp.get(r.st)}` : `free:${r.id}`)
    : n === 1 ? `c:${[...comp.values()][0]}` : nostPass ? "nost" : `free:${r.id}`]));
  return { comp, n, label };
}

/**
 * One base as the street rule was checked against it (the model of record's sim.mjs, run-lib.mjs and rule.mjs, in
 * plans/c6-street-model: option B with the website refinement), driving company-street.mjs's own functions through
 * snapshots built as the claim's reads build them: rows (status queued, running, done, error or gone; cellSt, the
 * street key its office cell gave at its last pass, read only when cellOk; site, its input website, "" while it is
 * shared), records, and the base's rows' passing marks under its street keys by key, website and whether the row is
 * parked in error (BASES_MARKS_SQL). Rows with no city or state (ns1: rule 4) join a record by name and website and are no
 * rows of the base: the read leaves out the mark of a row whose office cell is done with no city or state (an ns1 row
 * with cellOk), as BASE_ROW_MARK does; a claim step writes the row's office cell first, and a failed office step gives a
 * rule-4 row's mark up before its cell is written (the worker's two rules: the review's NF1). The model's ablations, each
 * of which breaks a property, as transformations of the code's answers: readOrphans false (the read leaves out a mark
 * under a key with no record), reserve false (an unsure row neither reserves its street's record nor is marked under it,
 * but under K, as option B), orphanMark false (a row stripped of its own street's record gets no mark under that key),
 * checkKOnly (the look after a claim and the sweep's look at K's holder only, as option B). strict: option B's stricter
 * count of a duplicate paying (every row as of its last claim).
 *
 * @param {string} base
 * @param {{ readOrphans?: boolean, reserve?: boolean, orphanMark?: boolean, checkKOnly?: boolean, strict?: boolean, sites?: string[] }} [opts]
 */
function streetSim(base, { readOrphans = true, reserve = true, orphanMark = true, checkKOnly = false, strict = false, sites = ["", "krtest-x.example", "krtest-y.example"] } = {}) {
  const SK = (/** @type {string} */ x) => `${base}|a${x}`;
  const isStreetKey = (/** @type {string} */ k) => k !== base;
  const stOfKey = (/** @type {string} */ k) => k.slice(base.length + 2);
  const newWorld = () => ({
    rows: new Map(), recs: new Map(), marks: new Map(), viol: /** @type {any[]} */ ([]), claims: 0, pays: /** @type {string[]} */ ([]), nextId: 1, merges: 0,
    second: /** @type {any[]} */ ([]), secondSt: /** @type {any[]} */ ([]), clock: 0, ns1own: /** @type {Set<string>} */ (new Set()), shared: /** @type {Set<string>} */ (new Set()),
    quiet: 0, hyps: 0,
  });
  /** @typedef {ReturnType<typeof newWorld>} World */
  const live = (/** @type {World} */ W, /** @type {string} */ id) => W.rows.get(id) && W.rows.get(id).status !== "gone";
  /** A row's website as the read reads it: its input website, "" while that is shared. */
  const siteOf = (/** @type {World} */ W, /** @type {any} */ x) => (x && x.site && !W.shared.has(x.site) ? x.site : "");
  const holdsW = (/** @type {World} */ W, /** @type {string} */ h) => [...W.recs].filter(([, v]) => v.holder === h).map(([k]) => k);
  /** The base as a claim reads it: BASES_READ_SQL's records with their holders, BASES_MARKS_SQL's passing marks of the base's own rows. */
  const snapshotFor = (/** @type {World} */ W) => {
    const records = [...W.recs].map(([key, rec]) => {
      const x = W.rows.get(rec.holder);
      const gone = !x || x.status === "gone";
      return { key, holder: rec.holder, passes: rec.passes, holderGone: gone, holderStatus: gone ? null : x.status, holderRunning: !gone && x.status === "running",
        holderSt: !gone && x.cellOk ? x.cellSt : null, holderSite: gone ? "" : siteOf(W, x) };
    });
    /** @type {Map<string, { key: string, site: string, parked: boolean, rows: string[] }>} */
    const groups = new Map();
    for (const [id, m] of W.marks) {
      if (!isStreetKey(m.key) || !m.passes || !live(W, id)) continue;
      const y = W.rows.get(id);
      if (y.ns1 && y.cellOk) continue; // BASE_ROW_MARK: a rule-4 row's mark
      if (!readOrphans && !W.recs.has(m.key)) continue;
      const site = siteOf(W, y);
      const parked = y.status === "error";
      const g = `${m.key}\u0000${site}\u0000${parked}`;
      if (!groups.has(g)) groups.set(g, { key: m.key, site, parked, rows: [] });
      groups.get(g)?.rows.push(id);
    }
    const marks = [...groups.values()].map((g) => ({ ...g, rows: g.rows.sort((a, b) => Number(a) - Number(b)).slice(0, 2) }));
    return { base, records, marks };
  };
  /** As company-records.mjs requeueRows: done (and error, with errorToo) rows queued; a running one's mark rechecked. */
  const requeue = (/** @type {World} */ W, /** @type {Iterable<string>} */ ids, { errorToo = true } = {}) => {
    for (const id of new Set(ids)) {
      const x = W.rows.get(id);
      if (!x || x.status === "gone") continue;
      if (x.status === "done" || (errorToo && x.status === "error")) x.status = "queued";
      else if (x.status === "running" && W.marks.has(id)) W.marks.get(id).recheck = true;
    }
  };
  const marksUnder = (/** @type {World} */ W, /** @type {string[]} */ keys, /** @type {string | null} */ except) =>
    [...W.marks].filter(([id, m]) => keys.includes(m.key) && id !== except).map(([id]) => id);
  /** The writes of a decision or a base check, as the claim applies them (each one changes a row, or the base changed). */
  const write = (/** @type {World} */ W, /** @type {any} */ w) => {
    const rec = W.recs.get(w.key);
    if (w.op === "claim" || w.op === "add") {
      if (rec) throw new Error(`${w.op} on a held key ${w.key}`);
      W.recs.set(w.key, { holder: w.holder, passes: true, at: ++W.clock });
    } else if (w.op === "cas") {
      if (!rec || rec.holder !== w.from) throw new Error(`compare-and-set failed on ${w.key}`);
      rec.holder = w.to;
      rec.passes = true;
      rec.at = ++W.clock;
    } else if (w.op === "drop") {
      if (rec && rec.holder === w.holder) W.recs.delete(w.key);
    } else if (w.op === "markEarlier" && live(W, w.row)) {
      W.marks.set(w.row, { key: w.key, holder: w.holder, passes: w.passes === true, recheck: false });
    }
  };
  /** The model's ablations of the decision (each breaks a property): see streetSim's opts. */
  const ablate = (/** @type {any} */ d, /** @type {World} */ W, /** @type {string} */ st) => {
    let out = d;
    // No reservation: an unsure street row that does not hold its street's record adds none, and is marked under it only
    // when the row it waits on holds it, else under K (option B's unsure row).
    if (!reserve && d.how === "unsure" && st && d.mark && !d.keep.includes(SK(st))) {
      const H = SK(st);
      const u = d.mark.holder;
      out = { ...out, writes: out.writes.filter((/** @type {any} */ w) => !(w.op === "add" && w.key === H)),
        mark: W.recs.get(H)?.holder === u ? { key: H, holder: u } : { key: base, holder: u } };
    }
    // No mark for a row stripped of its own street's record (the record dropped in the same decision).
    if (!orphanMark) {
      const dropped = new Set(out.writes.filter((/** @type {any} */ w) => w.op === "drop").map((/** @type {any} */ w) => `${w.key}\u0000${w.holder}`));
      out = { ...out, writes: out.writes.filter((/** @type {any} */ w) => !(w.op === "markEarlier" && dropped.has(`${w.key}\u0000${w.row}`))) };
    }
    return out;
  };
  /**
   * Rule 4 (ownRowByNameAndSite, without the base's lock): a row with no city or state joins the oldest record whose
   * holder exists, is not in error and has its website, marked under K when that holder holds K too, else under the
   * record found; with none, it owns its own ns1 key (outside the base); with no website of its own (a shared one), it has
   * no key at all. It pays nothing here.
   */
  const ruleFour = (/** @type {World} */ W, /** @type {string} */ id) => {
    const r0 = W.rows.get(id);
    W.claims++;
    const site = siteOf(W, r0);
    r0.lastPass = r0.pass;
    r0.pendingPay = false;
    if (!site) {
      W.marks.delete(id);
      W.ns1own.delete(id);
      return { kind: "free", how: "rule_4_no_key" };
    }
    // With no websites at all (option B's stream) every record has the row's website, as the model's rule 4 reads it then.
    const noSites = sites.length === 1 && sites[0] === "";
    const fits = [...W.recs].filter(([, v]) => v.holder !== id && live(W, v.holder) && W.rows.get(v.holder).status !== "error" && (noSites || siteOf(W, W.rows.get(v.holder)) === site))
      .sort(([ka, a], [kb, b]) => a.at - b.at || Number(a.holder) - Number(b.holder) || (ka < kb ? -1 : ka > kb ? 1 : 0));
    if (fits.length) {
      const [key, rec] = fits[0];
      W.marks.set(id, { key: W.recs.get(base)?.holder === rec.holder ? base : key, holder: rec.holder, passes: r0.pass, recheck: false });
      W.ns1own.delete(id);
    } else {
      W.marks.delete(id);
      W.ns1own.add(id);
    }
    return { kind: fits.length ? "duplicate" : "own", how: "rule_4" };
  };
  /** A street a holder is seen at by the read (the model's parkedStreet): its done office cell while it is not worked, else what it holds. */
  const parkedStreet = (/** @type {World} */ W, /** @type {any} */ x) => {
    if (x.cellOk && x.status !== "running") return x.cellSt;
    const ks = holdsW(W, x.id);
    const sts = ks.filter(isStreetKey).map(stOfKey);
    if (!ks.includes(base) && sts.length === 1) return sts[0];
    if (ks.includes(base) && sts.length === 0) return "";
    if (x.status === "error") return "";
    if (sts.includes(x.lastSt)) return x.lastSt;
    return undefined;
  };
  /**
   * The rows as the system can know them at a claim (the model's knownRows): each other row as of its last claim, its
   * website as read now, when the base's read can see it (a row not being worked with its office cell done, at that
   * street; one parked in error only while it holds, or is marked under, its street's record; one being worked, or
   * with its office cell not done, through its mark or what it holds). strict: every row as of its last claim.
   */
  const knownRows = (/** @type {World} */ W, /** @type {string} */ id) => {
    const out = [];
    for (const x of W.rows.values()) {
      if (x.status === "gone" || x.ns1) continue;
      if (x.id === id) {
        out.push({ id: x.id, st: x.st, pass: x.pass, site: siteOf(W, x) });
        continue;
      }
      if (x.lastSt === undefined) continue;
      const m = W.marks.get(x.id);
      if (strict) {
        const counted = x.status !== "error" || (W.recs.get(SK(x.lastSt))?.holder === x.id && parkedStreet(W, x) === x.lastSt) ||
          (m?.key === SK(x.lastSt) && W.recs.has(SK(x.lastSt)));
        out.push({ id: x.id, st: x.lastSt, pass: x.lastPass && counted, site: siteOf(W, x) });
        continue;
      }
      const markSt = m && isStreetKey(m.key) && (W.recs.has(m.key) || x.status !== "error") ? stOfKey(m.key) : m && m.key === base ? "" : undefined;
      const holds = holdsW(W, x.id).length > 0;
      const st = x.cellOk && x.status !== "running" ? x.cellSt : holds ? parkedStreet(W, x) : markSt;
      if (st === undefined) continue;
      let pass = x.lastPass;
      if (x.status === "error") pass = pass && ((W.recs.get(SK(st))?.holder === x.id && parkedStreet(W, x) === st) || (m?.key === SK(st) && W.recs.has(SK(st))));
      out.push({ id: x.id, st, pass, site: siteOf(W, x) });
    }
    return out;
  };
  /**
   * A claim (the model's claim()): the decision, a duplicate that would pay checked against the rule (a row pays while
   * a worked row of its company holds that company's record), a company paid twice counted, the writes, SETTLE, the
   * queues, the look after the claim (baseCheck: its rows' marks queued only when the claim changed the base, as
   * company-records.mjs claimStreet).
   */
  const claim = (/** @type {World} */ W, /** @type {string} */ id) => {
    const r0 = W.rows.get(id);
    if (r0.ns1) return ruleFour(W, id);
    const site = siteOf(W, r0);
    const d = ablate(decideBase(snapshotFor(W), { id, st: r0.st, passes: r0.pass, site }), W, r0.st);
    W.claims++;
    const sig = `${r0.st}|${site}`;
    if (d.kind === "own" && r0.pass && r0.paidSig !== sig) {
      const known = knownRows(W, id);
      const rule = ruleOf(known);
      const mine = /** @type {string} */ (rule.label.get(id));
      /** The company's records, by the rule: its streets' and K while the base has one company; K for the company with no street. */
      const keys = new Set(mine.startsWith("c:") ? [...[...rule.comp].filter(([, root]) => `c:${root}` === mine).map(([x]) => SK(x)), ...(rule.n === 1 ? [base] : [])]
        : mine === "nost" ? [base] : []);
      const holdsMine = (/** @type {any} */ x) => [...W.recs].some(([k, v]) => v.holder === x.id && (keys.has(k) || (!x.st && mine.startsWith("c:") && k !== base)));
      const worked = known.filter((x) => x.id !== id && x.pass && W.rows.get(x.id).status !== "error" && rule.label.get(x.id) === mine && holdsMine(x));
      if (worked.length) W.viol.push({ id, with: worked.map((x) => x.id), how: d.how });
      const earlier = [...W.rows.values()].filter((y) => y.id !== id && y.clean && y.status !== "gone" && y.status !== "error" && y.pass && !y.ns1 && rule.label.get(y.id) === mine);
      if (earlier.length) W.second.push({ payer: id, how: d.how });
    }
    const markOf = (/** @type {any} */ m) => (m ? JSON.stringify([m.key, m.holder, m.passes]) : null);
    const markBefore = markOf(W.marks.get(id));
    for (const w of d.writes) write(W, w);
    const released = [];
    for (const [k, v] of [...W.recs]) {
      if (v.holder === id && !d.keep.includes(k)) {
        W.recs.delete(k);
        released.push(k);
      }
    }
    if (d.mark) W.marks.set(id, { key: d.mark.key, holder: d.mark.holder, passes: r0.pass, recheck: false });
    else W.marks.delete(id);
    const changed = d.writes.length > 0 || released.length > 0 || markOf(W.marks.get(id)) !== markBefore;
    if (released.length) requeue(W, marksUnder(W, released, id));
    if (d.queueKeys.length) requeue(W, marksUnder(W, d.queueKeys, id), { errorToo: false });
    if (d.queueRows.length) requeue(W, d.queueRows, { errorToo: false });
    if (d.recheckSelf && W.marks.has(id)) W.marks.get(id).recheck = true;
    r0.lastPass = r0.pass;
    r0.lastSt = r0.st;
    r0.pendingPay = d.kind === "own" && r0.pass;
    r0.paySig = sig;
    r0.whys = [...(r0.whys ?? []), `${d.kind}:${d.how}`];
    // A row that newly owns queues the rows with no city or state that own their own key (nudgeNoPlaceHolder).
    if (d.kind === "own" && d.how !== "held" && W.ns1own.size) requeue(W, W.ns1own, { errorToo: false });
    let c = baseCheck(snapshotFor(W), { id, st: r0.st, passes: r0.pass, site, mark: d.mark });
    if (checkKOnly && c.kind !== "merge") {
      const kh = W.recs.get(base)?.holder;
      const khKeys = kh === undefined ? [] : holdsW(W, kh);
      c = { ...c, queueRows: c.queueRows.filter((h) => h === kh), queueKeys: c.queueKeys.filter((k) => khKeys.includes(k)) };
    }
    for (const w of c.writes) write(W, w);
    if (c.queueRows.length) requeue(W, c.queueRows, { errorToo: false });
    if (c.queueKeys.length && (changed || c.kind === "merge")) requeue(W, marksUnder(W, c.queueKeys, c.except), { errorToo: false });
    else if (c.queueKeys.length) W.quiet++;
    if (c.kind === "merge") W.merges++;
    return d;
  };
  /** The sweep's look at the base (sweepBase), as the sweep reads it: every holder whose own pass would change anything. */
  const sweepLook = (/** @type {World} */ W) => {
    let hs = sweepBase(snapshotFor(W)).holders;
    if (checkKOnly) hs = hs.filter((h) => h === W.recs.get(base)?.holder);
    return hs;
  };
  /** The worker's sweep (the model's run-lib.mjs): marks of deleted rows dropped, then rechecks, marks whose record or holder changed and the base's look read, then queued together. */
  const sweep = (/** @type {World} */ W) => {
    for (const [id] of [...W.marks]) if (W.rows.get(id)?.status === "gone") W.marks.delete(id);
    const queue = new Set();
    for (const [id, m] of [...W.marks]) {
      const x = W.rows.get(id);
      if (m.recheck && x.status !== "running") {
        m.recheck = false;
        if (x.status === "done" || x.status === "error") queue.add(id);
        continue;
      }
      if (x.status !== "done") continue;
      const rec = W.recs.get(m.key);
      const h = W.rows.get(m.holder);
      if (!rec || rec.holder !== m.holder || (m.passes && (!h || h.status === "gone" || h.status === "error" || rec.passes === false))) queue.add(id);
    }
    for (const h of sweepLook(W)) queue.add(h);
    for (const id of queue) W.rows.get(id).status = "queued";
    return queue.size;
  };
  /**
   * One random step (the model's run-lib.mjs, the same random stream): start, claim or finish a pass (a pass that pays
   * may end in error; with pOfficeErr a claim step finds the row's office step failed instead: no claim, its office
   * cell not done, parked in error or queued for a retry, a rule-4 row's mark given up first; a claim step writes the
   * row's office cell first), an event (a row added, with pNs1 one with no city or state; changed: its street, its
   * input website with pSiteChange, or whether it passes; deleted; a website made shared, with pShare, once a run;
   * retried), or the sweep. A row paying at a street where another row already paid, still passes there, never moved
   * and never went into error since is a street paid twice (W.secondSt), with that earlier row's decisions since it paid.
   */
  const step = (/** @type {World} */ W, /** @type {() => number} */ rng, /** @type {any} */ o, /** @type {string[]} */ streets) => {
    const rows = [...W.rows.values()];
    const queued = rows.filter((x) => x.status === "queued");
    const unclaimed = rows.filter((x) => x.status === "running" && !x.claimed);
    const claimed = rows.filter((x) => x.status === "running" && x.claimed);
    const acts = [];
    if (queued.length) acts.push("start");
    if (unclaimed.length) acts.push("claim");
    if (claimed.length) acts.push("finish");
    if (o.events > 0) acts.push("event");
    if (rng() < 0.05) acts.push("sweep");
    if (!acts.length) return false;
    const a = acts[Math.floor(rng() * acts.length)];
    const pick = (/** @type {any[]} */ l) => l[Math.floor(rng() * l.length)];
    const noSites = sites.length === 1 && sites[0] === "";
    if (a === "start") {
      const x = pick(queued);
      x.status = "running";
      x.claimed = false;
    } else if (a === "claim") {
      const x = pick(unclaimed);
      if (o.pOfficeErr > 0 && rng() < o.pOfficeErr) {
        // The worker gives a rule-4 row's mark up before it writes the failed office cell (giveUpNoPlaceMark).
        if (x.ns1 && x.cellOk) W.marks.delete(x.id);
        Object.assign(x, { cellOk: false, cellSt: null, status: rng() < 0.5 ? "error" : "queued" });
        if (x.status === "error") x.clean = false;
        return true;
      }
      // The worker writes the pass's cells before the claim (engine.mjs hooks.flush): the row's office cell is this pass's.
      Object.assign(x, { cellSt: x.st, cellOk: true });
      claim(W, x.id);
      x.claimed = true;
    } else if (a === "finish") {
      const x = pick(claimed);
      let status = "done";
      if (x.pendingPay && x.paidSig !== x.paySig) {
        if (x.st) {
          const other = rows.find((y) => y.id !== x.id && y.clean && y.st === x.st && y.status !== "gone" && y.status !== "error" && y.pass);
          if (other) {
            const whys = (other.whys ?? []).slice(other.paidAt ?? 0);
            W.secondSt.push({ payer: x.id, earlier: other.id, yielded: whys.includes("duplicate:yielded") });
          }
        }
        Object.assign(x, { clean: true, paidAt: (x.whys ?? []).length, paidSig: x.paySig });
        W.pays.push(x.id);
        if (rng() < o.pErr) {
          status = "error";
          x.clean = false;
        }
      }
      x.cellSt = x.st;
      x.cellOk = true;
      x.status = status;
    } else if (a === "event") {
      o.events--;
      const e = rng();
      const idle = rows.filter((x) => x.status !== "gone" && x.status !== "running");
      if (e < 0.45 || !idle.length) {
        const id = String(W.nextId++);
        W.rows.set(id, { id, st: pick(streets), site: noSites ? "" : pick(sites), pass: rng() < o.pPass, status: "queued", cellOk: false, cellSt: null, paidSig: null });
        if (o.pNs1 > 0 && rng() < o.pNs1) Object.assign(W.rows.get(id), { ns1: true, st: "", site: noSites ? "krtest-s.example" : pick(sites.filter(Boolean)) });
      } else if (e < 0.75) {
        const x = pick(idle);
        const was = { st: x.st, site: x.site };
        const c = rng();
        const pSt = o.pSiteChange > 0 ? 0.45 : 0.5;
        if (c < pSt) {
          const st = pick(streets);
          if (!x.ns1) x.st = st;
        } else if (c < pSt + o.pSiteChange) x.site = pick(sites.filter((s) => !x.ns1 || s));
        else x.pass = !x.pass;
        if (x.st !== was.st || x.site !== was.site || !x.pass) x.clean = false;
        x.status = "queued";
      } else if (e < 0.9) {
        const x = pick(idle);
        x.status = "gone";
        x.clean = false;
      } else if (e < 0.9 + (o.pShare ?? 0) && !W.shared.size) {
        const s = pick(sites.filter(Boolean));
        W.shared.add(s);
        for (const y of rows) if (y.site === s) y.clean = false;
      } else {
        const errs = rows.filter((x) => x.status === "error");
        if (errs.length) pick(errs).status = "queued";
      }
    } else {
      sweep(W);
    }
    return true;
  };
  /** Every queued row worked and the sweep run until it queues nothing (at most 60 rounds). */
  const quiesce = (/** @type {World} */ W, /** @type {() => number} */ rng, /** @type {string[]} */ streets) => {
    for (let round = 0; round < 60; round++) {
      let guard = 0;
      while (step(W, rng, { events: 0, pErr: 0, pOfficeErr: 0, pShare: 0, pSiteChange: 0 }, streets)) if (++guard > 30000) throw new Error("no end");
      if (!sweep(W)) return round;
    }
    throw new Error("the sweep keeps queueing");
  };
  /** The end state against the rule: marks name their record's holder, each company's active rows one own row of theirs, no failing holder. */
  const checkWorld = (/** @type {World} */ W) => {
    const bad = [];
    const rows = [...W.rows.values()].filter((x) => x.status !== "gone" && !x.ns1); // a row with no city or state is no row of the base
    for (const [id, m] of W.marks) {
      if (W.rows.get(id)?.status === "error") continue; // a row parked in error keeps the mark it had
      const rec = W.recs.get(m.key);
      if (!rec || rec.holder !== m.holder) bad.push(`mark of ${id} under ${m.key} names ${m.holder}, the record ${rec ? rec.holder : "none"}`);
    }
    // A row parked in error counts as its last claim left it, while it holds (at the street the read gives it), or is
    // marked under, its street's record.
    const rule = ruleOf(rows.map((x) => {
      const st = x.status === "error" ? x.lastSt ?? x.st : x.st;
      const pass = x.status === "error" ? x.lastPass ?? false : x.pass;
      return { id: x.id, st, site: siteOf(W, x), pass: pass && (x.status !== "error" || (W.recs.get(SK(st))?.holder === x.id && parkedStreet(W, x) === st) ||
        (W.marks.get(x.id)?.key === SK(st) && W.recs.has(SK(st)))) };
    }));
    const holds = (/** @type {string} */ id) => [...W.recs.values()].some((v) => v.holder === id);
    const ownOf = (/** @type {any} */ x) => (holds(x.id) ? x.id : W.marks.get(x.id)?.holder ?? null);
    const byCo = new Map();
    for (const x of rows.filter((y) => y.pass && y.status !== "error")) byCo.set(rule.label.get(x.id), [...(byCo.get(rule.label.get(x.id)) ?? []), x]);
    for (const [co, xs] of byCo) {
      const owns = new Set(xs.map(ownOf));
      if (owns.size !== 1 || owns.has(null) || !xs.some((x) => x.id === [...owns][0])) bad.push(`company ${co}: active rows ${xs.map((x) => x.id)} have own rows ${[...owns]}`);
    }
    for (const x of rows) if (!x.pass && x.status !== "error" && holds(x.id)) bad.push(`failing row ${x.id} holds a record`);
    return bad;
  };
  /** One random scenario (the model's run-lib.mjs runOne): events and passes interleaved, then the queue and the sweep to the end. */
  const runSeed = (/** @type {number} */ seed, /** @type {any} */ opts, /** @type {string[]} */ streets) => {
    const rng = mulberry32(seed);
    const W = newWorld();
    const o = { pOfficeErr: 0, pNs1: 0, pSiteChange: 0, pShare: 0, ...opts };
    let guard = 0;
    while (step(W, rng, o, streets)) {
      if (++guard > 60000) throw new Error("no end (events)");
      if (o.events <= 0 && rng() < 0.01) break;
    }
    const rounds = quiesce(W, rng, streets);
    return { W, bad: checkWorld(W), rounds };
  };
  return { newWorld, snapshotFor, claim, sweep, sweepLook, runSeed, siteOf };
}

/** A small fast random number generator (mulberry32), as the model's runs use. */
function mulberry32(/** @type {number} */ a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Made-up websites of the decisions' bases. */
const WX = "krtest-x.example";
const WY = "krtest-y.example";
const WZ = "krtest-z.example";

/**
 * A made-up base for one decision: rows id -> [street key, passes, run status, office cell's street key (null: not
 * done; left out: the row's own), website ("" or left out: none)], records key -> holder, marks id -> [key, holder,
 * passes].
 */
function baseWorld(/** @type {Record<string, any[]>} */ rows, /** @type {Record<string, string>} */ records, /** @type {Record<string, any[]>} */ marks = {},
  /** @type {any} */ opts = {}) {
  const sim = streetSim(KB, opts);
  const W = sim.newWorld();
  for (const [id, [st, pass, status = "done", cell = st, site = ""]] of Object.entries(rows)) {
    W.rows.set(id, { id, st, pass, site, status, cellOk: cell !== null, cellSt: cell, paidSig: null, lastPass: pass, lastSt: st });
  }
  for (const [key, holder] of Object.entries(records)) W.recs.set(key, { holder, passes: true, at: ++W.clock });
  for (const [id, [key, holder, passes = true]] of Object.entries(marks)) W.marks.set(id, { key, holder, passes, recheck: false });
  return {
    W, sim,
    decide: (/** @type {string} */ id) => decideBase(sim.snapshotFor(W), { id, st: W.rows.get(id).st, passes: W.rows.get(id).pass, site: sim.siteOf(W, W.rows.get(id)) }),
  };
}

function partStreetDecisions() {
  section("B4. The decision table (decideBase), the look after a claim (baseCheck), the sweep's look (sweepBase), the cell's words");
  const brief = (/** @type {any} */ d) => JSON.stringify({ kind: d.kind, how: d.how, writes: d.writes, keep: d.keep, mark: d.mark });
  const is = (/** @type {any} */ d, /** @type {any} */ want) => same({ kind: d.kind, how: d.how, writes: d.writes, keep: d.keep, mark: d.mark }, want);
  const words = { rule: /** @type {"n1"} */ ("n1"), company: "KrTest Street Bakery", city: "Springfield", state: "IL" };

  // The first row of a street, and a later row at the same street.
  const first = baseWorld({ 1: [SA, true, "running"] }, {}).decide("1");
  check("the first passing row at a street claims its record (K|a<street>) and is its company's own row",
    is(first, { kind: "own", how: "first", writes: [{ op: "claim", key: recAt(SA), holder: "1" }], keep: [recAt(SA)], mark: null }), brief(first));
  check("... its note names the street", streetNote(first, { ...words, street: "100 Main St" }) ===
    "This row is the company's own row: no earlier row of this client has the same name, city and state at this street (100 Main St).");
  const sameSt = baseWorld({ 1: [SA, true], 2: [SA, true, "running"] }, { [recAt(SA)]: "1" }).decide("2");
  check("a later row at the same street is its duplicate under that street's record, with no write",
    is(sameSt, { kind: "duplicate", how: "same", writes: [], keep: [], mark: { key: recAt(SA), holder: "1" } }), brief(sameSt));
  check("... 'at the same street', and no paid step", streetNote(sameSt, { ...words, street: "100 Main St, Suite 2" }) ===
    "Same company as row 1: the same name, city and state (KrTest Street Bakery, Springfield, IL) at the same street (100 Main St, Suite 2). This row makes no paid step; nothing on it is deleted.");
  const g35 = streetKey("7350 Commerce Blvd Ste. 410");
  const pair = baseWorld({ 1: [g35, true], 2: [g35, true, "running"] }, { [recAt(g35)]: "1" }).decide("2");
  check("G35's shape: two rows at one suite are one company (no split written: the owner kept it so)", pair.kind === "duplicate" && pair.mark?.holder === "1" && pair.writes.length === 0);

  // G1: a Clay row (no street) first, then a Maps row at a street. G3: the street first, then the row with no street.
  const g1 = baseWorld({ 1: ["", true], 2: [SA, true, "running"] }, { [KB]: "1" }).decide("2");
  check("G1's order (no street first): the street row is the duplicate of K's holder, which adopts the street; the one write is the add, nothing is paid",
    is(g1, { kind: "duplicate", how: "adopted", writes: [{ op: "add", key: recAt(SA), holder: "1" }], keep: [], mark: { key: recAt(SA), holder: "1" } }), brief(g1));
  check("... 'row 1 has no street, and the name is one company there, at this row's street'", streetNote(g1, { ...words, street: "100 Main St" }) ===
    "Same company as row 1: the same name, city and state (KrTest Street Bakery, Springfield, IL); row 1 has no street, and the name is one company there, at this row's street (100 Main St). This row makes no paid step; nothing on it is deleted.");
  const g3 = baseWorld({ 1: [SA, true], 2: ["", true, "running"] }, { [recAt(SA)]: "1" }).decide("2");
  check("G3's order (the street first): the row with no street adds K for the street's own row and is its duplicate under K",
    is(g3, { kind: "duplicate", how: "joined", writes: [{ op: "add", key: KB, holder: "1" }], keep: [], mark: { key: KB, holder: "1" } }), brief(g3));
  check("... 'this row has no street, and the name is one company there'", streetNote(g3, words) ===
    "Same company as row 1: the same name, city and state (KrTest Street Bakery, Springfield, IL); this row has no street, and the name is one company there. This row makes no paid step; nothing on it is deleted.");

  // G12: a pin with no street and two streets: three companies.
  const g12 = baseWorld({ 1: ["", true], 2: [SA, true], 3: [SB, true], 4: ["", false, "running"], 5: ["", true, "running"] },
    { [KB]: "1", [recAt(SA)]: "2", [recAt(SB)]: "3" });
  const g12own = ["1", "2", "3"].map((id) => { g12.W.rows.get(id).status = "running"; const d = g12.decide(id); g12.W.rows.get(id).status = "done"; return d; });
  check("G12's shape: with two live streets, the rows with no street are a company of their own; each own row keeps its record alone",
    g12own.every((d, i) => is(d, { kind: "own", how: "held", writes: [], keep: [[KB, recAt(SA), recAt(SB)][i]], mark: null })), g12own.map(brief).join(" "));
  const g12dup = g12.decide("5");
  check("... a row with no street is the duplicate of K's holder ('neither has a street'); one that fails too",
    is(g12dup, { kind: "duplicate", how: "same", writes: [], keep: [], mark: { key: KB, holder: "1" } }) && g12.decide("4").mark?.holder === "1" &&
      streetNote(g12dup, words).includes("(KrTest Street Bakery, Springfield, IL), and neither has a street."), brief(g12dup));
  check("... the own row with no street says the name is 2 companies there", streetNote(g12own[0], words) ===
    "This row is the company's own row: later rows of this client with the same name, city and state and no street are marked as its duplicates; the name is 2 companies there (at streets with no website of their own in common).");
  const g12first = baseWorld({ 2: [SA, true], 3: [SB, true], 5: ["", true, "running"] }, { [recAt(SA)]: "2", [recAt(SB)]: "3" }).decide("5");
  check("... with no K yet, the first passing row with no street claims it", is(g12first, { kind: "own", how: "first", writes: [{ op: "claim", key: KB, holder: "5" }], keep: [KB], mark: null }),
    brief(g12first));

  // G13 and G49: a row that fails at another street is free.
  const g13 = baseWorld({ 1: [SA, true], 2: [SB, false, "running"] }, { [recAt(SA)]: "1" }).decide("2");
  check("G13's and G49's shape: a row that fails at a street that is not live is free (never marked, never paid for)",
    is(g13, { kind: "free", how: "street_not_live", writes: [], keep: [], mark: null }), brief(g13));
  check("... its note", streetNote(g13, { ...words, street: "200 Oak Ave" }) ===
    "Not a duplicate: no row of this client that passes the client's rules has the same name, city and state at this street (200 Oak Ave) yet. This row doesn't pass them, so it is not the company's own row either.");

  // An alias, an adopter, and the splits when a second street becomes live.
  const alias = baseWorld({ 1: [SA, true, "running"], 2: ["", true] }, { [recAt(SA)]: "1", [KB]: "1" }, { 2: [KB, "1"] });
  check("an alias: a street's own row keeps K too while the name has one street there, and the row with no street stays its duplicate",
    is(alias.decide("1"), { kind: "own", how: "held", writes: [], keep: [KB, recAt(SA)].sort(), mark: null }) &&
      is(alias.decide("2"), { kind: "duplicate", how: "same", writes: [], keep: [], mark: { key: KB, holder: "1" } }));
  const adopter = baseWorld({ 1: ["", true, "running"], 2: [SA, true] }, { [KB]: "1", [recAt(SA)]: "1" }, { 2: [recAt(SA), "1"] });
  const adopterOwn = adopter.decide("1");
  check("an adopter: a row with no street holding K and the one street's record keeps both, and the street row stays its duplicate under the street",
    is(adopterOwn, { kind: "own", how: "held", writes: [], keep: [KB, recAt(SA)].sort(), mark: null }) &&
      is(adopter.decide("2"), { kind: "duplicate", how: "same", writes: [], keep: [], mark: { key: recAt(SA), holder: "1" } }) &&
      streetNote(adopterOwn, words) === "This row is the company's own row; it has no street, and the name has one street there.", brief(adopterOwn));
  const adopterSplit = baseWorld({ 1: ["", true, "running"], 2: [SA, true], 3: [SB, true] }, { [KB]: "1", [recAt(SA)]: "1", [recAt(SB)]: "3" }, { 2: [recAt(SA), "1"] }).decide("1");
  check("a split: once a second street is live, the adopter keeps K alone (SETTLE gives the street up and queues its rows)",
    is(adopterSplit, { kind: "own", how: "held", writes: [], keep: [KB], mark: null }), brief(adopterSplit));
  const aliasSplit = baseWorld({ 1: [SA, true, "running"], 2: ["", true], 3: [SB, true] }, { [recAt(SA)]: "1", [KB]: "1", [recAt(SB)]: "3" }, { 2: [KB, "1"] });
  const aliasOwn = aliasSplit.decide("1");
  aliasSplit.W.rows.get("1").status = "done";
  aliasSplit.W.rows.get("2").status = "running";
  const stale = aliasSplit.decide("2");
  check("... and a street's own row gives its alias K up; the next row with no street takes K from that stale alias and pays as the company with no street",
    is(aliasOwn, { kind: "own", how: "held", writes: [], keep: [recAt(SA)], mark: null }) &&
      is(stale, { kind: "own", how: "took_from_wrong", writes: [{ op: "cas", key: KB, from: "1", to: "2" }], keep: [KB], mark: null }) &&
      streetNote(stale, words) === "This row is now the company's own row: row 1, which held it, has a street; the name is 2 companies there (at streets with no website of their own in common).",
    `${brief(aliasOwn)} ${brief(stale)}`);

  // A merge: the second street went, and K's holder (no street) joins the one street's company.
  const merge = baseWorld({ 1: ["", true], 2: [SA, true], 3: ["", true, "running"] }, { [KB]: "1", [recAt(SA)]: "2" });
  const merged = merge.decide("3");
  check("a merge: one street is live again, so K moves to that street's own row, K's former holder is marked its duplicate and queued",
    is(merged, { kind: "duplicate", how: "merged", writes: [{ op: "cas", key: KB, from: "1", to: "2" }, { op: "markEarlier", row: "1", key: KB, holder: "2", passes: true }],
      keep: [], mark: { key: KB, holder: "2" } }) && same(merged.queueRows, ["1"]) && same(merged.queueKeys, [KB]), brief(merged));
  const mergeCheck = baseWorld({ 1: ["", true], 2: [SA, true, "running"] }, { [KB]: "1", [recAt(SA)]: "2" });
  const mc = baseCheck(mergeCheck.sim.snapshotFor(mergeCheck.W, "2"), { id: "2", st: SA, passes: true, mark: null });
  check("... baseCheck does the same merge on K's holder's behalf after a street row's claim (the row with no street queued, recheck_at if it runs)",
    mc.kind === "merge" && same(mc.writes, [{ op: "cas", key: KB, from: "1", to: "2" }, { op: "markEarlier", row: "1", key: KB, holder: "2", passes: true }]) &&
      same(mc.queueRows, ["1"]) && same(mc.queueKeys, [KB]) && mc.except === "1", JSON.stringify(mc));

  // The yield: a street row holding its street hands it to a worked row with no street that holds K.
  const yielded = baseWorld({ 1: ["", true], 2: [SA, true, "running"] }, { [KB]: "1", [recAt(SA)]: "2" }).decide("2");
  check("the yield: the claiming row never takes a company from a worked row; it hands its street to K's holder (no street) and is its duplicate",
    is(yielded, { kind: "duplicate", how: "yielded", writes: [{ op: "cas", key: recAt(SA), from: "2", to: "1" }], keep: [], mark: { key: recAt(SA), holder: "1" } }), brief(yielded));

  // A takeover from a holder in error goes to a worked K holder with no street before the claiming row.
  const handed = baseWorld({ 1: ["", true], 2: [SA, true, "error"], 3: [SA, true, "running"] }, { [KB]: "1", [recAt(SA)]: "2" }).decide("3");
  check("a takeover prefers a worked K holder with no street: the errored holder's street goes to it, and the claiming row is its duplicate",
    is(handed, { kind: "duplicate", how: "handed", writes: [{ op: "cas", key: recAt(SA), from: "2", to: "1" }, { op: "markEarlier", row: "2", key: recAt(SA), holder: "1", passes: true }],
      keep: [], mark: { key: recAt(SA), holder: "1" } }), brief(handed));
  const tookOver = baseWorld({ 2: [SA, true, "error"], 3: [SA, true, "running"] }, { [recAt(SA)]: "2" }).decide("3");
  check("... with none, the claiming row takes the street over and the errored row is marked its duplicate",
    is(tookOver, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "2", to: "3" }, { op: "markEarlier", row: "2", key: recAt(SA), holder: "3", passes: true }],
      keep: [recAt(SA)], mark: null }) && streetNote(tookOver, words) === "This row is now the company's own row: row 2 stopped with an error.", brief(tookOver));

  // moveK: K leaving a bad holder with no street takes its street records with it.
  const dropped = baseWorld({ 1: ["", true, "error"], 2: ["", true, "running"] }, { [KB]: "1", [recAt(SA)]: "1" }).decide("2");
  check("moveK: K taken from an errored holder with no street drops the street records it held, and their rows are queued",
    is(dropped, { kind: "own", how: "took_over", writes: [{ op: "cas", key: KB, from: "1", to: "2" }, { op: "drop", key: recAt(SA), holder: "1" },
      { op: "markEarlier", row: "1", key: KB, holder: "2", passes: true }], keep: [KB], mark: null }) && same(dropped.queueKeys, [recAt(SA), KB]), brief(dropped));

  // Unsure, then resolved: K's holder is being worked and holds K and a street.
  const unsure = baseWorld({ 1: [SA, true, "running", null], 3: [SB, true, "running"] }, { [KB]: "1", [recAt(SA)]: "1" });
  const u = unsure.decide("3");
  check("unsure: K's holder is being worked and could be at its street or at none, and the answers differ: this row is its duplicate for now and rechecks; it reserves its street's record for that row (the website refinement: the next row at its street is unsure too, never a new own row) and is marked under it",
    is(u, { kind: "duplicate", how: "unsure", writes: [{ op: "add", key: recAt(SB), holder: "1" }], keep: [], mark: { key: recAt(SB), holder: "1" } }) && u.recheckSelf === true && u.streets === null &&
      streetNote(u, words) === "Duplicate of row 1 for now: row 1 is being worked and its street can't be read; this row is checked again when that is done. This row makes no paid step; nothing on it is deleted.",
    brief(u));
  Object.assign(unsure.W.rows.get("1"), { status: "done", cellOk: true, cellSt: SA });
  const atStreet = unsure.decide("3");
  unsure.W.rows.get("1").cellSt = "";
  const noStreet = unsure.decide("3");
  check("... resolved once that row is done: at its street, this row's street is another company (it claims); with no street, its street is adopted",
    is(atStreet, { kind: "own", how: "first", writes: [{ op: "claim", key: recAt(SB), holder: "3" }], keep: [recAt(SB)], mark: null }) &&
      is(noStreet, { kind: "duplicate", how: "adopted", writes: [{ op: "add", key: recAt(SB), holder: "1" }], keep: [], mark: { key: recAt(SB), holder: "1" } }),
    `${brief(atStreet)} ${brief(noStreet)}`);

  // A holder deleted or in error.
  const goneOwn = baseWorld({ 2: [SA, true, "running"] }, { [recAt(SA)]: "1" }).decide("2");
  const goneFree = baseWorld({ 2: [SA, false, "running"], 3: [SA, true] }, { [recAt(SA)]: "1" }, { 3: [recAt(SA), "1"] }).decide("2");
  const errDup = baseWorld({ 1: [SA, true, "error"], 2: [SA, false, "running"] }, { [recAt(SA)]: "1" }).decide("2");
  check("a deleted holder: a passing row takes the street over (no mark for a deleted row); a failing one is free; a failing row is an errored holder's duplicate",
    is(goneOwn, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "1", to: "2" }], keep: [recAt(SA)], mark: null }) && goneOwn.from?.why === "gone" &&
      is(goneFree, { kind: "free", how: "holder_gone", writes: [], keep: [], mark: null }) &&
      is(errDup, { kind: "duplicate", how: "same", writes: [], keep: [], mark: { key: recAt(SA), holder: "1" } }), `${brief(goneOwn)} ${brief(goneFree)} ${brief(errDup)}`);

  // The C6 review's decision findings. A1: an adopter (a row with no street holding K and a street's record) parked in
  // error loses that street to a takeover while two streets are live. It keeps K (the company with no street), so it is
  // not marked: a mark under the street's record would keep that street live after the street's own rows are gone.
  const a1 = baseWorld({ 1: ["", true, "error"], 2: [SB, true], 3: [SA, true, "running"] }, { [KB]: "1", [recAt(SA)]: "1", [recAt(SB)]: "2" }, { 3: [recAt(SA), "1"] });
  const a1d = a1.decide("3");
  check("A1: a takeover from an adopter parked in error, two streets live: the street's record moves and the adopter, which keeps K, is not marked under it",
    is(a1d, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "1", to: "3" }], keep: [recAt(SA)], mark: null }), brief(a1d));
  a1.sim.claim(a1.W, "3");
  a1.W.rows.get("3").status = "gone";
  a1.W.rows.set("4", { id: "4", st: "", pass: true, status: "running", cellOk: false, cellSt: null, paidSig: null });
  const a1later = a1.decide("4");
  check("... so once that street's rows are deleted, a passing row with no street joins the one street left (no payment), where the stale mark made it pay as the company with no street",
    a1later.kind === "duplicate" && a1later.how === "merged" && a1later.streets === 1 && a1later.mark?.holder === "2" && a1later.writes.every((w) => w.op !== "claim"),
    brief(a1later));
  const a1alias = baseWorld({ 1: [SA, true, "error"], 3: [SA, true, "running"] }, { [KB]: "1", [recAt(SA)]: "1" }).decide("3");
  const a1moved = baseWorld({ 1: [SB, true, "error"], 2: [SB, true], 3: [SA, true, "running"] }, { [recAt(SA)]: "1", [recAt(SB)]: "2" }).decide("3");
  check("... a holder at the street it lost is still marked under that street's record (with K taken: the alias), and one now at another street is not marked at all",
    is(a1alias, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "1", to: "3" }, { op: "cas", key: KB, from: "1", to: "3" },
      { op: "markEarlier", row: "1", key: recAt(SA), holder: "3", passes: true }], keep: [KB, recAt(SA)], mark: null }) &&
      is(a1moved, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "1", to: "3" }], keep: [recAt(SA)], mark: null }),
    `${brief(a1alias)} ${brief(a1moved)}`);

  // B1: a street's own row that is unsure (K's holder is being worked) keeps its street's record, so its duplicates are
  // not queued to claim the record and pay again.
  const b1 = baseWorld({ 10: [SB, true, "running", null], 20: [SA, true, "running"], 21: [SA, true] }, { [KB]: "10", [recAt(SB)]: "10", [recAt(SA)]: "20" },
    { 21: [recAt(SA), "20"] });
  const b1d = b1.decide("20");
  check("B1: a street's own row deciding while K's holder is being worked (its street unknown) is that row's duplicate for now and rechecks, but keeps its own street's record",
    is(b1d, { kind: "duplicate", how: "unsure", writes: [], keep: [recAt(SA)], mark: { key: KB, holder: "10" } }) && b1d.recheckSelf === true, brief(b1d));
  b1.sim.claim(b1.W, "20");
  check("... so nothing of its company is given up: it still holds the record and its passing duplicate is not queued to take it",
    b1.W.recs.get(recAt(SA))?.holder === "20" && b1.W.rows.get("21").status === "done" && b1.W.marks.get("21")?.holder === "20",
    JSON.stringify({ recs: [...b1.W.recs], row21: b1.W.rows.get("21").status }));
  Object.assign(b1.W.rows.get("10"), { status: "done", cellOk: true, cellSt: SB });
  const b1after = b1.decide("20");
  check("... and once K's holder is done, it is its street's own row again (held, no write)",
    is(b1after, { kind: "own", how: "held", writes: [], keep: [recAt(SA)], mark: null }), brief(b1after));

  // B2: K's holder parked in error with its office cell not done (its office step failed: its claim never ran), holding
  // K and a street's record. It counts as a row with no street, so the base is never unsure about it.
  const b2 = baseWorld({ 10: [SA, true, "error", null], 21: [SA, true, "running"], 22: ["", true, "running"], 23: [SB, true, "running"] },
    { [KB]: "10", [recAt(SA)]: "10" }, { 21: [recAt(SA), "10"] });
  const b2same = b2.decide("21");
  const b2none = b2.decide("22");
  const b2other = b2.decide("23");
  check("B2: K's holder in error with its office cell not done: a passing row at its street takes the street and K over (marked under K, as a row with no street), where it was unsure every pass",
    is(b2same, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "10", to: "21" }, { op: "cas", key: KB, from: "10", to: "21" },
      { op: "markEarlier", row: "10", key: KB, holder: "21", passes: true }], keep: [KB, recAt(SA)], mark: null }), brief(b2same));
  check("... a passing row with no street takes the street's company over the same way, and a row at another street is its own company",
    is(b2none, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "10", to: "22" }, { op: "cas", key: KB, from: "10", to: "22" },
      { op: "markEarlier", row: "10", key: KB, holder: "22", passes: true }], keep: [KB, recAt(SA)], mark: null }) &&
      is(b2other, { kind: "own", how: "first", writes: [{ op: "claim", key: recAt(SB), holder: "23" }], keep: [recAt(SB)], mark: null }), `${brief(b2none)} ${brief(b2other)}`);
  const b2queued = baseWorld({ 10: [SA, true, "queued", null], 23: [SB, true, "running"] }, { [KB]: "10", [recAt(SA)]: "10" }).decide("23");
  check("... while that holder is only queued for a retry (not in error), a row whose decision hangs on its street is still unsure (reserving its street's record for it) and looks again after the retry",
    b2queued.how === "unsure" && b2queued.recheckSelf === true && same(b2queued.writes, [{ op: "add", key: recAt(SB), holder: "10" }]) && same(b2queued.keep, []), brief(b2queued));

  // The looks after a claim and in the sweep.
  const split = baseWorld({ 1: ["", true], 2: [SA, true], 3: [SB, true, "running"] }, { [KB]: "1", [recAt(SA)]: "1", [recAt(SB)]: "3" }, { 2: [recAt(SA), "1"] });
  const q = baseCheck(split.sim.snapshotFor(split.W, "3"), { id: "3", st: SB, passes: true, mark: null });
  check("baseCheck: a second street claimed, the adopter's own pass would split, so it and the rows under its records are queued",
    q.kind === "queue" && same(q.queueRows, ["1"]) && same(q.queueKeys, [KB, recAt(SA)]) && q.writes.length === 0, JSON.stringify(q));
  split.W.rows.get("1").status = "running";
  const qm = baseCheck(split.sim.snapshotFor(split.W, "3"), { id: "3", st: SB, passes: true, mark: null });
  check("... while it is being worked, only the rows under its records are queued", qm.kind === "marks" && same(qm.queueKeys, [KB, recAt(SA)]) && qm.queueRows.length === 0, JSON.stringify(qm));
  const swept = baseWorld({ 1: ["", true], 2: [SA, true, "gone"] }, { [KB]: "1", [recAt(SA)]: "1" }, { 2: [recAt(SA), "1"] });
  const sw = sweepBase(swept.sim.snapshotFor(swept.W, "1"));
  const kept = sweepBase(adopter.sim.snapshotFor(adopter.W, "1"));
  check("sweepBase: the street's only row deleted (no claim ran), the adopter would give the street up, so the sweep queues it; a settled base is left alone",
    same(sw.holders, ["1"]) && same(kept.holders, []), JSON.stringify([sw, kept]));

  // The website refinement (the owner's decision of 2026-12-18/19: "same name + town + website = one company, whatever the
  // street"): two live streets are one company when passing rows at them share a website of their own.
  const SC = "310elmst";
  const e1 = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "running", SB, WX] }, { [recAt(SA)]: "1" });
  const e1d = e1.decide("2");
  check("E1, one website at two streets: the second street's row adds its street's record for the company's own row and is its duplicate (adopted by the company); nothing is paid",
    is(e1d, { kind: "duplicate", how: "adopted_by_company", writes: [{ op: "add", key: recAt(SB), holder: "1" }], keep: [], mark: { key: recAt(SB), holder: "1" } }) &&
      e1d.site === WX && e1d.holderSt === SA && e1d.streets === 1, brief(e1d));
  check("... its note names the website and both streets", streetNote(e1d, { ...words, street: "200 Oak Ave" }) ===
    `Same company as row 1: the same name, city and state (KrTest Street Bakery, Springfield, IL) and the same website (${WX}); row 1 is at another street of this company, this row at 200 Oak Ave. This row makes no paid step; nothing on it is deleted.`);
  e1.sim.claim(e1.W, "2");
  const e1own = e1.decide("1");
  check("... the company's own row then holds both streets' records (held), and its note says so",
    is(e1own, { kind: "own", how: "held", writes: [], keep: [recAt(SA), recAt(SB)].sort(), mark: null }) &&
      streetNote(e1own, { ...words, street: "100 Main St" }) === "This row is the company's own row: rows of this client with the same name, city and state at its 2 streets (joined by the same website) are marked as its duplicates.",
    brief(e1own));
  const e3 = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "done", SB, WX], 3: [SB, true, "running", SB, ""] },
    { [recAt(SA)]: "1", [recAt(SB)]: "1" }, { 2: [recAt(SB), "1"] }).decide("3");
  check("E3: a row with no website at a joined street is that street's member, so the company's (the same street's record, its own row)",
    is(e3, { kind: "duplicate", how: "same", writes: [], keep: [], mark: { key: recAt(SB), holder: "1" } }), brief(e3));
  const e4 = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "done", SB, WZ], 3: [SB, true, "running", SB, WX] }, { [recAt(SA)]: "1", [recAt(SB)]: "2" }, { 9: [recAt(SB), "2"] });
  e4.W.rows.set("9", { id: "9", st: SB, pass: true, site: "", status: "done", cellOk: true, cellSt: SB, paidSig: null, lastPass: true, lastSt: SB });
  const e4d = e4.decide("3");
  check("E4, the glue arrives late: two own rows of one website's company merge on one (a done row first, then the lowest id), the other marked under its own street's record and its rows queued; nothing is paid",
    is(e4d, { kind: "duplicate", how: "merged", writes: [{ op: "cas", key: recAt(SB), from: "2", to: "1" }, { op: "markEarlier", row: "2", key: recAt(SB), holder: "1", passes: true }],
      keep: [], mark: { key: recAt(SB), holder: "1" } }) && same(e4d.queueKeys, [recAt(SB)]), brief(e4d));
  const e4b = baseWorld({ 1: [SA, true, "queued", SA, WX], 2: [SB, true, "done", SB, WZ], 3: [SB, true, "running", SB, WX] }, { [recAt(SA)]: "1", [recAt(SB)]: "2" }).decide("3");
  check("... a done own row is kept before a queued one of a lower id (it has paid): the queued one's record moves to it",
    is(e4b, { kind: "duplicate", how: "merged", writes: [{ op: "cas", key: recAt(SA), from: "1", to: "2" }, { op: "markEarlier", row: "1", key: recAt(SA), holder: "2", passes: true }],
      keep: [], mark: { key: recAt(SB), holder: "2" } }), brief(e4b));
  const yieldCo = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "running", SB, WX] }, { [recAt(SA)]: "1", [recAt(SB)]: "2" }).decide("2");
  check("the claiming row never takes a company from a good row: a street's own row whose website joins it to another own row's company hands its record over and is that row's duplicate",
    is(yieldCo, { kind: "duplicate", how: "yielded_to_company", writes: [{ op: "cas", key: recAt(SB), from: "2", to: "1" }], keep: [], mark: { key: recAt(SB), holder: "1" } }), brief(yieldCo));
  const kWith = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "done", SB, WZ], 4: ["", true, "done", "", ""], 3: [SB, true, "running", SB, WX] },
    { [recAt(SA)]: "1", [recAt(SB)]: "2", [KB]: "2" }, { 4: [KB, "2"] }).decide("3");
  check("... and with one company in the base, K (the alias) goes with the records of the row that loses them, so a street row never holds K without its own street",
    kWith.kind === "duplicate" && kWith.mark?.holder === "1" && kWith.writes.some((w) => w.op === "cas" && w.key === KB && w.from === "2" && w.to === "1") &&
      kWith.writes.some((w) => w.op === "markEarlier" && w.row === "2" && w.key === recAt(SB) && w.holder === "1"), brief(kWith));
  const split5 = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "done", SB, WZ], 3: [SB, true, "gone", SB, WX] },
    { [recAt(SA)]: "1", [recAt(SB)]: "1" }, { 2: [recAt(SB), "1"] });
  const sw5 = sweepBase(split5.sim.snapshotFor(split5.W));
  split5.W.rows.get("1").status = "running";
  const own5 = split5.decide("1");
  check("E5, the glue lost (the row whose website joined the streets deleted, no claim running): the sweep queues the company's own row, whose own pass keeps only its street (the other street's record given up, its rows queued to claim it)",
    same(sw5.holders, ["1"]) && is(own5, { kind: "own", how: "held", writes: [], keep: [recAt(SA)], mark: null }), `${JSON.stringify(sw5)} ${brief(own5)}`);
  const look5 = baseCheck(split5.sim.snapshotFor(split5.W), { id: "2", st: SB, passes: true, site: WZ, mark: { key: recAt(SB), holder: "1" } });
  split5.W.rows.get("1").status = "done";
  const look5b = baseCheck(split5.sim.snapshotFor(split5.W), { id: "2", st: SB, passes: true, site: WZ, mark: { key: recAt(SB), holder: "1" } });
  check("... the look after any claim of the base looks at every holder too (not K's alone): the company's own row queued with the rows under its records, or only those rows while it is worked",
    look5b.kind === "queue" && same(look5b.queueRows, ["1"]) && same(look5b.queueKeys, [recAt(SA), recAt(SB)].sort()) &&
      look5.kind === "marks" && same(look5.queueKeys, [recAt(SA), recAt(SB)].sort()) && look5.queueRows.length === 0, JSON.stringify([look5, look5b]));
  const sharedSite = siteKeyOf(`https://www.${dom("shared")}/branches`, LISTS);
  const e6 = baseWorld({ 1: [SA, true, "done", SA, sharedSite], 2: [SB, true, "running", SB, sharedSite] }, { [recAt(SA)]: "1" }).decide("2");
  check("E6: a shared website (a domain more than 3 names use, a social or directory page) never joins streets: each street its own company",
    sharedSite === "" && is(e6, { kind: "own", how: "first", writes: [{ op: "claim", key: recAt(SB), holder: "2" }], keep: [recAt(SB)], mark: null }), brief(e6));
  const S1B = `s1|${WX}|IL|springfield`;
  const s1w = streetSim(S1B);
  const s1W = s1w.newWorld();
  s1W.rows.set("1", { id: "1", st: SA, pass: true, site: WX, status: "done", cellOk: true, cellSt: SA, lastPass: true, lastSt: SA });
  s1W.rows.set("2", { id: "2", st: SB, pass: true, site: WX, status: "running", cellOk: true, cellSt: SB, lastPass: true, lastSt: SB });
  s1W.recs.set(`${S1B}|a${SA}`, { holder: "1", passes: true, at: 1 });
  const s1d0 = decideBase(s1w.snapshotFor(s1W), { id: "2", st: SB, passes: true, site: siteKeyOf(WX, { ...LISTS, shared: new Set() }) });
  check("E7: an s1 base (no name, keyed by its website) is never split by street: every row has the key's site, so its streets are one company",
    s1d0.kind === "duplicate" && s1d0.how === "adopted_by_company" && s1d0.mark?.holder === "1" && siteKeyOf(WX, { ...LISTS, shared: new Set() }) === WX, brief(s1d0));
  const e2 = baseWorld({ 1: [SA, true, "done", SA, WX], 2: [SB, true, "done", SB, WY], 3: ["", true, "running", "", WX] }, { [recAt(SA)]: "1", [recAt(SB)]: "2" }).decide("3");
  check("E2 (the owner's D6, variant a): a row with no street whose website is one of two companies' forms the company with no street, as option B (its website joins no street)",
    is(e2, { kind: "own", how: "first", writes: [{ op: "claim", key: KB, holder: "3" }], keep: [KB], mark: null }) && e2.streets === 2, brief(e2));
  const e8 = baseWorld({ 1: [SC, true, "running", null, WX], 3: [SB, true, "done", SB, WY], 6: [SA, true, "running", SA, WX], 7: [SA, true, "running", SA, ""] },
    { [KB]: "1", [recAt(SC)]: "1", [recAt(SB)]: "3" });
  const e8d = e8.decide("6");
  e8.sim.claim(e8.W, "6");
  const e8next = e8.decide("7");
  check("E8, the reservation: a row whose company hangs on a worked holder's street (at none, its street apart; at its street, joined to it by a website) is unsure: it adds its street's record for that holder and is marked under it; the next row at that street, with no website, is unsure too, never a new own row",
    is(e8d, { kind: "duplicate", how: "unsure", writes: [{ op: "add", key: recAt(SA), holder: "1" }], keep: [], mark: { key: recAt(SA), holder: "1" } }) &&
      e8next.how === "unsure" && e8next.kind === "duplicate" && e8next.mark?.holder === "1" && !e8next.writes.some((w) => w.op === "claim"), `${brief(e8d)} ${brief(e8next)}`);
  const bad1 = baseWorld({ 1: [SB, true, "error", SB, WY], 3: [SB, true, "done", SB, WZ], 2: [SA, true, "running", SA, WX] },
    { [KB]: "1", [recAt(SA)]: "1", [recAt(SB)]: "1" }, { 3: [recAt(SB), "1"] }).decide("2");
  check("gathering from a row in error: the company's record moves, the row keeps no other street record (dropped, its rows queued) and no K (two companies: K is the company with no street's), and keeps a mark under its own street's key, the record gone, so it is seen there once it is retried",
    is(bad1, { kind: "own", how: "took_over", writes: [{ op: "cas", key: recAt(SA), from: "1", to: "2" }, { op: "drop", key: KB, holder: "1" }, { op: "drop", key: recAt(SB), holder: "1" },
      { op: "markEarlier", row: "1", key: recAt(SB), holder: "2", passes: true }], keep: [recAt(SA)], mark: null }) && bad1.from?.row === "1" && bad1.from?.why === "error" &&
      same(bad1.queueKeys, [recAt(SA), KB, recAt(SB)]), brief(bad1));
  const orphan = { 1: [SA, true, "done", SA, WX], 2: [SB, true, "done", SB, WX], 3: [SB, true, "running", SB, ""] };
  const orphanLive = baseWorld(orphan, { [recAt(SA)]: "1" }, { 2: [recAt(SB), "9"] }).decide("3");
  orphan[2][2] = "error";
  const orphanParked = baseWorld(orphan, { [recAt(SA)]: "1" }, { 2: [recAt(SB), "9"] }).decide("3");
  check("a passing mark under a street key whose record was given up (its row queued to claim again) keeps that street live and joined by its website; a row parked in error does not",
    is(orphanLive, { kind: "duplicate", how: "adopted_by_company", writes: [{ op: "add", key: recAt(SB), holder: "1" }], keep: [], mark: { key: recAt(SB), holder: "1" } }) &&
      is(orphanParked, { kind: "own", how: "first", writes: [{ op: "claim", key: recAt(SB), holder: "3" }], keep: [recAt(SB)], mark: null }), `${brief(orphanLive)} ${brief(orphanParked)}`);
  const kLoss = baseWorld({ 1: [SA, true, "error", SA, ""], 2: [SB, true, "done", SB, ""], 5: ["", true, "running", "", ""] }, { [KB]: "1", [recAt(SA)]: "1", [recAt(SB)]: "2" }).decide("5");
  check("a row at a street that loses K is never marked under K (markLost): K's holder in error, at its street, two companies; its street's record dropped, it keeps a mark under that key",
    is(kLoss, { kind: "own", how: "took_over", writes: [{ op: "cas", key: KB, from: "1", to: "5" }, { op: "drop", key: recAt(SA), holder: "1" },
      { op: "markEarlier", row: "1", key: recAt(SA), holder: "5", passes: true }], keep: [KB], mark: null }), brief(kLoss));
  const two = baseWorld({ 1: [SC, true, "running", null, WX], 2: [SB, true, "running", null, WY], 3: [SA, true, "running", SA, WX] },
    { [KB]: "1", [recAt(SC)]: "1", [recAt(SB)]: "2", [homeKeyOf(KB, "400pineave")]: "2" });
  const twoD = two.decide("3");
  check("hypotheses over every holder whose street can't be read (two being worked: one holding K and a street record, one two street records; 4 in all): the decision hangs on K's holder, so the row is unsure, waiting on it",
    is(twoD, { kind: "duplicate", how: "unsure", writes: [{ op: "add", key: recAt(SA), holder: "1" }], keep: [], mark: { key: recAt(SA), holder: "1" } }) && twoD.recheckSelf === true,
    brief(twoD));
  const home = baseWorld({ 2: [SB, true, "running", null, WX], 3: [SA, true, "running", SA, ""] }, { [recAt(SA)]: "2", [recAt(SB)]: "2" }).decide("3");
  check("... with K's holder known, the row waits on the holder of its own street's record when that one's street can't be read (at this street: its duplicate; at the other, of another company: the record taken from it)",
    is(home, { kind: "duplicate", how: "unsure", writes: [], keep: [], mark: { key: recAt(SA), holder: "2" } }) && HYP_CAP === 64, brief(home));

  // The snapshot from the claim's read, and the s1 words.
  const snap = baseSnapshot(KB, [
    { key: KB, row_id: 11, passes: true, holder_gone: false, run_status: "done", office_status: "done", office_street: "100 Main Street, Suite 4", holder_domain: "https://www.KrTest-X.example/about" },
    { key: recAt(SB), row_id: "12", passes: true, holder_gone: false, run_status: "running", status: "done", office_street: "200 Oak Ave", holder_domain: "facebook.com/krtest" },
    { key: recAt(SA), row_id: 13, passes: false, holder_gone: true, run_status: null, office_status: null, office_street: null, holder_domain: WX },
    { key: homeKeyOf(KB, "1904sr528"), row_id: 16, passes: true, holder_gone: false, run_status: "waiting", office_status: "error", office_street: "1904 FL-528", holder_domain: null },
  ], [
    { key: recAt(SA), domain: WY, parked: false, rows: [14, 15] }, { key: recAt(SB), domain: dom("shared"), parked: true, rows: ["17"] },
  ], { state: "IL", lists: LISTS });
  check("baseSnapshot: a holder's street key only from a done office cell, a gone holder's status none; each holder's and marked row's website cleaned as the key's site is (a social page, a shared site, none: '')",
    same(snap.records.map((r) => [r.holder, r.holderSt, r.holderStatus, r.holderRunning, r.holderGone, r.passes, r.holderSite]),
      [["11", SA, "done", false, false, true, WX], ["12", SB, "running", true, false, true, ""], ["13", null, null, false, true, false, ""],
        ["16", null, "waiting", false, false, true, ""]]) &&
      same(snap.marks, [{ key: recAt(SA), site: WY, parked: false, rows: ["14", "15"] }, { key: recAt(SB), site: "", parked: true, rows: ["17"] }]),
    JSON.stringify(snap));
  const noLists = baseSnapshot(KB, [{ key: KB, row_id: 11, passes: true, holder_gone: false, run_status: "done", office_status: "done", office_street: "", holder_domain: WX }]);
  check("... and with no lists (not loaded) no website at all: nothing joins streets (the rule fails closed to a company a street)",
    noLists.records[0]?.holderSite === "" && same(noLists.marks, []), JSON.stringify(noLists));
  const s1d = { ...sameSt, mark: { key: "s1|x", holder: "9" } };
  check("the s1 words: no name, and the same website, city and state at the same street",
    streetNote(s1d, { rule: "s1", site: dom("street"), city: "Springfield", state: "IL", street: "100 Main St" }) ===
      `Same company as row 9: no name, and the same website, city and state (${dom("street")}, Springfield, IL) at the same street (100 Main St). This row makes no paid step; nothing on it is deleted.` &&
      markShort("n1", { st: SA, holderSt: SA, streets: 1 }) === "same name, city and state, at the same street" &&
      markShort("n1", { st: "", holderSt: "", streets: 2 }) === "same name, city and state; neither has a street");
  /** @type {Array<[() => unknown, RegExp]>} */
  const refusals = [
    [() => decideBase({ base: `${KB}|r5`, records: [] }, { id: "1", st: "", passes: true }), /is not a base \(an unsplit n1 or s1 key\)$/],
    [() => decideBase({ base: KB, records: [{ key: `${KB}|r5`, holder: "2" }] }, { id: "1", st: "", passes: true }), /\|r5" is not a record of the base n1\|/],
    [() => decideBase({ base: KB, records: [] }, { id: "0", st: "", passes: true }), /^the street rule's decision needs a saved row's id$/],
    [() => planBase([{ id: 1, key: `ns1|x|${dom("x")}`, st: "", passes: true, status: "done" }]), /^"ns1\|x\|.*" is not a base \(an unsplit n1 or s1 key\)$/],
  ];
  const refusedWith = refusals.map(([f, want]) => {
    try {
      f();
      return "not refused";
    } catch (e) {
      return e instanceof TypeError && want.test(e.message) ? "ok" : `${e instanceof TypeError ? "TypeError" : "other"}: ${e.message}`;
    }
  });
  check("a split or ns1 key is no base, a split key is no record of a base, an unsaved row (id 0) is never decided: each refused with its own TypeError",
    refusedWith.every((x) => x === "ok"), JSON.stringify(refusedWith));
}

function partStreetRuns() {
  section("B5. Random interleaved passes (the model of record's property test, ported: option B with the website refinement): no duplicate pays, every base settles into the rule, marks name their holder, claims bounded");
  const streets = ["", SA, SB, "310elmst"];
  /**
   * One setting over many seeds (the model's run.mjs, the same random stream): whether each scenario ended in the rule
   * (outside: never settling counts too), whether a row paid while a worked row of its company held that company's record
   * (pays), runs where a street paid twice (a row paying at a street where another row already paid, still passes there,
   * never moved and never went into error: second, of them through the yield alone secondYield; a company of
   * two or more streets can pay at each of its streets, so this no longer measures a company paying twice: counted, not
   * a failure), merges by the look after a claim, and base looks after a claim that changed nothing (quiet).
   * @param {any} mode  streetSim's options
   * @param {number} seeds
   * @param {{ events: number, pErr: number, pPass: number, pOfficeErr?: number, pNs1?: number, pSiteChange?: number, pShare?: number }} opts
   */
  const runMany = (mode, seeds, opts) => {
    const sim = streetSim(KB, mode);
    const t = Date.now();
    const out = { outside: 0, pays: 0, second: 0, secondYield: 0, maxClaims: 0, maxRounds: 0, merges: 0, quiet: 0, payments: 0, examples: /** @type {any[]} */ ([]), secs: "" };
    for (let seed = 1; seed <= seeds; seed++) {
      try {
        const res = sim.runSeed(seed, opts, streets);
        out.maxClaims = Math.max(out.maxClaims, res.W.claims);
        out.maxRounds = Math.max(out.maxRounds, res.rounds);
        out.merges += res.W.merges;
        out.quiet += res.W.quiet;
        out.payments += res.W.pays.length;
        if (res.W.viol.length) out.pays++;
        if (res.bad.length) out.outside++;
        if (res.W.secondSt.length) {
          out.second++;
          if (res.W.secondSt.every((x) => x.yielded)) out.secondYield++;
        }
        if ((res.bad.length || res.W.viol.length) && out.examples.length < 2) out.examples.push({ seed, bad: res.bad.slice(0, 2), viol: res.W.viol.slice(0, 2) });
      } catch (e) {
        out.outside++;
        if (out.examples.length < 2) out.examples.push({ seed, error: String(/** @type {any} */ (e).message) });
      }
    }
    out.secs = ((Date.now() - t) / 1000).toFixed(1);
    return out;
  };
  /** @type {Array<[string, number, { events: number, pErr: number, pPass: number, pOfficeErr?: number, pNs1?: number, pSiteChange?: number, pShare?: number }]>} */
  const runs = [
    ["12 events", 20_000, { events: 12, pErr: 0.15, pPass: 0.8 }],
    ["30 events", 20_000, { events: 30, pErr: 0.15, pPass: 0.8 }],
    ["30 events, 30% of the paid steps error", 20_000, { events: 30, pErr: 0.3, pPass: 0.8 }],
    ["40 events, 30% of the paid steps error, a quarter of the rows fail", 20_000, { events: 40, pErr: 0.3, pPass: 0.75 }],
    ["a tenth of the claims find the office step failed (a holder parked with its office cell not done reads as a row with no street: B2)", 20_000,
      { events: 12, pErr: 0.15, pPass: 0.8, pOfficeErr: 0.1 }],
    ["30 events, 30% of the paid steps error, a fifth of the office steps fail", 20_000, { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.2 }],
    ["a fifth of the new rows have no city or state (rule 4: joined by name and website, marked under a record of the base; the read leaves their marks out)",
      20_000, { events: 30, pErr: 0.15, pPass: 0.8, pNs1: 0.2 }],
    ["rows with no city or state and failed office steps together (the re-review's NF1 rules)", 20_000, { events: 30, pErr: 0.15, pPass: 0.8, pOfficeErr: 0.1, pNs1: 0.2 }],
    ["harsher: 30% of the paid steps error, 30% of the claims find the office step failed, 30% of the new rows have no city or state", 20_000,
      { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.3, pNs1: 0.3 }],
    ["input websites changed (as hand SQL could: 30% of the changes)", 20_000, { events: 12, pErr: 0.15, pPass: 0.8, pSiteChange: 0.3 }],
    ["websites changed, and a website becoming shared (the daily refresh: no row queued; the sweep's look splits the companies it joined)", 20_000,
      { events: 30, pErr: 0.15, pPass: 0.8, pSiteChange: 0.3, pShare: 0.05 }],
    ["all of it: paid steps and office steps failing, rows with no city or state, websites changed and made shared", 20_000,
      { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.2, pNs1: 0.2, pSiteChange: 0.3, pShare: 0.05 }],
    ["all of it, 40 events", 20_000, { events: 40, pErr: 0.3, pPass: 0.75, pOfficeErr: 0.2, pNs1: 0.3, pSiteChange: 0.3, pShare: 0.05 }],
  ];
  for (const [what, seeds, opts] of runs) {
    const r = runMany({}, seeds, opts);
    check(`${what}: ${seeds.toLocaleString("en-US")} scenarios of up to ${opts.events} events (rows added, changed, deleted, retried; websites "", x and y; stale office cells; the sweep), each ending in the rule with no duplicate paying (${r.secs}s; most claims ${r.maxClaims}, most sweep rounds ${r.maxRounds}, ${r.merges} merges by the look after a claim, ${r.quiet} looks after a claim that changed nothing queueing no marks; ${r.second} with a street paid twice, ${r.secondYield} of them through the yield alone)`,
      r.outside === 0 && r.pays === 0 && r.maxClaims <= 150 && r.merges > 0 && r.quiet > 0, JSON.stringify({ outside: r.outside, pays: r.pays, maxClaims: r.maxClaims, examples: r.examples }));
  }
  const noSites = runMany({ sites: [""] }, 20_000, { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.2, pNs1: 0.2 });
  const withSites = runMany({}, 5_000, { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.2, pNs1: 0.2 });
  const noSites5 = runMany({ sites: [""] }, 5_000, { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.2, pNs1: 0.2 });
  check(`with no websites at all the rule is option B's (the random stream is option B's model's): 20,000 scenarios in the rule, no duplicate paying, a street paid twice only through the yield (${noSites.second}); and websites take payments down (5,000 scenarios: ${withSites.payments} payments with websites, ${noSites5.payments} with none)`,
    noSites.outside === 0 && noSites.pays === 0 && noSites.second === noSites.secondYield && withSites.payments < noSites5.payments,
    JSON.stringify({ noSites: { outside: noSites.outside, pays: noSites.pays, second: noSites.second, yielded: noSites.secondYield }, withSites: withSites.payments, noSites5: noSites5.payments }));
  const strict = runMany({ strict: true }, 20_000, { events: 30, pErr: 0.3, pPass: 0.8 });
  check(`option B's stricter count (every row as of its last claim, the read or not) with no office step failing: no duplicate paying either (${strict.secs}s)`,
    strict.outside === 0 && strict.pays === 0, JSON.stringify({ outside: strict.outside, pays: strict.pays, examples: strict.examples }));
  // Each of the website refinement's mechanisms is needed (the model's ablations, as transformations of the code's answers).
  const harsh = { events: 30, pErr: 0.3, pPass: 0.8, pOfficeErr: 0.2, pNs1: 0.2 };
  const orphans = runMany({ readOrphans: false }, 5_000, harsh);
  const reserve = runMany({ reserve: false }, 5_000, harsh);
  const orphanMark = runMany({ orphanMark: false }, 20_000, { events: 40, pErr: 0.3, pPass: 0.75 });
  const kOnly = runMany({ checkKOnly: true }, 5_000, harsh);
  check(`... and why each mechanism is there, each taken out: the read of marks under a key whose record was given up (${orphans.pays} of 5,000 scenarios with a duplicate paying), ` +
    `the unsure row's reservation (${reserve.pays} of 5,000), the mark a row stripped of its own street's record keeps (${orphanMark.pays} of 20,000 of up to 40 events), ` +
    `the look at every holder after a claim and in the sweep, not K's alone (${kOnly.outside} of 5,000 ending outside the rule)`,
    orphans.pays > 0 && reserve.pays > 0 && orphanMark.pays > 0 && kOnly.outside > 0,
    JSON.stringify({ orphans: orphans.pays, reserve: reserve.pays, orphanMark: orphanMark.pays, kOnly: kOnly.outside }));

  section("B6. The backfill's plan is a fixed point of the decision (planBase, checkPlan), with websites, with and without records as they are");
  let plans = 0;
  let mismatched = 0;
  let keptHolders = 0;
  let joined = 0;
  const firstBad = [];
  const webs = ["", WX, WY];
  for (let seed = 1; seed <= 30_000; seed++) {
    const rng = mulberry32(seed);
    const n = 1 + Math.floor(rng() * 9);
    const rows = [];
    for (let i = 1; i <= n; i++) {
      const st = streets[Math.floor(rng() * 4)];
      rows.push({ id: String(i), key: KB, st, website: webs[Math.floor(rng() * 3)], passes: rng() < 0.75, status: rng() < 0.1 ? "error" : rng() < 0.2 ? "queued" : "done",
        listed: rng() < 0.5 });
    }
    /** @type {Map<string, { row_id: string, passes: boolean }>} */
    const had = new Map();
    for (const st of streets) if (rng() < 0.5) had.set(homeKeyOf(KB, st), { row_id: String(1 + Math.floor(rng() * (n + 1))), passes: rng() < 0.9 });
    for (const records of [null, had]) {
      const plan = planBase(rows, records);
      const bad = checkPlan(rows, plan);
      plans++;
      if (bad.length) {
        mismatched++;
        if (firstBad.length < 2) firstBad.push({ seed, rows, bad: bad[0] });
      }
      joined += plan.companies.filter((c) => c.streets.length >= 2).length;
      if (records) keptHolders += plan.companies.filter((c) => c.keys.some((k) => had.get(k)?.row_id === c.own)).length;
    }
  }
  check(`planBase on 30,000 random bases (1 to 9 rows; streets "", a, b and c; websites "", x and y; a tenth in error, a fifth queued; twice: from scratch, and with records as they are): decideBase changes nothing on any planned row (${joined} companies of two or more streets joined by a website; ${keptHolders} companies keep one of their holders)`,
    plans === 60_000 && mismatched === 0 && keptHolders > 1000 && joined > 1000, JSON.stringify({ mismatched, firstBad }));
  const wrong = planBase([{ id: "1", key: KB, st: SA, passes: true, status: "done" }, { id: "2", key: KB, st: SA, passes: true, status: "done" }]);
  wrong.marks.set("2", { key: KB, holder: "1", passes: true });
  check("... and the self-check catches a plan that is not one (a street row marked under K)", checkPlan([{ id: "1", key: KB, st: SA, passes: true, status: "done" },
    { id: "2", key: KB, st: SA, passes: true, status: "done" }], wrong).map((x) => x.id).join() === "2");
  const order = planBase([{ id: "9", key: KB, st: SA, passes: true, status: "error", listed: true }, { id: "10", key: KB, st: "", passes: true, status: "done", listed: false },
    { id: "11", key: KB, st: SA, passes: true, status: "done", listed: true }, { id: "12", key: KB, st: SB, passes: false, status: "done" }]);
  check("the own row: not in error, then done, then listed, then the lowest id (by number: 9 < 10); a row failing at a street with no passing row is free",
    same(order.companies, [{ key: recAt(SA), street: SA, streets: [SA], sites: [], own: "11", members: ["9", "11", "10"], keys: [recAt(SA), KB] }]) && same(order.free, ["12"]) &&
      same([...order.marks], [["9", { key: recAt(SA), holder: "11", passes: true }], ["10", { key: KB, holder: "11", passes: true }]]), JSON.stringify(order));
  const waitingFirst = ["waiting", "queued", "running"].map((status) => planBase([{ id: "100", key: KB, st: SA, passes: true, status, listed: true },
    { id: "200", key: KB, st: SA, passes: true, status: "done", listed: false }]));
  check("... a done row before a waiting, queued or running one of a lower id, even listed (its waiting paid steps would run as the own row; as a duplicate they are skipped)",
    waitingFirst.every((pl) => pl.companies[0]?.own === "200" && same([...pl.marks], [["100", { key: recAt(SA), holder: "200", passes: true }]]) && checkPlan(
      [{ id: "100", key: KB, st: SA, passes: true, status: "waiting" }, { id: "200", key: KB, st: SA, passes: true, status: "done" }], pl).length === 0),
    JSON.stringify(waitingFirst.map((pl) => pl.companies)));
  const keep = planBase([{ id: "3", key: KB, st: "", passes: true, status: "done" }, { id: "4", key: KB, st: SA, passes: true, status: "done", listed: true }],
    new Map([[KB, { row_id: "3", passes: true }], ["n1|other|IL|x", { row_id: "4", passes: true }]]));
  check("an existing holder still fit keeps its company (one of its records' holders: here K's, with no street)",
    keep.companies[0]?.own === "3" && same(keep.companies[0]?.keys, [recAt(SA), KB]), JSON.stringify(keep.companies));
  const chain = planBase([{ id: "1", key: KB, st: SA, website: WX, passes: true, status: "done" }, { id: "2", key: KB, st: SB, website: WX, passes: true, status: "done" },
    { id: "3", key: KB, st: SB, website: "", passes: true, status: "done" }, { id: "4", key: KB, st: SC0, website: WY, passes: true, status: "done" },
    { id: "5", key: KB, st: "", website: WX, passes: true, status: "done" }],
  new Map([[recAt(SB), { row_id: "2", passes: true }], [recAt(SA), { row_id: "1", passes: true }]]));
  check("the website refinement: streets whose passing rows share a website are one company, its own row holding each street's record (the first by the order among the records' holders: done, then the lowest id); a street with no website in common is apart; the row with no street, beside two companies, is the company with no street",
    same(chain.companies.map((c) => [c.key, c.own, c.streets, c.sites, c.members, c.keys]), [
      [recAt(SA), "1", [SA, SB], [WX], ["1", "2", "3"], [recAt(SA), recAt(SB)]], [recAt(SC0), "4", [SC0], [WY], ["4"], [recAt(SC0)]], [KB, "5", [], [], ["5"], [KB]],
    ]) && same([...chain.marks], [["2", { key: recAt(SB), holder: "1", passes: true }], ["3", { key: recAt(SB), holder: "1", passes: true }]]) &&
      checkPlan([{ id: "1", key: KB, st: SA, website: WX, passes: true, status: "done" }, { id: "2", key: KB, st: SB, website: WX, passes: true, status: "done" },
        { id: "3", key: KB, st: SB, website: "", passes: true, status: "done" }, { id: "4", key: KB, st: SC0, website: WY, passes: true, status: "done" },
        { id: "5", key: KB, st: "", website: WX, passes: true, status: "done" }], chain).length === 0,
    JSON.stringify(chain.companies));
}

/**
 * The review sample's shapes, made up (the 50 groups of 2026-12-18: names, streets, websites and row ids all
 * invented, each group's structure kept; a group whose rows' pages differ only in their path, as G19's, G30's and
 * G35's do, has one website). [group, verdict ("yes", "all different", or "" with a reviewer's "no" on a
 * row), state, rows]; a row: [made-up id (in the group's id order), source (M Maps, A AI Ark, C Clay), passes, listed,
 * office street ("" none; null: no city or state, joined by name and website), website ("" none), "no"].
 * @type {Array<[number, string, string, Array<[number, string, number, number, string | null, string, string?]>]>}
 */
const SAMPLE_SHAPES = [
  [1, "yes", "OH", [[101, "C", 1, 1, "", "w1"], [102, "M", 1, 1, "482 S Maple St Ste 310", "w2"]]],
  [2, "", "OH", [[201, "M", 1, 1, "915 Juniper Ave", "w1"], [202, "M", 1, 1, "1288 Larkspur Rd", "w2", "no"]]],
  [3, "yes", "OH", [[301, "A", 1, 1, "860 N. Elm Street", "w1"], [302, "C", 1, 1, "", "w2"]]],
  [4, "yes", "MI", [[401, "A", 1, 1, "15200 West Ridge Drive", "w1"], [402, "C", 1, 1, "", "w2"]]],
  [5, "all different", "PA", [[501, "M", 1, 1, "2700 E. Wexford Road", "w1"], [502, "M", 1, 1, "3150 Orchard Ln", "w2"], [503, "M", 1, 1, "77 Quarry Rd", "w3"]]],
  [6, "yes", "MI", [[602, "C", 1, 1, "", "w1"], [601, "A", 1, 0, "", "w2"]]],
  [7, "yes", "OH", [[701, "C", 1, 0, "", "w1"], [702, "M", 1, 0, "317 E Garden St 2nd floor", "w2"]]],
  [8, "yes", "OH", [[801, "C", 1, 1, "", "w1"], [802, "M", 1, 1, "236 Tamarack Dr", "w2"]]],
  [9, "yes", "OH", [[901, "M", 1, 0, "428 N 7th St", "w1"], [902, "M", 1, 0, "2950 Linwood Square Pl", "w2"], [903, "M", 1, 0, "612 Kessler Ave", "w2"],
    [904, "M", 1, 0, "507 Rowan St", "w2"]]],
  [10, "yes", "CA", [[1001, "C", 1, 1, "", "w1"], [1002, "M", 1, 1, "5480 Glenhaven Blvd", "w2"]]],
  [11, "all different", "TX", [[1101, "M", 1, 0, "1840 Cypress Ave", ""], [1102, "M", 1, 0, "2210 Birchwood Dr", ""]]],
  [12, "all different", "FL", [[1201, "M", 1, 0, "", ""], [1202, "M", 1, 0, "13800 Fenwick Rd", ""], [1203, "M", 1, 0, "11950 S Lakeview Blvd", "w1"]]],
  [13, "all different", "FL", [[1301, "M", 1, 0, "3600 US-9 #142", ""], [1302, "M", 0, 0, "5200 W Crown St", ""]]],
  [14, "all different", "GA", [[1401, "M", 1, 0, "640 Alder Way", "w1"], [1402, "M", 1, 0, "1130 Poplar St", ""]]],
  [15, "all different", "NC", [[1501, "M", 1, 0, "210 Bramble Ln", ""], [1502, "M", 1, 0, "455 Cedar Crest Rd", ""], [1503, "M", 1, 0, "1820 Old Mill Rd", ""],
    [1504, "M", 1, 0, "77 Harbor View Dr", "w1"], [1505, "M", 1, 0, "3021 Granite Pkwy", ""]]],
  [16, "all different", "WA", [[1601, "M", 1, 0, "101 Maple Ave", "w1"], [1602, "M", 1, 0, "2245 Commerce St", "w1"], [1603, "M", 1, 0, "915 Lakeshore Dr", "w1"],
    [1604, "M", 1, 0, "3370 Westfield Blvd", "w1"], [1605, "M", 1, 0, "48 Station Sq", "w1"], [1606, "M", 1, 0, "1560 Ridgeline Rd", "w1"]]],
  [17, "yes", "CA", [[1701, "M", 1, 1, "1520 Cobalt St", "w1"], [1702, "M", 1, 0, "1984 E Sterling Ave", "w1"], [1703, "M", 0, 0, null, "w1"]]],
  [18, "all different", "AZ", [[1801, "M", 1, 0, "100 Pine St", "w1"], [1802, "M", 1, 0, "220 Spruce Ave", "w1"], [1803, "M", 1, 0, "340 Willow Rd", "w1"],
    [1804, "M", 1, 0, "460 Aspen Ct", "w1"]]],
  [19, "all different", "NJ", [[1901, "M", 1, 0, "Oak Ave & Linden Ave, 1406 Oak Ave", "w1"], [1902, "M", 1, 0, "973 Riverside Ave", "w1"]]],
  [20, "all different", "CO", [[2001, "M", 1, 1, "88 Canal St", "w1"], [2002, "M", 1, 0, "1740 Market St", "w1"], [2003, "M", 1, 0, "2615 Bayview Ave", "w1"]]],
  [21, "yes", "TN", [[2102, "M", 1, 0, "402 Sycamore Ln", "w1"], [2101, "M", 0, 0, null, "w1"]]],
  [22, "yes", "KY", [[2202, "M", 1, 0, "1190 Hawthorne Rd", "w1"], [2201, "M", 0, 0, null, "w1"]]],
  [23, "yes", "IN", [[2301, "M", 1, 1, "530 Magnolia Blvd", "w1"], [2302, "M", 0, 0, null, "w1"]]],
  [24, "yes", "WI", [[2402, "M", 1, 0, "2860 Dogwood Dr", "w1"], [2401, "M", 0, 0, null, "w1"]]],
  [25, "yes", "NJ", [[2501, "M", 1, 0, "HARBORVIEW PROFESSIONAL BUILDING, 318 Kestrel Ave #6", "w1"], [2502, "M", 0, 0, null, "w1"]]],
  [26, "yes", "MN", [[2601, "C", 1, 1, "", "w1"], [2602, "M", 1, 0, "745 Thornbury Rd", "w1"]]],
  [27, "yes", "MO", [[2701, "C", 1, 1, "", "w1"], [2702, "A", 1, 0, "1660 Meridian Way", "w1"]]],
  [28, "yes", "IA", [[2801, "C", 1, 1, "", "w1"], [2802, "M", 1, 0, "590 Fairmont Ave", "w1"]]],
  [29, "yes", "KS", [[2901, "C", 1, 1, "", "w1"], [2902, "M", 1, 0, "3400 Brookside Pkwy", "w1"]]],
  [30, "yes", "SC", [[3001, "M", 1, 0, "100 Heron Pointe Blvd", "w1"], [3002, "M", 1, 0, "25 Egret Ct", "w1"]]],
  [31, "yes", "PA", [[3102, "M", 1, 1, "2480 Mercer St", ""], [3101, "M", 1, 0, "1735 Halsted Rd", ""]]],
  [32, "yes", "NV", [[3201, "M", 1, 1, "1771 Juniper St", "w1"], [3202, "M", 1, 0, "1763 Juniper St", "w1"]]],
  [33, "all different", "OR", [[3301, "M", 1, 0, "4410 Lakeridge Dr", "w1"], [3302, "M", 1, 0, "5025 Sunset Blvd", "w1"]]],
  [34, "yes", "OH", [[3401, "M", 1, 1, "1765 Northwest Lark Blvd", ""], [3402, "M", 1, 1, "1620 N Polaris Ave", "w1"]]],
  [35, "", "MD", [[3501, "M", 1, 0, "7350 Commerce Blvd Ste. 410", "w1"], [3502, "M", 1, 0, "7350 Commerce Blvd Ste. 410", "w1", "no"]]],
  [36, "yes", "CA", [[3602, "C", 1, 1, "", "w1"], [3601, "C", 1, 0, "", "w1"]]],
  [37, "yes", "FL", [[3701, "M", 1, 1, "1550 Pelican Way", ""], [3702, "M", 1, 0, "1550 Pelican Way", ""]]],
  [38, "yes", "VA", [[3801, "C", 1, 1, "", "w1"], [3802, "C", 1, 0, "", "w1"]]],
  [39, "all different", "UT", [[3901, "M", 1, 0, "390 Hillcrest Ave", "w1"], [3902, "M", 1, 0, "1275 Valley View Rd", "w1"], [3903, "M", 1, 0, "2040 Summit St", "w1"]]],
  [40, "yes", "AL", [[4001, "M", 1, 0, "", "w1"], [4002, "M", 1, 0, "", "w2"], [4003, "M", 1, 0, "", "w3"]]],
  [41, "yes", "MS", [[4101, "M", 1, 0, "", "w1"], [4102, "M", 1, 0, "", ""], [4103, "M", 1, 0, "", ""]]],
  [42, "yes", "LA", [[4201, "M", 1, 0, "905 Garnet St", ""], [4202, "M", 1, 0, "905 Garnet St", ""], [4203, "M", 1, 0, "905 Garnet St", ""]]],
  [43, "all different", "CA", [[4301, "M", 1, 1, "418 W Lantern St Suite 1100", "w1"], [4302, "M", 1, 0, "560 D St Unit 300", "w1"], [4303, "M", 1, 0, "2640 Harbor St", "w1"],
    [4304, "M", 1, 0, "530 F St Unit 1200", "w1"], [4305, "M", 1, 0, "3870 Fenwick St Suite 200", "w1"], [4306, "M", 1, 0, "2222 Fifth Ave", "w1"],
    [4307, "M", 1, 0, "7710 Quarry Center Dr #500", "w1"], [4308, "M", 1, 0, "1340 College Ave #200", "w1"]]],
  [44, "yes", "OH", [4401, 4402, 4403, 4404, 4405, 4406, 4407, 4408].map((id) => /** @type {[number, string, number, number, string, string]} */ ([id, "M", 1, 0, "Harbor Gallery, 2741 Wexley River Rd", ""]))],
  [45, "all different", "NM", [[4501, "M", 1, 0, "120 Birch St", "w1"], [4502, "M", 1, 0, "245 Elmwood Ave", "w1"], [4503, "M", 1, 0, "389 Chestnut Rd", "w1"],
    [4504, "M", 1, 0, "4410 Ironwood Dr", "w1"], [4505, "M", 1, 0, "5620 Redbud Ln", "w1"], [4506, "M", 1, 0, "6730 Hemlock Way", "w1"]]],
  [46, "all different", "FL", [[4601, "M", 1, 1, "7605 S Fairbanks Rd", "w1"], [4602, "M", 1, 0, "415 S Lemon Ave", "w1"], [4603, "M", 1, 0, "5577 Ocean Harbor Dr", "w1"],
    [4604, "M", 1, 0, "8600 Commerce Dr", "w1"], [4605, "M", 1, 0, "8740 Commerce Dr", "w1"], [4606, "M", 1, 0, "1300 Westbrook Wy", "w1"]]],
  [47, "yes", "OK", [[4701, "C", 1, 1, "", "w1"], [4702, "M", 1, 0, "2215 Larch St", "w1"]]],
  [48, "yes", "NE", [[4801, "C", 1, 1, "", "w1"], [4802, "M", 1, 0, "3080 Quail Run Rd", "w2"]]],
  [49, "all different", "AR", [[4901, "M", 1, 1, "6815 Medical Center Dr", "w1"], [4902, "M", 0, 0, "6120 Clinic Rd", "w1"]]],
  [50, "yes", "SD", [[5002, "M", 1, 1, "1480 Sandpiper Ln", "w1"], [5001, "M", 0, 0, null, "w1"]]],
];

function partStreetSample() {
  section("B7. The review sample's shapes (made up, with made-up websites): 37 of 50 as the rule decides them, the 13 differences pinned, each group replayed through the live claim's decision (decideBase, baseCheck and sweepBase) in the model's simulator");
  const out = { agree: 0, differ: /** @type {number[]} */ ([]), one: [0, 0], two: [0, 0], optionB: 0, old: 0, owns: 0, ownsB: 0, marks: 0, frees: 0, folded: 0, replays: 0, replayed: 0, violations: 0 };
  /** @type {Record<string, [number, number]>} */
  const bySrc = { M: [0, 0], A: [0, 0], C: [0, 0] };
  /** @type {Record<number, string>} */
  const desc = {};
  for (const [g, verdict, state, rows] of SAMPLE_SHAPES) {
    const base = `n1|krtestsample${g}|${state}|springfield`;
    const R = rows.map(([id, src, pass, listed, street, site, no]) => ({ id: String(id), src, pass: pass === 1, listed: listed === 1, ns1: street === null,
      st: street === null ? null : streetKey(street, { state }), raw: street ?? "", site: site ? `krtest-g${g}-${site}.example` : "", no: no === "no" }));
    for (const r of R) {
      bySrc[r.src][1]++;
      if (r.raw) bySrc[r.src][0]++;
    }
    const placed = R.filter((r) => !r.ns1);
    /** @type {Map<string, Set<string>>} */
    const texts = new Map();
    for (const r of placed) if (r.st) texts.set(r.st, new Set([...(texts.get(r.st) ?? []), r.raw]));
    out.folded += [...texts.values()].filter((t) => t.size > 1).length;
    const planOf = (/** @type {boolean} */ web) =>
      planBase(placed.map((r) => ({ id: r.id, key: base, st: /** @type {string} */ (r.st), website: web ? r.site : "", passes: r.pass, status: "done", listed: r.listed })));
    const plan = planOf(true);
    const judged = new Map(R.map((r) => [r.id, verdict === "all different" || r.no ? `x${r.id}` : "one"]));
    const canon = (/** @type {Map<string, string>} */ m) => {
      const lab = new Map();
      return R.map((r) => {
        const v = m.get(r.id);
        if (!lab.has(v)) lab.set(v, lab.size);
        return lab.get(v);
      }).join(",");
    };
    /** The rows' companies under a plan, rule 4 as the sample was judged: a row with no city or state joins the company whose own row (lowest id first) has its website. */
    const compOf = (/** @type {ReturnType<typeof planBase>} */ pl) => {
      /** @type {Map<string, string>} */
      const comp = new Map();
      for (const c of pl.companies) for (const m of c.members) comp.set(m, c.own);
      const owns = [...pl.companies].sort((a, b) => Number(a.own) - Number(b.own));
      for (const r of R.filter((x) => x.ns1)) {
        const hit = owns.find((c) => r.site && R.find((x) => x.id === c.own)?.site === r.site);
        if (hit) comp.set(r.id, hit.own);
      }
      for (const r of R) if (!comp.has(r.id)) comp.set(r.id, `free${r.id}`);
      return comp;
    };
    const comp = compOf(plan);
    const ok = canon(comp) === canon(judged);
    const planB = planOf(false);
    if (canon(compOf(planB)) === canon(judged)) out.optionB++;
    out.ownsB += new Set(planB.companies.map((c) => c.own)).size;
    const anyPass = placed.some((r) => r.pass);
    if (canon(new Map(R.map((r) => [r.id, anyPass ? "one" : `f${r.id}`]))) === canon(judged)) out.old++;
    const bucket = new Set(placed.filter((r) => r.st).map((r) => r.st)).size <= 1 ? out.one : out.two;
    bucket[1]++;
    if (ok) {
      out.agree++;
      bucket[0]++;
    } else out.differ.push(g);
    out.owns += new Set(plan.companies.map((c) => c.own)).size;
    out.marks += R.filter((r) => !String(comp.get(r.id)).startsWith("free") && comp.get(r.id) !== r.id).length;
    out.frees += R.filter((r) => String(comp.get(r.id)).startsWith("free")).length;
    desc[g] = plan.companies.map((c) => `${c.streets.length ? c.streets.map((x) => `|a${x}`).join("") : "K"}${c.keys.includes(base) && c.streets.length ? "+K" : ""} own ${c.own}` +
      `${c.members.length > 1 ? ` + ${c.members.filter((m) => m !== c.own).join(",")}` : ""}`).join(" | ");

    // The live claim's decision (decideBase, baseCheck and sweepBase, in streetSim: the model's simulator, not
    // company-records.mjs's SQL claim, which C12 and test-duplicate-backfill's F4, F6 and F10 cover) in 50 random orders
    // (sometimes two rows at once), then the queue and the sweep: the plan's companies.
    const sim = streetSim(base);
    const ownOfPlan = (/** @type {string} */ id) => ([...plan.records.values()].some((v) => v.holder === id) ? id : plan.marks.get(id)?.holder ?? null);
    const live = placed.map((r) => ({ id: r.id, st: /** @type {string} */ (r.st), pass: r.pass, site: r.site }));
    const label = (/** @type {(id: string) => string | null} */ f) => {
      const lab = new Map();
      return live.filter((x) => x.pass).map((x) => {
        const v = f(x.id);
        if (!lab.has(v)) lab.set(v, lab.size);
        return lab.get(v);
      }).join(",");
    };
    const want = label(ownOfPlan);
    for (let t = 0; t < 50; t++) {
      const rng = mulberry32(1000 * g + t);
      const W = sim.newWorld();
      for (const x of live) W.rows.set(x.id, { ...x, status: "queued", cellOk: false, cellSt: null, paidSig: null });
      const rowsOf = (/** @type {string} */ st) => [...W.rows.values()].filter((x) => x.status === st);
      for (let guard = 0; (rowsOf("queued").length || rowsOf("running").length) && guard < 5000; guard++) {
        const queued = rowsOf("queued");
        const running = rowsOf("running");
        if (queued.length && (!running.length || rng() < 0.5)) {
          const x = queued[Math.floor(rng() * queued.length)];
          x.status = "running";
          x.claimed = false;
          continue;
        }
        const x = running[Math.floor(rng() * running.length)];
        x.cellSt = x.st;
        x.cellOk = true;
        if (!x.claimed) {
          sim.claim(W, x.id);
          x.claimed = true;
        } else x.status = "done";
      }
      const fullSweep = () => {
        const q = new Set(sim.sweepLook(W));
        for (const [id, m] of [...W.marks]) {
          const x = W.rows.get(id);
          if (m.recheck && x.status !== "running") {
            m.recheck = false;
            if (x.status === "done") q.add(id);
            continue;
          }
          const rec = W.recs.get(m.key);
          if (x.status === "done" && (!rec || rec.holder !== m.holder)) q.add(id);
        }
        for (const id of q) W.rows.get(id).status = "queued";
        return q.size;
      };
      for (let i = 0; i < 20 && fullSweep(); i++) {
        for (let x = rowsOf("queued")[0]; x; x = rowsOf("queued")[0]) {
          x.status = "running";
          x.cellSt = x.st;
          x.cellOk = true;
          sim.claim(W, x.id);
          x.status = "done";
        }
      }
      const ownLive = (/** @type {string} */ id) => ([...W.recs.values()].some((v) => v.holder === id) ? id : W.marks.get(id)?.holder ?? null);
      out.replays++;
      if (label(ownLive) === want) out.replayed++;
      if (W.viol.length) out.violations++;
    }
  }
  check("37 of 50 groups as the reviewers judged them (option B: 43; the 12-16 rule: 32); the 13 that differ are G9 (two websites over four streets: two companies), G31 and G34 (no website in common), G35 (one suite, judged two), and G16, G18, G19, G20, G33, G39, G43, G45 and G46 (branches of one brand in one town sharing a website: one company, judged all different, the owner's call); G17, G30 and G32 now agree",
    out.agree === 37 && same(out.differ, [9, 16, 18, 19, 20, 31, 33, 34, 35, 39, 43, 45, 46]) && out.optionB === 43 && out.old === 32, JSON.stringify(out));
  check("at most one street: 26 of 27 (G35 the miss); two or more: 11 of 23",
    same(out.one, [26, 27]) && same(out.two, [11, 23]), JSON.stringify(out));
  check(`${out.owns} own rows (option B: ${out.ownsB}; the 12-16 rule: 50), ${out.marks} marks, ${out.frees} free rows (G13's and G49's failing rows at another street)`,
    out.owns === 64 && out.ownsB === 100 && out.frees === 2 && out.marks === 73, JSON.stringify(out));
  check("streets by source as in the sample: Maps 104 of 118, AI Ark 3 of 4, Clay 0 of 17; no two different street texts of a group fold together",
    same(bySrc, { M: [104, 118], A: [3, 4], C: [0, 17] }) && out.folded === 0, JSON.stringify(bySrc));
  check("G1: the Clay row with no street is the own row, holding the street and K; G3: the AI Ark street row is, with K; G12: three companies, one with no street (G12's two streets have no website in common)",
    desc[1] === "|a482smaplest+K own 101 + 102" && desc[3] === "|a860nelmst+K own 301 + 302" &&
      desc[12] === "|a11950slakeviewblvd own 1203 | |a13800fenwickrd own 1202 | K own 1201", JSON.stringify([desc[1], desc[3], desc[12]]));
  check("G13: the failing row at another street is in no company; G35: one suite and one website, one company; G44: one street, one own row and 7 duplicates; G43: 8 streets, units gone, 2222-5thave, one website: one company",
    desc[13] === "|a3600us9 own 1301" && desc[35] === "|a7350commerceblvd own 3501 + 3502" && desc[44] === "|a2741wexleyriverrd own 4401 + 4402,4403,4404,4405,4406,4407,4408" &&
      desc[43].split(" | ").length === 1 && (desc[43].match(/\|a/g) ?? []).length === 8 && desc[43].includes("|a2222-5thave") && desc[43].includes("own 4301"),
    JSON.stringify([desc[13], desc[35], desc[44], desc[43]]));
  check("G9: two companies, the three streets of one website together; G17 and G30: one company over two streets of one website",
    desc[9].split(" | ").length === 2 && desc[9].includes("own 901") && desc[17].split(" | ").length === 1 && desc[30].split(" | ").length === 1, JSON.stringify([desc[9], desc[17], desc[30]]));
  check("each group replayed through the live claim's decision (decideBase, baseCheck and sweepBase in the model's simulator) in 50 random orders ends in the plan's companies: 2,500 of 2,500, no duplicate paying",
    out.replays === 2500 && out.replayed === 2500 && out.violations === 0, JSON.stringify({ replays: out.replays, replayed: out.replayed, violations: out.violations }));
}

/** B8: the website as the street rule reads it (siteKeyOf). */
function partStreetSite() {
  section("B8. The website (siteKeyOf): the row's input domain cleaned as companyKeyOf cleans a site, '' for none or one that is not the business's own");
  const lists = { ...LISTS };
  check("a page's address gives its bare domain: the scheme, 'www.', the path and the case go",
    siteKeyOf("https://www.KrTest-Own.example/about?x=1", lists) === "krtest-own.example" && siteKeyOf("krtest-own.example", lists) === "krtest-own.example" &&
      siteKeyOf("http://www2.krtest-own.example", lists) === siteKeyOf("krtest-own.example", lists));
  const none = ["https://www.facebook.com/krtest", "yelp.com/biz/krtest", "krtest.wixsite.com/shop", "krtest.business.site", "linktr.ee/krtest", "192.0.2.10", "", null,
    "krtest-freemail.example", "krtest-excluded.example", dom("shared"), `shop.${dom("shared")}`];
  check("'' for a social, review or directory page, a website builder, a link page, an IP address, none, a free-mail, an excluded or a shared domain (or a page under one)",
    none.every((d) => siteKeyOf(d, lists) === ""), JSON.stringify(none.map((d) => [d, siteKeyOf(d, lists)])));
  check("... and with the lists not loaded (null, or the shared sites not refreshed yet), '' for every website: nothing joins streets (fails closed to a company a street)",
    siteKeyOf("krtest-own.example", null) === "" && siteKeyOf("krtest-own.example", { ...lists, shared: null }) === "");
  check("a subdomain is a website of its own, as for keys", siteKeyOf("branch.krtest-own.example", lists) === "branch.krtest-own.example" &&
    siteKeyOf("branch.krtest-own.example", lists) !== siteKeyOf("krtest-own.example", lists));
  const long = `${"d".repeat(61)}.${"e".repeat(61)}.${"f".repeat(61)}.${"g".repeat(61)}.example`;
  const longKey = companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: long }, { ...lists, shared: new Set() });
  check("a long host is cut as companyKeyOf cuts a site (253 characters, '~' and a hash): the s1 key's own site",
    siteKeyOf(long, { ...lists, shared: new Set() }) === capKeyPart(long, KEY_PART_MAX.site) && siteKeyOf(long, { ...lists, shared: new Set() }).length === 253 &&
      longKey?.site === siteKeyOf(long, { ...lists, shared: new Set() }), JSON.stringify([siteKeyOf(long, { ...lists, shared: new Set() }).length, longKey?.site?.length]));
  let agree = 0;
  for (let i = 0; i < 200; i++) {
    const domain = i % 3 === 0 ? `https://www.krtest-s1-${i}.example/p` : i % 3 === 1 ? `krtest-s1-${i}.example` : `KRTEST-S1-${i}.example`;
    const k = companyKeyOf({ company: "", city: "Springfield", state: "IL", domain }, lists);
    if (k?.rule === "s1" && k.site === siteKeyOf(domain, lists)) agree++;
  }
  check("an s1 row's website is its key's site, on 200 made-up rows: every row of an s1 base has one website, so an s1 base is never split by street", agree === 200, String(agree));
  const gone = { base: KB, records: [
    { key: KB, holder: "10", passes: true, holderGone: true, holderStatus: null, holderSt: null }, { key: recAt(SA), holder: "10", passes: true, holderGone: true, holderStatus: null, holderSt: null },
    { key: recAt(SB), holder: "20", passes: true, holderGone: false, holderStatus: "done", holderSt: SB },
  ] };
  check("C7 (the re-review's NF2): a deleted holder's recorded answers go with the record of the company it searched for: with a street record it held (never with K alone, the company with no street's once the base has two companies); with K when it held K only",
    same(goneAnswerMoves(gone, [{ op: "cas", key: KB, from: "10", to: "30" }, { op: "drop", key: recAt(SA), holder: "10" }]), []) &&
      same(goneAnswerMoves(gone, [{ op: "cas", key: recAt(SA), from: "10", to: "11" }, { op: "cas", key: KB, from: "10", to: "11" }]), [["10", "11"]]) &&
      same(goneAnswerMoves(gone, [{ op: "cas", key: KB, from: "10", to: "11" }, { op: "cas", key: recAt(SA), from: "10", to: "12" }]), [["10", "12"]]) &&
      same(goneAnswerMoves({ base: KB, records: [{ key: KB, holder: "10", passes: true, holderGone: true, holderStatus: null, holderSt: null }] },
        [{ op: "cas", key: KB, from: "10", to: "30" }]), [["10", "30"]]) &&
      same(goneAnswerMoves(gone, [{ op: "cas", key: recAt(SB), from: "20", to: "21" }]), []));
}

function partStreet() {
  partStreetKey();
  partStreetRecords();
  partStreetC7();
  partStreetDecisions();
  partStreetRuns();
  partStreetSample();
  partStreetSite();
}

// ── S: the settings (no database) ───────────────────────────────────────────

/** R (C8): the recompile's rule for new paid columns (no database): the Facebook steps behind their switch, nothing else. */
function partRecompileRule() {
  section("R1. The recompile's new paid columns (C8): the Facebook steps behind facebook_emails, and nothing else");
  const cols = compileTemplates(originalsMap(originalRows(fixtureSeedExports()))).companies;
  const fb = cols.filter((c) => FACEBOOK_COLUMN_KEYS.includes(c.key));
  check("the six Facebook columns may all be added (three free, three paid behind the switch), so the plan adds them, not refuses",
    fb.length === 6 && fb.every((c) => newColumnAllowed("companies", c)) && same(RECOMPILE_NEW_PAID.companies.keys, ["facebook_search", "facebook_page_contact", "facebook_email_write_to"]) &&
      RECOMPILE_NEW_PAID.companies.flag === "facebook_emails",
    JSON.stringify(fb.map((c) => [c.key, c.action, newColumnAllowed("companies", c)])));
  const search = fb.find((c) => c.key === "facebook_search");
  const reoon = cols.find((c) => c.key === "aiark_email_reoon");
  check("... a made-up new paid column is still refused, and so is a Facebook paid column without its switch or in another table",
    !newColumnAllowed("companies", { key: "krtest_new_paid", kind: "action", action: "ai_web", config: { flag: ["facebook_emails"] } }) &&
      !newColumnAllowed("companies", { ...search, config: { ...search.config, flag: [] } }) && !newColumnAllowed("inboxes", search) &&
      !newColumnAllowed("companies", { ...reoon, key: "krtest_reoon" }) && newColumnAllowed("companies", { key: "krtest_formula", kind: "formula" }));

  // R2 (the C6 review's D2): the "Duplicate of" step fails closed without its street input, so a recompile may add or
  // change an input of it, never take one away (a recompile from a clone older than the street rule has no such
  // refusal: the docs' off switches cover it).
  section("R2. The recompile never takes an input of the 'Duplicate of' column away (the C6 review's D2): adding or changing one is a free change");
  const dup = cols.find((c) => c.key === DUPLICATE_COLUMN);
  const older = Object.fromEntries(Object.entries(dup?.inputs ?? {}).filter(([k]) => k !== "street"));
  check("KEPT_INPUTS names the 'Duplicate of' column alone, and this code compiles it with its street input",
    same(KEPT_INPUTS, { companies: [DUPLICATE_COLUMN], inboxes: [], people: [] }) && dup?.inputs?.street === "{{office}}?.office?.street" &&
      Object.keys(older).length === Object.keys(dup?.inputs ?? {}).length - 1, JSON.stringify(dup?.inputs ?? null));
  check("a compile without the street input over a column that has it takes 'street' away: refused; this code's over 12-17's column takes nothing away",
    same(inputsTakenAway("companies", DUPLICATE_COLUMN, dup?.inputs, older), ["street"]) && same(inputsTakenAway("companies", DUPLICATE_COLUMN, older, dup?.inputs), []) &&
      same(inputsTakenAway("companies", DUPLICATE_COLUMN, dup?.inputs, dup?.inputs), []) &&
      same(inputsTakenAway("companies", DUPLICATE_COLUMN, { ...dup?.inputs, krtest_more: "{{company}}" }, dup?.inputs), ["krtest_more"]) &&
      same(inputsTakenAway("companies", DUPLICATE_COLUMN, { ...dup?.inputs, street: "{{office}}?.office?.address" }, dup?.inputs), []));
  check("... and no other column is held to it (a free step's inputs change as before), nor a column of another kind or with no inputs stored",
    same(inputsTakenAway("companies", "client_office", { krtest_gone: "{{company}}" }, {}), []) && same(inputsTakenAway("inboxes", DUPLICATE_COLUMN, dup?.inputs, older), []) &&
      same(inputsTakenAway("companies", DUPLICATE_COLUMN, null, older), []));
}

function partSettings() {
  section("S1. Migration 164's settings: defaults, kept values, out of range");
  const d = settingsFrom([]).company_pipeline;
  check("defaults: the duplicate check off for no client, 90 days, 118 GiB",
    same(d.duplicates, { enabled: false, tags: [] }) && d.general_search_days === 90 && d.bulk_write_limit_gib === 118 &&
      same(SETTINGS_DEFAULTS.company_pipeline.duplicates, { enabled: false, tags: [] }) && SETTINGS_DEFAULTS.company_pipeline.general_search_days === 90 &&
      SETTINGS_DEFAULTS.company_pipeline.bulk_write_limit_gib === 118 && Object.isFrozen(SETTINGS_DEFAULTS.company_pipeline.duplicates.tags));
  const cp = (v) => settingsFrom([{ key: "company_pipeline", value: v }]).company_pipeline;
  const kept = cp({ enabled: true, tags: ["X"], duplicates: { enabled: true, tags: [" krtest_a ", "KRTEST_A", "krtest_b", 7, ""] }, general_search_days: 30, bulk_write_limit_gib: 79.5 });
  check("kept values: tags trimmed, upper case, once each; days and the limit as stored; the rest of the row untouched",
    same(kept.duplicates, { enabled: true, tags: [A, B] }) && kept.general_search_days === 30 && kept.bulk_write_limit_gib === 79.5 && kept.enabled && same(kept.tags, ["X"]),
    JSON.stringify(kept));
  check("0 days is kept (the rule never makes a column skip)", cp({ general_search_days: 0 }).general_search_days === 0);
  check("days out of range, not whole or not a number read as 90",
    [-1, 3651, 12.5, "90", null, true, NaN].every((v) => cp({ general_search_days: v }).general_search_days === 90) && cp({ general_search_days: 3650 }).general_search_days === 3650);
  check("a limit out of range or not a number reads as 118",
    [0, -5, 100_001, "118", null, NaN, Infinity].every((v) => cp({ bulk_write_limit_gib: v }).bulk_write_limit_gib === 118) && cp({ bulk_write_limit_gib: 1 }).bulk_write_limit_gib === 1);
  check("a duplicates value that is not the switch object ({enabled, tags}) reads as off",
    [true, "on", [A], null, { enabled: "true", tags: [A] }].every((v) => cp({ duplicates: v }).duplicates.enabled === false));
  check("the ranges are the documented ones", same(COMPANY_RECORD_RANGES, { general_search_days: { min: 0, max: 3650 }, bulk_write_limit_gib: { min: 1, max: 100_000 } }));

  section("S2. The switch company_duplicates");
  const on = settingsFrom([{ key: "company_pipeline", value: { duplicates: { enabled: true, tags: [A] } } }]);
  const off = settingsFrom([{ key: "company_pipeline", value: { duplicates: { enabled: false, tags: [A] } } }]);
  check("a known switch, on only for a listed client and only while enabled; not tied to company pulls",
    FLAGS.includes("company_duplicates") && on.flagOn("company_duplicates", A) && on.flagOn("company_duplicates", " krtest_a ") &&
      !on.flagOn("company_duplicates", B) && !on.flagOn("company_duplicates", "") && !off.flagOn("company_duplicates", A) && on.company_pipeline.enabled === false);
  check("off on a settings object made before 164 (no duplicates key), without throwing",
    flagOn(/** @type {any} */ ({ company_pipeline: { enabled: true, tags: [A] } }), "company_duplicates", A) === false &&
      flagOn(/** @type {any} */ ({}), "company_duplicates", A) === false && settingsFrom([]).flagOn("company_duplicates", A) === false);

  section("S3. The settings sheet's read-only sentences");
  const at = (v) => companyRecordSentences(cp(v));
  const s90 = at({});
  check("90 days: not searched again for 90 days, kept per name, city and state inside each client, one answer per search (shared by a name's streets); " +
    "after that a row's own answer still counts",
    s90.length === 3 && /not searched again for 90 days after a search, even when nothing was found/.test(s90[1]) &&
      s90[1].includes("kept per name, city and state inside each client, one answer per search (the companies at a name's different streets share it, " +
        "so one's answer can take another's place, and that company is searched again).") &&
      /a row's own saved answer still counts/.test(s90[1]) && /re-run on purpose/.test(s90[1]), s90[1]);
  // The street rule's words (option B), exactly: 12-16's ("Another row of the same company takes the recorded answer
  // only for the clients on the duplicate check") no longer pass.
  check("... another row takes the recorded answer only when it is the same company (the same street, or streets joined by the same website) and the client is on the duplicate check",
    s90[1].endsWith(" Another row takes the recorded answer only when it is the same company (the same street, or streets joined by the same website) and the client is on the duplicate check."), s90[1]);
  check("0 days: searched whenever its row needs it; searches still recorded",
    at({ general_search_days: 0 })[1] === "A company's general email is searched whenever its row needs it; searches are still recorded.");
  check("1 day reads '1 day'", /for 1 day after a search/.test(generalSearchSentence({ general_search_days: 1 }) ?? ""));
  check("the duplicate check: off; on for no client yet; on for its clients by tag",
    /Now: off: rows are not checked for duplicates\.$/.test(s90[0]) && /^Duplicate rows: a later row with the same name, city and state/.test(s90[0]) &&
      /Now: on, but for no client yet/.test(duplicatesSentence({ duplicates: { enabled: true, tags: [] } }) ?? "") &&
      (duplicatesSentence({ duplicates: { enabled: true, tags: [A, B] } }) ?? "").endsWith(`Now: on for 2 clients: ${A}, ${B}.`) &&
      (duplicatesSentence({ duplicates: { enabled: true, tags: [A] } }) ?? "").endsWith(`Now: on for 1 client: ${A}.`));
  check("the duplicate check's rule (option B with the website refinement): the same name, city and state at the same street, or at streets whose rows share a " +
    "website of their own; streets with different websites, or none, are different companies; a row with no street joins the name's one company, else the rows " +
    "with no street are a company of their own, worked too (the owner's default 1)",
    s90[0].startsWith("Duplicate rows: a later row with the same name, city and state at the same street as an earlier row of the same client, or at a street " +
      "whose rows share a website of their own with the earlier row's ") &&
      s90[0].includes("(rows at streets with different websites, or none, are different companies; a row with no street joins while the name is one company " +
        "there, its streets each with a row that passes the client's rules; with no such company, or two or more, the rows with no street are a company of " +
        "their own, whose own row is worked too)") &&
      s90[0].includes('is marked "Duplicate of row N" and makes no paid step; nothing on it is deleted.'),
    s90[0]);
  check("the bulk write limit, whole or not",
    /don't start while the database and its WAL take 118 GiB or more\. Their dry runs always work\.$/.test(s90[2]) &&
      /take 118\.50 GiB or more/.test(bulkWriteSentence({ bulk_write_limit_gib: 118.5 }) ?? ""));
  check("a setting missing from what the page got is left out, never made up",
    companyRecordSentences({}).length === 0 && companyRecordSentences(null).length === 0 && duplicatesSentence({ duplicates: null }) === null &&
      generalSearchSentence({ general_search_days: -1 }) === null && bulkWriteSentence({ bulk_write_limit_gib: 0 }) === null);
}

// ── H: the bulk write limit ─────────────────────────────────────────────────

async function partHeadroom() {
  section("H1. The verdict (no database)");
  const v = (db, wal, limit) => headroomVerdict({ dbBytes: db * GIB, walBytes: wal * GIB }, limit);
  const under = v(110, 2, 118);
  const at = v(116, 2, 118);
  const over = v(116.6, 2, 118);
  check("under the limit: room to write, with the numbers",
    under.ok && under.totalBytes === 112 * GIB && Math.abs(/** @type {number} */ (under.headroomGib) - 6) < 1e-9 &&
      under.text === "Room to write: the database 110.00 GiB + its WAL 2.00 GiB = 112.00 GiB, under the limit of 118 GiB by 6.00 GiB.", under.text);
  check("at the limit or over it: stopped, with the numbers, nothing written",
    !at.ok && !over.ok && at.text === "Stopped: the database 116.00 GiB + its WAL 2.00 GiB = 118.00 GiB, at or over the limit of 118 GiB (company_pipeline.bulk_write_limit_gib). Nothing written." &&
      /= 118\.60 GiB, at or over the limit of 118 GiB/.test(over.text), `${at.text} | ${over.text}`);
  const unread = headroomVerdict({ dbBytes: 110 * GIB, walBytes: null, error: "pg_ls_waldir: permission denied" }, 118);
  check("a size that can't be read stops too (no write on a guess)", !unread.ok && /could not be read \(pg_ls_waldir: permission denied\)/.test(unread.text) && unread.totalBytes === null);
  let threw = false;
  try {
    headroomVerdict({ dbBytes: 1, walBytes: 1 }, 0);
  } catch {
    threw = true;
  }
  check("a limit of 0 or less is a mistake, not a pass", threw);
  const refused = Object.assign(new Error("permission denied for function pg_ls_waldir"), { code: "42501" });
  const stub = { query: async (sql) => { if (/pg_ls_waldir/.test(sql)) throw refused; return { rows: [{ bytes: String(5 * GIB) }] }; } };
  const s = await databaseSize(stub);
  check("databaseSize: a refused pg_ls_waldir() gives the reason, and checkHeadroom refuses",
    s.dbBytes === 5 * GIB && s.walBytes === null && /^pg_ls_waldir: permission denied/.test(s.error ?? "") && (await checkHeadroom(stub, { limitGib: 118 })).ok === false);

  section("H2. The local database's size");
  const size = await databaseSize(pool);
  const roomy = await checkHeadroom(pool, { limitGib: 100_000 });
  const tight = await checkHeadroom(pool, { limitGib: Math.max(0.001, ((size.dbBytes ?? 0) + (size.walBytes ?? 0)) / GIB / 2) });
  check("pg_database_size and pg_wal read (as the disk watcher reads them)", size.error === null && (size.dbBytes ?? 0) > 0 && (size.walBytes ?? -1) >= 0, JSON.stringify(size));
  check("a limit above the size: room to write; under it: stopped, printing both sizes",
    roomy.ok && /^Room to write: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, under the limit of 100000 GiB/.test(roomy.text) &&
      !tight.ok && /^Stopped: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, at or over the limit of/.test(tight.text), `${roomy.text} | ${tight.text}`);
}

// ── M: migration 164 ────────────────────────────────────────────────────────

/** The schema and the setting 164 touches, as text: equal before and after a second run. */
async function snapshot() {
  const r = await one(
    `SELECT md5(string_agg(x, ';' ORDER BY x)) AS h FROM (
       SELECT 'set:' || key || '=' || value::text || '@' || updated_at::text AS x FROM enrich_settings WHERE key = 'company_pipeline'
       UNION ALL
       SELECT 'col:' || attrelid::regclass || '.' || attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull || ':' || atthasdef || ':' || attcollation
         FROM pg_attribute WHERE attrelid = ANY($1::regclass[]) AND attnum > 0 AND NOT attisdropped
       UNION ALL
       SELECT 'con:' || conrelid::regclass || '.' || conname || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = ANY($1::regclass[])
       UNION ALL
       SELECT 'idx:' || indexrelid::regclass || ':' || pg_get_indexdef(indexrelid) FROM pg_index WHERE indrelid = ANY($1::regclass[])
       UNION ALL
       SELECT 'rel:' || relname || ':' || relrowsecurity || ':' || coalesce(relacl::text, '') || ':' || coalesce(obj_description(oid, 'pg_class'), '')
         FROM pg_class WHERE oid = ANY($1::regclass[])) s`,
    [["public.enrich_companies", "public.enrich_contacts", ...NEW_TABLES.map((t) => `public.${t}`)]]
  );
  return r.h;
}

/** Runs the migration file on a client of its own, as the SQL editor would. */
async function runMigration() {
  const sql = readFileSync(MIGRATION, "utf8");
  const c = await pool.connect();
  try {
    await c.query(sql);
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** The error code a statement gives inside a savepoint (null: it went through). */
async function codeOf(c, sql, params = []) {
  await c.query("SAVEPOINT t");
  try {
    await c.query(sql, params);
    await c.query("RELEASE SAVEPOINT t");
    return null;
  } catch (e) {
    await c.query("ROLLBACK TO SAVEPOINT t");
    return /** @type {any} */ (e).code ?? "error";
  }
}

async function partMigration(cpBefore) {
  section("M1. The end state");
  const t = await one(
    `SELECT (SELECT count(*)::int FROM unnest($1::text[]) x WHERE to_regclass('public.' || x) IS NOT NULL) AS tables,
            (SELECT count(*)::int FROM pg_class WHERE oid = ANY($2::regclass[]) AND relrowsecurity
                AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = pg_class.oid)) AS rls,
            (SELECT count(*)::int FROM unnest($2::regclass[]) x
              WHERE has_table_privilege('anon', x, 'SELECT,INSERT,UPDATE,DELETE') OR has_table_privilege('authenticated', x, 'SELECT,INSERT,UPDATE,DELETE')) AS open,
            (SELECT count(*)::int FROM pg_attribute WHERE attrelid = ANY($2::regclass[]) AND attname = 'key' AND attcollation = 950) AS c_keys,
            (SELECT row_to_json(a) FROM (SELECT format_type(atttypid, atttypmod) AS type, attnotnull, atthasdef FROM pg_attribute
                WHERE attrelid = 'public.enrich_companies'::regclass AND attname = 'duplicate_of' AND NOT attisdropped) a) AS col,
            (SELECT row_to_json(a) FROM (SELECT format_type(atttypid, atttypmod) AS type, attnotnull, atthasdef FROM pg_attribute
                WHERE attrelid = 'public.enrich_contacts'::regclass AND attname = 'moved_from' AND NOT attisdropped) a) AS moved,
            (SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indexrelid = to_regclass('public.enrich_contacts_moved_from_idx')) AS moved_idx,
            (SELECT count(*)::int FROM pg_constraint WHERE conrelid = 'public.enrich_contacts'::regclass AND contype = 'f'
                AND conkey @> ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.enrich_contacts'::regclass AND attname = 'moved_from')]) AS moved_fk`,
    [NEW_TABLES, NEW_TABLES.map((x) => `public.${x}`)]
  );
  check("five tables, RLS on with no policy, nothing open to anon or authenticated", t.tables === 5 && t.rls === 5 && t.open === 0, JSON.stringify(t));
  check("every key sorts in the C collation (the no-city range scan)", t.c_keys === 4, JSON.stringify(t));
  check("enrich_companies.duplicate_of: a nullable bigint with no default (catalog only)", same(t.col, { type: "bigint", attnotnull: false, atthasdef: false }), JSON.stringify(t.col));
  check("enrich_contacts.moved_from (stage 10): a nullable bigint with no default and no foreign key, its partial index of the moved contacts",
    same(t.moved, { type: "bigint", attnotnull: false, atthasdef: false }) && t.moved_fk === 0 &&
      /^CREATE INDEX enrich_contacts_moved_from_idx ON public\.enrich_contacts USING btree \(moved_from\) WHERE \(moved_from IS NOT NULL\)$/.test(t.moved_idx ?? ""),
    JSON.stringify({ moved: t.moved, idx: t.moved_idx, fk: t.moved_fk }));
  check("company_pipeline holds the three settings (each written only when missing)",
    cpBefore && typeof cpBefore === "object" && "duplicates" in cpBefore && "general_search_days" in cpBefore && "bulk_write_limit_gib" in cpBefore, JSON.stringify(cpBefore));

  section("M2. A second run changes nothing; a value already there is kept; a missing one is written");
  const before = await snapshot();
  await runMigration();
  check("a second run: the tables, columns, checks, indexes, grants and the setting (its updated_at too) are as they were, enrich_companies' and enrich_contacts' too", (await snapshot()) === before);
  await pool.query(
    `UPDATE enrich_settings SET value = value || '{"general_search_days": 45, "bulk_write_limit_gib": 70, "duplicates": {"enabled": true, "tags": ["KRTEST_A"]}}'::jsonb
      WHERE key = 'company_pipeline'`
  );
  await runMigration();
  const keptRow = (await one(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`)).value;
  check("values already set are kept by a run", keptRow.general_search_days === 45 && keptRow.bulk_write_limit_gib === 70 && same(keptRow.duplicates, { enabled: true, tags: [A] }));
  await pool.query(`UPDATE enrich_settings SET value = value - 'general_search_days' - 'duplicates' WHERE key = 'company_pipeline'`);
  await runMigration();
  const filled = (await one(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`)).value;
  check("a missing key is written again: duplicates off for no client, 90 days; the limit left as it was",
    filled.general_search_days === 90 && same(filled.duplicates, { enabled: false, tags: [] }) && filled.bulk_write_limit_gib === 70);
  await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(cpBefore)]);

  section("M3. Its checks, inside a transaction rolled back");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const rec = (tag, key, row = 1) => codeOf(c, `INSERT INTO enrich_company_records (client_tag, key, row_id) VALUES ($1, $2, $3)`, [tag, key, row]);
    const longKey = companyKeyOf({ company: "Acme ".repeat(80), city: "c".repeat(400), state: "S".repeat(40), clientTag: A, rowId: 1 }, LISTS)?.key ?? "";
    check("a record takes every key form and the longest key companyKeyOf makes",
      (await rec(A, "n1|acme|IL|springfield")) === null && (await rec(A, `s1|${dom("own")}|IL|springfield`)) === null &&
        (await rec(A, `ns1|acme|${dom("own")}`)) === null && (await rec(A, "n1|acme|IL|springfield|r5")) === null && (await rec(A, longKey)) === null);
    check("... and refuses another shape, a key over 600, a lower-case or padded tag, a row id of 0",
      (await rec(A, "r1|maps:x|IL|-|-")) === "23514" && (await rec(A, "x|acme")) === "23514" && (await rec(A, `n1|${"a".repeat(600)}`)) === "23514" &&
        (await rec("krtest_a", "n1|b|IL|x")) === "23514" && (await rec(` ${A}`, "n1|c|IL|x")) === "23514" && (await rec(A, "n1|d|IL|x", 0)) === "23514");
    check("one own row per key inside a client (the claim's conflict target)", (await rec(A, "n1|acme|IL|springfield", 2)) === "23505" && (await rec(B, "n1|acme|IL|springfield", 2)) === null);
    const dupe = (row, holder, key = "n1|acme|IL|springfield") =>
      codeOf(c, `INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id) VALUES ($1, $2, $3, $4)`, [row, A, key, holder]);
    check("a duplicate is never its own row, and one row is a duplicate under one key at a time",
      (await dupe(2, 1)) === null && (await dupe(3, 3)) === "23514" && (await dupe(2, 1, "n1|other|IL|x")) === "23505");
    const split = (key, row = 0) => codeOf(c, `INSERT INTO enrich_company_splits (client_tag, key, row_id) VALUES ($1, $2, $3)`, [A, key, row]);
    check("a split names the key before any split: a whole key (row 0) or a row; never a split key",
      (await split("n1|acme|IL|springfield")) === null && (await split("n1|acme|IL|springfield", 7)) === null && (await split("n1|acme|IL|springfield|r7")) === "23514" &&
        (await split("n1|acme|IL|springfield", -1)) === "23514");
    const led = (key, answers = "{}") => codeOf(c, `INSERT INTO enrich_search_ledger (kind, client_tag, key, searched_at, answers) VALUES ('general_email', $1, $2, now(), $3::jsonb)`, [A, key, answers]);
    const longestLedger = ledgerKeyOf({ company: "", city: "c".repeat(400), state: "S".repeat(40), domain: `${"d".repeat(60)}.${"e".repeat(60)}.${"f".repeat(60)}.example`,
      rowKey: "k".repeat(900) }, { ...LISTS, shared: new Set() })?.key ?? "";
    check("the search record takes an r1 key (the longest too) and only an object of answers",
      (await led("r1|maps:x|IL|-|-")) === null && (await led(longestLedger)) === null && (await led("n1|acme|IL|springfield", "[]")) === "23514" &&
        (await led(`n1|${"a".repeat(800)}`)) === "23514");
    const site = (domain, names) => codeOf(c, `INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, $2)`, [domain, names]);
    check("a shared site has more than 3 names and a lower-case domain", (await site(dom("m3"), 4)) === null && (await site(dom("m3b"), 3)) === "23514" && (await site("KRTEST-UP.EXAMPLE", 9)) === "23514");

    section("M4. The primary key's range scan finds a name's rule-1 keys (COLLATE \"C\")");
    for (const k of ["n1|acme|MO|stlouis", "n1|acmedental|IL|springfield", "n1|acm|IL|x", `ns1|acme|${dom("own")}`]) await rec(A, k, 9);
    const rg = /** @type {{ from: string, to: string }} */ (noPlaceRange("ACME", null));
    const rgIL = /** @type {{ from: string, to: string }} */ (noPlaceRange("Acme", "IL"));
    const keysIn = async (r) => (await c.query(`SELECT key FROM enrich_company_records WHERE client_tag = $1 AND key >= $2 AND key < $3 ORDER BY key`, [A, r.from, r.to])).rows.map((x) => x.key);
    const got = await keysIn(rg);
    const gotIL = await keysIn(rgIL);
    check("every state's keys of the name, its split key, nothing of a longer or shorter name",
      same(got, ["n1|acme|IL|springfield", "n1|acme|IL|springfield|r5", "n1|acme|MO|stlouis"]), JSON.stringify(got));
    check("with a state, that state's only", same(gotIL, ["n1|acme|IL|springfield", "n1|acme|IL|springfield|r5"]), JSON.stringify(gotIL));
    const plan = (await c.query(`EXPLAIN SELECT key FROM enrich_company_records WHERE client_tag = $1 AND key >= $2 AND key < $3`, [A, rg.from, rg.to])).rows.map((r) => r["QUERY PLAN"]).join(" ");
    await c.query("SET LOCAL enable_seqscan = off");
    const forced = (await c.query(`EXPLAIN SELECT key FROM enrich_company_records WHERE client_tag = $1 AND key >= $2 AND key < $3`, [A, rg.from, rg.to])).rows.map((r) => r["QUERY PLAN"]).join(" ");
    check("the range is an index range on the primary key (not a filter)", /enrich_company_records_pkey/.test(forced) && /Index Cond: .*key >= /.test(forced), `${plan} | ${forced}`);

    section("M5. The switch's SQL twin agrees with flagOn");
    if ((await c.query(`SELECT to_regprocedure('public.fn_enrich_switch_value_on(jsonb, text)') IS NOT NULL AS ok`)).rows[0].ok) {
      const twin = async (value, tag) => (await c.query(`SELECT public.fn_enrich_switch_value_on(($1::jsonb) -> 'duplicates', $2) AS on`, [JSON.stringify(value), tag])).rows[0].on;
      const values = [cpBefore, { duplicates: { enabled: true, tags: [A] } }, { duplicates: { enabled: false, tags: [A] } }, { duplicates: true }, {}];
      let agree = true;
      for (const v of values) {
        for (const tag of [A, B, " krtest_a "]) {
          if ((await twin(v, tag)) !== settingsFrom([{ key: "company_pipeline", value: v }]).flagOn("company_duplicates", tag)) agree = false;
        }
      }
      check("fn_enrich_switch_value_on(value -> 'duplicates', tag) and flagOn('company_duplicates') agree on every value and tag", agree);
    } else {
      check("fn_enrich_switch_value_on (129) is in this database", false);
    }
    await c.query("ROLLBACK");
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

// ── L: the key lists ────────────────────────────────────────────────────────

let tableId = null;
/** One made-up Companies table for A, with a summary per [name, domain]. */
async function seedCompanies(rows) {
  if (!tableId) {
    tableId = (await one(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Company records test', 'companies_v2') RETURNING id`, [A])).id;
  }
  for (const [name, domain] of rows) {
    const r = await one(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [tableId, `krtest:${RUN}:${randomUUID().slice(0, 8)}`]);
    await pool.query(
      `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, city, state, outcome, template)
       VALUES ($1, $2, $3, 'Google Maps', $4, $5, 'Springfield', 'IL', 'Not worked out', 'companies_v2')`,
      [r.id, tableId, A, name, domain]
    );
  }
}

async function partLists() {
  section("L1. Before the first refresh the shared sites are not loaded: no website makes a key");
  await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]);
  resetKeyListsCache();
  const none = await keyLists(pool);
  check("keyLists: the shared list null, the free-mail and exclusion lists read",
    none.shared === null && none.refreshedAt === null && none.freemail.size > 0 && none.excluded.size > 0 && none.splits instanceof Map, JSON.stringify({ shared: none.shared, f: none.freemail.size }));
  check("so a nameless row with its own site gets no key (fails closed), and rule 1 still keys",
    companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: dom("own") }, none) === null &&
      companyKeyOf({ company: "Acme", city: "Springfield", state: "IL", domain: dom("own") }, none)?.rule === "n1");

  section("L2. refreshSharedSites: a domain more than 3 names use, counted as the key counts names");
  await seedCompanies([
    ["Alpha Dental", dom("four")], ["Beta Dental", dom("four")], ["Gamma Dental", dom("four")], ["Fizzlewick Dental", dom("four")],
    ["Alpha Dental", dom("three")], ["Beta Dental", dom("three")], ["Gamma Dental", dom("three")], ["Gamma  Dental.", dom("three")], ["GAMMA DENTAL", `www.${dom("three")}`],
    ["N/A", dom("ph")], ["None", dom("ph")], ["Unknown", dom("ph")], ["Real Name", dom("ph")], ["", dom("ph")],
    ["One", `a.${dom("sub")}`], ["Two", `b.${dom("sub")}`], ["Three", `c.${dom("sub")}`], ["Four", `d.${dom("sub")}`],
  ]);
  await pool.query(`INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, 9) ON CONFLICT (domain) DO NOTHING`, [dom("stale")]);
  const r = await refreshSharedSites(pool, { pageRows: 3 });
  const rows = await all(`SELECT domain, names FROM enrich_shared_sites WHERE domain LIKE $1 ORDER BY domain`, [`%krtest-%-${RUN}.example`]);
  const stamp = (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))?.value;
  check("a domain with 4 names is listed (with its count); one with 3 is not (punctuation, case and www. don't make another name)",
    same(rows, [{ domain: dom("four"), names: 4 }]), JSON.stringify(rows));
  check("placeholders and empty names are no names; four hosts under one domain are four hosts (each its own site)",
    !rows.some((x) => x.domain === dom("ph") || x.domain.endsWith(dom("sub"))));
  check("the table is replaced: a domain no longer shared is gone", !rows.some((x) => x.domain === dom("stale")));
  check("the stamp: when, how many domains, the rows read, more than 3 names",
    stamp?.refreshed_at === r.refreshedAt && stamp.domains === r.domains && stamp.rows_read === r.rowsRead && stamp.names_over === SHARED_SITE_NAMES &&
      r.rowsRead >= 18 && r.top.length <= 10 && SHARED_SITE_NAMES === 3, JSON.stringify({ stamp, r: { ...r, top: r.top.length } }));
  const loaded = await keyLists(pool);
  check("the refresh resets this process's lists: the next read has the shared list",
    loaded !== none && loaded.shared?.has(dom("four")) === true && loaded.refreshedAt === r.refreshedAt && loaded.sharedCount === r.domains);
  check("now a nameless row keys by its own site; not on the shared domain, nor a page under it",
    companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: dom("three") }, loaded)?.rule === "s1" &&
      companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: dom("four") }, loaded) === null &&
      companyKeyOf({ company: "", city: "Springfield", state: "IL", domain: `shop.${dom("four")}` }, loaded) === null);

  section("L2b. The count pages through every row whatever the length of its id (ORDER BY the table's row_id, not its text)");
  {
    // A session's temporary table of the same name is read before the public one, so the count runs on these rows only:
    // ids 9, 10, 11 and 100 sort "10" < "100" < "11" < "9" as text, which made the keyset paging stop after 10 and 100.
    const t = await pool.connect();
    try {
      await t.query(`CREATE TEMP TABLE enrich_companies (row_id bigint PRIMARY KEY, company text, domain text)`);
      await t.query(`INSERT INTO enrich_companies (row_id, company, domain) VALUES (9, 'Alpha Dental', $1), (10, 'Beta Dental', $1), (11, 'Gamma Dental', $1), (100, 'Delta Dental', $1)`, [dom("digits")]);
      const counted = await countSharedSites(t, { pageRows: 1 });
      const i = counted.domains.indexOf(dom("digits"));
      check("all 4 rows are read with pages of 1 and the domain's 4 names make it shared",
        counted.rowsRead === 4 && i >= 0 && counted.counts[i] === 4, JSON.stringify(counted));
    } finally {
      await t.query(`DROP TABLE IF EXISTS pg_temp.enrich_companies`).catch(() => {});
      t.release();
    }
    const seedSrc = readFileSync(new URL("./lib/enrich/ledger-seed.mjs", import.meta.url), "utf8");
    const listsSrc = readFileSync(new URL("./lib/enrich/company-key-lists.mjs", import.meta.url), "utf8");
    check("the seed's and the shared-site count's keyset pages order by the table's row_id",
      /ORDER BY enrich_cells\.row_id LIMIT/.test(seedSrc) && /ORDER BY enrich_companies\.row_id LIMIT/.test(listsSrc) &&
        !/AS row_id[\s\S]{0,200}ORDER BY row_id LIMIT/.test(seedSrc + listsSrc));
  }

  section("L3. Inside a caller's transaction the refresh writes under a savepoint, and the caller decides");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, 5)`, [dom("caller")]);
    await refreshSharedSites(c, { pageRows: 1000 });
    const inside = await c.query(`SELECT count(*)::int AS n FROM enrich_shared_sites WHERE domain = $1`, [dom("caller")]);
    await c.query("ROLLBACK");
    const after = await one(`SELECT (SELECT count(*)::int FROM enrich_shared_sites WHERE domain = $1) AS caller, (SELECT count(*)::int FROM enrich_shared_sites WHERE domain = $2) AS four`, [dom("caller"), dom("four")]);
    check("the caller's rollback takes the refresh back with it; the committed list stands", inside.rows[0].n === 0 && after.caller === 0 && after.four === 1, JSON.stringify(after));
  } finally {
    c.release();
  }

  section("L4. keyLists' cache: 10 minutes, with a look every 30 s at the stamp and the splits");
  resetKeyListsCache();
  const l1 = await keyLists(pool);
  await pool.query(`INSERT INTO enrich_company_splits (client_tag, key, row_id, note) VALUES ($1, 'n1|splitco|IL|springfield', 0, 'made up: test')`, [A]);
  const l2 = await keyLists(pool);
  check("within 30 s the lists are not read again (the split is not seen yet)", l2 === l1 && !isSplit(l2, A, "n1|splitco|IL|springfield", 1));
  const l3 = await keyLists(pool, { stampEveryMs: 0 });
  check("the next look sees the splits changed and reads again", l3 !== l1 && isSplit(l3, A, "n1|splitco|IL|springfield", 1) && l3.splitCount >= 1);
  check("... and the key splits: every row of the key is its own company, in this client only",
    companyKeyOf({ company: "SplitCo", city: "Springfield", state: "IL", clientTag: A, rowId: 501 }, l3)?.key === "n1|splitco|IL|springfield|r501" &&
      companyKeyOf({ company: "SplitCo", city: "Springfield", state: "IL", clientTag: B, rowId: 501 }, l3)?.key === "n1|splitco|IL|springfield");
  await pool.query(`INSERT INTO enrich_company_splits (client_tag, key, row_id) VALUES ($1, 'n1|rowco|IL|springfield', 1001)`, [A]);
  const l4 = await keyLists(pool, { stampEveryMs: 0 });
  check("a row taken out of a key reads back as that row only",
    companyKeyOf({ company: "Row Co", city: "Springfield", state: "IL", clientTag: A, rowId: 1001 }, l4)?.split === true &&
      companyKeyOf({ company: "Row Co", city: "Springfield", state: "IL", clientTag: A, rowId: 1002 }, l4)?.split === false);
  const l5 = await keyLists(pool, { stampEveryMs: 0 });
  check("nothing changed: the look keeps the lists it has", l5 === l4);
  await pool.query(`DELETE FROM enrich_company_splits WHERE client_tag = $1 AND row_id = 1001`, [A]);
  const l6 = await keyLists(pool, { stampEveryMs: 0 });
  check("a split removed is seen at the next look", l6 !== l4 && !isSplit(l6, A, "n1|rowco|IL|springfield", 1001) && isSplit(l6, A, "n1|splitco|IL|springfield", 1));
  const [p1, p2] = await Promise.all([keyLists(pool, { maxAgeMs: 0 }), keyLists(pool, { maxAgeMs: 0 })]);
  check("past 10 minutes they are read again, and callers at the same moment share one read", p1 === p2 && p1 !== l6);

  section("L5. A missing table, and a failed look");
  /** A database that has none of 164's tables. */
  const old = {
    query: async (/** @type {string} */ sql) => {
      if (/to_regclass\('public\.enrich_shared_sites'\)/.test(sql) && /refreshed_at/.test(sql)) return { rows: [{ sites: false, splits: false, refreshed_at: null }] };
      if (/to_regclass/.test(sql)) return { rows: [{ ok: false }] };
      if (/freemail_domains/.test(sql)) return { rows: [{ d: "krtest-freemail.example" }] };
      if (/fit_domain_exclusions/.test(sql)) return { rows: [{ d: "krtest-excluded.example" }] };
      throw Object.assign(new Error(`unexpected: ${sql.slice(0, 60)}`), { code: "XX000" });
    },
  };
  resetKeyListsCache();
  const before164 = await keyLists(old);
  check("before 164: the shared list not loaded and no split (nothing read from a missing table)", before164.shared === null && before164.splits.size === 0 && before164.freemail.has("krtest-freemail.example"));
  let refused = "";
  try {
    await refreshSharedSites(old);
  } catch (e) {
    refused = String(/** @type {any} */ (e).message);
  }
  check("refreshSharedSites refuses before 164, saying so", /migration 164 is not applied/.test(refused), refused);
  resetKeyListsCache();
  const good = await keyLists(pool);
  const failing = { query: async () => { throw Object.assign(new Error("connection lost"), { code: "57P01" }); } };
  const kept = await keyLists(failing, { stampEveryMs: 0 });
  check("a look that fails keeps the lists it has (at most 10 minutes old) rather than erroring every row", kept === good);
  resetKeyListsCache();
  let failed = false;
  try {
    await keyLists(failing);
  } catch {
    failed = true;
  }
  check("with nothing kept, a failed read is an error (never empty lists)", failed);
  resetKeyListsCache();
}

// ── Run ─────────────────────────────────────────────────────────────────────

/** What this suite changes that is global, as it found it. */
// ── C13: the 3-month general email rule's own rules (no pipeline) ───────────

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const ago = (days) => new Date(NOW - days * DAY).toISOString();

function partSearchRules() {
  section("C13. What is recorded: a provider's answer, its row and whether it found an address (C#34's regex)");
  const found = answerFrom({ value: { company_emails_found: "info@krtest-a.example, Sales@krtest-a.example" }, display: "info@krtest-a.example", at: ago(10), rowId: "5" });
  const na = answerFrom({ value: { company_emails_found: "N/A" }, display: "N/A", at: ago(5), rowId: 6 });
  check("an answer carries its status, value, display, date, row, found and how many addresses",
    found.status === "done" && found.found === true && found.emails === 2 && found.row_id === 5 && found.at === ago(10) && found.display === "info@krtest-a.example" &&
      na.found === false && na.emails === 0 && na.row_id === 6 && !("memory" in na) && !("nothing_since" in na), JSON.stringify([found, na]));
  const memo = answerFrom({ value: { company_emails_found: "N/A", reused_search: { from: "x" } }, at: ago(3), rowId: 7, memory: true });
  check("a shared-memory answer says so, and a value's reused_search mark is never recorded",
    memo.memory === true && !("reused_search" in memo.value) && memo.value.company_emails_found === "N/A");
  check("an answer with no time is refused", (() => {
    try {
      answerFrom({ value: {}, at: null, rowId: 1 });
      return false;
    } catch {
      return true;
    }
  })());

  section("C13. The per-column merge: newer wins, dates never move back, a found answer is kept over a later nothing-found one inside the days");
  check("nothing kept: the new answer", same(mergeAnswer(null, na, 90), na));
  check("a newer answer that found something replaces an older one", same(mergeAnswer(na, { ...found, at: ago(1) }, 90), { ...found, at: ago(1) }));
  const kept = mergeAnswer(found, na, 90);
  check("a later nothing-found answer inside the days keeps the found one, noting nothing_since (its last search moves)",
    kept.found === true && kept.row_id === 5 && kept.at === ago(10) && kept.nothing_since === ago(5), JSON.stringify(kept));
  check("... an older answer (a memory hit dated at the payer's search, say) never moves a date back",
    same(mergeAnswer(kept, { ...na, at: ago(7) }, 90), kept) && same(mergeAnswer(na, { ...found, at: ago(9) }, 90), na));
  const late = { ...na, at: ago(-100) };
  check("past the days from the found answer, a nothing-found answer replaces it; with 0 days at once",
    same(mergeAnswer(found, late, 90), late) && same(mergeAnswer(found, na, 0), na));

  section("C13. The decision: take the record, step aside, or search (another row's answer only with the duplicate check on)");
  const rec = { searched_at: ago(5), answers: { [FIRST_SEARCH]: na, [SECOND_SEARCH]: { ...na, row_id: 6 } }, reuses: 0 };
  const d = (column, over = {}) => decide({ column, record: rec, rowId: "6", crossRow: false, days: 90, now: NOW, ...over });
  check("a row takes its own recorded answer, column by column", d(FIRST_SEARCH).kind === "take" && d(FIRST_SEARCH).from === FIRST_SEARCH && d(SECOND_SEARCH).from === SECOND_SEARCH);
  check("another row's answer: not taken while the duplicate check is off for the client (should-fix c), taken while it is on",
    d(FIRST_SEARCH, { rowId: "9" }).kind === "none" && d(FIRST_SEARCH, { rowId: "9", crossRow: true }).kind === "take");
  const onlySecond = { searched_at: ago(5), answers: { [SECOND_SEARCH]: na } };
  check("the first search with only a second-search answer recorded steps aside", decide({ column: FIRST_SEARCH, record: onlySecond, rowId: "6", crossRow: false, days: 90, now: NOW }).kind === "aside");
  const onlyFirst = (a) => ({ searched_at: a.at, answers: { [FIRST_SEARCH]: a } });
  check("the second search takes the first's answer only when it found an address; after a nothing-found first search it searches",
    decide({ column: SECOND_SEARCH, record: onlyFirst(found), rowId: "5", crossRow: false, days: 90, now: NOW }).kind === "take" &&
      decide({ column: SECOND_SEARCH, record: onlyFirst(found), rowId: "5", crossRow: false, days: 90, now: NOW }).from === FIRST_SEARCH &&
      decide({ column: SECOND_SEARCH, record: onlyFirst(na), rowId: "6", crossRow: false, days: 90, now: NOW }).kind === "none");
  const old = { searched_at: ago(120), answers: { [FIRST_SEARCH]: { ...na, at: ago(120) } } };
  const past = decide({ column: FIRST_SEARCH, record: old, rowId: "6", crossRow: true, days: 90, now: NOW });
  check("past the days nothing is taken, and the search says when the last one was", past.kind === "none" && past.last === Date.parse(ago(120)), JSON.stringify(past));
  check("0 days: nothing is ever taken (the record is still written)", decide({ column: FIRST_SEARCH, record: rec, rowId: "6", crossRow: true, days: 0, now: NOW }).kind === "none" &&
    decide({ column: FIRST_SEARCH, record: null, rowId: "6", crossRow: true, days: 90, now: NOW }).kind === "none");
  check("a found answer kept after a later nothing-found search counts from that later search",
    decide({ column: FIRST_SEARCH, record: { searched_at: ago(5), answers: { [FIRST_SEARCH]: { ...found, at: ago(95), nothing_since: ago(5) } } }, rowId: "5", crossRow: false, days: 90, now: NOW }).kind === "take");
  // A reviewer took row 5 out of the company (fix d): its answers are another company's, whatever the duplicate check says.
  const out5 = (/** @type {unknown} */ r) => String(r) === "5";
  const byFive = { searched_at: ago(5), answers: { [FIRST_SEARCH]: found, [SECOND_SEARCH]: { ...na, row_id: 5 } } };
  check("an answer of a row a reviewer took out of the company is never taken, with the check on: not by the first search, not by the second, and no step-aside for it",
    decide({ column: FIRST_SEARCH, record: byFive, rowId: "9", crossRow: true, days: 90, now: NOW, splitOut: out5 }).kind === "none" &&
      decide({ column: SECOND_SEARCH, record: byFive, rowId: "9", crossRow: true, days: 90, now: NOW, splitOut: out5 }).kind === "none" &&
      decide({ column: FIRST_SEARCH, record: { searched_at: ago(5), answers: { [SECOND_SEARCH]: { ...na, row_id: 5 } } }, rowId: "9", crossRow: true, days: 90, now: NOW, splitOut: out5 }).kind === "none" &&
      decide({ column: SECOND_SEARCH, record: onlyFirst(found), rowId: "9", crossRow: true, days: 90, now: NOW, splitOut: out5 }).kind === "none");
  check("... while another row's answer, and the split row's own, are taken as before",
    decide({ column: FIRST_SEARCH, record: byFive, rowId: "9", crossRow: true, days: 90, now: NOW, splitOut: (r) => String(r) === "7" }).kind === "take" &&
      decide({ column: FIRST_SEARCH, record: byFive, rowId: "5", crossRow: true, days: 90, now: NOW, splitOut: out5 }).kind === "take");

  section("C13. The taken cell and its notes; the first search stepping aside");
  const t = takenCell({ column: FIRST_SEARCH, answer: na, from: FIRST_SEARCH, rowId: "9", days: 90, hash: "h1" });
  check("a taken answer keeps its value and display, gains reused_search, and is saved with runs 0 and input_hash NULL",
    t.status === "done" && t.value.company_emails_found === "N/A" && t.display === "N/A" && t.input_hash === null && t.runs === 0 &&
      same(t.value.reused_search, { on: ago(5).slice(0, 10), again_from: new Date(Date.parse(ago(5)) + 90 * DAY).toISOString().slice(0, 10), row: 6, found: false, from: FIRST_SEARCH, at: ago(5), input_hash: "h1" }) &&
      markerOf(t) === t.value.reused_search, JSON.stringify(t));
  check("its note: the date, the row that answered, what it found and when it can be searched again",
    t.note === `Not searched again: this company's general email was searched on ${ago(5).slice(0, 10)} (row 6, nothing found). It can be searched again from ${new Date(Date.parse(ago(5)) + 90 * DAY).toISOString().slice(0, 10)}.`, t.note);
  const own = takenCell({ column: FIRST_SEARCH, answer: memo, from: FIRST_SEARCH, rowId: "7", days: 90, hash: "h2" });
  check("... 'this row', and 'answered from the shared answers'", /\(this row, answered from the shared answers, nothing found\)/.test(own.note) && own.value.reused_search.memory === true, own.note);
  const second = takenCell({ column: SECOND_SEARCH, answer: found, from: FIRST_SEARCH, rowId: "6", days: 90, hash: "h3" });
  check("the second search taking the first's address says so", second.note.startsWith(`Not searched again: the first email search found this company's general email on ${ago(10).slice(0, 10)} (row 5, 2 addresses found).`), second.note);
  const keptNote = takenCell({ column: FIRST_SEARCH, answer: kept, from: FIRST_SEARCH, rowId: "6", days: 90, hash: "h4" });
  check("a found answer kept after a later nothing-found search gives both dates", /was found on .* \(row 5, 2 addresses found\); a search on .* found nothing new\./.test(keptNote.note), keptNote.note);
  const keyed = takenCell({ column: FIRST_SEARCH, answer: na, from: FIRST_SEARCH, rowId: "9", days: 90, hash: "h5", key: "n1|krtestco|IL|springfield" });
  check("the engine's taken answer also names the key it was taken under (a row whose key changes no longer keeps another row's answer)",
    keyed.value.reused_search.key === "n1|krtestco|IL|springfield" && keyed.value.reused_search.input_hash === "h5" && !("key" in t.value.reused_search));
  const aside = asideCell({ answer: na, rowId: "6", days: 90 });
  check("the first search stepping aside: skipped (read as empty), naming the second search",
    aside.status === "skipped" && aside.note.startsWith(`Not searched: this company's general email was searched on ${ago(5).slice(0, 10)} by the second email search (this row).`), aside.note);
  const asideKeyed = asideCell({ answer: na, rowId: "9", days: 90, hash: "h6", key: "n1|krtestco|IL|springfield" });
  check("... its value is only the marker (the answer it stepped aside for, the key, its inputs' hash), shown as nothing: a step-aside, not a taken answer",
    asideKeyed.status === "skipped" && asideKeyed.display === null &&
      same(asideKeyed.value, { reused_search: { aside: true, row: 6, from: SECOND_SEARCH, at: ago(5), key: "n1|krtestco|IL|springfield", input_hash: "h6" } }) &&
      asideOf(asideKeyed) === asideKeyed.value.reused_search && markerOf(asideKeyed) === null && asideOf(t) === null && asideOf({ status: "skipped", value: null }) === null,
    JSON.stringify(asideKeyed));
  check("C7's names: the kind and the two columns, defined once (the words module) and the same through search-ledger.mjs",
    GENERAL_SEARCH_KIND === WORDS_KIND && FIRST_SEARCH === WORDS_FIRST && SECOND_SEARCH === WORDS_SECOND && GENERAL_SEARCH_KIND === "general_email" &&
      FIRST_SEARCH === "email_extraction_claygent" && SECOND_SEARCH === "email_extraction_claygent_2");

  section("C13. The words: the paid search's note, the cell panel's line, the Companies tab's date");
  check("a paid search's note, and its forms past the days and on request",
    searchedNote({ at: Date.parse("2026-12-16T09:00:00Z"), days: 90, now: NOW }) === "General email searched for this company on 2026-12-16. Not searched again before 2027-03-16." &&
      searchedNote({ at: Date.parse("2026-12-16T09:00:00Z"), days: 0, now: NOW }) === "General email searched for this company on 2026-12-16." &&
      searchedAgainNote({ last: Date.parse("2026-09-01T00:00:00Z"), days: 90 }) === "Searched again: the last search was on 2026-09-01, more than 90 days ago." &&
      SEARCHED_ON_REQUEST === "Searched again on request.");
  const s1 = generalSearchSummary({ searched_at: "2026-12-01T10:00:00Z", answers: { [FIRST_SEARCH]: { ...na, at: "2026-12-01T10:00:00Z", row_id: 48211 } } }, { days: 90 });
  check("the cell panel's line: the date, the row, nothing found, not before when",
    generalSearchLine(s1, { now: NOW }) === "General email last searched on Dec 1, 2026 by row 48211: nothing found. Not searched again before Mar 1, 2027.", generalSearchLine(s1, { now: NOW }));
  check("... with no record, past the days, at 0 days, with its answers dropped",
    generalSearchLine(generalSearchSummary(null, { days: 90 })) === "No general email search recorded for this company yet." &&
      /More than 90 days ago: a re-run of its email search on purpose searches again\.$/.test(generalSearchLine(s1, { now: Date.parse("2027-04-01T00:00:00Z") })) &&
      /the 3-month rule is off \(0 days\)\.$/.test(generalSearchLine(generalSearchSummary({ searched_at: ago(1), answers: {} }, { days: 0 }), { now: NOW })) &&
      /its answer is no longer kept\./.test(generalSearchLine(generalSearchSummary({ searched_at: ago(300), answers: {} }, { days: 90 }), { now: NOW })));
  const s2 = generalSearchSummary({ searched_at: ago(5), answers: { [FIRST_SEARCH]: kept, [SECOND_SEARCH]: { ...na, at: ago(5) } } }, { days: 90 });
  check("... a found answer a later search did not better comes first, with both dates", s2.found === 2 && s2.by_row === 5 &&
    /: 2 addresses found by row 5 on .*, nothing new since\./.test(generalSearchLine(s2, { now: NOW })), generalSearchLine(s2, { now: NOW }));
  check("the Companies tab's line", generalSearchedText("2026-12-01T10:00:00Z") === "General email searched Dec 1, 2026" && generalSearchedText(null) === null);

  // A deleted own row's answer the C6 claim gave to the row that took its company over (row_id that row, searched_by the
  // deleted row: the review's D3): the row's own, taken even with the check off, its words naming the row that searched.
  const movedAnswer = { ...na, row_id: 9, searched_by: 6 };
  const tm = takenCell({ column: FIRST_SEARCH, answer: movedAnswer, from: FIRST_SEARCH, rowId: "9", days: 90, hash: "h7" });
  const again5 = new Date(Date.parse(ago(5)) + 90 * DAY).toISOString().slice(0, 10);
  check("an answer a deleted row's company took over: the row's own (taken with the check off, its marker naming the row), its note naming the row that searched, deleted since",
    decide({ column: FIRST_SEARCH, record: { searched_at: ago(5), answers: { [FIRST_SEARCH]: movedAnswer } }, rowId: "9", crossRow: false, days: 90, now: NOW }).kind === "take" &&
      tm.value.reused_search.row === 9 &&
      tm.note === `Not searched again: this company's general email was searched on ${ago(5).slice(0, 10)} (row 6, deleted since, nothing found). It can be searched again from ${again5}.` &&
      asideCell({ answer: movedAnswer, rowId: "9", days: 90 }).note.includes("by the second email search (row 6, deleted since)"),
    tm.note);
  const sm = generalSearchSummary({ searched_at: ago(5), answers: { [FIRST_SEARCH]: movedAnswer } }, { days: 90 });
  check("... and the cell panel's line names it too: by row 6 (deleted since); an answer of a row there says nothing of the kind",
    sm.by_row === 6 && sm.by_deleted === true && s1.by_deleted === false &&
      generalSearchLine(sm, { now: NOW }) === `General email last searched on ${new Date(Date.parse(ago(5))).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })} by row 6 (deleted since): nothing found. Not searched again before ${new Date(Date.parse(ago(5)) + 90 * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}.`,
    generalSearchLine(sm, { now: NOW }));

  // C6's street rule on the screens (the review's CC7): with the check on, a row's line and date read only its company's
  // answers, as the rule takes them (answersForRow: its own, and those of rows with the same own row, not split out).
  const twoStreets = { searched_at: ago(2), answers: { [FIRST_SEARCH]: { ...found, row_id: 5 }, [SECOND_SEARCH]: { ...na, row_id: 7, at: ago(2) } } };
  const owns = new Map([["5", "5"], ["7", "7"], ["8", "5"], ["9", null]]);
  const forRow = (/** @type {string} */ rowId, over = {}) => answersForRow(twoStreets, { rowId, crossRow: true, owns, ...over });
  check("a record as one row's company sees it: the answers of its own company (its own row's) kept, another street's company's left out, dated by the newest kept",
    same(forRow("8")?.answers, { [FIRST_SEARCH]: twoStreets.answers[FIRST_SEARCH] }) && forRow("8")?.searched_at === ago(10) &&
      same(forRow("7")?.answers, { [SECOND_SEARCH]: twoStreets.answers[SECOND_SEARCH] }) && forRow("7")?.searched_at === ago(2) && forRow("5")?.searched_at === ago(10),
    JSON.stringify({ r8: forRow("8"), r7: forRow("7") }));
  check("... a row of no company (no record, no mark) keeps its own answers only; a row a reviewer took out is left out; with the check off the record is read whole; " +
    "a record whose answers were pruned keeps its date",
    forRow("9")?.searched_at === null && same(forRow("9")?.answers, {}) && forRow("8", { splitOut: (/** @type {unknown} */ r) => String(r) === "5" })?.searched_at === null &&
      answersForRow(twoStreets, { rowId: "9", crossRow: false, owns }) === twoStreets &&
      answersForRow({ searched_at: ago(300), answers: {} }, { rowId: "9", crossRow: true, owns })?.searched_at === ago(300) &&
      generalSearchLine(generalSearchSummary(forRow("9"), { days: 90 }), { now: NOW }) === "No general email search recorded for this company yet.",
    JSON.stringify(forRow("9")));

  section("C13. The Outcome's line 'Searched before, nothing found' (after 'No working website')");
  const outcome = (values) => evaluate(makeContext(), companyOutcomeFormula({ inclusion: false }), values);
  const passing = { in_area: true, rule_match: false, exclusion_large_company_check: true, master_filter: true, passes_filters: true, never_contact: false, use_website: "x.krtest.example" };
  const mark = (foundIt) => ({ company_emails_found: "N/A", reused_search: { found: foundIt } });
  check("a taken nothing-found answer of the last search reads 'Searched before, nothing found'; a search of the row's own does not",
    outcome({ ...passing, email_extraction_claygent: mark(false) }) === SEARCHED_BEFORE_OUTCOME &&
      outcome({ ...passing, email_extraction_claygent: mark(false), email_extraction_claygent_2: { company_emails_found: "N/A" } }) === "No general email found" &&
      outcome({ ...passing, email_extraction_claygent: { company_emails_found: "N/A" }, email_extraction_claygent_2: mark(false) }) === SEARCHED_BEFORE_OUTCOME &&
      outcome({ ...passing, email_extraction_claygent_2: mark(true) }) === "No general email found");
  check("... and a row with no working website keeps that outcome", outcome({ ...passing, use_website: "N/A", email_extraction_claygent_2: mark(false) }) === "No working website");
}

// ── C12t: the street rule's claim on a made-up pool (no database) ──────────

/**
 * A pool that answers the street rule's claim as a database would, made up: the row holds nothing and has no mark, its
 * base is empty, and the claim's insert changes claimRows rows (0: someone else claimed it first, every time). Counts
 * every client handed out and handed back (with the error it was handed back with).
 *
 * @param {{ claimRows?: number, rollbackFails?: boolean, lockFails?: boolean }} opts
 */
function madeUpPool({ claimRows = 0, rollbackFails = false, lockFails = false } = {}) {
  const log = { connects: 0, releases: /** @type {Array<string | null>} */ ([]), begins: 0, rollbacks: 0, commits: 0, locks: 0, claims: 0, reads: 0, markReads: 0, settles: 0,
    other: /** @type {string[]} */ ([]) };
  const query = async (/** @type {string} */ sql) => {
    const s = sql.trim();
    if (s === "BEGIN") return (log.begins++, { rows: [], rowCount: null });
    if (s === "COMMIT") return (log.commits++, { rows: [], rowCount: null });
    if (s === "ROLLBACK") {
      log.rollbacks++;
      if (rollbackFails) throw new Error("made-up: the connection broke during ROLLBACK");
      return { rows: [], rowCount: null };
    }
    if (s.startsWith("SET LOCAL")) return { rows: [], rowCount: null };
    if (/FROM enrich_company_duplicates d WHERE d\.row_id = \$1::bigint$/.test(s)) return { rows: [], rowCount: 0 }; // ROW_READ: nothing held, no mark
    if (s.includes("hashtext(b)")) return { rows: [{ id: 164 }], rowCount: 1 };
    if (s.includes("pg_advisory_xact_lock")) {
      log.locks++;
      if (lockFails) throw Object.assign(new Error("made-up: canceling statement due to lock timeout"), { code: "55P03" });
      return { rows: [{}], rowCount: 1 };
    }
    if (s.startsWith("SELECT b.client_tag, b.base, r.key")) return (log.reads++, { rows: [], rowCount: 0 }); // BASES_READ_SQL: an empty base
    if (s.startsWith("SELECT b.client_tag, b.base, m.key")) return (log.markReads++, { rows: [], rowCount: 0 }); // BASES_MARKS_SQL: no marks
    if (s.startsWith("WITH rel AS")) return (log.settles++, { rows: [{ released: [], marked: false }], rowCount: 1 }); // SETTLE: nothing given up
    if (s.startsWith("INSERT INTO enrich_company_records")) return (log.claims++, { rows: [], rowCount: claimRows });
    log.other.push(s.slice(0, 60));
    throw new Error(`made-up pool: a statement it does not answer (${s.slice(0, 60)})`);
  };
  const pool = {
    query,
    connect: async () => {
      log.connects++;
      return { query, release: (/** @type {unknown} */ e) => log.releases.push(e ? String(/** @type {any} */ (e).message ?? e) : null) };
    },
  };
  return { pool, log };
}

async function partClaimErrors() {
  section("C12t. The street rule's claim on a made-up pool (no database): a base that keeps changing is read again 4 times, then the cell's error; every client handed back (a broken one with its error); a lock that times out is not read again");
  const input = { clientTag: `${PREFIX}FAKE`, rowId: "101", company: "KrTest Fake Bakery", city: "Springfield", state: "IL", domain: null, street: "100 Main St", passes: true, lists: null };
  /** The claim's error (or "no error"), and the pool's counts. */
  const run = async (/** @type {any} */ opts) => {
    const { pool: p, log } = madeUpPool(opts);
    let error = "no error";
    try {
      await claimCompanyRecord(/** @type {any} */ (p), input);
    } catch (e) {
      error = String(/** @type {any} */ (e)?.message ?? e);
    }
    return { error, log };
  };
  const changing = await run({ claimRows: 0 });
  check("a claim whose write changes nothing every time (the base changed under it): read again, 4 transactions in all, each rolled back and its client handed back, then " +
    "'the company's record kept changing while it was read' (the cell's retried error)",
    changing.error === "the company's record kept changing while it was read" && changing.log.connects === 4 && changing.log.begins === 4 && changing.log.claims === 4 &&
      changing.log.rollbacks === 4 && changing.log.commits === 0 && changing.log.releases.length === 4 && changing.log.releases.every((x) => x === null) &&
      changing.log.reads === 4 && changing.log.markReads === 4 && changing.log.other.length === 0, JSON.stringify(changing));
  const claimed = await run({ claimRows: 1 });
  check("a claim that goes through: one transaction, the base read with its marks (the decision's read: records, then the rows' marks by key and website) and read again for the look after it, committed",
    claimed.error === "no error" && claimed.log.connects === 1 && claimed.log.reads === 2 && claimed.log.markReads === 2 && claimed.log.claims === 1 &&
      claimed.log.settles === 1 && claimed.log.commits === 1 && claimed.log.rollbacks === 0 && claimed.log.other.length === 0, JSON.stringify(claimed));
  const broken = await run({ claimRows: 0, rollbackFails: true });
  check("... a ROLLBACK that fails: each client is handed back with its error (the pool drops it, never reuses a client still in a transaction); as many handed back as handed out",
    broken.error === "the company's record kept changing while it was read" && broken.log.connects === 4 && broken.log.releases.length === 4 &&
      broken.log.releases.every((x) => x === "made-up: the connection broke during ROLLBACK"), JSON.stringify(broken.log));
  const locked = await run({ lockFails: true });
  check("a base's lock waited on over 5 s (lock_timeout): the claim's error at once, not read again: one transaction, rolled back, its client handed back",
    /lock timeout/.test(locked.error) && locked.log.connects === 1 && locked.log.locks === 1 && locked.log.rollbacks === 1 && locked.log.claims === 0 &&
      locked.log.releases.length === 1 && locked.log.releases[0] === null, JSON.stringify(locked));
}

async function partLedgerSql() {
  section("C13s. The merge in SQL (one statement, the live path's and the seed's), the reuse count, pruning");
  const tag = `${PREFIX}L`;
  const key = `n1|krtestledger${RUN}|IL|springfield`;
  const base = Date.now();
  const at = (d) => new Date(base - d * DAY).toISOString();
  const f = answerFrom({ value: { company_emails_found: "info@krtest-l.example" }, display: "info@krtest-l.example", at: at(10), rowId: 11 });
  const n = answerFrom({ value: { company_emails_found: "N/A" }, display: "N/A", at: at(5), rowId: 12 });
  const r1 = await recordAnswers(pool, { tag, key, answers: { [FIRST_SEARCH]: f }, days: 90 });
  check("a first answer inserts the company's record, dated by its search", r1?.inserted === true && r1.searched_at === at(10) && same(r1.answers[FIRST_SEARCH], f), JSON.stringify(r1));
  const r2 = await recordAnswers(pool, { tag, key, answers: { [FIRST_SEARCH]: n }, days: 90 });
  check("a later nothing-found answer inside the days keeps the found one (nothing_since), and the date moves: as mergeAnswer",
    r2?.inserted === false && same(r2.answers[FIRST_SEARCH], mergeAnswer(f, n, 90)) && r2.searched_at === at(5), JSON.stringify(r2));
  const r3 = await recordAnswers(pool, { tag, key, answers: { [FIRST_SEARCH]: { ...n, at: at(7) } }, days: 90 });
  check("an older answer leaves the record as it is: nothing written", r3 === null);
  const r4 = await recordAnswers(pool, { tag, key, answers: { [SECOND_SEARCH]: { ...n, at: at(4) } }, days: 90 });
  check("the second search's answer is added beside the first's; searched_at is the newest of the two",
    same(Object.keys(r4?.answers ?? {}).sort(), [FIRST_SEARCH, SECOND_SEARCH]) && r4?.searched_at === at(4) && same(r4.answers[FIRST_SEARCH], r2.answers[FIRST_SEARCH]));
  await countReuse(pool, { tag, key });
  await countReuse(pool, { tag, key });
  const back = await readLedger(pool, { tag, key });
  check("the reuse count, read back", back?.reuses === 2 && back.searched_at === at(4));
  const { rows: batch } = await pool.query(LEDGER_UPSERT, [GENERAL_SEARCH_KIND, JSON.stringify([
    { client_tag: tag, key, searched_at: at(1), answers: { [FIRST_SEARCH]: { ...f, at: at(1), row_id: 13 } } },
    { client_tag: tag, key: `${key}x`, searched_at: at(2), answers: { [SECOND_SEARCH]: { ...n, at: at(2) } } },
  ]), 90]);
  check("several companies in one statement (the seed's): a newer found answer replaces, a new company is inserted",
    batch.length === 2 && batch.find((r) => r.key === key)?.answers?.[FIRST_SEARCH]?.row_id === 13 && batch.find((r) => r.key === `${key}x`)?.inserted === true, JSON.stringify(batch));
  await pool.query(
    `INSERT INTO enrich_search_ledger (kind, client_tag, key, searched_at, answers) VALUES ($1, $2, $3, now() - interval '200 days', $4::jsonb)`,
    [GENERAL_SEARCH_KIND, tag, `${key}old`, JSON.stringify({ [FIRST_SEARCH]: { ...n, at: at(200) } })]
  );
  const p = await pruneAnswers(pool, { days: 90 });
  const old = await one(`SELECT answers, (now() - searched_at) > interval '199 days' AS dated FROM enrich_search_ledger WHERE client_tag = $1 AND key = $2`, [tag, `${key}old`]);
  const recent = await readLedger(pool, { tag, key });
  check("pruning drops the answers of a company not searched for twice the days (at least 180) and keeps its date; a recent one is kept",
    p.keepDays === 180 && p.entries >= 1 && same(old?.answers, {}) && old?.dated === true && Object.keys(recent?.answers ?? {}).length === 2, JSON.stringify({ p, old }));
  check("... and twice the days when that is longer", (await pruneAnswers(pool, { days: 120 })).keepDays === 240);

  // A reviewer takes a row out of a company (fix d): its answers are another company's, so they leave the record.
  const sk = `n1|krtestsplit${RUN}|IL|springfield`;
  await recordAnswers(pool, { tag, key: sk, answers: { [FIRST_SEARCH]: answerFrom({ value: { company_emails_found: "info@krtest-s.example" }, at: at(9), rowId: 21 }) }, days: 90 });
  await recordAnswers(pool, { tag, key: sk, answers: { [SECOND_SEARCH]: answerFrom({ value: { company_emails_found: "N/A" }, at: at(3), rowId: 22 }) }, days: 90 });
  const s1 = await addCompanySplit(pool, { clientTag: tag, key: sk, rowId: 22, note: "made up: not the same company" });
  const left = await readLedger(pool, { tag, key: sk });
  check("a row a reviewer takes out of a company (addCompanySplit): its answers leave the company's record, the others stay, dated by the newest search left",
    s1.added && s1.answers === 1 && Object.keys(left?.answers ?? {}).join() === FIRST_SEARCH && left?.answers?.[FIRST_SEARCH]?.row_id === 21 && left?.searched_at === at(9),
    JSON.stringify({ s1, left }));
  const s2 = await addCompanySplit(pool, { clientTag: tag, key: sk, rowId: 22 });
  check("... a second call changes nothing", !s2.added && s2.answers === 0 && same(await readLedger(pool, { tag, key: sk }), left));
  const s3 = await addCompanySplit(pool, { clientTag: tag, key: sk, rowId: 21 });
  check("... a record left with no answer is dropped", s3.added && s3.answers === 1 && (await readLedger(pool, { tag, key: sk })) === null);
  const kept = await readLedger(pool, { tag, key });
  const s4 = await addCompanySplit(pool, { clientTag: tag, key, rowId: 0 });
  check("a whole company split leaves its record as it is (every row then keys apart, and none reads it)",
    s4.added && s4.answers === 0 && same(await readLedger(pool, { tag, key }), kept));

  // C6's claim taking a deleted own row's company record over gives that row's answers to the new holder (company-records.mjs
  // moveGoneRowAnswers, the statement the claim runs in its transaction): a deleted row has no own row, so C7 would never
  // take them again (the review's D3).
  const gk = `n1|krtestgone${RUN}|IL|springfield`;
  const g31 = { status: "done", value: { company_emails_found: "info@krtest-g.example" }, display: null, at: at(3), found: true, emails: 1, row_id: 501 };
  const g32 = { status: "done", value: { company_emails_found: "N/A" }, display: null, at: at(2), found: false, emails: 0, row_id: 502 };
  await pool.query(`INSERT INTO enrich_search_ledger (kind, client_tag, key, searched_at, answers) VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [GENERAL_SEARCH_KIND, tag, gk, at(2), JSON.stringify({ [FIRST_SEARCH]: g31, [SECOND_SEARCH]: g32 })]);
  const m1 = await moveGoneRowAnswers(pool, { tag, key: gk, from: "501", to: "503" });
  const g1 = await readLedger(pool, { tag, key: gk });
  const m2 = await moveGoneRowAnswers(pool, { tag, key: gk, from: "503", to: "504" });
  const g2 = await readLedger(pool, { tag, key: gk });
  const m3 = await moveGoneRowAnswers(pool, { tag, key: gk, from: "999", to: "504" });
  const m4 = await moveGoneRowAnswers(pool, { tag, key: `${gk}x`, from: "501", to: "504" });
  check("a deleted row's answers go to the row that took its record: row_id the new holder (a number), searched_by the row that searched, kept through a " +
    "second move; another row's answer, the date and the count untouched; a row with no answer there, or no record, changes nothing",
    m1 === 1 && same(g1?.answers?.[FIRST_SEARCH], { ...g31, row_id: 503, searched_by: 501 }) && same(g1?.answers?.[SECOND_SEARCH], g32) && g1?.searched_at === at(2) &&
      g1?.reuses === 0 && m2 === 1 && same(g2?.answers?.[FIRST_SEARCH], { ...g31, row_id: 504, searched_by: 501 }) && m3 === 0 && m4 === 0,
    JSON.stringify({ m1, g1, m2, g2, m3, m4 }));
}

// ── C12s: contacts follow the company's own row (build stage 10), in SQL ────

async function partFollow() {
  section("C12s. Contacts follow the company's own row (build stage 10), in SQL: followOwnRows, the relists, projectContact, promotion");
  const table = async (/** @type {string} */ kind, /** @type {string} */ template) =>
    (await one(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, $2, $3, $4) RETURNING id`, [B, kind, `Follow test ${kind}`, template])).id;
  const tc = await table("companies", "companies_v2");
  const ti = await table("inboxes", "inboxes_v1");
  const tp = await table("people", "people_v1");
  const row = async (/** @type {string} */ t, /** @type {string} */ k, status = "done") =>
    String((await one(`INSERT INTO enrich_rows (table_id, row_key, run_status, claim_token) VALUES ($1, $2, $3, gen_random_uuid()) RETURNING id`, [t, `krtest:${RUN}:f:${k}`, status])).id);
  /** A company row's summary: passes the client's rules, in Springfield, its own made-up website (its listing key's domain). */
  const company = async (/** @type {string} */ id, /** @type {string} */ slug, /** @type {string | null} */ duplicateOf = null) =>
    pool.query(
      `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, city, state, passes, never_contact, outcome, listed, company_key, template, duplicate_of)
       VALUES ($1, $2, $3, 'Google Maps', $4, $5, 'Springfield', 'IL', true, false, $6, false, $7, 'companies_v2', $8)`,
      [id, tc, B, `KrTest Follow ${slug} ${RUN}`, dom(slug), duplicateOf ? "Duplicate of another row" : "No general email found",
        listingKeyOf({ domain: dom(slug), state: "IL", city: "Springfield" }), duplicateOf]
    );
  /** A contact as projected before stage 10: under the row it was found under. */
  const contact = (/** @type {string} */ id, /** @type {string} */ under, /** @type {"general" | "person"} */ kind, /** @type {string} */ email, usable = true) =>
    pool.query(
      `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, email, verdict, usable, held, has_question, outcome)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, true, $9)`,
      [id, under, kind === "general" ? ti : tp, B, kind, email, usable ? "approved" : "rejected", usable,
        kind === "general" ? (usable ? "Approved" : "Rejected by Reoon") : usable ? "Approved email" : "Rejected by Reoon"]
    );
  const placed = async (/** @type {string[]} */ ids) =>
    Object.fromEntries((await all(`SELECT row_id::text AS id, company_row_id::text AS under, moved_from::text AS moved FROM enrich_contacts WHERE row_id = ANY($1::bigint[])`, [ids]))
      .map((r) => [r.id, `${r.under}/${r.moved ?? "-"}`]));
  const summary = (/** @type {string} */ id) =>
    one(`SELECT listed, outcome, general_emails, people_emails, people_total, company_key FROM enrich_companies WHERE row_id = $1`, [id]);

  const O = await row(tc, "own");
  const D = await row(tc, "dup");
  const P = await row(tc, "other");
  await company(O, "fown");
  await company(D, "fdup", O); // marked "Duplicate of row O"
  await company(P, "fother");
  const gd = await row(ti, "gd");
  const pd = await row(tp, "pd");
  const pr = await row(tp, "pr");
  await contact(gd, D, "general", `office@${dom("fdup")}`);
  await contact(pd, D, "person", `pat@${dom("fdup")}`);
  await contact(pr, D, "person", `ray@${dom("fdup")}`, false);
  const found = await placed([gd, pd, pr]);

  const m1 = await followOwnRows(pool, [D]);
  const after1 = await placed([gd, pd, pr]);
  check("a duplicate's General and People summaries go under its own row, each keeping the row it was found under (moved_from)",
    m1.moved === 3 && m1.general === 1 && m1.people === 2 && m1.usableNew === 2 && same(m1.left, [D]) && same(m1.reached, [O]) &&
      same(after1, { [gd]: `${O}/${D}`, [pd]: `${O}/${D}`, [pr]: `${O}/${D}` }), JSON.stringify({ m1, after1 }));
  const m2 = await followOwnRows(pool, [D, O]);
  check("... a second call changes nothing (by the duplicate or by its own row)", m2.moved === 0 && same(await placed([gd, pd, pr]), after1), JSON.stringify(m2));
  const freed1 = await relistLeft(pool, [D]);
  const o1 = await relist(pool, O);
  const sd = await summary(D);
  const so = await summary(O);
  check("the duplicate's counts drop to 0; its own row is listed with them ('General and people emails': 1 general, 1 of 2 people usable)",
    freed1.length === 0 && sd.general_emails === 0 && sd.people_emails === 0 && sd.people_total === 0 && !sd.listed &&
      o1.listed === true && o1.wasListed === false && so.outcome === "General and people emails" && so.general_emails === 1 && so.people_emails === 1 && so.people_total === 2,
    JSON.stringify({ sd, so }));
  const settings = settingsFrom([]);
  const promo = {
    general: (await promotable(pool, { tag: B, kind: "general", limit: 50, settings })).map((x) => [String(x.row_id), String(x.company_row_id)]),
    person: (await promotable(pool, { tag: B, kind: "person", limit: 50, settings })).map((x) => [String(x.row_id), String(x.company_row_id)]),
  };
  check("promotion sees them under the listed own row: the general email and the approved person (not the rejected one)",
    same(promo, { general: [[gd, O]], person: [[pd, O]] }), JSON.stringify(promo));

  // A People row found under the duplicate later, as the worker projects it.
  const p2 = await row(tp, "p2", "running");
  const token = (await one(`SELECT claim_token::text AS t FROM enrich_rows WHERE id = $1`, [p2])).t;
  const pc = await projectContact(pool, {
    rowId: p2, claimToken: token, tableId: tp, clientTag: B, kind: "person",
    values: { person_outcome: "Approved email", use_work_email: `lee@${dom("fdup")}`, company_row: D, question: "made up?", found_by: "aiark", track: "operations" },
  });
  check("projectContact: a contact found later under the duplicate is written under its own row (moved_from the duplicate), which stays listed",
    pc.written && pc.companyRowId === O && pc.movedFrom === D && pc.listed === true && same(await placed([p2]), { [p2]: `${O}/${D}` }) &&
      (await summary(O)).people_emails === 2 && (await summary(D)).people_total === 0, JSON.stringify(pc));

  // The duplicate is no longer one (a takeover, a split, the check off): everything found under it goes back, exactly.
  await pool.query(`UPDATE enrich_companies SET duplicate_of = NULL WHERE row_id = $1`, [D]);
  const m3 = await followOwnRows(pool, [D]);
  const back = await placed([gd, pd, pr, p2]);
  const freed3 = await relistLeft(pool, m3.left);
  const d3 = await relist(pool, D);
  check("unmarked: each goes back under the row it was found under, moved_from cleared (exactly as before the move)",
    m3.moved === 4 && same(m3.left, [O]) && same(m3.reached, [D]) && same(back, { ...found, [p2]: `${D}/-` }), JSON.stringify({ m3, back, found }));
  check("... its own row, listed only with them, is unlisted and gives its listing key up (relistLeft), and the row is listed again",
    freed3.length === 1 && freed3[0].clientTag === B && freed3[0].except === O && freed3[0].key === listingKeyOf({ domain: dom("fown"), state: "IL", city: "Springfield" }) &&
      (await summary(O)).listed === false && (await summary(O)).general_emails === 0 && d3.listed === true && (await summary(D)).outcome === "General and people emails",
    JSON.stringify({ freed3, o: await summary(O), d: await summary(D) }));

  // A mark not settled: the own row is itself a duplicate now (a takeover until the rows' next passes).
  await pool.query(`UPDATE enrich_companies SET duplicate_of = $2 WHERE row_id = $1`, [D, O]);
  await pool.query(`UPDATE enrich_companies SET duplicate_of = $2 WHERE row_id = $1`, [O, P]);
  const m4 = await followOwnRows(pool, [D]);
  const p3 = await row(tp, "p3", "running");
  const token3 = (await one(`SELECT claim_token::text AS t FROM enrich_rows WHERE id = $1`, [p3])).t;
  const pc3 = await projectContact(pool, {
    rowId: p3, claimToken: token3, tableId: tp, clientTag: B, kind: "person",
    values: { person_outcome: "Approved email", use_work_email: `kim@${dom("fdup")}`, company_row: D, question: "made up?", found_by: "aiark" },
  });
  check("its own row itself a duplicate: the contacts wait under the row they were found under (never listed), new ones too",
    m4.moved === 0 && same(await placed([gd]), { [gd]: `${D}/-` }) && pc3.companyRowId === D && pc3.movedFrom === null, JSON.stringify({ m4, pc3 }));

  // A row deleted after its contacts moved: they stay under the own row, and nothing fails.
  await pool.query(`UPDATE enrich_companies SET duplicate_of = NULL WHERE row_id = $1`, [O]);
  await followOwnRows(pool, [D]);
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [D]);
  const m5 = await followOwnRows(pool, [O]);
  check("a found row deleted (its summary gone): its contacts stay under the own row, moved_from kept, and nothing fails",
    m5.moved === 0 && same(await placed([gd, pd]), { [gd]: `${O}/${D}`, [pd]: `${O}/${D}` }), JSON.stringify(m5));

  const tokenOf = async (/** @type {string} */ id) => (await one(`SELECT claim_token::text AS t FROM enrich_rows WHERE id = $1`, [id])).t;
  const personValues = (/** @type {string} */ foundUnder, /** @type {string} */ email) =>
    ({ person_outcome: "Approved email", use_work_email: email, company_row: foundUnder, question: "made up?", found_by: "aiark", track: "operations" });

  // A contact written while its found row's mark is being written in another transaction (the backfill's page: the mark,
  // followOwnRows, then the commit): the write waits for the found row's lock, and Postgres then reads that row again with
  // its mark but not the own row the mark names, so the write lands under the found row. projectContact reads the marks
  // again once its write is in, and follows them.
  const RO = await row(tc, "race-own");
  const RD = await row(tc, "race-dup");
  await company(RO, "frown");
  await company(RD, "frdup");
  const rp = await row(tp, "race-p", "running");
  const rpToken = await tokenOf(rp);
  const marker = await pool.connect();
  let waited = false;
  /** @type {any} */
  let inTx = null;
  /** @type {any} */
  let raced = null;
  try {
    await marker.query("BEGIN");
    await marker.query(`UPDATE enrich_companies SET duplicate_of = $2 WHERE row_id = $1`, [RD, RO]);
    inTx = await followOwnRows(marker, [RD]);
    const write = projectContact(pool, { rowId: rp, claimToken: rpToken, tableId: tp, clientTag: B, kind: "person", values: personValues(RD, `max@${dom("frdup")}`) });
    for (let i = 0; i < 75 && !waited; i++) {
      await new Promise((r) => setTimeout(r, 40));
      waited = (await one(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO enrich_contacts AS c%'`
      )).n > 0;
    }
    await marker.query("COMMIT");
    raced = await write;
  } catch (e) {
    await marker.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    marker.release();
  }
  check("a contact written while its found row's mark is written elsewhere (the write waited for the row's lock): under the own row once the write is in, moved_from the found row; the own row listed with it, nothing left under the duplicate",
    waited && inTx?.moved === 0 && raced?.written === true && raced.companyRowId === RO && raced.movedFrom === RD && raced.listed === true &&
      same(await placed([rp]), { [rp]: `${RO}/${RD}` }) && (await summary(RD)).people_total === 0 && (await summary(RO)).listed === true,
    JSON.stringify({ waited, inTx, raced, placed: await placed([rp]), d: await summary(RD), o: await summary(RO) }));

  // A takeover projected out of order: the own row parked in error, its first duplicate takes the company over in its
  // pass (the record and the marks as claimCompanyRecord leaves them, the second duplicate queued), and the second
  // duplicate, which pays for nothing, finishes first while the new own row's summary still says it is a duplicate.
  const KEY = `n1|krtestfollowtakeover${RUN}|IL|springfield`;
  const TO = await row(tc, "tk-own");
  const T1 = await row(tc, "tk-one");
  const T2 = await row(tc, "tk-two");
  /** A pass of a company row ending: its summary projected as the worker projects it (projectCompanyV2), then finished. */
  const projectCo = async (/** @type {string} */ id, /** @type {string} */ slug, /** @type {string | null} */ duplicateOf, failed = false) => {
    await pool.query(`UPDATE enrich_rows SET run_status = 'running', claim_token = gen_random_uuid() WHERE id = $1`, [id]);
    const r = await projectCompanyV2(pool, {
      rowId: id, claimToken: await tokenOf(id), tableId: tc, clientTag: B, failed,
      values: {
        company: `KrTest Takeover ${RUN}`, use_domain: dom(slug), use_city: "Springfield", use_state: "IL", passes_filters: true,
        company_outcome: duplicateOf ? "Duplicate of another row" : "No general email found", ...(duplicateOf ? { [DUPLICATE_COLUMN]: { row_id: Number(duplicateOf) } } : {}),
      },
    });
    await pool.query(`UPDATE enrich_rows SET run_status = $2 WHERE id = $1`, [id, failed ? "error" : "done"]);
    return r;
  };
  await projectCo(TO, "ftkown", null);
  await projectCo(T1, "ftkone", TO);
  await projectCo(T2, "ftktwo", TO);
  const tg = await row(ti, "tk-g");
  const tpp = await row(tp, "tk-p");
  await projectContact(pool, {
    rowId: tg, claimToken: await tokenOf(tg), tableId: ti, clientTag: B, kind: "general",
    values: { inbox_outcome: "Approved", general_email: `office@${dom("ftkone")}`, company_row: T1, question: "made up?", found_in: "aiark" },
  });
  await projectContact(pool, { rowId: tpp, claimToken: await tokenOf(tpp), tableId: tp, clientTag: B, kind: "person", values: personValues(T2, `sam@${dom("ftktwo")}`) });
  await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [B, KEY, TO]);
  await pool.query(`INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id, passes) VALUES ($1, $3, $4, $2, true), ($5, $3, $4, $2, true)`, [T1, TO, B, KEY, T2]);
  const tkBefore = await placed([tg, tpp]);
  await projectCo(TO, "ftkown", null, true); // parked in error
  await pool.query(`UPDATE enrich_company_records SET row_id = $3 WHERE client_tag = $1 AND key = $2`, [B, KEY, T1]); // the takeover
  await pool.query(`INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id, passes) VALUES ($1, $2, $3, $4, true)`, [TO, B, KEY, T1]);
  await pool.query(`DELETE FROM enrich_company_duplicates WHERE row_id = $1`, [T1]);
  await pool.query(`UPDATE enrich_company_duplicates SET holder_row_id = $2 WHERE row_id = $1`, [T2, T1]); // the second duplicate's claim
  await projectCo(T2, "ftktwo", T1);
  const tkWaiting = await placed([tg, tpp]);
  const marks = await keyDuplicateRows(pool, T1);
  const t1p = await projectCo(T1, "ftkone", null);
  const tkAfter = await placed([tg, tpp]);
  const promoted = (await promotable(pool, { tag: B, kind: "person", limit: 50, settings: settingsFrom([]) })).map((x) => [String(x.row_id), String(x.company_row_id)]);
  check("(setup) a takeover's company: the own row's two duplicates, their general email and person listed under it",
    same(tkBefore, { [tg]: `${TO}/${T1}`, [tpp]: `${TO}/${T2}` }) && same(tkWaiting[tg], `${TO}/${T1}`), JSON.stringify({ tkBefore, tkWaiting }));
  check("the second duplicate projected first, while the new own row still reads as a duplicate: its person waits under it, never listed",
    same(tkWaiting[tpp], `${T2}/-`) && (await summary(T2)).listed === false, JSON.stringify(tkWaiting));
  check("keyDuplicateRows: the rows marked under the company a row holds (the old own row and the second duplicate), none for a row that holds none",
    same(marks, [TO, T2]) && same(await keyDuplicateRows(pool, T2), []) && same(await keyDuplicateRows(pool, "0"), []), JSON.stringify(marks));
  check("then the new own row's projection takes both: its own general email back from the old own row and the person that waited under the second duplicate (moved_from it); listed with both",
    t1p.written && t1p.moved === 2 && same(tkAfter, { [tg]: `${T1}/-`, [tpp]: `${T1}/${T2}` }) && t1p.listed === true && t1p.outcome === "General and people emails" &&
      (await summary(T2)).people_total === 0 && (await summary(TO)).general_emails === 0 && (await summary(TO)).people_total === 0,
    JSON.stringify({ t1p, tkAfter, t2: await summary(T2), to: await summary(TO) }));
  check("... and promotion sees the person under it", promoted.some(([id, under]) => id === tpp && under === T1), JSON.stringify(promoted));
}

// ── D: CLAUDE.md's C6 and C7 sections (build stage 11) ──────────────────────

const repoPath = (/** @type {string} */ p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const repoText = (/** @type {string} */ p) => readFileSync(repoPath(p), "utf8");
const DOCS = repoText("CLAUDE.md");
const DOC_SECTIONS = Object.freeze({
  c6: "### Duplicate rows (C6, migration 164, 2026-12-17)",
  c7: "### The 3-month general email rule (C7, migration 164, 2026-12-17)",
  deploy: "### C6 and C7: what writes what, the bulk write limit and the deploy order (migration 164)",
});
/** The file map's heading line for C6 and C7 in "Key Files". */
const FILE_MAP_HEAD = "── Duplicate rows and the 3-month general email rule (C6 and C7, 164";

/** A section of CLAUDE.md: from its heading to the next heading of its level or above. */
function docSection(/** @type {string} */ title) {
  const start = DOCS.indexOf(title);
  if (start < 0) return "";
  const rest = DOCS.slice(start + title.length);
  const end = rest.search(/\n#{1,3} /);
  return title + (end < 0 ? rest : rest.slice(0, end));
}
const docParts = () => /** @type {Record<keyof typeof DOC_SECTIONS, string>} */ (Object.fromEntries(Object.entries(DOC_SECTIONS).map(([k, t]) => [k, docSection(t)])));

/** The statements of a section's sql block, one a line, its comments left out. */
function docStatements(/** @type {string} */ part) {
  const block = /```sql\n([\s\S]*?)```/.exec(part)?.[1] ?? "";
  return block.split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("--"));
}

/** A top-level bullet of a section ("- **<lead>..."), to the next top-level bullet. */
function docBullet(/** @type {string} */ part, /** @type {string} */ lead) {
  const i = part.indexOf(`\n- **${lead}`);
  if (i < 0) return "";
  const j = part.indexOf("\n- ", i + 3);
  return part.slice(i, j < 0 ? undefined : j);
}

/** The flags a bullet gives a script (not node's, tsc's or railway's). */
const docFlags = (/** @type {string} */ text) =>
  [...new Set([...text.matchAll(/(?<![\w-])--([a-zA-Z][a-zA-Z-]*)/g)].map((m) => m[1]))].filter((f) => !["env-file", "noEmit", "service"].includes(f));

/** A script's own flags: its KNOWN set. */
function scriptFlags(/** @type {string} */ file) {
  const m = /const KNOWN = new Set\(\[([^\]]*)\]\)/.exec(repoText(file));
  return new Set((m?.[1] ?? "").split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean));
}

/** The paths the file map lists for C6 and C7. */
function docFileMap() {
  const start = DOCS.indexOf(FILE_MAP_HEAD);
  if (start < 0) return [];
  return DOCS.slice(start, DOCS.indexOf("```", start)).split("\n").slice(1).map((l) => l.trim()).filter(Boolean).map((l) => l.split(/\s+-\s+/)[0]);
}

/** The tables a module's own statements write (INSERT INTO, UPDATE, DELETE FROM). */
const writesOf = (/** @type {string} */ src) =>
  [...new Set([...src.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)\b/g)].map((m) => m[1]))].sort();

function partDocs() {
  section("D1. CLAUDE.md's C6 and C7 sections: there once each, the deploy order, the file map, every file and flag they name, the capabilities, the settings and the engine's writes");
  const parts = docParts();
  check("the three sections are there, each once", Object.values(DOC_SECTIONS).every((t) => DOCS.indexOf(t) >= 0 && DOCS.indexOf(t) === DOCS.lastIndexOf(t)),
    Object.values(DOC_SECTIONS).filter((t) => DOCS.indexOf(t) < 0).join(" | "));

  const order = docBullet(parts.deploy, "Deploy order");
  const gos = ["**Go 1: migration 164**", "**Go 2: the enrich-worker upload**", "**Go 3: the push to main.**", "**Go 4: the recompile.**", "**Go 5: the seed,**",
    "**Go 6: the backfill's `--apply"];
  const at = gos.map((g) => order.indexOf(g));
  const limit = order.indexOf("**The bulk write limit,**");
  const review = order.indexOf("**The backfill's dry run**");
  check("the deploy order: gos 1 to 6 once each and in order (164, the worker, the push, the recompile, the seed, the backfill); the bulk write limit before go 4, the review before go 6",
    at.every((i, n) => i >= 0 && order.indexOf(gos[n], i + 1) < 0 && (n === 0 || i > at[n - 1])) && limit > at[2] && limit < at[3] && review > at[4] && review < at[5],
    JSON.stringify({ at, limit, review }));
  check("... the quick gate comes before go 1, and nothing is left to renumber (164 is final)", order.indexOf("**Before the push:**") >= 0 && order.indexOf("**Before the push:**") < at[0] &&
    !/renumber/.test(order));

  const files = docFileMap();
  const absent = files.filter((f) => !existsSync(repoPath(f)));
  const wanted = ["supabase/migrations/164_company_records_search_ledger.sql", "scripts/lib/enrich/company-key.mjs", "scripts/lib/enrich/company-key-lists.mjs",
    "scripts/lib/enrich/company-records.mjs", "scripts/lib/enrich/search-ledger.mjs", "scripts/lib/enrich/headroom.mjs", "scripts/recompile-pipeline-tables.mjs",
    "scripts/mark-duplicate-companies.mjs", "scripts/seed-search-ledger.mjs", "src/lib/enrich/search-ledger.ts", "scripts/test-company-records.mjs",
    "scripts/lib/enrich/company-street.mjs", "scripts/test-duplicate-backfill.mjs"];
  check("the file map lists the C6 and C7 files, each in the repository", files.length >= wanted.length && absent.length === 0 && wanted.every((f) => files.includes(f)),
    JSON.stringify({ absent, missing: wanted.filter((f) => !files.includes(f)) }));
  const named = [...new Set([...Object.values(parts).join("\n").matchAll(/`((?:scripts|src|supabase)\/[\w./-]+\.(?:mjs|mts|ts|tsx|sql))`/g)].map((m) => m[1]))];
  check("every file path the three sections name is in the repository", named.length >= 10 && named.every((f) => existsSync(repoPath(f))),
    named.filter((f) => !existsSync(repoPath(f))).join(", ") || String(named.length));

  const backfill = scriptFlags("scripts/mark-duplicate-companies.mjs");
  const seed = scriptFlags("scripts/seed-search-ledger.mjs");
  const recompile = scriptFlags("scripts/recompile-pipeline-tables.mjs");
  /** @type {Array<[string, string, Set<string>]>} */
  const uses = [
    ["the backfill (C6's \"Today's duplicates\")", docBullet(parts.c6, "Today's duplicates"), backfill],
    ["the backfill (C6's statements)", docBullet(parts.c6, "The statements"), backfill],
    ["the seed (C7's \"The seed\")", docBullet(parts.c7, "The seed"), seed],
    ["the recompile (\"The recompile\")", docBullet(parts.deploy, "The recompile"), recompile],
    ["the deploy order (any of the three)", order, new Set([...backfill, ...seed, ...recompile])],
  ];
  for (const [what, text, known] of uses) {
    const flags = docFlags(text);
    check(`every flag the docs give ${what} is one the script knows`, text.length > 0 && flags.length > 0 && flags.every((f) => known.has(f)),
      `${flags.filter((f) => !known.has(f)).join(", ") || "none named"}`);
  }

  const worker = repoText("scripts/enrich-worker.mjs");
  const workerCheck = docBullet(parts.deploy, "The worker check");
  check("the capabilities the sections name are the worker's: company_records, general_search and company_records_street (the street rule, option B), " +
    "pushed onto its heartbeat",
    COMPANY_RECORDS_CAPABILITY === "company_records" && GENERAL_SEARCH_CAPABILITY === "general_search" && COMPANY_STREET_CAPABILITY === "company_records_street" &&
      /CAPABILITIES\.push\(COMPANY_RECORDS_CAPABILITY\);/.test(worker) && /CAPABILITIES\.push\(GENERAL_SEARCH_CAPABILITY\);/.test(worker) &&
      /CAPABILITIES\.push\(COMPANY_STREET_CAPABILITY\);/.test(worker) &&
      order.includes("`company_records`") && order.includes("`general_search`") && order.includes("`company_records_street`") &&
      workerCheck.includes("`general_search` for the seed") && workerCheck.includes("`company_records_street`"));
  const scripts = ["scripts/recompile-pipeline-tables.mjs", "scripts/mark-duplicate-companies.mjs", "scripts/seed-search-ledger.mjs"].map(repoText);
  check("... and since the street rule's website refinement company_records_site: pushed onto the heartbeat, asked by the backfill alone (never the recompile or the seed), " +
    "named in the deploy order and the worker check",
    COMPANY_SITE_CAPABILITY === "company_records_site" && /CAPABILITIES\.push\(COMPANY_SITE_CAPABILITY\);/.test(worker) && scripts[1].includes("COMPANY_SITE_CAPABILITY") &&
      !scripts[0].includes("COMPANY_SITE_CAPABILITY") && !scripts[2].includes("COMPANY_SITE_CAPABILITY") && order.includes("`company_records_site`") &&
      workerCheck.includes("`company_records_site`"), JSON.stringify({ worker: /COMPANY_SITE_CAPABILITY/.test(worker), workerCheck: workerCheck.slice(0, 300) }));
  check("... and the scripts ask for them as the worker check says (the recompile and the backfill all three, the seed general_search alone)",
    [0, 1].every((i) => scripts[i].includes("COMPANY_RECORDS_CAPABILITY") && scripts[i].includes("GENERAL_SEARCH_CAPABILITY") && scripts[i].includes("COMPANY_STREET_CAPABILITY")) &&
      scripts[2].includes("GENERAL_SEARCH_CAPABILITY") && !scripts[2].includes("COMPANY_RECORDS_CAPABILITY") && !scripts[2].includes("COMPANY_STREET_CAPABILITY"));
  // C8 (on main before the street rule): the recompile adds the Facebook steps, so it asks for facebook_emails too, third
  // in its order, before the street rule; the backfill and the seed never do. The worker check bullet names the order.
  const requiredOf = (/** @type {string} */ src) =>
    [...(/const REQUIRED = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(src)?.[1] ?? "").matchAll(/capability: ([A-Z_]+)/g)].map((m) => m[1]);
  check("... the recompile also facebook_emails (C8: the Facebook steps it adds) and facebook_rules_v2 (the C8 fix: their rules 2's inputs), asked third and fourth, " +
    "before the street rule; the backfill and the seed never; the worker check names them and the order, and the worker pushes them",
    same(requiredOf(scripts[0]), ["COMPANY_RECORDS_CAPABILITY", "GENERAL_SEARCH_CAPABILITY", "FACEBOOK_CAPABILITY", "FACEBOOK_RULES_CAPABILITY", "COMPANY_STREET_CAPABILITY"]) &&
      !scripts[1].includes("FACEBOOK_CAPABILITY") && !scripts[2].includes("FACEBOOK_CAPABILITY") && /CAPABILITIES\.push\(FACEBOOK_CAPABILITY\);/.test(worker) &&
      /CAPABILITIES\.push\(FACEBOOK_RULES_CAPABILITY\);/.test(worker) &&
      workerCheck.replace(/\s+/g, " ").includes("and `facebook_emails` and `facebook_rules_v2` too for the recompile") &&
      workerCheck.replace(/\s+/g, " ").includes("in the order `company_records`, `general_search`, `facebook_emails`, `facebook_rules_v2`, `company_records_street`"),
    JSON.stringify({ recompile: requiredOf(scripts[0]), workerCheck }));

  const D = SETTINGS_DEFAULTS.company_pipeline;
  const mig = docBullet(parts.deploy, "Migration 164");
  check("the settings as the docs give them: duplicates off for no client, 90 days, 118 GiB",
    D.duplicates.enabled === false && D.duplicates.tags.length === 0 && D.general_search_days === 90 && D.bulk_write_limit_gib === 118 &&
      mig.includes("`{enabled: false, tags: []}`") && mig.includes("`general_search_days` 90") && mig.includes("`bulk_write_limit_gib` 118"));
  check("... and their ranges: days 0 to 3650, the limit 1 to 100,000",
    COMPANY_RECORD_RANGES.general_search_days.min === 0 && COMPANY_RECORD_RANGES.general_search_days.max === 3650 && parts.c7.includes("from 0 to 3650") &&
      COMPANY_RECORD_RANGES.bulk_write_limit_gib.min === 1 && COMPANY_RECORD_RANGES.bulk_write_limit_gib.max === 100_000 && parts.deploy.includes("1 to 100,000"));

  const engine = repoText("scripts/lib/enrich/engine.mjs");
  const ledger = repoText("scripts/lib/enrich/search-ledger.mjs");
  const writes = docBullet(parts.deploy, "What writes what");
  const engineLine = /\n {2}- \*The engine\*[^\n]*(?:\n {4}[^\n]*)*/.exec(writes)?.[0] ?? "";
  check("the engine's writes, as the docs give them, are the code's: its own statements write enrich_memory, and the rule it runs writes enrich_search_ledger",
    same(writesOf(engine), ["enrich_memory"]) && same(writesOf(ledger), ["enrich_search_ledger"]) && /import \{ generalSearchPass \} from "\.\/search-ledger\.mjs";/.test(engine) &&
      engineLine.includes("`enrich_memory`") && engineLine.includes("`enrich_search_ledger`") &&
      /Its writes are the shared memory of paid answers \(enrich_memory, below\) and,/.test(engine) && /\(enrich_search_ledger, C7/.test(engine),
    JSON.stringify({ engine: writesOf(engine), ledger: writesOf(ledger), line: engineLine.slice(0, 120) }));
}

async function partDocsSql() {
  section("D2. The statements in CLAUDE.md's C6 and C7 sections, each in a rolled-back transaction (TAG and KEY made up)");
  const parts = docParts();
  const c6 = docStatements(parts.c6);
  const c7 = docStatements(parts.c7);
  const dep = docStatements(parts.deploy);
  const find = (/** @type {string[]} */ list, /** @type {(x: string) => boolean} */ f) => list.find(f) ?? null;
  const sql = {
    state: find(c6, (x) => x.startsWith("SELECT value->'duplicates'")),
    on: find(c6, (x) => x.includes("'{duplicates}'") && x.includes(`'["TAG"]'`)),
    offOne: find(c6, (x) => x.includes("'{duplicates,tags}'") && x.includes("t <> 'TAG'")),
    offAll: find(c6, (x) => x.includes("'{duplicates,enabled}', 'false'")),
    audit: find(c6, (x) => x.includes("FROM audit_logs")),
    ownRows: find(c6, (x) => x.includes("FROM enrich_company_records GROUP BY")),
    marked: find(c6, (x) => x.includes("FROM enrich_company_duplicates GROUP BY")),
    oneClient: find(c6, (x) => x.includes("listed_duplicates")),
    moved: find(c6, (x) => x.includes("FROM enrich_contacts WHERE moved_from IS NOT NULL")),
    split: find(c6, (x) => x.startsWith("INSERT INTO enrich_company_splits")),
    unsplit: find(c6, (x) => x.startsWith("DELETE FROM enrich_company_splits")),
    requeue: find(c6, (x) => x.startsWith("UPDATE enrich_rows")),
    daysOff: find(c7, (x) => x.includes("'{general_search_days}', '0'")),
    daysOn: find(c7, (x) => x.includes("'{general_search_days}', '90'")),
    record: find(c7, (x) => x.includes("client_tag = 'TAG' AND key = 'KEY'")),
    perClient: find(c7, (x) => x.includes("searched_last_day")),
    stamp: find(c7, (x) => x.includes("key = 'shared_sites'")),
    workers: find(dep, (x) => x.includes("FROM enrich_worker_state")),
    size: find(dep, (x) => x.includes("pg_ls_waldir()")),
    limit: find(dep, (x) => x.includes("'{bulk_write_limit_gib}'")),
    objects: find(dep, (x) => x.includes("to_regclass('public.enrich_company_records')")),
    // The street rule's (option B) read-only checks before any go.
    state0: find(dep, (x) => x.includes("AS dup_of") && x.includes("AS switch")),
    withStreet: find(dep, (x) => x.includes("AS with_street")),
    // The C6 review's D2 (the rows parked for the street input queued once it is back) and D5 (the next day's C7 check).
    requeueStreet: find(dep, (x) => x.startsWith("UPDATE enrich_rows") && x.includes("needs the street input")),
    taken: find(dep, (x) => x.includes("reused_search")),
  };
  const allFound = Object.values(sql).every(Boolean);
  check("the sections hold their statements, each once: 12 for C6, 5 for C7, 8 for the deploy",
    c6.length === 12 && c7.length === 5 && dep.length === 8 && allFound && new Set(Object.values(sql)).size === 25,
    JSON.stringify({ c6: c6.length, c7: c7.length, deploy: dep.length, missing: Object.entries(sql).filter(([, v]) => !v).map(([k]) => k) }));
  if (!allFound) return;

  const TAG = `${PREFIX}DOC`;
  const OTHER = `${PREFIX}DOC2`;
  const name = `KrTest Doc ${RUN}`;
  const KEY = `n1|${cleanCompanyName(name)}|IL|springfield`;
  const ours = (/** @type {string | null} */ x) => String(x).replaceAll("'TAG'", `'${TAG}'`).replaceAll('"TAG"', `"${TAG}"`)
    .replaceAll("'KEY'", `'${KEY}'`).replaceAll("'KEY|r'", `'${KEY}|r'`).replaceAll("'KEY|s'", `'${KEY}|s'`);
  const other = (/** @type {string} */ x) => ours(x).replaceAll(`"${TAG}"`, `"${OTHER}"`);
  const c = await pool.connect();
  const cp = async () => (await c.query(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`)).rows[0]?.value ?? null;
  const read = (/** @type {any} */ value) => settingsFrom([{ key: "company_pipeline", value }]);
  /** Runs f in a transaction that is always rolled back, with a company_pipeline row to work on. */
  const fresh = async (/** @type {() => Promise<any>} */ f) => {
    await c.query("BEGIN");
    try {
      await c.query(`INSERT INTO enrich_settings (key, value) VALUES ('company_pipeline', $1::jsonb) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(SETTINGS_DEFAULTS.company_pipeline)]);
      return await f();
    } finally {
      await c.query("ROLLBACK");
    }
  };
  try {
    const committed = await cp();
    const before = await fresh(cp);
    const st = await fresh(async () => (await c.query(sql.state)).rows);
    check("the state: one row, with the duplicate check and 164's other two settings", st.length === 1 && "duplicates" in st[0] && "general_search_days" in st[0] && "bulk_write_limit_gib" in st[0],
      JSON.stringify(st));

    const on = await fresh(async () => {
      await c.query(other(sql.on));
      await c.query(ours(sql.on));
      await c.query(ours(sql.on)); // twice: listed once
      return cp();
    });
    const wasTags = Array.isArray(before?.duplicates?.tags) ? before.duplicates.tags : [];
    const sOn = read(on);
    check("on for one more client: enabled, its tag listed once beside the others (sorted), the switch on for it",
      on.duplicates.enabled === true && flagOn(sOn, "company_duplicates", TAG) && flagOn(sOn, "company_duplicates", OTHER) &&
        on.duplicates.tags.filter((t) => t === TAG).length === 1 && wasTags.every((t) => on.duplicates.tags.includes(t)) &&
        same(on.duplicates.tags, [...on.duplicates.tags].sort()), JSON.stringify(on.duplicates));
    check("... every other key of company_pipeline kept", same({ ...on, duplicates: null }, { ...before, duplicates: null }));

    const offOne = await fresh(async () => {
      await c.query(other(sql.on));
      await c.query(ours(sql.on));
      await c.query(ours(sql.offOne));
      return cp();
    });
    const sOff = read(offOne);
    check("off for one client: its tag out, the others kept, still on for them", !offOne.duplicates.tags.includes(TAG) && offOne.duplicates.enabled === true &&
      !flagOn(sOff, "company_duplicates", TAG) && flagOn(sOff, "company_duplicates", OTHER), JSON.stringify(offOne.duplicates));

    const offAll = await fresh(async () => {
      await c.query(ours(sql.on));
      await c.query(sql.offAll);
      return cp();
    });
    check("off for every client: enabled false, the list kept, off for each", offAll.duplicates.enabled === false && offAll.duplicates.tags.includes(TAG) &&
      !flagOn(read(offAll), "company_duplicates", TAG), JSON.stringify(offAll.duplicates));

    const reads = await fresh(async () => {
      const state0 = async () => (await c.query(sql.state0)).rows;
      const before0 = await state0();
      const t = (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Docs test', 'companies_v2') RETURNING id`, [TAG])).rows[0].id;
      const row = async (k) => (await c.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [t, `krtest:${RUN}:${k}`])).rows[0].id;
      const own = await row("own");
      const dup = await row("dup");
      for (const [id, duplicateOf] of [[own, null], [dup, own]]) {
        await c.query(
          `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, city, state, outcome, template, duplicate_of)
           VALUES ($1, $2, $3, 'Google Maps', $4, NULL, 'Springfield', 'IL', 'Not worked out', 'companies_v2', $5)`,
          [id, t, TAG, name, duplicateOf]
        );
      }
      await c.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [TAG, KEY, own]);
      // The street rule (option B): the own row holds its street's record too (K is its alias while one street is live).
      await c.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [TAG, `${KEY}|a100mainst`, own]);
      await c.query(`INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id, passes, recheck_at) VALUES ($1, $2, $3, $4, true, now())`, [dup, TAG, KEY, own]);
      await c.query(`INSERT INTO enrich_search_ledger (kind, client_tag, key, searched_at, answers, reuses) VALUES ('general_email', $1, $2, now(), '{}'::jsonb, 2)`, [TAG, KEY]);
      // A person found under the duplicate, listed under its own row (stage 10).
      const person = await row("person");
      await c.query(
        `INSERT INTO enrich_contacts (row_id, company_row_id, moved_from, table_id, client_tag, kind, email, verdict, usable, outcome)
         VALUES ($1, $2, $3, $4, $5, 'person', $6, 'approved', true, 'Approved email')`,
        [person, own, dup, t, TAG, `pat@krtest-doc-${RUN}.example`]
      );
      const mine = (/** @type {any[]} */ rows) => rows.find((r) => r.client_tag === TAG) ?? null;
      // Two made-up heartbeats seen now: one listing every capability the statement reads, one without the street rule's.
      const allCaps = [COMPANY_RECORDS_CAPABILITY, GENERAL_SEARCH_CAPABILITY, COMPANY_STREET_CAPABILITY, COMPANY_SITE_CAPABILITY, "facebook_emails"];
      for (const [id, caps] of [[`krtest-worker-all-${RUN}`, allCaps], [`krtest-worker-old-${RUN}`, allCaps.filter((x) => x !== COMPANY_STREET_CAPABILITY)]]) {
        await c.query(`INSERT INTO enrich_worker_state (id, started_at, last_seen, info) VALUES ($1, now(), now(), $2::jsonb)`, [id, JSON.stringify({ capabilities: caps })]);
      }
      return {
        audit: (await c.query(sql.audit)).rows,
        ownRows: mine((await c.query(sql.ownRows)).rows),
        marked: mine((await c.query(sql.marked)).rows),
        oneClient: (await c.query(ours(sql.oneClient))).rows,
        moved: mine((await c.query(sql.moved)).rows),
        record: (await c.query(ours(sql.record))).rows,
        perClient: mine((await c.query(sql.perClient)).rows),
        stamp: (await c.query(sql.stamp)).rows,
        workers: (await c.query(sql.workers)).rows,
        size: (await c.query(sql.size)).rows,
        objects: (await c.query(sql.objects)).rows,
        state0: [before0, await state0()],
      };
    });
    check("the counts read the made-up client's own row (one row, two records: its bare key and its street's), its mark waiting to be looked at again, and one duplicate never listed",
      Number(reads.ownRows?.own_rows) === 1 && Number(reads.ownRows?.records) === 2 && Number(reads.ownRows?.bare) === 1 && Number(reads.ownRows?.street) === 1 &&
        Number(reads.ownRows?.split) === 0 && Number(reads.ownRows?.no_place) === 0 && Number(reads.marked?.marked) === 1 && Number(reads.marked?.to_recheck) === 1 &&
        reads.oneClient.length === 1 && Number(reads.oneClient[0].duplicates) === 1 && Number(reads.oneClient[0].listed_duplicates) === 0,
      JSON.stringify({ ownRows: reads.ownRows, marked: reads.marked, oneClient: reads.oneClient }));
    const [s0, s1] = reads.state0;
    const grew = (/** @type {string} */ k) => Number(s1?.[0]?.[k]) - Number(s0?.[0]?.[k]);
    check("before any go of the street rule, what is written is counted (here the made-up client's two records, its mark, its duplicate_of and its moved contact) beside the switch as stored",
      s0.length === 1 && s1.length === 1 && grew("records") === 2 && grew("marks") === 1 && grew("splits") === 0 && grew("dup_of") === 1 && grew("moved") === 1 &&
        same(s1[0].switch, before?.duplicates ?? null), JSON.stringify({ s0, s1 }));
    check("the contacts listed under a company's own row that were found under its duplicate, per client (stage 10)",
      Number(reads.moved?.general) === 0 && Number(reads.moved?.people) === 1, JSON.stringify(reads.moved));
    check("one company's record, and the record per client (its takings, searched in the last day)",
      reads.record.length === 1 && reads.record[0].reuses === 2 && Number(reads.perClient?.companies) === 1 && Number(reads.perClient?.reuses) === 2 &&
        Number(reads.perClient?.searched_last_day) === 1, JSON.stringify({ record: reads.record, perClient: reads.perClient }));
    check("the other reads run: who switched it, the shared websites' stamp, the workers seen in the last 2 minutes",
      Array.isArray(reads.audit) && reads.stamp.length <= 1 && Array.isArray(reads.workers));
    const beat = (/** @type {string} */ kind) => reads.workers.find((w) => w.id === `krtest-worker-${kind}-${RUN}`) ?? null;
    const flags = (/** @type {any} */ w) => (w ? Object.entries(w).filter(([k]) => k !== "id" && k !== "last_seen") : []);
    check("... the workers read names each capability it asks for (the website refinement's company_records_site too): a heartbeat listing them all reads true in each column, one without the street rule's reads false there alone",
      flags(beat("all")).length >= 5 && flags(beat("all")).every(([, v]) => v === true) && beat("old")?.[COMPANY_STREET_CAPABILITY] === false &&
        beat("all")?.[COMPANY_SITE_CAPABILITY] === true &&
        flags(beat("old")).every(([k, v]) => v === (k !== COMPANY_STREET_CAPABILITY)), JSON.stringify([beat("all"), beat("old")]));
    check("what the bulk write limit compares: the database and its WAL, in GiB", reads.size.length === 1 && Number(reads.size[0].db_gib) > 0 && Number(reads.size[0].wal_gib) >= 0,
      JSON.stringify(reads.size));
    check("164's objects: all there here", reads.objects.length === 1 && Object.values(reads.objects[0]).every((v) => v === true), JSON.stringify(reads.objects));

    const ws = await fresh(async () => {
      const count = async () => (await c.query(sql.withStreet)).rows;
      const was = await count();
      // A Companies table with no "Duplicate of" column, one with it as 12-17 compiled it, one with the street input.
      for (const [tag, inputs] of /** @type {Array<[string, Record<string, string> | null]>} */ ([[TAG, null], [OTHER, { company: "{{company}}" }],
        [`${PREFIX}DOC3`, { company: "{{company}}", street: "{{office}}?.office?.street" }]])) {
        const t = (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Docs test', 'companies_v2') RETURNING id`, [tag])).rows[0].id;
        if (inputs) {
          await c.query(`INSERT INTO enrich_columns (table_id, key, name, position, kind, action, inputs) VALUES ($1, 'duplicate_of', 'Duplicate of', 40, 'action', 'company_record', $2::jsonb)`,
            [t, JSON.stringify(inputs)]);
        }
      }
      return { was, now: await count() };
    });
    const more = (/** @type {string} */ k) => Number(ws.now?.[0]?.[k]) - Number(ws.was?.[0]?.[k]);
    check("the Companies tables counted three ways (whether go 4 ran, and for the street rule): all of them, those with the 'Duplicate of' column, those whose column has the street input",
      ws.was.length === 1 && ws.now.length === 1 && more("tables") === 3 && more("with_column") === 2 && more("with_street") === 1, JSON.stringify(ws));

    const sp = await fresh(async () => {
      const t = (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Docs test', 'companies_v2') RETURNING id`, [TAG])).rows[0].id;
      const row = async (k) => String((await c.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [t, `krtest:${RUN}:${k}`])).rows[0].id);
      const r1 = await row("split");
      const r2 = await row("whole");
      await c.query(ours(sql.split));
      await c.query(ours(sql.split)); // twice: written once
      const n = (await c.query(`SELECT count(*)::int AS n FROM enrich_company_splits WHERE client_tag = $1 AND key = $2 AND row_id = 0`, [TAG, KEY])).rows[0].n;
      resetKeyListsCache();
      const lists = await keyLists(c);
      const keyed = companyKeyOf({ company: name, city: "Springfield", state: "IL", clientTag: TAG, rowId: r1 }, lists)?.key ?? null;
      const split = isSplit(lists, TAG, KEY, r1) && isSplit(lists, TAG, KEY, r2);
      // A row keyed by the split holds its own record; the key's own record stays as it was.
      await c.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true), ($1, $4, $5, true)`, [TAG, `${KEY}|r${r1}`, r1, KEY, r2]);
      await c.query(ours(sql.unsplit));
      const left = (await c.query(`SELECT count(*)::int AS n FROM enrich_company_splits WHERE client_tag = $1 AND key = $2`, [TAG, KEY])).rows[0].n;
      const q = await c.query(ours(sql.requeue));
      const status = Object.fromEntries((await c.query(`SELECT id::text AS id, run_status FROM enrich_rows WHERE id = ANY($1::bigint[])`, [[r1, r2]])).rows.map((r) => [r.id, r.run_status]));
      return { n, keyed, split, r1, r2, left, queued: q.rowCount, status };
    });
    resetKeyListsCache(); // the split was rolled back
    check("a split by hand: written once, and the lists read it: the whole key split, each row its own company (<key>|r<row id>)",
      sp.n === 1 && sp.split && sp.keyed === `${KEY}|r${sp.r1}`, JSON.stringify({ n: sp.n, keyed: sp.keyed, split: sp.split }));
    check("taken back: the split gone, and only the row holding a key it split is queued, not the key's own row",
      sp.left === 0 && sp.queued === 1 && sp.status[sp.r1] === "queued" && sp.status[sp.r2] === "done", JSON.stringify({ left: sp.left, queued: sp.queued, status: sp.status }));

    const days = await fresh(async () => {
      await c.query(sql.daysOff);
      const off = await cp();
      await c.query(sql.daysOn);
      const back = await cp();
      return { off, back };
    });
    check("the 3-month rule off: 0 days as the worker reads it (searches still recorded), every other key kept",
      read(days.off).company_pipeline.general_search_days === 0 && same({ ...days.off, general_search_days: null }, { ...before, general_search_days: null }) &&
        generalSearchSentence(read(days.off).company_pipeline) === "A company's general email is searched whenever its row needs it; searches are still recorded.");
    check("... and back at 90", read(days.back).company_pipeline.general_search_days === 90);

    const lim = await fresh(async () => {
      await c.query(sql.limit.replace("'118'", "'125'"));
      const raised = await cp();
      await c.query(sql.limit);
      return { raised, back: await cp() };
    });
    check("the bulk write limit: the owner's number read as the scripts read it, then 118 again, every other key kept",
      read(lim.raised).company_pipeline.bulk_write_limit_gib === 125 && read(lim.back).company_pipeline.bulk_write_limit_gib === 118 &&
        same({ ...lim.back, bulk_write_limit_gib: null }, { ...before, bulk_write_limit_gib: null }));

    // The C6 review's D2: once the street input is back, the rows a column without it parked in error are queued, and no
    // other row; through enrich_cells_filter_idx (the Companies tables, the column, the status), never all of enrich_cells.
    const usesFilterIdx = (/** @type {any[]} */ rows) => JSON.stringify(rows).includes('"Index Name":"enrich_cells_filter_idx"');
    const rq = await fresh(async () => {
      const t = (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Docs test', 'companies_v2') RETURNING id`, [TAG])).rows[0].id;
      const row = async (/** @type {string} */ k, /** @type {string} */ status) =>
        String((await c.query(`INSERT INTO enrich_rows (table_id, row_key, run_status, attempts, last_error) VALUES ($1, $2, $3, 3, 'made up') RETURNING id`,
          [t, `krtest:${RUN}:${k}`, status])).rows[0].id);
      const cell = (/** @type {string} */ id, /** @type {string} */ status, /** @type {string | null} */ note) =>
        c.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, note) VALUES ($1, $2, $3, $4, $5)`, [id, DUPLICATE_COLUMN, t, status, note]);
      const parked = await row("parked", "error");
      await cell(parked, "error", STREET_INPUT_MISSING);
      const other = await row("other-error", "error");
      await cell(other, "error", "the company's record kept changing while it was read");
      const retrying = await row("retrying", "queued");
      await cell(retrying, "error", STREET_INPUT_MISSING);
      const done = await row("done", "done");
      await cell(done, "done", null);
      await c.query("SET LOCAL enable_seqscan = off");
      const plan = (await c.query(`EXPLAIN (FORMAT JSON) ${sql.requeueStreet}`)).rows;
      await c.query("SET LOCAL enable_seqscan = on");
      await c.query(sql.requeueStreet);
      const st = Object.fromEntries((await c.query(`SELECT id::text AS id, run_status, attempts, last_error FROM enrich_rows WHERE id = ANY($1::bigint[])`,
        [[parked, other, retrying, done]])).rows.map((r) => [r.id, r]));
      return { parked, other, retrying, done, st, plan };
    });
    check("the street input back: a row parked in error for it is queued (attempts 0, no last error); a row in error for another reason, one still retrying and a done one are left",
      rq.st[rq.parked]?.run_status === "queued" && rq.st[rq.parked]?.attempts === 0 && rq.st[rq.parked]?.last_error === null &&
        rq.st[rq.other]?.run_status === "error" && rq.st[rq.retrying]?.run_status === "queued" && rq.st[rq.retrying]?.attempts === 3 &&
        rq.st[rq.done]?.run_status === "done", JSON.stringify(rq.st));
    check("... found through enrich_cells_filter_idx (the Companies tables, the column, the status), never a scan of enrich_cells", usesFilterIdx(rq.plan),
      JSON.stringify(rq.plan).slice(0, 400));

    // The C6 review's D5: the next day's check of C7's taken answers, one client, read only, under SET LOCAL statement_timeout.
    const wrapped = /^BEGIN READ ONLY; SET LOCAL statement_timeout = '(\d+)s'; (SELECT [^;]+); ROLLBACK;$/.exec(sql.taken);
    check("the next day's C7 check is one read-only request: BEGIN READ ONLY, SET LOCAL statement_timeout, the read, ROLLBACK", Boolean(wrapped),
      sql.taken.slice(0, 160));
    if (wrapped) {
      const select = ours(wrapped[2]);
      const tk = await fresh(async () => {
        const t = (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Docs test', 'companies_v2') RETURNING id`, [TAG])).rows[0].id;
        const t2 = (await c.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Docs test', 'companies_v2') RETURNING id`, [OTHER])).rows[0].id;
        const row = async (/** @type {string} */ k, table = t) =>
          String((await c.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [table, `krtest:${RUN}:taken:${k}`])).rows[0].id);
        const own = await row("own"); // the street company's own row (holds its street's record and K)
        const dup = await row("dup"); // its duplicate, whose answer the others took
        const aside = await row("aside"); // another duplicate of it, whose first search stepped aside
        const otherStreet = await row("other-street"); // another street's company's own row
        const ownAnswer = await row("own-answer"); // a third street's own row, taking its own answer
        const free = await row("free"); // no record and no mark
        const elsewhere = await row("elsewhere", t2); // another client's row
        const rec = (/** @type {string} */ key, /** @type {string} */ id) =>
          c.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes) VALUES ($1, $2, $3, true)`, [TAG, key, id]);
        await rec(KEY, own);
        await rec(`${KEY}|a100mainst`, own);
        await rec(`${KEY}|a200oakave`, otherStreet);
        await rec(`${KEY}|a300elmst`, ownAnswer);
        for (const id of [dup, aside]) {
          await c.query(`INSERT INTO enrich_company_duplicates (row_id, client_tag, key, holder_row_id, passes) VALUES ($1, $2, $3, $4, true)`, [id, TAG, `${KEY}|a100mainst`, own]);
        }
        const cell = (/** @type {string} */ id, /** @type {string} */ col, /** @type {string} */ status, /** @type {any} */ value, table = t) =>
          c.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, $4, $5::jsonb)`, [id, col, table, status, JSON.stringify(value)]);
        const took = (/** @type {string} */ from) => ({ answer: "N/A", reused_search: { on: "2026-12-01", row: Number(from), found: false, from: FIRST_SEARCH } });
        await cell(own, FIRST_SEARCH, "done", took(dup));
        await cell(aside, SECOND_SEARCH, "skipped", { reused_search: { aside: true, row: Number(dup), from: SECOND_SEARCH } });
        await cell(otherStreet, FIRST_SEARCH, "done", took(dup));
        await cell(ownAnswer, SECOND_SEARCH, "done", took(ownAnswer));
        await cell(free, FIRST_SEARCH, "done", took(dup));
        await cell(dup, FIRST_SEARCH, "done", { answer: "N/A" }); // an answer of its own: not taken
        await cell(own, "companys_website", "done", took(dup)); // another column: never read
        await cell(elsewhere, FIRST_SEARCH, "done", took(dup), t2); // another client's: never read
        await c.query(`SET LOCAL statement_timeout = '${wrapped[1]}s'`);
        const out = (await c.query(select)).rows;
        await c.query("SET LOCAL enable_seqscan = off");
        const plan = (await c.query(`EXPLAIN (FORMAT JSON) ${select}`)).rows;
        return { out, plan, ids: { otherStreet, free } };
      });
      const r0 = tk.out[0] ?? {};
      const notSame = (Array.isArray(r0.not_same_rows) ? r0.not_same_rows : []).map(String);
      check("one client's taken answers counted (C#31 and C#32 only, a step-aside too): its own 1, within one own row 2, not the same own row 2 (another street's company, a row with no company), named",
        Number(r0.taken) === 5 && Number(r0.its_own) === 1 && Number(r0.same_own_row) === 2 && Number(r0.not_same) === 2 &&
          same(notSame, [tk.ids.otherStreet, tk.ids.free].sort((a, b) => Number(a) - Number(b))), JSON.stringify(tk.out));
      check("... read through enrich_cells_filter_idx (the client's Companies table, the two columns, the statuses), never enrich_cells by value", usesFilterIdx(tk.plan),
        JSON.stringify(tk.plan).slice(0, 400));
      // The request as written, on a client of its own outside any transaction: it ends its own transaction and leaves no
      // setting behind (SET LOCAL, never a session SET).
      const solo = await pool.connect();
      try {
        const show = async () => (await solo.query("SELECT current_setting('statement_timeout') AS t, current_setting('transaction_read_only') AS ro")).rows[0];
        const was = await show();
        const res = await solo.query(ours(sql.taken));
        const results = Array.isArray(res) ? res : [res];
        const read = results.find((x) => x.command === "SELECT");
        const now = await show();
        check("... and as written, on its own: the read's one row, then nothing left behind (the timeout and the read-only mode as they were)",
          results.length === 4 && read?.rows?.length === 1 && Number(read.rows[0].taken) === 0 && same(now, was), JSON.stringify({ was, now, n: results.length }));
      } finally {
        solo.release();
      }
    }
    check("nothing the statements did is left: company_pipeline as it was", same(await cp(), committed));
  } finally {
    c.release();
  }
}

let saved = null;

async function cleanup() {
  await pool.query(`DELETE FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX]);
  for (const t of ["enrich_company_records", "enrich_company_duplicates", "enrich_company_splits", "enrich_search_ledger"]) {
    if ((await one(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`])).ok) await pool.query(`DELETE FROM ${t} WHERE starts_with(client_tag, $1)`, [PREFIX]);
  }
  if ((await one(`SELECT to_regclass('public.enrich_shared_sites') IS NOT NULL AS ok`)).ok) {
    await pool.query(`DELETE FROM enrich_shared_sites WHERE domain LIKE '%krtest-%.example'`);
  }
  if (saved) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`DELETE FROM enrich_shared_sites`);
      await c.query(`INSERT INTO enrich_shared_sites (domain, names, refreshed_at) SELECT x.domain, x.names, x.refreshed_at::timestamptz FROM jsonb_to_recordset($1::jsonb) AS x(domain text, names int, refreshed_at text)`,
        [JSON.stringify(saved.sites)]);
      if (saved.stamp) await c.query(`INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [SHARED_SITES_STAMP_KEY, JSON.stringify(saved.stamp)]);
      else await c.query(`DELETE FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]);
      if (saved.cp) await c.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline' AND value IS DISTINCT FROM $1::jsonb`, [JSON.stringify(saved.cp)]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  resetKeyListsCache();
}

/** The global state as it is now, to compare with what was saved. */
async function globalState() {
  return {
    sites: await all(`SELECT domain, names, refreshed_at::text AS refreshed_at FROM enrich_shared_sites ORDER BY domain`),
    stamp: (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))?.value ?? null,
    cp: (await one(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`))?.value ?? null,
  };
}

const t0 = Date.now();
try {
  partKey();
  partStreet();
  partSettings();
  partRecompileRule();
  partSearchRules();
  await partClaimErrors();
  partDocs();
  const ready = await one(`SELECT ${NEW_TABLES.map((t) => `to_regclass('public.${t}') IS NOT NULL`).join(" AND ")} AS ok`);
  if (!ready.ok) throw new Error("migration 164 is not in this database: apply supabase/migrations/164_company_records_search_ledger.sql first");
  await cleanup(); // anything an interrupted run left behind
  saved = await globalState();
  await partHeadroom();
  await partMigration(saved.cp);
  await partLists();
  await partLedgerSql();
  await partFollow();
  await partDocsSql();
} catch (e) {
  count.failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  /** @type {Record<string, number>} */
  const left = {
    tables: (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).n,
    companies: (await one(`SELECT count(*)::int AS n FROM enrich_companies WHERE starts_with(client_tag, $1)`, [PREFIX])).n,
  };
  for (const t of ["enrich_company_records", "enrich_company_duplicates", "enrich_company_splits", "enrich_search_ledger"]) {
    if ((await one(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`])).ok) left[t] = (await one(`SELECT count(*)::int AS n FROM ${t} WHERE starts_with(client_tag, $1)`, [PREFIX])).n;
  }
  left.sites = (await one(`SELECT count(*)::int AS n FROM enrich_shared_sites WHERE domain LIKE '%krtest-%.example'`).catch(() => ({ n: 0 }))).n;
  const now = saved ? await globalState() : null;
  const back = !saved || (same(now?.sites, saved.sites) && same(now?.stamp, saved.stamp) && same(now?.cp, saved.cp));
  const clean = Object.values(left).every((n) => n === 0) && back;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...left, globalStateBack: back })}`}`);
  console.log(`${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await pool.end();
  process.exit(count.failed || !clean ? 1 : 0);
}
