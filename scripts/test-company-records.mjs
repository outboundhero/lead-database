#!/usr/bin/env node
// Checks for the company key and migration 162 (C6 and C7, build stages 1
// and 2): the one key both use, the lists it reads, the settings, the bulk
// write limit and the migration itself. The "Duplicate of" step, the gate,
// the 3-month rule and the scripts come with the later stages (their checks
// go in scripts/test-pipeline-v2.mjs and here).
// LOCAL DATABASE ONLY: made-up clients (tags starting KRTEST_), one made-up
// Companies table of rows and summaries on made-up .example domains, removed
// at the end; enrich_shared_sites, its stamp and the company_pipeline setting
// are put back as they were (both are global).
//
//   node scripts/test-company-records.mjs   (DATABASE_URL: the local database, migration 162 applied)
//
//   C12a  (no database) names: case, punctuation and spaces only; NFC; accents kept
//   C12b  (no database) keys: the four forms and none, shared sites, phone and street never read,
//         C7's key is C6's, the r1 fallback, the listing key unchanged (companySummaryV2's)
//   K     (no database) long names, placeholders, a reviewer's splits, a key's parts, the no-city range
//   S     (no database) the settings: defaults, kept values, out of range, the switch, the sheet's sentences
//   H     the bulk write limit: the verdict (no database) and the local database's size
//   M     migration 162: the end state, a second run changes nothing, a kept value stays, its checks,
//         the primary key's range scan, the switch's SQL twin
//   L     the key lists: refreshSharedSites, keyLists' cache and stamp, splits read back, a missing table

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
import { companySummaryV2 } from "./lib/enrich/project-company.mjs";
import { COMPANY_RECORD_RANGES, FLAGS, flagOn, SETTINGS_DEFAULTS, settingsFrom } from "./lib/enrich/settings.mjs";
import { bulkWriteSentence, companyRecordSentences, duplicatesSentence, generalSearchSentence } from "./lib/enrich/company-records-words.mjs";
import { checkHeadroom, databaseSize, GIB, headroomVerdict } from "./lib/enrich/headroom.mjs";
import { cityKey } from "./lib/aiark/geo.mjs";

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
const MIGRATION = fileURLToPath(new URL("../supabase/migrations/162_company_records_search_ledger.sql", import.meta.url));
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
  check("a 400-character name is cut to 200 with a hash ending it: the key fits 162's check, stays the same, and differs from a name differing past the cut",
    lk !== null && Array.from(lk.name).length === KEY_PART_MAX.name && /~[0-9a-f]{14}$/.test(lk.name) && lk.key.length <= KEY_MAX.record &&
      lk3?.key === lk.key && lk2?.key !== lk.key && lk2 !== null && Array.from(lk2.name).length === KEY_PART_MAX.name, JSON.stringify(lk?.key.length));
  const astral = companyKeyOf({ company: "\u{1D504}".repeat(250), city: "Springfield", state: "IL" });
  check("a cut never splits a character (no lone surrogate reaches Postgres)", astral !== null && astral.key.isWellFormed() && Array.from(astral.name).length === KEY_PART_MAX.name);
  const longest = ledgerKeyOf({ company: "", city: "c".repeat(400), state: "S".repeat(40), domain: `${"d".repeat(60)}.${"e".repeat(60)}.${"f".repeat(60)}.${"g".repeat(60)}.example`,
    rowKey: "k".repeat(900) }, { ...LISTS, shared: new Set() });
  const longIn = { company: long, city: "c".repeat(400), state: "S".repeat(40), clientTag: A, rowId: "9223372036854775807" };
  const longBase = companyKeyOf(longIn, LISTS)?.key ?? "";
  const longestN = companyKeyOf(longIn, { ...LISTS, splits: new Map([[A, { keys: new Set([longBase]), rows: new Set() }]]) });
  check("every part is cut, so the longest keys fit 162's checks (600 a record, 800 the search record)",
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

function partSettings() {
  section("S1. Migration 162's settings: defaults, kept values, out of range");
  const d = settingsFrom([]).company_pipeline;
  check("defaults: the duplicate check off for no client, 90 days, 78 GiB",
    same(d.duplicates, { enabled: false, tags: [] }) && d.general_search_days === 90 && d.bulk_write_limit_gib === 78 &&
      same(SETTINGS_DEFAULTS.company_pipeline.duplicates, { enabled: false, tags: [] }) && SETTINGS_DEFAULTS.company_pipeline.general_search_days === 90 &&
      SETTINGS_DEFAULTS.company_pipeline.bulk_write_limit_gib === 78 && Object.isFrozen(SETTINGS_DEFAULTS.company_pipeline.duplicates.tags));
  const cp = (v) => settingsFrom([{ key: "company_pipeline", value: v }]).company_pipeline;
  const kept = cp({ enabled: true, tags: ["X"], duplicates: { enabled: true, tags: [" krtest_a ", "KRTEST_A", "krtest_b", 7, ""] }, general_search_days: 30, bulk_write_limit_gib: 79.5 });
  check("kept values: tags trimmed, upper case, once each; days and the limit as stored; the rest of the row untouched",
    same(kept.duplicates, { enabled: true, tags: [A, B] }) && kept.general_search_days === 30 && kept.bulk_write_limit_gib === 79.5 && kept.enabled && same(kept.tags, ["X"]),
    JSON.stringify(kept));
  check("0 days is kept (the rule never makes a column skip)", cp({ general_search_days: 0 }).general_search_days === 0);
  check("days out of range, not whole or not a number read as 90",
    [-1, 3651, 12.5, "90", null, true, NaN].every((v) => cp({ general_search_days: v }).general_search_days === 90) && cp({ general_search_days: 3650 }).general_search_days === 3650);
  check("a limit out of range or not a number reads as 78",
    [0, -5, 100_001, "78", null, NaN, Infinity].every((v) => cp({ bulk_write_limit_gib: v }).bulk_write_limit_gib === 78) && cp({ bulk_write_limit_gib: 1 }).bulk_write_limit_gib === 1);
  check("a duplicates value that is not the switch object ({enabled, tags}) reads as off",
    [true, "on", [A], null, { enabled: "true", tags: [A] }].every((v) => cp({ duplicates: v }).duplicates.enabled === false));
  check("the ranges are the documented ones", same(COMPANY_RECORD_RANGES, { general_search_days: { min: 0, max: 3650 }, bulk_write_limit_gib: { min: 1, max: 100_000 } }));

  section("S2. The switch company_duplicates");
  const on = settingsFrom([{ key: "company_pipeline", value: { duplicates: { enabled: true, tags: [A] } } }]);
  const off = settingsFrom([{ key: "company_pipeline", value: { duplicates: { enabled: false, tags: [A] } } }]);
  check("a known switch, on only for a listed client and only while enabled; not tied to company pulls",
    FLAGS.includes("company_duplicates") && on.flagOn("company_duplicates", A) && on.flagOn("company_duplicates", " krtest_a ") &&
      !on.flagOn("company_duplicates", B) && !on.flagOn("company_duplicates", "") && !off.flagOn("company_duplicates", A) && on.company_pipeline.enabled === false);
  check("off on a settings object made before 162 (no duplicates key), without throwing",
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
    /don't start while the database and its WAL take 78 GiB or more\. Their dry runs always work\.$/.test(s90[2]) &&
      /take 78\.50 GiB or more/.test(bulkWriteSentence({ bulk_write_limit_gib: 78.5 }) ?? ""));
  check("a setting missing from what the page got is left out, never made up",
    companyRecordSentences({}).length === 0 && companyRecordSentences(null).length === 0 && duplicatesSentence({ duplicates: null }) === null &&
      generalSearchSentence({ general_search_days: -1 }) === null && bulkWriteSentence({ bulk_write_limit_gib: 0 }) === null);
}

// ── H: the bulk write limit ─────────────────────────────────────────────────

async function partHeadroom() {
  section("H1. The verdict (no database)");
  const v = (db, wal, limit) => headroomVerdict({ dbBytes: db * GIB, walBytes: wal * GIB }, limit);
  const under = v(70, 2, 78);
  const at = v(76, 2, 78);
  const over = v(76.6, 2, 78);
  check("under the limit: room to write, with the numbers",
    under.ok && under.totalBytes === 72 * GIB && Math.abs(/** @type {number} */ (under.headroomGib) - 6) < 1e-9 &&
      under.text === "Room to write: the database 70.00 GiB + its WAL 2.00 GiB = 72.00 GiB, under the limit of 78 GiB by 6.00 GiB.", under.text);
  check("at the limit or over it: stopped, with the numbers, nothing written",
    !at.ok && !over.ok && at.text === "Stopped: the database 76.00 GiB + its WAL 2.00 GiB = 78.00 GiB, at or over the limit of 78 GiB (company_pipeline.bulk_write_limit_gib). Nothing written." &&
      /= 78\.60 GiB, at or over the limit of 78 GiB/.test(over.text), `${at.text} | ${over.text}`);
  const unread = headroomVerdict({ dbBytes: 70 * GIB, walBytes: null, error: "pg_ls_waldir: permission denied" }, 78);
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
    s.dbBytes === 5 * GIB && s.walBytes === null && /^pg_ls_waldir: permission denied/.test(s.error ?? "") && (await checkHeadroom(stub, { limitGib: 78 })).ok === false);

  section("H2. The local database's size");
  const size = await databaseSize(pool);
  const roomy = await checkHeadroom(pool, { limitGib: 100_000 });
  const tight = await checkHeadroom(pool, { limitGib: Math.max(0.001, ((size.dbBytes ?? 0) + (size.walBytes ?? 0)) / GIB / 2) });
  check("pg_database_size and pg_wal read (as the disk watcher reads them)", size.error === null && (size.dbBytes ?? 0) > 0 && (size.walBytes ?? -1) >= 0, JSON.stringify(size));
  check("a limit above the size: room to write; under it: stopped, printing both sizes",
    roomy.ok && /^Room to write: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, under the limit of 100000 GiB/.test(roomy.text) &&
      !tight.ok && /^Stopped: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, at or over the limit of/.test(tight.text), `${roomy.text} | ${tight.text}`);
}

