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
//   S     (no database) the settings: defaults, kept values, out of range, the switch, the sheet's sentences
//   H     the bulk write limit: the verdict (no database) and the local database's size
//   M     migration 164: the end state, a second run changes nothing, a kept value stays, its checks,
//         the primary key's range scan, the switch's SQL twin
//   L     the key lists: refreshSharedSites, keyLists' cache and stamp, splits read back, a missing table
//   C13   (no database) C7's rules: what is recorded (found, its addresses), the per-column merge, the
//         decisions (take, step aside, search; another row's answer only with the duplicate check on), the
//         taken cell and its notes, the cell panel's and the Companies tab's words, the Outcome's line
//   C13s  C7's statements: the merge in SQL (the same as the JS), the reuse count, pruning keeps the date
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
//         write limit, and every read

import pg from "pg";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checker, localDatabaseUrl } from "./fixtures/test-support.mjs";
import {
  cleanCompanyName, companyKeyOf, isSplit, KEY_MAX, KEY_PART_MAX, KEY_RULES, keyName, ledgerKeyOf, listingKeyOf, noKeyReason,
  noPlaceRange, parseCompanyKey, siteProblem,
} from "./lib/enrich/company-key.mjs";
import { keyLists, refreshSharedSites, resetKeyListsCache, SHARED_SITE_NAMES, SHARED_SITES_STAMP_KEY } from "./lib/enrich/company-key-lists.mjs";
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
import { addCompanySplit, COMPANY_RECORDS_CAPABILITY, DUPLICATE_COLUMN, keyDuplicateRows } from "./lib/enrich/company-records.mjs";
import { followOwnRows, projectContact, relist, relistLeft } from "./lib/enrich/project-contacts.mjs";
import { promotable } from "./lib/enrich/promote.mjs";
import {
  FIRST_SEARCH as WORDS_FIRST, GENERAL_SEARCH_KIND as WORDS_KIND, generalSearchedText, generalSearchLine, generalSearchSummary, searchedAgainNote,
  searchedNote, SEARCHED_ON_REQUEST, SECOND_SEARCH as WORDS_SECOND,
} from "./lib/enrich/search-ledger-words.mjs";
import { companyOutcomeFormula, FACEBOOK_COLUMN_KEYS, SEARCHED_BEFORE_OUTCOME } from "./lib/enrich/company-template-v2.mjs";
import { newColumnAllowed, RECOMPILE_NEW_PAID } from "./lib/enrich/recompile.mjs";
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
  check("90 days: not searched again for 90 days, kept per company inside each client; after that a row's own answer still counts; shared only on the duplicate check",
    s90.length === 3 && /not searched again for 90 days after a search, even when nothing was found/.test(s90[1]) &&
      /kept per company \(name, city and state\) inside each client/.test(s90[1]) && /a row's own saved answer still counts/.test(s90[1]) &&
      /re-run on purpose/.test(s90[1]) && /only for the clients on the duplicate check/.test(s90[1]), s90[1]);
  check("0 days: searched whenever its row needs it; searches still recorded",
    at({ general_search_days: 0 })[1] === "A company's general email is searched whenever its row needs it; searches are still recorded.");
  check("1 day reads '1 day'", /for 1 day after a search/.test(generalSearchSentence({ general_search_days: 1 }) ?? ""));
  check("the duplicate check: off; on for no client yet; on for its clients by tag",
    /Now: off: rows are not checked for duplicates\.$/.test(s90[0]) && /^Duplicate rows: a later row with the same name, city and state/.test(s90[0]) &&
      /Now: on, but for no client yet/.test(duplicatesSentence({ duplicates: { enabled: true, tags: [] } }) ?? "") &&
      (duplicatesSentence({ duplicates: { enabled: true, tags: [A, B] } }) ?? "").endsWith(`Now: on for 2 clients: ${A}, ${B}.`) &&
      (duplicatesSentence({ duplicates: { enabled: true, tags: [A] } }) ?? "").endsWith(`Now: on for 1 client: ${A}.`));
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
    "scripts/mark-duplicate-companies.mjs", "scripts/seed-search-ledger.mjs", "src/lib/enrich/search-ledger.ts", "scripts/test-company-records.mjs"];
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
  check("the capabilities the sections name are the worker's: company_records and general_search, pushed onto its heartbeat",
    COMPANY_RECORDS_CAPABILITY === "company_records" && GENERAL_SEARCH_CAPABILITY === "general_search" &&
      /CAPABILITIES\.push\(COMPANY_RECORDS_CAPABILITY\);/.test(worker) && /CAPABILITIES\.push\(GENERAL_SEARCH_CAPABILITY\);/.test(worker) &&
      order.includes("`company_records`") && order.includes("`general_search`") && docBullet(parts.deploy, "The worker check").includes("`general_search` for the seed"));
  const scripts = ["scripts/recompile-pipeline-tables.mjs", "scripts/mark-duplicate-companies.mjs", "scripts/seed-search-ledger.mjs"].map(repoText);
  check("... and the scripts ask for them as the worker check says (the recompile and the backfill both, the seed general_search)",
    [0, 1].every((i) => scripts[i].includes("COMPANY_RECORDS_CAPABILITY") && scripts[i].includes("GENERAL_SEARCH_CAPABILITY")) &&
      scripts[2].includes("GENERAL_SEARCH_CAPABILITY") && !scripts[2].includes("COMPANY_RECORDS_CAPABILITY"));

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
  };
  const all21 = Object.values(sql).every(Boolean);
  check("the sections hold their statements, each once: 12 for C6, 5 for C7, 4 for the deploy",
    c6.length === 12 && c7.length === 5 && dep.length === 4 && all21 && new Set(Object.values(sql)).size === 21,
    JSON.stringify({ c6: c6.length, c7: c7.length, deploy: dep.length, missing: Object.entries(sql).filter(([, v]) => !v).map(([k]) => k) }));
  if (!all21) return;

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
      };
    });
    check("the counts read the made-up client's own row, its mark waiting to be looked at again, and one duplicate never listed",
      Number(reads.ownRows?.own_rows) === 1 && Number(reads.marked?.marked) === 1 && Number(reads.marked?.to_recheck) === 1 &&
        reads.oneClient.length === 1 && Number(reads.oneClient[0].duplicates) === 1 && Number(reads.oneClient[0].listed_duplicates) === 0,
      JSON.stringify({ ownRows: reads.ownRows, marked: reads.marked, oneClient: reads.oneClient }));
    check("the contacts listed under a company's own row that were found under its duplicate, per client (stage 10)",
      Number(reads.moved?.general) === 0 && Number(reads.moved?.people) === 1, JSON.stringify(reads.moved));
    check("one company's record, and the record per client (its takings, searched in the last day)",
      reads.record.length === 1 && reads.record[0].reuses === 2 && Number(reads.perClient?.companies) === 1 && Number(reads.perClient?.reuses) === 2 &&
        Number(reads.perClient?.searched_last_day) === 1, JSON.stringify({ record: reads.record, perClient: reads.perClient }));
    check("the other reads run: who switched it, the shared websites' stamp, the workers seen in the last 2 minutes",
      Array.isArray(reads.audit) && reads.stamp.length <= 1 && Array.isArray(reads.workers));
    check("what the bulk write limit compares: the database and its WAL, in GiB", reads.size.length === 1 && Number(reads.size[0].db_gib) > 0 && Number(reads.size[0].wal_gib) >= 0,
      JSON.stringify(reads.size));
    check("164's objects: all there here", reads.objects.length === 1 && Object.values(reads.objects[0]).every((v) => v === true), JSON.stringify(reads.objects));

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
  partSettings();
  partRecompileRule();
  partSearchRules();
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