// ── M: migration 162 ────────────────────────────────────────────────────────

/** The schema and the setting 162 touches, as text: equal before and after a second run. */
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
    [["public.enrich_companies", ...NEW_TABLES.map((t) => `public.${t}`)]]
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
                WHERE attrelid = 'public.enrich_companies'::regclass AND attname = 'duplicate_of' AND NOT attisdropped) a) AS col`,
    [NEW_TABLES, NEW_TABLES.map((x) => `public.${x}`)]
  );
  check("five tables, RLS on with no policy, nothing open to anon or authenticated", t.tables === 5 && t.rls === 5 && t.open === 0, JSON.stringify(t));
  check("every key sorts in the C collation (the no-city range scan)", t.c_keys === 4, JSON.stringify(t));
  check("enrich_companies.duplicate_of: a nullable bigint with no default (catalog only)", same(t.col, { type: "bigint", attnotnull: false, atthasdef: false }), JSON.stringify(t.col));
  check("company_pipeline holds the three settings (each written only when missing)",
    cpBefore && typeof cpBefore === "object" && "duplicates" in cpBefore && "general_search_days" in cpBefore && "bulk_write_limit_gib" in cpBefore, JSON.stringify(cpBefore));

  section("M2. A second run changes nothing; a value already there is kept; a missing one is written");
  const before = await snapshot();
  await runMigration();
  check("a second run: the tables, columns, checks, indexes, grants and the setting (its updated_at too) are as they were", (await snapshot()) === before);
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
  /** A database that has none of 162's tables. */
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
  const before162 = await keyLists(old);
  check("before 162: the shared list not loaded and no split (nothing read from a missing table)", before162.shared === null && before162.splits.size === 0 && before162.freemail.has("krtest-freemail.example"));
  let refused = "";
  try {
    await refreshSharedSites(old);
  } catch (e) {
    refused = String(/** @type {any} */ (e).message);
  }
  check("refreshSharedSites refuses before 162, saying so", /migration 162 is not applied/.test(refused), refused);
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
  const ready = await one(`SELECT ${NEW_TABLES.map((t) => `to_regclass('public.${t}') IS NOT NULL`).join(" AND ")} AS ok`);
  if (!ready.ok) throw new Error("migration 162 is not in this database: apply supabase/migrations/162_company_records_search_ledger.sql first");
  await cleanup(); // anything an interrupted run left behind
  saved = await globalState();
  await partHeadroom();
  await partMigration(saved.cp);
  await partLists();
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
