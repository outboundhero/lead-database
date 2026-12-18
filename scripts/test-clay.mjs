#!/usr/bin/env node
// Checks for the Clay searches (migration 158): phase 1, the Clay client
// (scripts/lib/clay/client.mjs), the allowance and its reserve
// (scripts/lib/clay/quota.mjs), the refusals, the worker's free reads
// (health.mjs), the clay_search setting and its save on the settings sheet,
// and migration 158 itself; phase 2, Find Companies from LinkedIn (Clay): the
// query builder (query.mjs, fields.mjs), the records as rows (map.mjs), the
// engine (runs.mjs, start.mjs), the row checks on a Clay row, the Clay tab's
// routes and the worker's Clay loop.
//
// LOCAL DATABASE ONLY, under the shared local-database lock. It applies 158
// and 161 (each idempotent) and leaves them applied; it checks 166 (C10 step 2)
// only inside transactions it rolls back, so it leaves
// 166 as it found it (this branch's gate applies 166 for the whole run and
// backs it out after: scripts/fixtures/migration-166.mjs; part K, C10 step 3's
// counts, and part L, step 5's adds, need 166 applied; K fails its first check
// without it); it writes made-up
// clay_quota rows (workspace ids starting cltest-) and removes them; it saves
// every enrich_settings row the settings route reads and puts them back as
// they were.
// Parts E and R make made-up clients (tags starting CLTEST_), their tables,
// Clay pulls, rows and records, switch company pulls and the Clay searches on
// for those clients only, and remove all of it and put the switches back.
// Part P1b-P8b makes made-up clients (CLTEST_R2...) with their tables, company
// and People rows, Clay pulls and asks rows, and removes them (eCleanup); part
// P10 the same (CLTEST_R3...).
// Part P9 makes made-up clients (CLTEST_AT...) with their tables and rows, a
// client run, AI Ark people runs, Clay pulls and asks rows, and removes them;
// its 20,000 rows live in one transaction that is rolled back (its ANALYZE
// leaves only the planner's row estimates, which autovacuum puts right), and
// part P11's plan check runs inside it.
// Part P11 makes made-up clients (CLTEST_R4...) with their tables, company and
// People rows, contacts, Clay pulls and asks rows, and removes them (eCleanup);
// its sweeps are kept to those clients (settleClayAsks' tags), so no other
// asks row in the database is ever settled by a check.
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-clay.mjs
//
// Nothing here reaches a network and nothing calls Clay: every call goes to
// the stand-in (scripts/lib/clay/demo.mjs); fetch is replaced and refuses
// every address (the one check of the real transport sees its request
// refused here), and DNS is refused. No key is read from the environment: the
// key the checks use is made up at run time, and every console line is kept
// and searched for it at the end.
//
//   A. no database: the setting (defaults = 158's seed, but for run 2's
//      numbers, at_companies, which 161 adds unseeded, and the Clay count's,
//      count, which 166 adds unseeded: each read on its own, a check-in over
//      the ceiling read as the ceiling; reading, the save's checks, the three
//      switches), the allowance (period and search quotas,
//      the reserve, a page's size, a Start's room, the run of failed pages,
//      a 402's limit and reset, the pause), the refusals, the key's checks,
//      the client for a mode
//   B. the client on the stand-in: the key header and nothing else; a create
//      and its errors; paging to the end (no more results, the query's
//      limit); 429 waited out (Retry-After, then 2, 4, 8 s, the bounds, a stop
//      that ends the wait); a server error or no answer on a run asked once
//      more and counted as possibly charged, 3 such pages stopping a pull; a
//      200 with no list; each 402 (per request asked again with 50, per
//      search, the period, credits); 404, 400, 401, 403; one call at a time at
//      its pace; the free reads keep no email; the key in no error, result,
//      stats object or log line; B11, the stand-in's run 2 (T3: one person
//      at each listed company, in Clay's real shape: no company_domain, no
//      is_current, matched by name; as its variant says; a person left out not
//      given; a query of over 1,000 inline identifiers refused; a company's own
//      answer by its domain; standing refusals of a create, or of a search's
//      first page only)
//   C. clay_quota: an answer's allowance kept, the last one kept when an
//      answer has none, the pause after a 402 (until the reset, or until a
//      person clears it), its message and credit balance (no email), cleared
//   M. migration 158: the tables (server-only), their checks, the two widened
//      checks (rebuilt from the live list: a kind added since is kept; a check
//      of another shape stops it), the lane check unchanged, the setting row
//      seeded off, the new column, applied twice; migration 159 (LinkedIn (AI
//      Ark data) switched off with its clients kept, nothing else touched, run
//      twice, a missing or odd row left as it is; rolled back); migration 161's
//      clay_company_asks (server-only, its checks and its key; rolled back);
//      M6, migration 166 (rolled back): from 158's state (its own back-out
//      first when the run has it applied), applied and applied again with
//      nothing changed, every row before it a pull; what a row is for, the
//      size by it (a pull still at 50,000), one open pull or count and one
//      open add a client and kind; the counted records' index serving the
//      add's read; a check or index of another shape stopping it with nothing
//      changed, and its end-state check; its back-out refused while a count or
//      an add is there, else back to 158's state
//   S. the settings route: clay_search read off, saved for a made-up client
//      with its audit line, refused when wrong, a field left out kept, a key
//      the sheet doesn't know kept; run 2's numbers (at_companies) and the
//      Clay count's (count) read as their defaults, saved with their audit
//      lines, refused out of range (and a check-in over the ceiling)
//   H. the worker's free reads: /me once, the balance every 15 minutes, a
//      failure in plain words, no email; the worker's wiring (the Clay loop,
//      waited for at shutdown, counted in the drain, the clay_search capability,
//      run 2's companies settled from the Clay loop at most every 5 minutes)
//   Q. no database: the query builder (every value one of Clay's, the places on
//      the head office, the lists in use, what gives way when a query is too
//      long: the held domains, then the keywords, never the filters; places
//      split into queries; blocked only when one place's filters don't fit),
//      and a Clay company record as a Companies row; Q5a (2026-12-19), New
//      York City under both its names and its five boroughs' (migration 169),
//      Manhattan also as "New York", The Bronx under both, in company and people
//      queries, included or left out, less the names of the places left out
//      (a city left with none not sent), each place listed once with a note, a
//      city's names kept in one query when places are split; Q5b, run 2's parts and
//      queries (T3, as the pilot probe chose: the company list inside the job's
//      block, never at the top level; the place guard per country, the size
//      cap by Clay's buckets, Government Agency only, each company once a role,
//      by its registrable domain, the shared-domain rule, batches within
//      batch_ids (100, at most 500), run 2's own longest query (12,000; run 1
//      keeps 8,000), at most 1,000 inline identifiers, the queries left; the
//      held addresses give way, then the keywords, never the companies; blocked
//      in words), and its pull's filters; Q6b, a run-2 person matched back to
//      the company asked about (the domain, the registrable domain, then the
//      name as normalize-company-name reads it, the only one Clay sends; a tie
//      refused; a current job only: one Clay doesn't mark counts when the query
//      asked for it, never one with an end date or marked not current), and the
//      People row's overrides (D13: the office written, the matched job in P#1)
//   E. Find Companies from LinkedIn (Clay) on the stand-in: a Start's
//      refusals, the tables made with the Clay inputs, slices (the probe, the
//      size left, the allowance kept), the dedupe after each page, every answer
//      (lost twice and three times in a row, an expired search, a 402 for the
//      period and for credits, a 400, a 401), a worker that stopped mid-page,
//      cancel, the reserve, the switches off, a stopping worker, a lead run's
//      stamp, and the row checks on a Clay row (its pull's keywords, the head
//      office, the projection); E4 also lists both pulls as the sheet does
//      (CLAY_RUN_FIELDS' read and ended): one stopped at its size with Clay
//      having more, one with every match read; E6 one whose page in flight was
//      lost before its search ended (at least the read match, never all)
//   R. the routes: roles, the panel's plan, a Start, the poll, a Cancel,
//      clearing a pause, with their audit lines
//   P. Find People from LinkedIn (Clay) on the stand-in (P3 lists the pull as
//      the sheet does: each query's job type with its words, every search
//      ended, every match read); P7b, run 2's held
//      addresses (heldPeopleAt: the batch's companies' people first) and a
//      run-2 pull's keywords read by rule_match (its clay_runs row rolled back);
//      P7c, run 2's pages through the engine (a made-up client CLTEST_PE4):
//      each person under the company row asked about, its office the written
//      place, other_company counted (past_job, tie, none) and not written, the
//      tiers counted, no company row built, the record keyed by the company
//      asked about; a later run 1 writing a person first seen as other_company,
//      past the room or with no company (fix 6); the stand-in's own run 2
//   P1b-P8b. run 2 started from the Find People sheet (who companies;
//      made-up clients CLTEST_R2...): a Start's refusals in plain words with
//      nothing written (who, the switches, one people pull at a time, the
//      worker and clay_at_companies, Clay's pause and reserve, no company
//      ready with each reason counted, not counted in time, no country, the
//      version; a client with no places still gets run 2); a Start: the pull
//      (its own label, no second delivery, run 2's filters and version, the
//      first role's queries with the companies' people left out first) and
//      its companies' asks rows in one transaction (rolled back with it); the
//      engine writing a person under the row asked about; the next Start
//      carrying a round on at its next role and beginning a settled one again;
//      a company settled between the read and the lock; how many it asks (the
//      size, the 100 queries); the version (a title moves it, a new company
//      never does); the routes (the panel's run 2, a Start, the poll, the
//      audit line, a page that sends no who)
//   P8c. the Find People sheet's choice (src/lib/clay/sheet.ts) on the
//      routes' own answers: the companies that qualify and why the others
//      are left out (atCompaniesLeftOut, the refusal's words, before a Start
//      too); the body each choice sends, sent as it is (run 2 who companies
//      with its own version, run 1 who places as before); the refusals in
//      plain words (a pull of the other kind going, a worker that doesn't run
//      run 2, the switches, Clay's pause and its reserve); each pull listed
//      with its own label and counts (start.mjs CLAY_RUN_FIELDS' at: the
//      companies asked, the people found, those written, those at another
//      company), also in P2b while one goes and in P7c after its page; run 1's
//      Start and poll carry read, ended and its job types (query_roles)
//   P10. run 2's engine on the stand-in (made-up clients CLTEST_R3...): role
//      by role, the next role appended before the pull finishes, only where
//      nobody was matched back in the pass and nobody usable or in work is
//      there now (a round's earlier person with no usable email leaves it
//      open); each company's asks row kept in the page's own statement (a role
//      marked once its batch's search ended with nobody more, or for a company
//      that returned someone; the person found; settled all_roles after the
//      last role with nobody written); the next pull carrying a round on, a
//      recent one left, an old one begun again; a pull ending on its size, or a
//      search cut short at its own allowance, leaving the rest to carry on; the
//      reserve, Clay's pause, three lost pages; the 100 queries and the results
//      left; a 404 remade with its companies kept and their people first; a
//      cancel; a lead run's stamp; run 1 beside it as before; a client with no
//      places; a 400 when a search is made or on its first page split in two
//      inside its entry down to one company, the refused web address settled
//      with Clay's words, a suspect held until a query of its role is taken,
//      and a query refused for another reason ending the pull in error
//   P9. run 2's companies (companies.mjs, made-up clients CLTEST_AT..., no
//      Clay): each rule leaves its seeded row out under its own reason (a
//      duplicate of another row, C6, is never counted), the
//      counts are the list, the order (resuming first), a demo ask never
//      blocks a live one, a pool or the caller's transaction (its timeout put
//      back), the host checks; then 20,000 company rows in one transaction,
//      rolled back: EXPLAIN reads enrich_cells only by its primary key and
//      enrich_cells_filter_idx (no Seq Scan on enrich_cells or leads), and
//      past its timeout the read answers null ("not counted"); and P9f, run
//      2's sweep (asks.mjs) on those rows: no Seq Scan on enrich_cells,
//      enrich_rows or enrich_contacts, 500 settled within its time limit
//   P11. run 2's companies settled by the worker's sweep (asks.mjs; made-up
//      clients CLTEST_R4..., after P9, so P9e's read meets the asks table as
//      before): once a company's last pull has ended and nobody under it is
//      being worked (held, queued, running or waiting), found when someone
//      there is usable or waits for Enrichley (from any source; found_row_id
//      names them), else all_roles when every role of its round was asked; a
//      role left with nobody usable stays asking for the next pull; an open
//      pull's companies, a settled one and a row a Start holds (skipped, never
//      waited for) left alone; only the companies that settle count towards
//      the limit; nothing but asks rows written (no AI Ark company row queued
//      again: the AI Ark rows' own AI searches keep today's rule); before 161,
//      nothing; the days before a settled company is asked again
//      (recheck_days); the companies judged again once locked (a person
//      queued or found meanwhile counts); through the engine, a round carried
//      on at its next role by a later pull, settled by the sweep once its
//      person was worked, asked again only after its days (the setting's, read
//      at each Start: 90, then 30), and a Start the sweep overtakes refused
//      (409 companies_changed); a company marked a duplicate after its round
//      found someone (the person listed under its own row since C6 build
//      stage 10) settles found, and so does its own row's round
//   K. Clay counts (C10 step 3; made-up clients CLTEST_K..., the count's
//      settings small, each search's pages scripted, or the demo stand-in
//      itself): K0 a count's numbers and words with no database; K1 a Start's
//      refusals in words with nothing written, and the count (no table,
//      delivery or row); K2 and K3 the dedupe across pages (the same record
//      again, a web address it counted: a duplicate), the client's table, an
//      earlier pull's record, records a count only listed weighed again by a
//      later pull and count and never left out of a query; K4 and K5 the
//      check-in, Keep counting, the ceiling, Stop here and Continue; K6 a
//      people count (duplicates by LinkedIn address and name across job types,
//      the room with the table's people and its own, no row) and a later
//      people pull; K7 to K12 lost answers (exact: nothing missing), Continue
//      for counts and pulls and its refusals, remake_max, a third expiry, a
//      402, a 429 to a count's twelfth try (a pull's sixth), a cancel and a
//      row still held; K13 a pull's end words; K14 a demo count; K15 the claim
//      taking an add since step 5 (one naming no count ends in error; rolled
//      back)
//   L. Add from the count (C10 step 5; made-up clients CLTEST_L..., counts on
//      the stand-in, adds asking Clay nothing): L0 an add's numbers and words;
//      L1 its Start (Add all's size what is left) and a lead run's Clay stage
//      beside an add and a count; L2 Stop adding (queued, mid-slice, after some
//      were taken) and the room a slice takes; L3 Add all, a slice that lost
//      its claim first writing nothing; L4 Add N; L5 the waits, a failing
//      slice, counts switched off, a pipeline switched off; L6 a people add;
//      L7 the routes; L8 Keep counting beside an Add all, and an add whose list
//      empties while it waits; L9 Add 600 over two slices; L10 a people add's
//      room and its Stop adding
//   Z. nothing reached a network, the key in no log line, the settings back,
//      nothing made left

import pg from "pg";
import dns from "node:dns";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dropPaidKeys, inTx, localDatabaseUrl, routeLoader, seedFixtureVariant } from "./fixtures/test-support.mjs";
import { backOutSql, SHAPES_158, SHAPES_166, status166 } from "./fixtures/migration-166.mjs";
import {
  CLAY_BASE_URL, ClayError, clayFor, createClay, keyFingerprint, keyProblem, REQUEST_MAX, REQUEST_MAX_SMALL, resetClayClients, rpsOf,
} from "./lib/clay/client.mjs";
import {
  CLAY_DEMO_KEY, createClayDemoTransport, DEMO_AT_PEOPLE, DEMO_AT_VARIANTS, DEMO_INLINE_IDS_MAX, DEMO_OWNER, DEMO_WORKSPACE, demoAtPerson, demoCompanyName,
  demoOtherCompanyName,
} from "./lib/clay/demo.mjs";
import {
  clearClayPause, dateIn, LOST_PAGES_MAX, lostPageStreak, pageAsk, pauseAfter402, pauseOf, pauseText, periodQuotaOf, PROBE_SIZE, quota402,
  QUOTA_FRESH_MS, readClayQuota, recordClayPause, recordPeriodQuota, reserveOf, RESERVE_PCT, reserveStopText, roomOf, searchQuotaOf, startRoom,
} from "./lib/clay/quota.mjs";
import {
  addDiskRefusal, addWorkerRefusal, atCompaniesLeftOut, atCompaniesNoneRefusal, atCompaniesWorkerRefusal, CLAY_ADD_CAPABILITY, CLAY_AT_COMPANIES_CAPABILITY,
  CLAY_COUNT_CAPABILITY, CLAY_SEARCH_CAPABILITY, claySwitchRefusal, clayStateRefusal, countDiskRefusal, countSwitchRefusal, countWorkerRefusal,
} from "./lib/clay/refusals.mjs";
import {
  ADD_DISK_LOOK_MS, ADD_LOOK_MS, ADD_OPEN_MAX, ADD_SLICE, addCardOf, addDiskWait, addRoom, addStopWords, diskGibOf, isClayAdd,
} from "./lib/clay/add.mjs";
import { CLAY_READ_EVERY_MS, createClayHealth } from "./lib/clay/health.mjs";
import { clientRunsFrom, triggerRefusal } from "./lib/client-runs/settings.mjs";
import { planPull } from "./lib/client-runs/pull.mjs";
import {
  CLAY_COUNT_LABELS, CLAY_SEARCH_RANGES, clayCountFrom, claySearchFrom, cleanClaySearch, FLAGS, flagOn, SETTINGS_DEFAULTS, settingsFrom,
} from "./lib/enrich/settings.mjs";
import { CLAY_COMPANY_SIZES, CLAY_COMPANY_TYPES, CLAY_INDUSTRIES, clayIndustriesFor, clayIndustry, claySeniority, isClayCountry, sizeParts } from "./lib/clay/fields.mjs";
import {
  AT_BATCH_IDS_MAX, AT_COMPANIES_BATCH_IDS, AT_COMPANIES_FIELD, AT_COMPANIES_QUERY_CHARS, AT_COMPANIES_TEMPLATE, AT_INLINE_IDS_MAX, AT_QUERY_CHARS_MAX, atCompaniesParts,
  atCompaniesPiece, atCompaniesQueries, clayListsOf, clayValue, companyQueryPlan, keywordsToSend, notCovered, packCompanies, PEOPLE_EXCLUDE_FN, peopleQueryPlan, placeUnits, QUERIES_MAX,
  QUERY_CHARS, sizeTopOf, withHeld, wordTitles,
} from "./lib/clay/query.mjs";
import { normalizeCompanyName } from "./lib/enrich/clay-tools.mjs";
import {
  asksCurrentJob, clayCompanyInputs, clayPersonInputs, companyKey, companyNameWords, currentJob, headOfficeOf, isCurrentJob, linkedinKey, linkedinUrlOf,
  MATCH_MISSES, MATCH_TIERS, matchedJobAt, nameKey, officePlaceOf, personCompanyInputs, personCompanyRowKey, personPlaceOf, personSourceObject,
} from "./lib/clay/map.mjs";
import { CLAY_FOUND_BY, CLAY_LABELS, isClaySource } from "./lib/clay/labels.mjs";
import { advanceOneClayRun, CLAY_LEASE_MIN, clayRunDue, PERSON_COMPANY_ROW_SQL, PULL_ATTEMPTS, REFUSED_MAX, REWEIGHED_OUTCOMES } from "./lib/clay/runs.mjs";
import {
  atCompaniesDefaultSize, atCompaniesFirst, atCompaniesPlan, atCompaniesRunFilters, atCompaniesVersion, cancelClayRun, CLAY_COUNT_SIZE_MAX, CLAY_PURPOSES,
  CLAY_SIZE_MAX, CLAY_WHO, clayCountById, clayCountCompanies, clayCountExamples, clayCountsFor, clayPlan, clayRunsFor, clayWorkerView, continueClayRun,
  COUNT_EXAMPLES, countExampleOf, databaseSize, heldDomains, heldPeople, heldPeopleAt, startClayCount, startClayPull, stopCountHere,
  addModeRefusal, CLAY_ADD_SIZE_MAX, clayAddById, clayAddsFor, clayAddWorked, clayCountLeft, startClayAdd,
} from "./lib/clay/start.mjs";
import {
  CLAY_PURPOSE_KINDS, clayPurposeOf, COUNT_ATTEMPTS, COUNT_SEARCH_MAX, countAhead, countCardOf, countExact, countMatchesOf, countMost, countNumbersOf, countSearchName,
  countStopWords, isClayCount,
} from "./lib/clay/count.mjs";
import { ensurePipelineTables } from "./lib/enrich/templates.mjs";
import {
  AT_COMPANIES_REASONS, AT_COMPANIES_SQL, AT_COMPANIES_TIMEOUT_MS, atCompaniesCounts, atCompaniesFor, atCompaniesRead, hostProblem, WEBSITE_BUILDERS,
} from "./lib/clay/companies.mjs";
import * as domainLists from "./lib/enrich/domain.mjs";
import {
  CLAY_ASKS_LOCK_SQL, CLAY_ASKS_REQUEUE_LIMIT, CLAY_ASKS_REQUEUE_MINUTES, CLAY_ASKS_REQUEUE_SQL, CLAY_ASKS_SETTLE_LIMIT, CLAY_ASKS_SETTLE_MS, CLAY_ASKS_SETTLE_SQL,
  PEOPLE_IN_WORK, settleClayAsks, settleLogLine,
} from "./lib/clay/asks.mjs";
import { PEOPLE_COLUMNS, PEOPLE_FOUND_BY, PEOPLE_INPUT_KEYS, PEOPLE_INPUTS, sourceObject } from "./lib/enrich/people-template.mjs";
import { SCREENED_ROW, UPLOAD_AREA_GATED, UPLOAD_NEVER, UPLOAD_SPEND_GATE } from "./lib/enrich/upload-people.mjs";
import { releaseHeldPeopleRows } from "./lib/enrich/held.mjs";
import { keywordsFor } from "./lib/aiark/linkedin-settings.mjs";
import { isLinkedinSource } from "./lib/aiark/linkedin-labels.mjs";
import { linkedinSwitchRefusal } from "./lib/aiark/linkedin-refusals.mjs";
import { COMPANY_ACTIONS } from "./lib/enrich/company-actions.mjs";
import { CLIENT_ACTIONS, geoFor, resetClientChecks } from "./lib/enrich/client-checks.mjs";
import { companySummaryV2 } from "./lib/enrich/project-company.mjs";
import { followOwnRows } from "./lib/enrich/project-contacts.mjs";
import { COMPANY_CLAY_INPUT_KEYS, COMPANY_INPUT_KEYS_V2 } from "./lib/enrich/company-template-v2.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["CLAY_API_KEY", "CLAY_RPS", "CLAY_DEMO"]) delete process.env[k];

// The made-up key the checks use: made at run time, never a real key, never printed.
const KEY = `cltest-${randomUUID()}`;

// ── Every console line, kept to be searched for the key ─────────────────────
const lines = [];
for (const name of ["log", "error", "warn", "info", "debug"]) {
  const real = console[name].bind(console);
  console[name] = (...args) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.message}\n${a.stack}` : safeJson(a))).join(" "));
    real(...args);
  };
}
function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${String(detail).slice(0, 700)}` : ""}`);
}
const section = (s) => console.log(`\n${s}`);
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
/** The error a promise ends with (null when it resolves). */
const failure = async (p) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e;
  }
};

// ── No network ──────────────────────────────────────────────────────────────
const net = { clay: [], other: 0, dns: 0 };
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (u.hostname === "api.clay.com") net.clay.push({ url: u.href, method: init.method, headers: { ...(init.headers ?? {}) }, body: init.body ?? null });
  else net.other++;
  throw Object.assign(new TypeError("fetch failed: test-clay allows no network"), { cause: { code: "ECONNREFUSED" } });
};
for (const name of ["resolveMx", "resolve", "resolve4", "resolve6", "resolveAny", "lookup"]) {
  dns.promises[name] = async () => {
    net.dns++;
    throw Object.assign(new Error("DNS refused: test-clay allows no network"), { code: "ECONNREFUSED" });
  };
}

/**
 * The reset of the made-up allowances the engine reads with the real clock (the
 * stand-ins below, and what parts E and P record in clay_quota): far ahead, so no
 * check depends on today's date. Checks on their own clock (NOW, or the rig's
 * clock below, both 2026-12-14) keep 2027-01-01, the legacy plan's next reset.
 */
const RESET = "2099-01-01T00:00:00.000Z";
const RESET_DAY = "1 January 2099";

/** A clock the stand-in waits move on: waits cost no time, and each is recorded. */
function clock(start = Date.parse("2026-12-14T12:00:00Z")) {
  const c = { t: start, waits: [], onWait: null };
  c.now = () => c.t;
  c.wait = async (ms) => {
    c.waits.push(ms);
    c.t += ms;
    c.onWait?.(ms);
  };
  return c;
}
/** A client on a fresh stand-in, with its clock. */
function rig({ plan = "paid", matches = 250, periodLimit = 1_000_000, periodUsed = 0, rps = 5, random = () => 0, resetsAt = RESET } = {}) {
  const clk = clock();
  const tx = createClayDemoTransport({ key: KEY, plan, matches, periodLimit, periodUsed, resetsAt });
  const times = [];
  const timed = async (req) => {
    times.push(clk.t);
    return tx(req);
  };
  const client = createClay({ key: KEY, transport: timed, rps, wait: clk.wait, now: clk.now, random });
  return { clk, tx, state: tx.state, client, times };
}
const q = (s) => `select from companies where industry in ("Facilities Services") and locations.any(is_headquarters = true and city in ("${s}"))`;

// ── A. No database ──────────────────────────────────────────────────────────

function partA() {
  section("A1. The clay_search setting as read (shipped off) and as 158 seeds it");
  const D = SETTINGS_DEFAULTS.clay_search;
  const AT = { run_size: 200, recheck_days: 90, batch_ids: 100, query_chars: 12000, state_guard: true };
  const COUNT = { enabled: false, tags: [], check_in: 25_000, ceiling: 200_000, page_size: 500, keep_days: 90, remake_max: 20_000, disk_line_gib: 118 };
  check("the defaults: off, no client, 100 a page, 13 a company, 15% kept back, lead runs 200 people and 500 companies, 8,000 characters, 200 held records, no company lookup; " +
    "run 2 (161, the pilot probe's numbers): 200 in a lead run, 90 days before a company is asked again, 100 companies a query, queries of 12,000 characters, kept to the client's states; " +
    "the Clay count (166, C10's plan): its own switch off with no client (C10 step 4), asks to go on after 25,000, reads at most 200,000, pages of 500, a counted record kept 90 days, a dropped search read again only under 20,000, the disk line at 118 GiB",
    same(D, { enabled: false, tags: [], page_size: 100, people_per_company: 13, reserve_pct: 15, run_sizes: { people: 200, companies: 500 },
      query_chars: 8000, exclude_max: 200, people_company_lookup: false, at_companies: AT, count: COUNT }), JSON.stringify(D));
  const lead = { ...D };
  delete lead.at_companies;
  delete lead.count;
  check("... 158 seeds exactly these but run 2's numbers (161 seeds nothing) and the count's (166 seeds nothing), which its row reads as their defaults",
    same(seeded(), lead) && same(claySearchFrom(seeded()), D), JSON.stringify(seeded()));
  check("nothing stored, or something not a setting: the defaults", [undefined, null, [], "on", 5].every((x) => same(claySearchFrom(x), D)));
  check("... and settingsFrom with no row reads it off: no client is on", same(settingsFrom([]).clay_search, D) && !settingsFrom([]).flagOn("clay_search", "CLTEST_A"));
  const odd = claySearchFrom({
    enabled: "true", tags: [" cltest_a ", "CLTEST_A", "*", 7, ""], page_size: 501, people_per_company: 0, reserve_pct: 91, run_sizes: { people: 0, companies: 50_001 },
    query_chars: 999, exclude_max: 1001, people_company_lookup: "yes", at_companies: { run_size: -1, recheck_days: 366, batch_ids: 0, query_chars: 999, state_guard: "yes" },
    count: { enabled: "true", check_in: 0, ceiling: 1_000_001, page_size: 501, keep_days: 366, remake_max: -1, disk_line_gib: 0 },
  });
  check("a value of the wrong type or out of range reads as its default; tags trimmed, upper case, once each",
    same(odd, { ...D, tags: ["CLTEST_A"] }), JSON.stringify(odd));
  check("... run 2's numbers each on their own: one bad field leaves the others as stored, and a block that isn't one reads as the defaults",
    same(claySearchFrom({ at_companies: { run_size: 50_001, recheck_days: 30, batch_ids: 2.5, query_chars: 30_001, state_guard: false } }).at_companies, { ...AT, recheck_days: 30, state_guard: false }) &&
      same(claySearchFrom({ at_companies: "on" }).at_companies, AT) && same(claySearchFrom({ at_companies: [1] }).at_companies, AT));
  check("... more than 500 companies a query (Clay takes 1,000 inline identifiers, companies and held addresses together; stage 1 allowed 1,000): read as 100",
    claySearchFrom({ at_companies: { batch_ids: 501 } }).at_companies.batch_ids === 100 && claySearchFrom({ at_companies: { batch_ids: 1_000 } }).at_companies.batch_ids === 100);
  const good = claySearchFrom({
    enabled: true, tags: ["cltest_a"], page_size: 500, people_per_company: 1, reserve_pct: 0, run_sizes: { people: 1, companies: 50_000 },
    query_chars: 100_000, exclude_max: 0, people_company_lookup: true, at_companies: { run_size: 0, recheck_days: 0, batch_ids: 1, query_chars: 1_000, state_guard: false },
  });
  const good2 = claySearchFrom({ at_companies: { run_size: 50_000, recheck_days: 365, batch_ids: 500, query_chars: 30_000, state_guard: true } }).at_companies;
  check("the bounds themselves are kept", good.page_size === 500 && good.people_per_company === 1 && good.reserve_pct === 0 &&
    same(good.run_sizes, { people: 1, companies: 50_000 }) && good.query_chars === 100_000 && good.exclude_max === 0 && good.people_company_lookup === true &&
    same(good.at_companies, { run_size: 0, recheck_days: 0, batch_ids: 1, query_chars: 1_000, state_guard: false }) &&
    same(good2, { run_size: 50_000, recheck_days: 365, batch_ids: 500, query_chars: 30_000, state_guard: true }));
  // The Clay count's numbers (clay_search.count, 166): each on its own, and a check-in over the ceiling read as the ceiling.
  const lows = { enabled: false, tags: [], check_in: 1, ceiling: 1, page_size: 1, keep_days: 0, remake_max: 0, disk_line_gib: 1 };
  const highs = { enabled: true, tags: ["CLTEST_A"], check_in: 50_000, ceiling: 1_000_000, page_size: 500, keep_days: 365, remake_max: 1_000_000, disk_line_gib: 100_000 };
  check("the count's bounds themselves are kept, both ends, and clayCountFrom reads the block as claySearchFrom does",
    same(claySearchFrom({ count: lows }).count, lows) && same(claySearchFrom({ count: highs }).count, highs) && same(clayCountFrom(highs), highs) &&
      same(clayCountFrom(undefined), COUNT) && same(clayCountFrom({ keep_days: 30 }), claySearchFrom({ count: { keep_days: 30 } }).count));
  check("... each on its own: one bad field (out of range, not whole, a number as text, null) leaves the others as stored",
    same(claySearchFrom({ count: { check_in: 50_001, ceiling: 300_000, page_size: 2.5, keep_days: "30", remake_max: null, disk_line_gib: 120 } }).count,
      { ...COUNT, ceiling: 300_000, disk_line_gib: 120 }) &&
      same(claySearchFrom({ count: { check_in: 10_000, ceiling: 0, page_size: 250, keep_days: 0, remake_max: 1_000_001, disk_line_gib: 100_001 } }).count,
        { ...COUNT, check_in: 10_000, page_size: 250, keep_days: 0 }));
  check("... a count block that isn't one reads as the defaults", [undefined, null, "on", 5, [1], true].every((x) => same(claySearchFrom({ count: x }).count, COUNT)));
  check("... a check-in over the ceiling reads as the ceiling (a count stops at its ceiling whatever its check-in), the stored one or the default",
    same(clayCountFrom({ check_in: 40_000, ceiling: 30_000 }), { ...COUNT, check_in: 30_000, ceiling: 30_000 }) &&
      same(clayCountFrom({ ceiling: 10_000 }), { ...COUNT, check_in: 10_000, ceiling: 10_000 }) &&
      same(clayCountFrom({ check_in: 30_000, ceiling: 30_000 }), { ...COUNT, check_in: 30_000, ceiling: 30_000 }) &&
      clayCountFrom({ check_in: 30_000, ceiling: 1_000_001 }).check_in === 30_000);
  // The counts' own switch and client list (C10 step 4): off with no client unless stored, read as every switch is.
  check("the counts' switch and client list: off with no client unless stored; on only as a boolean; tags trimmed, upper case, once each, no star",
    same(clayCountFrom({ enabled: "yes", tags: "CLTEST_A" }), COUNT) && clayCountFrom({ enabled: true }).enabled === true &&
      same(clayCountFrom({ tags: [" cltest_a ", "CLTEST_A", "*", 7, ""] }).tags, ["CLTEST_A"]) &&
      same(claySearchFrom({ count: { enabled: true, tags: ["cltest_a"], check_in: 30 } }).count, { ...COUNT, enabled: true, tags: ["CLTEST_A"], check_in: 30 }));

  section("A2. The three switches");
  check("clay_search, clay_companies, clay_people and clay_count are known switches", ["clay_search", "clay_companies", "clay_people", "clay_count"].every((f) => FLAGS.includes(f)));
  const on = (over) => settingsFrom([
    { key: "company_pipeline", value: { enabled: true, tags: ["CLTEST_A", "CLTEST_B"] } },
    { key: "people_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } },
    { key: "clay_search", value: { enabled: true, tags: ["CLTEST_A", "CLTEST_B", "CLTEST_C"] } },
    ...over,
  ]);
  const s = on([]);
  check("clay_search: on and listed", s.flagOn("clay_search", "cltest_a") && s.flagOn("clay_search", "CLTEST_C") && !s.flagOn("clay_search", "CLTEST_D"));
  check("clay_companies needs company pulls for the client too", s.flagOn("clay_companies", "CLTEST_B") && !s.flagOn("clay_companies", "CLTEST_C"));
  check("clay_people needs people runs and company pulls too", s.flagOn("clay_people", "CLTEST_A") && !s.flagOn("clay_people", "CLTEST_B") && !s.flagOn("clay_people", "CLTEST_C"));
  const off = on([{ key: "clay_search", value: { enabled: false, tags: ["CLTEST_A"] } }]);
  check("switched off: on for no client, whatever its list", !["clay_search", "clay_companies", "clay_people"].some((f) => off.flagOn(f, "CLTEST_A")));
  const old = { ...s };
  delete old.clay_search;
  check("a settings object from before 158 (no clay_search): off, never a throw", !flagOn(old, "clay_search", "CLTEST_A") && !flagOn(old, "clay_people", "CLTEST_A"));
  // The counts' own switch (C10 step 4): on top of clay_search, off with no client unless stored.
  const counts = (count, cs = { enabled: true, tags: ["CLTEST_A", "CLTEST_B", "CLTEST_C"] }) =>
    on([{ key: "clay_search", value: { ...cs, count } }]);
  check("clay_count: the Clay searches on for the client, and the counts' switch on with the client on its list; off (the default) for every client",
    counts({ enabled: true, tags: ["CLTEST_A", "CLTEST_D"] }).flagOn("clay_count", "cltest_a") && !counts({ enabled: true, tags: ["CLTEST_A", "CLTEST_D"] }).flagOn("clay_count", "CLTEST_B") &&
      !counts({ enabled: true, tags: ["CLTEST_A", "CLTEST_D"] }).flagOn("clay_count", "CLTEST_D") && !counts({ enabled: false, tags: ["CLTEST_A"] }).flagOn("clay_count", "CLTEST_A") &&
      !s.flagOn("clay_count", "CLTEST_A") && !counts({ enabled: true, tags: ["CLTEST_A"] }, { enabled: false, tags: ["CLTEST_A"] }).flagOn("clay_count", "CLTEST_A") &&
      !flagOn(old, "clay_count", "CLTEST_A") && !flagOn({ ...s, clay_search: { enabled: true, tags: ["CLTEST_A"] } }, "clay_count", "CLTEST_A"));
  const cOff = countSwitchRefusal(s, "cltest_a");
  const cList = countSwitchRefusal(counts({ enabled: true, tags: ["CLTEST_B"] }), "cltest_a", "continued");
  check("its refusal in words: off, or the client not on its list (for a Start, and for Continue); none when on for the client",
    cOff?.code === "count_off" && cOff.error === "Clay counts are off, so nothing was counted. An admin can switch them on in the settings." &&
      cList?.code === "count_not_listed" && cList.error === "CLTEST_A is not on the Clay counts' client list, so nothing was continued. An admin adds it in the settings." &&
      countSwitchRefusal(counts({ enabled: true, tags: ["CLTEST_A"] }), "CLTEST_A") === null && countSwitchRefusal({}, "CLTEST_A")?.code === "count_off",
    JSON.stringify([cOff, cList]));

  section("A3. The settings sheet's save of clay_search");
  const full = { ...D, enabled: true, tags: ["cltest_a", " CLTEST_A "], run_sizes: { people: 150, companies: 400 } };
  const c1 = cleanClaySearch(full, undefined);
  check("a good save: tags upper case, once each, every number kept",
    c1.value && same(c1.value, { ...D, enabled: true, tags: ["CLTEST_A"], run_sizes: { people: 150, companies: 400 } }), JSON.stringify(c1));
  const kept = cleanClaySearch({ reserve_pct: 20 }, { ...D, enabled: true, tags: ["CLTEST_B"], page_size: 50 });
  check("a field left out keeps its stored value", kept.value?.reserve_pct === 20 && kept.value.enabled === true && same(kept.value.tags, ["CLTEST_B"]) && kept.value.page_size === 50,
    JSON.stringify(kept));
  const half = cleanClaySearch({ run_sizes: { people: 300 } }, { ...D, run_sizes: { people: 10, companies: 20 } });
  check("... a lead-run size left out too", same(half.value?.run_sizes, { people: 300, companies: 20 }), JSON.stringify(half));
  const bad = cleanClaySearch({
    enabled: "yes", tags: ["not a tag!"], page_size: 0, people_per_company: 101, reserve_pct: 91, run_sizes: { people: 1.5, companies: 0 },
    query_chars: 500, exclude_max: -1, people_company_lookup: 1,
  }, undefined);
  check("every bad field is refused with its own reason (10), nothing replaced",
    bad.value === null && bad.errors.length === 10 && ["Clay searches must be on or off", "is not a client tag", "results a page", "people a company",
      "kept back", "a lead run's people", "a lead run's companies", "the longest query", "held records left out", "fetching each person's company"].every((w) => bad.errors.some((e) => e.includes(w))),
    JSON.stringify(bad.errors));
  check("not an object: refused", cleanClaySearch(null, undefined).value === null && cleanClaySearch([], undefined).errors.length === 1);
  check("run sizes that aren't an object: refused", cleanClaySearch({ run_sizes: 5 }, undefined).value === null);
  check("the ranges are the sheet's", same(CLAY_SEARCH_RANGES.page_size, { min: 1, max: 500 }) && same(CLAY_SEARCH_RANGES.reserve_pct, { min: 0, max: 90 }) &&
    same(CLAY_SEARCH_RANGES.run_size, { min: 1, max: 50_000 }) &&
    same(CLAY_SEARCH_RANGES.at_companies, {
      run_size: { min: 0, max: 50_000 }, recheck_days: { min: 0, max: 365 }, batch_ids: { min: 1, max: 500 }, query_chars: { min: 1_000, max: 30_000 },
    }));
  check("... and run 2's query builder keeps to them (query.mjs): 100 companies a query by default, at most 500; 12,000 characters by default, 1,000 to 30,000; run 1 keeps 8,000",
    AT_COMPANIES_BATCH_IDS === D.at_companies.batch_ids && AT_BATCH_IDS_MAX === CLAY_SEARCH_RANGES.at_companies.batch_ids.max &&
      AT_COMPANIES_QUERY_CHARS === D.at_companies.query_chars && AT_QUERY_CHARS_MAX === CLAY_SEARCH_RANGES.at_companies.query_chars.max &&
      CLAY_SEARCH_RANGES.at_companies.query_chars.min === 1_000 && QUERY_CHARS === D.query_chars && D.query_chars === 8000 && AT_INLINE_IDS_MAX === 1000 &&
      AT_BATCH_IDS_MAX < AT_INLINE_IDS_MAX);
  // Run 2's numbers (161).
  const storedAt = { ...D, at_companies: { run_size: 0, recheck_days: 30, batch_ids: 150, query_chars: 9000, state_guard: false } };
  const atSaved = cleanClaySearch({ at_companies: { run_size: 300, recheck_days: 120, batch_ids: 500, query_chars: 30_000, state_guard: true } }, D);
  check("run 2's numbers saved, the bounds included", same(atSaved.value?.at_companies, { run_size: 300, recheck_days: 120, batch_ids: 500, query_chars: 30_000, state_guard: true }) &&
    same(cleanClaySearch({ at_companies: { run_size: 0, recheck_days: 0, batch_ids: 1, query_chars: 1_000, state_guard: false } }, D).value?.at_companies,
      { run_size: 0, recheck_days: 0, batch_ids: 1, query_chars: 1_000, state_guard: false }),
    JSON.stringify(atSaved));
  check("... a field of them left out keeps its stored value, and so does the block left out (before 161: the defaults)",
    same(cleanClaySearch({ at_companies: { batch_ids: 175 } }, storedAt).value?.at_companies, { run_size: 0, recheck_days: 30, batch_ids: 175, query_chars: 9000, state_guard: false }) &&
      same(cleanClaySearch({ at_companies: { query_chars: 15_000 } }, storedAt).value?.at_companies, { ...storedAt.at_companies, query_chars: 15_000 }) &&
      same(cleanClaySearch({ reserve_pct: 20 }, storedAt).value?.at_companies, storedAt.at_companies) && same(cleanClaySearch({ reserve_pct: 20 }, lead).value?.at_companies, AT));
  const atBad = cleanClaySearch({ at_companies: { run_size: 50_001, recheck_days: 366, batch_ids: 501, query_chars: 30_001, state_guard: "on" } }, storedAt);
  check("... out of range or not on or off: refused, each with its reason, nothing replaced",
    atBad.value === null && atBad.errors.length === 5 && [
      "Clay searches: run 2's size in a lead run (0: no run 2) must be a whole number from 0 to 50,000.",
      "Clay searches: the days before run 2 asks about a company again must be a whole number from 0 to 365.",
      "Clay searches: the companies in one run-2 query must be a whole number from 1 to 500.",
      "Clay searches: run 2's longest query (characters) must be a whole number from 1,000 to 30,000.",
      "Clay searches: keeping run 2 to the client's own states must be on or off.",
    ].every((w) => atBad.errors.includes(w)), JSON.stringify(atBad.errors));
  check("... the lower ends too (no company, a query under 1,000 characters)",
    same(cleanClaySearch({ at_companies: { batch_ids: 0, query_chars: 999 } }, storedAt).errors, [
      "Clay searches: the companies in one run-2 query must be a whole number from 1 to 500.",
      "Clay searches: run 2's longest query (characters) must be a whole number from 1,000 to 30,000.",
    ]));
  check("... and a run 2 block that isn't one: refused", cleanClaySearch({ at_companies: 5 }, storedAt).value === null &&
    /^Clay searches: run 2's settings must be/.test(cleanClaySearch({ at_companies: [] }, storedAt).errors[0] ?? "") &&
    cleanClaySearch({ at_companies: { run_size: -1 } }, storedAt).errors.length === 1);
  // The Clay count's numbers (166).
  const N = D.count;
  const storedN = { ...D, count: { check_in: 10_000, ceiling: 100_000, page_size: 250, keep_days: 30, remake_max: 5_000, disk_line_gib: 110 } };
  // As stored before C10 step 4 (no switch): read off, no client.
  const storedNRead = claySearchFrom(storedN).count;
  const nAll = { enabled: true, tags: ["CLTEST_A"], check_in: 50_000, ceiling: 1_000_000, page_size: 500, keep_days: 365, remake_max: 1_000_000, disk_line_gib: 100_000 };
  const nLow = { enabled: false, tags: [], check_in: 1, ceiling: 1, page_size: 1, keep_days: 0, remake_max: 0, disk_line_gib: 1 };
  check("the count's numbers saved, both ends of each range", same(cleanClaySearch({ count: nAll }, D).value?.count, nAll) &&
    same(cleanClaySearch({ count: nLow }, D).value?.count, nLow), JSON.stringify(cleanClaySearch({ count: nAll }, D)));
  check("... a field of them left out keeps its stored value, and so does the block left out (before 166: the defaults); the rest of clay_search untouched",
    same(storedNRead, { enabled: false, tags: [], ...storedN.count }) &&
      same(cleanClaySearch({ count: { keep_days: 60 } }, storedN).value?.count, { ...storedNRead, keep_days: 60 }) &&
      same(cleanClaySearch({ reserve_pct: 20 }, storedN).value?.count, storedNRead) && same(cleanClaySearch({ reserve_pct: 20 }, lead).value?.count, N) &&
      same(cleanClaySearch({ count: { page_size: 300 } }, storedN).value?.at_companies, storedN.at_companies));
  const nBad = cleanClaySearch({ count: { check_in: 50_001, ceiling: 1_000_001, page_size: 501, keep_days: 366, remake_max: 1_000_001, disk_line_gib: 100_001 } }, storedN);
  check("... out of range: refused, each with its reason in words, nothing replaced",
    nBad.value === null && same(nBad.errors, [
      "Clay counts: the results a count reads before it asks to go on must be a whole number from 1 to 50,000.",
      "Clay counts: the most one count reads must be a whole number from 1 to 1,000,000.",
      "Clay counts: results a page must be a whole number from 1 to 500.",
      "Clay counts: the days a counted record is kept for later pulls must be a whole number from 0 to 365.",
      "Clay counts: the most a dropped search may have read to be read again must be a whole number from 0 to 1,000,000.",
      "Clay counts: the disk line (GiB of the database and its WAL) must be a whole number from 1 to 100,000.",
    ]), JSON.stringify(nBad.errors));
  check("... the lower ends too, and a number that isn't whole or is text",
    same(cleanClaySearch({ count: { check_in: 0, ceiling: 0, page_size: 0, keep_days: -1, remake_max: -1, disk_line_gib: 0 } }, storedN).errors.length, 6) &&
      cleanClaySearch({ count: { disk_line_gib: 117.5 } }, storedN).errors[0] === `${CLAY_COUNT_LABELS.disk_line_gib} must be a whole number from 1 to 100,000.` &&
      cleanClaySearch({ count: { page_size: "500" } }, storedN).value === null);
  check("... a check-in over the ceiling: refused in words, whether both are sent or the ceiling alone is lowered under the stored check-in; equal is fine",
    same(cleanClaySearch({ count: { check_in: 30_000, ceiling: 20_000 } }, storedN).errors,
      ["Clay counts: the results a count reads before it asks to go on (30,000) must be no more than the most one count reads (20,000)."]) &&
      same(cleanClaySearch({ count: { ceiling: 5_000 } }, storedN).errors,
        ["Clay counts: the results a count reads before it asks to go on (10,000) must be no more than the most one count reads (5,000)."]) &&
      same(cleanClaySearch({ count: { check_in: 20_000, ceiling: 20_000 } }, storedN).value?.count, { ...storedNRead, check_in: 20_000, ceiling: 20_000 }));
  const onSaved = cleanClaySearch({ count: { enabled: true, tags: ["cltest_a", " CLTEST_A ", "cltest_b"] } }, storedN);
  const switchBad = cleanClaySearch({ count: { enabled: "yes", tags: "CLTEST_A" } }, storedN);
  const tagBad = cleanClaySearch({ count: { tags: ["not a tag!"] } }, storedN);
  check("the counts' switch and client list saved on their own (tags upper case, once each), the numbers kept; refused in words when not on or off, not a list, or not tags",
    same(onSaved.value?.count, { ...storedNRead, enabled: true, tags: ["CLTEST_A", "CLTEST_B"] }) &&
      same(cleanClaySearch({ count: { enabled: false } }, { ...D, count: { enabled: true, tags: ["CLTEST_A"] } }).value?.count, { ...N, tags: ["CLTEST_A"] }) &&
      switchBad.value === null && same(switchBad.errors, ["Clay counts must be on or off.", "Clay counts: the client list must be a list of tags."]) &&
      tagBad.value === null && same(tagBad.errors, ["Clay counts: not a tag! is not a client tag."]), JSON.stringify([onSaved, switchBad.errors, tagBad.errors]));
  check("... a count block that isn't one: refused", cleanClaySearch({ count: 5 }, storedN).value === null &&
    /^Clay counts: the count's settings must be/.test(cleanClaySearch({ count: [] }, storedN).errors[0] ?? "") && cleanClaySearch({ count: null }, storedN).errors.length === 1);
  check("the count's ranges: the check-in at most what one pull reads (CLAY_SIZE_MAX), the ceiling at most a count's size in the database (CLAY_COUNT_SIZE_MAX, 166), " +
    "pages as Clay takes them (at most 500, as the pulls' page_size), the disk line as a whole number of GiB",
    same(CLAY_SEARCH_RANGES.count, {
      check_in: { min: 1, max: 50_000 }, ceiling: { min: 1, max: 1_000_000 }, page_size: { min: 1, max: 500 }, keep_days: { min: 0, max: 365 },
      remake_max: { min: 0, max: 1_000_000 }, disk_line_gib: { min: 1, max: 100_000 },
    }) && CLAY_SEARCH_RANGES.count.check_in.max === CLAY_SIZE_MAX && CLAY_SEARCH_RANGES.count.ceiling.max === CLAY_COUNT_SIZE_MAX &&
      same(CLAY_SEARCH_RANGES.count.page_size, CLAY_SEARCH_RANGES.page_size) && N.check_in <= N.ceiling && N.ceiling <= CLAY_COUNT_SIZE_MAX &&
      Object.keys(CLAY_COUNT_LABELS).join() === Object.keys(N).join());

  section("A4. The allowance: what an answer says, the reserve, a page's size");
  const pq = periodQuotaOf({ limit: 1_000_000, used: 400_000, remaining: 600_000, resets_at: "2027-01-01T00:00:00Z", display_message: "1M a year" });
  check("period_quota read: numbers, the reset as ISO, the message", same(pq, { limit: 1_000_000, used: 400_000, remaining: 600_000, resetsAt: "2027-01-01T00:00:00.000Z", message: "1M a year" }),
    JSON.stringify(pq));
  check("period_quota missing or not numbers: null (the last one read is kept)",
    [undefined, null, {}, { limit: "1", used: 0, remaining: 0 }, { limit: 1, used: -1, remaining: 0 }, []].every((x) => periodQuotaOf(x) === null));
  check("search_quota read, or null", same(searchQuotaOf({ limit: 50, used: 20, remaining: 30, upgrade_url: "https://clay-demo.example/u" }), { limit: 50, used: 20, remaining: 30 }) &&
    searchQuotaOf({ limit: 50 }) === null);
  check("15% of 1,000,000 kept back is 150,000; of 100 it is 15; rounded up", reserveOf(1_000_000) === 150_000 && reserveOf(100, 15) === 15 && reserveOf(7, 15) === 2 && RESERVE_PCT === 15);
  check("the room: remaining less the reserve, never under 0; null when unknown",
    roomOf(pq) === 450_000 && roomOf({ limit: 1000, remaining: 100 }) === 0 && roomOf({ limit: 1000, remaining: 160 }) === 10 && roomOf(null) === null && roomOf({ limit: 0, remaining: 0 }) === null);
  check("... at another reserve", roomOf({ limit: 1000, remaining: 300 }, 25) === 50 && roomOf({ limit: 1000, remaining: 300 }, 0) === 300);
  const NOW = Date.parse("2026-12-14T12:00:00Z");
  const fresh = new Date(NOW - 5 * 60_000).toISOString();
  const big = { limit: 1_000_000, remaining: 600_000, resetsAt: "2027-01-01T00:00:00Z" };
  check("a page asks for the least of what is wanted, the page size and the most a call may ask for",
    pageAsk({ want: 1000, pageSize: 100, quota: big, readAt: fresh, now: NOW }).ask === 100 && pageAsk({ want: 40, pageSize: 100, quota: big, readAt: fresh, now: NOW }).ask === 40 &&
      pageAsk({ want: 1000, pageSize: 500, quota: big, readAt: fresh, requestMax: 50, now: NOW }).ask === 50);
  check("... never more than the room above the reserve", pageAsk({ want: 100, pageSize: 100, quota: { limit: 1000, remaining: 180 }, readAt: fresh, now: NOW }).ask === 30);
  const stop = pageAsk({ want: 100, pageSize: 100, quota: { limit: 1000, remaining: 150, resetsAt: "2027-01-01T00:00:00Z" }, readAt: fresh, now: NOW });
  check("no room: the pull stops, saying 15% and when it resets", stop.ask === 0 && stop.stop?.code === "clay_reserve" &&
    stop.stop.reason === "Stopped: pulling more would leave under 15% of Clay's search results for this period (it resets on 1 January 2027).", JSON.stringify(stop));
  check("the allowance not read yet: a probe of 25 at most",
    pageAsk({ want: 1000, pageSize: 100, now: NOW }).ask === PROBE_SIZE && pageAsk({ want: 1000, pageSize: 100, now: NOW }).probe === true && pageAsk({ want: 10, pageSize: 100, now: NOW }).ask === 10);
  check("an allowance read over an hour ago: a probe again (others share it)",
    pageAsk({ want: 1000, pageSize: 100, quota: big, readAt: new Date(NOW - QUOTA_FRESH_MS - 1).toISOString(), now: NOW }).ask === PROBE_SIZE);
  check("this search's own allowance used up: stop; part of it left: no more than that",
    pageAsk({ want: 100, pageSize: 100, quota: big, readAt: fresh, searchRemaining: 0, now: NOW }).stop?.code === "clay_search_spent" &&
      pageAsk({ want: 100, pageSize: 100, quota: big, readAt: fresh, searchRemaining: 12, now: NOW }).ask === 12);
  check("nothing more wanted: done", pageAsk({ want: 0, pageSize: 100, quota: big, readAt: fresh, now: NOW }).stop?.code === "done");

  section("A5. A Start against the reserve");
  check("a pull that fits starts; the largest is the room", same(startRoom({ size: 500, quota: big }), { ok: true, known: true, largest: 450_000, reason: null }));
  const tooBig = startRoom({ size: 500, quota: { limit: 1_000_000, remaining: 150_400, resetsAt: "2027-01-01T00:00:00Z" } });
  check("a pull that would go under 15% is refused, with the largest size allowed",
    tooBig.ok === false && tooBig.largest === 400 &&
      tooBig.reason === "A pull of 500 would leave under 15% of Clay's search results for this period (150,400 left, resetting on 1 January 2027). The largest pull now is 400.",
    JSON.stringify(tooBig));
  const none = startRoom({ size: 25, quota: { limit: 1_000_000, remaining: 90_000, resetsAt: "2027-01-01T00:00:00Z" } });
  check("no room at all: refused, saying so", none.ok === false && none.largest === 0 && /No Clay pull can start: 90,000 search results are left this period/.test(none.reason ?? ""), none.reason);
  check("the allowance not read yet: allowed (the first page probes)", same(startRoom({ size: 1000, quota: null }), { ok: true, known: false, largest: null, reason: null }));

  section("A6. Failed pages in a row, and a 402's limit");
  let streak = 0;
  const seen = [];
  for (const page of [{ possiblyCharged: 100 }, { possiblyCharged: 0 }, { possiblyCharged: 100 }, { failed: true }, { possiblyCharged: 50 }]) {
    const r = lostPageStreak(streak, page);
    streak = r.streak;
    seen.push(`${r.streak}${r.stop ? "!" : ""}`);
  }
  check(`a failed page adds one, a clean page ends the run, ${LOST_PAGES_MAX} in a row stop the pull`, seen.join(",") === "1,0,1,2,3!", seen.join(","));
  const kinds = [
    ["This request would exceed your plan's per-request result limit of 50 results.", "per_request"],
    ["Results per request may not exceed 50", "per_request"],
    ["This request would exceed the per-search result limit of 50 results.", "per_search"],
    ["Not enough data credits to run this search", "credits"],
    ["The API key owner's monthly limit was reached", "credits"],
    ["Your workspace has used its period result limit of 1,000,000 results. The limit resets at 2027-01-01T00:00:00.000Z.", "period"],
    ["You have used 1,000,000 of 1,000,000 results per year.", "period"],
    ["Something else went wrong", "unknown"],
    [null, "unknown"],
  ];
  const got = kinds.map(([m, want]) => [quota402(m, { now: NOW }).kind, want]);
  check("each 402's limit read from Clay's words", got.every(([a, b]) => a === b), JSON.stringify(got));
  const period = quota402("Your workspace has used its period result limit. The limit resets at 2027-01-01T00:00:00Z.", { now: NOW });
  check("the period's limit with its reset ahead: paused until then", period.until === "2027-01-01T00:00:00.000Z" && period.needsPerson === false, JSON.stringify(period));
  const words = quota402("Period limit reached; it resets on January 1, 2027.", { now: NOW });
  check("... a reset written in words", words.until === "2027-01-01T00:00:00.000Z", JSON.stringify(words));
  const two = quota402("You have used your period result limit since 2026-01-01. It resets on 2027-01-01.", { now: NOW });
  check("... a date already past in the message is not the reset: the first one ahead is", two.until === "2027-01-01T00:00:00.000Z", JSON.stringify(two));
  const lastKnown = quota402("Your workspace has used its period result limit.", { lastResetsAt: "2027-01-01T00:00:00Z", now: NOW });
  check("... with no date in it: the last reset read, while it is ahead", lastKnown.until === "2027-01-01T00:00:00.000Z", JSON.stringify(lastKnown));
  const past = quota402("Your workspace has used its period result limit.", { lastResetsAt: "2026-01-01T00:00:00Z", now: NOW });
  check("... a reset already past, or none known: until a person clears it", past.until === null && past.needsPerson === true &&
    quota402("period limit reached", { now: NOW }).needsPerson === true);
  check("per search, credits, per request and unknown: until a person clears it",
    ["per_search", "credits", "per_request", "unknown"].every((k) => {
      const m = kinds.find(([, w]) => w === k)[0];
      const r = quota402(m, { lastResetsAt: "2027-01-01T00:00:00Z", now: NOW });
      return r.kind === k && r.until === null && r.needsPerson === true;
    }));
  check("dates read from a message", dateIn("resets 2027-01-01") === "2027-01-01T00:00:00.000Z" && dateIn("at 2027-02-03T04:05:06+01:00") === "2027-02-03T03:05:06.000Z" &&
    dateIn("on March 5th, 2027") === "2027-03-05T00:00:00.000Z" && dateIn("no date here") === null);

  section("A7. The pause, and the refusals' words");
  const p1 = pauseOf({ paused_at: "2026-12-14T10:00:00Z", paused_until: "2027-01-01T00:00:00Z", paused_kind: "period", paused_message: "Period limit reached." }, NOW);
  check("a pause until the reset", p1.paused && p1.until === "2027-01-01T00:00:00.000Z" && !p1.needsPerson && p1.kind === "period");
  check("... its words, with Clay's own", pauseText(p1) === `Clay pulls are paused until it resets on 1 January 2027: Clay said the period's search results ran out (402). Clay's words: "Period limit reached."`,
    pauseText(p1));
  const p2 = pauseOf({ paused_at: "2026-12-14T10:00:00Z", paused_until: null, paused_kind: "credits", paused_message: null }, NOW);
  check("a pause until a person clears it", p2.paused && p2.needsPerson && p2.until === null &&
    pauseText(p2) === "Clay pulls are paused until a person clears the pause: Clay said the workspace's credits or a usage limit ran out (402).", pauseText(p2));
  check("a pause whose time has passed is over; no pause is no pause",
    !pauseOf({ paused_at: "2026-12-01T00:00:00Z", paused_until: "2026-12-14T11:59:59Z", paused_kind: "period" }, NOW).paused && !pauseOf(null, NOW).paused && pauseText({ paused: false }) === null);

  const S = (rows) => settingsFrom(rows);
  const all = S([
    { key: "company_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } },
    { key: "people_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } },
    { key: "clay_search", value: { enabled: true, tags: ["CLTEST_A"] } },
  ]);
  const ref = (rows, tag, kind) => claySwitchRefusal(S(rows), tag, kind)?.code ?? null;
  check("switched on for the client: no refusal for either kind", claySwitchRefusal(all, "CLTEST_A", "companies") === null && claySwitchRefusal(all, "cltest_a", "people") === null);
  check("each switch's refusal, in order",
    ref([], "CLTEST_A", "people") === "people_off" &&
      ref([{ key: "people_pipeline", value: { enabled: true, tags: [] } }], "CLTEST_A", "people") === "people_not_listed" &&
      ref([{ key: "people_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } }], "CLTEST_A", "people") === "pulls_off" &&
      ref([], "CLTEST_A", "companies") === "pulls_off" &&
      ref([{ key: "company_pipeline", value: { enabled: true, tags: [] } }], "CLTEST_A", "companies") === "not_listed" &&
      ref([{ key: "company_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } }], "CLTEST_A", "companies") === "clay_off" &&
      ref([{ key: "company_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } }, { key: "clay_search", value: { enabled: true, tags: [] } }], "CLTEST_A", "companies") === "clay_not_listed");
  const offWords = claySwitchRefusal(S([{ key: "company_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } }]), "CLTEST_A", "companies");
  check("... in plain words", offWords?.error === "Clay searches are off, so nothing was started. An admin can switch them on in the settings.", offWords?.error);
  const peopleNeedsCompanies = claySwitchRefusal(S([{ key: "people_pipeline", value: { enabled: true, tags: ["CLTEST_A"] } }]), "CLTEST_A", "people");
  check("... Find People names why company pulls are needed", /each person's company is worked by the company pipeline/.test(peopleNeedsCompanies?.error ?? ""), peopleNeedsCompanies?.error);
  const st = (o) => clayStateRefusal({ workerKey: true, workerCapable: true, size: 100, ...o })?.code ?? null;
  check("Clay's own refusals, in order: an old worker, no key, a pause, the reserve",
    st({ workerCapable: false, workerKey: false }) === "worker_clay" && st({ workerKey: false }) === "clay_key" && st({ pause: p2 }) === "clay_paused" &&
      st({ quota: { limit: 1000, remaining: 200 } }) === "clay_quota" && st({ quota: { limit: 1000, remaining: 300 } }) === null && st({}) === null);
  const keyWords = clayStateRefusal({ workerKey: false, workerCapable: true, size: 1 });
  check("... the missing key says where it goes, never what it is", /CLAY_API_KEY on the enrich-worker/.test(keyWords?.error ?? "") && CLAY_SEARCH_CAPABILITY === "clay_search", keyWords?.error);
  const quotaWords = clayStateRefusal({ workerKey: true, workerCapable: true, size: 100, quota: { limit: 1000, remaining: 200, resetsAt: "2027-01-01T00:00:00Z" } });
  check("... the reserve's refusal gives the largest size allowed", quotaWords?.largest === 50 && /The largest pull now is 50\. Nothing was started\.$/.test(quotaWords.error), JSON.stringify(quotaWords));

  section("A8. The key's checks, the pace, the client for a mode");
  check("no key, a key with a space or a line break, and an overlong key are refused with words that hold no key",
    keyProblem("") === "Needs CLAY_API_KEY (set on the enrich-worker only)" && keyProblem(undefined) !== null &&
      /a line break/.test(keyProblem(`${KEY}\nX`) ?? "") && /a space/.test(keyProblem(`${KEY} X`) ?? "") && /longer/.test(keyProblem("k".repeat(513)) ?? "") &&
      keyProblem(KEY) === null && !String(keyProblem(`${KEY}\n`)).includes(KEY));
  const broken = (() => {
    try {
      createClay({ key: `${KEY}\nX` });
      return null;
    } catch (e) {
      return e;
    }
  })();
  check("a client is never made with such a key, and the refusal doesn't quote it", broken instanceof Error && !broken.message.includes(KEY), broken?.message);
  check("calls a second: 1 by default, kept between 0.2 and 5", rpsOf(undefined) === 1 && rpsOf("2") === 2 && rpsOf("0") === 1 && rpsOf("abc") === 1 && rpsOf("99") === 5 && rpsOf("0.01") === 0.2);
  resetClayClients();
  const none2 = clayFor("live", { env: {} });
  check("live with no key: no client, and why", none2.client === null && none2.why === "Needs CLAY_API_KEY (set on the enrich-worker only)");
  check("demo without CLAY_DEMO=1: no client", clayFor("demo", { env: {} }).client === null && /CLAY_DEMO=1/.test(clayFor("demo", { env: {} }).why ?? ""));
  check("another mode: no client", clayFor("preview", { env: { CLAY_API_KEY: KEY } }).client === null);
  const liveA = clayFor("live", { env: { CLAY_API_KEY: ` ${KEY} ` } });
  const liveB = clayFor("live", { env: { CLAY_API_KEY: KEY } });
  const liveC = clayFor("live", { env: { CLAY_API_KEY: KEY, CLAY_RPS: "2" } });
  check("live with a key: one client a process for that key and pace (they share one pace)", liveA.client !== null && liveA.client === liveB.client && liveC.client !== liveB.client);
  check("... its stats carry no key", !safeJson(liveA.client.stats).includes(KEY) && liveA.client.stats.gap_ms === 1000 && liveC.client.stats.gap_ms === 500);
  check("the cache tells keys apart by a fingerprint that is not the key", keyFingerprint(KEY) !== KEY && keyFingerprint(KEY).length === 12 && !KEY.includes(keyFingerprint(KEY)));
  resetClayClients();
}

/** The clay_search value 158 seeds, read from the file. */
function seeded() {
  const m = /\('clay_search', '(\{[^']*\})'::jsonb\)/.exec(source("supabase/migrations/158_clay_search.sql"));
  return m ? JSON.parse(m[1]) : null;
}

// ── B. The client on the stand-in ───────────────────────────────────────────

async function partB() {
  section("B1. The key goes in the clay-api-key header, and nowhere else");
  const seenReqs = [];
  const recorder = async (req) => {
    seenReqs.push(req);
    return createClayDemoTransport({ key: KEY })(req);
  };
  const c0 = createClay({ key: KEY, transport: recorder, wait: async () => {}, rps: 5 });
  const made = await c0.create(q("Peoria"));
  const r0 = seenReqs[0];
  check("a create: POST to the base URL's /search/query-mode with the query as JSON",
    r0?.method === "POST" && r0.url === `${CLAY_BASE_URL}/search/query-mode` && JSON.parse(r0.body).query === q("Peoria") && made.sourceType === "companies" && /^search_demo_/.test(made.searchId),
    JSON.stringify({ url: r0?.url, made }));
  check("the key is in the clay-api-key header (not Bearer), and not in the address or the body",
    r0?.headers["clay-api-key"] === KEY && !("authorization" in (r0?.headers ?? {})) && !r0.url.includes(KEY) && !r0.body.includes(KEY));
  // The real transport, against the fetch this test refuses: the same request goes out, and its failure names no key.
  const real = createClay({ key: KEY, wait: async () => {}, rps: 5 });
  const lost = await failure(real.me());
  const sentReal = net.clay[0];
  check("the real transport sends GET /me with the key in its header only, and its refusal holds no key",
    sentReal?.url === `${CLAY_BASE_URL}/me` && sentReal.headers["clay-api-key"] === KEY && lost instanceof ClayError && lost.kind === "network" &&
      lost.message === "Clay did not answer (ECONNREFUSED)." && !lost.message.includes(KEY) && net.clay.length === 2,
    JSON.stringify({ n: net.clay.length, message: lost?.message }));
  const wrong = createClay({ key: `${KEY}-wrong`, transport: createClayDemoTransport({ key: KEY }), wait: async () => {}, rps: 5 });
  const e401 = await failure(wrong.create(q("Peoria")));
  check("a key Clay refuses: 401 is a key error, in plain words", e401?.kind === "key" && e401.status === 401 && e401.message === "Clay refused the key (401): CLAY_API_KEY is missing, wrong or deleted.",
    e401?.message);

  section("B2. A create and its answers");
  {
    const { client, state, tx } = rig();
    const before = state.calls.length;
    const empty = await failure(client.create("   "));
    check("an empty query: refused before anything is sent", empty?.kind === "bad_request" && state.calls.length === before);
    tx.state.faults.push({ on: "create", status: 400, message: `Unknown field "colour" in the where clause` });
    const e400 = await failure(client.create(q("Peoria")));
    check("a 400: Clay's message kept and shown, nothing charged, not sent again",
      e400?.kind === "bad_request" && e400.clayMessage === `Unknown field "colour" in the where clause` && e400.message.includes(`Clay said: "Unknown field`) &&
        state.calls.filter((c) => c.path === "/search/query-mode").length === 1 && state.period.used === 0, JSON.stringify({ m: e400?.message, calls: state.calls.length }));
    tx.state.faults.push({ on: "create", status: 503 });
    const after503 = await client.create(q("Peoria"));
    check("a server error on a create: asked once more after 2 s, then made", /^search_demo_/.test(after503.searchId) &&
      state.calls.filter((c) => c.path === "/search/query-mode").length === 3);
    tx.state.faults.push({ on: "create", status: 500 }, { on: "create", status: 502 });
    const e5xx = await failure(client.create(q("Peoria")));
    check("... twice: a server error, asked no third time", e5xx?.kind === "server" && e5xx.status === 502 && state.calls.filter((c) => c.path === "/search/query-mode").length === 5);
    tx.state.faults.push({ on: "create", lost: true });
    const afterLost = await client.create(q("Peoria"));
    check("no answer on a create: asked once more", /^search_demo_/.test(afterLost.searchId));
    tx.state.faults.push({ on: "create", status: 402, message: "Your workspace has used its period result limit. It resets at 2027-01-01T00:00:00Z." });
    const e402 = await failure(client.create(q("Peoria")));
    check("a 402 on a create: a quota error naming the period, until its reset", e402?.kind === "quota" && e402.quota?.kind === "period" && e402.quota.until === "2027-01-01T00:00:00.000Z");
    tx.state.faults.push({ on: "create", status: 403, message: "No access" });
    check("a 403: a key error", (await failure(client.create(q("Peoria"))))?.kind === "key");
    tx.state.faults.push({ on: "create", status: 404, message: "Workspace not found" });
    const e404 = await failure(client.create(q("Peoria")));
    check("a 404 on a create: no workspace for the key (a key error)", e404?.kind === "key" && /no workspace/.test(e404.message));
    const notSelect = await failure(client.create("count people"));
    check("a query Clay refuses (not a select): a 400 with its words", notSelect?.kind === "bad_request" && /Only people and companies select queries/.test(notSelect.clayMessage ?? ""));
  }

  section("B3. Paging a search to its end");
  {
    const { client, state } = rig({ matches: 230 });
    const { searchId } = await client.create(q("Springfield"));
    const pages = [];
    for (let i = 0; i < 10; i++) {
      const p = await client.run(searchId, { limit: 100 });
      pages.push(p);
      if (!p.hasMore) break;
    }
    check("pages of 100, 100 and 30, then no more", pages.map((p) => p.data.length).join(",") === "100,100,30" && pages.at(-1)?.hasMore === false &&
      pages.at(-1)?.exhaustionReason === "no_more_results", pages.map((p) => `${p.data.length}/${p.hasMore}/${p.exhaustionReason}`).join(" "));
    const ids = pages.flatMap((p) => p.data.map((r) => r.clay_company_id));
    check("forward only: every record once, in order", new Set(ids).size === 230);
    check("each page's allowance as Clay said it, counting every result returned",
      pages[0].periodQuota?.used === 100 && pages[2].periodQuota?.used === 230 && pages[2].periodQuota?.remaining === 1_000_000 - 230 && state.period.used === 230 &&
        pages[0].periodQuota?.resetsAt === RESET);
    check("a companies record as the spec gives it", ["clay_company_id", "name", "size", "type", "domain", "country", "industry", "location", "description", "linkedin_url"].every((k) => k in pages[0].data[0]) &&
      pages[0].data[0].domain.endsWith(".example"));
    check("the call sent: limit and clamp_to_search_limit", same(state.calls.at(-1).body, { limit: 100, clamp_to_search_limit: true }));
    const limited = await client.create('select from people where experiences.any(is_current = true and job_title is_similar_to ("Office Manager")) limit 40');
    const lp = await client.run(limited.searchId, { limit: 100 });
    check("a query's own limit: 40, then Clay says query_limit", lp.data.length === 40 && lp.hasMore === false && lp.exhaustionReason === "query_limit" && lp.sourceType === "people");
    check("a people record as the spec gives it: the matched current job, its company's domain",
      lp.data[0].matched_experiences?.[0]?.title === "Office Manager" && lp.data[0].matched_experiences[0].is_current === true && /linkedin\.example\/in\//.test(lp.data[0].linkedin_url));
    const badLimit = await failure(client.run(searchId, { limit: 501 }));
    const zero = await failure(client.run(searchId, { limit: 0 }));
    check(`a page of more than ${REQUEST_MAX} or of 0 is never sent`, badLimit instanceof RangeError && zero instanceof RangeError);
    state.omitPeriodQuota = true;
    const again = await client.create(q("Peoria"));
    const np = await client.run(again.searchId, { limit: 10 });
    check("an answer with no period_quota: null (the caller keeps the last one)", np.periodQuota === null && np.data.length === 10);
  }

  section("B4. Rate limits (429), waited out in place");
  {
    const { client, state, tx } = rig();
    const { searchId } = await client.create(q("Peoria"));
    const usedBefore = state.period.used;
    tx.state.faults.push({ on: "run", status: 429, retryAfter: "3" });
    const p = await client.run(searchId, { limit: 20 });
    check("Retry-After 3: waited 3 s, then the same page asked again and answered", p.data.length === 20 && client.stats.waited_ms === 3000 && client.stats.rate_retries === 1 &&
      state.period.used === usedBefore + 20, JSON.stringify(client.stats));
    tx.state.faults.push({ on: "run", status: 429 }, { on: "run", status: 429 });
    await client.run(searchId, { limit: 20 });
    check("no Retry-After: 2 s, then 4 s", client.stats.waited_ms === 3000 + 2000 + 4000, String(client.stats.waited_ms));
    tx.state.faults.push(...Array.from({ length: 4 }, () => ({ on: "run", status: 429 })));
    const used = state.period.used;
    const gaveUp = await failure(client.run(searchId, { limit: 20 }));
    check("still limited after 3 waits (2, 4 and 8 s): given up as rate, nothing charged",
      gaveUp?.kind === "rate" && gaveUp.status === 429 && gaveUp.possiblyCharged === 0 && state.period.used === used && client.stats.gave_up === 1 &&
        client.stats.waited_ms === 9000 + 14000, JSON.stringify({ e: gaveUp?.message, s: client.stats }));
    tx.state.faults.splice(0);
    tx.state.faults.push({ on: "run", status: 429, retryAfter: "100" }, { on: "run", status: 429, retryAfter: "100" }, { on: "run", status: 429, retryAfter: "100" });
    const capped = await failure(client.run(searchId, { limit: 20 }));
    check("each wait at most 60 s and 2 minutes in all: Retry-After 100 waited as 60 twice, then given up", capped?.kind === "rate" && client.stats.waited_ms === 23000 + 120000,
      String(client.stats.waited_ms));
    tx.state.faults.splice(0);
    const jitter = rig({ random: () => 0.999 });
    const js = await jitter.client.create(q("Peoria"));
    jitter.tx.state.faults.push({ on: "run", status: 429, retryAfter: "1" });
    await jitter.client.run(js.searchId, { limit: 5 });
    check("a little jitter is added to a wait (under half a second)", jitter.client.stats.waited_ms === 1499, String(jitter.client.stats.waited_ms));
    // A stop during the wait: it ends at once, and nothing more is asked.
    let stopNow = false;
    const stopper = rig();
    const ss = await stopper.client.create(q("Peoria"));
    stopper.tx.state.faults.push({ on: "run", status: 429, retryAfter: "50" });
    let waited = 0;
    stopper.clk.onWait = (ms) => {
      waited += ms;
      if (waited >= 3000) stopNow = true;
    };
    const callsBefore = stopper.state.calls.length;
    const halted = await failure(stopper.client.run(ss.searchId, { limit: 20, stop: () => stopNow }));
    check("told to stop during a 50 s wait: it ends within a second of it, as stopped, and asks nothing more",
      halted?.kind === "stopped" && waited <= 4000 && stopper.state.calls.length === callsBefore + 1 && halted.possiblyCharged === 0, JSON.stringify({ k: halted?.kind, waited }));
    const pre = await failure(stopper.client.run(ss.searchId, { limit: 20, stop: () => true }));
    check("told to stop before a call: nothing is sent", pre?.kind === "stopped" && stopper.state.calls.length === callsBefore + 1);
  }

  section("B5. A server error or no answer on a page: asked once more, counted as possibly charged");
  {
    const { client, state, tx } = rig();
    const { searchId } = await client.create(q("Peoria"));
    const first = await client.run(searchId, { limit: 50 });
    tx.state.faults.push({ on: "run", status: 500, billed: true });
    const usedBefore = state.period.used;
    const p = await client.run(searchId, { limit: 50 });
    const firstIds = first.data.map((r) => r.clay_company_id);
    check("a 500 after billing: asked once more, the same page served (re-served), and the failed call counted as possibly charged",
      p.data.length === 50 && p.possiblyCharged === 50 && p.lostAttempts === 1 && state.period.used === usedBefore + 100 &&
        p.data[0].clay_company_id === Math.max(...firstIds) + 1, JSON.stringify({ pc: p.possiblyCharged, used: state.period.used - usedBefore }));
    tx.state.faults.push({ on: "run", status: 500, billed: true }, { on: "run", status: 503 });
    const twice = await failure(client.run(searchId, { limit: 50 }));
    check("a server error twice: given up, both calls counted as possibly charged, no third call",
      twice?.kind === "server" && twice.possiblyCharged === 100 && twice.lostAttempts === 2 && twice.status === 503, JSON.stringify({ k: twice?.kind, pc: twice?.possiblyCharged }));
    tx.state.faults.push({ on: "run", lost: true, billed: true });
    const back = await client.run(searchId, { limit: 50 });
    check("no answer (Clay had counted it): asked once more and the page came", back.data.length === 50 && back.possiblyCharged === 50);
    tx.state.faults.push({ on: "run", lost: true, advanced: true });
    const before = await client.run(searchId, { limit: 10 });
    check("no answer after Clay moved on: the retry gets the next page (the lost one is gone, as Clay's docs say)",
      before.possiblyCharged === 10 && before.data.length === 10);
    tx.state.faults.push({ on: "run", lost: true, billed: true }, { on: "run", lost: true, billed: true });
    const gone = await failure(client.run(searchId, { limit: 20 }));
    check("no answer twice: a network error, 40 possibly charged", gone?.kind === "network" && gone.possiblyCharged === 40 && /Clay did not answer/.test(gone.message));
    tx.state.faults.push({ on: "run", status: 502 });
    const sentBefore = state.calls.length;
    // The worker is told to stop once the first call is out: no second call.
    const stopping = await failure(client.run(searchId, { limit: 20, stop: () => state.calls.length > sentBefore }));
    check("a stopping worker never asks again after a server error", stopping?.kind === "server" && stopping.possiblyCharged === 20 && stopping.lostAttempts === 1 &&
      state.calls.length === sentBefore + 1, JSON.stringify({ k: stopping?.kind, n: state.calls.length - sentBefore }));
    tx.state.faults.push({ on: "run", malformed: true });
    const callsBefore = state.calls.length;
    const odd = await failure(client.run(searchId, { limit: 20 }));
    check("a 200 with no list of results: counted as possibly charged, never asked again",
      odd?.kind === "server" && odd.possiblyCharged === 20 && state.calls.length === callsBefore + 1 && /counts as used/.test(odd.message));
    let streak = 0;
    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      tx.state.faults.push({ on: "run", status: 500, billed: true }, { on: "run", status: 500 });
      const e = await failure(client.run(searchId, { limit: 10 }));
      const r = lostPageStreak(streak, { possiblyCharged: e?.possiblyCharged ?? 0, failed: true });
      streak = r.streak;
      outcomes.push(r.stop);
    }
    check(`${LOST_PAGES_MAX} such pages in a row stop the pull`, outcomes.join(",") === "false,false,true", outcomes.join(","));
    check("the stats count them, with no key", client.stats.server_errors === 10 && client.stats.lost_answers === 4 && client.stats.possibly_charged === 350 &&
      !safeJson(client.stats).includes(KEY), JSON.stringify(client.stats));
  }

  section("B6. Each 402");
  {
    const small = rig({ plan: "small" });
    const { searchId } = await small.client.create(q("Peoria"));
    const p = await small.client.run(searchId, { limit: 100 });
    const runs = small.state.calls.filter((c) => /\/run$/.test(c.path));
    check("per request (Free and Trial allow 50): asked once more with 50, and the answer says so",
      p.data.length === 50 && p.asked === 50 && p.requestMax === REQUEST_MAX_SMALL && runs.length === 2 && runs[0].body.limit === 100 && runs[1].body.limit === 50 && p.possiblyCharged === 0,
      JSON.stringify(runs.map((r) => r.body)));
    check("... a search's own allowance comes back on that plan", same(p.searchQuota, { limit: 50, used: 50, remaining: 0 }) && p.hasMore === false);
    small.tx.state.faults.push({ on: "run", status: 402, message: "This request would exceed your plan's per-request result limit of 25 results." });
    const s2 = await small.client.create(q("Quincy"));
    const e = await failure(small.client.run(s2.searchId, { limit: 50 }));
    check("a per-request 402 when 50 or fewer were asked: not asked again, a quota error for a person", e?.kind === "quota" && e.quota?.kind === "per_request" && e.quota.needsPerson === true);
    const perSearch = rig({ plan: "small" });
    const s3 = await perSearch.client.create(q("Peoria"));
    await perSearch.client.run(s3.searchId, { limit: 30 });
    const clamped = await perSearch.client.run(s3.searchId, { limit: 50 });
    check("clamped (the default): what is left of the search's allowance, not a refusal", clamped.data.length === 20 && clamped.searchQuota?.remaining === 0);
    const s4 = await perSearch.client.create(q("Quincy"));
    await perSearch.client.run(s4.searchId, { limit: 30 });
    const notClamped = await failure(perSearch.client.run(s4.searchId, { limit: 50, clamp: false }));
    check("not clamped: per search, a quota error for a person, Clay's words kept",
      notClamped?.kind === "quota" && notClamped.quota?.kind === "per_search" && notClamped.quota.needsPerson && /per-search result limit of 50/.test(notClamped.clayMessage ?? ""));
    const tight = rig({ periodLimit: 120, resetsAt: "2027-01-01T00:00:00.000Z" });
    const s5 = await tight.client.create(q("Peoria"));
    await tight.client.run(s5.searchId, { limit: 100 });
    const ran = await failure(tight.client.run(s5.searchId, { limit: 100 }));
    check("the period's allowance used up: a quota error naming the period, paused until its reset",
      ran?.kind === "quota" && ran.quota?.kind === "period" && ran.quota.until === "2027-01-01T00:00:00.000Z" && ran.quota.needsPerson === false && ran.status === 402, JSON.stringify(ran?.quota));
    tight.tx.state.faults.push({ on: "run", status: 402, message: "Not enough data credits for this workspace." });
    const credits = await failure(tight.client.run(s5.searchId, { limit: 5 }));
    check("credits or a usage limit: a quota error for a person", credits?.kind === "quota" && credits.quota?.kind === "credits" && credits.quota.until === null);
  }

  section("B7. 404, 400, 401 and 403 on a page");
  {
    const { client, tx, state } = rig();
    const { searchId } = await client.create(q("Peoria"));
    await client.run(searchId, { limit: 10 });
    tx.expire(searchId);
    const gone = await failure(client.run(searchId, { limit: 10 }));
    check("an expired search: 404, an expired error (the engine makes it again)", gone?.kind === "expired" && gone.status === 404 && gone.possiblyCharged === 0 && !gone.retryable);
    const unknown = await failure(client.run("search_nobody", { limit: 10 }));
    check("an unknown search id: the same", unknown?.kind === "expired");
    const noId = await failure(client.run("", { limit: 10 }));
    check("no search id: expired, nothing sent", noId?.kind === "expired");
    const s2 = await client.create(q("Quincy"));
    tx.state.faults.push({ on: "run", status: 400, message: "x".repeat(900) });
    const e400 = await failure(client.run(s2.searchId, { limit: 10 }));
    check("a 400 on a page: bad_request, Clay's words cut to 500, nothing charged", e400?.kind === "bad_request" && e400.clayMessage?.length === 500 && e400.possiblyCharged === 0);
    state.noAccess = true;
    const e403 = await failure(client.run(s2.searchId, { limit: 10 }));
    check("a 403: a key error naming the workspace", e403?.kind === "key" && e403.status === 403 && /no access to this workspace/.test(e403.message));
    state.noAccess = false;
    tx.state.faults.push({ on: "run", status: 401 });
    const e401 = await failure(client.run(s2.searchId, { limit: 10 }));
    check("a 401: a key error", e401?.kind === "key" && e401.status === 401);
  }

  section("B8. One call at a time, at its pace");
  {
    const clk = clock();
    const tx = createClayDemoTransport({ key: KEY });
    let inFlight = 0;
    let most = 0;
    const times = [];
    const slow = async (req) => {
      inFlight++;
      most = Math.max(most, inFlight);
      times.push(clk.t);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return tx(req);
    };
    const client = createClay({ key: KEY, transport: slow, rps: 1, wait: clk.wait, now: clk.now });
    const { searchId } = await client.create(q("Peoria"));
    await Promise.all([client.run(searchId, { limit: 10 }), client.run(searchId, { limit: 10 }), client.me(), client.credits()]);
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    check("four calls at once go one at a time", most === 1, String(most));
    check("... a second apart at 1 a second (CLAY_RPS)", gaps.every((g) => g >= 1000), gaps.join(","));
  }

  section("B9. The free reads keep no email or name of a person");
  {
    const { client } = rig();
    const me = await client.me();
    check("GET /me: the workspace's id and name only", same(me, { workspaceId: DEMO_WORKSPACE.id, workspaceName: DEMO_WORKSPACE.name }), JSON.stringify(me));
    const cr = await client.credits();
    check("GET /credits/balance: the balances only", same(cr, { balance: 4321, actionBalance: 100, userLimit: null, userBalance: null, message: "Made-up credit balance." }), JSON.stringify(cr));
    const both = safeJson({ me, cr });
    check("... neither holds the owner's email or name", !both.includes(DEMO_OWNER.email) && !both.includes(DEMO_OWNER.name));
    const ref = await client.reference(["grammar", "people-fields", "../etc"]);
    check("the reference: only section names are sent", same(ref.sections, ["grammar", "people-fields"]), JSON.stringify(ref));
  }

  section("B10. The key never leaves in words");
  {
    const { client, tx } = rig();
    tx.state.faults.push({ on: "create", echoKey: true });
    const e = await failure(client.create(q("Peoria")));
    check("an answer that quotes the key: the key is replaced in Clay's words and in the error", e?.kind === "bad_request" && !e.message.includes(KEY) && !String(e.clayMessage).includes(KEY) &&
      String(e.clayMessage).includes("[key]"), e?.message);
    check("scrub() replaces it anywhere", client.scrub(`a ${KEY} b ${KEY}`) === "a [key] b [key]");
    const demo = clayFor("demo", { env: { CLAY_DEMO: "1" } });
    const dme = await demo.client.me();
    check("the demo client (CLAY_DEMO=1) answers from the stand-in with its own made-up key", demo.demo === true && dme.workspaceId === DEMO_WORKSPACE.id && CLAY_DEMO_KEY !== KEY);
    resetClayClients();
  }

  section("B11. The stand-in's run 2 (T3): at most one person at each listed company, in Clay's real shape (no company_domain, no is_current: matched by name), as its variant says; a person the query leaves out is not given; over 1,000 inline identifiers refused");
  {
    const { client, state } = rig();
    const atPlan = {
      sent: { roles: [{ role: "facility_office", label: "facility and office", titles: ["Facilities Manager"] }], titleMode: "SMART", excludeTitles: [], seniority: [] },
      lists: { value: { employee_bands: [{ start: 1, end: 200 }] } }, keywords: { standard: ["Remote"] }, queryChars: 8000, excludeMax: 200,
    };
    const atParts = (settings = { clay_search: { at_companies: {} } }) =>
      atCompaniesParts(atPlan, { countries: ["US"], include_locations: [SPRINGFIELD_IL] }, QGEO, settings, { tag: "CLTEST_B" });
    const domains = Array.from({ length: 11 }, (_, i) => `cltest-b${i + 1}.example`);
    const rows = domains.map((domain, i) => ({ row_id: 7001 + i, domain }));
    const queryOf = (held = []) => atCompaniesQueries({ parts: atParts(), rows, held }).queries[0].text;
    const ask = async (text) => {
      const made = await client.create(text);
      return client.run(made.searchId, { limit: 100 });
    };
    const page = await ask(queryOf());
    const people = page.data;
    const job = (p) => p.matched_experiences?.[0] ?? {};
    const norm = (name) => normalizeCompanyName(name).normalized_name;
    // DEMO_AT_VARIANTS in turn: name, name_variant, name, other_name, name, abroad, name, out_of_state, name, nobody, then name (the 11th).
    const at = (i) => people[i < 9 ? i : i - 1];
    check("a T3 query of 11 companies: 10 people (the 10th company has nobody), one a company, in the list's order, each in the title the query asked, then no more",
      queryOf().includes(`and company.domain in ("cltest-b1.example", `) && !queryOf().includes("filter_to_companies") &&
        DEMO_AT_VARIANTS.length === 10 && people.length === 10 && page.hasMore === false && page.exhaustionReason === "no_more_results" && new Set(people.map((p) => p.linkedin_url)).size === 10 &&
        people.every((p) => job(p).title === "Facilities Manager" && /^https:\/\/linkedin\.example\/in\/demo-at-person-\d+$/.test(p.linkedin_url)),
      JSON.stringify({ n: people.length, more: page.hasMore }));
    check("... each in Clay's real shape (the pilot probe): the matched job's company name, title, where, a start month and an empty end date; no company_domain, no is_current",
      people.every((p) => p.matched_experiences.length === 1 && same(Object.keys(job(p)).sort(), ["company", "end_date", "location", "start_date", "title"]) &&
        job(p).end_date === "" && /^\d{4}-\d{2}$/.test(job(p).start_date) && !("company_domain" in job(p)) && !("is_current" in job(p)) &&
        same(Object.keys(p).sort(), ["clay_profile_id", "first_name", "last_name", "linkedin_url", "location", "matched_experiences", "name"]) &&
        same(Object.keys(p.location).sort(), ["city", "name", "state_or_province"])) && currentJob(people[0])?.domain === null,
      JSON.stringify(people[0]));
    check("... each variant: the company's name, the same name as Clay may write it (\", LLC\": the same once normalized), a name no listed company has, abroad, out of state",
      job(at(0)).company === demoCompanyName(domains[0]) && job(at(2)).company === demoCompanyName(domains[2]) && job(at(1)).company === `${demoCompanyName(domains[1])}, LLC` &&
        norm(job(at(1)).company) === demoCompanyName(domains[1]) && job(at(3)).company.startsWith(demoOtherCompanyName("")) && !domains.map(demoCompanyName).includes(norm(job(at(3)).company)) &&
        job(at(5)).company === demoCompanyName(domains[5]) && at(5).location.name.endsWith(", Canada") && job(at(7)).company === demoCompanyName(domains[7]) &&
        at(7).location.state_or_province !== "Illinois" && at(7).location.name.endsWith(", United States") && at(0).location.state_or_province === "Illinois" &&
        !people.some((p) => job(p).company === demoCompanyName(domains[9])) && job(at(10)).company === demoCompanyName(domains[10]),
      JSON.stringify(people.map((p) => [job(p).company, p.location.name])));
    const again = await ask(queryOf());
    check("the same companies and title give the same people", same(again.data.map((p) => p.linkedin_url), people.map((p) => p.linkedin_url)));
    const t1 = await ask(`select from people\nwhere clay.filter_to_companies(("${domains[0]}", "${domains[1]}"))\n  and experiences.any(is_current = true and job_title is_similar_to ("Office Manager"))\nlimit 5`);
    check("a company list outside the job's block (clay.filter_to_companies, never run 2's) is not read: answered as run 1's are",
      t1.data.length === 5 && t1.data.every((p) => /\/in\/demo-person-\d+$/.test(p.linkedin_url)));
    // The first company's people, left out one by one (as heldPeopleAt would send them, https://www.).
    const out = [];
    const firstAt = [];
    for (let k = 0; k <= DEMO_AT_PEOPLE; k++) {
      const res = await ask(queryOf(out));
      const p0 = res.data.find((p) => job(p).company === demoCompanyName(domains[0]));
      firstAt.push(p0?.linkedin_url ?? null);
      if (p0) out.push(p0.linkedin_url.replace("https://", "https://www."));
      if (k === 1) check("a person the query leaves out is not given: the company gives its next person, the others the same people",
        p0 && p0.linkedin_url !== people[0].linkedin_url && same(res.data.slice(1).map((p) => p.linkedin_url), people.slice(1).map((p) => p.linkedin_url)), JSON.stringify(firstAt));
    }
    check(`... and once its ${DEMO_AT_PEOPLE} people are all left out, nobody there`, firstAt.slice(0, DEMO_AT_PEOPLE).every(Boolean) && new Set(firstAt.slice(0, DEMO_AT_PEOPLE)).size === DEMO_AT_PEOPLE &&
      firstAt[DEMO_AT_PEOPLE] === null, JSON.stringify(firstAt));
    state.atVariants = ["name"];
    const named = await ask(queryOf());
    check("the variants a test sets (all name): every company has its person, under its own name", named.data.length === 11 && named.data.every((p, i) => job(p).company === demoCompanyName(domains[i])));
    state.atVariants = ["past_job"];
    const past = await ask(queryOf());
    check("... past_job (never in Clay's answer to is_current = true; for the current-job check, P7c): the job has an end month",
      past.data.length === 11 && past.data.every((p) => job(p).end_date === "2024-06" && !("is_current" in job(p))));
    state.atVariants = DEMO_AT_VARIANTS;
    // Clay's 1,000 inline identifiers: run 2's longest query (30,000), 500 companies, held addresses up to the rest.
    const wide = atCompaniesParts(atPlan, { countries: ["US"], include_locations: [SPRINGFIELD_IL] }, QGEO,
      { clay_search: { exclude_max: 1000, at_companies: { batch_ids: 500, query_chars: 30_000 } } }, { tag: "CLTEST_B" });
    const wideRows = Array.from({ length: 500 }, (_, i) => ({ row_id: 8001 + i, domain: `b${i}.example` }));
    const wideHeld = Array.from({ length: 900 }, (_, i) => `https://www.linkedin.example/in/h${i}`);
    const wideQ = atCompaniesQueries({ parts: wide, rows: wideRows, held: wideHeld }).queries[0];
    const made1000 = await client.create(wideQ.text).catch((e) => ({ searchId: null, error: e?.clayMessage ?? String(e?.message ?? e) }));
    const over = wideQ.text.replace(`"https://www.linkedin.example/in/h0"`, `"https://www.linkedin.example/in/h0", "https://www.linkedin.example/in/h-extra"`);
    const refused = await failure(client.create(over));
    check("a query of 1,000 inline identifiers (500 companies and 500 held addresses, as atCompaniesQueries caps them) is taken; one more is refused with Clay's words",
      wideQ.rows.length === 500 && wideQ.held === 500 && /^search_demo_/.test(made1000.searchId ?? "") && refused?.kind === "bad_request" &&
        refused.clayMessage === "Maximum 1000 inline identifiers allowed." && DEMO_INLINE_IDS_MAX === 1000,
      JSON.stringify({ rows: wideQ.rows.length, held: wideQ.held, chars: wideQ.chars, refused: refused?.clayMessage }));
    const run1 = await ask('select from people where (location_country = "United States" and location_state = "Illinois") and experiences.any(is_current = true and job_title is_similar_to ("Office Manager")) limit 30');
    check("a query that lists no companies (run 1's) is as before: the stand-in's own people, as many as asked", run1.data.length === 30 &&
      run1.data.every((p) => /\/in\/demo-person-\d+$/.test(p.linkedin_url)));
    // For the engine's tests (P10): a company's own answer, whatever its place in the list; standing refusals.
    state.atByDomain = { [domains[9]]: "name", [`${domains[0]}|Facilities Manager`]: "nobody" };
    const own = await ask(queryOf());
    const ownAt = demoAtPerson(domains[9], "Facilities Manager");
    check("atByDomain: a company's own answer whatever its place (the 10th, nobody in turn, now has its person; the 1st, by its title, nobody); demoAtPerson names who it is",
      own.data.length === 10 && !own.data.some((p) => job(p).company === demoCompanyName(domains[0])) &&
        own.data.some((p) => p.clay_profile_id === ownAt.clay_profile_id && p.linkedin_url === ownAt.linkedin_url && p.name === ownAt.name && job(p).company === demoCompanyName(domains[9])),
      JSON.stringify({ n: own.data.length, ownAt }));
    state.atByDomain = {};
    state.refuse = [
      { on: "create", match: `"${domains[2]}"`, message: "Made-up refusal of a domain" },
      { on: "run", match: `"${domains[3]}"`, message: "Made-up refusal of a first page" },
    ];
    const noCreate = await failure(client.create(queryOf()));
    const rows4 = [rows[3], rows[4]];
    const made4 = await client.create(atCompaniesQueries({ parts: atParts(), rows: rows4 }).queries[0].text);
    const firstPage = await failure(client.run(made4.searchId, { limit: 1 }));
    state.refuse = [];
    const later = await client.run(made4.searchId, { limit: 1 });
    state.refuse = [{ on: "run", match: `"${domains[3]}"`, message: "Made-up refusal of a first page" }];
    const notFirst = await client.run(made4.searchId, { limit: 1 });
    state.refuse = [];
    check("refuse: a create whose query holds the text is refused (400, Clay's words), every time; on run, only a search's first page",
      noCreate?.kind === "bad_request" && noCreate.status === 400 && noCreate.clayMessage === "Made-up refusal of a domain" &&
        firstPage?.kind === "bad_request" && firstPage.clayMessage === "Made-up refusal of a first page" && later.data.length === 1 && notFirst.data.length === 1,
      JSON.stringify({ noCreate: noCreate?.clayMessage, firstPage: firstPage?.clayMessage, later: later.data.length, notFirst: notFirst.data.length }));
  }
}

// ── C. clay_quota ───────────────────────────────────────────────────────────

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null;
const all = async (sql, params) => (await pool.query(sql, params)).rows;
const WS = "cltest-ws-1";
const WS2 = "cltest-ws-2";

async function partC() {
  section("C. clay_quota: the allowance and the pause");
  const NOW = Date.parse("2026-12-14T12:00:00Z");
  await recordPeriodQuota(pool, { workspaceId: WS, workspaceName: "Made-up workspace", quota: periodQuotaOf({ limit: 1_000_000, used: 1_000, remaining: 999_000, resets_at: "2027-01-01T00:00:00Z", display_message: "A made-up allowance" }) });
  const r1 = await readClayQuota(pool, { workspaceId: WS, now: NOW });
  check("an answer's allowance is kept for the workspace, with when it was read",
    same(r1?.quota, { limit: 1_000_000, used: 1_000, remaining: 999_000, resetsAt: "2027-01-01T00:00:00.000Z" }) && r1.workspace_name === "Made-up workspace" && r1.display_message === "A made-up allowance" &&
      typeof r1.readAt === "string" && r1.pause.paused === false, JSON.stringify(r1));
  await recordPeriodQuota(pool, { workspaceId: WS, quota: null, requestMax: 50 });
  const r2 = await readClayQuota(pool, { workspaceId: WS, now: NOW });
  check("an answer with no period_quota keeps the last allowance (and its name); the most a call may ask for is kept",
    same(r2?.quota, r1.quota) && r2.workspace_name === "Made-up workspace" && r2.request_max === 50 && r2.readAt === r1.readAt, JSON.stringify(r2));
  await recordPeriodQuota(pool, { workspaceId: WS, quota: periodQuotaOf({ limit: 1_000_000, used: 1_100, remaining: 998_900, resets_at: "2027-01-01T00:00:00Z" }) });
  const r3 = await readClayQuota(pool, { workspaceId: WS, now: NOW });
  check("the next answer replaces it; the request cap stays", r3?.quota?.remaining === 998_900 && r3.request_max === 50);
  check("demo and live are kept apart", (await readClayQuota(pool, { workspaceId: WS, demo: true, now: NOW })) === null);
  const afterReset = await readClayQuota(pool, { workspaceId: WS, now: Date.parse("2027-01-01T00:00:01Z") });
  check("once its reset has passed, the allowance reads as not known (the period reset since): no Start is refused by it, and the next page asks for 25 to read it again",
    afterReset?.quota === null && afterReset.readAt === r3.readAt && afterReset.workspace_name === "Made-up workspace" &&
      pageAsk({ want: 100, pageSize: 100, quota: afterReset.quota, readAt: afterReset.readAt, now: Date.parse("2027-01-01T00:00:01Z") }).ask === 25,
    JSON.stringify(afterReset?.quota));
  check("a workspace id that isn't one is refused", (await failure(recordPeriodQuota(pool, { workspaceId: "x y", quota: null }))) instanceof Error &&
    (await readClayQuota(pool, { workspaceId: "'; DROP TABLE x; --" })) === null);

  const message = "Your workspace has used its period result limit of 1,000,000 results. The limit resets at 2027-01-01T00:00:00Z.";
  const p1 = await recordClayPause(pool, { workspaceId: WS, message, credits: { balance: 5000, actionBalance: null, userLimit: null, userBalance: null }, now: NOW });
  const r4 = await readClayQuota(pool, { workspaceId: WS, now: NOW });
  check("a 402 naming the period: paused until its reset, Clay's message kept, the credit balance with it (no email)",
    p1.kind === "period" && r4?.pause.paused && r4.pause.until === "2027-01-01T00:00:00.000Z" && r4.paused_message === message && r4.paused_kind === "period" &&
      r4.paused_credits?.balance === 5000 && !("email" in (r4.paused_credits ?? {})), JSON.stringify({ p1, pause: r4?.pause, credits: r4?.paused_credits }));
  check("... over by itself once the reset has passed", (await readClayQuota(pool, { workspaceId: WS, now: Date.parse("2027-01-01T00:00:01Z") }))?.pause.paused === false);
  const p2 = await recordClayPause(pool, { workspaceId: WS, message: "Your workspace has used its period result limit.", now: NOW });
  check("a period 402 with no date: the last reset read (still ahead)", p2.until === "2027-01-01T00:00:00.000Z");
  const p3 = await recordClayPause(pool, { workspaceId: WS, message: "Not enough data credits. " + "x".repeat(700), now: NOW });
  const r5 = await readClayQuota(pool, { workspaceId: WS, now: NOW });
  check("credits: paused until a person clears it; a long message cut to 500; the earlier balance kept",
    p3.kind === "credits" && r5?.pause.paused && r5.pause.needsPerson && r5.paused_until === null && r5.paused_message.length === 500 && r5.paused_credits?.balance === 5000,
    JSON.stringify({ p3, pause: r5?.pause }));
  check("... in plain words", /^Clay pulls are paused until a person clears the pause: Clay said the workspace's credits or a usage limit ran out \(402\)\./.test(pauseText(r5.pause) ?? ""));
  const cleared = await clearClayPause(pool, { workspaceId: WS, by: null });
  const r6 = await readClayQuota(pool, { workspaceId: WS, now: NOW });
  check("a person clears it: no pause, the message kept for the record, when it was cleared",
    cleared === true && r6?.pause.paused === false && r6.paused_at === null && r6.paused_message === r5.paused_message && r6.cleared_at !== null && (await clearClayPause(pool, { workspaceId: WS })) === false);
  const p4 = await recordClayPause(pool, { workspaceId: WS2, demo: true, message: "per-search result limit reached", now: NOW });
  const r7 = await readClayQuota(pool, { workspaceId: WS2, demo: true, now: NOW });
  check("a pause on a workspace never seen before makes its row; per search waits for a person", p4.kind === "per_search" && r7?.pause.needsPerson === true && r7.quota === null);
  // What the engine does with a run's 402: the free balance read (no email kept), then the pause.
  const { client: stand } = rig({ periodLimit: 10, resetsAt: "2027-01-01T00:00:00.000Z" });
  const ss = await stand.create(q("Peoria"));
  const e402 = await failure(stand.run(ss.searchId, { limit: 20 }));
  const p5 = await pauseAfter402(pool, stand, { workspaceId: WS2, message: e402?.clayMessage, now: NOW });
  const r8 = await readClayQuota(pool, { workspaceId: WS2, now: NOW });
  check("a run's 402 paused through pauseAfter402: the period's reset from Clay's words, the free balance read with it, no email",
    e402?.kind === "quota" && p5.kind === "period" && r8?.pause.until === "2027-01-01T00:00:00.000Z" && r8.paused_credits?.balance === 4321 &&
      !safeJson(r8.paused_credits).includes("@"), JSON.stringify({ p5, credits: r8?.paused_credits }));
  const failing = { credits: async () => { throw new ClayError("network", "Clay did not answer (ECONNRESET)."); } };
  const p6 = await pauseAfter402(pool, failing, { workspaceId: WS, message: "Not enough data credits.", now: NOW });
  check("... the balance unreadable: the pause is recorded anyway", p6.kind === "credits" && (await readClayQuota(pool, { workspaceId: WS, now: NOW }))?.pause.needsPerson === true);
  const refused = await failure(pool.query(`UPDATE clay_quota SET paused_credits = '{"email": "someone@clay-demo.example"}'::jsonb WHERE workspace_id = $1`, [WS]));
  const refused2 = await failure(pool.query(`UPDATE clay_quota SET paused_at = NULL, paused_kind = NULL, paused_until = now() WHERE workspace_id = $1`, [WS2]));
  check("the table refuses an email in the credit balance, and a pause time with no pause", refused?.code === "23514" && refused2?.code === "23514");
}

// ── M. Migration 158 ────────────────────────────────────────────────────────

async function partM() {
  section("M1. 158 applied (again: nothing changes)");
  const file = source("supabase/migrations/158_clay_search.sql");
  const before = await one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = 'clay_search'`);
  await pool.query(file);
  const first = await one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = 'clay_search'`);
  await pool.query(file);
  const second = await one(`SELECT value, updated_at::text AS at FROM enrich_settings WHERE key = 'clay_search'`);
  check("the clay_search row: as 158 seeds it (off, the defaults), or as someone saved it, kept", first &&
    (before ? same(first.value, before.value) : same(first.value, seeded())), JSON.stringify(first?.value));
  check("... and applied again it changes nothing", second && same(second.value, first.value) && second.at === first.at);
  const tables = ["clay_runs", "clay_records", "clay_client_records", "clay_quota"];
  const rls = await all(`SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY($1::text[]) AND relkind = 'r' ORDER BY relname`, [tables]);
  check("the four tables, RLS on", rls.length === 4 && rls.every((r) => r.relrowsecurity), JSON.stringify(rls));
  const open = await one(
    `SELECT bool_or(has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS t,
            bool_or(has_any_column_privilege(r, t, 'SELECT,INSERT,UPDATE,REFERENCES')) AS c,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid IN (SELECT to_regclass(x) FROM unnest($1::text[]) x)) AS policies
       FROM unnest($1::text[]) t, unnest(ARRAY['anon', 'authenticated']) r`,
    [tables]
  );
  check("... server-only: nothing for anon or authenticated, no policy", open?.t === false && open.c === false && open.policies === 0, JSON.stringify(open));
  const seqs = await one(
    `SELECT count(*)::int AS n FROM pg_class c JOIN pg_depend d ON d.objid = c.oid AND d.deptype IN ('a', 'i')
      WHERE c.relkind = 'S' AND d.refobjid IN (SELECT to_regclass(x) FROM unnest($1::text[]) x)`,
    [tables]
  );
  check("... no sequence to open (uuid and natural keys); 158 revokes any it ever owns", seqs?.n === 0 && /REVOKE ALL ON SEQUENCE %s FROM anon, authenticated/.test(file));
  const defOf = async (rel, name) => (await one(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2`, [rel, name]))?.d ?? "";
  const kinds = await defOf("public.enrich_sources", "enrich_sources_kind_check");
  check("enrich_sources takes 'clay', and every kind it took before (130's list)",
    ["maps", "csv", "demo", "api", "ai_ark", "registry", "write_to", "linkedin", "upload", "clay"].every((k) => kinds.includes(`'${k}'`)), kinds);
  const engines = await defOf("public.client_run_steps", "client_run_steps_engine_check");
  check("client_run_steps takes the engine 'clay_runs', and the five of 156",
    ["aiark_runs", "aiark_company_runs", "aiark_people_runs", "enrich_sources", "push_batches", "clay_runs"].every((e) => engines.includes(`'${e}'`)) && /engine IS NULL/.test(engines), engines);
  check("the lane check is unchanged (1 to 4: the Clay steps need no new lane)", (await defOf("public.client_run_steps", "client_run_steps_lane_check")) === "CHECK (((lane IS NULL) OR ((lane >= 1) AND (lane <= 4))))");
  check("the lane plan is written in 158 and in CLAUDE.md", /lane 3 {2}people_linkedin, then companies_linkedin/.test(file) && /lane 2 {2}companies_aiark, then decision_makers/.test(file) &&
    /Lane plan for the Clay steps/.test(source("CLAUDE.md")));
  const col = await one(`SELECT data_type FROM information_schema.columns WHERE table_name = 'client_linkedin_settings' AND column_name = 'clay_search'`);
  check("client_linkedin_settings.clay_search: jsonb, an object or null", col?.data_type === "jsonb" &&
    (await one(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'client_linkedin_settings_clay_search_object'`))?.n === 1);

  section("M2. clay_runs' rules (rolled back)");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const codeOf = async (sql, params = []) => {
      await c.query("SAVEPOINT x");
      try {
        await c.query(sql, params);
        await c.query("RELEASE SAVEPOINT x");
        return null;
      } catch (e) {
        await c.query("ROLLBACK TO SAVEPOINT x");
        return e.code ?? "?";
      }
    };
    const ins = (tag, kind, status = "queued", extra = "") =>
      `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested${extra ? ", finished_at" : ""}) VALUES ('${tag}', '${kind}', 'demo', '${status}', 25${extra ? `, ${extra}` : ""})`;
    check("a queued companies pull and a queued people pull of one client side by side", (await codeOf(ins("CLTEST_A", "companies"))) === null && (await codeOf(ins("CLTEST_A", "people"))) === null);
    check("... a second open pull of the same kind is refused", (await codeOf(ins("CLTEST_A", "companies", "running"))) === "23505");
    check("a closed pull needs its finish time", (await codeOf(ins("CLTEST_B", "companies", "done"))) === "23514" && (await codeOf(ins("CLTEST_B", "companies", "done", "now()"))) === null);
    check("a kind, a mode, a status and a size out of the lists are refused",
      (await codeOf(`INSERT INTO clay_runs (client_tag, kind, mode, size_requested) VALUES ('CLTEST_C', 'jobs', 'demo', 1)`)) === "23514" &&
        (await codeOf(`INSERT INTO clay_runs (client_tag, kind, mode, size_requested) VALUES ('CLTEST_C', 'people', 'test', 1)`)) === "23514" &&
        (await codeOf(`INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested) VALUES ('CLTEST_C', 'people', 'live', 'waiting', 1)`)) === "23514" &&
        (await codeOf(`INSERT INTO clay_runs (client_tag, kind, mode, size_requested) VALUES ('CLTEST_C', 'people', 'live', 50001)`)) === "23514" &&
        (await codeOf(`INSERT INTO clay_runs (client_tag, kind, mode, size_requested) VALUES ('cltest_c', 'people', 'live', 5)`)) === "23514");
    check("a lead run's pull is found by its link", (await codeOf(`INSERT INTO clay_runs (client_tag, kind, mode, size_requested, filters) VALUES ('CLTEST_D', 'people', 'demo', 5, $1)`,
      [JSON.stringify({ client_run: { id: "00000000-0000-4000-8000-0000000000cc", step: "people_linkedin" } })])) === null &&
      (await c.query(`SELECT count(*)::int AS n FROM clay_runs WHERE filters -> 'client_run' ->> 'id' = '00000000-0000-4000-8000-0000000000cc'`)).rows[0].n === 1);
    const { rows: [cr] } = await c.query(`INSERT INTO client_runs (client_tag, trigger, mode) VALUES ('CLTEST_E', 'run_now', 'preview') RETURNING id`);
    check("a lead run's Clay step may name the clay_runs engine in lane 3; another engine is refused",
      (await codeOf(`INSERT INTO client_run_steps (run_id, step, position, lane, engine) VALUES ($1, 'people_linkedin', 2, 3, 'clay_runs')`, [cr.id])) === null &&
        (await codeOf(`INSERT INTO client_run_steps (run_id, step, position, lane, engine) VALUES ($1, 'companies_linkedin', 4, 3, 'clay_people_runs')`, [cr.id])) === "23514" &&
        (await codeOf(`INSERT INTO client_run_steps (run_id, step, position, lane, engine) VALUES ($1, 'companies_linkedin', 4, 5, 'clay_runs')`, [cr.id])) === "23514");
    check("clay_records and clay_client_records keep one row per record (and client)",
      (await codeOf(`INSERT INTO clay_records (kind, clay_id, record, domain) VALUES ('companies', '900000001', '{}', 'demo-company-1.clay-demo.example')`)) === null &&
        (await codeOf(`INSERT INTO clay_records (kind, clay_id, record) VALUES ('companies', '900000001', '{}')`)) === "23505" &&
        (await codeOf(`INSERT INTO clay_records (kind, clay_id, record, domain) VALUES ('companies', '900000002', '{}', 'Upper.Example')`)) === "23514" &&
        (await codeOf(`INSERT INTO clay_client_records (client_tag, kind, clay_id, company_key) VALUES ('CLTEST_A', 'people', '700000001', 'demo-company-1.clay-demo.example')`)) === null &&
        (await codeOf(`INSERT INTO clay_client_records (client_tag, kind, clay_id) VALUES ('CLTEST_A', 'people', '700000001')`)) === "23505");
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }

  section("M3. The widened checks are rebuilt from the live list (rolled back)");
  const block = (start, end) => {
    const i = file.indexOf(start);
    const j = file.indexOf(end, i + 1);
    return i >= 0 && j > i ? file.slice(i, j) : "";
  };
  const kindBlock = block("-- ── enrich_sources kind 'clay'", "-- ── client_run_steps engine");
  const engineBlock = block("-- ── client_run_steps engine", "-- ── The switch and its settings");
  check("158's two blocks found", kindBlock.includes("DO $$") && engineBlock.includes("DO $$"));
  const d = await pool.connect();
  try {
    await d.query("BEGIN");
    await d.query("SET LOCAL lock_timeout = '5s'");
    // A kind production gained since 130, and no 'clay' yet: the block keeps the one and adds the other.
    const live = (await d.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'enrich_sources_kind_check'`)).rows[0].d;
    const kindsNow = [...live.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((k) => k !== "clay");
    const rows = (await d.query(`SELECT count(*)::int AS n FROM enrich_sources WHERE kind = 'clay'`)).rows[0].n;
    await d.query(`ALTER TABLE enrich_sources DROP CONSTRAINT enrich_sources_kind_check`);
    await d.query(`ALTER TABLE enrich_sources ADD CONSTRAINT enrich_sources_kind_check CHECK (kind IN (${[...kindsNow, "zz_cltest_kind"].map((k) => `'${k}'`).join(", ")})) NOT VALID`);
    await d.query(kindBlock);
    const after = (await d.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'enrich_sources_kind_check'`)).rows[0].d;
    check("enrich_sources: a kind added since 130 is kept, and 'clay' added", after.includes("'zz_cltest_kind'") && after.includes("'clay'") && kindsNow.every((k) => after.includes(`'${k}'`)) && rows >= 0,
      after);
    await d.query("SAVEPOINT shape");
    await d.query(`ALTER TABLE enrich_sources DROP CONSTRAINT enrich_sources_kind_check`);
    await d.query(`ALTER TABLE enrich_sources ADD CONSTRAINT enrich_sources_kind_check CHECK (kind <> '') NOT VALID`);
    const odd = await failure(d.query(kindBlock));
    check("... a kind check of another shape stops 158 and changes nothing", /is not a list of kinds, so it is left alone/.test(odd?.message ?? ""), odd?.message);
    await d.query("ROLLBACK TO SAVEPOINT shape");
    // The engine check: an engine added since 156 is kept.
    const eLive = (await d.query(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'client_run_steps_engine_check'`)).rows[0];
    const enginesNow = [...eLive.d.matchAll(/'([^']*)'/g)].map((m) => m[1]).filter((e) => e !== "clay_runs");
    await d.query(`ALTER TABLE client_run_steps DROP CONSTRAINT client_run_steps_engine_check`);
    await d.query(`ALTER TABLE client_run_steps ADD CONSTRAINT client_run_steps_engine_check CHECK (engine IS NULL OR engine IN (${[...enginesNow, "zz_cltest_engine"].map((e) => `'${e}'`).join(", ")})) NOT VALID`);
    await d.query(engineBlock);
    const eAfter = (await d.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'client_run_steps_engine_check'`)).rows[0].d;
    check("client_run_steps: an engine added since 156 is kept, and 'clay_runs' added", eAfter.includes("'zz_cltest_engine'") && eAfter.includes("'clay_runs'") &&
      enginesNow.every((e) => eAfter.includes(`'${e}'`)), eAfter);
    await d.query("SAVEPOINT shape2");
    await d.query(`ALTER TABLE client_run_steps DROP CONSTRAINT client_run_steps_engine_check`);
    await d.query(`ALTER TABLE client_run_steps ADD CONSTRAINT client_run_steps_engine_check CHECK (engine IN ('aiark_runs', 'push_batches')) NOT VALID`);
    const odd2 = await failure(d.query(engineBlock));
    check("... an engine check of another shape (no step without an engine) stops 158", /left alone/.test(odd2?.message ?? ""), odd2?.message);
    await d.query("ROLLBACK TO SAVEPOINT shape2");
    await d.query("SAVEPOINT shape3");
    await d.query(`ALTER TABLE client_run_steps DROP CONSTRAINT client_run_steps_engine_check`);
    await d.query(`ALTER TABLE client_run_steps ADD CONSTRAINT client_run_steps_engine_check CHECK (engine = 'aiark_runs') NOT VALID`);
    const odd3 = await failure(d.query(engineBlock));
    check("... and so does one it can't find as a list", /should have one engine check, it has 0/.test(odd3?.message ?? ""), odd3?.message);
    await d.query("ROLLBACK TO SAVEPOINT shape3");
  } finally {
    await d.query("ROLLBACK").catch(() => {});
    d.release();
  }
  const kindsBack = await defOf("public.enrich_sources", "enrich_sources_kind_check");
  check("... all of it rolled back: the checks as 158 left them", kindsBack === kinds && (await defOf("public.client_run_steps", "client_run_steps_engine_check")) === engines);

  section("M4. 159: LinkedIn (AI Ark data) switched off, its clients kept, nothing else touched (rolled back)");
  const m159 = source("supabase/migrations/159_linkedin_sources_off.sql");
  const body = m159.slice(m159.indexOf("DO $$"), m159.lastIndexOf("END $$;") + "END $$;".length);
  check("159's block found, in one transaction with its timeouts", body.startsWith("DO $$") && body.endsWith("END $$;") && /BEGIN;\nSET LOCAL lock_timeout = '5s';/.test(m159));
  const stored = await one(`SELECT value FROM enrich_settings WHERE key = 'linkedin_sources'`);
  const e = await pool.connect();
  try {
    await e.query("BEGIN");
    const on = { enabled: true, tags: ["CLTEST_LS1", "CLTEST_LS2"], people_per_company: 7, a_later_key: { kept: true } };
    await e.query(
      `INSERT INTO enrich_settings (key, value, updated_by) VALUES ('linkedin_sources', $1::jsonb, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by`,
      [JSON.stringify(on), randomUUID()]
    );
    await e.query(body);
    const r1 = (await e.query(`SELECT value, updated_by, ctid::text AS at FROM enrich_settings WHERE key = 'linkedin_sources'`)).rows[0];
    check("on for two clients: switched off; its clients, people a company and a key it doesn't know exactly as they were; written as a migration (no person)",
      same(r1.value, { ...on, enabled: false }) && r1.updated_by === null, JSON.stringify(r1));
    const S = settingsFrom([
      { key: "company_pipeline", value: { enabled: true, tags: ["CLTEST_LS1"] } },
      { key: "people_pipeline", value: { enabled: true, tags: ["CLTEST_LS1"] } },
      { key: "linkedin_sources", value: r1.value },
    ]);
    check("... so its routes and slices refuse a new pull or people run, as for any client off the switch (linkedin_off)",
      S.flagOn("linkedin_sources", "CLTEST_LS1") === false && linkedinSwitchRefusal(S, "CLTEST_LS1", "companies", "started")?.code === "linkedin_off" &&
        linkedinSwitchRefusal(S, "CLTEST_LS1", "people", "started")?.code === "linkedin_off");
    await e.query(body);
    const r2 = (await e.query(`SELECT value, ctid::text AS at FROM enrich_settings WHERE key = 'linkedin_sources'`)).rows[0];
    check("run again: nothing written (the row not even rewritten)", same(r2.value, r1.value) && r2.at === r1.at, JSON.stringify([r1.at, r2.at]));
    await e.query(`DELETE FROM enrich_settings WHERE key = 'linkedin_sources'`);
    await e.query(body);
    const none = (await e.query(`SELECT count(*)::int AS n FROM enrich_settings WHERE key = 'linkedin_sources'`)).rows[0].n;
    await e.query(`INSERT INTO enrich_settings (key, value) VALUES ('linkedin_sources', '"on"'::jsonb)`);
    await e.query(body);
    const odd = (await e.query(`SELECT value FROM enrich_settings WHERE key = 'linkedin_sources'`)).rows[0].value;
    check("no row, or a value that isn't a setting: left as it is (each reads as off already)",
      none === 0 && odd === "on" && settingsFrom([{ key: "linkedin_sources", value: "on" }]).linkedin_sources.enabled === false);
  } finally {
    await e.query("ROLLBACK").catch(() => {});
    e.release();
  }
  check("... all of it rolled back: linkedin_sources as it was", same((await one(`SELECT value FROM enrich_settings WHERE key = 'linkedin_sources'`))?.value ?? null, stored?.value ?? null));

  section("M5. 161: clay_company_asks, the companies run 2 has asked Clay about (server-only; its checks and its key, rolled back)");
  // Idempotent, and left applied (test-client-runs.mjs part B5 applies it twice and checks the trigger it adds).
  await pool.query(source("supabase/migrations/161_pull_trigger_clay_company_asks.sql"));
  const asks = await one(
    `SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
            bool_or(has_table_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS t,
            bool_or(has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')) AS col
       FROM pg_class c, unnest(ARRAY['anon', 'authenticated']) r
      WHERE c.oid = to_regclass('public.clay_company_asks')
      GROUP BY c.oid, c.relrowsecurity`
  );
  check("clay_company_asks: RLS on, no policy, nothing granted to anon or authenticated", asks?.rls === true && asks.policies === 0 && asks.t === false && asks.col === false,
    JSON.stringify(asks));
  const askKey = await one(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'public.clay_company_asks'::regclass AND contype = 'p'`);
  const askIdx = await one(`SELECT pg_get_indexdef(to_regclass('public.clay_company_asks_client_idx')) AS d`);
  const askFks = await one(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'public.clay_company_asks'::regclass AND contype = 'f'`);
  check("... keyed by the company row and demo, with no foreign key; read by client, demo, state and when settled",
    askKey?.d === "PRIMARY KEY (company_row_id, demo)" && askFks?.n === 0 && /\(client_tag, demo, state, settled_at\)$/.test(askIdx?.d ?? ""), JSON.stringify({ askKey, askIdx, askFks }));
  const k = await pool.connect();
  try {
    await k.query("BEGIN");
    const codeOf = async (sql, params = []) => {
      await k.query("SAVEPOINT x");
      try {
        await k.query(sql, params);
        await k.query("RELEASE SAVEPOINT x");
        return null;
      } catch (e) {
        await k.query("ROLLBACK TO SAVEPOINT x");
        return e.code ?? "?";
      }
    };
    // A made-up company row id and domain (no row behind them: the table has no foreign key).
    const ask = (over = {}) => {
      const row = { company_row_id: 990_000_001, client_tag: "CLTEST_ASK", domain: "asked-1.cltest.example", roles_total: 3, ...over };
      const cols = Object.keys(row);
      return codeOf(`INSERT INTO clay_company_asks (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
    };
    const settled = (why, over = {}) => ask({ state: "settled", settled_why: why, settled_at: new Date().toISOString(), ...over });
    const a = {};
    a.asking = await ask();
    const row = (await k.query(`SELECT state, settled_why, settled_at, roles_done, demo FROM clay_company_asks WHERE company_row_id = 990000001 AND NOT demo`)).rows[0];
    a.again = await ask({ domain: "asked-1b.cltest.example" });
    a.demo = await ask({ demo: true });
    a.found = await settled("found", { company_row_id: 990_000_002, found_row_id: 990_000_102, roles_done: ["facility_office"], last_run_id: randomUUID() });
    a.allRoles = await settled("all_roles", { company_row_id: 990_000_003, roles_done: ["facility_office", "operations", "ceo"] });
    a.refused = await settled("refused", { company_row_id: 990_000_004, refused: "x".repeat(500) });
    check("a company asked: one row per company row, a demo ask beside a live one; asking by default with nothing settled; settled found, all_roles or refused",
      a.asking === null && a.again === "23505" && a.demo === null && row?.state === "asking" && row.settled_why === null && row.settled_at === null && same(row.roles_done, []) &&
        a.found === null && a.allRoles === null && a.refused === null, JSON.stringify({ a, row }));
    const n = (i) => 990_000_010 + i;
    a.badState = await ask({ company_row_id: n(1), state: "done" });
    a.badWhy = await settled("gone", { company_row_id: n(2) });
    a.settledNoWhy = await ask({ company_row_id: n(3), state: "settled", settled_at: new Date().toISOString() });
    a.settledNoAt = await ask({ company_row_id: n(4), state: "settled", settled_why: "found" });
    a.askingWithWhy = await ask({ company_row_id: n(5), settled_why: "all_roles", settled_at: new Date().toISOString() });
    a.askingWithAt = await ask({ company_row_id: n(6), settled_at: new Date().toISOString() });
    check("its checks: the state and why it settled in their lists, and why and when set exactly when settled",
      a.badState === "23514" && a.badWhy === "23514" && a.settledNoWhy === "23514" && a.settledNoAt === "23514" && a.askingWithWhy === "23514" && a.askingWithAt === "23514",
      JSON.stringify(a));
    a.lowerTag = await ask({ company_row_id: n(7), client_tag: "cltest_ask" });
    a.spacedTag = await ask({ company_row_id: n(8), client_tag: " CLTEST_ASK" });
    a.emptyTag = await ask({ company_row_id: n(9), client_tag: "" });
    a.upperDomain = await ask({ company_row_id: n(10), domain: "Asked.CLTEST.example" });
    a.noDomain = await ask({ company_row_id: n(11), domain: null });
    a.badRole = await ask({ company_row_id: n(12), roles_done: ["Facility Office"] });
    a.nullRole = await ask({ company_row_id: n(13), roles_done: ["operations", null] });
    a.manyRoles = await ask({ company_row_id: n(14), roles_done: Array.from({ length: 21 }, () => "ceo") });
    a.noRoles = await ask({ company_row_id: n(15), roles_total: 0 });
    a.tooManyTotal = await ask({ company_row_id: n(16), roles_total: 21 });
    a.longRefused = await settled("refused", { company_row_id: n(17), refused: "x".repeat(501) });
    check("... the tag as client_tags holds it, a lower-case domain, role keys (at most 20, none empty), 1 to 20 roles a round, Clay's words at most 500 characters",
      a.lowerTag === "23514" && a.spacedTag === "23514" && a.emptyTag === "23514" && a.upperDomain === "23514" && a.noDomain === "23502" && a.badRole === "23514" &&
        a.nullRole === "23514" && a.manyRoles === "23514" && a.noRoles === "23514" && a.tooManyTotal === "23514" && a.longRefused === "23514", JSON.stringify(a));
    await k.query(`UPDATE clay_company_asks SET state = 'asking', settled_why = NULL, settled_at = NULL, roles_done = '{}', round_started_at = now()
                    WHERE company_row_id = 990000003 AND NOT demo`);
    check("... and a settled company starts a new round (asking again, nothing settled)",
      (await k.query(`SELECT state FROM clay_company_asks WHERE company_row_id = 990000003 AND NOT demo`)).rows[0]?.state === "asking");
  } finally {
    await k.query("ROLLBACK").catch(() => {});
    k.release();
  }
  check("... all of it rolled back", (await one(`SELECT count(*)::int AS n FROM clay_company_asks WHERE client_tag = 'CLTEST_ASK'`))?.n === 0);

  await partM6();
}

/** Migration 166 (C10 step 2), every check inside one transaction that is rolled back. */
async function partM6() {
  section("M6. 166: what a clay_runs row is for, the size by it, the one-open rules, the counted records' index (all in a transaction rolled back)");
  const m166 = source("supabase/migrations/166_clay_count_add.sql");
  const open166 = m166.indexOf("\nBEGIN;\n");
  const close166 = m166.lastIndexOf("\nCOMMIT;\n");
  const body166 = open166 >= 0 && close166 > open166 ? m166.slice(open166 + "\nBEGIN;\n".length, close166).trim() : "";
  check("166 is one transaction (lock_timeout 5 s, statement_timeout 60 s) that seeds no setting and ends with its end-state check; the schema reloaded after",
    /^-- clay_runs and clay_client_records are written by the worker[^\n]*\n[^\n]*\nSET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '60s';\n/.test(body166) &&
      /-- ── The end state, or nothing ─+\n\nDO \$\$[\s\S]*END \$\$;$/.test(body166) && m166.trimEnd().endsWith("NOTIFY pgrst, 'reload schema';") &&
      !/enrich_settings/.test(body166) && (m166.match(/^BEGIN;$/gm) ?? []).length === 1 && (m166.match(/^COMMIT;$/gm) ?? []).length === 1,
    body166.slice(0, 300));
  const start166 = await status166(pool);
  check("the database holds 166 whole or not at all (this branch's gate applies it for the run and backs it out after; alone, 158's state)",
    start166.applied || start166.absent, JSON.stringify(start166.objects));
  const AS_158 = { column: null, purpose: null, size: SHAPES_158.size, pull_size: null, one_open: SHAPES_158.oneOpen, one_open_add: null, counted: null };
  const AS_166 = {
    column: SHAPES_166.column, purpose: SHAPES_166.purpose, size: SHAPES_166.size, pull_size: SHAPES_166.pullSize, one_open: SHAPES_166.oneOpen,
    one_open_add: SHAPES_166.oneOpenAdd, counted: SHAPES_166.counted,
  };
  const m = await pool.connect();
  /** Runs one statement under a savepoint: null when it passes, else the error's message (the savepoint rolled back). */
  const msgOf = async (sql, params = []) => {
    await m.query("SAVEPOINT m6");
    try {
      await m.query(sql, params);
      await m.query("RELEASE SAVEPOINT m6");
      return null;
    } catch (e) {
      await m.query("ROLLBACK TO SAVEPOINT m6");
      return String(e?.message ?? e);
    }
  };
  /** An insert under a savepoint: "ok", or the error's code and the constraint it names. */
  const codeOf = async (sql, params = []) => {
    await m.query("SAVEPOINT m6");
    try {
      await m.query(sql, params);
      await m.query("RELEASE SAVEPOINT m6");
      return "ok";
    } catch (e) {
      await m.query("ROLLBACK TO SAVEPOINT m6");
      return `${e?.code ?? "?"}${e?.constraint ? ` ${e.constraint}` : ""}`;
    }
  };
  /** A made-up clay_runs row (demo): closed unless queued or running; purpose left out unless given. */
  const run = (tag, { kind = "companies", status = "done", size = 25, purpose } = {}) => {
    const open = status === "queued" || status === "running";
    const cols = ["client_tag", "kind", "mode", "status", "size_requested", ...(purpose === undefined ? [] : ["purpose"])];
    const vals = [tag, kind, "demo", status, size, ...(purpose === undefined ? [] : [purpose])];
    const marks = vals.map((_, i) => `$${i + 1}`);
    return codeOf(`INSERT INTO clay_runs (${cols.join(", ")}${open ? "" : ", finished_at"}) VALUES (${marks.join(", ")}${open ? "" : ", now()"})`, vals);
  };
  const objectIds = async () => (await m.query(
    `SELECT (SELECT json_object_agg(conname, oid::text) FROM pg_constraint WHERE conrelid = 'public.clay_runs'::regclass) AS checks,
            (SELECT json_object_agg(c.relname, c.oid::text) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
              WHERE i.indrelid IN ('public.clay_runs'::regclass, 'public.clay_client_records'::regclass)) AS indexes,
            (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.clay_runs'::regclass AND attname = 'purpose' AND NOT attisdropped) AS col`
  )).rows[0];
  try {
    await m.query("BEGIN");
    // 158's state first: 166's own back-out (the lines in its comment, which the fixture runs too) when the run has it applied.
    if (start166.applied) await m.query(backOutSql());
    const s158 = await status166(m);
    check("from 158's state (166's own back-out first when the run has it applied)", s158.absent && same(s158.objects, AS_158), JSON.stringify(s158.objects));

    // Rows from before 166, one closed and one open: each reads as a pull once it is applied.
    const pre = (await m.query(
      `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, finished_at)
       VALUES ('CLTEST_M6A', 'companies', 'demo', 'done', 50000, now()), ('CLTEST_M6A', 'people', 'demo', 'queued', 25, NULL) RETURNING id`
    )).rows.map((r) => r.id);
    await m.query(body166);
    const s1 = await status166(m);
    check("applied: purpose (text, not null, default 'pull', one of pull, count, add), the size 1 to 1,000,000 with a pull kept at 50,000, " +
      "one open pull or count and one open add a client and kind, the counted records' index", s1.applied && same(s1.objects, AS_166), JSON.stringify(s1.objects));
    const preRows = (await m.query(`SELECT purpose FROM clay_runs WHERE id = ANY($1::uuid[])`, [pre])).rows;
    check("... every row from before it reads as a pull (an open one and a closed one)", preRows.length === 2 && preRows.every((r) => r.purpose === "pull"),
      JSON.stringify(preRows));
    const o1 = await objectIds();
    await m.query(body166);
    const o2 = await objectIds();
    check("applied again: nothing changes (every check, index and the column the same objects)", same(o1, o2) && (await status166(m)).applied, JSON.stringify({ o1, o2 }));
    const comments = (await m.query(
      `SELECT col_description('public.clay_runs'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.clay_runs'::regclass AND attname = 'purpose')) AS col,
              obj_description(to_regclass('public.clay_runs_one_open_add'), 'pg_class') AS add_idx`
    )).rows[0];
    check("... the column and the new indexes say what they are", /pull \(reads Clay, writes rows\), count/.test(comments?.col ?? "") && /One open add/.test(comments?.add_idx ?? ""),
      JSON.stringify(comments));

    // What a row is for.
    const r = {};
    r.left = await run("CLTEST_M6B");
    r.leftReads = (await m.query(`SELECT purpose FROM clay_runs WHERE client_tag = 'CLTEST_M6B'`)).rows.map((x) => x.purpose);
    r.count = await run("CLTEST_M6B", { purpose: "count" });
    r.add = await run("CLTEST_M6B", { purpose: "add" });
    r.other = await run("CLTEST_M6B", { purpose: "preview" });
    r.upper = await run("CLTEST_M6B", { purpose: "Count" });
    r.none = await run("CLTEST_M6B", { purpose: null });
    check("what a row is for: left out reads pull, count and add taken (CLAY_PURPOSES), anything else or nothing refused",
      r.left === "ok" && same(r.leftReads, ["pull"]) && r.count === "ok" && r.add === "ok" && r.other === "23514 clay_runs_purpose_check" &&
        r.upper === "23514 clay_runs_purpose_check" && r.none === "23502" && same(CLAY_PURPOSES, ["pull", "count", "add"]) &&
        CLAY_PURPOSES.every((p) => SHAPES_166.purpose.includes(`'${p}'::text`)), JSON.stringify(r));

    // The size by what a row is for.
    const z = {};
    z.pull50k = await run("CLTEST_M6S", { size: 50_000 });
    z.pullOver = await run("CLTEST_M6S", { size: 50_001 });
    z.pullZero = await run("CLTEST_M6S", { size: 0 });
    z.count1m = await run("CLTEST_M6S", { purpose: "count", size: 1_000_000 });
    z.countOver = await run("CLTEST_M6S", { purpose: "count", size: 1_000_001 });
    z.countZero = await run("CLTEST_M6S", { purpose: "count", size: 0 });
    z.add1m = await run("CLTEST_M6S", { purpose: "add", size: 1_000_000 });
    z.addOver = await run("CLTEST_M6S", { purpose: "add", size: 1_000_001 });
    z.count200k = await run("CLTEST_M6S", { purpose: "count", size: 200_000 });
    check("the size: a pull still 1 to 50,000 (CLAY_SIZE_MAX); a count or an add 1 to 1,000,000 (CLAY_COUNT_SIZE_MAX), the count's default ceiling (200,000) among them",
      z.pull50k === "ok" && z.pullOver === "23514 clay_runs_pull_size_check" && z.pullZero === "23514 clay_runs_size_requested_check" && z.count1m === "ok" &&
        z.countOver === "23514 clay_runs_size_requested_check" && z.countZero === "23514 clay_runs_size_requested_check" && z.add1m === "ok" &&
        z.addOver === "23514 clay_runs_size_requested_check" && z.count200k === "ok" && CLAY_SIZE_MAX === 50_000 && CLAY_COUNT_SIZE_MAX === 1_000_000 &&
        SHAPES_166.pullSize.includes(`(size_requested <= ${CLAY_SIZE_MAX})`) && SHAPES_166.size.includes(`(size_requested <= ${CLAY_COUNT_SIZE_MAX})`) &&
        SETTINGS_DEFAULTS.clay_search.count.ceiling <= CLAY_COUNT_SIZE_MAX, JSON.stringify(z));

    // One open pull or count a client and kind; one open add beside them.
    const o = {};
    o.pull = await run("CLTEST_M6C", { status: "queued" });
    o.countBeside = await run("CLTEST_M6C", { purpose: "count", status: "queued" });
    o.secondPull = await run("CLTEST_M6C", { status: "running" });
    o.addBeside = await run("CLTEST_M6C", { purpose: "add", status: "queued" });
    o.secondAdd = await run("CLTEST_M6C", { purpose: "add", status: "running" });
    o.otherKind = await run("CLTEST_M6C", { kind: "people", purpose: "count", status: "running" });
    o.otherClient = await run("CLTEST_M6D", { purpose: "count", status: "running" });
    o.addBesideCount = await run("CLTEST_M6D", { purpose: "add", status: "queued" });
    o.pullBesideCount = await run("CLTEST_M6D", { status: "queued" });
    o.preOpen = await run("CLTEST_M6A", { kind: "people", purpose: "count", status: "queued" });
    o.closed = await run("CLTEST_M6E", { purpose: "count", status: "done" });
    o.closedAgain = await run("CLTEST_M6E", { purpose: "count", status: "cancelled" });
    o.openAfterClosed = await run("CLTEST_M6E", { purpose: "count", status: "queued" });
    check("one open pull or count a client and kind (a count beside an open pull, or a pull beside an open count, refused), and one open add beside them",
      o.pull === "ok" && o.countBeside === "23505 clay_runs_one_open" && o.secondPull === "23505 clay_runs_one_open" && o.addBeside === "ok" &&
        o.secondAdd === "23505 clay_runs_one_open_add" && o.pullBesideCount === "23505 clay_runs_one_open" && o.addBesideCount === "ok", JSON.stringify(o));
    check("... another kind, another client and closed rows are free; a pull open from before 166 holds its slot against a count",
      o.otherKind === "ok" && o.otherClient === "ok" && o.preOpen === "23505 clay_runs_one_open" && o.closed === "ok" && o.closedAgain === "ok" && o.openAfterClosed === "ok",
      JSON.stringify(o));

    // The counted records' index: what an add reads (a client's counted records no add has written, newest first).
    await m.query(
      `INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, outcome, row_id, last_seen_at)
       SELECT 'CLTEST_M6R', 'companies', '9660' || g, false, CASE WHEN g <= 7 THEN 'counted' ELSE 'written' END,
              CASE WHEN g <= 5 THEN NULL ELSE 966000 + g END, now() - g * interval '1 minute'
         FROM generate_series(1, 600) g`
    );
    const ADD_READ = `SELECT clay_id FROM clay_client_records
                       WHERE client_tag = $1 AND kind = 'companies' AND demo = false AND outcome = 'counted' AND row_id IS NULL
                         AND last_seen_at >= now() - interval '90 days' ORDER BY last_seen_at DESC LIMIT 500`;
    await m.query("SET LOCAL enable_seqscan = off");
    const plan = (await m.query(`EXPLAIN ${ADD_READ}`, ["CLTEST_M6R"])).rows.map((x) => x["QUERY PLAN"]).join("\n");
    await m.query("SET LOCAL enable_seqscan = on");
    const listed = (await m.query(ADD_READ, ["CLTEST_M6R"])).rows.map((x) => x.clay_id);
    check("the counted records' index serves an add's read: an index scan on it with nothing filtered after; only the counted records with no row, newest first",
      /Index Scan (Backward )?using clay_client_records_counted_idx on clay_client_records/.test(plan) && !/Filter:/.test(plan) &&
        same(listed, ["96601", "96602", "96603", "96604", "96605"]), `${plan} ${JSON.stringify(listed)}`);

    // Its back-out: refused while a count or an add is there; with only pulls, back to 158's state.
    const holds = (await m.query(`SELECT count(*)::int AS n FROM clay_runs WHERE purpose <> 'pull'`)).rows[0].n;
    const refused = await msgOf(backOutSql());
    check("the back-out refuses while a count or an add is there: 166 stays, nothing changed",
      holds > 0 && refused === "166 back-out: clay_runs holds a count or an add, so 166 stays" && (await status166(m)).applied, refused);
    await m.query(`DELETE FROM clay_runs WHERE purpose <> 'pull' AND starts_with(client_tag, 'CLTEST_M6')`);
    const pullsKept = (await m.query(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, 'CLTEST_M6')`)).rows[0].n;
    const backed = await msgOf(backOutSql());
    const s2 = await status166(m);
    check("... with only pulls there: back to 158's state (the column, both size checks, the one-open rule and the two indexes), every pull kept",
      backed === null && s2.absent && same(s2.objects, AS_158) &&
        (await m.query(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, 'CLTEST_M6')`)).rows[0].n === pullsKept && pullsKept > 0,
      `${backed} ${JSON.stringify(s2.objects)}`);

    // From 158's state again: a check or an index of another shape stops 166 with nothing changed; its end-state check.
    const stops = async (setup, re) => {
      await m.query("SAVEPOINT shape");
      try {
        await m.query(setup);
        const msg = await msgOf(body166);
        const st = await status166(m);
        return re.test(msg ?? "") && !st.applied && st.objects.column === (/ADD COLUMN purpose/.test(setup) ? st.objects.column : null) && st.objects.counted === null
          ? "stopped"
          : `${msg} ${JSON.stringify(st.objects)}`;
      } finally {
        await m.query("ROLLBACK TO SAVEPOINT shape");
      }
    };
    const g = {};
    // A hotfix made in production since 158 (pulls to 60,000, say) is never undone by 166.
    g.size = await stops(
      `ALTER TABLE clay_runs DROP CONSTRAINT clay_runs_size_requested_check, ADD CONSTRAINT clay_runs_size_requested_check CHECK (size_requested BETWEEN 1 AND 60000)`,
      /^166: clay_runs_size_requested_check is neither 158's \(1 to 50,000\) nor 166's \(1 to 1,000,000\), so it is left alone: CHECK \(\(\(size_requested >= 1\) AND \(size_requested <= 60000\)\)\)$/
    );
    g.sizeGone = await stops(`ALTER TABLE clay_runs DROP CONSTRAINT clay_runs_size_requested_check`, /so it is left alone: missing$/);
    g.oneOpen = await stops(
      `DROP INDEX clay_runs_one_open; CREATE INDEX clay_runs_one_open ON clay_runs (client_tag, kind) WHERE status IN ('queued', 'running')`,
      /^166: clay_runs_one_open is neither 158's \(one open row a client and kind\) nor 166's \(one open pull or count\), so it is left alone: btree \(client_tag, kind\)/
    );
    g.oneOpenGone = await stops(`DROP INDEX clay_runs_one_open`, /^166: clay_runs_one_open is neither .* so it is left alone: missing$/);
    g.addIndex = await stops(
      `ALTER TABLE clay_runs ADD COLUMN purpose text NOT NULL DEFAULT 'pull';
       CREATE INDEX clay_runs_one_open_add ON clay_runs (client_tag, kind) WHERE status IN ('queued', 'running') AND purpose = 'add'`,
      /^166: the indexes are not 166's: clay_runs_one_open_add is btree \(client_tag, kind\) WHERE/
    );
    g.column = await stops(`ALTER TABLE clay_runs ADD COLUMN purpose varchar(10) NOT NULL DEFAULT 'pull'`,
      /^166: clay_runs\.purpose should be text, not null, default 'pull': character varying\(10\) NOT NULL DEFAULT 'pull'::character varying$/);
    check("a size check or a one-open index of another shape (or missing) stops 166, nothing changed; so does its end-state check (a column or an index of the wrong shape already there)",
      Object.values(g).every((x) => x === "stopped") && (await status166(m)).absent, JSON.stringify(g));
  } finally {
    await m.query("ROLLBACK").catch(() => {});
    m.release();
  }
  const end166 = await status166(pool);
  check("... all of it rolled back: 166 as the run found it, no made-up row left",
    end166.applied === start166.applied && end166.absent === start166.absent && same(end166.objects, start166.objects) &&
      (await one(`SELECT (SELECT count(*) FROM clay_runs WHERE starts_with(client_tag, 'CLTEST_M6'))::int
                       + (SELECT count(*) FROM clay_client_records WHERE starts_with(client_tag, 'CLTEST_M6'))::int AS n`))?.n === 0,
    JSON.stringify(end166.objects));
}

// ── S. The settings route ───────────────────────────────────────────────────

const ROUTE_KEYS = [
  "company_pipeline", "people_pipeline", "personalisation", "spend_caps", "models", "linkedin_sources", "promotion",
  "overlap_sharing", "weekly_topup", "never_contact_inboxes", "database_backfill", "question_variables", "new_lead_batches",
  "aiark_clay_lists", "clay_search", "client_runs",
];
let savedRows = null;

async function partS() {
  section("S. The settings route: clay_search on the sheet");
  savedRows = await all(`SELECT key, value, updated_by FROM enrich_settings WHERE key = ANY($1::text[])`, [ROUTE_KEYS]);
  const { T, route, srcModule, call } = loader();
  const settings = await route("companies/settings");
  const { settingsInputOf } = await srcModule("lib/companies/server.ts");
  const row = async () => (await one(`SELECT value FROM enrich_settings WHERE key = 'clay_search'`))?.value ?? null;
  T.role = "manager";
  check("managers can't read or save the settings (403)", (await call(settings.GET)).status === 403 && (await call(settings.PUT, { body: { version: "x" } })).status === 403);
  T.role = "admin";
  let now = await call(settings.GET);
  check("an admin reads clay_search as stored (off, no client)", now.status === 200 && same(now.body.value.clay_search, claySearchFrom(await row())) &&
    now.body.value.clay_search.enabled === false, JSON.stringify(now.body?.value?.clay_search));
  const edit = (f = () => {}) => {
    const x = structuredClone(settingsInputOf(now.body.value));
    f(x);
    return { version: now.body.version, ...x };
  };
  check("the sheet's body carries clay_search", same(settingsInputOf(now.body.value).clay_search, now.body.value.clay_search));
  const r0 = await row();
  const nothing = await call(settings.PUT, { body: edit() });
  check("a save that changes nothing writes nothing", nothing.status === 200 && (nothing.body.changes ?? []).length === 0 && same(await row(), r0));
  await pool.query(`UPDATE enrich_settings SET value = value || '{"note": "kept by the save"}'::jsonb WHERE key = 'clay_search'`);
  now = await call(settings.GET);
  const was = now.body.value.clay_search;
  const want = { reserve: was.reserve_pct === 20 ? 25 : 20, people: was.run_sizes.people === 150 ? 160 : 150, companies: was.run_sizes.companies === 400 ? 410 : 400 };
  T.audits = [];
  const on = await call(settings.PUT, {
    body: edit((x) => Object.assign(x.clay_search, { enabled: true, tags: ["cltest_a"], reserve_pct: want.reserve, run_sizes: { people: want.people, companies: want.companies } })),
  });
  const r1 = await row();
  check("switched on for a made-up client: saved, a key the sheet doesn't know kept, read by flagOn",
    on.status === 200 && r1.enabled === true && same(r1.tags, ["CLTEST_A"]) && r1.reserve_pct === want.reserve && same(r1.run_sizes, { people: want.people, companies: want.companies }) &&
      r1.note === "kept by the save" && settingsFrom(await all(`SELECT key, value FROM enrich_settings`)).flagOn("clay_search", "CLTEST_A"),
    JSON.stringify({ status: on.status, r1, errors: on.body?.errors }));
  const fmt = (n) => n.toLocaleString("en-US");
  check("... each change in the audit line",
    ["Clay searches off to on", "Clay searches' clients no client to CLTEST_A", `Clay results kept back (per cent) ${was.reserve_pct} to ${want.reserve}`,
      `a lead run's Clay people ${fmt(was.run_sizes.people)} to ${fmt(want.people)}`, `a lead run's Clay companies ${fmt(was.run_sizes.companies)} to ${fmt(want.companies)}`]
      .every((w) => (on.body.changes ?? []).includes(w)) && T.audits.some((a) => a.action === "enrich_settings" && /Clay searches off to on/.test(a.details)),
    JSON.stringify(on.body?.changes));
  now = await call(settings.GET);
  const bad = await call(settings.PUT, { body: edit((x) => Object.assign(x.clay_search, { page_size: 501, reserve_pct: -1, enabled: "yes" })) });
  check("bad values: refused (400) with every reason, nothing written", bad.status === 400 && (bad.body.errors ?? []).length === 3 && same(await row(), r1), JSON.stringify(bad.body?.errors));
  const left = await call(settings.PUT, { body: edit((x) => { delete x.clay_search; }) });
  check("a save that leaves clay_search out keeps it as stored", left.status === 200 && (left.body.changes ?? []).length === 0 && same(await row(), r1));
  now = await call(settings.GET);
  const part = await call(settings.PUT, { body: edit((x) => { x.clay_search = { enabled: false }; }) });
  const r2 = await row();
  check("a field left out of clay_search keeps its stored value", part.status === 200 && r2.enabled === false && same(r2.tags, ["CLTEST_A"]) && r2.reserve_pct === want.reserve, JSON.stringify(r2));

  // Run 2's numbers (clay_search.at_companies, 161): read as their defaults while the row lacks them, saved on their own with
  // each change in the audit line, refused out of range.
  now = await call(settings.GET);
  const at0 = now.body.value.clay_search.at_companies;
  check("run 2's numbers are read, as their defaults while the row lacks them", same(at0, claySearchFrom(await row()).at_companies) &&
    ((await row()).at_companies !== undefined || same(at0, SETTINGS_DEFAULTS.clay_search.at_companies)), JSON.stringify(at0));
  const atWant = {
    run_size: at0.run_size === 0 ? 10 : 0,
    recheck_days: at0.recheck_days === 30 ? 31 : 30,
    batch_ids: at0.batch_ids === 150 ? 151 : 150,
    query_chars: at0.query_chars === 9000 ? 9001 : 9000,
    state_guard: !at0.state_guard,
  };
  T.audits = [];
  const atSave = await call(settings.PUT, { body: edit((x) => { x.clay_search.at_companies = { ...atWant }; }) });
  const r3 = await row();
  const onOff = (b) => (b ? "on" : "off");
  check("run 2's numbers saved on their own, the rest of clay_search (and a key the sheet doesn't know) kept",
    atSave.status === 200 && same(r3.at_companies, atWant) && r3.enabled === r2.enabled && same(r3.tags, r2.tags) && r3.reserve_pct === r2.reserve_pct && r3.note === "kept by the save",
    JSON.stringify({ status: atSave.status, r3, errors: atSave.body?.errors }));
  check("... each change in the audit line",
    [`a lead run's Clay run 2 (people at its companies) ${fmt(at0.run_size)} to ${fmt(atWant.run_size)}`,
      `days before Clay's run 2 asks about a company again ${fmt(at0.recheck_days)} to ${fmt(atWant.recheck_days)}`,
      `companies in one run-2 Clay query ${fmt(at0.batch_ids)} to ${fmt(atWant.batch_ids)}`,
      `longest run-2 Clay query (characters) ${fmt(at0.query_chars)} to ${fmt(atWant.query_chars)}`,
      `run 2 kept to the client's own states ${onOff(at0.state_guard)} to ${onOff(atWant.state_guard)}`]
      .every((w) => (atSave.body.changes ?? []).includes(w)) && T.audits.some((a) => a.action === "enrich_settings" && /Clay's run 2 asks about a company again/.test(a.details)),
    JSON.stringify(atSave.body?.changes));
  now = await call(settings.GET);
  const atBad = await call(settings.PUT, {
    body: edit((x) => { x.clay_search.at_companies = { run_size: 50_001, recheck_days: -1, batch_ids: 501, query_chars: 999, state_guard: "yes" }; }),
  });
  check("run 2's numbers out of range, or not on or off: refused (400) with every reason, nothing written",
    atBad.status === 400 && (atBad.body.errors ?? []).length === 5 && same(await row(), r3), JSON.stringify(atBad.body?.errors));

  // The Clay count's numbers (clay_search.count, 166): read as their defaults while the row lacks them, saved on their own
  // with each change in the audit line, refused out of range or with the check-in over the ceiling.
  now = await call(settings.GET);
  const n0 = now.body.value.clay_search.count;
  check("the count's numbers are read, as their defaults while the row lacks them, and the sheet's body carries them",
    same(n0, claySearchFrom(await row()).count) && ((await row()).count !== undefined || same(n0, SETTINGS_DEFAULTS.clay_search.count)) &&
      same(settingsInputOf(now.body.value).clay_search.count, n0), JSON.stringify(n0));
  const nWant = {
    check_in: n0.check_in === 20_000 ? 21_000 : 20_000,
    ceiling: n0.ceiling === 150_000 ? 160_000 : 150_000,
    page_size: n0.page_size === 250 ? 300 : 250,
    keep_days: n0.keep_days === 30 ? 31 : 30,
    remake_max: n0.remake_max === 10_000 ? 11_000 : 10_000,
    disk_line_gib: n0.disk_line_gib === 100 ? 101 : 100,
  };
  T.audits = [];
  const nSave = await call(settings.PUT, { body: edit((x) => { x.clay_search.count = { ...nWant }; }) });
  const r4 = await row();
  const nKept = { enabled: n0.enabled, tags: n0.tags, ...nWant };
  check("the count's numbers saved on their own; the rest of clay_search (run 2's numbers, the switch and a key the sheet doesn't know) and the counts' own switch kept",
    nSave.status === 200 && same(r4.count, nKept) && same(r4.at_companies, r3.at_companies) && r4.enabled === r3.enabled && same(r4.tags, r3.tags) &&
      r4.note === "kept by the save" && same(nSave.body.value.clay_search.count, nKept), JSON.stringify({ status: nSave.status, r4, errors: nSave.body?.errors }));
  check("... each change in the audit line",
    [`Clay results a count reads before it asks to go on ${fmt(n0.check_in)} to ${fmt(nWant.check_in)}`,
      `the most one Clay count reads ${fmt(n0.ceiling)} to ${fmt(nWant.ceiling)}`,
      `Clay results a count page ${fmt(n0.page_size)} to ${fmt(nWant.page_size)}`,
      `days a counted Clay record is kept for later pulls ${fmt(n0.keep_days)} to ${fmt(nWant.keep_days)}`,
      `the most a dropped Clay search may have read to be read again by a count ${fmt(n0.remake_max)} to ${fmt(nWant.remake_max)}`,
      `the disk line for Clay counts and adds (GiB) ${fmt(n0.disk_line_gib)} to ${fmt(nWant.disk_line_gib)}`]
      .every((w) => (nSave.body.changes ?? []).includes(w)) && (nSave.body.changes ?? []).length === 6 &&
      T.audits.some((a) => a.action === "enrich_settings" && a.details.includes("the most one Clay count reads")), JSON.stringify(nSave.body?.changes));
  now = await call(settings.GET);
  const nAgain = await call(settings.PUT, { body: edit() });
  check("... saved again as read: nothing changes, nothing written", nAgain.status === 200 && (nAgain.body.changes ?? []).length === 0 && same(await row(), r4));
  now = await call(settings.GET);
  const nBadSave = await call(settings.PUT, {
    body: edit((x) => { x.clay_search.count = { check_in: 50_001, ceiling: 0, page_size: 501, keep_days: 366, remake_max: -1, disk_line_gib: 0 }; }),
  });
  check("the count's numbers out of range: refused (400) with every reason, nothing written",
    nBadSave.status === 400 && (nBadSave.body.errors ?? []).length === 6 && same(await row(), r4), JSON.stringify(nBadSave.body?.errors));
  const nOver = await call(settings.PUT, { body: edit((x) => { x.clay_search.count = { ceiling: 10_000 }; }) });
  check("... a ceiling lowered under the stored check-in: refused (400) in words, nothing written",
    nOver.status === 400 &&
      same(nOver.body.errors, [`Clay counts: the results a count reads before it asks to go on (${fmt(nWant.check_in)}) must be no more than the most one count reads (10,000).`]) &&
      same(await row(), r4), JSON.stringify(nOver.body?.errors));
  // The counts' own switch and client list (C10 step 4): off with no client until saved, each change in the audit line.
  now = await call(settings.GET);
  check("the counts' switch is read off with no client while the row lacks it, and the sheet's body carries it",
    now.body.value.clay_search.count.enabled === (r4.count.enabled ?? false) && same(now.body.value.clay_search.count.tags, r4.count.tags ?? []) &&
      same(settingsInputOf(now.body.value).clay_search.count, now.body.value.clay_search.count));
  T.audits = [];
  const cOn = await call(settings.PUT, { body: edit((x) => { x.clay_search.count.enabled = true; x.clay_search.count.tags = ["cltest_s1"]; }) });
  const r5 = await row();
  check("... switched on for a made-up client: saved (the tag upper case), the numbers kept, each change in the audit line",
    cOn.status === 200 && r5.count.enabled === true && same(r5.count.tags, ["CLTEST_S1"]) && same({ ...r5.count, enabled: r4.count.enabled, tags: r4.count.tags }, r4.count) &&
      (cOn.body.changes ?? []).includes(`Clay counts ${r4.count.enabled ? "on" : "off"} to on`) &&
      (cOn.body.changes ?? []).includes(`Clay counts' clients ${r4.count.tags?.length ? r4.count.tags.join(", ") : "no client"} to CLTEST_S1`) &&
      T.audits.some((a) => a.action === "enrich_settings" && a.details.includes("Clay counts' clients")), JSON.stringify({ st: cOn.status, ch: cOn.body?.changes, r5 }));
  now = await call(settings.GET);
  const cBad = await call(settings.PUT, { body: edit((x) => { x.clay_search.count.enabled = "yes"; x.clay_search.count.tags = ["not a tag!"]; }) });
  check("... refused (400) when not on or off, or not a client tag, nothing written",
    cBad.status === 400 && same(cBad.body.errors, ["Clay counts must be on or off.", "Clay counts: not a tag! is not a client tag."]) && same(await row(), r5),
    JSON.stringify({ st: cBad.status, body: cBad.body }));

  // A manager's pull (client_runs, 161; C2 stage 9a): its switch and its numbers on the same sheet, read as client_runs
  // holds them, saved through cleanClientRuns with only triggers.pull and the pull block written, refused in words.
  const crRow = async () => (await one(`SELECT value FROM enrich_settings WHERE key = 'client_runs'`))?.value ?? null;
  // The lead runs' own fields as an admin keeps them (the SQL editor), and a key the sheet doesn't know: a save keeps them.
  await pool.query(
    `UPDATE enrich_settings SET value = value || jsonb_build_object('note', 'kept by the save', 'enabled', true,
            'triggers', coalesce(value -> 'triggers', '{}'::jsonb) || '{"run_now": true}'::jsonb) WHERE key = 'client_runs'`
  );
  now = await call(settings.GET);
  const cr0 = await crRow();
  const r0p = clientRunsFrom(cr0);
  const p0 = now.body.value.pulls;
  check("a manager's pull read as client_runs holds it (on unless stored false; the pull block's defaults while the row lacks it), and the sheet's body carries it",
    same(p0, { enabled: r0p.triggers.pull, size: r0p.pull.size, presets: r0p.pull.presets, split: r0p.pull.split, first_pass_hours: r0p.pull.first_pass_hours }) &&
      same(settingsInputOf(now.body.value).pulls, p0), JSON.stringify(p0));
  const pullWant = { enabled: false, size: 250, presets: [100, 250, 1000], split: { aiark_companies: 10, clay_companies: 30, run1: 30, run2: 30 }, first_pass_hours: 12 };
  T.audits = [];
  const pullSave = await call(settings.PUT, { body: edit((x) => { x.pulls = structuredClone(pullWant); }) });
  const cr1 = await crRow();
  check("saved: only the pull trigger and the pull block written; the lead runs' switch, triggers, steps and a key the sheet doesn't know kept as stored; read back as saved",
    pullSave.status === 200 && cr1.triggers.pull === false && cr1.pull.size === 250 && same(cr1.pull.presets, [100, 250, 1000]) && same(cr1.pull.split, pullWant.split) &&
      cr1.pull.first_pass_hours === 12 && cr1.enabled === true && cr1.triggers.run_now === true && same(cr1.steps, cr0.steps) && cr1.note === "kept by the save" &&
      same(pullSave.body.value.pulls, pullWant) && triggerRefusal(clientRunsFrom(cr1), "pull")?.code === "trigger_off" && triggerRefusal(clientRunsFrom(cr1), "run_now") === null,
    JSON.stringify({ status: pullSave.status, cr1, errors: pullSave.body?.errors }));
  const splitWords = (v) => `${v.aiark_companies}% AI Ark companies, ${v.clay_companies}% Clay companies, ${v.run1}% run 1, ${v.run2}% run 2`;
  check("... each change in the audit line",
    [`pulls (the one pull on the Clay tab) ${onOff(p0.enabled)} to off`, `a pull's default size ${fmt(p0.size)} to 250`,
      `the sizes a pull offers ${p0.presets.map(fmt).join(", ")} to 100, 250, 1,000`, `a pull's split ${splitWords(p0.split)} to ${splitWords(pullWant.split)}`,
      `the most hours run 2 waits for the first pass ${fmt(p0.first_pass_hours)} to 12`].every((w) => (pullSave.body.changes ?? []).includes(w)) &&
      T.audits.some((a) => a.action === "enrich_settings" && a.details.includes("a pull's default size")), JSON.stringify(pullSave.body?.changes));
  now = await call(settings.GET);
  const pullBad = await call(settings.PUT, {
    body: edit((x) => { x.pulls = { enabled: "yes", size: 0, presets: [500, 100], split: { aiark_companies: 50, clay_companies: 50, run1: 50, run2: 0 }, first_pass_hours: 72 }; }),
  });
  check("bad values: refused (400) with every reason in words, nothing written",
    pullBad.status === 400 && [
      "Pulls must be on or off.",
      "Pulls: the default size must be a whole number from 1 to 50,000.",
      "Pulls: the sizes offered must be 1 to 8 whole numbers from 1 to 50,000, each larger than the one before.",
      "Pulls: the split must be whole per cents for AI Ark companies, Clay companies, run 1 and run 2, adding up to 100.",
      "Pulls: the most hours run 2 waits for the companies' first pass must be a whole number from 1 to 48.",
    ].every((w) => (pullBad.body.errors ?? []).includes(w)) && same(await crRow(), cr1), JSON.stringify(pullBad.body?.errors));
  const pullLeft = await call(settings.PUT, { body: edit((x) => { delete x.pulls; }) });
  check("a save that leaves pulls out keeps client_runs as stored", pullLeft.status === 200 && same(await crRow(), cr1), JSON.stringify(pullLeft.body?.errors));
  now = await call(settings.GET);
  const pullPart = await call(settings.PUT, { body: edit((x) => { x.pulls = { enabled: true }; }) });
  const cr2 = await crRow();
  check("a field left out of pulls keeps its stored value; switched back on, a pull is refused no more",
    pullPart.status === 200 && cr2.triggers.pull === true && cr2.pull.size === 250 && same(cr2.pull.presets, [100, 250, 1000]) && cr2.pull.first_pass_hours === 12 &&
      triggerRefusal(clientRunsFrom(cr2), "pull") === null, JSON.stringify({ cr2, errors: pullPart.body?.errors }));
  T.role = null;
}

async function restoreSettings() {
  if (!savedRows) return;
  for (const r of savedRows) {
    await pool.query(`UPDATE enrich_settings SET value = $2::jsonb, updated_by = $3 WHERE key = $1`, [r.key, JSON.stringify(r.value), r.updated_by]);
  }
}

// ── H. The worker's free reads ──────────────────────────────────────────────

async function partH() {
  section("H1. The heartbeat's Clay: /me once, the balance every 15 minutes, no email");
  const clk = clock();
  const tx = createClayDemoTransport({ key: KEY });
  const client = createClay({ key: KEY, transport: tx, rps: 5, wait: clk.wait, now: clk.now });
  const asked = [];
  const clientFor = (mode, { env }) => {
    asked.push(mode);
    return env.CLAY_API_KEY === KEY ? { client } : { client: null, why: "Needs CLAY_API_KEY (set on the enrich-worker only)" };
  };
  const none = createClayHealth({ env: {}, clientFor, now: clk.now });
  await none.tick();
  check("no key: nothing asked, the heartbeat says so", asked.length === 0 && tx.state.calls.length === 0 && same(none.info(), {
    key: false, demo: false, workspace: null, workspace_read_at: null, credits: null, error: null, calls: null,
  }), JSON.stringify(none.info()));
  const h = createClayHealth({ env: { CLAY_API_KEY: KEY }, clientFor, now: clk.now });
  await h.tick();
  const i1 = h.info();
  check("with a key: the workspace (read once) and the credit balance, free", same(i1.workspace, { id: DEMO_WORKSPACE.id, name: DEMO_WORKSPACE.name }) && i1.credits?.balance === 4321 &&
    tx.state.calls.map((c) => c.path).join(",") === "/me,/credits/balance" && i1.key === true && i1.error === null, JSON.stringify(i1));
  check("... no email, no person's name, no key anywhere in it", !safeJson(i1).includes(DEMO_OWNER.email) && !safeJson(i1).includes(DEMO_OWNER.name) && !safeJson(i1).includes(KEY));
  clk.t += 60_000;
  await h.tick();
  check("a minute later: nothing asked again", tx.state.calls.length === 2);
  clk.t += CLAY_READ_EVERY_MS;
  await h.tick();
  check("15 minutes later: the balance again, never /me again", tx.state.calls.map((c) => c.path).join(",") === "/me,/credits/balance,/credits/balance");
  const bad = createClay({ key: `${KEY}-old`, transport: tx, rps: 5, wait: clk.wait, now: clk.now });
  const h2 = createClayHealth({ env: { CLAY_API_KEY: KEY }, clientFor: () => ({ client: bad }), now: clk.now });
  await h2.tick();
  const i2 = h2.info();
  check("a key Clay refuses: the reason in plain words, nothing kept", i2.workspace === null && i2.credits === null && i2.error === "Clay refused the key (401): CLAY_API_KEY is missing, wrong or deleted.",
    JSON.stringify(i2));
  const n = tx.state.calls.length;
  await h2.tick();
  check("... not asked again before 15 minutes", tx.state.calls.length === n);
  const h3 = createClayHealth({ env: { CLAY_API_KEY: KEY }, clientFor: () => { throw new Error(`boom ${KEY}`); }, now: clk.now });
  await h3.tick();
  check("an unexpected failure never throws and never quotes the key", h3.info().error === "Clay could not be read (an unexpected error)." && !safeJson(h3.info()).includes(KEY));

  section("H2. The worker's wiring");
  const w = source("scripts/enrich-worker.mjs");
  check("the heartbeat carries clay (key set or not, workspace, credits, the Clay loop), never the key's value",
    w.includes("clay: { ...clayHealth.info(), loop: { ...clayState } },") && w.includes(`"AIARK_API_KEY", "CLAY_API_KEY"].map((k) => \`\${k} \${env[k] ? "set" : "missing"}\`)`) && !/env\.CLAY_API_KEY\s*[},)]/.test(w.replace(/Boolean\(env\.CLAY_API_KEY\)/g, "")));
  check("its reads run beside the rows on their own timer, and a stopping worker waits for the one in flight",
    w.includes("clayHealthInFlight = clayHealthStep();") && w.includes("await clayHealthInFlight;") && w.includes("createClayHealth({ env, shouldStop: () => shuttingDown })"));
  check("the worker says it can do Clay searches (clay_search), with its Clay loop on a pool of its own",
    w.includes("CAPABILITIES.push(CLAY_SEARCH_CAPABILITY);") && CLAY_SEARCH_CAPABILITY === "clay_search" && w.includes("const clays = clayLoop();") &&
      w.includes("advanceOneClayRun({ pool: clayPool, env, log, shouldStop: () => shuttingDown })"));
  check("... and that its Clay loop works run 2's roles (clay_at_companies, which a run-2 Start requires), imported from the refusals' one name for it",
    w.includes("CAPABILITIES.push(CLAY_SEARCH_CAPABILITY);\nCAPABILITIES.push(CLAY_AT_COMPANIES_CAPABILITY);") && CLAY_AT_COMPANIES_CAPABILITY === "clay_at_companies" &&
      w.includes(`import { CLAY_ADD_CAPABILITY, CLAY_AT_COMPANIES_CAPABILITY, CLAY_COUNT_CAPABILITY, CLAY_SEARCH_CAPABILITY } from "./lib/clay/refusals.mjs";`));
  check("... and that it counts (clay_count, C10 step 3: a count's Start, Keep counting and Continue are refused until a heartbeat lists it), from the same one name",
    w.includes("CAPABILITIES.push(CLAY_AT_COMPANIES_CAPABILITY);\nCAPABILITIES.push(CLAY_COUNT_CAPABILITY);") && CLAY_COUNT_CAPABILITY === "clay_count" &&
      clayWorkerView({ online: true, capabilities: ["clay_count"] }).count === true && clayWorkerView({ online: true, capabilities: ["clay_search"] }).count === false);
  check("... and that it adds (clay_add, C10 step 5: an Add is refused until a heartbeat lists it), from the same one name",
    w.includes("CAPABILITIES.push(CLAY_COUNT_CAPABILITY);\nCAPABILITIES.push(CLAY_ADD_CAPABILITY);") && CLAY_ADD_CAPABILITY === "clay_add" &&
      clayWorkerView({ online: true, capabilities: ["clay_add"] }).add === true && clayWorkerView({ online: true, capabilities: ["clay_count"] }).add === false);
  check("a stopping worker waits for the Clay slice in flight before the pools close (issue 3)",
    w.indexOf("await clays;") > w.indexOf("while (inFlight > 0 && Date.now() < deadline)") && w.indexOf("await clays;") < w.indexOf("await clayPool.end()") &&
      w.indexOf("await clays;") < w.indexOf("await pool.end();"));
  check("a draining worker (ENRICH_ONCE) exits only once the Clay loop is idle and no Clay pull is due", w.includes("questionState.idle && clayState.idle &&") &&
    w.includes("!(await clayRunDue(clayPool))) break;"));
  const clayLoopSrc = /\nasync function clayLoop\(\) \{[\s\S]*?\n\}\n/.exec(w)?.[0] ?? "";
  const housekeepingSrc = /\nasync function housekeeping\(\) \{[\s\S]*?\n\}\n/.exec(w)?.[0] ?? "";
  check("run 2's companies are settled from the Clay loop, between slices, at most every 5 minutes and 500 a sweep, for every client, on the Clay pool (asks.mjs)",
    w.includes(`import { CLAY_ASKS_SETTLE_LIMIT, CLAY_ASKS_SETTLE_MS, settleClayAsks, settleLogLine } from "./lib/clay/asks.mjs";`) &&
      w.includes("const r = await settleClayAsks(clayPool, { limit: CLAY_ASKS_SETTLE_LIMIT });") && CLAY_ASKS_SETTLE_MS === 5 * 60_000 && CLAY_ASKS_SETTLE_LIMIT === 500 &&
      clayLoopSrc.includes("if (!shuttingDown && Date.now() - lastAsksSettle > CLAY_ASKS_SETTLE_MS) {\n      lastAsksSettle = Date.now();\n      await settleAsks();\n    }") &&
      clayLoopSrc.indexOf("await settleAsks();") > clayLoopSrc.indexOf("advanceOneClayRun({ pool: clayPool, env, log, shouldStop: () => shuttingDown })"),
    clayLoopSrc.slice(0, 400));
  check("... never in the 60-second block; a failure is logged and kept for the heartbeat (info.clay.loop.asks), the loop goes on; before 161 it says so once",
    housekeepingSrc.length > 0 && !/settle/i.test(housekeepingSrc) && w.includes("clayState.asks = { ...clayState.asks, last_error: String(e?.message ?? e).slice(0, 300) };") &&
      w.includes(`log("Clay run 2's companies are not settled: migration 161 is not applied");`) && w.includes("asks: { settled: 0, requeued: 0, last_look: null, last_error: null } };") &&
      w.includes("requeued: clayState.asks.requeued + r.requeued.length"));
  const lib = (f) => source(`scripts/lib/clay/${f}`);
  const CLAY_LIB = ["client.mjs", "quota.mjs", "demo.mjs", "refusals.mjs", "health.mjs", "fields.mjs", "query.mjs", "map.mjs", "labels.mjs", "runs.mjs", "start.mjs",
    "companies.mjs", "asks.mjs", "count.mjs"];
  check("scripts/lib/clay writes no console line; only clayFor (client.mjs) and the health reads (whether it is set) read CLAY_API_KEY",
    CLAY_LIB.every((f) => !/console\./.test(lib(f))) &&
      CLAY_LIB.filter((f) => f !== "client.mjs" && f !== "health.mjs").every((f) => !/env\.CLAY_API_KEY/.test(lib(f))) && lib("client.mjs").includes("env.CLAY_API_KEY"));
  const web = ["src/lib/clay/server.ts", "src/lib/clay/types.ts", "src/lib/clay/sheet.ts", "src/app/api/clay/search/setup/route.ts", "src/app/api/clay/search/runs/route.ts",
    "src/app/api/clay/search/runs/cancel/route.ts", "src/app/api/clay/search/pause/clear/route.ts", "src/components/clay/clay-search-sheet.tsx"];
  check("the web never reads a Clay key or asks Clay (every Clay call is the worker's)", web.every((f) => !/env\.CLAY_API_KEY|clayFor\(|createClay\(|api\.clay\.com/.test(source(f))));
  check("every new Clay route checks the caller's role itself", web.filter((f) => f.endsWith("route.ts")).every((f) => /await requireRole\("(manager|admin)"\)/.test(source(f))) &&
    /requireRole\("admin"\)/.test(source("src/app/api/clay/search/pause/clear/route.ts")));
  const support = source("scripts/fixtures/test-support.mjs");
  check("every test drops CLAY_API_KEY from its environment", /"CLAY_API_KEY",/.test(support));
}

// ── Q. The query builder and the record mapping (no database) ───────────────

const QGEO = {
  countryName: new Map([["US", "United States"], ["CA", "Canada"]]),
  stateName: new Map([["US|CA", "California"], ["US|WA", "Washington"], ["US|NV", "Nevada"], ["US|IL", "Illinois"], ["CA|ON", "Ontario"]]),
};
const qKeywords = keywordsFor(["made-up own term", "Another Own Term", "has \"quotes\""]);
/** A made-up client's companies settings, as linkedinSettingsFor answers them. */
function qEffective({ clay = undefined, include, exclude = [], keywords = qKeywords, blockers = [], notSearched = [] } = {}) {
  const lists = clay === undefined
    ? {
        titles: [], title_mode: "SMART", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 1, end: 200 }], employee_size_unknown: false,
        industries: ["facilities services", "janitorial service"], exclude_industries: ["legal", "real estate"], people_per_company: null,
        not_sent: [
          { field: "keywords_include", value: "office cleaning", why: "Clay's keywords to find are not carried over" },
          { field: "industries_exclude", value: "Courts of Law", why: "AI Ark has no industry of this name" },
          { field: "industries_include", value: "Not An Industry Anywhere", why: "AI Ark has no industry of this name" },
          { field: "job_functions", value: "Operations", why: "Clay's job functions are not carried over" },
        ],
        renamed: [{ field: "industries_include", from: "Janitorial Services", to: "janitorial service" }],
      }
    : clay;
  return {
    tag: "CLTEST_Q", kind: "companies", from: "row", row: lists ? { clay_filters: lists } : null,
    own: { include_locations: include ?? [], exclude_locations: exclude, unplaced: [], exclude_keywords: [] },
    search: { include: include ?? [{ country: "US", state: "CA", city: "San Diego" }, { country: "US", state: "CA", city: "La Mesa" }, { country: "US", state: "WA" }], exclude, notSearched, replaced: [] },
    keywords, blockers, versions: { own: "row:x", rules: "r" },
  };
}

function partQ() {
  section("Q1. Every value sent is one of Clay's (fields.mjs)");
  check("457 industries, 9 company sizes, 8 company types, the countries", CLAY_INDUSTRIES.length === 457 && CLAY_COMPANY_SIZES.length === 9 && CLAY_COMPANY_TYPES.length === 8 &&
    isClayCountry("United States") && isClayCountry("Canada") && !isClayCountry("US"));
  check("an AI Ark industry is Clay's name, with LinkedIn's other name of the same industry when Clay lists it",
    same(clayIndustriesFor("janitorial service"), ["Janitorial Services"]) && same(clayIndustriesFor("it services and it consulting"), ["IT Services and IT Consulting", "Information Technology and Services"]) &&
      same(clayIndustriesFor("real estate"), ["Real Estate"]) && same(clayIndustriesFor("legal"), []) && clayIndustry("FACILITIES SERVICES") === "Facilities Services" && clayIndustry("Food & Beverages") === "Food & Beverages");
  check("sizes: bands on Clay's bucket edges are buckets, others an employee range (unknown sizes left out, as AI Ark did)",
    same(sizeParts([{ start: 1, end: 200 }]), { buckets: ["1", "2-10", "11-50", "51-200"], ranges: [] }) &&
      same(sizeParts([{ start: 8, end: 6800 }]), { buckets: [], ranges: [{ start: 8, end: 6800 }] }) &&
      same(sizeParts([{ start: 201 }]), { buckets: ["201-500", "501-1,000", "1,001-5,000", "5,001-10,000", "10,001+"], ranges: [] }));
  check("a value with a double quote, a backslash or a control character is never put in a query; spaces and line breaks become one space",
    clayValue('a "b"') === null && clayValue("a\\b") === null && clayValue("a\u0007b") === null && clayValue("a\nb") === '"a b"' && clayValue("  plain  text ") === '"plain text"');

  section("Q2. Find Companies from LinkedIn (Clay): the query from the client's Clay lists");
  const p = companyQueryPlan({ effective: qEffective(), geo: QGEO, held: ["held-1.cltest.example", "held-2.cltest.example"] });
  const text = p.queries[0]?.text ?? "";
  check("one query, under the longest allowed, reading 'select from companies where'", p.queries.length === 1 && text.startsWith("select from companies\nwhere ") && text.length <= 8000 && p.blockers.length === 0,
    JSON.stringify({ n: p.queries.length, b: p.blockers }));
  check("the head office in the places: cities grouped by state, a whole state, one locations.any",
    text.includes(`locations.any(is_headquarters = true and (country_name = "United States" and ((state_or_province = "California" and city in ("San Diego", "La Mesa")) or state_or_province = "Washington")))`), text.slice(0, 400));
  const p2 = companyQueryPlan({ effective: qEffective({ exclude: [{ country: "US", state: "NV" }] }), geo: QGEO });
  check("the client's places left out: not locations.any(...) on the head office", p2.queries[0].text.includes(`not locations.any(is_headquarters = true and (country_name = "United States" and state_or_province = "Nevada"))`));
  check("industries to find in Clay's spelling, the renamed one under the client's Clay name, a not-sent Clay value added",
    text.includes(`industry in ("Facilities Services", "Janitorial Services")`) && !text.includes("Not An Industry Anywhere") &&
      p.notSent.some((n) => n.value === "Not An Industry Anywhere" && n.why === "not one of Clay's industries"));
  check("industries left out keep a company with none (is_null), a value Clay lacks is listed as not sent",
    text.includes(`(industry is_null or industry not_in ("Real Estate", "Courts of Law"))`) && p.notSent.some((n) => n.value === "legal"));
  check("sizes, company types (Government Agency, Self Employed) and Clay's keywords to find (with the industries)",
    text.includes(`company_size in ("1", "2-10", "11-50", "51-200")`) && text.includes(`(company_type is_null or company_type not_in ("Government Agency", "Self Employed"))`) &&
      text.includes(`description contains ("office cleaning")`));
  check("a people filter (job functions) is listed as not sent", p.notSent.some((n) => n.field === "job_functions" && /people filter/.test(n.why)));
  check("the excluded keywords: whole-word contains on the description, empty kept, condensed, a keyword with a quote not sent (still checked after)",
    /\(description is_null or not \(description contains \("Remote", /.test(text) && text.includes(`"made-up own term"`) && !text.includes("quotes") &&
      p.keywords.cannot.includes('has "quotes"') && p.keywords.union.includes('has "quotes"'));
  check("the held domains last: clay.exclude_company_identifiers with the client's newest", text.endsWith(`\n  and clay.exclude_company_identifiers(("held-1.cltest.example", "held-2.cltest.example"))`) && p.queries[0].held === 2);
  check("no limit and no count in the query (a pull reads to its size)", !/\blimit\b/.test(text) && !/count\(/.test(text));
  const std = companyQueryPlan({ effective: qEffective({ clay: null }), geo: QGEO });
  check("no Clay lists of its own: the standard lists (sizes 8 to 6,800, the standard industries left out), never the AI Ark tab's save",
    std.lists.from === "standard" && std.queries[0].text.includes("(estimated_employee_count >= 8 and estimated_employee_count <= 6800)") &&
      std.queries[0].text.includes(`"Janitorial Services"`) && clayListsOf({ row: { clay_filters: { industries: ["dental"] } } }).from === "clay");
  const none = companyQueryPlan({ effective: qEffective({ include: [] }), geo: QGEO });
  check("no places at all: blocked (it would reach companies everywhere), no query", none.queries.length === 0 && /no places Clay can be asked for/.test(none.blockers.join(" ")));
  const bad = companyQueryPlan({ effective: qEffective({ include: [{ country: "ZZ", state: "QQ" }, { country: "US", state: "XX" }, { country: "US", state: "IL", city: "Bad \"City\"" }, { country: "US", state: "IL", city: "Springfield" }] }), geo: QGEO });
  check("a place Clay can't be asked for is not sent, with why; the rest are", bad.queries[0].text.includes(`city in ("Springfield")`) &&
    bad.notSent.filter((n) => n.field === "places").length === 3, JSON.stringify(bad.notSent));
  const blocked = companyQueryPlan({ effective: qEffective({ blockers: ["A made-up blocker."] }), geo: QGEO });
  check("the resolver's blockers block the pull", blocked.queries.length === 0 && blocked.blockers.includes("A made-up blocker."));

  section("Q3. The longest query: what gives way (held domains first, then keywords; the filters never)");
  const many = Array.from({ length: 400 }, (_, i) => `held-${i}.cltest.example`);
  const roomy = companyQueryPlan({ effective: qEffective(), geo: QGEO, held: many, queryChars: 8000, excludeMax: 200 });
  check("held domains: only as many as fit, never over the most (exclude_max 200)", roomy.queries[0].held <= 200 && roomy.queries[0].chars <= 8000 && roomy.queries[0].held > 50,
    JSON.stringify({ held: roomy.queries[0].held, chars: roomy.queries[0].chars }));
  const tight = companyQueryPlan({ effective: qEffective(), geo: QGEO, held: many, queryChars: 2400, excludeMax: 200 });
  check("a shorter limit: the held domains give way first, then the keywords; every query under the limit",
    tight.queries.length === 1 && tight.queries[0].chars <= 2400 && tight.queries[0].held < roomy.queries[0].held && tight.queries[0].keywords <= roomy.queries[0].keywords,
    JSON.stringify(tight.queries.map((q) => [q.chars, q.keywords, q.held])));
  const tighter = companyQueryPlan({ effective: qEffective(), geo: QGEO, held: many, queryChars: 1500, excludeMax: 200 });
  check("... shorter still: no held domain fits, the keywords that do go in, the rest are checked after the pull (and said so)",
    tighter.queries[0].held === 0 && tighter.queries[0].keywords < roomy.queries[0].keywords && tighter.keywords.cut.length > 0 && tighter.queries[0].chars <= 1500 &&
      tighter.notes.some((n) => /did not fit/.test(n) && /checked after the pull/.test(n)), JSON.stringify(tighter.queries.map((q) => [q.chars, q.keywords, q.held])));
  check("... the keywords that went in are the union's first (the standard ones before the client's own)",
    same(tighter.keywords.inEveryQuery, keywordsToSend(qKeywords).ordered.slice(0, tighter.queries[0].keywords)) && notCovered(qKeywords.union, tighter.keywords.inEveryQuery).length === tighter.keywords.cut.length);
  const cities = Array.from({ length: 700 }, (_, i) => ({ country: "US", state: "IL", city: `Madeupville Number ${i}` }));
  const split = companyQueryPlan({ effective: qEffective({ include: cities }), geo: QGEO, queryChars: 8000 });
  check("filters too long with every place: the places are split into queries, each under the limit with room for keywords, every city in one of them",
    split.queries.length > 1 && split.queries.every((q) => q.chars <= 8000 && q.keywords > 0) &&
      split.queries.reduce((n, q) => n + (q.text.match(/"Madeupville Number \d+"/g) ?? []).length, 0) === 700 && split.notes.some((n) => /split into/.test(n)),
    JSON.stringify(split.queries.map((q) => q.chars)));
  const huge = companyQueryPlan({ effective: qEffective({ clay: { industries: Array.from({ length: 1 }, () => "facilities services"), exclude_industries: [], employee_bands: [],
    not_sent: Array.from({ length: 400 }, (_, i) => ({ field: "keywords_include", value: `made up keyword to find number ${i}`, why: "x" })) } }), geo: QGEO, queryChars: 2000 });
  check("one place's filters alone too long: blocked, with why, nothing asked", huge.queries.length === 0 && /are longer than Clay's longest query/.test(huge.blockers.join(" ")), huge.blockers.join(" ").slice(0, 300));
  const withHeldOnly = withHeld("select from companies", ["a.cltest.example"], { limit: 1000, max: 5 });
  check("withHeld on a query with no where makes the exclusion its where", withHeldOnly.text === `select from companies\nwhere clay.exclude_company_identifiers(("a.cltest.example"))` && withHeldOnly.held === 1);
  check("placeUnits: a whole state takes in its own cities (not sent twice)",
    same(placeUnits([{ country: "US", state: "CA", city: "San Diego" }, { country: "US", state: "CA" }], QGEO).units, [{ country: "United States", state: "California" }]));

  section("Q4. A Clay company record as a Companies row (map.mjs)");
  const rec = {
    clay_company_id: 880000001, name: "Made-up Facilities Co", size: "11-50 employees", type: "Privately Held", domain: "HTTPS://www.MadeUp-Co.cltest.example/about",
    country: "United States", industry: "Facilities Services", location: "Springfield, Illinois, United States", description: "A made-up company.\u0000",
    linkedin_url: "https://www.linkedin.example/company/made-up-co/", annual_revenue: null, total_funding_amount_range_usd: null,
  };
  const runId = "11111111-2222-4333-8444-555555555555";
  const inputs = clayCompanyInputs(rec, { runId, clientTag: "CLTEST_Q" });
  check("the inputs: name, the bare domain and its website, LinkedIn, industry, size, type, description, client tag",
    inputs.company === "Made-up Facilities Co" && inputs.domain === "madeup-co.cltest.example" && inputs.website === "https://madeup-co.cltest.example" &&
      inputs.linkedin === rec.linkedin_url && inputs.industry === "Facilities Services" && inputs.employees === "11-50 employees" && inputs.company_type === "Privately Held" &&
      inputs.description === "A made-up company." && inputs.client_tag === "CLTEST_Q", JSON.stringify(inputs));
  check("the head office from Clay's one location (city, state; the country dropped), the one office, hq_only, clay_id and clay_run",
    same(JSON.parse(inputs.offices), [{ street: "", city: "Springfield", state: "Illinois", country: "United States", postal_code: "", hq: true }]) && inputs.office_count === "1" &&
      inputs.hq_only === "true" && inputs.clay_id === "880000001" && inputs.clay_run === runId);
  check("every input is a Companies input key (COMPANY_INPUT_KEYS_V2 holds clay_id and clay_run)",
    Object.keys(inputs).every((k) => COMPANY_INPUT_KEYS_V2.includes(k)) && COMPANY_CLAY_INPUT_KEYS.every((k) => COMPANY_INPUT_KEYS_V2.includes(k)));
  check("the source label starts Find, never LinkedIn (a LinkedIn (AI Ark data) row is told apart by that)",
    inputs.source === CLAY_LABELS.companies && inputs.source.startsWith("Find") && !isLinkedinSource(inputs.source) && isClaySource(inputs.source) && !isClaySource("LinkedIn companies (AI Ark)"));
  check("a location of one part is read as the state; none, no office", headOfficeOf("Ontario", "Canada")?.state === "Ontario" && headOfficeOf("", null) === null &&
    !("offices" in clayCompanyInputs({ clay_company_id: 1, name: "X" }, { runId, clientTag: "T" })));
  check("LinkedIn keys: lower case, no scheme, no www., no trailing slash or query; anything else none",
    linkedinKey("HTTPS://WWW.LinkedIn.example/company/Made-Up/?x=1") === "linkedin.example/company/made-up" && linkedinKey("https://uk.linkedin.com/in/made-up-person-cltest/") === "linkedin.com/in/made-up-person-cltest" &&
      linkedinKey("https://example.com/company/x") === null && linkedinKey("") === null);
  check("a company's key: its domain, else its name", companyKey("www.A.cltest.example", "A") === "a.cltest.example" && companyKey(null, " Made  Up ") === "name:made up" && companyKey(null, "") === null);

  section("Q5. Find People from LinkedIn (Clay): the queries from the client's Clay lists for people");
  const tracks = {
    order: ["operations", "facility_office", "ceo"],
    operations: { phrases: ["operations"] }, facility_office: { phrases: ["facilities", "office manager"] }, ceo: { phrases: ["owner", "ceo"] },
  };
  const peopleLists = {
    titles: ["Facilities Manager", "Office Manager (General)", "Operations Director", "Owner", "Plant Engineer"], title_mode: "SMART",
    exclude_titles: ["intern", "student intern"], seniority: ["owner"], departments: ["Operations"], employee_bands: [{ start: 1, end: 200 }], employee_size_unknown: false,
    industries: ["facilities services"], exclude_industries: ["real estate"], people_per_company: 4,
    not_sent: [{ field: "seniority", value: "Board Member", why: "x" }, { field: "seniority", value: "Grand Poobah", why: "x" }, { field: "job_functions", value: "Operations", why: "x" }],
    renamed: [],
  };
  const pEff = (over = {}) => ({ ...qEffective({ clay: peopleLists, exclude: [{ country: "US", state: "NV" }], ...over }), kind: "people", tag: "CLTEST_QP" });
  const held = ["https://www.linkedin.example/in/held-a", "https://www.linkedin.example/in/held-b"];
  const pp = peopleQueryPlan({ effective: pEff(), geo: QGEO, tracks, held, peoplePerCompany: 13 });
  check("one query per role, in the order they are read (facility and office, operations, owner or CEO, the other titles)",
    pp.blockers.length === 0 && same(pp.queries.map((q) => q.role), ["facility_office", "operations", "ceo", "other"]) && pp.queries.every((q) => q.chars <= 8000) &&
      same(pp.sent.roles.map((r) => [r.role, r.titles]), [["facility_office", ["Facilities Manager", "Office Manager (General)"]], ["operations", ["Operations Director"]], ["ceo", ["Owner"]], ["other", ["Plant Engineer"]]]),
    JSON.stringify({ b: pp.blockers, roles: pp.queries.map((q) => q.role) }));
  const pt = pp.queries[0].text;
  check("the person's own place (location_country, location_state, location_city), the places left out under not",
    pt.startsWith(`select from people\nwhere (location_country = "United States" and ((location_state = "California" and location_city in ("San Diego", "La Mesa")) or location_state = "Washington"))`) &&
      pt.includes(`\n  and not (location_country = "United States" and location_state = "Nevada")`), pt.slice(0, 300));
  check("every condition about the job in one experiences.any(is_current = true ...): the role's titles matched by meaning, the titles left out, seniority",
    pt.includes(`experiences.any(\n    is_current = true\n    and job_title is_similar_to ("Facilities Manager", "Office Manager (General)")`) &&
      pt.includes(`and not (job_title contains ("intern"))`) && pt.includes(`and seniority in ("Owner", "Board Member")`), pt.slice(0, 900));
  check("the employer inside the block: sizes, industries in and out, company types, all with company.",
    pt.includes(`and company.company_size in ("1", "2-10", "11-50", "51-200")`) && pt.includes(`and company.industry in ("Facilities Services")`) &&
      pt.includes(`and (company.industry is_null or company.industry not_in ("Real Estate"))`) &&
      pt.includes(`and (company.company_type is_null or company.company_type not_in ("Government Agency", "Self Employed"))`));
  check("the excluded keywords on the employer's description and name (inside the block), the standard ones on the person's headline and about (outside)",
    /\n    and \(company\.description is_null or not \(company\.description contains \("Remote", /.test(pt) && /\n    and \(company_name is_null or not \(company_name contains \("Remote", /.test(pt) &&
      /\n  and \(headline is_null or not \(headline contains \("Remote", /.test(pt) && /\n  and \(about is_null or not \(about contains \("Remote", /.test(pt) &&
      /company_name contains \([^)]*"made-up own term"/.test(pt) && !/headline contains \([^)]*"made-up own term"/.test(pt), pt.slice(-1200));
  check("the held LinkedIn addresses last before the people a company: clay.exclude_people_identifiers, then limit N by clay_company_id (the client's Clay lists' N)",
    pt.endsWith(`\n  and clay.exclude_people_identifiers(("https://www.linkedin.example/in/held-a", "https://www.linkedin.example/in/held-b"))\nlimit 4 by clay_company_id`) &&
      pp.queries[0].held === 2 && pp.perCompany === 4 && pp.sent.perCompany === 4, pt.slice(-200));
  check("a seniority Clay doesn't have, departments and job functions are listed as not sent, with why",
    pp.notSent.some((n) => n.field === "seniority" && n.value === "Grand Poobah") && pp.notSent.some((n) => n.field === "departments" && /no department field/.test(n.why)) &&
      pp.notSent.some((n) => n.field === "job_functions" && /no job function field/.test(n.why)));
  check("claySeniority: AI Ark's codes and Clay's own names as Clay's levels, anything else none",
    claySeniority("c_suite") === "C-suite" && claySeniority("mid_level") === "Mid-level" && claySeniority("intern") === "Intern / In Training" && claySeniority("Board member") === "Board Member" &&
      claySeniority("C-suite") === "C-suite" && claySeniority("Grand Poobah") === null && claySeniority("") === null);
  const noLists = peopleQueryPlan({ effective: { ...pEff(), row: null }, geo: QGEO, tracks: null, peoplePerCompany: 9 });
  check("no Clay lists for people: the standard lists (whole-word titles), one query with every title when there are no tracks, the setting's people a company",
    noLists.lists.from === "standard" && noLists.queries.length >= 1 && noLists.queries.every((q) => q.role === "all") && noLists.sent.titleMode === "WORD" &&
      noLists.queries[0].text.includes("job_title contains (") && noLists.queries[0].text.endsWith("limit 9 by clay_company_id"),
    JSON.stringify({ from: noLists.lists.from, n: noLists.queries.length, b: noLists.blockers }));
  check("whole-word titles: Clay's (General) dropped, A (B) as A and B, a title holding a shorter one sent left out",
    same(wordTitles(["Office Manager (General)", "CHRO (Chief Human Resources Officer)", "Facilities", "Facilities Manager", "office manager"]), ["Office Manager", "CHRO", "Chief Human Resources Officer", "Facilities"]));
  const exact = peopleQueryPlan({ effective: pEff({ clay: { ...peopleLists, title_mode: "STRICT" } }), geo: QGEO, tracks: null });
  check("exact titles (STRICT) go as job_title in (...)", exact.queries[0].text.includes(`job_title in ("Facilities Manager", "Office Manager (General)", "Operations Director", "Owner", "Plant Engineer")`));
  const nothing = peopleQueryPlan({ effective: pEff({ clay: { ...peopleLists, titles: [], seniority: [], not_sent: [] } }), geo: QGEO, tracks });
  check("no titles and no seniority: blocked (it would reach everyone at the companies), no query", nothing.queries.length === 0 && /no job titles or seniority/.test(nothing.blockers.join(" ")));
  const nowhere = peopleQueryPlan({ effective: pEff({ include: [] }), geo: QGEO, tracks });
  check("no places: blocked (it would reach people everywhere)", nowhere.queries.length === 0 && /no places Clay can be asked for, so its search would reach people everywhere/.test(nowhere.blockers.join(" ")));
  const manyTitles = Array.from({ length: 150 }, (_, i) => `Made-up Facilities Role Number ${i}`);
  const manyCities = Array.from({ length: 300 }, (_, i) => ({ country: "US", state: "IL", city: `Madeupville Number ${i}` }));
  const big = peopleQueryPlan({ effective: pEff({ clay: { ...peopleLists, titles: manyTitles }, include: manyCities }), geo: QGEO, tracks, held: Array.from({ length: 300 }, (_, i) => `https://www.linkedin.example/in/h${i}`) });
  const titleHits = (t) => big.queries.filter((q) => q.text.includes(`"${t}"`)).length;
  const cityIn = (q) => (q.text.match(/"Madeupville Number \d+"/g) ?? []).length;
  check("titles and places too long together: the titles in smaller lists and the places in groups, every query under the limit, nothing blocked",
    big.blockers.length === 0 && big.queries.length > 1 && big.queries.length <= QUERIES_MAX && big.queries.every((q) => q.chars <= 8000) &&
      big.notes.some((n) => /split into/.test(n)), JSON.stringify({ b: big.blockers, n: big.queries.length, chars: big.queries.map((q) => q.chars).slice(0, 8) }));
  const titleLists = [...new Set(big.queries.map((q) => q.titles))];
  check("... every title asked with every place: each title's queries hold every city once",
    manyTitles.every((t) => big.queries.filter((q) => q.text.includes(`"${t}"`)).reduce((n, q) => n + cityIn(q), 0) === 300) && titleHits(manyTitles[0]) >= 1,
    JSON.stringify({ lists: titleLists, firstTitleIn: titleHits(manyTitles[0]) }));
  const longFilters = peopleQueryPlan({ effective: pEff({ clay: { ...peopleLists, exclude_titles: Array.from({ length: 600 }, (_, i) => `made-up excluded title number ${i}`) } }), geo: QGEO, tracks });
  check("the filters alone longer than the longest query with one title and one place: blocked, with why",
    longFilters.queries.length === 0 && /longer than Clay's longest query/.test(longFilters.blockers.join(" ")), longFilters.blockers.join(" ").slice(0, 200));
  const again = withHeld(pp.queries[0].base, ["https://www.linkedin.example/in/x"], { limit: 8000, max: 5, fn: PEOPLE_EXCLUDE_FN });
  check("withHeld puts a people query's identifiers before its limit N by clay_company_id", again.text.endsWith(`\n  and clay.exclude_people_identifiers(("https://www.linkedin.example/in/x"))\nlimit 4 by clay_company_id`) && again.held === 1);
  check("the plan's bases are what a Start's version reads (the held addresses aside)", typeof pp.basesHash === "string" && pp.basesHash.length === 16 &&
    peopleQueryPlan({ effective: pEff(), geo: QGEO, tracks, held: [] }).basesHash === pp.basesHash && peopleQueryPlan({ effective: pEff(), geo: QGEO, tracks: null, held }).basesHash !== pp.basesHash);
  check("placeUnits for people: a person's countries (location_country), with why for one Clay doesn't list",
    placeUnits([{ country: "US", state: "IL" }], QGEO, { person: true }).units.length === 1 && placeUnits([{ country: "ZZ" }], QGEO, { person: true }).notSent.length === 1);

  section("Q5a. New York City with its boroughs, Manhattan and The Bronx under all their names, companies and people (2026-12-19)");
  const NYQ = { ...QGEO, stateName: new Map([...QGEO.stateName, ["US|NY", "New York"]]) };
  const ny = (city) => ({ country: "US", state: "NY", ...(city ? { city } : {}) });
  const q = (names) => names.map((n) => `"${n}"`).join(", ");
  const NYC_NAMES = ["New York City", "New York", "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"];
  const nyIn = [ny("New York City"), ny("Buffalo")];
  const nyOut = [ny("Bronx")];
  const sentIn = ["New York City", "New York", "Manhattan", "Brooklyn", "Queens", "Staten Island"];
  const bothNote = `"New York City" also goes out as "New York", the way Clay often writes it, and with the places it covers: "Manhattan", "Brooklyn", "Queens" and "Staten Island". ` +
    `"The Bronx" also goes out as "Bronx", the way Clay often writes it. Each is one place of the client's, searched or left out under all of its names.`;
  const nyCo = companyQueryPlan({ effective: qEffective({ include: nyIn, exclude: nyOut }), geo: NYQ });
  const nyCoText = nyCo.queries[0]?.text ?? "";
  check("companies: New York City under its names and its boroughs' less an excluded Bronx's in the head office's city, Buffalo as written, the Bronx left out under both",
    nyCo.blockers.length === 0 && nyCo.queries.length === 1 &&
      nyCoText.includes(`locations.any(is_headquarters = true and (country_name = "United States" and (state_or_province = "New York" and city in (${q([...sentIn, "Buffalo"])}))))`) &&
      nyCoText.includes(`not locations.any(is_headquarters = true and (country_name = "United States" and (state_or_province = "New York" and city in ("The Bronx", "Bronx"))))`), nyCoText.slice(0, 700));
  check("  … the plan lists each place once, as its entry writes it, and a note says what else goes out",
    same(nyCo.sent.places, ["New York City, Buffalo (New York, United States)"]) && same(nyCo.sent.placesOut, ["Bronx (New York, United States)"]) && nyCo.notes.includes(bothNote),
    JSON.stringify(nyCo.notes));
  const nyPe = peopleQueryPlan({ effective: pEff({ include: nyIn, exclude: nyOut }), geo: NYQ, tracks, peoplePerCompany: 13 });
  check("people: the person's own city under the same names in every query, the excluded Bronx under both, the same note",
    nyPe.blockers.length === 0 && nyPe.queries.length > 0 && nyPe.queries.every((x) =>
      x.text.startsWith(`select from people\nwhere (location_country = "United States" and (location_state = "New York" and location_city in (${q([...sentIn, "Buffalo"])})))`) &&
        x.text.includes(`\n  and not (location_country = "United States" and (location_state = "New York" and location_city in ("The Bronx", "Bronx")))`)) &&
      same(nyPe.sent.places, nyCo.sent.places) && nyPe.notes.includes(bothNote), nyPe.queries[0]?.text.slice(0, 500));
  const written = companyQueryPlan({ effective: qEffective({ include: [ny("New York")] }), geo: NYQ });
  check("an entry written New York in NY is New York City: every name, listed as written, the note for it alone",
    (written.queries[0]?.text ?? "").includes(`(state_or_province = "New York" and city in (${q(NYC_NAMES)}))`) && same(written.sent.places, ["New York (New York, United States)"]) &&
      written.notes.includes(`"New York City" also goes out as "New York", the way Clay often writes it, and with the places it covers: "Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx" and "Staten Island". Each is one place of the client's, searched or left out under all of its names.`),
    JSON.stringify(written.notes));
  const manhattan = companyQueryPlan({ effective: qEffective({ include: [ny("Manhattan")] }), geo: NYQ });
  const noManhattan = companyQueryPlan({ effective: qEffective({ include: [ny("New York City")], exclude: [ny("Manhattan")] }), geo: NYQ });
  check(`Manhattan goes out also as "New York" (a "New York" person with no ZIP is Manhattan's); excluding it drops both names from an NYC entry`,
    (manhattan.queries[0]?.text ?? "").includes(`city in ("Manhattan", "New York")`) &&
      (noManhattan.queries[0]?.text ?? "").includes(`city in (${q(["New York City", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"])})`) &&
      (noManhattan.queries[0]?.text ?? "").includes(`not locations.any(is_headquarters = true and (country_name = "United States" and (state_or_province = "New York" and city in ("Manhattan", "New York"))))`),
    (noManhattan.queries[0]?.text ?? "").slice(0, 600));
  const covered = companyQueryPlan({ effective: qEffective({ include: [ny("Brooklyn"), ny("Buffalo")], exclude: [ny("New York City")] }), geo: NYQ });
  const coveredAll = companyQueryPlan({ effective: qEffective({ include: [ny("Brooklyn")], exclude: [ny("New York City")] }), geo: NYQ });
  check("a Brooklyn entry under an excluded NYC has no name left: not sent, with why; with nothing else to ask for, blocked",
    (covered.queries[0]?.text ?? "").includes(`(state_or_province = "New York" and city in ("Buffalo"))`) && !(covered.queries[0]?.text ?? "").includes(`city in ("Brooklyn"`) &&
      covered.notSent.some((n) => n.field === "places" && n.why === "inside a place left out" && n.value.includes("Brooklyn")) &&
      coveredAll.queries.length === 0 && coveredAll.blockers.some((b) => /has no places Clay can be asked for/.test(b)),
    JSON.stringify({ notSent: covered.notSent, blockers: coveredAll.blockers }));
  const state = companyQueryPlan({ effective: qEffective({ include: [ny(null)] }), geo: NYQ });
  const plainCity = companyQueryPlan({ effective: qEffective({ include: [ny("Buffalo"), { country: "US", state: "IL", city: "Springfield" }] }), geo: NYQ });
  check("the state New York and any other city as before, with no such note; a unit holds the names only for a city sent under others",
    (state.queries[0]?.text ?? "").includes(`(country_name = "United States" and state_or_province = "New York")`) && !(state.queries[0]?.text ?? "").includes("city in") &&
      (plainCity.queries[0]?.text ?? "").includes(`(state_or_province = "New York" and city in ("Buffalo"))`) &&
      ![state, plainCity].some((x) => x.notes.some((n) => n.includes("also goes out"))) &&
      same(placeUnits([ny("Buffalo")], NYQ).units, [{ country: "United States", state: "New York", cities: ["Buffalo"] }]) &&
      same(placeUnits([ny("New York City")], NYQ).units, [{
        country: "United States", state: "New York", cities: ["New York City"], spellings: { "New York City": NYC_NAMES },
        covers: { "New York City": ["Manhattan", "Brooklyn", "Queens", "The Bronx", "Bronx", "Staten Island"] },
      }]));
  const nyOdd = companyQueryPlan({ effective: qEffective({ include: [ny("New York City"), { country: "US", state: "XX", city: "New York City" }], exclude: [{ country: "ZZ", state: "NY", city: "Bronx" }] }), geo: NYQ });
  check("a place Clay can't be asked for is still not sent and listed with why, whatever its city; the rest go as above",
    same(nyOdd.notSent.filter((n) => n.field === "places" || n.field === "places_left_out").map((n) => [n.field, n.why]),
      [["places", "XX is not a state of United States the lead database knows"], ["places_left_out", "ZZ is not a supported country"]]) &&
      (nyOdd.queries[0]?.text ?? "").includes(`city in (${q(NYC_NAMES)})`), JSON.stringify(nyOdd.notSent));
  const nyLong = [...Array.from({ length: 350 }, (_, i) => ny(`Madeupville Number ${i}`)), ny("New York City"), ...Array.from({ length: 350 }, (_, i) => ny(`Madeupburg Number ${i}`))];
  const nySplit = companyQueryPlan({ effective: qEffective({ include: nyLong }), geo: NYQ, queryChars: 8000 });
  const cityLists = nySplit.queries.map((x) => (/[( ]city in \(([^()]*)\)/.exec(x.text)?.[1].match(/"[^"]*"/g) ?? []).map((v) => v.slice(1, -1)));
  const withNyc = cityLists.filter((l) => l.includes("New York City"));
  check("  … places split into queries by length, every name counted: each under the limit, every name once, New York City's 8 names in one query",
    nySplit.blockers.length === 0 && nySplit.queries.length > 1 && nySplit.queries.every((x) => x.chars <= 8000) && cityLists.flat().length === 708 &&
      new Set(cityLists.flat()).size === 708 && withNyc.length === 1 && NYC_NAMES.every((n) => withNyc[0].includes(n)),
    JSON.stringify({ n: nySplit.queries.length, chars: nySplit.queries.map((x) => x.chars), b: nySplit.blockers }));

  section("Q5b. Run 2, Find People from LinkedIn (Clay): at its companies: its parts from the people plan and the rules, and its queries (T3, as the pilot probe chose)");
  // The client's rules: its countries (US, Canada), its places (a city in California, Washington, the whole of Canada).
  const atTarget = (over = {}) => ({
    countries: ["US", "CA"], include_locations: [{ country: "US", state: "CA", city: "San Diego" }, { country: "US", state: "WA" }, { country: "CA" }], ...over,
  });
  // Run 1's longest query stays 8,000; run 2's numbers are their defaults (100 companies a query, 12,000 characters) unless a check says otherwise.
  const atSet = (at = {}, cs = {}) => ({
    clay_search: { query_chars: 8000, exclude_max: 200, ...cs, at_companies: { run_size: 200, recheck_days: 90, batch_ids: 100, query_chars: 12000, state_guard: true, ...at } },
  });
  const atTag = "CLTEST_QP";
  const atOf = (plan = pp, targeting = atTarget(), settings = atSet(), opts = {}) => atCompaniesParts(plan, targeting, QGEO, settings, { tag: atTag, effective: pEff(), ...opts });
  const parts = atOf();
  const atRows = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ row_id: 5000 + from + i, domain: `cltest-q${from + i}.example` }));
  const idsOf = (n, from = 1) => atRows(n, from).map((r) => r.row_id);
  // A query's company list (company.domain in, inside the job's block), how many held addresses it leaves out, and its form.
  const listIn = (text) => (/\bcompany\.domain in \(([^()]*)\)/.exec(text)?.[1].match(/"[^"]+"/g) ?? []).map((v) => v.slice(1, -1));
  const heldIn = (text) => /clay\.exclude_people_identifiers\(\(([^()]*)\)\)/.exec(text)?.[1].match(/"[^"]+"/g)?.length ?? 0;
  const t3Shape = (text) => !text.includes("filter_to_companies") && (text.match(/\bcompany\.domain in \(/g) ?? []).length === 1 &&
    text.indexOf("\n  and experiences.any(\n    is_current = true\n    and company.domain in (") > 0 && text.endsWith("\nlimit 1 by clay_company_id");
  const ROLES = ["facility_office", "operations", "ceo", "other"];
  check("the parts: run 1's roles and titles in its order, its title match, titles left out and seniority, Government Agency only, the top of its sizes, its standard keywords, one person a company; T3; run 2's own numbers",
    same(parts.roles.map((r) => [r.role, r.titles]), pp.sent.roles.map((r) => [r.role, r.titles])) && parts.titleMode === "SMART" && same(parts.excludeTitles, ["intern"]) &&
      same(parts.seniority, ["Owner", "Board Member"]) && same(parts.typesOut, ["Government Agency"]) && parts.sizeTop === 200 && parts.standard.length > 10 &&
      same(parts.standard, pp.keywords.standard) && parts.standard[0] === "Remote" && parts.perCompany === 1 && parts.queryChars === 12000 && parts.batchIds === 100 &&
      parts.excludeMax === 200 && parts.template === "T3" && AT_COMPANIES_TEMPLATE === "T3" && AT_COMPANIES_FIELD === "company.domain" && parts.blockers.length === 0 &&
      parts.notes.length >= 5 && parts.notes.some((n) => /matched back to the company asked about by its name/.test(n)),
    JSON.stringify({ ...parts, standard: parts.standard.length, notes: parts.notes.length }).slice(0, 600));
  check("run 2's longest query is its own (at_companies.query_chars: 12,000 unless set, 1,000 to 30,000), never run 1's 8,000; its companies a query 100 unless set, at most 500",
    atOf(pp, atTarget(), atSet({}, { query_chars: 100_000 })).queryChars === 12000 && atOf(pp, atTarget(), atSet({ query_chars: 20_000 })).queryChars === 20_000 &&
      atOf(pp, atTarget(), atSet({ query_chars: 30_001 })).queryChars === 12000 && atOf(pp, atTarget(), atSet({ query_chars: 999 })).queryChars === 12000 &&
      atOf(pp, atTarget(), atSet({ batch_ids: 500 })).batchIds === 500 && atOf(pp, atTarget(), atSet({ batch_ids: 501 })).batchIds === 100 &&
      atOf(pp, atTarget(), atSet({ batch_ids: 0 })).batchIds === 100 && atOf(pp, atTarget(), { clay_search: {} }).queryChars === 12000 &&
      atOf(pp, atTarget(), { clay_search: {} }).batchIds === 100);
  check("where its people live (check issue 7, a client of two countries): its rules' countries in Clay's names, the US kept to its own states (a city's place counts as its state), Canada whole",
    parts.countriesFrom === "targeting" && same(parts.countries, ["United States", "Canada"]) &&
      same(parts.places, [{ country: "United States", states: ["California", "Washington"] }, { country: "Canada", states: null }]) && parts.stateGuard === true, JSON.stringify(parts.places));

  const fiveAt = atCompaniesQueries({ parts, rows: atRows(5), held: ["https://www.linkedin.example/in/held-a"] });
  const qt = fiveAt.queries[0]?.text ?? "";
  const head = qt.slice(0, qt.indexOf("\n  and (headline"));
  check("one query a role, in run 1's order, each company once a role; each query T3: its company list inside the job's block, beside the role's titles, once; no company filter at the top level",
    fiveAt.blockers.length === 0 && same(fiveAt.queries.map((q) => q.role), ROLES) && same(fiveAt.asked, idsOf(5)) && fiveAt.waiting.length === 0 && fiveAt.queriesNeeded === 4 &&
      fiveAt.queries.every((q) => t3Shape(q.text) &&
        q.text.includes(`\n    and ${AT_COMPANIES_FIELD} in ("cltest-q1.example", "cltest-q2.example", "cltest-q3.example", "cltest-q4.example", "cltest-q5.example")\n    and job_title is_similar_to (`) &&
        same(listIn(q.text), atRows(5).map((r) => r.domain)) && same(q.rows, idsOf(5)) && same(q.domains, atRows(5).map((r) => r.domain)) && q.batch === 1),
    JSON.stringify({ b: fiveAt.blockers, roles: fiveAt.queries.map((q) => q.role) }));
  check("the state guard first, per country as run 1's places: the US and its own states, or the whole of Canada",
    qt.startsWith(`select from people\nwhere ((location_country = "United States" and location_state in ("California", "Washington")) or (location_country = "Canada"))\n  and experiences.any(\n`),
    qt.slice(0, 400));
  check("the role's block: the current job at a company asked about, its titles as run 1 matches them, titles left out, seniority, Government Agency only (Self Employed kept), the size cap keeping a company with no size",
    qt.includes(`\n  and experiences.any(\n    is_current = true\n    and company.domain in ("cltest-q1.example", "cltest-q2.example", "cltest-q3.example", "cltest-q4.example", "cltest-q5.example")\n` +
      `    and job_title is_similar_to ("Facilities Manager", "Office Manager (General)")\n    and not (job_title contains ("intern"))\n    and seniority in ("Owner", "Board Member")\n` +
      `    and (company.company_type is_null or company.company_type not_in ("Government Agency"))\n    and (company.company_size is_null or company.company_size in ("1", "2-10", "11-50", "51-200"))\n  )\n`) &&
      !qt.includes("Self Employed"), qt.slice(0, 900));
  check("nothing more about the employer or the place: no industry, description, company name, city or keyword to find",
    head.length > 0 && !/industry|description|company_name|location_city|city in|estimated_employee_count/.test(head), head);
  check("the standard keywords on the headline and about (as run 1 sends them), the held addresses, then one person a company",
    qt.includes(`\n  and (headline is_null or not (headline contains ("Remote", `) && qt.includes(`\n  and (about is_null or not (about contains ("Remote", `) &&
      qt.endsWith(`\n  and clay.exclude_people_identifiers(("https://www.linkedin.example/in/held-a"))\nlimit 1 by clay_company_id`) &&
      fiveAt.queries.every((q) => q.held === 1 && q.keywords === parts.standard.length && q.base === q.text.replace(`\n  and clay.exclude_people_identifiers(("https://www.linkedin.example/in/held-a"))`, "")),
    qt.slice(-300));
  check("each query tagged: its role, its batch, its rows and domains, its base (no held address), its length, its titles and where its people live",
    fiveAt.queries.every((q) => q.chars === q.text.length && q.titles === parts.roles.find((r) => r.role === q.role).titles.length && same(q.places, ["California, Washington (United States)", "Canada"]) &&
      q.base.length < q.text.length && listIn(q.base).length === 5));

  // Where the people live.
  const fromPlaces = atOf(pp, atTarget({ countries: [] }));
  const noCountry = atOf(pp, { countries: [], include_locations: [] });
  const noCountryQ = atCompaniesQueries({ parts: noCountry, rows: atRows(3) });
  check("countries: its rules' countries; none there, its places' countries; neither, run 2 is blocked in words and asks nothing",
    fromPlaces.countriesFrom === "places" && same(fromPlaces.countries, ["United States", "Canada"]) && fromPlaces.blockers.length === 0 &&
      /rules name no country Clay can be asked for/.test(noCountry.blockers.join(" ")) && noCountryQ.queries.length === 0 &&
      same(noCountryQ.blockers, noCountry.blockers) && same(noCountryQ.waiting, idsOf(3)), JSON.stringify({ f: fromPlaces.countries, b: noCountry.blockers }));
  const oddCountries = atOf(pp, atTarget({ countries: ["US", "ZZ", "CA"], include_locations: [{ country: "US", state: "WA" }, { country: "US", state: "QQ" }] }));
  check("a country Clay can't be asked for, a state the lead database doesn't know, and a country none of its places is in: not sent, each with why",
    same(oddCountries.places, [{ country: "United States", states: ["Washington"] }]) &&
      oddCountries.notSent.some((n) => n.field === "countries" && n.value === "ZZ" && /not a supported country/.test(n.why)) &&
      oddCountries.notSent.some((n) => n.field === "places" && /QQ is not a state of United States/.test(n.why)) &&
      oddCountries.notSent.some((n) => n.field === "countries" && n.value === "Canada" && /none of CLTEST_QP's places is in Canada/.test(n.why)), JSON.stringify(oddCountries.notSent));
  const usOnly = atCompaniesQueries({ parts: atOf(pp, atTarget({ countries: ["US"] })), rows: atRows(2) }).queries[0].text;
  const wholeQ = atCompaniesQueries({ parts: atOf(pp, atTarget({ include_locations: [{ country: "US" }, { country: "US", state: "WA" }, { country: "CA" }] })), rows: atRows(2) }).queries[0].text;
  const guardOff = atOf(pp, atTarget(), atSet({ state_guard: false }));
  check("one country: location_state in its own states (full names); a country its places hold whole: no location_state; the state guard off: every state",
    usOnly.includes(`\nwhere (location_country = "United States" and location_state in ("California", "Washington"))\n  and experiences.any(\n`) &&
      wholeQ.includes(`\nwhere location_country in ("United States", "Canada")\n  and experiences.any(\n`) && !wholeQ.includes("location_state") &&
      same(guardOff.places, [{ country: "United States", states: null }, { country: "Canada", states: null }]) && guardOff.notes.some((n) => /state guard is off/.test(n)),
    JSON.stringify({ us: usOnly.slice(0, 260), whole: wholeQ.slice(0, 260) }));
  const nowhereParts = atOf(nowhere, { countries: ["US"], include_locations: [] }, atSet(), { effective: pEff({ include: [] }) });
  const nowhereQ = atCompaniesQueries({ parts: nowhereParts, rows: atRows(3) });
  check("a client with no places (run 1 blocked: it would reach people everywhere): run 2 still runs, its people anywhere in its rules' countries",
    nowhere.blockers.length > 0 && nowhereParts.blockers.length === 0 && nowhereQ.queries.length === 4 &&
      nowhereQ.queries[0].text.includes(`\nwhere location_country = "United States"\n  and experiences.any(\n`) && !nowhereQ.queries[0].text.includes("location_state"),
    JSON.stringify(nowhereParts.blockers));

  // The size cap (check issue 7): Clay's size buckets, the client's top, never its lower end.
  const capOf = (bands) => {
    const sized = atOf({ ...pp, lists: { ...pp.lists, value: { ...pp.lists.value, employee_bands: bands } } });
    return { top: sized.sizeTop, text: atCompaniesQueries({ parts: sized, rows: atRows(2) }).queries[0].text };
  };
  const edge = capOf([{ start: 51, end: 200 }]);
  const inside = capOf([{ start: 8, end: 6800 }]);
  const gaps = capOf([{ start: 1, end: 10 }, { start: 201, end: 500 }]);
  const open = capOf([{ start: 201 }]);
  check("the size cap: a top on a bucket's edge is Clay's buckets from 1 (never the client's lower end), a company with no size kept",
    edge.top === 200 && edge.text.includes(`\n    and (company.company_size is_null or company.company_size in ("1", "2-10", "11-50", "51-200"))\n  )`) &&
      gaps.text.includes(`and (company.company_size is_null or company.company_size in ("1", "2-10", "11-50", "51-200", "201-500"))\n`), JSON.stringify({ edge: edge.top, gaps: gaps.top }));
  check("... a top inside a bucket: the buckets under it whole, that bucket by its employee count only where Clay has one; never the count alone",
    inside.top === 6800 &&
      inside.text.includes(`(company.company_size is_null or company.company_size in ("1", "2-10", "11-50", "51-200", "201-500", "501-1,000", "1,001-5,000") or ` +
        `(company.company_size = "5,001-10,000" and (company.estimated_employee_count is_null or company.estimated_employee_count <= 6800)))`) &&
      [edge, inside, gaps].every((x) => !/company_size is_null or company\.estimated_employee_count/.test(x.text)), inside.text.slice(0, 900));
  check("... no upper end, or no sizes: no size condition at all; the top is the largest band's end",
    open.top === null && !open.text.includes("company_size") && sizeTopOf([]) === null && sizeTopOf([{ start: 1, end: 50 }, { start: 51, end: 200 }]) === 200 &&
      sizeTopOf([{ start: 8, end: 6800 }, { start: 7000 }]) === null);

  // Batches.
  const manyAt = atCompaniesQueries({ parts, rows: atRows(450) });
  const roleRows = (res, role) => res.queries.filter((q) => q.role === role).flatMap((q) => q.rows);
  check("450 companies: each role's batches hold every company once, in order, numbered from 1; the roles in run 1's order",
    manyAt.blockers.length === 0 && ROLES.every((r) => same(roleRows(manyAt, r), idsOf(450))) && same([...new Set(manyAt.queries.map((q) => q.role))], ROLES) &&
      ROLES.every((r) => manyAt.queries.filter((q) => q.role === r).every((q, i) => q.batch === i + 1)) && manyAt.queries.length === manyAt.queriesNeeded,
    JSON.stringify(manyAt.queries.map((q) => [q.role, q.batch, q.rows.length])));
  check("every query at most run 2's longest (12,000 characters) and 100 companies (the probe: more companies a query left more people at none of them), its list all of its rows; the list kept to 60% of the room",
    manyAt.queries.length === 20 && manyAt.queries.every((q) => q.chars <= 12000 && q.rows.length <= 100 && same(listIn(q.text), q.domains)) &&
      manyAt.queries.filter((q) => q.rows.length === 100).length === 16 && manyAt.share === 0.6,
    JSON.stringify(manyAt.queries.map((q) => [q.chars, q.rows.length])));
  const seven = atCompaniesQueries({ parts: atOf(pp, atTarget(), atSet({ batch_ids: 7 })), rows: atRows(30) });
  check("batch_ids from the setting (7): no query holds more than 7 companies, every company still asked once a role",
    seven.queries.length === 20 && seven.queries.every((q) => q.rows.length <= 7) && ROLES.every((r) => same(roleRows(seven, r), idsOf(30))), String(seven.queries.length));
  // Clay's 1,000 inline identifiers: 500 companies (the setting's most) and held addresses, run 2's longest query at its most (30,000).
  const wideParts = atOf({ ...pp, keywords: { ...pp.keywords, standard: ["Remote"] } }, atTarget(), atSet({ batch_ids: 500, query_chars: 30_000 }, { exclude_max: 1000 }));
  const wideAt = atCompaniesQueries({
    parts: wideParts, rows: Array.from({ length: 500 }, (_, i) => ({ row_id: 9001 + i, domain: `w${i}.example` })),
    held: Array.from({ length: 900 }, (_, i) => `https://www.linkedin.example/in/w${i}`),
  });
  check("Clay's 1,000 inline identifiers a query (the probe: 1,001 refused): 500 companies, and held addresses only up to the rest (500), whatever exclude_max (1,000) allows",
    wideAt.queries.length === 4 && wideAt.queries.every((q) => q.rows.length === 500 && q.held === 500 && listIn(q.text).length + heldIn(q.text) === AT_INLINE_IDS_MAX && q.chars <= 30_000),
    JSON.stringify(wideAt.queries.map((q) => [q.rows.length, q.held, q.chars])));

  // What gives way: the held addresses, then the keywords, never the companies.
  const heldMany = Array.from({ length: 300 }, (_, i) => `https://www.linkedin.example/in/cltest-held-${i}`);
  const roomyAt = atCompaniesQueries({ parts, rows: atRows(10), held: heldMany });
  const midAt = atCompaniesQueries({ parts, rows: atRows(10), held: heldMany, queryChars: 4500 });
  const tightAt = atCompaniesQueries({ parts, rows: atRows(10), held: heldMany, queryChars: 3000 });
  const shapes = (res) => res.queries.map((q) => [q.chars, q.keywords, q.held, q.rows.length]);
  const allTen = (res) => res.queries.length === 4 && res.queries.every((q) => same(listIn(q.text), atRows(10).map((r) => r.domain)));
  check("held addresses: as many as fit in run 2's 12,000 characters (past run 1's 8,000), never over exclude_max (200)",
    allTen(roomyAt) && roomyAt.queries.every((q) => q.held > 50 && q.held <= 200 && q.chars > 8000 && q.chars <= 12000), JSON.stringify(shapes(roomyAt)));
  check("a shorter longest query: the held addresses give way first, every keyword still in, every company still in",
    allTen(midAt) && midAt.queries.every((q, i) => q.held < roomyAt.queries[i].held && q.held > 0 && q.keywords === parts.standard.length && q.chars <= 4500), JSON.stringify(shapes(midAt)));
  check("... shorter still: no held address, fewer keywords (said so; all are checked after the pull), every company still in",
    allTen(tightAt) && tightAt.queries.every((q) => q.held === 0 && q.keywords < parts.standard.length && q.keywords > 0 && q.chars <= 3000) &&
      tightAt.notes.some((n) => /standard keywords did not fit beside the companies/.test(n) && /checked after the pull/.test(n)), JSON.stringify(shapes(tightAt)));

  // The regression: a role too long for even one company blocks, and no query ever lacks the company list.
  const longRole = atOf({ ...pp, sent: { ...pp.sent, roles: [...pp.sent.roles.slice(0, 3), { role: "other", label: "other titles",
    titles: Array.from({ length: 400 }, (_, i) => `Made-up Very Long Role Title Number ${i}`) }] } });
  const longQ = atCompaniesQueries({ parts: longRole, rows: atRows(3) });
  check("a role whose block is longer than the longest query with even one company: run 2 blocked, in words naming the role, and no query made",
    longQ.queries.length === 0 && longQ.blockers.length === 1 &&
      /The filters alone for the role "other titles" are longer than run 2's longest query \(12,000 characters\) with even one company/.test(longQ.blockers[0]) &&
      same(longQ.waiting, idsOf(3)), longQ.blockers.join(" ").slice(0, 300));
  const b0 = fiveAt.queries[0].base;
  const unchanged = withHeld(b0, ["https://www.linkedin.example/in/x"], { limit: b0.length, max: 5, fn: PEOPLE_EXCLUDE_FN });
  const everyQuery = [fiveAt, manyAt, seven, wideAt, roomyAt, midAt, tightAt, nowhereQ].flatMap((x) => x.queries);
  check("... why withHeld never packs the companies: given no room it hands the query back unchanged; every run-2 query is T3, holds its company list, and at most 1,000 inline identifiers",
    unchanged.text === b0 && unchanged.held === 0 && everyQuery.length > 50 &&
      everyQuery.every((q) => t3Shape(q.text) && listIn(q.text).length >= 1 && same(listIn(q.base), q.domains) && listIn(q.text).length + heldIn(q.text) <= AT_INLINE_IDS_MAX));

  // The queries left, the size.
  const fit = atCompaniesQueries({ parts, rows: atRows(450), queriesLeft: 6 });
  check("6 queries left for 4 roles: the most companies whose batches for every role fit (one a role: 100, a batch's most), the rest wait, said so",
    fit.queries.length === 4 && fit.queriesNeeded === 4 && fit.asked.length === 100 && fit.waiting.length === 350 && fit.share === 0.6 &&
      fit.notes.some((n) => /350 companies wait for the next pull/.test(n)) && fit.queries.every((q) => q.rows.length === 100 && q.chars <= 12000),
    JSON.stringify({ q: fit.queries.length, need: fit.queriesNeeded, asked: fit.asked.length, share: fit.share, notes: fit.notes }));
  const fit200 = atCompaniesQueries({ parts, rows: atRows(450), queriesLeft: 6, batchIds: 200, queryChars: 8000 });
  check("... given 200 a query and 8,000 characters: the list grown to 80% of the room to hold 200, said so",
    fit200.queries.length === 4 && fit200.queriesNeeded <= 6 && fit200.asked.length === 200 && fit200.waiting.length === 250 && fit200.share === 0.8 &&
      fit200.notes.some((n) => /250 companies wait for the next pull/.test(n)) && fit200.notes.some((n) => /take up to 80% of each query's room/.test(n)) &&
      fit200.queries.every((q) => q.rows.length === 200 && q.chars <= 8000),
    JSON.stringify({ q: fit200.queries.length, need: fit200.queriesNeeded, asked: fit200.asked.length, share: fit200.share, notes: fit200.notes }));
  const fromOps = atCompaniesQueries({ parts, role: "operations", rows: atRows(450), queriesLeft: 6 });
  check("... given a role (operations): its queries only, the room counting it and the roles after it (3), so two batches each fit",
    fromOps.queries.every((q) => q.role === "operations") && fromOps.queries.length === 2 && fromOps.queriesNeeded === 6 && fromOps.asked.length === 200,
    JSON.stringify({ q: fromOps.queries.map((q) => [q.role, q.rows.length]), need: fromOps.queriesNeeded }));
  const noRoom = atCompaniesQueries({ parts, rows: atRows(10), queriesLeft: 3 });
  check("fewer queries left than roles to ask: blocked in words, nothing asked", noRoom.queries.length === 0 && /no room for run 2's queries/.test(noRoom.blockers.join(" ")) &&
    same(noRoom.waiting, idsOf(10)), JSON.stringify(noRoom.blockers));
  const sized = atCompaniesQueries({ parts, rows: atRows(30), size: 12 });
  check("the size (12): at most 12 companies asked, the rest past it wait for the next pull, said so",
    same(sized.asked, idsOf(12)) && same(sized.waiting, idsOf(18, 13)) && sized.notes.some((n) => /18 more companies are past the pull's size \(12\)/.test(n)));

  // Rows: registrable domains and the shared-domain rule; resuming; no T1; the blockers.
  const oddRows = atCompaniesQueries({ parts, rows: [
    { row_id: 0, domain: "cltest-a.example" }, { row_id: 7, domain: "https://www.cltest-b.example/" }, { row_id: 8, domain: " WWW.Cltest-C.Example " },
    { row_id: 9, domain: "us.cltest-d.example" }, { row_id: 10, domain: "cltest-d.example" }, { row_id: 11, domain: "cltest-e.example" }, { row_id: 12, domain: "cltest-e.example" },
    { row_id: 8, domain: "cltest-f.example" }, { row_id: 13, domain: "shop.cltest-g.example" }, { row_id: 14, domain: "acme.wixsite.com" }, { row_id: 15, domain: "maps.yelp.com" },
    { row_id: 16, domain: "10.0.0.1" }, { row_id: 17, domain: "jane.about.me" },
  ] });
  const sharedWhy = "its registrable domain is another company's given too (a parent, a franchise or a portal: the shared-domain rule)";
  check("each company sent by its registrable domain, in lower case (Clay found nobody at a subdomain host): www.cltest-c and shop.cltest-g asked as cltest-c and cltest-g, said so",
    same(oddRows.asked, [8, 13]) && same(oddRows.queries[0].domains, ["cltest-c.example", "cltest-g.example"]) &&
      same(listIn(oddRows.queries[0].text), ["cltest-c.example", "cltest-g.example"]) && oddRows.notes.some((n) => /^2 companies are asked about by their registrable domain/.test(n)),
    JSON.stringify({ asked: oddRows.asked, notes: oddRows.notes }));
  check("... the shared-domain rule kept: two rows of one registrable domain (a host and its subdomain, or one host twice) both left out; a row that is not one, a web address that is not a bare domain, " +
    "a row listed twice, a website builder's, a directory's or a link page's host (its subdomains too) and an IP: left out, each with why and the address given",
    same(oddRows.left.map((x) => [x.row_id, x.domain, x.why]), [
      [0, "cltest-a.example", "not a Companies row"], [7, "https://www.cltest-b.example/", "not a domain Clay's company filter can take"],
      [9, "us.cltest-d.example", sharedWhy], [10, "cltest-d.example", sharedWhy], [11, "cltest-e.example", sharedWhy], [12, "cltest-e.example", sharedWhy],
      [8, "cltest-f.example", "listed twice"], [14, "acme.wixsite.com", "a website builder's host, not the company's own domain"],
      [15, "maps.yelp.com", "a directory or listing site's host, not the company's own domain"], [16, "10.0.0.1", "an IP address, not a domain"],
      [17, "jane.about.me", "a link page or short link, not the company's own domain"],
    ]), JSON.stringify(oddRows.left));
  const resumeRows = [{ row_id: 11, domain: "cltest-r1.example", roles_done: ["facility_office"] }, { row_id: 12, domain: "cltest-r2.example", role: "ceo", roles_done: ["facility_office", "operations"] },
    { row_id: 13, domain: "cltest-r3.example" }, { row_id: 14, domain: "cltest-r4.example", roles_done: ROLES }];
  const resumed = atCompaniesQueries({ parts, rows: resumeRows });
  check("the plan's estimate: a resuming company from its next role on (its own, else the first its round lacks), a new one from the first, one whose round asked every role left out",
    same(roleRows(resumed, "facility_office"), [13]) && same(roleRows(resumed, "operations"), [11, 13]) && same(roleRows(resumed, "ceo"), [11, 12, 13]) &&
      same(roleRows(resumed, "other"), [11, 12, 13]) && same(resumed.left.map((x) => [x.row_id, x.why]), [[14, "its round has asked every role already"]]) && resumed.queriesNeeded === 4,
    JSON.stringify(resumed.queries.map((q) => [q.role, q.rows])));
  const atOps = atCompaniesQueries({ parts, role: "operations", rows: [{ row_id: 11, domain: "cltest-r1.example", roles_done: ["facility_office", "operations"] },
    { row_id: 12, domain: "cltest-r2.example", roles_done: ["facility_office"] }, { row_id: 13, domain: "cltest-r3.example" }] });
  check("given a role: a company whose round asked it already is left out, with why; a role the client no longer has: blocked in words",
    same(atOps.asked, [12, 13]) && same(atOps.left.map((x) => [x.row_id, x.why]), [[11, `its round has asked the role "operations" already`]]) &&
      /Run 2 has no role "regional" now/.test(atCompaniesQueries({ parts, role: "regional", rows: atRows(2) }).blockers.join(" ")), JSON.stringify(atOps.left));
  const askedT1 = atOf(pp, atTarget(), atSet(), { template: "T1" });
  check("no T1 any more (the probe: 14 of the 29 people T1 found held the title at no company asked about): T3 whatever the parts say",
    askedT1.template === "T3" && t3Shape(atCompaniesQueries({ parts: askedT1, rows: atRows(3) }).queries[0].text) &&
      t3Shape(atCompaniesQueries({ parts: { ...parts, template: "T1" }, rows: atRows(3) }).queries[0].text));
  const noTitles = atOf({ ...pp, sent: { ...pp.sent, roles: [], seniority: [] } });
  const seniorityOnly = atOf({ ...pp, sent: { ...pp.sent, roles: [] } });
  const seniorityQ = atCompaniesQueries({ parts: seniorityOnly, rows: atRows(2) });
  const noStarter = atOf(pp, atTarget(), atSet(), { effective: { ...pEff(), row: null, starter: { loaded: false, items: 0 } } });
  check("blocked in words: no titles and no seniority (it would reach everyone at its companies); no row of its own while the starter keywords are not loaded; seniority alone is asked",
    /no job titles or seniority Clay can be asked for, so run 2 would reach everyone/.test(noTitles.blockers.join(" ")) &&
      /starter keyword list is not loaded yet, so run 2 would leave out nothing/.test(noStarter.blockers.join(" ")) && seniorityOnly.blockers.length === 0 &&
      same(seniorityQ.queries.map((q) => q.role), ["all"]) && !seniorityQ.queries[0].text.includes("job_title is_similar_to") && seniorityQ.queries[0].text.includes(`seniority in ("Owner", "Board Member")`) &&
      t3Shape(seniorityQ.queries[0].text),
    JSON.stringify({ a: noTitles.blockers, b: noStarter.blockers }));
  const packed = packCompanies(['"a1.example"', '"a2.example"', '"a3.example"', `"${"x".repeat(60)}.example"`, '"a5.example"', `"${"y".repeat(130)}.example"`],
    { fixed: 100, cap: 30, limit: 200, batchIds: 2 });
  check("packCompanies: at most batch_ids a batch and the cap's characters; a domain longer than the cap alone in its batch; one too long for the query never in one",
    same(packed, { batchOf: [0, 0, 1, 2, 3, -1], batches: 4, tooLong: [5] }), JSON.stringify(packed));
  const link = { id: "11111111-2222-4333-8444-555555555557", step: "people_linkedin" };
  const rf = atCompaniesRunFilters({ effective: pEff(), plan: pp, parts, version: "v-cltest", link, tracks, recheckDays: 90, queries: fiveAt.queries });
  check("a run-2 pull's filters keep what a people pull keeps (check issue 7): the whole keyword union rule_match reads after the pull, where the lists came from, the version, the client run",
    same(rf.keywords.union, pp.keywords.union) && rf.keywords.union.includes("made-up own term") && rf.keywords.in_every_query === parts.standard.length && rf.lists_from === "clay" &&
      rf.lists_version === pp.lists.version && rf.places_from === "row" && rf.version === "v-cltest" && same(rf.client_run, link) && rf.tracks === tracks,
    JSON.stringify({ ...rf, parts: undefined, sent: undefined, not_sent: undefined, notes: undefined, keywords: { ...rf.keywords, union: rf.keywords.union.length } }));
  check("... then run 2's own: the phase, its parts, one person a company, the days before a company is asked again, its companies a query (100) and longest query (12,000), its countries and states, T3",
    rf.phase === "at_companies" && same(rf.parts, parts) && rf.people_per_company === 1 && rf.recheck_days === 90 && rf.batch_ids === 100 && rf.query_chars === 12000 &&
      same(rf.countries, ["United States", "Canada"]) && same(rf.states, ["California", "Washington"]) && rf.sent.template === "T3" && same(rf.sent.typesOut, ["Government Agency"]) &&
      atCompaniesRunFilters({ effective: pEff(), plan: pp, parts, version: "v", recheckDays: 400 }).recheck_days === 90);

  section("Q6. A Clay person as a People row: the source object (P#1), the inputs, their company row");
  const person = {
    clay_profile_id: 770000001, name: "Avery Abbott", first_name: "Avery", last_name: "Abbott", linkedin_url: "https://www.linkedin.example/in/avery-abbott-cltest/",
    location: { name: "Springfield, Illinois, United States", city: "Springfield", state_or_province: "Illinois" },
    matched_experiences: [
      { company: "Old Employer", title: "Intern", location: "Peoria, Illinois", start_date: "2015-01", end_date: "2016-01", company_domain: "old.cltest.example", is_current: false },
      { company: "Made-up Facilities Co", title: "Facilities Manager", location: "Peoria, Illinois, United States", start_date: "2020-01", end_date: null, company_domain: "HTTPS://www.MadeUp-Fac.cltest.example/", is_current: true },
    ],
  };
  const so = personSourceObject(person);
  check("P#1 from the current matched job: name, last name, title and company, the LinkedIn address, the place and the bare domain",
    same(so, { name: "Avery Abbott", last_name: "Abbott", latest_experience_title: "Facilities Manager", latest_experience_company: "Made-up Facilities Co",
      url: "https://www.linkedin.example/in/avery-abbott-cltest/", location_name: "Springfield, Illinois, United States", domain: "madeup-fac.cltest.example" }), JSON.stringify(so));
  check("... the same fields sourceObject() gives an AI Ark person, so the originals read it the same way", same(Object.keys(so).sort(), Object.keys(sourceObject({})).sort()));
  check("the current job: the one Clay marks current, else one with no end date, else the first; none for no match",
    currentJob(person)?.title === "Facilities Manager" && currentJob({ matched_experiences: [{ title: "A", end_date: "2019-01" }, { title: "B" }] })?.title === "B" &&
      currentJob({ matched_experiences: [{ title: "A", end_date: "2019-01" }] })?.title === "A" && currentJob({}) === null);
  check("the person's place: Clay's city and state, the country from location.name's last part (when Clay lists it as one)",
    same(personPlaceOf(person), { city: "Springfield", state: "Illinois", country: "United States", name: "Springfield, Illinois, United States" }) &&
      personPlaceOf({ location: { name: "Toronto, Ontario, Canada" } }).state === "Ontario" && personPlaceOf({ location: { name: "Springfield, Illinois" } }).country === "");
  const pRunId = "11111111-2222-4333-8444-555555555556";
  const pin = clayPersonInputs(person, { runId: pRunId, clientTag: "CLTEST_QP", track: "facility_office", rank: 0 });
  check("the People row's inputs: P#1 as an object, found_by clay, stage found, the person's own place written, the company website, the Clay id and pull, the track",
    same(pin.find_people_from_linkedin_company_url, so) && pin.found_by === CLAY_FOUND_BY && pin.stage === "found" && pin.written_city === "Springfield" && pin.written_state === "Illinois" &&
      pin.person_country === "United States" && pin.company_website === "https://madeup-fac.cltest.example" && pin.person_clay_id === "770000001" && pin.clay_run === pRunId &&
      pin.track === "facility_office" && pin.rank === "0" && pin.person_first_name === "Avery" && pin.person_last_name === "Abbott" && pin.source === CLAY_LABELS.people && pin.client_tag === "CLTEST_QP",
    JSON.stringify(pin));
  check("... every one a People input (PEOPLE_INPUTS holds person_clay_id and clay_run; the engine adds company_row); found_by clay is a People finder",
    Object.keys(pin).every((k) => PEOPLE_INPUT_KEYS.includes(k)) && ["person_clay_id", "clay_run", "company_row"].every((k) => PEOPLE_INPUT_KEYS.includes(k)) &&
      PEOPLE_FOUND_BY.includes("clay") && PEOPLE_INPUTS.find((c) => c.key === "find_people_from_linkedin_company_url")?.from === "P#1");
  const coIn = personCompanyInputs(person, { runId: pRunId, clientTag: "CLTEST_QP" });
  check("the company row built from the job: name, domain, website, the job's place and the person's own (any counts: no hq_only), the source, the pull",
    coIn.company === "Made-up Facilities Co" && coIn.domain === "madeup-fac.cltest.example" && coIn.website === "https://madeup-fac.cltest.example" &&
      same(JSON.parse(coIn.offices), [
        { street: "", city: "Peoria", state: "Illinois", country: "United States", postal_code: "", hq: false },
        { street: "", city: "Springfield", state: "Illinois", country: "United States", postal_code: "", hq: false },
      ]) && coIn.office_count === "2" && !("hq_only" in coIn) && !("clay_id" in coIn) && coIn.clay_run === pRunId && coIn.source === CLAY_LABELS.peopleCompanies &&
      isClaySource(coIn.source) && !isLinkedinSource(coIn.source) && Object.keys(coIn).every((k) => COMPANY_INPUT_KEYS_V2.includes(k)), JSON.stringify(coIn));
  check("its key clay-co: and the company's key (the domain, else name:<name>); a person's name key holds their company's",
    personCompanyRowKey("madeup-fac.cltest.example") === "clay-co:madeup-fac.cltest.example" && personCompanyRowKey(companyKey(null, "No Domain Co")) === "clay-co:name:no domain co" &&
      nameKey("Avery  ABBOTT", "madeup-fac.cltest.example") === "avery abbott|madeup-fac.cltest.example" && nameKey("", "x") === null && nameKey("A", null) === null &&
      linkedinUrlOf("linkedin.example/in/x") === "https://www.linkedin.example/in/x");

  section("Q6b. Run 2: a person matched back to the company asked about (matchedJobAt: the domain, the registrable domain, then the name, as Clay sends it; a current job only), and the People row's overrides (D13)");
  // A batch of four made-up companies; the last two have the same name once normalized ("Inc." is the one suffix cut).
  const q6Batch = [
    { row_id: 501, domain: "cltest-q6b-a.example", name: "Alpha Facilities LLC" },
    { row_id: 502, domain: "cltest-q6b-b.example", name: "Bravo Cleaning" },
    { row_id: 503, domain: "cltest-q6b-c.example", name: "Charlie Services" },
    { row_id: 504, domain: "cltest-q6b-d.example", name: "Charlie Services Inc." },
  ];
  // A job as Clay's schema allows it (company_domain and is_current), and one as the pilot probe saw Clay send every
  // job (neither: the company's name, title, where, a start month and an empty end date).
  const q6Job = (over = {}) => ({ company: "Unlisted Employer", title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2020-01", end_date: null, is_current: true, ...over });
  const clayJob = (company, over = {}) => ({ company, title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2021-03", end_date: "", ...over });
  const asked = { askedCurrent: true };
  const q6At = (jobs, opts = asked) => matchedJobAt({ ...person, matched_experiences: jobs }, q6Batch, opts);
  const placed = (m, rowId, tier) => m.target?.row_id === rowId && m.tier === tier && m.why === null;
  const byDomain = q6At([q6Job({ company: "Bravo Cleaning Ltd", company_domain: "cltest-q6b-b.example" })]);
  check("the domain tier, kept for a domain Clay sends: a current job at a batch domain (its name aside); a domain as Clay may write it (scheme, www., upper case) is the same domain",
    placed(byDomain, 502, "domain") && same(byDomain.job, { company: "Bravo Cleaning Ltd", title: "Facilities Manager", location: "Springfield, Illinois", domain: "cltest-q6b-b.example" }) &&
      byDomain.jobDomain === "cltest-q6b-b.example" && placed(q6At([q6Job({ company: "Someone", company_domain: "HTTPS://www.CLTEST-Q6B-B.example/about" })]), 502, "domain"),
    JSON.stringify(byDomain));
  const sub = q6At([q6Job({ company: "Alpha", company_domain: "us.cltest-q6b-a.example" })]);
  check("the registrable tier: a job at us.<domain> is at <domain> (tldts); P#1's job takes the batch company's domain, jobDomain keeps Clay's",
    placed(sub, 501, "registrable") && sub.job.domain === "cltest-q6b-a.example" && sub.jobDomain === "us.cltest-q6b-a.example", JSON.stringify(sub));
  const byName = q6At([clayJob("ALPHA FACILITIES")]);
  const suffixed = q6At([clayJob("Alpha Facilities, L.L.C.")]);
  const clayOwn = q6At([q6Job({ company: "Alpha Facilities", company_domain: "alphafacilities-clay.example" })]);
  check("the name tier, the one Clay's real answer allows (no company_domain, no is_current): Clay's normalize-company-name and the words, any case; also for a job at Clay's own domain for the company",
    placed(byName, 501, "name") && byName.job.company === "ALPHA FACILITIES" && byName.job.domain === "cltest-q6b-a.example" && byName.jobDomain === null &&
      placed(suffixed, 501, "name") && placed(clayOwn, 501, "name") && companyNameWords("Alpha Facilities LLC") === "alpha facilities" &&
      companyNameWords("ALPHA FACILITIES") === "alpha facilities" && companyNameWords("Alpha Facilities, L.L.C.") === "alpha facilities" &&
      companyNameWords("") === "" && companyNameWords(null) === "",
    JSON.stringify({ byName, suffixed, clayOwn }));
  check("... Clay's quirks kept: one suffix cut, so \"Delta Co, LLC\" (\"delta co\") is not \"Delta Co\" (\"delta\"), and nothing found by name there",
    companyNameWords("Delta Co, LLC") === "delta co" && companyNameWords("Delta Co") === "delta" && normalizeCompanyName("Delta Co, LLC").normalized_name === "Delta Co" &&
      matchedJobAt({ matched_experiences: [clayJob("Delta Co, LLC")] }, [{ row_id: 7, domain: "cltest-q6b-delta.example", name: "Delta Co" }], asked).why === "none");
  const noCo = q6At([q6Job({ company: "", company_domain: "cltest-q6b-b.example" })]);
  check("... a job with no company name: P#1 takes the batch company's name", placed(noCo, 502, "domain") && noCo.job.company === "Bravo Cleaning", JSON.stringify(noCo.job));
  const tie = q6At([clayJob("Charlie Services")]);
  check("a tie refused: two batch companies with the same name (\"Charlie Services\" and \"Charlie Services Inc.\") place nobody",
    tie.target === null && tie.why === "tie" && tie.job === null && tie.tier === null && companyNameWords("Charlie Services Inc.") === companyNameWords("Charlie Services"),
    JSON.stringify(tie));
  const twoJobs = q6At([q6Job({ company_domain: "cltest-q6b-a.example" }), q6Job({ company_domain: "cltest-q6b-b.example" })]);
  const twoNames = q6At([clayJob("Alpha Facilities"), clayJob("Bravo Cleaning")]);
  const domainFirst = q6At([q6Job({ company: "Alpha Facilities", company_domain: "cltest-q6b-c.example" })]);
  check("... two current jobs at two batch companies: a tie, by domain or by name; a tier that places the person wins over the looser ones (a job at c's domain named like a's is c's)",
    twoJobs.why === "tie" && twoNames.why === "tie" && placed(domainFirst, 503, "domain"), JSON.stringify({ twoJobs, twoNames, domainFirst }));
  const noMatch = q6At([q6Job({ company: "Side Job Co", company_domain: "side-job.cltest-other.example" })]);
  check("no match: a job at none of the batch's domains whose name matches no batch company; none for no job, an empty batch or no record",
    noMatch.target === null && noMatch.why === "none" && q6At([]).why === "none" && matchedJobAt(person, [], asked).why === "none" && matchedJobAt(null, q6Batch, asked).why === "none" &&
      q6At([clayJob("Bravo Cleaning Services")]).why === "none",
    JSON.stringify(noMatch));
  // The current job (the check's issue 5, then the probe: Clay sends no is_current, the T3 query asks for it).
  check("a job Clay doesn't mark current, with no end date: current when the query asked for the current job (as every run-2 query does), not otherwise",
    placed(q6At([clayJob("Bravo Cleaning")]), 502, "name") && q6At([clayJob("Bravo Cleaning")], {}).why === "past_job" &&
      q6At([clayJob("Bravo Cleaning", { end_date: null })], { askedCurrent: false }).why === "past_job" && placed(q6At([q6Job({ company_domain: "cltest-q6b-b.example" })], {}), 502, "domain") &&
      isCurrentJob({ end_date: "" }, asked) && isCurrentJob({}, asked) && !isCurrentJob({}) && !isCurrentJob({ end_date: null }, { askedCurrent: false }));
  const pastOnly = q6At([q6Job({ company: "Bravo Cleaning", company_domain: "cltest-q6b-b.example", is_current: false, end_date: "2022-05" }),
    q6Job({ company: "Side Job Co", company_domain: "side-job.cltest-other.example" })]);
  check("a past job at a batch company is not a match: the current job is elsewhere, so nobody is placed, past_job",
    pastOnly.target === null && pastOnly.why === "past_job", JSON.stringify(pastOnly));
  check("... never a job marked not current (end date or not), nor one with an end date (Clay's shape, or even marked current), whatever the query asked",
    q6At([q6Job({ company_domain: "cltest-q6b-b.example", is_current: false, end_date: null })]).why === "past_job" &&
      q6At([clayJob("Bravo Cleaning", { end_date: "2024-06" })]).why === "past_job" &&
      q6At([q6Job({ company_domain: "cltest-q6b-b.example", is_current: true, end_date: "2023-01" })]).why === "past_job" &&
      q6At([q6Job({ company_domain: "cltest-q6b-b.example", is_current: "false", end_date: null })]).why === "past_job" &&
      !isCurrentJob({ is_current: true, end_date: "2020-01" }, asked) && !isCurrentJob({ is_current: false }, asked) && isCurrentJob({ is_current: true }) &&
      !isCurrentJob(null, asked) && !isCurrentJob("x", asked));
  const curAndPast = q6At([q6Job({ company_domain: "cltest-q6b-a.example", is_current: false, end_date: "2019-01" }), clayJob("Bravo Cleaning")]);
  check("... a current job at one batch company and a past one at another: the current one, no tie", placed(curAndPast, 502, "name"), JSON.stringify(curAndPast));
  check("... a batch row with no domain, or given twice, is left out (one company, no tie with itself)",
    placed(matchedJobAt({ matched_experiences: [q6Job({ company_domain: "cltest-q6b-b.example" })] }, [...q6Batch, { row_id: 502, domain: "cltest-q6b-b.example" }, { row_id: 509, domain: "" }]), 502, "domain") &&
      matchedJobAt({ matched_experiences: [clayJob("Nodomain Co")] }, [{ row_id: 9, domain: null, name: "Nodomain Co" }], asked).why === "none" &&
      same(MATCH_TIERS, ["domain", "registrable", "name"]) && same(MATCH_MISSES, ["past_job", "tie", "none"]));
  check("asksCurrentJob: a run-2 query (T3) asks for the current job in the job's block; a query with no is_current = true does not",
    fiveAt.queries.length > 0 && fiveAt.queries.every((x) => asksCurrentJob(x.text) && asksCurrentJob(x.base)) &&
      !asksCurrentJob('select from people\nwhere experiences.any(\n    company.domain in ("a.example")\n  )\nlimit 1 by clay_company_id') &&
      !asksCurrentJob("is_current = false") && !asksCurrentJob(null) && !asksCurrentJob(undefined));

  // The People row of a person placed at a company by name, as Clay sends them, who lives in Chicago, outside the
  // client's city.
  const chicago = { ...person, location: { name: "Chicago, Illinois, United States", city: "Chicago", state_or_province: "Illinois" },
    matched_experiences: [clayJob("Alpha Facilities", { title: "Office Manager" })] };
  const cm = matchedJobAt(chicago, q6Batch, asked);
  const officeCell = { inside: true, hq: true, office: { street: null, city: "Springfield", state: "IL", state_name: "Illinois", country: "US", country_name: "United States", postal_code: null }, why: "made up", offices_inside: 1 };
  const atPlace = officePlaceOf(officeCell);
  check("the written place: the office cell's city and its state's name (the code when the name is missing); none when the cell doesn't say inside",
    same(atPlace, { city: "Springfield", state: "Illinois" }) && same(officePlaceOf(JSON.stringify(officeCell)), atPlace) &&
      same(officePlaceOf({ inside: true, office: { city: "Springfield", state: "IL" } }), { city: "Springfield", state: "IL" }) &&
      officePlaceOf({ ...officeCell, inside: false }) === null && officePlaceOf({ inside: true, office: null }) === null && officePlaceOf(null) === null &&
      officePlaceOf("not json") === null && officePlaceOf({ inside: true, office: { city: "", state: "" } }) === null && officePlaceOf({ inside: "true", office: officeCell.office }) === null);
  const atIn = clayPersonInputs(chicago, {
    runId: pRunId, clientTag: "CLTEST_QP", track: "facility_office", rank: 0, source: CLAY_LABELS.peopleAtCompanies, job: cm.job, written: atPlace,
    website: `https://${cm.target?.domain}`,
  });
  const atSo = atIn.find_people_from_linkedin_company_url;
  check("run 2's People row: the written place is the office (Springfield), the person's own place stays in person_* (Chicago), the website is the asked company's",
    placed(cm, 501, "name") && atIn.written_city === "Springfield" && atIn.written_state === "Illinois" && atIn.person_city === "Chicago" && atIn.person_state === "Illinois" &&
      atIn.person_country === "United States" && atIn.company_website === "https://cltest-q6b-a.example" && atIn.source === CLAY_LABELS.peopleAtCompanies,
    JSON.stringify(atIn));
  check("... P#1's place stays the person's own; its job is the matched one at the asked company (title, Clay's name for it, the company's domain)",
    atSo.location_name === "Chicago, Illinois, United States" && atSo.latest_experience_title === "Office Manager" && atSo.latest_experience_company === "Alpha Facilities" &&
      atSo.domain === "cltest-q6b-a.example" && atSo.url === person.linkedin_url && Object.keys(atIn).every((k) => PEOPLE_INPUT_KEYS.includes(k)), JSON.stringify(atSo));
  check("... the office's place left out (null): the person's own place written, as run 1's",
    clayPersonInputs(chicago, { runId: pRunId, clientTag: "CLTEST_QP", job: cm.job, written: null, website: "https://cltest-q6b-a.example" }).written_city === "Chicago");
  check("... with no overrides, the People row is run 1's as before (P#1 from the current job, the person's own place written)",
    same(clayPersonInputs(person, { runId: pRunId, clientTag: "CLTEST_QP", track: "facility_office", rank: 0 }), pin) &&
      same(personSourceObject(person, { job: undefined }), so) && personSourceObject(person, { job: null }).latest_experience_title === "");
  check("the run-2 label starts with the people label: isClaySource holds, isLinkedinSource does not (an AI Ark pull never clears a Clay row's judgement)",
    CLAY_LABELS.peopleAtCompanies === "Find People from LinkedIn (Clay): at its companies" && CLAY_LABELS.peopleAtCompanies.startsWith(CLAY_LABELS.people) &&
      isClaySource(CLAY_LABELS.peopleAtCompanies) && !isLinkedinSource(CLAY_LABELS.peopleAtCompanies) && same(REWEIGHED_OUTCOMES, ["over_room", "other_company", "skipped"]));

  section("Q7. The People template on a Clay row: the pull's keywords, the domain for the database check, the spend gate");
  const pcol = (k) => PEOPLE_COLUMNS.find((c) => c.key === k);
  check("rule_match passes clay_run, so the Clay pull's excluded keywords are checked on the person's company", pcol("rule_match")?.inputs?.clay_run === "{{clay_run}}");
  check("the database check (P#4) reads a Clay row's own company domain when its company row has none yet (as an upload's row)",
    pcol("in_database")?.inputs?.domain === `({{found_by}} === "upload" || {{found_by}} === "clay") ? ({{lookup_company_data}}?.row?.use_domain || {{use_domain}}) : {{lookup_company_data}}?.row?.use_domain`);
  check("the finders, Reoon and Enrichley run on a Clay row only inside the client's area and clear of its rules (nobody checked them before the row was written)",
    SCREENED_ROW === `({{found_by}} !== "upload" && {{found_by}} !== "clay")` && UPLOAD_SPEND_GATE === `(${SCREENED_ROW} || ({{in_area}} === true && !{{rule_match}}))` &&
      UPLOAD_AREA_GATED.includes("find_work_email_findymail") && !UPLOAD_NEVER.includes("find_work_email_findymail"));
  check("... Current Employer and personalisation are not kept from a Clay row (their answers reach its lead): only an upload's",
    PEOPLE_COLUMNS.find((c) => c.key === "current_employer")?.changes?.some((c) => c.and === `{{found_by}} !== "upload"`) === true);
}

// ── E. Find Companies from LinkedIn (Clay) on the stand-in (local database) ─
// Made-up clients (tags CLTEST_...), each with the made-up originals as its
// own variant, its own LinkedIn companies row (Clay lists, places, keywords)
// and rules; company pulls and the Clay searches switched on for them only,
// then put back. Clay is the stand-in, through a client made with the made-up
// key; the pages a test needs are scripted. Everything made is removed.

const CL = "CLTEST_";
const E_TAGS = { main: `${CL}CO1`, dupe: `${CL}CO2`, faults: `${CL}CO3`, other: `${CL}CO4`, noplace: `${CL}CO5`, route: `${CL}CO6` };
const E_WS = "cltest-ws-e";
const E_USER = "71000000-0000-4000-8000-0000000000ce";
const eMade = { variants: [], tags: Object.values(E_TAGS) };
const eLogs = [];
const eLog = (m) => eLogs.push(m);
const SPRINGFIELD_IL = { country: "US", state: "IL", city: "Springfield" };
const E_KEYWORD = "quuxcleanword";

/** A made-up Clay company (no real name, domain or address). */
function fakeCompany(i, over = {}) {
  return {
    clay_company_id: 880_000_000 + i,
    name: `Made-up Co ${i}`,
    size: "11-50 employees",
    type: "Privately Held",
    domain: `co${i}.cltest.example`,
    country: "United States",
    industry: "Facilities Services",
    location: "Springfield, Illinois, United States",
    description: `A made-up company number ${i}.`,
    linkedin_url: `https://linkedin.example/company/cltest-co-${i}`,
    annual_revenue: null,
    total_funding_amount_range_usd: null,
    ...over,
  };
}

/**
 * A client on the stand-in whose run pages are scripted: each run call takes
 * the next page (a list of records); has_more is true while pages are left.
 * Faults (tx.state.faults) still apply first. `hooks.onRun` runs before a
 * run call is answered.
 */
function scriptedRig({ pages = [], periodLimit = 1_000_000, periodUsed = 0, resetsAt = RESET } = {}) {
  const clk = clock();
  const tx = createClayDemoTransport({ key: KEY, periodLimit, periodUsed, matches: 100_000, resetsAt });
  const script = { pages: [...pages], asked: [], hooks: { onRun: null }, meWorkspace: "cltest-ws-me" };
  const transport = async (req) => {
    const path = new URL(req.url).pathname.replace(/^\/public\/v0/, "");
    if (req.method === "GET" && path === "/me") {
      tx.state.calls.push({ method: "GET", path, body: null, keyOk: req.headers?.["clay-api-key"] === KEY });
      return { status: 200, headers: new Headers({ "content-type": "application/json" }), text: JSON.stringify({ user: { email: "x@cltest.example" }, workspace: { id: script.meWorkspace, name: "Made-up workspace" } }) };
    }
    const isRun = req.method === "POST" && /\/run$/.test(path);
    if (isRun) {
      script.asked.push(JSON.parse(req.body).limit);
      if (script.hooks.onRun) await script.hooks.onRun();
    }
    const res = await tx(req);
    if (!isRun || res.status !== 200) return res;
    const body = JSON.parse(res.text);
    if (!Array.isArray(body.data)) return res;
    const page = script.pages.shift() ?? [];
    body.data = page.slice(0, JSON.parse(req.body).limit);
    body.has_more = script.pages.length > 0;
    if (!body.has_more) body.exhaustion_reason = "no_more_results";
    else delete body.exhaustion_reason;
    return { ...res, text: JSON.stringify(body) };
  };
  const client = createClay({ key: KEY, transport, rps: 5, wait: clk.wait, now: clk.now });
  return { clk, tx, state: tx.state, client, script, clientFor: () => ({ client }) };
}

/** The worker as a Start reads it: online, the Clay searches, the key held and the workspace read (each overridable). */
const eWorker = (over = {}) => async () => ({
  online: true,
  capabilities: ["company_runs", "pipeline_v2", "clay_search"],
  clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } },
  ...over,
});

async function eClient(tag, { places = [SPRINGFIELD_IL], rulesPlaces = places, own = true, clay = true, keywords = [E_KEYWORD] } = {}) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, NULL)`, [tag, `Clay test ${tag.slice(CL.length)}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', '{}', false, now())`,
    [tag, JSON.stringify(rulesPlaces)]
  );
  if (own) {
    const lists = clay
      ? { titles: [], title_mode: "SMART", exclude_titles: [], seniority: [], departments: [], employee_bands: [{ start: 1, end: 200 }], employee_size_unknown: false,
          industries: ["facilities services"], exclude_industries: ["real estate"], people_per_company: null, not_sent: [], renamed: [] }
      : null;
    await pool.query(
      `INSERT INTO client_linkedin_settings (client_tag, kind, include_locations, exclude_locations, exclude_keywords, source, clay_filters)
       VALUES ($1, 'companies', $2, '[]', $3, 'manual', $4)`,
      [tag, JSON.stringify(places), keywords, lists ? JSON.stringify(lists) : null]
    );
  }
  eMade.variants.push(await seedFixtureVariant(pool, tag));
}

/** Company pulls and the Clay searches on, for the made-up clients only (the rows are put back at the end). */
async function eSwitches({ pulls = true, clay = true, tags = Object.values(E_TAGS), clayTags = tags, extra = {} } = {}) {
  await pool.query(`UPDATE enrich_settings SET value = value || $2::jsonb WHERE key = $1`, ["company_pipeline", JSON.stringify({ enabled: pulls, tags })]);
  await pool.query(
    `INSERT INTO enrich_settings (key, value) VALUES ('clay_search', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = enrich_settings.value || EXCLUDED.value`,
    [JSON.stringify({ enabled: clay, tags: clayTags, page_size: 100, reserve_pct: 15, query_chars: 8000, exclude_max: 200, ...extra })]
  );
}

const eStart = (tag, opts = {}) =>
  inTx(pool, (c) => startClayPull(c, { tag, kind: "companies", mode: "live", size: 30, createdBy: null, worker: eWorker(), ...opts }));
const eRun = (id) => one(`SELECT * FROM clay_runs WHERE id = $1`, [id]);
/** Works a pull's slices until it ends (or `limit` slices), each due at once. */
async function eDrive(id, clientFor, { limit = 40, stop = () => false } = {}) {
  for (let i = 0; i < limit; i++) {
    const r = await eRun(id);
    if (!["queued", "running"].includes(r.status)) return r;
    await pool.query(`UPDATE clay_runs SET next_try_at = now() WHERE id = $1`, [id]);
    await advanceOneClayRun({ pool, clientFor, log: eLog, shouldStop: stop });
  }
  return eRun(id);
}
const eSlice = async (id, clientFor, opts = {}) => {
  await pool.query(`UPDATE clay_runs SET next_try_at = now() WHERE id = $1`, [id]);
  return advanceOneClayRun({ pool, clientFor, log: eLog, ...opts });
};
const eCells = async (rowId) => Object.fromEntries((await all(`SELECT column_key, value #>> '{}' AS v FROM enrich_cells WHERE row_id = $1`, [rowId])).map((c) => [c.column_key, c.v]));

async function partE() {
  for (const k of ["main", "dupe", "faults", "other", "route"]) await eClient(E_TAGS[k]);
  await eClient(E_TAGS.noplace, { places: [], rulesPlaces: [SPRINGFIELD_IL] });

  section("E1. A Start's refusals, each in plain words, nothing written");
  const runsBefore = (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1)`, [CL])).n;
  await eSwitches({ pulls: false });
  let r = await eStart(E_TAGS.main);
  check("company pulls off: refused (pulls_off)", r.code === "pulls_off" && r.status === 409, JSON.stringify(r));
  await eSwitches({ clay: false });
  r = await eStart(E_TAGS.main);
  check("the Clay searches off: refused (clay_off)", r.code === "clay_off" && /Clay searches are off/.test(r.error), JSON.stringify(r));
  await eSwitches({ tags: [E_TAGS.dupe] });
  r = await eStart(E_TAGS.main);
  check("the client not on the lists: refused", r.code === "not_listed" || r.code === "clay_not_listed", JSON.stringify(r));
  await eSwitches();
  r = await eStart(E_TAGS.main, { worker: eWorker({ online: false }) });
  check("the worker off: refused (worker_offline)", r.code === "worker_offline", JSON.stringify(r));
  r = await eStart(E_TAGS.main, { worker: eWorker({ capabilities: ["company_runs", "pipeline_v2"] }) });
  check("a worker without the Clay searches: refused (worker_clay)", r.code === "worker_clay", JSON.stringify(r));
  r = await eStart(E_TAGS.main, { worker: eWorker({ clay: { key: false, demo: false, workspace: null } }) });
  check("no CLAY_API_KEY on the worker: refused (clay_key), the key never named by value", r.code === "clay_key" && /CLAY_API_KEY/.test(r.error), JSON.stringify(r));
  r = await eStart(E_TAGS.main, { mode: "demo" });
  check("a demo pull with CLAY_DEMO off on the worker: refused (demo_off)", r.code === "demo_off", JSON.stringify(r));
  r = await eStart(E_TAGS.main, { size: 0 });
  const r2 = await eStart(E_TAGS.main, { size: CLAY_SIZE_MAX + 1 });
  const r3 = await eStart(E_TAGS.main, { kind: "people" });
  const r3b = await eStart(E_TAGS.main, { kind: "places" });
  check("a size out of 1 to 50,000 (400); Find People needs people runs (409, people_off); no other kind (400)",
    r.code === "size" && r2.code === "size" && r3.code === "people_off" && r3b.code === "kind", JSON.stringify([r, r2, r3, r3b]));
  r = await eStart(E_TAGS.noplace);
  check("no places Clay can be asked for: blocked (400), with why", r.code === "blocked" && /no places/.test(r.error), JSON.stringify(r));
  r = await eStart(E_TAGS.main, { version: "an old version" });
  check("a plan changed since the page loaded it: 409 changed", r.code === "changed" && r.changed === true, JSON.stringify(r));
  await recordClayPause(pool, { workspaceId: E_WS, message: "Not enough data credits." });
  r = await eStart(E_TAGS.main);
  check("Clay paused after a 402: refused with Clay's words (clay_paused)", r.code === "clay_paused" && /Not enough data credits/.test(r.error), JSON.stringify(r));
  await clearClayPause(pool, { workspaceId: E_WS });
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 860, remaining: 140, resets_at: RESET }) });
  r = await eStart(E_TAGS.main, { size: 30 });
  check("a size past the reserve (15% of the period's results): refused with the largest allowed", r.code === "clay_quota" && r.largest === 0 && /No Clay pull can start/.test(r.error), JSON.stringify(r));
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 800, remaining: 200, resets_at: RESET }) });
  r = await eStart(E_TAGS.main, { size: 60 });
  check("... and with some room: the largest pull now (50)", r.code === "clay_quota" && r.largest === 50 && /The largest pull now is 50/.test(r.error), JSON.stringify(r));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  check("... none of them wrote anything", (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1)`, [CL])).n === runsBefore);

  section("E2. A Start: the tables (with the Clay inputs), the delivery and the queued pull");
  const plan = await inTx(pool, async (c) => clayPlan(c, { tag: E_TAGS.main, kind: "companies", settings: settingsFrom(await all(`SELECT key, value FROM enrich_settings`)) }));
  const started = await eStart(E_TAGS.main, { version: plan.version });
  const run = started.run;
  check("queued with the plan's version, its queries and filters (the keywords' whole union kept)", run?.status === "queued" && run.kind === "companies" && run.mode === "live" &&
    run.size_requested === 30 && run.workspace_id === E_WS && run.queries.length === 1 && run.queries[0].search_id === null && run.filters.version === plan.version &&
    run.filters.keywords.union.includes(E_KEYWORD) && run.filters.lists_from === "clay", JSON.stringify(started).slice(0, 500));
  const table = await one(`SELECT id FROM enrich_tables WHERE client_tag = $1 AND kind = 'companies' AND template = 'companies_v2'`, [E_TAGS.main]);
  const cols = await all(`SELECT key, kind, inputs FROM enrich_columns WHERE table_id = $1`, [table?.id]);
  const col = (k) => cols.find((x) => x.key === k);
  check("the client's Companies table is made with the clay_id and clay_run inputs before the first Clay row",
    run.table_id === table?.id && col("clay_id")?.kind === "input" && col("clay_run")?.kind === "input" && col("rule_match")?.inputs?.clay_run === "{{clay_run}}" &&
      col("office")?.inputs?.clay_id === "{{clay_id}}", JSON.stringify(cols.filter((x) => ["clay_id", "clay_run", "rule_match", "office"].includes(x.key))));
  const src = await one(`SELECT kind, label, meta FROM enrich_sources WHERE id = $1`, [run.source_id]);
  check("its delivery: kind clay, labelled Find Companies from LinkedIn (Clay)", src?.kind === "clay" && src.label === CLAY_LABELS.companies && src.meta.clay_run_id === run.id, JSON.stringify(src));
  r = await eStart(E_TAGS.main);
  check("a second Start while one is open: refused (pull_active)", r.code === "pull_active", JSON.stringify(r));
  check("clayRunDue sees it", (await clayRunDue(pool)) === true);

  section("E3. Slices: the first page probes 25, then pages of the size left; rows, registry, counters, the allowance");
  const g = scriptedRig({ pages: [Array.from({ length: 25 }, (_, i) => fakeCompany(i + 1)), Array.from({ length: 5 }, (_, i) => fakeCompany(i + 26)), [fakeCompany(99)]] });
  await eSlice(run.id, g.clientFor);
  let row = await eRun(run.id);
  check("slice 1: the search made (free), one page of 25 asked (the allowance not read yet), 25 rows written",
    g.script.asked[0] === 25 && row.queries[0].search_id && row.fetched === 25 && row.written === 25 && row.status === "running" && !row.progress.inflight && row.progress.last_page,
    JSON.stringify({ asked: g.script.asked, f: row.fetched, w: row.written, p: row.progress }));
  const q1 = await readClayQuota(pool, { workspaceId: E_WS });
  check("... the allowance Clay said is kept for the workspace", q1?.quota?.limit === 1_000_000 && q1.quota.remaining === 1_000_000 - 25, JSON.stringify(q1?.quota));
  await eSlice(run.id, g.clientFor);
  row = await eRun(run.id);
  check("slice 2: asks only the 5 left of the size, then the pull is done (its size read)", g.script.asked[1] === 5 && row.status === "done" && row.fetched === 30 && row.written === 30 &&
    row.stop_reason === null && row.finished_at, JSON.stringify({ asked: g.script.asked, row: { s: row.status, f: row.fetched, sr: row.stop_reason } }));
  const rows = await all(`SELECT id, row_key, run_status, source_id FROM enrich_rows WHERE table_id = $1 ORDER BY id`, [run.table_id]);
  const c1 = await eCells(rows[0].id);
  check("each row keyed clay:<id>, queued for the row loop, in the pull's delivery", rows.length === 30 && rows.every((x) => /^clay:88000\d{4}$/.test(x.row_key) && x.run_status === "queued" && x.source_id === run.source_id));
  check("... its input cells: the company, domain, website, head office, hq_only, clay_id, clay_run, the source and the client's tag",
    c1.company === "Made-up Co 1" && c1.domain === "co1.cltest.example" && c1.website === "https://co1.cltest.example" && JSON.parse(c1.offices)[0].hq === true &&
      c1.hq_only === "true" && c1.clay_id === "880000001" && c1.clay_run === run.id && c1.source === CLAY_LABELS.companies && c1.client_tag === E_TAGS.main, JSON.stringify(c1));
  const reg = await one(`SELECT count(*)::int AS n FROM clay_records WHERE first_run_id = $1 AND kind = 'companies'`, [run.id]);
  const mine = await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE outcome = 'written' AND row_id IS NOT NULL)::int AS w FROM clay_client_records WHERE client_tag = $1`, [E_TAGS.main]);
  check("the registry holds each record once, and which client got it (with its row)", reg.n === 30 && mine.n === 30 && mine.w === 30, JSON.stringify({ reg, mine }));
  const src2 = await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [run.source_id]);
  check("the delivery gets its counts at the finish (results read, rows made)", src2.received === 30 && src2.created === 30, JSON.stringify(src2));
  check("the stand-in was sent the key in its header, and only Clay's three calls were made", g.state.calls.every((c) => c.keyOk) &&
    g.state.calls.map((c) => c.path.replace(/search_demo_\d+/, "S")).join(",") === "/search/query-mode,/search/query-mode/S/run,/search/query-mode/S/run");

  section("E4. The dedupe after each page: an earlier Clay pull, the client's table (any source), the same record twice");
  await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, 'aiark:cltest-held-1', '') RETURNING id`, [run.table_id]).then(async ({ rows: [x] }) => {
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'domain', $2, 'done', to_jsonb('held-by-ai-ark.cltest.example'::text))`, [x.id, run.table_id]);
  });
  const second = (await eStart(E_TAGS.main, { size: 40 })).run;
  check("a second pull's query leaves out the client's newest held domains (earlier Clay rows and the AI Ark row)",
    /clay\.exclude_company_identifiers\(\(.*"held-by-ai-ark\.cltest\.example".*\)\)/s.test(second.queries[0].text) && second.queries[0].text.includes(`"co30.cltest.example"`),
    second.queries[0].text.slice(-300));
  const d = scriptedRig({
    pages: [[
      fakeCompany(1), fakeCompany(2), // from the first pull: seen before
      fakeCompany(200, { domain: "held-by-ai-ark.cltest.example" }), // its domain is an AI Ark row's: already in the table
      fakeCompany(201), fakeCompany(201), // the same record twice: once
      fakeCompany(202, { clay_company_id: null }), // no Clay id: skipped
      fakeCompany(203), fakeCompany(204, { domain: "co203.cltest.example" }), // a second company with a domain already on this page
      fakeCompany(205, { domain: null }), // no domain: written
    ]],
  });
  await eDrive(second.id, d.clientFor);
  const s2 = await eRun(second.id);
  check("counted as Clay counted them (9 read), written only once each: 3 new, 2 already in the table, 2 from an earlier Clay pull, 2 skipped",
    s2.fetched === 9 && s2.written === 3 && s2.already_held === 2 && s2.seen_before === 2 && s2.skipped === 2 && s2.status === "done" &&
      s2.stop_reason === "All matches pulled: Clay had no more companies for this search." && s2.progress.skipped_why.no_id === 1 && s2.progress.skipped_why.twice === 1,
    JSON.stringify({ f: s2.fetched, w: s2.written, h: s2.already_held, sb: s2.seen_before, sk: s2.skipped, st: s2.status, sr: s2.stop_reason, why: s2.progress.skipped_why }));
  const keys = (await all(`SELECT row_key FROM enrich_rows WHERE source_id = $1 ORDER BY row_key`, [second.source_id])).map((x) => x.row_key);
  check("... the new rows: 201, 203 and 205 (no domain), never the held or seen ones", same(keys, ["clay:880000201", "clay:880000203", "clay:880000205"]), JSON.stringify(keys));
  // How far each read, as the sheet lists them from the poll's fields (CLAY_RUN_FIELDS: progress.read and progress.ended).
  const words = await sheetWords();
  const listedE = await clayRunsFor(pool, { tag: E_TAGS.main, kind: "companies" });
  const firstL = listedE.find((x) => x.id === run.id);
  const secondL = listedE.find((x) => x.id === second.id);
  check("the sheet lists both from the poll's fields: the first stopped at its size with its search not ended (Clay has more), the second read every match (its search ended: the bar full)",
    firstL?.ended === null && same(firstL.read, { 0: 30 }) && firstL.query_roles === null &&
      same(words.runParts(firstL, CLAY_SIZE_MAX), ["30 read, the most this pull reads", "30 new", "Clay has more"]) && words.runPct(firstL) === 100 &&
      same(secondL?.ended, { 0: "no_more_results" }) && same(secondL.read, { 0: 9 }) &&
      same(words.runParts(secondL, CLAY_SIZE_MAX), ["All 9 matches read", "3 new", "2 already in the table", "2 from an earlier Clay pull", "2 skipped"]) &&
      words.runPct(secondL) === 100 && words.jobTypeWords(secondL) === null,
    JSON.stringify([firstL, secondL].map((x) => x && { e: x.ended, r: x.read, q: x.query_roles, p: words.runParts(x, CLAY_SIZE_MAX) })));
  const out = await all(`SELECT clay_id, outcome, seen_count FROM clay_client_records WHERE client_tag = $1 AND clay_id IN ('880000001', '880000200', '880000204') ORDER BY clay_id`, [E_TAGS.main]);
  check("... which client got which record says what each pull did with it", same(out.map((o) => [o.clay_id, o.outcome, o.seen_count]),
    [["880000001", "written", 2], ["880000200", "already_held", 1], ["880000204", "already_held", 1]]), JSON.stringify(out));
  const held = await heldDomains(pool, { tag: E_TAGS.main, tableId: run.table_id, demo: false, limit: 5 });
  check("heldDomains: the table's newest rows first, each once, at most the limit", held.length === 5 && new Set(held).size === 5, JSON.stringify(held));

  section("E5. What Clay answers: lost answers, 3 in a row, an expired search, a 402, a 400, a 401");
  await eSwitches({ extra: { page_size: 25 } });
  const t = E_TAGS.faults;
  const f1 = (await eStart(t, { size: 200 })).run;
  const f = scriptedRig({ pages: Array.from({ length: 10 }, (_, p) => Array.from({ length: 25 }, (_, i) => fakeCompany(1000 + p * 25 + i))) });
  f.state.faults.push({ on: "run", status: 500, billed: true });
  await eSlice(f1.id, f.clientFor);
  let fr = await eRun(f1.id);
  check("a 5xx after billing: asked once more (no data came back), the page written, the failed call counted as possibly used",
    same(f.script.asked, [25, 25]) && fr.fetched === 25 && fr.written === 25 && fr.lost_results === 25 && fr.progress.lost_in_row === 1 && fr.status === "running" && !fr.progress.inflight,
    JSON.stringify({ asked: f.script.asked, f: fr.fetched, l: fr.lost_results, p: fr.progress.lost_in_row }));
  const searchId = fr.queries[0].search_id;
  f.state.searches.get(searchId).expired = true;
  await eSlice(f1.id, f.clientFor);
  fr = await eRun(f1.id);
  check("an expired search (404): made again, this pull's own domains left out first, nothing more counted",
    fr.queries[0].search_id === null && fr.queries[0].remade === 1 && fr.progress.remade[0] === 1 && /clay\.exclude_company_identifiers\(\("co10\d\d\.cltest\.example"/.test(fr.queries[0].text) &&
      fr.lost_results === 25 && fr.status === "running" && !fr.progress.inflight, JSON.stringify({ q: fr.queries[0].text.slice(-200), l: fr.lost_results }));
  await eSlice(f1.id, f.clientFor);
  fr = await eRun(f1.id);
  check("... the next slice makes the search again and reads on (a clean page ends the run of failed ones)",
    fr.queries[0].search_id && fr.queries[0].search_id !== searchId && fr.fetched === 50 && fr.progress.lost_in_row === 0, JSON.stringify({ f: fr.fetched, asked: f.script.asked }));
  for (let i = 0; i < 3; i++) {
    f.state.faults.push({ on: "run", lost: true, billed: true }, { on: "run", lost: true, billed: true });
    await eSlice(f1.id, f.clientFor);
  }
  fr = await eRun(f1.id);
  check("no answer, asked once more, on three pages in a row: the pull stops, every failed call counted as possibly used",
    fr.status === "stopped" && /lost 3 times in a row/.test(fr.stop_reason ?? "") && fr.lost_results === 25 + 3 * 50 && fr.fetched === 50 && !fr.progress.inflight,
    JSON.stringify({ st: fr.status, sr: fr.stop_reason, l: fr.lost_results, asked: f.script.asked }));

  const f2 = (await eStart(t, { size: 200 })).run;
  const p402 = scriptedRig({ pages: Array.from({ length: 4 }, (_, p) => Array.from({ length: 25 }, (_, i) => fakeCompany(2000 + p * 25 + i))) });
  p402.state.faults.push({ on: "run", status: 402, message: `Your workspace has used its period result limit of 1,000,000 results. The limit resets at ${RESET}.` });
  await eSlice(f2.id, p402.clientFor);
  let pr = await eRun(f2.id);
  const pq = await readClayQuota(pool, { workspaceId: E_WS });
  check("a 402 naming the period's limit: Clay is paused until the reset, Clay's words kept, the free balance read with it (no email)",
    pq?.pause?.paused === true && pq.paused_kind === "period" && pq.pause.until === RESET && /period result limit/.test(pq.paused_message) &&
      pq.paused_credits?.balance === 4321 && !JSON.stringify(pq.paused_credits).includes("@"), JSON.stringify(pq?.pause));
  check("... the pull waits (not ended), saying why, and asks again later", pr.status === "running" && pr.claim_token === null && /402/.test(pr.progress.waiting?.why ?? "") &&
    Date.parse(pr.next_try_at) > Date.now() + 60_000 && pr.fetched === 0 && !pr.progress.inflight, JSON.stringify({ st: pr.status, w: pr.progress.waiting, n: pr.next_try_at }));
  r = await eStart(E_TAGS.other);
  check("... and every new Clay pull of the workspace is refused while it lasts (clay_paused)", r.code === "clay_paused" && String(r.error).includes(`until it resets on ${RESET_DAY}`), JSON.stringify(r));
  const askedBefore = p402.script.asked.length;
  await eSlice(f2.id, p402.clientFor);
  pr = await eRun(f2.id);
  check("a slice while paused asks Clay nothing and waits again", p402.script.asked.length === askedBefore && pr.status === "running" && /paused until it resets/.test(pr.progress.waiting?.why ?? ""),
    JSON.stringify(pr.progress.waiting));
  await clearClayPause(pool, { workspaceId: E_WS, by: E_USER });
  await eSlice(f2.id, p402.clientFor);
  pr = await eRun(f2.id);
  check("cleared: the pull reads on, the wait gone", pr.fetched === 25 && !pr.progress.waiting, JSON.stringify({ f: pr.fetched, w: pr.progress.waiting }));
  p402.state.faults.push({ on: "run", status: 402, message: "Not enough data credits to run this search." });
  await eSlice(f2.id, p402.clientFor);
  const cq = await readClayQuota(pool, { workspaceId: E_WS });
  check("a 402 naming credits: paused until a person clears it", cq?.pause?.paused === true && cq.pause.needsPerson === true && cq.paused_kind === "credits", JSON.stringify(cq?.pause));
  await clearClayPause(pool, { workspaceId: E_WS });
  await cancelClayRun(pool, { id: f2.id });

  const f3 = (await eStart(E_TAGS.other, { size: 50 })).run;
  const p400 = scriptedRig();
  p400.state.faults.push({ on: "create", status: 400, message: "Unknown field: madeup_field" });
  await eSlice(f3.id, p400.clientFor);
  const r400 = await eRun(f3.id);
  check("a 400 on the query: the pull ends in error with Clay's words; nothing was asked for a page",
    r400.status === "error" && /Clay refused the query \(400\)/.test(r400.last_error) && /Unknown field: madeup_field/.test(r400.last_error) && p400.script.asked.length === 0,
    JSON.stringify({ st: r400.status, e: r400.last_error }));
  const f4 = (await eStart(E_TAGS.dupe, { size: 50 })).run;
  const p401 = scriptedRig();
  p401.state.faults.push({ on: "run", status: 401, message: "Unauthorized" });
  await eSlice(f4.id, p401.clientFor);
  const r401 = await eRun(f4.id);
  check("a 401: the pull ends in error naming the key, never its value", r401.status === "error" && /Clay refused the key \(401\)/.test(r401.last_error) && !r401.last_error.includes(KEY),
    JSON.stringify({ st: r401.status, e: r401.last_error }));

  const f4b = (await eStart(E_TAGS.dupe, { size: 50 })).run;
  const p429 = scriptedRig({ pages: [0, 1, 2].map((p) => Array.from({ length: 25 }, (_, i) => fakeCompany(2500 + p * 25 + i))) });
  p429.state.faults.push({ on: "run", status: 429, retryAfter: "3" });
  await eSlice(f4b.id, p429.clientFor);
  let r429 = await eRun(f4b.id);
  check("a 429: waited out in place for Retry-After, then the page; nothing counted as used",
    r429.fetched === 25 && r429.lost_results === 0 && p429.clk.waits.reduce((a, b) => a + b, 0) >= 3000 && r429.status === "running", JSON.stringify({ f: r429.fetched, waits: p429.clk.waits }));
  p429.state.faults.push(...Array.from({ length: 4 }, () => ({ on: "run", status: 429, retryAfter: "1" })));
  await eSlice(f4b.id, p429.clientFor);
  r429 = await eRun(f4b.id);
  check("still limited after the waits: the pull backs off (one try counted), nothing counted as used, nothing in flight",
    r429.status === "running" && r429.attempts === 1 && /429/.test(r429.last_error ?? "") && r429.lost_results === 0 && Date.parse(r429.next_try_at) > Date.now() + 10_000 && !r429.progress.inflight,
    JSON.stringify({ st: r429.status, a: r429.attempts, e: r429.last_error, n: r429.next_try_at }));
  await cancelClayRun(pool, { id: f4b.id });

  section("E6. A worker that stopped between Clay's answer and our write");
  const f5 = (await eStart(E_TAGS.other, { size: 50 })).run;
  await pool.query(
    `UPDATE clay_runs SET status = 'running', claim_token = gen_random_uuid(), claimed_at = now() - make_interval(mins => $2 + 1),
            progress = jsonb_build_object('inflight', jsonb_build_object('query', 0, 'ask', 25, 'at', now()))
      WHERE id = $1`,
    [f5.id, CLAY_LEASE_MIN]
  );
  check("a pull whose slice died is taken again once its lease runs out", (await clayRunDue(pool)) === true);
  const crash = scriptedRig({ pages: [Array.from({ length: 25 }, (_, i) => fakeCompany(3000 + i)), Array.from({ length: 25 }, (_, i) => fakeCompany(3025 + i))] });
  await eSlice(f5.id, crash.clientFor);
  const cr = await eRun(f5.id);
  check("the page in flight is counted as possibly used (never asked again), then the pull reads on",
    cr.lost_results === 25 && cr.fetched === 25 && cr.progress.lost_pages === 1 && cr.progress.lost_in_row === 0 && eLogs.some((l) => /never written; 25 results counted as possibly used/.test(l)),
    JSON.stringify({ l: cr.lost_results, f: cr.fetched, p: cr.progress }));
  await eDrive(f5.id, crash.clientFor);
  check("... and ends at its size (results read and possibly used count against it)", (await eRun(f5.id)).status === "done");
  // The page in flight lost, then the search read to its end with Clay having no more: listed as the sheet lists it
  // (CLAY_RUN_FIELDS), at least what was read matches and up to the lost may be missing, never every match read.
  const f5b = (await eStart(E_TAGS.other, { size: 200 })).run;
  await pool.query(
    `UPDATE clay_runs SET status = 'running', claim_token = gen_random_uuid(), claimed_at = now() - make_interval(mins => $2 + 1),
            progress = jsonb_build_object('inflight', jsonb_build_object('query', 0, 'ask', 25, 'at', now()))
      WHERE id = $1`,
    [f5b.id, CLAY_LEASE_MIN]
  );
  const crashEnd = scriptedRig({ pages: [Array.from({ length: 10 }, (_, i) => fakeCompany(3100 + i))] });
  const ce = await eDrive(f5b.id, crashEnd.clientFor);
  const words6 = await sheetWords();
  const listed6 = (await clayRunsFor(pool, { tag: E_TAGS.other, kind: "companies" })).find((x) => x.id === f5b.id);
  check("... a page lost in flight, then the search read to its end: the sheet says at least the 10 read match, up to the 25 lost may be missing, the bar short of full, no Clay has more",
    ce.status === "done" && ce.fetched === 10 && ce.written === 10 && ce.lost_results === 25 && ce.stop_reason === "All matches pulled: Clay had no more companies for this search." &&
      same(listed6?.ended, { 0: "no_more_results" }) && listed6.lost_results === 25 && words6.readToEnd(listed6) && !words6.allRead(listed6) &&
      same(words6.runParts(listed6, CLAY_SIZE_MAX), ["At least 10 match, up to 25 may be missing", "10 new", "25 possibly used by answers that were lost"]) &&
      words6.runPct(listed6) === 28,
    JSON.stringify({ st: ce.status, f: ce.fetched, w: ce.written, l: ce.lost_results, sr: ce.stop_reason, e: listed6?.ended, p: listed6 ? words6.runParts(listed6, CLAY_SIZE_MAX) : null }));

  section("E7. Cancel: seen before a page is asked; a page Clay already answered is still written");
  const f6 = (await eStart(E_TAGS.dupe, { size: 100 })).run;
  const canc = scriptedRig({ pages: [Array.from({ length: 25 }, (_, i) => fakeCompany(4000 + i)), Array.from({ length: 25 }, (_, i) => fakeCompany(4025 + i))] });
  canc.script.hooks.onRun = async () => {
    await cancelClayRun(pool, { id: f6.id });
  };
  await eSlice(f6.id, canc.clientFor);
  const cc = await eRun(f6.id);
  check("cancelled while Clay answered: the page is written, the pull stays cancelled, its claim let go",
    cc.status === "cancelled" && cc.written === 25 && cc.fetched === 25 && cc.claim_token === null && cc.finished_at && !cc.progress.inflight, JSON.stringify({ st: cc.status, w: cc.written }));
  const f7 = (await eStart(E_TAGS.dupe, { size: 100 })).run;
  const gone = await cancelClayRun(pool, { id: f7.id });
  const n7 = canc.script.asked.length;
  await advanceOneClayRun({ pool, clientFor: canc.clientFor, log: eLog });
  check("a queued pull cancelled: never taken, nothing asked; a second cancel finds nothing", gone?.id === f7.id && (await eRun(f7.id)).status === "cancelled" &&
    canc.script.asked.length === n7 && (await cancelClayRun(pool, { id: f7.id })) === null);

  section("E8. The reserve: a page asks only the room above 15% of the period's results, then the pull stops");
  const f8 = (await eStart(E_TAGS.dupe, { size: 100 })).run;
  const res = scriptedRig({ periodLimit: 1000, periodUsed: 840, pages: [Array.from({ length: 25 }, (_, i) => fakeCompany(5000 + i)), Array.from({ length: 25 }, (_, i) => fakeCompany(5025 + i))] });
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 840, remaining: 160, resets_at: RESET }) });
  await eSlice(f8.id, res.clientFor);
  let rr = await eRun(f8.id);
  check("160 left of 1,000, 150 kept back: the page asks 10", res.script.asked[0] === 10 && rr.fetched === 10 && rr.status === "running", JSON.stringify({ asked: res.script.asked, f: rr.fetched }));
  await eSlice(f8.id, res.clientFor);
  rr = await eRun(f8.id);
  check("... then none is left above the reserve: stopped, in plain words, nothing more asked",
    rr.status === "stopped" && rr.stop_reason === `Stopped: pulling more would leave under 15% of Clay's search results for this period (it resets on ${RESET_DAY}).` && res.script.asked.length === 1,
    JSON.stringify({ st: rr.status, sr: rr.stop_reason, asked: res.script.asked }));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);

  section("E9. The switches off mid-pull, and a stopping worker");
  const f9 = (await eStart(E_TAGS.other, { size: 100 })).run;
  await eSwitches({ clayTags: Object.values(E_TAGS).filter((x) => x !== E_TAGS.other), extra: { page_size: 25 } });
  const sw = scriptedRig({ pages: [[fakeCompany(6000)]] });
  await eSlice(f9.id, sw.clientFor);
  const sr = await eRun(f9.id);
  check("the client taken off the Clay searches' list: the pull stops before asking, saying why",
    sr.status === "stopped" && sr.stop_reason === `Stopped: ${E_TAGS.other} is not on the Clay searches' client list, so nothing was asked of Clay after that. An admin adds it in the settings.` && sw.script.asked.length === 0 &&
      sr.progress.stop_code === "switch",
    JSON.stringify({ st: sr.status, sr: sr.stop_reason }));
  await eSwitches({ extra: { page_size: 25 } });
  const f10 = (await eStart(E_TAGS.other, { size: 100 })).run;
  const st = scriptedRig({ pages: [[fakeCompany(6001)]] });
  await eSlice(f10.id, st.clientFor, { shouldStop: () => true });
  const sr2 = await eRun(f10.id);
  check("a stopping worker asks Clay nothing: the pull is let go, still open", st.state.calls.length === 0 && sr2.status === "running" && sr2.claim_token === null, JSON.stringify({ st: sr2.status, calls: st.state.calls.length }));
  await cancelClayRun(pool, { id: f10.id });

  section("E10. A pull a lead run started stamps its rows; the workspace read once when the start had none");
  const link = { id: randomUUID(), step: "companies_linkedin" };
  const f11 = (await eStart(E_TAGS.other, { size: 25, clientRun: link, worker: eWorker({ clay: { key: true, demo: false, workspace: null } }) })).run;
  check("the lead run kept in filters.client_run; no workspace yet", f11.filters.client_run?.id === link.id && f11.workspace_id === null, JSON.stringify(f11.filters.client_run));
  const lr = scriptedRig({ pages: [Array.from({ length: 25 }, (_, i) => fakeCompany(7000 + i))] });
  await eSlice(f11.id, lr.clientFor);
  const l11 = await eRun(f11.id);
  const stamped = await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE client_run_id = $2)::int AS s FROM enrich_rows WHERE source_id = $1`, [f11.source_id, link.id]);
  check("its rows carry the lead run's id", stamped.n === 25 && stamped.s === 25, JSON.stringify(stamped));
  check("the key's workspace read once (GET /me, free) and kept on the pull", l11.workspace_id === "cltest-ws-me" && lr.state.calls.filter((c) => c.path === "/me").length === 1);
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = 'cltest-ws-me'`);

  section("E11. The row checks on a Clay row: the pull's keywords (clay_run), the head office, the source");
  resetClientChecks();
  const ex = (inputs) => CLIENT_ACTIONS.client_exclusions.run({ inputs: { company: "Made-up Co 1", industry: "Facilities Services", description: "", clay_run: run.id, ...inputs }, table: { client_tag: E_TAGS.main }, row: null, db: pool });
  const hit = await ex({ description: `We are a ${E_KEYWORD} business.` });
  check("a keyword of the Clay pull in the description is caught after the pull, as a whole word, saying it came from the Clay pull",
    hit.status === "done" && hit.display === `Excluded keyword "${E_KEYWORD}" in the company description` && /Clay pull's excluded keyword/.test(hit.note), JSON.stringify(hit));
  const clear = await ex({ description: `Not ${E_KEYWORD}ish at all.` });
  check("... no whole-word match: clear, naming how many of the Clay pull's keywords were checked", clear.status === "empty" && /Clay pull's \d+ excluded keywords/.test(clear.note), JSON.stringify(clear));
  const badRun = await ex({ clay_run: "not-a-pull" });
  check("... a row naming no real pull: an error, never a pass", badRun.status === "error", JSON.stringify(badRun));
  const office = (offices, over = {}) => COMPANY_ACTIONS.client_office.run({ inputs: { offices: offices ? JSON.stringify(offices) : "", hq_only: "true", clay_id: "880000001", ...over }, table: { client_tag: E_TAGS.main }, row: null, db: pool });
  const inside = await office([{ street: "", city: "Springfield", state: "Illinois", country: "United States", postal_code: "", hq: true }]);
  check("the head office Clay gave, inside the client's area: Inside, saying Clay was asked for head offices", inside.display === "Inside" && /The head office \(Clay was asked for head offices only\)/.test(inside.note), JSON.stringify(inside));
  const outside = await office([{ street: "", city: "Peoria", state: "Arizona", country: "United States", postal_code: "", hq: true }]);
  check("... outside: Outside (head office)", outside.display === "Outside (head office)" && /Clay was asked for head offices only/.test(outside.note) && !/LinkedIn pull/.test(outside.note), JSON.stringify(outside));
  const none2 = await office(null);
  check("... no location: Can't tell, saying Clay gave none (not AI Ark)", none2.display === "Can't tell" && /^Clay gave no location/.test(none2.note), JSON.stringify(none2));
  check("a Clay row projects as LinkedIn (Clay) on the Companies tab; the others as before",
    companySummaryV2({ source: CLAY_LABELS.companies, company: "X" }).source === "LinkedIn (Clay)" && companySummaryV2({ source: "LinkedIn companies (AI Ark)" }).source === "LinkedIn (AI Ark)" &&
      companySummaryV2({ source: "AI Ark pull" }).source === "AI Ark");
  check("clayRunsFor lists the client's newest pulls, newest first", (await clayRunsFor(pool, { tag: E_TAGS.dupe, kind: "companies" })).length >= 3);
}


// ── P. Find People from LinkedIn (Clay) on the stand-in (local database) ────
// Made-up clients (tags CLTEST_PE...) with a people row of LinkedIn settings
// (Clay lists for people: titles, people a company 2, places, keywords), the
// made-up originals, people runs, company pulls and the Clay searches on for
// them only (put back at the end). People records are made up (linkedin.example
// addresses, .cltest.example domains).

// PE4: part P7c's run-2 pages.
const P_TAGS = [`${CL}PE1`, `${CL}PE2`, `${CL}PE3`, `${CL}PE4`];
eMade.tags.push(...P_TAGS);
const ALL_TAGS = () => [...Object.values(E_TAGS), ...P_TAGS];

async function pClient(tag, { places = [SPRINGFIELD_IL], perCompany = 2, keywords = [E_KEYWORD] } = {}) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, NULL)`, [tag, `Clay test ${tag.slice(CL.length)}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', '{}', false, now())`,
    [tag, JSON.stringify(places)]
  );
  const lists = {
    titles: ["Facilities Manager", "Office Manager", "Owner"], title_mode: "SMART", exclude_titles: ["intern"], seniority: [], departments: [],
    employee_bands: [{ start: 1, end: 200 }], employee_size_unknown: false, industries: ["facilities services"], exclude_industries: [], people_per_company: perCompany,
    not_sent: [], renamed: [],
  };
  await pool.query(
    `INSERT INTO client_linkedin_settings (client_tag, kind, include_locations, exclude_locations, exclude_keywords, source, clay_filters)
     VALUES ($1, 'people', $2, '[]', $3, 'manual', $4)`,
    [tag, JSON.stringify(places), keywords, JSON.stringify(lists)]
  );
  eMade.variants.push(await seedFixtureVariant(pool, tag));
}

/** People runs on or off, for the made-up people clients only. */
async function pPeople({ enabled = true, tags = P_TAGS } = {}) {
  await pool.query(`UPDATE enrich_settings SET value = value || $2::jsonb WHERE key = $1`, ["people_pipeline", JSON.stringify({ enabled, tags })]);
}

const pStart = (tag, opts = {}) =>
  inTx(pool, (c) => startClayPull(c, { tag, kind: "people", mode: "live", size: 40, createdBy: null, worker: eWorker(), ...opts }));

/** A made-up Clay person at a made-up company (co), working there now. */
function fakePerson(i, over = {}) {
  const { co = i, company = `Made-up People Co ${over.co ?? i}`, domain = `pco${over.co ?? i}.cltest.example`, title = "Facilities Manager", ...rest } = over;
  void co;
  return {
    clay_profile_id: 770_000_000 + i,
    name: `Person${i} Cltest`,
    first_name: `Person${i}`,
    last_name: "Cltest",
    linkedin_url: `https://www.linkedin.example/in/cltest-person-${i}/`,
    location: { name: "Springfield, Illinois, United States", city: "Springfield", state_or_province: "Illinois" },
    matched_experiences: [{ company, title, location: "Springfield, Illinois", start_date: "2020-01", end_date: null, company_domain: domain, is_current: true }],
    ...rest,
  };
}

/** A row of a client's table with its input cells (a P#1 object kept as one), as a pull writes it. */
async function pRow(tableId, rowKey, cells, { status = "done" } = {}) {
  const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', $3) RETURNING id`, [tableId, rowKey, status]);
  for (const [k, v] of Object.entries(cells)) {
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [r.id, k, tableId, JSON.stringify(v)]);
  }
  return Number(r.id);
}
const pRaw = async (rowId) => Object.fromEntries((await all(`SELECT column_key, value FROM enrich_cells WHERE row_id = $1`, [rowId])).map((c) => [c.column_key, c.value]));

async function partP() {
  const [T1, T2, T3, T4] = P_TAGS;
  for (const t of P_TAGS) await pClient(t);
  await eSwitches({ tags: ALL_TAGS(), extra: { page_size: 25 } });

  section("P1. A Find People Start's refusals: people runs off, the client not on them (nothing written)");
  const before = (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1)`, [`${CL}PE`])).n;
  await pPeople({ enabled: false });
  let r = await pStart(T1);
  check("people runs off: refused (people_off), in plain words", r.code === "people_off" && /People runs are off/.test(r.error) && r.status === 409, JSON.stringify(r));
  await pPeople({ tags: [T2] });
  r = await pStart(T1);
  check("the client not on the people runs' list: refused (people_not_listed)", r.code === "people_not_listed", JSON.stringify(r));
  await pPeople();
  check("... nothing written", (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1)`, [`${CL}PE`])).n === before);

  section("P2. A Start: the People table with the Clay inputs, two deliveries, the queued pull with its role queries");
  const S = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  const plan = await inTx(pool, async (c) => clayPlan(c, { tag: T1, kind: "people", settings: S }));
  const started = await pStart(T1, { version: plan.version });
  const run = started.run;
  check("queued: kind people, its People table and its Companies table, people a company and the tracks kept, one query per role",
    run?.status === "queued" && run.kind === "people" && run.table_id && run.companies_table_id && run.table_id !== run.companies_table_id && run.company_source_id &&
      run.filters.people_per_company === 2 && run.filters.tracks?.order?.length === 3 && run.filters.version === plan.version && run.filters.lists_from === "clay" &&
      run.queries.length === plan.plan.queries.length && run.queries.every((q) => q.text.startsWith("select from people") && /\nlimit 2 by clay_company_id$/.test(q.text) && q.role),
    JSON.stringify(started).slice(0, 600));
  const tableKinds = await all(`SELECT id, kind, template FROM enrich_tables WHERE id = ANY($1::uuid[])`, [[run.table_id, run.companies_table_id]]);
  check("... the tables are the client's People (pipeline) and Companies (pipeline) tables",
    tableKinds.find((t) => t.id === run.table_id)?.template === "people_v1" && tableKinds.find((t) => t.id === run.companies_table_id)?.template === "companies_v2");
  const pcols = await all(`SELECT key, kind, inputs FROM enrich_columns WHERE table_id = $1`, [run.table_id]);
  const pc = (k) => pcols.find((x) => x.key === k);
  check("the People table has person_clay_id and clay_run as inputs before the first Clay row; rule_match reads clay_run; the database check reads a Clay row's own domain",
    pc("person_clay_id")?.kind === "input" && pc("clay_run")?.kind === "input" && pc("rule_match")?.inputs?.clay_run === "{{clay_run}}" &&
      String(pc("in_database")?.inputs?.domain ?? "").includes(`{{found_by}} === "clay"`), JSON.stringify(pcols.filter((x) => ["person_clay_id", "clay_run", "rule_match"].includes(x.key))));
  const srcs = await all(`SELECT id, table_id, kind, label, meta FROM enrich_sources WHERE id = ANY($1::uuid[])`, [[run.source_id, run.company_source_id]]);
  check("two deliveries, kind clay: the people on the People table, their companies on the Companies table",
    srcs.find((x) => x.id === run.source_id)?.label === CLAY_LABELS.people && srcs.find((x) => x.id === run.source_id)?.table_id === run.table_id &&
      srcs.find((x) => x.id === run.company_source_id)?.label === CLAY_LABELS.peopleCompanies && srcs.find((x) => x.id === run.company_source_id)?.table_id === run.companies_table_id &&
      srcs.every((x) => x.kind === "clay" && x.meta.clay_run_id === run.id), JSON.stringify(srcs));
  r = await pStart(T1);
  check("a second people Start while one is open: refused (pull_active)", r.code === "pull_active" &&
    /already has a Find People from LinkedIn \(Clay\) pull going/.test(r.error), JSON.stringify(r));

  // What the client already holds: an AI Ark company with one usable person (room 2 - 1), an AI Ark person by
  // LinkedIn address, and a person by name at a company.
  const heldCoId = await pRow(run.companies_table_id, "aiark:cltest-held-co", { company: "Held Co", domain: "held-co.cltest.example", client_tag: T1 });
  const heldPersonId = await pRow(run.table_id, "aiark:cltest-held-person", {
    find_people_from_linkedin_company_url: { name: "Held Person", last_name: "Person", latest_experience_title: "Owner", latest_experience_company: "Held Co",
      url: "https://www.linkedin.example/in/cltest-person-held/", location_name: "Springfield, Illinois, United States", domain: "held-co.cltest.example" },
    company_row: String(heldCoId), client_tag: T1, found_by: "aiark", stage: "bought",
  });
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', true, 'Approved email')`,
    [heldPersonId, heldCoId, run.table_id, T1]
  );
  await pRow(run.table_id, "aiark:cltest-same-name", {
    find_people_from_linkedin_company_url: { name: "Same Name", last_name: "Name", latest_experience_title: "Owner", latest_experience_company: "Made-up People Co 9",
      url: "", location_name: "", domain: "pco9.cltest.example" },
    client_tag: T1, found_by: "aiark", stage: "bought",
  });

  section("P3. Slices: held People rows with P#1 from Clay's record, a company row for each, the dedupe and the room a company");
  const g = scriptedRig({
    pages: [
      [
        fakePerson(1, { co: 1 }), fakePerson(2, { co: 1 }), fakePerson(3, { co: 1 }), // room 2 at a new company: the third is past it
        fakePerson(4, { company: "Held Co", domain: "held-co.cltest.example" }), fakePerson(5, { company: "Held Co", domain: "held-co.cltest.example" }), // room 2 - 1 held
        fakePerson(6, { linkedin_url: "https://linkedin.example/in/cltest-person-held" }), // held by LinkedIn address
        fakePerson(7, { name: "Same Name", first_name: "Same", last_name: "Name", co: 9 }), // held by name at the company
        fakePerson(8, { clay_profile_id: null }), fakePerson(1, { co: 1 }), fakePerson(10, { matched_experiences: [] }), // skipped: no id, twice, no company
        fakePerson(11, { company: "Nodomain Co", domain: null }), // written: its company row keyed by name
      ],
      [fakePerson(12, { co: 1 }), fakePerson(1, { co: 1 }), fakePerson(13, { co: 13 })],
    ],
  });
  await eSlice(run.id, g.clientFor);
  let row = await eRun(run.id);
  check("slice 1: the search made (free), 25 asked (the allowance not read yet), 11 read: 4 new, 2 already held, 2 past the room, 3 skipped",
    g.script.asked[0] === 25 && row.fetched === 11 && row.written === 4 && row.already_held === 2 && row.over_room === 2 && row.skipped === 3 && row.seen_before === 0 &&
      row.progress.skipped_why?.no_id === 1 && row.progress.skipped_why?.twice === 1 && row.progress.skipped_why?.no_company === 1 && row.progress.companies_made === 2,
    JSON.stringify({ asked: g.script.asked, f: row.fetched, w: row.written, h: row.already_held, o: row.over_room, s: row.skipped, p: row.progress }));
  const prow = await all(`SELECT id, row_key, run_status, source_id FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, 'clay:') ORDER BY row_key`, [run.table_id]);
  check("the People rows: keyed clay:<clay_profile_id>, held (the people release queues them), in the pull's delivery",
    same(prow.map((x) => x.row_key), ["clay:770000001", "clay:770000002", "clay:770000004", "clay:770000011"]) && prow.every((x) => x.run_status === "held" && x.source_id === run.source_id),
    JSON.stringify(prow));
  const crow = await all(`SELECT id, row_key, run_status, source_id FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, 'clay-co:') ORDER BY row_key`, [run.companies_table_id]);
  check("the company rows built from their jobs: one a company the client lacked (by domain, else by name), queued, in the companies' delivery; none for Held Co",
    same(crow.map((x) => x.row_key), ["clay-co:name:nodomain co", "clay-co:pco1.cltest.example"]) && crow.every((x) => x.run_status === "queued" && x.source_id === run.company_source_id),
    JSON.stringify(crow));
  const p1 = await pRaw(prow[0].id);
  check("P#1 (the source object) from the record: the current job's title and company, the LinkedIn address, the place, the bare domain",
    same(p1.find_people_from_linkedin_company_url, { name: "Person1 Cltest", last_name: "Cltest", latest_experience_title: "Facilities Manager", latest_experience_company: "Made-up People Co 1",
      url: "https://www.linkedin.example/in/cltest-person-1/", location_name: "Springfield, Illinois, United States", domain: "pco1.cltest.example" }), JSON.stringify(p1.find_people_from_linkedin_company_url));
  const co1 = crow.find((x) => x.row_key === "clay-co:pco1.cltest.example");
  check("... and the rest: found_by clay, stage found, the Clay id and pull, the person's own place written, the company website and its company row",
    p1.found_by === "clay" && p1.stage === "found" && p1.person_clay_id === "770000001" && p1.clay_run === run.id && p1.written_city === "Springfield" && p1.written_state === "Illinois" &&
      p1.person_country === "United States" && p1.company_website === "https://pco1.cltest.example" && p1.company_row === String(co1?.id) && p1.source === CLAY_LABELS.people &&
      p1.client_tag === T1 && ["facility_office", "operations", "ceo", undefined].includes(p1.track), JSON.stringify(p1));
  const p4 = await pRaw(prow.find((x) => x.row_key === "clay:770000004").id);
  check("a person at a company the client already has (any source, by domain) goes under that row; no new company row", p4.company_row === String(heldCoId), JSON.stringify(p4.company_row));
  const c1cells = await pRaw(co1.id);
  check("the built company row: its name, domain, website, the person's place (any office counts: no hq_only, no Clay id), the pull and the source",
    c1cells.company === "Made-up People Co 1" && c1cells.domain === "pco1.cltest.example" && c1cells.website === "https://pco1.cltest.example" &&
      JSON.parse(c1cells.offices).every((o) => o.hq === false && o.state === "Illinois") && !("hq_only" in c1cells) && !("clay_id" in c1cells) &&
      c1cells.clay_run === run.id && c1cells.source === CLAY_LABELS.peopleCompanies && c1cells.client_tag === T1, JSON.stringify(c1cells));
  const outc = await all(`SELECT clay_id, outcome, company_key, name_key, linkedin_key FROM clay_client_records WHERE client_tag = $1 AND kind = 'people' ORDER BY clay_id`, [T1]);
  const oc = (id) => outc.find((x) => x.clay_id === String(770_000_000 + id));
  check("which client got which person: written, past the room, already held, skipped, with the dedupe keys",
    oc(1)?.outcome === "written" && oc(3)?.outcome === "over_room" && oc(5)?.outcome === "over_room" && oc(6)?.outcome === "already_held" && oc(7)?.outcome === "already_held" &&
      oc(10)?.outcome === "skipped" && oc(1).company_key === "pco1.cltest.example" && oc(1).name_key === "person1 cltest|pco1.cltest.example" &&
      oc(1).linkedin_key === "linkedin.example/in/cltest-person-1" && oc(11)?.company_key === "name:nodomain co" && outc.length === 9,
    JSON.stringify(outc));
  check("the registry holds each person once", (await one(`SELECT count(*)::int AS n FROM clay_records WHERE kind = 'people' AND first_run_id = $1`, [run.id])).n === 9);
  await eDrive(run.id, g.clientFor);
  row = await eRun(run.id);
  check("slice 2 and on: one more past the room at a company the pull's own held rows fill, its own person again already held, one new; then every role query runs out",
    row.status === "done" && row.fetched === 14 && row.written === 5 && row.over_room === 3 && row.already_held === 3 && row.progress.companies_made === 3 &&
      row.stop_reason === "All matches pulled: Clay had no more people for these searches." && (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE source_id = $1`, [run.source_id])).n === 5,
    JSON.stringify({ st: row.status, f: row.fetched, w: row.written, o: row.over_room, h: row.already_held, sr: row.stop_reason, q: row.progress.query, n: row.queries.length }));
  // As the sheet lists it from the poll's fields (CLAY_RUN_FIELDS): each query's job type with its words, what each read, how each ended.
  const pWords = await sheetWords();
  const listedP = (await clayRunsFor(pool, { tag: T1, kind: "people" })).find((x) => x.id === run.id);
  const roleWords = new Map((run.filters.sent?.roles ?? []).map((x) => [x.role, x.label]));
  const jobTypes = new Set(row.queries.map((q) => q.role)).size;
  const byJob = listedP ? pWords.jobTypeWords(listedP) : null;
  check("the sheet lists it: each query's job type with the words it was planned with, 14 read in all, every search ended; All 14 matches read, the bar full, each job type (all)",
    listedP?.query_roles?.length === row.queries.length && listedP.query_roles.every((q, i) => q.role === row.queries[i].role && q.label === roleWords.get(q.role)) &&
      Object.values(listedP.read ?? {}).reduce((n, x) => n + x, 0) === 14 && row.queries.every((_, i) => listedP.ended?.[i] === "no_more_results") &&
      pWords.runParts(listedP, CLAY_SIZE_MAX)[0] === "All 14 matches read" && !pWords.runParts(listedP, CLAY_SIZE_MAX).includes("Clay has more") && pWords.runPct(listedP) === 100 &&
      (jobTypes < 2 ? byJob === null : Boolean(byJob?.startsWith("By job type: ")) && !/so far|Clay has more|not read/.test(byJob ?? "") && (byJob?.match(/\(all\)/g) ?? []).length === jobTypes),
    JSON.stringify({ roles: listedP?.query_roles, read: listedP?.read, ended: listedP?.ended, byJob }));
  const ds = await all(`SELECT id, received, created FROM enrich_sources WHERE id = ANY($1::uuid[])`, [[run.source_id, run.company_source_id]]);
  check("the deliveries get their counts at the finish: people read and made, companies made",
    ds.find((x) => x.id === run.source_id)?.received === 14 && ds.find((x) => x.id === run.source_id)?.created === 5 && ds.find((x) => x.id === run.company_source_id)?.created === 3,
    JSON.stringify(ds));

  section("P4. The people release queues them while the client is on people runs, and only then");
  await pPeople({ tags: [T2] });
  await releaseHeldPeopleRows(pool);
  const stillHeld = (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1 AND run_status = 'held'`, [run.table_id])).n;
  await pPeople();
  const rel = await releaseHeldPeopleRows(pool);
  const queued = await one(`SELECT count(*) FILTER (WHERE run_status = 'queued')::int AS q, count(*) FILTER (WHERE run_status = 'held')::int AS h FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, 'clay:')`, [run.table_id]);
  check("off for the client: they stay held; on: queued for the row loop", stillHeld === 5 && rel.released >= 5 && queued.q === 5 && queued.h === 0, JSON.stringify({ stillHeld, rel, queued }));

  section("P5. A second pull: the held LinkedIn addresses left out in the query; an earlier pull's person, the room weighed again");
  const second = (await pStart(T1)).run;
  check("its queries leave out the client's newest held LinkedIn addresses (the earlier Clay people and the AI Ark one), before the people a company",
    second.queries.every((q) => /\n  and clay\.exclude_people_identifiers\(\(.*"https:\/\/www\.linkedin\.example\/in\/cltest-person-1".*\)\)\nlimit 2 by clay_company_id$/s.test(q.text) &&
      q.text.includes(`"https://www.linkedin.example/in/cltest-person-held"`)), second.queries[0].text.slice(-400));
  const g2 = scriptedRig({ pages: [[fakePerson(1, { co: 1 }), fakePerson(3, { co: 1 }), fakePerson(14, { co: 14 })], [fakePerson(15, { co: 15 })]] });
  await eSlice(second.id, g2.clientFor);
  const s2 = await eRun(second.id);
  const rec3 = await one(`SELECT outcome, seen_count FROM clay_client_records WHERE client_tag = $1 AND kind = 'people' AND clay_id = '770000003'`, [T1]);
  check("an earlier pull's person: seen before; one past the room then is weighed again (still past it: the company's two are still being worked); a new one written",
    s2.seen_before === 1 && s2.over_room === 1 && s2.written === 1 && rec3?.outcome === "over_room" && rec3.seen_count === 2, JSON.stringify({ s2: { sb: s2.seen_before, o: s2.over_room, w: s2.written }, rec3 }));
  const sid = s2.queries[0]?.search_id;
  g2.state.searches.get(sid).expired = true;
  await eSlice(second.id, g2.clientFor);
  const s2b = await eRun(second.id);
  const remade = s2b.queries[0];
  check("an expired search (404) is made again with this pull's own LinkedIn addresses first, still before the people a company",
    remade?.remade === 1 && remade.search_id === null && /clay\.exclude_people_identifiers\(\("https:\/\/www\.linkedin\.example\/in\/cltest-person-(1|3|14)"/.test(remade.text) &&
      /\nlimit 2 by clay_company_id$/.test(remade.text) && s2b.fetched === 3, JSON.stringify(remade ? { r: remade.remade, t: remade.text.slice(-300) } : null));
  await cancelClayRun(pool, { id: second.id });

  section("P6. The room frees once a person there is worked with no usable email");
  const p2row = (await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = 'clay:770000002'`, [run.table_id])).id;
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [p2row]);
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', false, 'No email yet')`,
    [p2row, co1.id, run.table_id, T1]
  );
  const third = (await pStart(T1)).run;
  const g3 = scriptedRig({ pages: [[fakePerson(16, { co: 1 }), fakePerson(17, { co: 1 })]] });
  await eSlice(third.id, g3.clientFor);
  const s3 = await eRun(third.id);
  check("pco1: one person still being worked, one worked with no email: room for one, the next past it", s3.written === 1 && s3.over_room === 1, JSON.stringify({ w: s3.written, o: s3.over_room }));
  const p16 = await pRaw((await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = 'clay:770000016'`, [run.table_id])).id);
  check("... under the company row the first pull built (no second row for the same domain)", p16.company_row === String(co1.id) &&
    (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1 AND row_key = 'clay-co:pco1.cltest.example'`, [run.companies_table_id])).n === 1);
  await cancelClayRun(pool, { id: third.id });

  section("P7. heldPeople, and a lead run's stamp on both kinds of row");
  const hp = await heldPeople(pool, { tag: T1, tableId: run.table_id, demo: false, limit: 4 });
  check("heldPeople: the table's newest addresses first, then earlier Clay pulls', each once (https://www. and the key), at most the limit",
    hp.length === 4 && new Set(hp).size === 4 && hp.every((u) => u.startsWith("https://www.linkedin.example/in/")), JSON.stringify(hp));
  const link = { id: randomUUID(), step: "people_linkedin" };
  const stampRun = (await pStart(T3, { clientRun: link, size: 25 })).run;
  const g4 = scriptedRig({ pages: [[fakePerson(30, { co: 30 })]] });
  await eSlice(stampRun.id, g4.clientFor);
  const stamped = await all(
    `SELECT row_key, client_run_id FROM enrich_rows WHERE (table_id = $1 AND source_id = $2) OR (table_id = $3 AND source_id = $4)`,
    [stampRun.table_id, stampRun.source_id, stampRun.companies_table_id, stampRun.company_source_id]
  );
  check("a people pull a lead run started stamps its People rows and the company rows it built with the run's id",
    stamped.length === 2 && stamped.every((x) => x.client_run_id === link.id) && stampRun.filters.client_run?.id === link.id, JSON.stringify(stamped));
  await cancelClayRun(pool, { id: stampRun.id });

  section("P7b. Run 2: heldPeopleAt (a batch's left-out addresses, its companies' people first), and rule_match reading a run-2 pull's keywords");
  // Three company rows of T1's; under the first, two people who finished (each with its contact); under the second, one
  // still held (no contact yet); under the third, one who finished. Clay records at the second's domain (live, and a
  // demo one), and one of the pull asking (atRun).
  const atCo = (key) => pRow(run.companies_table_id, `cltest-at:${key}`, { company: `At Co ${key}`, domain: `cltest-at-${key}.example`, client_tag: T1 });
  const [coA, coB, coC] = [await atCo("a"), await atCo("b"), await atCo("c")];
  const atPerson = (key, companyRow, { status = "done", cell = "find_people_from_linkedin_company_url" } = {}) => {
    const url = `https://www.linkedin.example/in/cltest-at-${key}/`;
    return pRow(run.table_id, `cltest-at:${key}`, { [cell]: cell === "find_people_from_linkedin_company_url" ? { name: `At ${key}`, url } : url, company_row: String(companyRow), client_tag: T1, found_by: "clay" }, { status });
  };
  const pA1 = await atPerson("a1", coA);
  const pA2 = await atPerson("a2", coA);
  const pC1 = await atPerson("c1", coC);
  for (const [pid, cid] of [[pA1, coA], [pA2, coA], [pC1, coC]]) {
    await pool.query(`INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', false, 'No email yet')`, [pid, cid, run.table_id, T1]);
  }
  await atPerson("b1", coB, { status: "held", cell: "person_linkedin_url" });
  const atRun = randomUUID();
  const atRec = (id, domain, { demo = false, lastRun = null, minsAgo = 0 } = {}) =>
    pool.query(
      `INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, last_run_id, outcome, domain, linkedin_key, last_seen_at)
       VALUES ($1, 'people', $2, $3, $4, 'written', $5, $6, now() - make_interval(mins => $7::int))`,
      [T1, id, demo, lastRun, domain, `linkedin.example/in/${id}`, minsAgo]
    );
  await atRec("cltest-at-rec-b", "cltest-at-b.example", { minsAgo: 5 });
  await atRec("cltest-at-rec-demo", "cltest-at-b.example", { demo: true });
  await atRec("cltest-at-own", "cltest-elsewhere.example", { lastRun: atRun, minsAgo: 600 });
  const u = (k) => `https://www.linkedin.example/in/${k}`;
  const batchAt = { tag: T1, peopleTableId: run.table_id, rowIds: [coA, coB], domains: ["cltest-at-a.example", "CLTEST-AT-B.example "], runId: atRun };
  const hpa = await heldPeopleAt(pool, { ...batchAt, limit: 30 });
  const c1At = hpa.indexOf(u("cltest-at-c1"));
  check("heldPeopleAt: the batch's companies' people first, newest row first (finished, through their contact, or still held), then Clay records at its domains, then this pull's own, then the newest the client holds",
    same(hpa.slice(0, 5), [u("cltest-at-b1"), u("cltest-at-a2"), u("cltest-at-a1"), u("cltest-at-rec-b"), u("cltest-at-own")]) && hpa.length > 5 && hpa.length <= 30 &&
      new Set(hpa).size === hpa.length && (c1At === -1 || c1At >= 5) && hpa.every((x) => x.startsWith("https://www.linkedin.example/in/")),
    JSON.stringify(hpa.slice(0, 8)));
  check("... never a demo pull's record for a live pull (and the other way round), at most the limit, nothing when the limit is 0",
    !hpa.includes(u("cltest-at-rec-demo")) && same(await heldPeopleAt(pool, { ...batchAt, limit: 2 }), [u("cltest-at-b1"), u("cltest-at-a2")]) &&
      (await heldPeopleAt(pool, { ...batchAt, limit: 0 })).length === 0 &&
      (await heldPeopleAt(pool, { ...batchAt, demo: true, limit: 30 })).includes(u("cltest-at-rec-demo")) &&
      !(await heldPeopleAt(pool, { ...batchAt, demo: true, limit: 30 })).includes(u("cltest-at-rec-b")));
  check("... with no company rows or domains: heldPeople's own order (this pull's own first)",
    same(await heldPeopleAt(pool, { tag: T1, peopleTableId: run.table_id, runId: atRun, limit: 6 }), await heldPeople(pool, { tag: T1, tableId: run.table_id, demo: false, limit: 6, runId: atRun })) &&
      (await heldPeopleAt(pool, { tag: T1, peopleTableId: run.table_id, runId: atRun, limit: 6 }))[0] === u("cltest-at-own"));

  // A run-2 pull of T1's: its parts from its people plan and rules, its filters through clayRunFilters (check issue 7).
  const S7 = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  const p7 = await inTx(pool, (c) => clayPlan(c, { tag: T1, kind: "people", settings: S7 }));
  const tg7 = await one(`SELECT countries, include_locations FROM client_targeting WHERE client_tag = $1`, [T1]);
  const parts7 = atCompaniesParts(p7.plan, tg7, (await geoFor(pool)).geo, S7, { tag: T1, effective: p7.effective });
  const q7 = atCompaniesQueries({ parts: parts7, rows: [{ row_id: coA, domain: "cltest-at-a.example" }, { row_id: coB, domain: "cltest-at-b.example" }] });
  const filters7 = atCompaniesRunFilters({ effective: p7.effective, plan: p7.plan, parts: parts7, version: p7.version, recheckDays: S7.clay_search.at_companies.recheck_days, queries: q7.queries });
  check("T1's run 2: its rules' country kept to its own state (Illinois), one query a role (T3: its companies in the job's block); its filters keep the pull's keyword union (its own keyword with the rest), the lists and the version",
    same(parts7.places, [{ country: "United States", states: ["Illinois"] }]) && parts7.blockers.length === 0 && q7.queries.length === parts7.roles.length &&
      q7.queries.every((q) => q.text.includes(`\nwhere (location_country = "United States" and location_state in ("Illinois"))\n  and experiences.any(\n    is_current = true\n    and company.domain in ("cltest-at-a.example", "cltest-at-b.example")\n`) &&
        !q.text.includes("filter_to_companies")) && filters7.keywords.union.includes(E_KEYWORD) &&
      same(filters7.keywords.union, p7.plan.keywords.union) && filters7.version === p7.version && filters7.lists_from === "clay" && filters7.phase === "at_companies" &&
      filters7.recheck_days === 90, JSON.stringify({ places: parts7.places, b: parts7.blockers, n: q7.queries.length }));
  const c7 = await pool.connect();
  try {
    await c7.query("BEGIN");
    const { rows: [pull7] } = await c7.query(
      `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, table_id, companies_table_id, filters, finished_at)
       VALUES ($1, 'people', 'demo', 'done', 10, $2, $3, $4, now()) RETURNING id`,
      [T1, run.table_id, run.companies_table_id, JSON.stringify(filters7)]
    );
    resetClientChecks();
    const ex7 = (inputs) => CLIENT_ACTIONS.client_exclusions.run({
      inputs: { company: "At Co a", industry: "Facilities Services", description: "", clay_run: pull7.id, ...inputs }, table: { client_tag: T1 }, row: null, db: c7,
    });
    const hit7 = await ex7({ description: `We are a ${E_KEYWORD} business.` });
    const clear7 = await ex7({ description: "A made-up firm." });
    check("a run-2 row's rule_match reads its pull's keywords (filters.keywords.union through its clay_run): the client's own keyword is caught after the pull, the rest clear",
      hit7.status === "done" && hit7.display === `Excluded keyword "${E_KEYWORD}" in the company description` && /Clay pull's excluded keyword/.test(hit7.note) &&
        clear7.status === "empty" && /Clay pull's \d+ excluded keywords/.test(clear7.note), JSON.stringify({ hit7, clear7 }));
  } finally {
    await c7.query("ROLLBACK").catch(() => {});
    c7.release();
    resetClientChecks();
  }

  await partP7c(T4);

  section("P8. The routes for people: the panel's plan by role, a Start, the poll");
  const { T, route, call } = loader();
  const setup = await route("clay/search/setup");
  const runs = await route("clay/search/runs");
  T.worker = {
    id: "routes-test", online: true, seconds_ago: 2,
    info: { capabilities: ["company_runs", "pipeline_v2", "clay_search"], clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } } },
  };
  T.role = "manager";
  const ps = await call(setup.GET, { query: { tag: T2, kind: "people" } });
  const pb = ps.body;
  check("a manager reads the people panel: built, switched on (people runs, company pulls and Clay), the default size for people (200), no table yet",
    ps.status === 200 && pb.built === true && pb.kind === "people" && pb.label === CLAY_LABELS.people && pb.blocked === null && pb.sizes.default === 200 && pb.table === null && !safeJson(pb).includes(KEY),
    JSON.stringify({ st: ps.status, b: pb?.blocked, size: pb?.sizes, err: pb?.error ?? pb?.planError }));
  check("... the plan: titles by role, people a company, the person's places, each query's text",
    pb.plan?.people?.roles?.length >= 1 && pb.plan.people.perCompany === 2 && pb.plan.people.titleMode === "SMART" && pb.plan.people.excludeTitles.includes("intern") &&
      pb.plan.queries.every((q) => q.text.startsWith("select from people") && q.role) && pb.plan.sent.places.some((x) => /Springfield/.test(x)) && pb.plan.blockers.length === 0,
    JSON.stringify(pb?.plan).slice(0, 500));
  T.audits = [];
  const st = await call(runs.POST, { body: { tag: T2, kind: "people", mode: "live", size: 25, version: pb.plan.version } });
  check("a people Start: 201, kind people, its audit line names Find People", st.status === 201 && st.body.run?.kind === "people" &&
    T.audits.some((a) => a.action === "clay_search_run" && a.details.includes(CLAY_LABELS.people) && a.details.includes(T2)), JSON.stringify(st.body));
  const poll = await call(runs.GET, { query: { tag: T2, kind: "people" } });
  check("the poll for people lists it", poll.status === 200 && poll.body.runs[0]?.id === st.body.run.id && poll.body.runs[0].kind === "people");
  const ps2 = await call(setup.GET, { query: { tag: T2, kind: "people" } });
  check("... and the panel now names the client's People table", ps2.body.table === st.body.run.table_id);
  await cancelClayRun(pool, { id: st.body.run.id });
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  T.role = null;
}

/**
 * P7c: run 2's pages through the engine, for a made-up people client (`tag`). The pull is made from a people pull, so
 * each batch is exactly the rows a check names (P2b starts one as the Find People sheet does): its queries made run 2's
 * for a batch of the client's own company rows (atCompaniesQueries, the first role) and its filters run 2's
 * (atCompaniesRunFilters). Each row's office
 * cell is the company pipeline's own answer (client_office). Pages are scripted, then the stand-in answers run 2 itself
 * in Clay's real shape (no company_domain, no is_current).
 */
async function partP7c(tag) {
  section("P7c. Run 2's pages: each person matched back to a company asked about and written under it (its office the written place), other_company counted and not written");
  const S = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  const plan = await inTx(pool, (c) => clayPlan(c, { tag, kind: "people", settings: S }));
  const tg = await one(`SELECT countries, include_locations FROM client_targeting WHERE client_tag = $1`, [tag]);
  const parts = atCompaniesParts(plan.plan, tg, (await geoFor(pool)).geo, S, { tag, effective: plan.effective });
  /**
   * A people pull of the client's (its tables and deliveries made), its queries and filters then made run 2's for `rows`,
   * with the companies it asks about as a Start writes them (createClayRun's filters.companies).
   */
  const atPull = async (rows, made = null) => {
    const run = made ?? (await pStart(tag, { size: 40 })).run;
    const q = atCompaniesQueries({ parts, role: parts.roles[0].role, rows });
    const filters = atCompaniesRunFilters({ effective: plan.effective, plan: plan.plan, parts, version: plan.version, recheckDays: 90, queries: q.queries });
    await pool.query(`UPDATE clay_runs SET queries = $2, filters = $3 WHERE id = $1`,
      [run.id, JSON.stringify(q.queries.map((x) => ({ ...x, search_id: null }))), JSON.stringify({ ...filters, companies: { asked: rows.length, waiting: 0, counts: null } })]);
    return eRun(run.id);
  };
  const first = (await pStart(tag, { size: 40 })).run;
  const coTable = first.companies_table_id;
  const officeIn = (city) => ({ street: "1 Made-up Street", city, state: "Illinois", country: "United States", postal_code: "", hq: true });
  /** A company row of the client's, as the company pipeline leaves it (done), with its office cell as client_office answers it. */
  const target = async (key, name, city = "Springfield") => {
    const domain = `cltest-r2${key}.example`;
    const offices = JSON.stringify([officeIn(city)]);
    const office = await COMPANY_ACTIONS.client_office.run({ inputs: { offices }, table: { client_tag: tag }, row: null, db: pool });
    const id = await pRow(coTable, `cltest-r2:${key}`, { company: name, domain, website: `https://${domain}`, offices, client_tag: tag, office: office.value });
    return { row_id: id, domain, name, inside: office.value?.inside === true };
  };
  const tA = await target("a", "Rtwo Alpha Facilities LLC");
  const tB = await target("b", "Rtwo Bravo Cleaning");
  const tC = await target("c", "Rtwo Charlie Services Inc.");
  const tD = await target("d", "Rtwo Delta Facilities");
  const tE = await target("e", "Rtwo Echo Group");
  const tF = await target("f", "Rtwo Foxtrot", "Peoria"); // its office outside the client's area (Springfield only)
  const tG = await target("g", "Rtwo Golf Partners");
  const tH = await target("h", "Rtwo Golf Partners LLC"); // the same name as G once normalized
  const batch = [tA, tB, tC, tD, tE, tF, tG, tH];
  const run = await atPull(batch.map((t) => ({ row_id: t.row_id, domain: t.domain })), first);
  check("the pull made run 2's: one query of the first role asking about the 8 rows by domain in the job's block, beside is_current = true (T3), its filters phase at_companies; the offices as client_office answers them",
    run.filters.phase === "at_companies" && run.queries.length === 1 && same(run.queries[0].rows, batch.map((t) => t.row_id)) &&
      run.queries[0].text.includes(`experiences.any(\n    is_current = true\n    and company.domain in ("${tA.domain}", `) && asksCurrentJob(run.queries[0].text) &&
      batch.every((t) => t.inside === (t !== tF)),
    JSON.stringify({ phase: run.filters.phase, n: run.queries.length, inside: batch.map((t) => t.inside), text: run.queries[0]?.text.slice(0, 300) }));

  // Clay's schema allows company_domain and is_current on a matched job (fakePerson's), but the probe saw neither on
  // any person: clayShape is a job as Clay really sends it.
  const clayShape = (company, over = {}) => ({ company, title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2021-03", end_date: "", ...over });
  const job = (company, domain, over = {}) => ({ company, title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2020-01", end_date: null, company_domain: domain, is_current: true, ...over });
  const g = scriptedRig({
    pages: [[
      fakePerson(901, { company: "Rtwo Alpha", domain: tA.domain }), // the domain tier: under A
      fakePerson(902, { company: "Rtwo Alpha", domain: tA.domain }), // ... a second at A: past the room (one a company)
      fakePerson(903, { company: "Rtwo Bravo", domain: `us.${tB.domain}` }), // the registrable tier: under B
      fakePerson(904, { matched_experiences: [clayShape("RTWO CHARLIE SERVICES")], location: { name: "Chicago, Illinois, United States", city: "Chicago", state_or_province: "Illinois" } }), // Clay's shape, by name: C
      fakePerson(905, { company: "Rtwo Side Job", domain: "side-r2.cltest-other.example" }), // at none of them: other_company (none)
      fakePerson(906, { matched_experiences: [job("Rtwo Delta", tD.domain, { start_date: "2015-01", end_date: "2019-06", is_current: false }), job("Rtwo Elsewhere", "elsewhere-r2.cltest-other.example")] }), // a job they left at D: past_job
      fakePerson(907, { company: "Rtwo Echo", domain: tE.domain, location: { name: "Toronto, Ontario, Canada", city: "Toronto", state_or_province: "Ontario" } }), // under E, living abroad
      fakePerson(908, { company: "Rtwo Foxtrot", domain: tF.domain, location: { name: "Decatur, Illinois, United States", city: "Decatur", state_or_province: "Illinois" } }), // F's office outside
      fakePerson(909, { matched_experiences: [clayShape("Rtwo Golf Partners")] }), // G and H by name: a tie, other_company
      fakePerson(911, { matched_experiences: [clayShape("Rtwo Delta Facilities, LLC")] }), // Clay's shape: D by name (one suffix cut); no is_current, current as the query asked
      fakePerson(912, { matched_experiences: [clayShape("Rtwo Echo Group", { end_date: "2024-06" })] }), // an end month: a job they left at E, past_job
    ]],
  });
  await eSlice(run.id, g.clientFor);
  const r2 = await eRun(run.id);
  check("one page: 11 read, 6 written, 1 past the room (one a company), 4 skipped as other_company (two past jobs, a tie, none); the tiers counted; no company row built; the pull done",
    r2.status === "done" && r2.fetched === 11 && r2.written === 6 && r2.over_room === 1 && r2.skipped === 4 && r2.seen_before === 0 && r2.already_held === 0 &&
      r2.progress.skipped_why?.other_company === 4 && r2.progress.skipped_why?.no_company === 0 && Number(r2.progress.companies_made ?? 0) === 0 &&
      same(r2.progress.matched, { domain: 4, registrable: 1, name: 2, past_job: 2, tie: 1, none: 1 }),
    JSON.stringify({ st: r2.status, f: r2.fetched, w: r2.written, o: r2.over_room, s: r2.skipped, p: r2.progress }));
  // The Find People sheet's list (the poll's fields, start.mjs CLAY_RUN_FIELDS' at, in src/lib/clay/sheet.ts's words).
  const sheet = await sheetWords();
  const listed = (await clayRunsFor(pool, { tag, kind: "people" })).find((x) => x.id === run.id);
  check("the sheet lists it as run 2, with its own label and counts: 8 companies asked, 11 people found, 6 written, 4 at another company (not written), 1 past the room, nothing else skipped",
    listed?.phase === "at_companies" && sheet.runChip(listed) === "At its companies" && sheet.runLabel(listed) === CLAY_LABELS.peopleAtCompanies &&
      listed.at?.companies === 8 && listed.at.other_company === 4 && listed.at.found === 0 && listed.at.refused === 0 && listed.at.roles === parts.roles.length &&
      listed.at.role?.key === parts.roles[0].role && listed.at.role.label === parts.roles[0].label && listed.at.role.at === 1 &&
      same(sheet.runParts(listed), ["Asked about 8 companies", "11 people found", "6 written", "4 at another company (not written)", "1 past the people a company"]) &&
      sheet.runPct(listed) === 100 &&
      sheet.lastAtWords(listed).includes("): asked about 8 companies, 11 people found, 6 written, 4 at another company (not written), 1 past the people a company. Every role asked:"),
    JSON.stringify({ at: listed?.at, parts: listed ? sheet.runParts(listed) : null, last: listed ? sheet.lastAtWords(listed) : null }));
  const rowOf = async (i) => one(`SELECT id, run_status, source_id FROM enrich_rows WHERE table_id = $1 AND row_key = $2`, [run.table_id, `clay:${770_000_000 + i}`]);
  /** @type {Record<number, any>} */
  const w = {};
  for (const i of [901, 903, 904, 907, 908, 911]) {
    const r = await rowOf(i);
    w[i] = r ? { ...r, c: await pRaw(r.id) } : null;
  }
  check("run-2 people land under the row asked about (company_row), held, in the pull's delivery, with the run-2 label and the pull",
    w[901]?.c.company_row === String(tA.row_id) && w[903]?.c.company_row === String(tB.row_id) && w[904]?.c.company_row === String(tC.row_id) &&
      w[907]?.c.company_row === String(tE.row_id) && w[908]?.c.company_row === String(tF.row_id) && w[911]?.c.company_row === String(tD.row_id) &&
      Object.values(w).every((x) => x?.run_status === "held" && x.source_id === run.source_id && x.c.source === CLAY_LABELS.peopleAtCompanies && x.c.found_by === "clay" &&
        x.c.clay_run === run.id),
    JSON.stringify(Object.fromEntries(Object.entries(w).map(([k, x]) => [k, x && { row: x.c.company_row, st: x.run_status, src: x.c.source }]))));
  check("... written at the office (Springfield, Illinois), their own place kept in person_* (Chicago; Toronto, Canada) and in P#1",
    w[901]?.c.written_city === "Springfield" && w[901]?.c.written_state === "Illinois" && w[904]?.c.written_city === "Springfield" && w[904]?.c.written_state === "Illinois" &&
      w[904]?.c.person_city === "Chicago" && w[904]?.c.find_people_from_linkedin_company_url.location_name === "Chicago, Illinois, United States" &&
      w[907]?.c.written_city === "Springfield" && w[907]?.c.written_state === "Illinois" && w[907]?.c.person_country === "Canada" && w[907]?.c.person_state === "Ontario" &&
      w[911]?.c.written_city === "Springfield" && w[911]?.c.written_state === "Illinois",
    JSON.stringify({ 904: w[904]?.c, 907: { wc: w[907]?.c.written_city, pc: w[907]?.c.person_country } }));
  const so = (i) => w[i]?.c.find_people_from_linkedin_company_url ?? {};
  check("... P#1's job and the website are the asked company's (B's domain, not Clay's us. one; by name, Clay's name for the job with the row's domain)",
    so(903).domain === tB.domain && w[903]?.c.company_website === `https://${tB.domain}` && so(903).latest_experience_company === "Rtwo Bravo" &&
      so(904).domain === tC.domain && so(904).latest_experience_company === "RTWO CHARLIE SERVICES" && w[904]?.c.company_website === `https://${tC.domain}` &&
      so(911).domain === tD.domain && so(911).latest_experience_company === "Rtwo Delta Facilities, LLC" && so(911).latest_experience_title === "Facilities Manager" &&
      w[911]?.c.company_website === `https://${tD.domain}`,
    JSON.stringify({ 903: so(903), 904: so(904), 911: so(911) }));
  check("... a row whose office is no longer inside (F, in Peoria): the person's own place written, so in_area judges where they live",
    w[908]?.c.written_city === "Decatur" && w[908]?.c.written_state === "Illinois" && w[908]?.c.company_row === String(tF.row_id), JSON.stringify(w[908]?.c));
  const notWritten = await all(`SELECT row_key FROM enrich_rows WHERE table_id = $1 AND row_key = ANY($2::text[])`, [run.table_id, [902, 905, 906, 909, 912].map((i) => `clay:${770_000_000 + i}`)]);
  const builtRows = (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1 AND (source_id = $2 OR starts_with(row_key, 'clay-co:'))`, [coTable, run.company_source_id])).n;
  check("other_company and past the room are not written; no clay-co company row is built", notWritten.length === 0 && builtRows === 0, JSON.stringify({ notWritten, builtRows }));
  const recs = await all(`SELECT clay_id, outcome, row_id, domain, company_key, name_key FROM clay_client_records WHERE client_tag = $1 AND kind = 'people' ORDER BY clay_id`, [tag]);
  const rec = (i) => recs.find((x) => x.clay_id === String(770_000_000 + i));
  check("which client got which person: the asked company's domain and company key on a run-2 record (B's, not Clay's us. one; D's by name); other_company with the person's own job's",
    rec(901)?.outcome === "written" && rec(901).domain === tA.domain && rec(901).row_id === String(w[901]?.id) && rec(902)?.outcome === "over_room" && rec(902).domain === tA.domain &&
      rec(903)?.outcome === "written" && rec(903).domain === tB.domain && rec(903).company_key === tB.domain && rec(903).name_key === `person903 cltest|${tB.domain}` &&
      rec(904)?.domain === tC.domain && rec(911)?.domain === tD.domain && rec(911).company_key === tD.domain &&
      rec(905)?.outcome === "other_company" && rec(905).domain === "side-r2.cltest-other.example" && rec(905).row_id === null &&
      rec(906)?.outcome === "other_company" && rec(906).domain === "elsewhere-r2.cltest-other.example" && rec(909)?.outcome === "other_company" &&
      rec(909).domain === null && rec(909).company_key === "name:rtwo golf partners" && rec(912)?.outcome === "other_company" && rec(912).company_key === "name:rtwo echo group" &&
      recs.length === 11,
    JSON.stringify(recs));
  const atB = await heldPeopleAt(pool, { tag, peopleTableId: run.table_id, domains: [tB.domain], limit: 3 });
  const atD = await heldPeopleAt(pool, { tag, peopleTableId: run.table_id, rowIds: [tD.row_id], limit: 1 });
  check("... so heldPeopleAt finds a run-2 person by the asked company's domain, and under its row (the next query of B or D leaves them out first)",
    atB[0] === "https://www.linkedin.example/in/cltest-person-903" && same(atD, ["https://www.linkedin.example/in/cltest-person-911"]), JSON.stringify({ atB, atD }));
  check("the engine's log names the run-2 label", eLogs.some((l) => l.startsWith(`${CLAY_LABELS.peopleAtCompanies} pull ${run.id.slice(0, 8)} (${tag}): done`)),
    JSON.stringify(eLogs.slice(-3)));

  section("P7c (2). Weighed again (fix 6): a later run 1 writes a person first seen as other_company, past the room or with no company; the record takes the written row's keys");
  const r1 = (await pStart(tag, { size: 40 })).run;
  const g1 = scriptedRig({
    pages: [
      [
        fakePerson(905, { company: "Rtwo Side Job", domain: "side-r2.cltest-other.example" }), // other_company in run 2: written now, at their own company
        fakePerson(902, { company: "Rtwo Newjob", domain: "newjob-r2.cltest-other.example" }), // past the room in run 2, at a new job now: written there
        fakePerson(910, { matched_experiences: [] }), // no company: skipped
        fakePerson(901, { company: "Rtwo Alpha", domain: tA.domain }), // written by run 2: seen before
      ],
      [fakePerson(910, { company: "Rtwo Late Co", domain: "late-r2.cltest-other.example" })], // the same person, with a company now: written
    ],
  });
  const d1 = await eDrive(r1.id, g1.clientFor);
  check("run 1: the other_company person, the one past the room and the one with no company before are written; the run-2 person seen before",
    d1.status === "done" && !d1.filters.phase && d1.written === 3 && d1.seen_before === 1 && d1.skipped === 1 && d1.over_room === 0 && d1.already_held === 0 &&
      d1.progress.skipped_why?.no_company === 1 && !("other_company" in (d1.progress.skipped_why ?? {})) && !d1.progress.matched && d1.progress.companies_made === 3,
    JSON.stringify({ st: d1.status, w: d1.written, sb: d1.seen_before, s: d1.skipped, o: d1.over_room, h: d1.already_held, p: d1.progress }));
  const recs1 = await all(`SELECT clay_id, outcome, row_id, domain, company_key, name_key FROM clay_client_records WHERE client_tag = $1 AND kind = 'people' ORDER BY clay_id`, [tag]);
  const rec1 = (i) => recs1.find((x) => x.clay_id === String(770_000_000 + i));
  const p905 = await rowOf(905);
  check("... their records now say written, with the row; one written now takes the keys of the row it was written as (902: its new job, not A's)",
    rec1(905)?.outcome === "written" && rec1(905).row_id === String(p905?.id) && rec1(905).domain === "side-r2.cltest-other.example" &&
      rec1(902)?.outcome === "written" && rec1(902).domain === "newjob-r2.cltest-other.example" && rec1(902).company_key === "newjob-r2.cltest-other.example" &&
      rec1(902).name_key === "person902 cltest|newjob-r2.cltest-other.example" && rec1(910)?.outcome === "written" && rec1(910).domain === "late-r2.cltest-other.example" &&
      rec1(901)?.outcome === "written" && rec1(901).domain === tA.domain && rec1(901).row_id === String(w[901]?.id) && rec1(912)?.outcome === "other_company",
    JSON.stringify(recs1.filter((x) => ["770000901", "770000902", "770000905", "770000910", "770000912"].includes(x.clay_id))));
  const p905c = p905 ? await pRaw(p905.id) : {};
  check("... the run-1 way: under a company row built from their job, their own place written, the people label",
    p905c.source === CLAY_LABELS.people && p905c.written_city === "Springfield" &&
      (await one(`SELECT row_key FROM enrich_rows WHERE id = $1`, [Number(p905c.company_row)]))?.row_key === "clay-co:side-r2.cltest-other.example",
    JSON.stringify(p905c));

  section("P7c (3). The stand-in's own run 2 through the engine, in Clay's real shape (no company_domain, no is_current): each variant matched back by name, or not");
  /** @type {Array<{ row_id: number, domain: string, name: string, inside: boolean }>} */
  const sv = [];
  for (const k of ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]) sv.push(await target(k, demoCompanyName(`cltest-r2${k}.example`)));
  const run3 = await atPull(sv.map((t) => ({ row_id: t.row_id, domain: t.domain })));
  const clk = clock();
  const tx = createClayDemoTransport({ key: KEY, matches: 250, resetsAt: RESET });
  tx.state.atVariants = ["name", "name_variant", "other_name", "abroad", "out_of_state", "past_job", "nobody", "name"];
  const standIn = createClay({ key: KEY, transport: tx, rps: 5, wait: clk.wait, now: clk.now });
  const d3 = await eDrive(run3.id, () => ({ client: standIn }));
  const w3 = await all(`SELECT r.id, c.value #>> '{}' AS company_row FROM enrich_rows r JOIN enrich_cells c ON c.row_id = r.id AND c.column_key = 'company_row'
                         WHERE r.table_id = $1 AND r.source_id = $2 ORDER BY r.id`, [run3.table_id, run3.source_id]);
  check("7 people for 8 companies (one has nobody): by its name, by Clay's \", LLC\" spelling, abroad, out of state and the last written under their company; Clay's own name and a job with an end month other_company",
    d3.status === "done" && d3.fetched === 7 && d3.written === 5 && d3.skipped === 2 && d3.progress.skipped_why?.other_company === 2 &&
      same(d3.progress.matched, { domain: 0, registrable: 0, name: 5, past_job: 1, tie: 0, none: 1 }) &&
      same(w3.map((x) => x.company_row), [sv[0], sv[1], sv[3], sv[4], sv[7]].map((t) => String(t.row_id))),
    JSON.stringify({ st: d3.status, f: d3.fetched, w: d3.written, s: d3.skipped, m: d3.progress.matched, rows: w3 }));
  const at3 = async (t) => {
    const r = w3.find((x) => x.company_row === String(t.row_id));
    return r ? pRaw(r.id) : {};
  };
  const abroad = await at3(sv[3]);
  const away = await at3(sv[4]);
  check("... the one abroad and the one out of state written at the office (Springfield, Illinois), their own place kept (Canada; Ohio), so in_area still reads their country",
    abroad.written_city === "Springfield" && abroad.written_state === "Illinois" && abroad.person_country === "Canada" &&
      away.written_city === "Springfield" && away.written_state === "Illinois" && away.person_state === "Ohio" && away.person_country === "United States",
    JSON.stringify({ abroad, away }));
}

// ── P1b-P8b. Run 2 started from the Find People sheet (who "companies") ────
// Made-up clients (tags CLTEST_R2...) with pClient's people lists, their
// pipeline tables made by ensurePipelineTables, and company rows as the company
// pipeline leaves them (a summary that passes, in_area, held_people, a domain),
// people under some of them, and asks rows. All of it is removed at the end
// (eCleanup, which removes the made-up clients' asks rows too).

const R2_TAGS = { main: `${CL}R2A`, noplace: `${CL}R2B`, route: `${CL}R2C` };
eMade.tags.push(...Object.values(R2_TAGS));
const R2_ALL = Object.values(R2_TAGS);

/** The worker as a run-2 Start reads it: eWorker's, and it runs run 2 (clay_at_companies). */
const r2Worker = (over = {}) => eWorker({ capabilities: ["company_runs", "pipeline_v2", "clay_search", CLAY_AT_COMPANIES_CAPABILITY], ...over });
const r2Start = (tag, opts = {}) =>
  inTx(pool, (c) => startClayPull(c, { tag, kind: "people", who: "companies", mode: "live", size: 40, createdBy: null, worker: r2Worker(), ...opts }));
/** What a client's Starts wrote: its pulls, their deliveries, its asks rows. */
const r2Written = (tag) =>
  one(
    `SELECT (SELECT count(*) FROM clay_runs WHERE client_tag = $1)::int AS runs,
            (SELECT count(*) FROM enrich_sources s JOIN enrich_tables t ON t.id = s.table_id WHERE t.client_tag = $1 AND s.kind = 'clay')::int AS sources,
            (SELECT count(*) FROM clay_company_asks WHERE client_tag = $1)::int AS asks`,
    [tag]
  );
const r2Ask = (rowId) => one(`SELECT * FROM clay_company_asks WHERE company_row_id = $1 AND demo = false`, [rowId]);
const r2Domain = (n) => `cltest-r2-${n}.example`;

/**
 * A company row of a client's Companies (pipeline) table as the pipeline leaves one run 2 asks about: done, its summary
 * passing, in_area, held_people counted 0, a domain, a name (each overridable; domain null: none).
 */
async function r2Company(tables, tag, n, over = {}) {
  const o = { status: "done", passes: true, inArea: true, held: 0, domain: r2Domain(n), company: `Madeup Rtwo Firm ${n}`, ...over };
  const id = await pRow(tables.companies, `cltest-r2:${n}`, {
    company: o.company, domain: o.domain ?? "", in_area: o.inArea, held_people: { count: o.held }, description: "A made-up firm.", client_tag: tag,
  }, { status: o.status });
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, industry, passes, never_contact, outcome)
     VALUES ($1, $2, $3, 'Google Maps', $4, $5, 'Widget Making', $6, false, 'No general email found')`,
    [id, tables.companies, tag, o.company, o.domain, o.passes]
  );
  return id;
}

/** The worker's heartbeat as the routes read it: online, holding the Clay key, run 2's capability unless `caps` says otherwise. */
const r2Heartbeat = (caps = ["company_runs", "pipeline_v2", "clay_search", CLAY_AT_COMPANIES_CAPABILITY]) => ({
  id: "routes-test", online: true, seconds_ago: 2, info: { capabilities: caps, clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } } },
});
/** A client's Find People sheet as a manager reads it (GET /api/clay/search/setup, the worker r2Heartbeat's); the routes' stand-ins put back after. */
async function r2Sheet(tag, caps) {
  const { T: RT, route, call } = loader();
  const setup = await route("clay/search/setup");
  const was = { worker: RT.worker, role: RT.role };
  RT.worker = r2Heartbeat(caps);
  RT.role = "manager";
  try {
    return await call(setup.GET, { query: { tag, kind: "people" } });
  } finally {
    RT.worker = was.worker;
    RT.role = was.role;
  }
}

/** A person as Clay returns one for run 2: the matched job's company by name only (no company_domain, no is_current). */
const r2Person = (i, company) => ({
  ...fakePerson(i),
  matched_experiences: [{ company, title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2020-01", end_date: null }],
});

async function partR2() {
  const T = R2_TAGS.main;
  for (const t of R2_ALL) await pClient(t, t === R2_TAGS.noplace ? { places: [] } : {});
  const switches = (over = {}) => eSwitches({ tags: [...ALL_TAGS(), ...R2_ALL], ...over, extra: { page_size: 25, ...(over.extra ?? {}) } });
  await switches();
  await pPeople({ tags: [...P_TAGS, ...R2_ALL] });
  const tables = await inTx(pool, (c) => ensurePipelineTables(c, T));
  const settingsNow = async () => settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  /** Run 2's plan for a client, as a Start reads it (no held addresses), with the people plan it came from. */
  const r2Plan = (tag, opts = {}) =>
    inTx(pool, async (c) => {
      const settings = await settingsNow();
      const people = await clayPlan(c, { tag, kind: "people", settings });
      return { people, at: await atCompaniesPlan(c, { tag, settings, people, held: "none", ...opts }) };
    });

  section("P1b. Run 2 (who companies, the Find People sheet's choice): a Start's refusals, each in plain words, nothing written");
  check("who is places (run 1, the default) or companies (run 2)", same(CLAY_WHO, ["places", "companies"]));
  // A run 1 going first: run 2 is refused while any people pull of the client is open.
  const run1 = (await pStart(T, { size: 25 })).run;
  let r = await r2Start(T);
  check("a Find People pull (run 1) going: refused (pull_active), naming it", r.code === "pull_active" && r.status === 409 &&
    /already has a Find People from LinkedIn \(Clay\) pull going/.test(r.error), JSON.stringify(r));
  await cancelClayRun(pool, { id: run1.id });
  const before = await r2Written(T);
  r = await r2Start(T, { who: "elsewhere" });
  const rKind = await r2Start(T, { kind: "companies" });
  check("who must be places or companies, and companies is for Find People only (400 who)",
    r.status === 400 && r.code === "who" && rKind.status === 400 && rKind.code === "who" && /Only Find People from LinkedIn \(Clay\)/.test(rKind.error), JSON.stringify([r, rKind]));
  await pPeople({ enabled: false, tags: [...P_TAGS, ...R2_ALL] });
  r = await r2Start(T);
  await pPeople({ tags: [...P_TAGS, ...R2_ALL] });
  await switches({ clay: false });
  const rOff = await r2Start(T);
  await switches();
  check("the switches as run 1's: people runs off (people_off), the Clay searches off (clay_off)", r.code === "people_off" && rOff.code === "clay_off", JSON.stringify([r, rOff]));
  r = await r2Start(T, { worker: r2Worker({ online: false }) });
  const rOld = await r2Start(T, { worker: eWorker() });
  check("the worker off: refused (worker_offline); one that doesn't list clay_at_companies: refused (409 worker_at_companies), in plain words",
    r.code === "worker_offline" && rOld.status === 409 && rOld.code === "worker_at_companies" && /can't look for people at a client's own companies yet/.test(rOld.error) &&
      /Deploy the latest worker first/.test(rOld.error) && rOld.error === atCompaniesWorkerRefusal(false)?.error && atCompaniesWorkerRefusal(true) === null, JSON.stringify([r, rOld]));
  await recordClayPause(pool, { workspaceId: E_WS, message: "Not enough data credits." });
  r = await r2Start(T);
  await clearClayPause(pool, { workspaceId: E_WS });
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 800, remaining: 200, resets_at: RESET }) });
  const rRoom = await r2Start(T, { size: 60 });
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  check("Clay paused after a 402 (clay_paused, Clay's words) and Clay's reserve (clay_quota, the largest allowed: 50), as run 1's",
    r.code === "clay_paused" && /Not enough data credits/.test(r.error) && rRoom.code === "clay_quota" && rRoom.largest === 50, JSON.stringify([r, rRoom]));
  r = await r2Start(T);
  check("no company passes the client's rules yet: refused (409 no_companies), in plain words",
    r.status === 409 && r.code === "no_companies" && r.error === "There is no company to ask Clay about, so nothing was started: none of CLTEST_R2A's companies passes its rules with its office inside its area yet.",
    JSON.stringify(r));
  // Four companies that pass, each left out: a lead held there, no domain, someone being worked, asked 10 days ago.
  await r2Company(tables, T, 1, { held: 1 });
  await r2Company(tables, T, 2, { domain: null });
  const busy = await r2Company(tables, T, 3);
  await pRow(tables.people, "cltest-r2p:busy", { company_row: String(busy), client_tag: T }, { status: "held" });
  const recent = await r2Company(tables, T, 4);
  await pool.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at)
     VALUES ($1, false, $2, $3, '{}', 2, 'settled', 'all_roles', now() - interval '10 days')`,
    [recent, T, r2Domain(4)]
  );
  r = await r2Start(T);
  check("... every company that passes left out: refused (no_companies), each reason with how many",
    r.code === "no_companies" && r.error ===
      "There is no company to ask Clay about, so nothing was started: of CLTEST_R2A's 4 companies that pass its rules, 1 has no website domain, 1 already has a good person lead, 1 has someone still being worked, 1 was asked in the last 90 days, or has had every role asked.",
    JSON.stringify(r));
  // The Find People sheet before anyone clicks (GET /api/clay/search/setup, src/lib/clay/sheet.ts's words).
  const sheet = await sheetWords();
  const none = (await r2Sheet(T)).body;
  const noneWords =
    "There is no company to ask Clay about: of CLTEST_R2A's 4 companies that pass its rules, 1 has no website domain, 1 already has a good person lead, 1 has someone still being worked, 1 was asked in the last 90 days, or has had every role asked.";
  const leftWords = ["1 has no website domain", "1 already has a good person lead", "1 has someone still being worked", "1 was asked in the last 90 days, or has had every role asked"];
  const noneRefusal = (who) => sheet.startRefusal({ setup: none, who, mode: "live", size: 25, quota: none.quota.live, runs: none.runs });
  check("... the Find People sheet shows it before a Start: none of the 4 qualifies, each reason with how many in the refusal's words (atCompaniesLeftOut), run 2 refused in those words less \"so nothing was started\", run 1 not",
    none.atCompanies?.counts?.ready === 0 && none.atCompanies.counts.passing === 4 && none.atCompanies.askedMost === 0 &&
      same(none.atCompanies.leftOut.map((x) => x.reason), ["noDomain", "goodLead", "inWork", "recent"]) && same(none.atCompanies.leftOut.map((x) => x.words), leftWords) &&
      same(atCompaniesLeftOut(none.atCompanies.counts, { recheckDays: 90 }).map((x) => x.words), leftWords) && same(none.atCompanies.blockers, [noneWords]) &&
      noneRefusal("companies") === noneWords && noneRefusal("places") === null &&
      same(sheet.qualifyWords(none.atCompanies, T), { head: "0 of CLTEST_R2A's 4 companies that pass its rules qualify now.", leftOut: leftWords }) &&
      sheet.atSizeWords(none.atCompanies, 25) === null,
    JSON.stringify({ at: none.atCompanies && { counts: none.atCompanies.counts, leftOut: none.atCompanies.leftOut, blockers: none.atCompanies.blockers }, r: [noneRefusal("companies"), noneRefusal("places")] }));
  check("... the words for one company, and several of one reason",
    atCompaniesNoneRefusal("cltest_x", { passing: 1, firstPass: 0, noDomain: 0, goodLead: 0, inWork: 0, overlap: 0, recent: 0, blocked: 0, shared: 1, ready: 0, resuming: 0 }).error ===
      "There is no company to ask Clay about, so nothing was started: of the one company of CLTEST_X's that passes its rules, 1 shares its domain with another of the client's companies." &&
      atCompaniesNoneRefusal("CLTEST_X", { passing: 3, firstPass: 3, noDomain: 0, goodLead: 0, inWork: 0, overlap: 0, recent: 0, blocked: 0, shared: 0, ready: 0, resuming: 0 }).error.endsWith(
        "of CLTEST_X's 3 companies that pass its rules, 3 are still in their first pass."));
  // Not counted in time: another session holds clay_company_asks, so the read waits past its own limit and answers null.
  const locker = await pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE clay_company_asks IN ACCESS EXCLUSIVE MODE");
    r = await r2Start(T, { atCompaniesTimeoutMs: 300 });
  } finally {
    await locker.query("ROLLBACK").catch(() => {});
    locker.release();
  }
  check("the companies not counted within the read's own limit: refused (503 not_counted), never read as none",
    r.status === 503 && r.code === "not_counted" && /could not be counted in time/.test(r.error), JSON.stringify(r));
  r = await r2Start(T, { version: "an old version" });
  check("a version other than the page's: 409 changed", r.code === "changed" && r.changed === true, JSON.stringify(r));
  // A client with no places: run 1 is blocked, run 2 is not (its countries come from the rules); with no country, it is.
  const B = R2_TAGS.noplace;
  const tablesB = await inTx(pool, (c) => ensurePipelineTables(c, B));
  const bRow = await r2Company(tablesB, B, 1);
  const b1 = await pStart(B);
  const bPlan = (await r2Plan(B)).at;
  await pool.query(`UPDATE client_targeting SET countries = '{}' WHERE client_tag = $1`, [B]);
  const b2 = await r2Start(B);
  await pool.query(`UPDATE client_targeting SET countries = '{US}' WHERE client_tag = $1`, [B]);
  check("a client with no places: run 1 blocked (no places), run 2 not (the whole of its rules' country, its one company asked); rules naming no country: run 2 blocked (400), with why",
    b1.code === "blocked" && /no places/.test(b1.error) && bPlan.refusal === null && same(bPlan.parts.places, [{ country: "United States", states: null }]) &&
      same(bPlan.asked, [bRow]) && b2.status === 400 && b2.code === "blocked" && /name no country/.test(b2.error), JSON.stringify({ b1, bPlan: bPlan.refusal, b2 }));
  check("... none of them wrote anything (no pull, delivery or asks row beyond the one made here)",
    same(await r2Written(T), { ...before, asks: before.asks + 1 }) && same(await r2Written(B), { runs: 0, sources: 0, asks: 0 }),
    JSON.stringify([before, await r2Written(T), await r2Written(B)]));
  const bStart = await r2Start(B);
  check("... and the client with no places starts run 2: its one company asked, anywhere in its rules' country",
    bStart.run?.status === "queued" && bStart.run.filters.phase === "at_companies" && same(bStart.run.queries.map((q) => q.rows), [[bRow]]) &&
      bStart.run.queries[0].text.includes(`\nwhere location_country = "United States"\n  and experiences.any(`) && (await r2Ask(bRow))?.last_run_id === bStart.run.id,
    JSON.stringify(bStart.run ? bStart.run.queries.map((q) => q.text.slice(0, 120)) : bStart));
  await cancelClayRun(pool, { id: bStart.run?.id });

  section("P2b. A run-2 Start: the pull, its first queries and its companies' asks rows, written together");
  const ready = [];
  for (const n of [5, 6, 7, 8, 9]) ready.push(await r2Company(tables, T, n));
  // A person who finished at the third (no usable email: still no good lead), left out first in its query.
  const held7 = await pRow(tables.people, "cltest-r2p:held7", {
    find_people_from_linkedin_company_url: { name: "Held Seven", url: "https://www.linkedin.example/in/cltest-r2-held7/" }, company_row: String(ready[2]), client_tag: T, found_by: "clay",
  });
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', false, 'No email yet')`,
    [held7, ready[2], tables.people, T]
  );
  const { at: planned } = await r2Plan(T, { size: 3 });
  const roles = planned.parts.roles.map((x) => x.role);
  check("the client's roles, in order (at least two, so a round can carry on)", roles.length >= 2 && planned.refusal === null, JSON.stringify({ roles, refusal: planned.refusal }));
  const started = await r2Start(T, { size: 3, version: planned.version });
  const run = started.run;
  const firstQ = run?.queries?.[0];
  check("queued: a people pull, phase at_companies, run 2's version, its People and Companies tables, no second delivery (it builds no company row)",
    run?.status === "queued" && run.kind === "people" && run.size_requested === 3 && run.filters.phase === "at_companies" && run.filters.version === planned.version &&
      run.filters.version.startsWith(`${(await r2Plan(T)).people.version}|at:`) && run.table_id === tables.people && run.companies_table_id === tables.companies &&
      run.company_source_id === null, JSON.stringify(started).slice(0, 600));
  const src = await one(`SELECT table_id, kind, label, meta FROM enrich_sources WHERE id = $1`, [run.source_id]);
  check("its delivery: on the People table, labelled Find People from LinkedIn (Clay): at its companies",
    src?.table_id === tables.people && src.kind === "clay" && src.label === CLAY_LABELS.peopleAtCompanies && src.meta.clay_run_id === run.id && src.meta.phase === "at_companies",
    JSON.stringify(src));
  check("one query: the first role, batch 1, the 3 lowest rows of the 5 ready by their domains in the job's block (T3), the held person at the third left out first",
    run.queries.length === 1 && firstQ.role === roles[0] && firstQ.batch === 1 && same(firstQ.rows, ready.slice(0, 3)) && same(firstQ.domains, [5, 6, 7].map(r2Domain)) &&
      firstQ.text.includes(`experiences.any(\n    is_current = true\n    and company.domain in ("${r2Domain(5)}", "${r2Domain(6)}", "${r2Domain(7)}")\n`) &&
      /\n  and clay\.exclude_people_identifiers\(\("https:\/\/www\.linkedin\.example\/in\/cltest-r2-held7"/.test(firstQ.text) && firstQ.held >= 1 &&
      !firstQ.base.includes("exclude_people_identifiers") && firstQ.search_id === null && /\nlimit 1 by clay_company_id/.test(firstQ.text),
    JSON.stringify(firstQ ? { ...firstQ, text: firstQ.text.slice(0, 300) } : null));
  check("its filters: run 2's (the keyword union rule_match reads, recheck_days, batch_ids, the parts), the companies it asks (3) and leaves (2), and a note on those",
    run.filters.keywords.union.includes(E_KEYWORD) && run.filters.recheck_days === 90 && run.filters.batch_ids === 100 && run.filters.parts?.template === "T3" &&
      run.filters.people_per_company === 1 && same(run.filters.companies, { asked: 3, waiting: 2, counts: { ...planned.counts } }) && planned.counts.ready === 5 &&
      planned.counts.passing === 9 && run.filters.notes.some((n) => n.startsWith("2 more ready companies wait for a later pull")), JSON.stringify(run.filters.companies));
  const asks = await all(`SELECT * FROM clay_company_asks WHERE client_tag = $1 AND last_run_id = $2 ORDER BY company_row_id`, [T, run.id]);
  check("an asks row for each company asked: asking, this pull the last to ask, no role asked yet, the client's roles to ask, the domain sent; none for those left",
    asks.length === 3 && same(asks.map((a) => Number(a.company_row_id)), ready.slice(0, 3)) &&
      asks.every((a, i) => a.state === "asking" && a.demo === false && a.domain === r2Domain(5 + i) && a.roles_done.length === 0 && a.roles_total === roles.length &&
        a.settled_why === null && Date.now() - Date.parse(a.round_started_at) < 60_000) &&
      !(await r2Ask(ready[3])) && !(await r2Ask(ready[4])), JSON.stringify(asks));
  const counted = await atCompaniesCounts(pool, { tag: T, roles });
  r = await r2Start(T, { size: 3 });
  const r1b = await pStart(T, { size: 25 });
  check("while it is open: its companies are in another run (overlap), and another run 2 or a run 1 is refused (pull_active), naming run 2",
    counted?.overlap === 3 && counted.ready === 2 && r.code === "pull_active" && /already has a Find People from LinkedIn \(Clay\): at its companies pull going/.test(r.error) &&
      r1b.code === "pull_active" && /at its companies pull going/.test(r1b.error), JSON.stringify({ counted, r, r1b }));
  // The engine reads the pull the Start made: a person at the second company (by its name) goes under its row. The
  // search has more to give (a second page), so only the company that returned someone has its role marked.
  const g = scriptedRig({ pages: [[r2Person(901, "Madeup Rtwo Firm 6")], [r2Person(902, "Madeup Rtwo Firm 6")]] });
  await eSlice(run.id, g.clientFor);
  const ran = await eRun(run.id);
  const p901 = await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = 'clay:770000901'`, [tables.people]);
  check("the engine works it: the person Clay returns at the second company asked about is written under that row (matched by name)",
    ran.fetched === 1 && ran.written === 1 && ran.progress?.matched?.name === 1 && p901 && (await pRaw(p901.id)).company_row === String(ready[1]),
    JSON.stringify({ st: ran.status, f: ran.fetched, w: ran.written, m: ran.progress?.matched }));
  const [m5, m6, m7] = [await r2Ask(ready[0]), await r2Ask(ready[1]), await r2Ask(ready[2])];
  check("... in the page's own statement: the role marked asked at that company, its person kept as found; the others, whose search goes on, unmarked",
    same(m6?.roles_done, [roles[0]]) && Number(m6.found_row_id) === Number(p901?.id) && m6.state === "asking" && m6.last_asked_at !== null &&
      m5?.roles_done.length === 0 && m5.last_asked_at === null && m7?.roles_done.length === 0 && ran.progress?.at?.asked === 1 && ran.progress.at.found === 1,
    JSON.stringify({ m5, m6, m7, at: ran.progress?.at }));
  const going = (await clayRunsFor(pool, { tag: T, kind: "people" })).find((x) => x.id === run.id);
  check("... and the Find People sheet lists it while it goes: asking about the 3 companies its Start wrote, at the client's first role, someone new found at 1, 1 person found and written",
    sheet.isOpen(going ?? {}) && going.at?.companies === 3 && going.at.found === 1 && going.at.roles === roles.length && going.at.role?.key === roles[0] &&
      going.at.role.at === 1 && going.at.role.label === planned.parts.roles[0].label && going.at.other_company === 0 &&
      same(sheet.runParts(going), ["Asking about 3 companies", `role 1 of ${roles.length} (${planned.parts.roles[0].label})`, "1 person found", "1 written"]) &&
      sheet.runChip(going) === "At its companies",
    JSON.stringify({ st: going?.status, at: going?.at, parts: going ? sheet.runParts(going) : null }));
  await cancelClayRun(pool, { id: run.id });

  section("P2c. The next Start: a round carried on at its next role, a settled one begun again, a recent one left");
  // As the engine marks it when a search ends with nobody there: the first role asked at the first company. The second
  // has someone being worked (the person just written, its role marked by the engine above); the third is still asking
  // with no role marked (its search was cancelled before it ended).
  await pool.query(`UPDATE clay_company_asks SET roles_done = $2, last_asked_at = now() WHERE company_row_id = $1 AND demo = false`, [ready[0], [roles[0]]]);
  const first0 = await r2Ask(ready[0]);
  const old = await r2Company(tables, T, 10);
  await pool.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at, found_row_id, refused, round_started_at)
     VALUES ($1, false, $2, $3, $4, $5, 'settled', 'all_roles', now() - interval '120 days', 424242, 'made-up words', now() - interval '130 days')`,
    [old, T, r2Domain(10), roles, roles.length]
  );
  const next = (await r2Start(T, { size: 40 })).run;
  const qOf = (rowId) => next?.queries?.find((q) => q.rows.includes(rowId)) ?? null;
  const a0 = await r2Ask(ready[0]);
  const aOld = await r2Ask(old);
  check("the queries: the company carrying on its round asked its next role first; the others (one carrying on with no role marked, two new, one begun again) the first role, lowest row first",
    next?.queries.length === 2 && qOf(ready[0])?.role === roles[1] && same(qOf(ready[0])?.rows, [ready[0]]) && next.queries[0].role === roles[1] &&
      qOf(ready[2])?.role === roles[0] && same(qOf(ready[2])?.rows, [ready[2], ready[3], ready[4], old]) && !qOf(ready[1]) && !qOf(recent),
    JSON.stringify(next?.queries?.map((q) => ({ role: q.role, rows: q.rows }))));
  check("... its asks rows: the round carried on keeps its roles asked and its start, this pull now the last to ask",
    a0?.state === "asking" && same(a0.roles_done, [roles[0]]) && a0.round_started_at.getTime() === first0.round_started_at.getTime() && a0.last_run_id === next.id &&
      a0.roles_total === roles.length, JSON.stringify(a0));
  check("... the settled one begun again: no role asked, nothing found or refused, not settled, its round started now",
    aOld?.state === "asking" && aOld.roles_done.length === 0 && aOld.settled_why === null && aOld.settled_at === null && aOld.found_row_id === null && aOld.refused === null &&
      Date.now() - aOld.round_started_at.getTime() < 60_000 && aOld.last_run_id === next.id && aOld.roles_total === roles.length, JSON.stringify(aOld));
  check("... the one asked 10 days ago is left as it was", (await r2Ask(recent))?.state === "settled" && (await r2Ask(recent)).last_run_id === null);
  await cancelClayRun(pool, { id: next.id });

  section("P2d. Nothing written when it can't start: a company settled between the read and the lock, and a Start rolled back with its transaction");
  const was = await r2Written(T);
  r = await r2Start(T, {
    size: 40,
    onCompaniesRead: async () => {
      await pool.query(`UPDATE clay_company_asks SET state = 'settled', settled_why = 'found', settled_at = now() WHERE company_row_id = $1 AND demo = false`, [ready[0]]);
    },
  });
  check("a company carrying on its round settled by another session meanwhile: refused (409 companies_changed), in plain words, nothing written",
    r.status === 409 && r.code === "companies_changed" && /One of CLTEST_R2A's companies this pull would ask about was settled while it was being made/.test(r.error) &&
      same(await r2Written(T), was), JSON.stringify(r));
  await pool.query(`UPDATE clay_company_asks SET state = 'asking', settled_why = NULL, settled_at = NULL WHERE company_row_id = $1 AND demo = false`, [ready[0]]);
  const askedBefore = await all(`SELECT company_row_id, last_run_id FROM clay_company_asks WHERE client_tag = $1 ORDER BY 1`, [T]);
  const failed = await failure(inTx(pool, async (c) => {
    const s = await startClayPull(c, { tag: T, kind: "people", who: "companies", mode: "live", size: 40, worker: r2Worker() });
    throw Object.assign(new Error("rolled back on purpose"), { started: s });
  }));
  check("a Start whose transaction rolls back: its pull, delivery and asks rows go with it",
    failed?.message === "rolled back on purpose" && failed.started?.run?.id && !(await eRun(failed.started.run.id)) && same(await r2Written(T), was) &&
      same(await all(`SELECT company_row_id, last_run_id FROM clay_company_asks WHERE client_tag = $1 ORDER BY 1`, [T]), askedBefore),
    JSON.stringify({ msg: failed?.message, started: failed?.started?.code ?? failed?.started?.run?.id }));

  section("P2e. How many it asks (pure): the size, and the 100 queries a pull holds with every role still to ask");
  const fake = (n, from = 0, over = {}) =>
    Array.from({ length: n }, (_, i) => ({ row_id: 5000 + from + i, domain: `cltest-r2-many${from + i}.example`, company: null, resuming: false, roles_done: [], role: roles[0], ...over }));
  const one1 = { ...planned.parts, batchIds: 1 };
  const capped = atCompaniesFirst({ parts: one1, companies: fake(120), size: 1000 });
  const most = Math.floor(100 / roles.length);
  check("one company a query and every role still to ask: as many as 100 queries hold (the rest wait, with a note)",
    capped.asked.length === most && capped.queries.length === most && capped.queriesNeeded === most * roles.length && capped.waiting.length === 120 - most &&
      capped.notes.some((n) => n.startsWith(`${120 - most} more ready companies wait for a later pull`)) && capped.blockers.length === 0,
    JSON.stringify({ a: capped.asked.length, q: capped.queries.length, n: capped.queriesNeeded, w: capped.waiting.length }));
  const sized = atCompaniesFirst({ parts: planned.parts, companies: fake(120), size: 7 });
  check("... and never more companies than the size", sized.asked.length === 7 && sized.waiting.length === 113 && sized.queries.length === 1 && same(sized.asked, fake(7).map((c) => c.row_id)));
  const later = fake(10, 500, { resuming: true, roles_done: [roles[0]], role: roles[1] });
  const mixed = atCompaniesFirst({ parts: one1, companies: [...later, ...fake(120)], size: 1000 });
  const restMost = Math.floor((100 - 10 * (roles.length - 1)) / roles.length);
  check("... a round carried on takes its room first (its roles still to ask), the new ones the rest",
    mixed.queries.slice(0, 10).every((q) => q.role === roles[1]) && mixed.asked.length === 10 + restMost && mixed.queriesNeeded <= 100 && mixed.queries.length === 10 + restMost,
    JSON.stringify({ a: mixed.asked.length, q: mixed.queries.length, n: mixed.queriesNeeded }));
  check("the size offered: at_companies.run_size, or the people pulls' own when it is 0",
    atCompaniesDefaultSize(await settingsNow()) === 200 &&
      atCompaniesDefaultSize({ clay_search: { at_companies: { run_size: 0 }, run_sizes: { people: 123 } } }) === 123);

  section("P2f. The version: a title moves it, a new company never does; run 1's moves with neither run-2 setting");
  const v1 = await r2Plan(T);
  await r2Company(tables, T, 11);
  const v2 = await r2Plan(T);
  await pool.query(
    `UPDATE client_linkedin_settings SET clay_filters = jsonb_set(clay_filters, '{titles}', $2::jsonb) WHERE client_tag = $1 AND kind = 'people'`,
    [T, JSON.stringify(["Facilities Manager", "Office Manager", "Owner", "Building Manager"])]
  );
  const v3 = await r2Plan(T);
  await switches({ extra: { at_companies: { recheck_days: 30 } } });
  const v4 = await r2Plan(T);
  await switches({ extra: { at_companies: { recheck_days: 90 } } });
  check("a new company: the same version (the company list is never in it); a title: a new one; recheck_days: a new run-2 version, run 1's as it was",
    v1.at.version === v2.at.version && v2.at.counts.ready === v1.at.counts.ready + 1 && v3.at.version !== v2.at.version && v3.people.version !== v2.people.version &&
      v4.at.version !== v3.at.version && v4.people.version === v3.people.version && v1.at.version === atCompaniesVersion(v1.people.version, v1.at.parts, 90),
    JSON.stringify([v1.at.version, v2.at.version, v3.at.version, v4.at.version]));
  r = await r2Start(T, { version: v1.at.version });
  check("a Start with the version from before the title change: 409 changed, nothing written", r.code === "changed" && r.changed === true && same(await r2Written(T), was),
    JSON.stringify(r));

  section("P8b. The routes: run 2 on the Find People sheet (who companies)");
  const { T: RT, route, call } = loader();
  const setup = await route("clay/search/setup");
  const runs = await route("clay/search/runs");
  const C = R2_TAGS.route;
  const tablesC = await inTx(pool, (c) => ensurePipelineTables(c, C));
  for (const n of [1, 2, 3]) await r2Company(tablesC, C, n);
  const heartbeat = (caps) => ({
    id: "routes-test", online: true, seconds_ago: 2, info: { capabilities: caps, clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } } },
  });
  RT.worker = heartbeat(["company_runs", "pipeline_v2", "clay_search", CLAY_AT_COMPANIES_CAPABILITY]);
  RT.role = "manager";
  const s = await call(setup.GET, { query: { tag: C, kind: "people" } });
  const a = s.body?.atCompanies;
  check("the people panel reads run 2: its label and version, the companies counted (3 ready), the size offered (200), what it would ask, its sample query (T3), the worker ready",
    s.status === 200 && a?.label === CLAY_LABELS.peopleAtCompanies && a.version.startsWith(`${s.body.plan.version}|at:`) && a.counts?.ready === 3 && a.counts.passing === 3 &&
      a.sizes.default === 200 && a.sizes.max === 50000 && a.asked === 3 && a.waiting === 0 && a.firstQueries === 1 && a.queriesNeeded === a.roles.length &&
      a.sample?.companies === 3 && a.sample.text.includes(`company.domain in ("${r2Domain(1)}", "${r2Domain(2)}", "${r2Domain(3)}")`) && a.sample.role === a.roles[0]?.role &&
      same(a.places, ["Illinois (United States)"]) && a.recheckDays === 90 && a.batchIds === 100 && a.queryChars === 12000 && a.worker.ready === true &&
      s.body.worker.atCompanies === true && a.blockers.length === 0 && s.body.atCompaniesError === null && !safeJson(s.body).includes(KEY),
    JSON.stringify({ st: s.status, a: a ? { ...a, sample: a.sample ? { ...a.sample, text: a.sample.text.slice(0, 200) } : null } : null, err: s.body?.atCompaniesError }).slice(0, 900));
  check("... and what the Find People sheet shows of it: the state guard on, the most companies one pull can ask now (3, at any size), none left out",
    a?.stateGuard === true && a.askedMost === 3 && same(a.leftOut, []), JSON.stringify({ guard: a?.stateGuard, most: a?.askedMost, leftOut: a?.leftOut }));
  const sCo = await call(setup.GET, { query: { tag: C, kind: "companies" } });
  check("... the companies panel has no run 2", sCo.status === 200 && sCo.body.atCompanies === null && sCo.body.atCompaniesError === null);
  RT.worker = heartbeat(["company_runs", "pipeline_v2", "clay_search"]);
  const sOld = await call(setup.GET, { query: { tag: C, kind: "people" } });
  const oldPost = await call(runs.POST, { body: { tag: C, kind: "people", who: "companies", mode: "live", size: 25, version: a?.version } });
  check("a worker that doesn't run run 2: the panel says why, and a Start is refused (409 worker_at_companies)",
    sOld.body.worker.atCompanies === false && sOld.body.atCompanies?.worker.ready === false && /Deploy the latest worker first/.test(sOld.body.atCompanies.worker.why ?? "") &&
      !/nothing was started/.test(sOld.body.atCompanies.worker.why ?? "") && oldPost.status === 409 && oldPost.body.code === "worker_at_companies", JSON.stringify({ w: sOld.body.atCompanies?.worker, p: oldPost.body }));
  RT.worker = heartbeat(["company_runs", "pipeline_v2", "clay_search", CLAY_AT_COMPANIES_CAPABILITY]);
  const badWho = await call(runs.POST, { body: { tag: C, kind: "people", who: "everyone", mode: "live", size: 25, version: a?.version } });
  const coWho = await call(runs.POST, { body: { tag: C, kind: "companies", who: "companies", mode: "live", size: 25, version: a?.version } });
  const wrongV = await call(runs.POST, { body: { tag: C, kind: "people", who: "companies", mode: "live", size: 25, version: s.body.plan?.version } });
  check("who other than places or companies, or companies for Find Companies: 400; run 1's version sent for run 2: 409 changed",
    badWho.status === 400 && /who must be places/.test(badWho.body.error) && coWho.status === 400 && /Only Find People/.test(coWho.body.error) &&
      wrongV.status === 409 && wrongV.body.changed === true, JSON.stringify([badWho.body, coWho.body, wrongV.body]));
  RT.audits = [];
  const st = await call(runs.POST, { body: { tag: C, kind: "people", who: "companies", mode: "live", size: 25, version: a?.version } });
  check("a run-2 Start: 201, its pull listed as run 2 (phase at_companies), the audit line naming run 2 and the companies it asks about",
    st.status === 201 && st.body.run?.phase === "at_companies" && st.body.run.kind === "people" && st.body.run.size_requested === 25 &&
      RT.audits.some((x) => x.action === "clay_search_run" && x.details.includes(`${C}: live ${CLAY_LABELS.peopleAtCompanies} pull of up to 25 results queued, 1 query asking about 3 companies`)),
    JSON.stringify({ st: st.status, run: st.body.run ? { phase: st.body.run.phase } : st.body, audits: RT.audits }));
  const again = await call(runs.POST, { body: { tag: C, kind: "people", who: "companies", mode: "live", size: 25, version: a?.version } });
  const run1R = await call(runs.POST, { body: { tag: C, kind: "people", mode: "live", size: 25, version: s.body.plan?.version } });
  check("while it is going: another run 2 and a run 1 are refused (409 pull_active), naming run 2",
    again.status === 409 && again.body.code === "pull_active" && /at its companies pull going/.test(again.body.error) && run1R.status === 409 && run1R.body.code === "pull_active",
    JSON.stringify([again.body, run1R.body]));
  const poll = await call(runs.GET, { query: { tag: C, kind: "people" } });
  check("the poll lists it as run 2", poll.status === 200 && poll.body.runs[0]?.id === st.body.run.id && poll.body.runs[0].phase === "at_companies");
  await cancelClayRun(pool, { id: st.body.run.id });
  RT.audits = [];
  const plain = await call(runs.POST, { body: { tag: C, kind: "people", mode: "live", size: 25, version: s.body.plan?.version } });
  check("a Start with no who (a page from before): run 1 as before (phase none, its audit line run 1's)",
    plain.status === 201 && plain.body.run?.phase === null && RT.audits.some((x) => x.details.includes(`live ${CLAY_LABELS.people} pull of up to 25 results queued`) && !x.details.includes("asking about")),
    JSON.stringify({ st: plain.status, b: plain.body?.error, audits: RT.audits }));
  await cancelClayRun(pool, { id: plain.body.run?.id });

  section("P8c. The Find People sheet's choice (src/lib/clay/sheet.ts) on the routes' own answers: what qualifies, the body a Start sends, the refusals, each pull's label and counts");
  // Two more of the route client's companies, each left out: no domain, and a lead held there.
  await r2Company(tablesC, C, 4, { domain: null });
  await r2Company(tablesC, C, 5, { held: 1 });
  const s2 = await call(setup.GET, { query: { tag: C, kind: "people" } });
  const a2 = s2.body?.atCompanies;
  const q2 = a2 ? sheet.qualifyWords(a2, C) : null;
  check("the companies that qualify now (3 of the 5 that pass its rules) and why the other two are left out, in the refusal's words; what a size asks",
    a2?.counts?.passing === 5 && a2.counts.ready === 3 && a2.askedMost === 3 &&
      same(a2.leftOut, [{ reason: "noDomain", count: 1, words: "1 has no website domain" }, { reason: "goodLead", count: 1, words: "1 already has a good person lead" }]) &&
      Boolean(q2?.head.startsWith(`3 of ${C}'s 5 companies that pass its rules qualify now`)) && same(q2?.leftOut, ["1 has no website domain", "1 already has a good person lead"]) &&
      sheet.atSizeWords(a2, 2) ===
        "A pull of 2 asks Clay about up to 2 companies of the 3 that qualify now (the other one waits for a later pull). At the pilot client's one result for every four companies asked, it would use about 1 result, never more than 2.",
    JSON.stringify({ counts: a2?.counts, leftOut: a2?.leftOut, q2, size: a2 ? sheet.atSizeWords(a2, 2) : null }));
  // The size the settings offer run 2 (clay_search.at_companies.run_size) below the companies that qualify, then the
  // state guard off; the setting put back after each.
  const atWas = (await one(`SELECT value -> 'at_companies' AS v FROM enrich_settings WHERE key = 'clay_search'`))?.v ?? null;
  const atSetting = async (over) => {
    if (over) {
      await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{at_companies}', $1::jsonb) WHERE key = 'clay_search'`, [JSON.stringify({ ...(atWas ?? {}), ...over })]);
    } else if (atWas === null) await pool.query(`UPDATE enrich_settings SET value = value - 'at_companies' WHERE key = 'clay_search'`);
    else await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{at_companies}', $1::jsonb) WHERE key = 'clay_search'`, [JSON.stringify(atWas)]);
  };
  await atSetting({ run_size: 2 });
  const sSmall = await call(setup.GET, { query: { tag: C, kind: "people" } });
  await atSetting({ state_guard: false });
  const sNoGuard = await call(setup.GET, { query: { tag: C, kind: "people" } });
  await atSetting(null);
  const aSmall = sSmall.body?.atCompanies;
  const aNoGuard = sNoGuard.body?.atCompanies;
  check("the size the settings offer run 2 (2) below the 3 that qualify: a pull of it asks 2 (one waits), while the most one pull can ask at any size is still 3; the version as it was",
    aSmall?.sizes.default === 2 && aSmall.asked === 2 && aSmall.waiting === 1 && aSmall.askedMost === 3 && aSmall.version === a2?.version &&
      sheet.atCompaniesAt(aSmall, 2).companies === 2 && sheet.atCompaniesAt(aSmall, 25).companies === 3,
    JSON.stringify({ sizes: aSmall?.sizes, asked: aSmall?.asked, waiting: aSmall?.waiting, most: aSmall?.askedMost, same: aSmall?.version === a2?.version }));
  check("... the state guard off (the Clay searches settings): the sheet says so, the people may live anywhere in the client's country, and the version moves",
    a2?.stateGuard === true && same(a2.places, ["Illinois (United States)"]) && aNoGuard?.stateGuard === false && same(aNoGuard.places, ["United States"]) &&
      aNoGuard.version !== a2.version && /The state guard is off/.test(sheet.atAskLines(aNoGuard).find((l) => l.label === "Living in")?.text ?? ""),
    JSON.stringify({ guard: aNoGuard?.stateGuard, places: aNoGuard?.places }));
  const body2 = sheet.startBody({ setup: s2.body, who: "companies", mode: "live", size: 25 });
  const body1 = sheet.startBody({ setup: s2.body, who: "places", mode: "live", size: 25 });
  const refusal = (setupNow, who, runsNow = setupNow.runs, size = 25) =>
    sheet.startRefusal({ setup: setupNow, who, mode: "live", size, quota: setupNow.quota.live, runs: runsNow });
  check("the body a Start sends: run 2 with who companies and its own version, run 1 with who places and the plan's, Find Companies as before (no who); nothing in the way of either",
    same(body2, { tag: C, kind: "people", mode: "live", size: 25, version: a2?.version, who: "companies" }) &&
      same(body1, { tag: C, kind: "people", mode: "live", size: 25, version: s2.body.plan?.version, who: "places" }) &&
      same(sheet.startBody({ setup: sCo.body, who: "companies", mode: "live", size: 25 }), { tag: C, kind: "companies", mode: "live", size: 25, version: sCo.body.plan?.version }) &&
      refusal(s2.body, "companies") === null && refusal(s2.body, "places") === null,
    JSON.stringify({ body2, body1, r: [refusal(s2.body, "companies"), refusal(s2.body, "places")] }));
  RT.audits = [];
  const sent2 = await call(runs.POST, { body: body2 });
  const poll2 = await call(runs.GET, { query: { tag: C, kind: "people" } });
  const open2 = poll2.body.runs.find((x) => x.id === sent2.body.run?.id);
  check("the sheet's run-2 body, sent as it is: run 2 started (201, its audit line), listed at its companies with its own counts (asking about 3 companies, nobody found yet)",
    sent2.status === 201 && sent2.body.run?.phase === "at_companies" &&
      RT.audits.some((x) => x.details.includes(`${C}: live ${CLAY_LABELS.peopleAtCompanies} pull of up to 25 results queued, 1 query asking about 3 companies`)) &&
      open2?.at?.companies === 3 && open2.at.role === null && open2.at.other_company === 0 && sheet.runChip(open2) === "At its companies" &&
      sheet.runLabel(open2) === CLAY_LABELS.peopleAtCompanies && same(sheet.runParts(open2), ["Asking about 3 companies", "0 people found", "0 written"]) && sheet.runPct(open2) === 0,
    JSON.stringify({ st: sent2.status, b: sent2.body?.error, at: open2?.at, parts: open2 ? sheet.runParts(open2) : null }));
  const both = await call(runs.POST, { body: body1 });
  check("while it goes: run 2 refused in run 1's words for a pull going, run 1 refused naming the pull at its companies (one Find People pull at a time), as the route refuses it",
    refusal(s2.body, "companies", poll2.body.runs) === "A pull for this client is going. Cancel it or let it finish first." &&
      refusal(s2.body, "places", poll2.body.runs) === "A Find People pull at its companies is going for this client, and only one runs at a time. Cancel it or let it finish first." &&
      both.status === 409 && both.body.code === "pull_active",
    JSON.stringify({ r: [refusal(s2.body, "companies", poll2.body.runs), refusal(s2.body, "places", poll2.body.runs)], both: both.body }));
  await cancelClayRun(pool, { id: sent2.body.run?.id });
  RT.audits = [];
  const sent1 = await call(runs.POST, { body: body1 });
  const poll1 = await call(runs.GET, { query: { tag: C, kind: "people" } });
  const open1 = poll1.body.runs.find((x) => x.id === sent1.body.run?.id);
  const words1 = ["0 read so far", "0 new", ...((open1?.queries ?? 0) > 1 ? [`query 1 of ${open1.queries}`] : [])];
  check("the sheet's run-1 body (who places), sent as it is: run 1 as before (201, no phase, its audit line), listed in its places in its words (queued: nothing read so far); run 2 then refused naming it",
    sent1.status === 201 && open1?.phase === null && open1.at === null && sheet.runChip(open1) === "In its places" && sheet.runLabel(open1) === CLAY_LABELS.people &&
      same(sheet.runParts(open1), words1) && RT.audits.some((x) => x.details.includes(`live ${CLAY_LABELS.people} pull of up to 25 results queued`) && !x.details.includes("asking about")) &&
      refusal(s2.body, "places", poll1.body.runs) === "A pull for this client is going. Cancel it or let it finish first." &&
      refusal(s2.body, "companies", poll1.body.runs) === "A Find People pull in its places is going for this client, and only one runs at a time. Cancel it or let it finish first.",
    JSON.stringify({ st: sent1.status, b: sent1.body?.error, phase: open1?.phase, at: open1?.at, parts: open1 ? sheet.runParts(open1) : null }));
  check("... the Start's answer and the poll carry how far it read (nothing yet) and each query's job type with its words; run 2's none; its row reads every match, at most 25",
    sent1.body.run?.read === null && sent1.body.run.ended === null && same(sent1.body.run.query_roles, open1?.query_roles) && open1.read === null && open1.ended === null &&
      open1.query_roles?.length === open1.queries && open1.query_roles.every((q) => typeof q.role === "string" && typeof q.label === "string" && q.label.length > 0) &&
      open2?.query_roles === null && sheet.runSizeWords(open1) === "Reads every match, at most 25" && sheet.runSizeWords(open2) === "Up to 25",
    JSON.stringify({ start: sent1.body.run && { r: sent1.body.run.read, e: sent1.body.run.ended, q: sent1.body.run.query_roles }, poll: open1?.query_roles, two: open2?.query_roles }));
  await cancelClayRun(pool, { id: sent1.body.run?.id });
  // The refusals both choices share, from what the routes read: a worker that doesn't run run 2, the switches, Clay's pause, its reserve.
  RT.worker = heartbeat(["company_runs", "pipeline_v2", "clay_search"]);
  const sOld2 = await call(setup.GET, { query: { tag: C, kind: "people" } });
  RT.worker = heartbeat(["company_runs", "pipeline_v2", "clay_search", CLAY_AT_COMPANIES_CAPABILITY]);
  await switches({ clay: false });
  const sOff = await call(setup.GET, { query: { tag: C, kind: "people" } });
  await switches();
  await recordClayPause(pool, { workspaceId: E_WS, message: "Not enough data credits." });
  const sPaused = await call(setup.GET, { query: { tag: C, kind: "people" } });
  await clearClayPause(pool, { workspaceId: E_WS });
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 800, remaining: 200, resets_at: RESET }) });
  const sRoom = await call(setup.GET, { query: { tag: C, kind: "people" } });
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  const whyOld = sOld2.body.atCompanies?.worker.why ?? "";
  check("a worker that doesn't run run 2: the sheet refuses run 2 in the worker's words (nothing said of a Start), and run 1 not at all",
    refusal(sOld2.body, "companies") === whyOld && /Deploy the latest worker first/.test(whyOld) && !/nothing was started/.test(whyOld) && refusal(sOld2.body, "places") === null,
    JSON.stringify([refusal(sOld2.body, "companies"), refusal(sOld2.body, "places")]));
  check("the switches, Clay's pause and its reserve refuse both choices alike, in run 1's words (Clay's own words kept, the largest pull named)",
    sOff.body.blocked?.code === "clay_off" && ["companies", "places"].every((w) => refusal(sOff.body, w) === sOff.body.blocked.error) &&
      ["companies", "places"].every((w) => /^Clay pulls are paused until/.test(refusal(sPaused.body, w) ?? "") && (refusal(sPaused.body, w) ?? "").includes(`Clay's words: "Not enough data credits."`)) &&
      ["companies", "places"].every((w) => refusal(sRoom.body, w, sRoom.body.runs, 60) === "A pull of 60 would leave under 15% of Clay's search results for this period. The largest pull now is 50."),
    JSON.stringify({ off: [refusal(sOff.body, "companies"), sOff.body.blocked], paused: refusal(sPaused.body, "companies"), room: refusal(sRoom.body, "companies", sRoom.body.runs, 60) }));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  RT.role = null;
}

// ── P10. Run 2's engine: role by role, the asks kept, refusals split, the stops ─
// Made-up clients (tags CLTEST_R3...) with pClient's people lists (two roles:
// facility and office, then owner or CEO), their pipeline tables made by
// ensurePipelineTables, and company rows as r2Company makes them, each named as
// the stand-in names its domain, so its people are matched back by name. Run 2
// goes through the engine on the stand-in (each company's answer set by its
// domain, and standing refusals), or on scripted pages where a page must stop
// part way. All of it is removed at the end (eCleanup).

const R3_TAGS = {
  main: `${CL}R3A`, noplace: `${CL}R3B`, split: `${CL}R3C`, stops: `${CL}R3D`, cap: `${CL}R3E`, size: `${CL}R3F`, remake: `${CL}R3G`, raw: `${CL}R3H`,
  three: `${CL}R3I`, cut: `${CL}R3J`, many: `${CL}R3K`, pieces: `${CL}R3L`,
};
eMade.tags.push(...Object.values(R3_TAGS));
const R3_ALL = Object.values(R3_TAGS);
/** A P10 company's domain, by its client and number (the stand-in names "cltest-r3a-1.example" "Cltest R3a 1"). */
const r3Domain = (tag, n) => `cltest-${tag.slice(CL.length).toLowerCase()}-${n}.example`;

/**
 * The stand-in for run 2 through the engine: nobody at any company unless state.atByDomain says otherwise, standing
 * refusals in state.refuse, and hooks.onRun (given the search's id) before each run call is answered. creates(): the
 * queries of every search made, in order. searchLimit: a search's own allowance (null: the period's, as paid plans).
 */
function r3Rig({ searchLimit = null } = {}) {
  const clk = clock();
  const tx = createClayDemoTransport({ key: KEY, matches: 250, resetsAt: RESET, searchLimit });
  tx.state.atVariants = ["nobody"];
  /** @type {{ onRun: null | ((searchId: string) => Promise<void> | void) }} */
  const hooks = { onRun: null };
  const transport = async (req) => {
    const path = new URL(req.url).pathname.replace(/^\/public\/v0/, "");
    if (req.method === "POST" && /\/run$/.test(path) && hooks.onRun) await hooks.onRun(decodeURIComponent(path.split("/")[3]));
    return tx(req);
  };
  const client = createClay({ key: KEY, transport, rps: 5, wait: clk.wait, now: clk.now });
  const creates = () => tx.state.calls.filter((c) => c.method === "POST" && c.path === "/search/query-mode").map((c) => String(c.body?.query ?? ""));
  return { tx, state: tx.state, hooks, client, clientFor: () => ({ client }), creates };
}

async function partP10() {
  for (const t of R3_ALL) await pClient(t, t === R3_TAGS.noplace ? { places: [] } : {});
  const switches = (over = {}) => eSwitches({ tags: [...ALL_TAGS(), ...R2_ALL, ...R3_ALL], ...over, extra: { page_size: 25, ...(over.extra ?? {}) } });
  await switches();
  await pPeople({ tags: [...P_TAGS, ...R2_ALL, ...R3_ALL] });
  /** A client's tables and company rows (rows[n], each named as the stand-in names its domain dom(n)). */
  const client = async (tag) => {
    const tables = await inTx(pool, (c) => ensurePipelineTables(c, tag));
    /** @type {Record<number, number>} */
    const rows = {};
    const dom = (n) => r3Domain(tag, n);
    const add = async (...ns) => {
      for (const n of ns) rows[n] = await r2Company(tables, tag, n, { domain: dom(n), company: demoCompanyName(dom(n)) });
    };
    return { tag, tables, rows, dom, add };
  };
  const asksOf = async (ids) =>
    Object.fromEntries((await all(`SELECT * FROM clay_company_asks WHERE company_row_id = ANY($1::bigint[]) AND demo = false`, [ids])).map((a) => [Number(a.company_row_id), a]));
  /** The People row a Clay pull wrote under a company row, if any. */
  const personUnder = (peopleTable, companyRow) =>
    one(
      `SELECT r.id, r.client_run_id FROM enrich_rows r JOIN enrich_cells c ON c.row_id = r.id AND c.column_key = 'company_row' AND c.value #>> '{}' = $2
        WHERE r.table_id = $1 AND starts_with(r.row_key, 'clay:') ORDER BY r.id LIMIT 1`,
      [peopleTable, String(companyRow)]
    );
  /** A person Clay returns for run 2 at a company, in Clay's real shape (named, no company_domain, no is_current). */
  const personAt = (i, domain) => ({
    ...fakePerson(i),
    matched_experiences: [{ company: demoCompanyName(domain), title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2020-01", end_date: "" }],
  });
  const brief = (r) => ({ st: r?.status, f: r?.fetched, w: r?.written, sb: r?.seen_before, o: r?.over_room, s: r?.skipped, l: r?.lost_results, why: r?.stop_reason, err: r?.last_error, at: r?.progress?.at });

  section("P10a. Run 2 role by role: a batch asked its role, the next role only where nobody was found, the asks kept in the page's own statement, the last role settling");
  const A = await client(R3_TAGS.main);
  await A.add(1, 2, 3, 4, 5, 6, 7);
  const ra = (await r2Start(A.tag, { size: 40 })).run;
  const parts = ra?.filters?.parts;
  const [role1, role2] = parts?.roles ?? [];
  check("the pull: run 2 for the 7 companies, one query of the first role (two roles, in the client's order)",
    ra?.status === "queued" && parts?.roles?.length === 2 && ra.queries.length === 1 && ra.queries[0].role === role1?.role &&
      same(ra.queries[0].rows, [1, 2, 3, 4, 5, 6, 7].map((n) => A.rows[n])),
    JSON.stringify({ roles: parts?.roles?.map((r) => r.role), q: ra?.queries?.map((q) => ({ role: q.role, rows: q.rows })) }));
  check("a piece of a batch is asked as the batch would be (atCompaniesPiece: the same T3 text for those companies); none for a role or web address a batch can't hold",
    atCompaniesPiece({ parts, role: role1.role, domains: [A.dom(2), A.dom(3)] })?.base ===
      atCompaniesQueries({ parts, role: role1.role, rows: [2, 3].map((n) => ({ row_id: A.rows[n], domain: A.dom(n) })) }).queries[0]?.base &&
      atCompaniesPiece({ parts, role: "no_such_role", domains: [A.dom(2)] }) === null && atCompaniesPiece({ parts, role: role1.role, domains: ["not a domain"] }) === null &&
      atCompaniesPiece({ parts, role: role1.role, domains: [] }) === null);
  const t1 = role1.titles[0];
  const t2 = role2.titles[0];
  const rig = r3Rig();
  rig.state.atByDomain = {
    [A.dom(1)]: "name", // someone at the first role, written there
    [`${A.dom(2)}|${t1}`]: "name", // someone at the first role an earlier pull kept (seen before): matched back, not written
    [`${A.dom(3)}|${t2}`]: "name", // nobody at the first role, someone at the second
    [`${A.dom(4)}|${t1}`]: "other_name", // someone Clay names otherwise at the first role (matched back nowhere), nobody at the second
  };
  await pool.query(`INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, outcome) VALUES ($1, 'people', $2, false, 'already_held')`,
    [A.tag, String(demoAtPerson(A.dom(2), t1).clay_profile_id)]);
  // While the first page is asked for: someone being worked appears under the fifth company, and a usable person under the sixth.
  rig.hooks.onRun = async () => {
    rig.hooks.onRun = null;
    await pRow(A.tables.people, "cltest-r3a:busy5", { company_row: String(A.rows[5]), client_tag: A.tag }, { status: "held" });
    const u6 = await pRow(A.tables.people, "cltest-r3a:usable6", { company_row: String(A.rows[6]), client_tag: A.tag });
    await pool.query(`INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', true, 'Approved email')`,
      [u6, A.rows[6], A.tables.people, A.tag]);
  };
  await eSlice(ra.id, rig.clientFor);
  const a1 = await eRun(ra.id);
  const ids = Object.values(A.rows);
  const asks1 = await asksOf(ids);
  const p1 = await personUnder(A.tables.people, A.rows[1]);
  const q2 = a1.queries[1];
  check("the first role's search read to its end: 3 people (one written at the first company, one seen before at the second, one matched back nowhere for the fourth)",
    a1.status === "running" && a1.fetched === 3 && a1.written === 1 && a1.seen_before === 1 && a1.skipped === 1 && a1.progress.skipped_why?.other_company === 1 && p1 !== null,
    JSON.stringify(brief(a1)));
  check("... the role marked asked at all 7 (the search ended), in the page's own statement; the first company's person kept as found; none settled (a role is left)",
    ids.every((id) => same(asks1[id]?.roles_done, [role1.role]) && asks1[id].state === "asking" && asks1[id].last_asked_at !== null) &&
      Number(asks1[A.rows[1]].found_row_id) === Number(p1?.id) && ids.filter((id) => id !== A.rows[1]).every((id) => asks1[id].found_row_id === null) &&
      a1.progress.at?.asked === 7 && a1.progress.at.found === 1 && a1.progress.at.settled === 0 && same(a1.progress.at.roles, [role1.role]),
    JSON.stringify({ asks: Object.values(asks1).map((x) => ({ r: x.company_row_id, d: x.roles_done, f: x.found_row_id, s: x.state })), at: a1.progress.at }));
  check("... then, before the pull could finish, the second role appended (pass 2) for the third, fourth and seventh only: never the one found, the one matched back, the one being worked, the one with a usable person",
    a1.queries.length === 2 && q2?.role === role2.role && same(q2.rows, [3, 4, 7].map((n) => A.rows[n])) && q2.pass === 2 && q2.search_id === null &&
      q2.text.includes(`experiences.any(\n    is_current = true\n    and company.domain in ("${A.dom(3)}", "${A.dom(4)}", "${A.dom(7)}")\n`) && q2.text.includes(`"${t2}"`) &&
      /\nlimit 1 by clay_company_id$/.test(q2.text) && a1.progress.query === 1 && a1.progress.at.pass_from === 1 && a1.progress.at.passes === 2 &&
      a1.progress.at.mapped.length === 0 && eLogs.some((l) => l.includes(`(${A.tag}): 3 companies with nobody found asked the next role ("${role2.label}") in 1 more query`)),
    JSON.stringify({ q: a1.queries.map((q) => ({ role: q.role, rows: q.rows, pass: q.pass })), at: a1.progress.at }));
  await eSlice(ra.id, rig.clientFor);
  const a2 = await eRun(ra.id);
  const asks2 = await asksOf(ids);
  const p3 = await personUnder(A.tables.people, A.rows[3]);
  check("the second role's search read: someone at the third, nobody at the fourth and seventh; nothing left to ask, so the pull is done, its words naming the role reached",
    a2.status === "done" && a2.fetched === 4 && a2.written === 2 && p3 !== null && a2.queries.length === 2 &&
      a2.stop_reason === `Every role asked: Clay was asked about 7 of the client's companies, role by role up to "${role2.label}", and someone new was found at 2 of them.`,
    JSON.stringify(brief(a2)));
  check("... the fourth and seventh settled all_roles (every role asked, nobody written), the third found at the second role, the others asking with the first role done",
    [4, 7].every((n) => asks2[A.rows[n]]?.state === "settled" && asks2[A.rows[n]].settled_why === "all_roles" && asks2[A.rows[n]].settled_at !== null &&
      same(asks2[A.rows[n]].roles_done, [role1.role, role2.role]) && asks2[A.rows[n]].found_row_id === null) &&
      same(asks2[A.rows[3]]?.roles_done, [role1.role, role2.role]) && Number(asks2[A.rows[3]].found_row_id) === Number(p3?.id) && asks2[A.rows[3]].state === "asking" &&
      [1, 2, 5, 6].every((n) => same(asks2[A.rows[n]]?.roles_done, [role1.role]) && asks2[A.rows[n]].state === "asking"),
    JSON.stringify(Object.values(asks2).map((x) => ({ r: x.company_row_id, d: x.roles_done, f: x.found_row_id, s: x.state, w: x.settled_why }))));
  check("... its counters: companies asked a role 10, found 2, settled 2, the roles reached, two passes; how its people were matched back (other_company by tier)",
    a2.progress.at?.asked === 10 && a2.progress.at.found === 2 && a2.progress.at.settled === 2 && same(a2.progress.at.roles, [role1.role, role2.role]) &&
      a2.progress.at.passes === 2 && same(a2.progress.matched, { domain: 0, registrable: 0, name: 3, past_job: 0, tie: 0, none: 1 }) &&
      a2.progress.skipped_why?.other_company === 1,
    JSON.stringify({ at: a2.progress.at, m: a2.progress.matched }));

  section("P10b. The next pull: a company carries its round on at its next role, one settled within 90 days is left, and after that a new round begins");
  const rb = (await r2Start(A.tag, { size: 40 })).run;
  check("the next Start asks only the second company, at the second role; the others have someone found or being worked, a usable person, or were settled lately",
    rb?.queries?.length === 1 && rb.queries[0].role === role2.role && same(rb.queries[0].rows, [A.rows[2]]) && (await r2Ask(A.rows[2]))?.last_run_id === rb.id,
    JSON.stringify(rb?.queries?.map((q) => ({ role: q.role, rows: q.rows })) ?? rb));
  const db2 = await eDrive(rb.id, r3Rig().clientFor);
  const ask2 = await r2Ask(A.rows[2]);
  check("... nobody there at the second role, its last: settled all_roles, and the pull is done",
    db2.status === "done" && ask2?.state === "settled" && ask2.settled_why === "all_roles" && same(ask2.roles_done, [role1.role, role2.role]) && db2.progress.at?.settled === 1,
    JSON.stringify({ d: brief(db2), ask2 }));
  await pool.query(`UPDATE clay_company_asks SET settled_at = now() - interval '100 days' WHERE company_row_id = $1 AND demo = false`, [A.rows[4]]);
  const rc = (await r2Start(A.tag, { size: 40 })).run;
  const ask4 = await r2Ask(A.rows[4]);
  check("a company settled 100 days ago (past recheck_days, 90) begins a new round at the first role; the ones settled lately are left",
    rc?.queries?.length === 1 && rc.queries[0].role === role1.role && same(rc.queries[0].rows, [A.rows[4]]) && ask4?.state === "asking" && ask4.roles_done.length === 0 &&
      ask4.last_run_id === rc.id && (await r2Ask(A.rows[7]))?.state === "settled" && (await r2Ask(A.rows[2]))?.state === "settled",
    JSON.stringify({ q: rc?.queries?.map((q) => ({ role: q.role, rows: q.rows })), ask4 }));
  await cancelClayRun(pool, { id: rc.id });

  section("P10c. A pull ending on its size part way through a batch: only the company that returned someone has its role marked; the other carries it on");
  const D = await client(R3_TAGS.stops);
  await D.add(1, 2);
  const rd = (await r2Start(D.tag, { size: 2 })).run;
  const dRole = rd.filters.parts.roles[0].role;
  const gd = scriptedRig({ pages: [[personAt(941, D.dom(1)), personAt(942, D.dom(1))], [personAt(943, D.dom(2))]] });
  const dd = await eDrive(rd.id, gd.clientFor);
  const [d1, d2] = [await r2Ask(D.rows[1]), await r2Ask(D.rows[2])];
  check("two people at the first company (one written, one past the room) use the size (2) with the search not ended: done, in words; the first company's role marked, the second's not",
    dd.status === "done" && dd.fetched === 2 && dd.written === 1 && dd.over_room === 1 &&
      (dd.stop_reason ?? "").startsWith("The pull has the results it asked for (2): Clay was asked about 2 of the client's companies, role by role up to ") &&
      (dd.stop_reason ?? "").includes("The companies not yet asked every role carry on in the next pull.") &&
      same(d1?.roles_done, [dRole]) && d1.found_row_id !== null && d2?.roles_done.length === 0 && d2.state === "asking" && d2.last_asked_at === null,
    JSON.stringify({ d: brief(dd), d1, d2 }));
  const dNext = await atCompaniesRead(pool, { tag: D.tag, roles: rd.filters.parts.roles.map((r) => r.role) });
  check("... the next pull asks the second company again at the same role (carrying its round on); the first has someone being worked",
    dNext?.companies.length === 1 && dNext.companies[0].row_id === D.rows[2] && dNext.companies[0].resuming === true && dNext.companies[0].role === dRole,
    JSON.stringify(dNext?.companies));

  section("P10d. The stops as run 1 has them: the reserve, Clay's pause after a 402, three lost pages in a row (each kept as its stop code: a pull's people step reads it)");
  await D.add(3, 4);
  const rr = (await r2Start(D.tag, { size: 40 })).run;
  const rrRows = rr.queries.flatMap((q) => q.rows);
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 900, remaining: 100, resets_at: RESET }) });
  const dr = await eDrive(rr.id, r3Rig().clientFor);
  const asksR = await asksOf(rrRows);
  check("the reserve: stopped before any page, in the reserve's words; its companies (the one carrying its round on first) asking, nothing marked",
    same(rrRows, [D.rows[2], D.rows[3], D.rows[4]]) && dr.status === "stopped" && /pulling more would leave under 15% of Clay's search results/.test(dr.stop_reason ?? "") &&
      dr.progress.stop_code === "reserve" && dr.fetched === 0 && rrRows.every((id) => asksR[id]?.state === "asking" && asksR[id].roles_done.length === 0 && asksR[id].last_run_id === rr.id),
    JSON.stringify({ rows: rrRows, d: brief(dr) }));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  const rp = (await r2Start(D.tag, { size: 40 })).run;
  const gp = r3Rig();
  gp.state.faults.push({ on: "run", status: 402, message: "Your workspace has used its period result limit of 1,000,000 results. The limit resets at 2099-01-01T00:00:00.000Z." });
  await eSlice(rp.id, gp.clientFor);
  const dp = await eRun(rp.id);
  const paused = await readClayQuota(pool, { workspaceId: E_WS });
  const asksP = await asksOf(rrRows);
  check("Clay's 402: the workspace paused, the pull waiting (not ended), its companies unmarked",
    dp.status === "running" && Boolean(dp.progress.waiting?.why) && paused?.pause?.paused === true && rrRows.every((id) => asksP[id]?.roles_done.length === 0 && asksP[id].last_run_id === rp.id),
    JSON.stringify({ d: brief(dp), w: dp.progress.waiting, pause: paused?.pause }));
  await clearClayPause(pool, { workspaceId: E_WS });
  const dp2 = await eDrive(rp.id, gp.clientFor);
  const asksP2 = await asksOf(rrRows);
  check("... the pause cleared, it goes on: each company asked both roles, nobody there, each settled all_roles",
    dp2.status === "done" && dp2.progress.stop_code === "done" && rrRows.every((id) => asksP2[id]?.state === "settled" && asksP2[id].settled_why === "all_roles") &&
      dp2.progress.at?.settled === 3,
    JSON.stringify(brief(dp2)));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  await D.add(5);
  const rl = (await r2Start(D.tag, { size: 400 })).run;
  const gl = r3Rig();
  for (let i = 0; i < 6; i++) gl.state.faults.push({ on: "run", status: 500, billed: true });
  const dl = await eDrive(rl.id, gl.clientFor);
  check("three pages lost in a row (each asked again once, both possibly charged): stopped in run 1's words, the results counted as possibly used, nothing marked",
    same(rl.queries.flatMap((q) => q.rows), [D.rows[5]]) && dl.status === "stopped" && /lost 3 times in a row/.test(dl.stop_reason ?? "") && dl.progress.stop_code === "lost" &&
      dl.lost_results > 0 &&
      dl.fetched === 0 && (await r2Ask(D.rows[5]))?.roles_done.length === 0,
    JSON.stringify(brief(dl)));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);

  section("P10e. Within the 100 queries a pull holds: the next role takes only the room left; the rest wait for the next pull, never over 100");
  await switches({ extra: { at_companies: { batch_ids: 1 } } });
  const E = await client(R3_TAGS.cap);
  await E.add(1, 2, 3, 4, 5);
  const re = (await r2Start(E.tag, { size: 40 })).run;
  // run 2's numbers back to their defaults (the settings merge by key, so the block is replaced whole)
  await switches({ extra: { at_companies: {} } });
  // As if 93 queries had been read before these five (one company a query): 98 in all, room for 2 more.
  const dummy = { text: "select from people", base: "select from people", role: re.queries[0].role, rows: [], domains: [], search_id: "cltest-read" };
  await pool.query(`UPDATE clay_runs SET queries = $2::jsonb, progress = $3::jsonb WHERE id = $1`,
    [re.id, JSON.stringify([...Array.from({ length: 93 }, () => dummy), ...re.queries]), JSON.stringify({ query: 93 })]);
  const de = await eDrive(re.id, r3Rig().clientFor, { limit: 60 });
  const asksE = await asksOf(Object.values(E.rows));
  const [e1, e2] = re.filters.parts.roles.map((r) => r.role);
  check("five companies, one a query, nobody at the first role: the second (and last) role for the first two only (room for 2), the 100 queries full, never more; three wait",
    re.queries.length === 5 && re.filters.batch_ids === 1 && de.status === "done" && de.queries.length === 100 &&
      same(de.queries.slice(98).map((q) => q.rows), [[E.rows[1]], [E.rows[2]]]) && de.queries.slice(98).every((q) => q.role === e2 && q.pass === 2) &&
      [1, 2].every((n) => asksE[E.rows[n]]?.state === "settled") && [3, 4, 5].every((n) => asksE[E.rows[n]]?.state === "asking" && same(asksE[E.rows[n]].roles_done, [e1])) &&
      de.progress.at?.waiting === 3 && (de.stop_reason ?? "").startsWith("Done for now: Clay was asked about 5 of the client's companies, role by role up to ") &&
      (de.stop_reason ?? "").endsWith(" 3 companies wait for the next pull, which carries each on where this one left off (the pull's size, the 100 queries a pull holds, or a search Clay cut short)."),
    JSON.stringify({ n: de.queries.length, tail: de.queries.slice(96).map((q) => ({ role: q.role, rows: q.rows })), d: brief(de) }));

  section("P10f. Within the results left: the next role asks at most as many companies as the pull has results left (one person a company)");
  const F = await client(R3_TAGS.size);
  await F.add(1, 2, 3, 4);
  const rf = (await r2Start(F.tag, { size: 6 })).run;
  const gf = r3Rig();
  const tf = rf.filters.parts.roles[0].titles[0];
  gf.state.atByDomain = Object.fromEntries([1, 2, 3, 4].map((n) => [`${F.dom(n)}|${tf}`, "other_name"]));
  const df = await eDrive(rf.id, gf.clientFor);
  check("four people Clay names otherwise at the first role (4 of the 6 results, matched back nowhere): the second role for two companies only, two wait; never past the size",
    df.status === "done" && df.fetched === 4 && df.fetched + df.lost_results <= 6 && df.queries.length === 2 && same(df.queries[1].rows, [F.rows[1], F.rows[2]]) &&
      df.progress.at?.waiting === 2 && df.progress.skipped_why?.other_company === 4 && (await r2Ask(F.rows[3]))?.state === "asking",
    JSON.stringify({ q: df.queries.map((q) => q.rows), d: brief(df) }));

  section("P10g. A search expired (404): made again from run 2's own base, its companies kept in the job's block, the people at them left out first");
  const G = await client(R3_TAGS.remake);
  await G.add(1, 2);
  // Someone who finished at the first company with no usable email: still no good lead, so it is asked, its person left out first.
  const heldG = await pRow(G.tables.people, "cltest-r3g:held1", {
    find_people_from_linkedin_company_url: { name: "Held Gee", url: "https://www.linkedin.example/in/cltest-r3g-held1/" }, company_row: String(G.rows[1]), client_tag: G.tag, found_by: "clay",
  });
  await pool.query(`INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', false, 'No email yet')`,
    [heldG, G.rows[1], G.tables.people, G.tag]);
  // A newer person of the client's, at no company asked about: the table's newest, never before the batch's own people.
  await pRow(G.tables.people, "cltest-r3g:newer", { find_people_from_linkedin_company_url: { name: "Newer Zed", url: "https://www.linkedin.example/in/cltest-r3g-newer/" }, client_tag: G.tag });
  const rg = (await r2Start(G.tag, { size: 40 })).run;
  const gg = r3Rig();
  gg.hooks.onRun = (searchId) => {
    gg.hooks.onRun = null;
    gg.tx.expire(searchId);
  };
  await eSlice(rg.id, gg.clientFor);
  const g1 = await eRun(rg.id);
  const qg = g1.queries[0];
  check("the search expired at its first page: made again (remade once), no search yet; its text its own base with the companies in the job's block, the person at the first company left out first, within run 2's longest query",
    g1.status === "running" && qg.search_id === null && qg.remade === 1 && g1.progress.remade?.["0"] === 1 &&
      qg.text.startsWith(qg.base.replace(/\nlimit 1 by clay_company_id$/, "")) && qg.text.includes(`and company.domain in ("${G.dom(1)}", "${G.dom(2)}")\n`) &&
      /\n {2}and clay\.exclude_people_identifiers\(\("https:\/\/www\.linkedin\.example\/in\/cltest-r3g-held1"/.test(qg.text) && /\nlimit 1 by clay_company_id$/.test(qg.text) &&
      qg.text.length <= rg.filters.parts.queryChars,
    JSON.stringify({ d: brief(g1), q: { ...qg, text: qg.text.slice(0, 260) } }));
  const g2 = await eDrive(rg.id, gg.clientFor);
  check("... and the pull goes on to its end", g2.status === "done" && (await r2Ask(G.rows[2]))?.settled_why === "all_roles", JSON.stringify(brief(g2)));

  section("P10h. Cancelled during run 2: nothing more is asked; the company that returned someone has its role marked, the other carries its round on");
  await G.add(3, 4);
  const rh = (await r2Start(G.tag, { size: 40 })).run;
  const gRole = rh.filters.parts.roles[0].role;
  const gh = scriptedRig({ pages: [[personAt(944, G.dom(3))], [personAt(945, G.dom(4))]] });
  await eSlice(rh.id, gh.clientFor);
  await cancelClayRun(pool, { id: rh.id });
  await eSlice(rh.id, gh.clientFor);
  const dh = await eRun(rh.id);
  const [h3, h4] = [await r2Ask(G.rows[3]), await r2Ask(G.rows[4])];
  check("cancelled after its first page: one person read and written, nothing asked after; the third company's role marked, the fourth's not, both still asking",
    same(rh.queries.flatMap((q) => q.rows), [G.rows[3], G.rows[4]]) && dh.status === "cancelled" && dh.fetched === 1 && dh.written === 1 && gh.script.asked.length === 1 &&
      same(h3?.roles_done, [gRole]) && h3.found_row_id !== null && h4?.roles_done.length === 0 && h3.state === "asking" && h4.state === "asking",
    JSON.stringify({ d: brief(dh), h3, h4 }));

  section("P10i. A lead run's stamp on run-2 rows, the asks kept as any run-2 pull keeps them");
  await G.add(5);
  const link = { id: randomUUID(), step: "people_linkedin" };
  const ri = (await r2Start(G.tag, { size: 40, clientRun: link })).run;
  const gi = r3Rig();
  gi.state.atByDomain = { [G.dom(5)]: "name" };
  const di = await eDrive(ri.id, gi.clientFor);
  const p5 = await personUnder(G.tables.people, G.rows[5]);
  const stamped = await all(`SELECT client_run_id FROM enrich_rows WHERE table_id = $1 AND source_id = $2`, [ri.table_id, ri.source_id]);
  check("a run-2 pull a lead run started: its People row carries the run's id; its companies (the fourth carrying its round on) asked and kept as any run 2's",
    ri.filters.client_run?.id === link.id && same(ri.queries[0].rows, [G.rows[4], G.rows[5]]) && di.status === "done" && stamped.length === 1 && stamped[0].client_run_id === link.id &&
      p5?.client_run_id === link.id && Number((await r2Ask(G.rows[5]))?.found_row_id) === Number(p5?.id) && (await r2Ask(G.rows[4]))?.settled_why === "all_roles",
    JSON.stringify({ d: brief(di), stamped }));

  section("P10i2. Cancelled while a page is asked for, the next pull started meanwhile: the page Clay answered is written, and it never marks the next pull's asks rows");
  await G.add(6, 7);
  const rx = (await r2Start(G.tag, { size: 40 })).run;
  const gx = r3Rig();
  gx.state.atByDomain = { [G.dom(6)]: "name" };
  /** @type {any} */
  let ry = null;
  gx.hooks.onRun = async () => {
    gx.hooks.onRun = null;
    await cancelClayRun(pool, { id: rx.id });
    ry = (await r2Start(G.tag, { size: 40 })).run;
  };
  await eSlice(rx.id, gx.clientFor);
  const dx = await eRun(rx.id);
  const [x6, x7] = [await r2Ask(G.rows[6]), await r2Ask(G.rows[7])];
  check("the first pull cancelled with its page written (the sixth company's person); the second pull took both companies, and their asks rows are its own, unmarked",
    same(rx.queries.flatMap((q) => q.rows), [G.rows[6], G.rows[7]]) && dx.status === "cancelled" && dx.fetched === 1 && dx.written === 1 && ry?.status === "queued" &&
      same(ry.queries.flatMap((q) => q.rows), [G.rows[6], G.rows[7]]) && x6?.last_run_id === ry.id && x7?.last_run_id === ry.id && x6.roles_done.length === 0 &&
      x7.roles_done.length === 0 && x6.found_row_id === null && !(dx.progress.at?.asked),
    JSON.stringify({ d: brief(dx), ry: ry?.id, x6, x7 }));
  if (ry) await cancelClayRun(pool, { id: ry.id });

  section("P10j. A run-1 pull works as before beside run 2's asks: no asks row touched, no next role, run 1's words");
  const H = await client(R3_TAGS.raw);
  await H.add(1);
  const rh2 = (await r2Start(H.tag, { size: 40 })).run;
  await cancelClayRun(pool, { id: rh2.id });
  const askH = await r2Ask(H.rows[1]);
  const r1h = (await pStart(H.tag, { size: 40 })).run;
  const gr = scriptedRig({ pages: [[fakePerson(951, { company: demoCompanyName(H.dom(1)), domain: H.dom(1) })]] });
  const dr1 = await eDrive(r1h.id, gr.clientFor);
  const words1 = r1h.queries.length > 1 ? "All matches pulled: Clay had no more people for these searches." : "All matches pulled: Clay had no more people for this search.";
  check("run 1 (no phase): done after its last query in run 1's words, no progress.at, no query added, the person written; the client's asks row as it was",
    !r1h.filters.phase && dr1.status === "done" && dr1.stop_reason === words1 && !("at" in (dr1.progress ?? {})) && dr1.queries.length === r1h.queries.length &&
      dr1.written === 1 && askH?.state === "asking" && same(await r2Ask(H.rows[1]), askH),
    JSON.stringify({ d: brief(dr1), askH }));

  section("P10k. A client with no places: run 2 through the engine to its end, its person under the company asked about");
  const B = await client(R3_TAGS.noplace);
  await B.add(1, 2);
  const rbp = (await r2Start(B.tag, { size: 40 })).run;
  const gb = r3Rig();
  gb.state.atByDomain = { [B.dom(1)]: "name" };
  const dbp = await eDrive(rbp.id, gb.clientFor);
  check("done: the first company's person written under it, the second asked both roles and settled",
    rbp?.filters?.parts?.places?.[0]?.states === null && dbp.status === "done" && dbp.written === 1 && (await personUnder(B.tables.people, B.rows[1])) !== null &&
      (await r2Ask(B.rows[2]))?.settled_why === "all_roles" && dbp.queries.length === 2,
    JSON.stringify(brief(dbp)));

  section("P10l. A query Clay refuses when it is made (400): split in two inside its entry, down to one company, the refused web address settled with Clay's words");
  const C = await client(R3_TAGS.split);
  await C.add(1, 2, 3, 4);
  const rs = (await r2Start(C.tag, { size: 40 })).run;
  const cRole = rs.filters.parts.roles[0].role;
  const gs = r3Rig();
  const words3 = `Invalid company domain: ${C.dom(3)}`;
  gs.state.refuse = [{ on: "create", match: `"${C.dom(3)}"`, message: words3 }];
  gs.state.atByDomain = { [C.dom(1)]: "name", [C.dom(2)]: "name", [C.dom(4)]: "name" };
  const ds = await eDrive(rs.id, gs.clientFor);
  const asksS = await asksOf(Object.values(C.rows));
  const made = gs.creates();
  const listed = (q) => /company\.domain in \(([^()]*)\)/.exec(q)?.[1] ?? "";
  check("refused with all four, then halved: the first two asked, the other two refused again and halved, the third refused alone (a query of its role taken), the fourth asked; 5 searches made, the one entry never more",
    ds.status === "done" && same(made.map(listed), [
      [1, 2, 3, 4].map((n) => `"${C.dom(n)}"`).join(", "), [1, 2].map((n) => `"${C.dom(n)}"`).join(", "), [3, 4].map((n) => `"${C.dom(n)}"`).join(", "), `"${C.dom(3)}"`, `"${C.dom(4)}"`,
    ]) && ds.queries.length === 1 && same(ds.queries[0].rows, [1, 2, 3, 4].map((n) => C.rows[n])) && same(ds.queries[0].piece?.rows, [C.rows[4]]) &&
      ds.queries[0].queue?.length === 0 && ds.progress.at?.splits === 2 && ds.written === 3 && ds.lost_results === 0,
    JSON.stringify({ made: made.map(listed), q: ds.queries.map((q) => ({ rows: q.rows, piece: q.piece, queue: q.queue })), d: brief(ds) }));
  check("... the third settled refused, Clay's words on its asks row and in the pull's progress and words; the others marked asked, each with its person found",
    asksS[C.rows[3]]?.state === "settled" && asksS[C.rows[3]].settled_why === "refused" && asksS[C.rows[3]].refused === words3 && asksS[C.rows[3]].roles_done.length === 0 &&
      [1, 2, 4].every((n) => same(asksS[C.rows[n]]?.roles_done, [cRole]) && asksS[C.rows[n]].found_row_id !== null) && ds.progress.at.refused === 1 &&
      same(ds.progress.at.refused_list.map((x) => [x.row_id, x.domain, x.words]), [[C.rows[3], C.dom(3), words3]]) &&
      (ds.stop_reason ?? "").includes(" Clay refused 1 web address, each settled with Clay's words.") &&
      eLogs.some((l) => l.includes(`Clay refused a query about 4 companies (role "${rs.filters.parts.roles[0].label}"), so it was split in two`)),
    JSON.stringify({ asks: Object.values(asksS).map((x) => ({ r: x.company_row_id, d: x.roles_done, s: x.state, w: x.settled_why, ref: x.refused })), at: ds.progress.at }));

  section("P10m. Refused on a search's first page (a validation error on run): split the same way, no result charged; the next role added before a page");
  await C.add(5, 12, 6); // rows in this order, so the one refused is asked last
  const rt = (await r2Start(C.tag, { size: 40 })).run;
  const gt = r3Rig();
  const words6 = "Validation error: a made-up refusal of this search's first page";
  gt.state.refuse = [{ on: "run", match: `"${C.dom(6)}"`, message: words6 }];
  gt.state.atByDomain = { [C.dom(5)]: "name" };
  const dt = await eDrive(rt.id, gt.clientFor);
  const ask6 = await r2Ask(C.rows[6]);
  check("the three refused at their first page: halved; the first two asked (the fifth's person written, nobody at the twelfth), the sixth's first page refused alone (a query of its role taken): settled refused with Clay's words",
    same(rt.queries[0].rows, [5, 12, 6].map((n) => C.rows[n])) && dt.status === "done" && dt.progress.at?.splits === 1 && dt.progress.at.refused === 1 && ask6?.settled_why === "refused" &&
      ask6.refused === words6 && (await r2Ask(C.rows[5]))?.found_row_id !== null && dt.fetched === 1 && dt.lost_results === 0,
    JSON.stringify({ d: brief(dt), ask6 }));
  check("... the entry ended on that refusal with every query read, so the next slice added the next role (before a page) for the twelfth, open, which then settled all_roles",
    dt.queries.length === 2 && dt.queries[1].role === rt.filters.parts.roles[1].role && same(dt.queries[1].rows, [C.rows[12]]) && gt.creates().length === 4 &&
      (await r2Ask(C.rows[12]))?.settled_why === "all_roles",
    JSON.stringify({ q: dt.queries.map((q) => ({ role: q.role, rows: q.rows })), made: gt.creates().length }));

  section("P10m2. A 400 on a later page of a search Clay has taken ends the pull in error with Clay's words, as run 1's does (nothing split)");
  await B.add(3, 4);
  const rk = (await r2Start(B.tag, { size: 40 })).run;
  const gk = scriptedRig({ pages: [[personAt(946, B.dom(3))], [personAt(947, B.dom(4))]] });
  await eSlice(rk.id, gk.clientFor);
  gk.tx.state.faults.push({ on: "run", status: 400, message: "Made-up refusal of a later page" });
  await eSlice(rk.id, gk.clientFor);
  const dk = await eRun(rk.id);
  check("its second page refused: the pull ended in error with Clay's words; no split, nothing settled refused",
    same(rk.queries.flatMap((q) => q.rows), [B.rows[3], B.rows[4]]) && dk.status === "error" && (dk.last_error ?? "").includes('Clay said: "Made-up refusal of a later page"') &&
      dk.fetched === 1 && !(dk.progress.at?.splits) && !(dk.progress.at?.refused) && (await r2Ask(B.rows[4]))?.state === "asking",
    JSON.stringify(brief(dk)));

  section("P10n. Refused alone before any query of its role was taken: held as suspect, then settled refused once Clay takes the next one");
  await C.add(7, 8);
  const rv = (await r2Start(C.tag, { size: 40 })).run;
  const gv = r3Rig();
  const words7 = `Invalid company domain: ${C.dom(7)}`;
  gv.state.refuse = [{ on: "create", match: `"${C.dom(7)}"`, message: words7 }];
  gv.state.atByDomain = { [C.dom(8)]: "name" };
  await eSlice(rv.id, gv.clientFor); // refused with both: halved
  await eSlice(rv.id, gv.clientFor); // the seventh refused alone, no query of its role taken: suspect
  const v2 = await eRun(rv.id);
  const ask7 = await r2Ask(C.rows[7]);
  check("the seventh refused alone with no query of its role taken yet: held as suspect, not settled, the eighth next",
    v2.status === "running" && Number(v2.progress.at?.suspect?.row_id) === C.rows[7] && v2.progress.at.suspect.words === words7 && ask7?.state === "asking" &&
      v2.progress.at.refused === 0 && same(v2.queries[0].piece?.rows, [C.rows[8]]),
    JSON.stringify({ d: brief(v2), ask7, piece: v2.queries[0].piece }));
  const dv = await eDrive(rv.id, gv.clientFor);
  const ask7b = await r2Ask(C.rows[7]);
  check("... the eighth's query taken: the seventh then settled refused with Clay's words, the suspect cleared, the pull done",
    dv.status === "done" && dv.progress.at?.suspect === null && dv.progress.at.refused === 1 && ask7b?.settled_why === "refused" && ask7b.refused === words7 &&
      eLogs.some((l) => l.includes(`Clay refused ${C.dom(7)} alone and took another query of the role`)),
    JSON.stringify({ d: brief(dv), ask7b }));

  section("P10o. A query refused for another reason (its role's own filters): one company tried alone twice, then the pull ends in error with Clay's words, nothing settled");
  await C.add(9, 10, 11);
  const ru = (await r2Start(C.tag, { size: 40 })).run;
  const gu = r3Rig();
  const wordsU = "Unknown value for job_title";
  gu.state.refuse = [{ on: "create", match: `"${ru.filters.parts.roles[0].titles[0]}"`, message: wordsU }];
  const du = await eDrive(ru.id, gu.clientFor);
  const asksU = await asksOf([9, 10, 11].map((n) => C.rows[n]));
  check("refused with three, then two, then the ninth and the tenth alone, no query of the role taken: the pull ended in error naming both, with Clay's words; 4 searches tried, no result asked",
    same(ru.queries[0].rows, [9, 10, 11].map((n) => C.rows[n])) && du.status === "error" && gu.creates().length === 4 && du.fetched === 0 &&
      (du.last_error ?? "").includes(`(${C.dom(9)}, then ${C.dom(10)})`) && (du.last_error ?? "").endsWith(`Clay said: "${wordsU}"`) &&
      [9, 10, 11].every((n) => asksU[C.rows[n]]?.state === "asking" && asksU[C.rows[n]].roles_done.length === 0),
    JSON.stringify({ d: brief(du), made: gu.creates().map(listed) }));

  section("P10p. A search Clay cuts short at its own allowance: only the company that returned someone has its role marked; the rest carry it on in the next pull");
  const J = await client(R3_TAGS.cut);
  await J.add(1, 2, 3);
  const rj = (await r2Start(J.tag, { size: 40 })).run;
  const gj = r3Rig({ searchLimit: 1 });
  gj.state.atByDomain = { [J.dom(1)]: "name", [J.dom(2)]: "name", [J.dom(3)]: "name" };
  const dj = await eDrive(rj.id, gj.clientFor);
  const asksJ = await asksOf(Object.values(J.rows));
  const jRole = rj.filters.parts.roles[0].role;
  check("one person read before the search's own allowance (1) ran out (Clay: no more, nothing left of it): the first company's role marked, the other two not and not asked a next role; both wait, in words",
    same(rj.queries.flatMap((q) => q.rows), [1, 2, 3].map((n) => J.rows[n])) && dj.status === "done" && dj.fetched === 1 && dj.queries.length === 1 &&
      same(asksJ[J.rows[1]]?.roles_done, [jRole]) && [2, 3].every((n) => asksJ[J.rows[n]]?.roles_done.length === 0 && asksJ[J.rows[n]].state === "asking") &&
      dj.progress.at?.waiting === 2 && (dj.stop_reason ?? "").startsWith("Done for now: Clay was asked about 3 of the client's companies") &&
      (dj.stop_reason ?? "").includes(" 2 companies wait for the next pull, which carries each on where this one left off"),
    JSON.stringify({ d: brief(dj), asks: Object.values(asksJ).map((x) => ({ r: x.company_row_id, d: x.roles_done, s: x.state })) }));

  section("P10q. Three roles, passes mixed: a round carried on whose earlier person ended with no usable email is still asked its next role in the same pull");
  const I = await client(R3_TAGS.three);
  await pool.query(`UPDATE client_linkedin_settings SET clay_filters = jsonb_set(clay_filters, '{titles}', $2::jsonb) WHERE client_tag = $1 AND kind = 'people'`,
    [I.tag, JSON.stringify(["Facilities Manager", "Chief Operating Officer", "Owner"])]);
  await I.add(1, 2);
  const settingsI = settingsFrom(await all(`SELECT key, value FROM enrich_settings`));
  const iPlan = await inTx(pool, async (c) => {
    const people = await clayPlan(c, { tag: I.tag, kind: "people", settings: settingsI });
    return atCompaniesPlan(c, { tag: I.tag, settings: settingsI, people, held: "none" });
  });
  const iRoles = iPlan.parts.roles.map((r) => r.role);
  // The first company's round began 20 days ago: its first role asked, someone written there who finished with no usable email.
  const earlier = await pRow(I.tables.people, "cltest-r3i:earlier1", { company_row: String(I.rows[1]), client_tag: I.tag });
  await pool.query(`INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, usable, outcome) VALUES ($1, $2, $3, $4, 'person', false, 'No email found')`,
    [earlier, I.rows[1], I.tables.people, I.tag]);
  await pool.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, found_row_id, round_started_at, last_asked_at)
     VALUES ($1, false, $2, $3, $4, $5, 'asking', $6, now() - interval '20 days', now() - interval '20 days')`,
    [I.rows[1], I.tag, I.dom(1), [iRoles[0]], iRoles.length, earlier]
  );
  const ri3 = (await r2Start(I.tag, { size: 40 })).run;
  const di3 = await eDrive(ri3.id, r3Rig().clientFor);
  const asksI = await asksOf([I.rows[1], I.rows[2]]);
  const roleRows = (qs) => qs.map((q) => [q.role, q.rows]);
  check("three roles: the first company carrying its round on is asked its second role, the new one its first; then each its next role in later passes (the earlier person no usable email: still open), never a role twice",
    iRoles.length === 3 && same(roleRows(ri3.queries), [[iRoles[1], [I.rows[1]]], [iRoles[0], [I.rows[2]]]]) && di3.status === "done" &&
      same(roleRows(di3.queries.slice(2)), [[iRoles[1], [I.rows[2]]], [iRoles[2], [I.rows[1]]], [iRoles[2], [I.rows[2]]]]) && di3.progress.at?.passes === 3,
    JSON.stringify({ roles: iRoles, q: roleRows(di3?.queries ?? []), d: brief(di3) }));
  check("... the new one settled all_roles; the first, every role asked but a person found in its round, left asking (settling it found or all_roles is the sweep's, a later step)",
    asksI[I.rows[2]]?.state === "settled" && asksI[I.rows[2]].settled_why === "all_roles" && same(asksI[I.rows[2]].roles_done, iRoles) &&
      asksI[I.rows[1]]?.state === "asking" && same(asksI[I.rows[1]].roles_done, iRoles) && Number(asksI[I.rows[1]].found_row_id) === earlier,
    JSON.stringify(Object.values(asksI).map((x) => ({ r: x.company_row_id, d: x.roles_done, s: x.state, f: x.found_row_id }))));

  section(`P10r. A pull that meets more lone refusals than any should (${REFUSED_MAX}): it ends in error before settling another, Clay's words kept`);
  const K = await client(R3_TAGS.many);
  await K.add(...Array.from({ length: 12 }, (_, i) => i + 1));
  const rkm = (await r2Start(K.tag, { size: 40 })).run;
  const gkm = r3Rig();
  gkm.state.refuse = Array.from({ length: 11 }, (_, i) => ({ on: "create", match: `"${K.dom(i + 2)}"`, message: `Invalid company domain: ${K.dom(i + 2)}` }));
  const dkm = await eDrive(rkm.id, gkm.clientFor, { limit: 80 });
  const asksK = await asksOf(Object.values(K.rows));
  const refusedK = Object.values(asksK).filter((a) => a.settled_why === "refused").map((a) => Number(a.company_row_id));
  check("the first company taken, then ten refused alone, each settled with Clay's words; the eleventh not settled: the pull ended in error, naming it, with Clay's words",
    REFUSED_MAX === 10 && same(rkm.queries.flatMap((q) => q.rows), Array.from({ length: 12 }, (_, i) => K.rows[i + 1])) && dkm.status === "error" && dkm.progress.at?.refused === 10 &&
      same(refusedK.sort((a, b) => a - b), Array.from({ length: 10 }, (_, i) => K.rows[i + 2]).sort((a, b) => a - b)) && asksK[K.rows[12]]?.state === "asking" &&
      same(asksK[K.rows[1]]?.roles_done, [rkm.filters.parts.roles[0].role]) && (dkm.last_error ?? "").includes(K.dom(12)) &&
      (dkm.last_error ?? "").endsWith(`Clay said: "Invalid company domain: ${K.dom(12)}"`) && dkm.progress.at.refused_list.length === 10,
    JSON.stringify({ d: { ...brief(dkm), at: { ...dkm.progress.at, refused_list: dkm.progress.at?.refused_list?.length } }, refused: refusedK.length }));

  section("P10s. A split entry's next piece is a search of its own: its own allowance, never the spent one's");
  const L = await client(R3_TAGS.pieces);
  await L.add(1, 2, 3, 4);
  const rl2 = (await r2Start(L.tag, { size: 40 })).run;
  const gl2 = r3Rig({ searchLimit: 1 });
  // Refused only while the second and third are in one query: the batch is halved once, and each half is taken.
  gl2.state.refuse = [{ on: "create", match: `"${L.dom(2)}", "${L.dom(3)}"`, message: "Made-up refusal of the whole batch" }];
  gl2.state.atByDomain = Object.fromEntries([1, 2, 3, 4].map((n) => [L.dom(n), "name"]));
  const dl2 = await eDrive(rl2.id, gl2.clientFor);
  const asksL = await asksOf(Object.values(L.rows));
  const lRole = rl2.filters.parts.roles[0].role;
  check("halved, each half cut short at its search's own allowance (1): one person from each, the first and the third, each its own search; the second and fourth wait",
    same(rl2.queries.flatMap((q) => q.rows), [1, 2, 3, 4].map((n) => L.rows[n])) && dl2.status === "done" && dl2.fetched === 2 && dl2.written === 2 &&
      gl2.creates().length === 3 && dl2.progress.at?.splits === 1 && [1, 3].every((n) => same(asksL[L.rows[n]]?.roles_done, [lRole]) && asksL[L.rows[n]].found_row_id !== null) &&
      [2, 4].every((n) => asksL[L.rows[n]]?.roles_done.length === 0 && asksL[L.rows[n]].state === "asking") && dl2.progress.at.waiting === 2,
    JSON.stringify({ d: brief(dl2), made: gl2.creates().map(listed) }));
}

// ── P11. Run 2's companies settled (scripts/lib/clay/asks.mjs settleClayAsks) ─
// Made-up clients (tags CLTEST_R4...) with pClient's people lists (two roles),
// their pipeline tables made by ensurePipelineTables, company rows as r2Company
// makes them, People rows under them with their contacts (enrich_contacts) as
// the worker leaves them once worked, asks rows as the engine leaves them, and
// Clay pulls open and ended; then run 2 through the engine on the stand-in, the
// sweep and the next Starts. Every sweep here is kept to these clients (tags),
// so no other asks row in the database is settled by a check. All of it is
// removed at the end (eCleanup).

const R4_TAGS = { main: `${CL}R4A`, open: `${CL}R4B`, flow: `${CL}R4C` };
eMade.tags.push(...Object.values(R4_TAGS));
const R4_ALL = Object.values(R4_TAGS);
/** The role keys P11's seeded asks rows hold (any two the asks rows' check takes; the flow reads its pull's own). */
const R4_ROLES = ["facility_office", "ceo"];

/** A Clay people pull of a client as run 2 makes one: open (queued or running) or ended (its finish stamped). */
const r4Pull = async (tag, status) =>
  (await one(
    `INSERT INTO clay_runs (client_tag, kind, mode, size_requested, status, filters, finished_at)
     VALUES ($1, 'people', 'live', 10, $2::text, '{"phase": "at_companies"}'::jsonb, CASE WHEN $2::text IN ('queued', 'running') THEN NULL ELSE now() END)
     RETURNING id`,
    [tag, status]
  )).id;

/** A People row as the worker leaves it once worked: done, with its contact (usable, or its verdict and outcome). */
async function r4Worked(tables, tag, personRow, companyRow, { usable = false, verdict = usable ? "approved" : "unchecked", outcome = usable ? "Approved email" : "No email yet" } = {}) {
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [personRow]);
  await pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, verdict, usable, outcome) VALUES ($1, $2, $3, $4, 'person', $5, $6, $7)`,
    [personRow, companyRow, tables.people, tag, verdict, usable, outcome]
  );
}

/**
 * A People row under a company row: worked (done, with its contact) unless `status` says it is still being worked
 * (held, queued, running or waiting: no contact yet).
 */
async function r4Person(tables, tag, companyRow, key, { status = "done", foundBy = "clay", ...contact } = {}) {
  const id = await pRow(tables.people, `cltest-r4:${key}`, { company_row: String(companyRow), client_tag: tag, found_by: foundBy }, { status });
  if (status === "done") await r4Worked(tables, tag, id, companyRow, contact);
  return id;
}

/** An asks row as the engine leaves it: asking (or settled), the roles of its round asked, its person, the pull that asked last. */
const r4Ask = (tag, rowId, domain, { demo = false, done = [], total = 2, found = null, run = null, state = "asking", why = null, settledAt = null, refused = null } = {}) =>
  pool.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at, found_row_id, last_run_id,
                                    round_started_at, last_asked_at, refused)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() - interval '20 days', now() - interval '1 day', $12)`,
    [rowId, demo, tag, domain, done, total, state, why, settledAt, found, run, refused]
  );
const r4AskOf = (rowId, demo = false) => one(`SELECT * FROM clay_company_asks WHERE company_row_id = $1 AND demo = $2`, [rowId, demo]);
/** An asks row in brief, for the checks' details. */
const r4Brief = (a) => a && { r: Number(a.company_row_id), demo: a.demo, s: a.state, w: a.settled_why, d: a.roles_done, f: a.found_row_id === null ? null : Number(a.found_row_id) };

async function partP11() {
  for (const t of R4_ALL) await pClient(t);
  const switches = (over = {}) => eSwitches({ tags: [...ALL_TAGS(), ...R2_ALL, ...R3_ALL, ...R4_ALL], ...over, extra: { page_size: 25, ...(over.extra ?? {}) } });
  await switches();
  await pPeople({ tags: [...P_TAGS, ...R2_ALL, ...R3_ALL, ...R4_ALL] });
  /** A sweep of the P11 clients only. */
  const sweep = (opts = {}) => settleClayAsks(pool, { tags: R4_ALL, ...opts });
  const [R1, R2] = R4_ROLES;
  const M = R4_TAGS.main;
  const O = R4_TAGS.open;
  const mt = await inTx(pool, (c) => ensurePipelineTables(c, M));
  const ot = await inTx(pool, (c) => ensurePipelineTables(c, O));
  const md = (n) => r3Domain(M, n);
  /** @type {Record<number, number>} M's company rows by number */
  const c = {};
  for (let n = 1; n <= 13; n++) c[n] = await r2Company(mt, M, 400 + n, { domain: md(n) });
  // The twelfth is an AI Ark company row (an aiark_id): settled as any other, never queued again.
  await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'aiark_id', $2, 'done', '"cltest-r4a-aiark-12"'::jsonb)`,
    [c[12], mt.companies]);
  const ended = await r4Pull(M, "done");
  const cancelled = await r4Pull(M, "cancelled");
  const errored = await r4Pull(M, "error");
  const p1 = await r4Person(mt, M, c[1], "p1", { usable: true });
  const p2 = await r4Person(mt, M, c[2], "p2", { verdict: "enrichley", outcome: "Waiting for Enrichley" });
  const p3 = await r4Person(mt, M, c[3], "p3");
  /** @type {Record<number, string>} the People row's run_status under the fifth to the eighth, each still being worked */
  const busy = { 5: "held", 6: "queued", 7: "running", 8: "waiting" };
  /** @type {Record<number, number>} */
  const pw = {};
  for (const [n, status] of Object.entries(busy)) pw[Number(n)] = await r4Person(mt, M, c[Number(n)], `p${n}`, { status });
  const q9u = await r4Person(mt, M, c[9], "q9u", { usable: true, foundBy: "aiark" });
  const q9w = await r4Person(mt, M, c[9], "q9w", { status: "queued", foundBy: "aiark" });
  const p10 = await r4Person(mt, M, c[10], "p10");
  const q11 = await r4Person(mt, M, c[11], "q11", { usable: true, foundBy: "aiark" });
  const refusedAt = new Date(Date.now() - 10 * 864e5).toISOString();
  await r4Ask(M, c[1], md(1), { done: [R1], found: p1, run: ended });
  await r4Ask(M, c[1], md(1), { demo: true, run: ended }); // a demo pull's ask of the same company: its own row, settled on its own
  await r4Ask(M, c[2], md(2), { done: [R1, R2], found: p2, run: ended });
  await r4Ask(M, c[3], md(3), { done: [R1, R2], found: p3, run: cancelled });
  await r4Ask(M, c[4], md(4), { done: [R1, R2], run: errored });
  for (const n of [5, 6, 7, 8]) await r4Ask(M, c[n], md(n), { done: [R1, R2], found: pw[n], run: ended });
  await r4Ask(M, c[9], md(9), { done: [R1], run: ended });
  await r4Ask(M, c[10], md(10), { done: [R1], found: p10, run: ended });
  await r4Ask(M, c[11], md(11), { done: [R1], run: ended });
  await r4Ask(M, c[12], md(12), { done: [R1, R2], run: ended });
  await r4Ask(M, c[13], md(13), { state: "settled", why: "refused", settledAt: refusedAt, refused: "Invalid company domain", run: ended });
  // The other client's pull is still open: its company is its engine's.
  const open = await r4Pull(O, "running");
  const o1 = await r2Company(ot, O, 401, { domain: r3Domain(O, 1) });
  const po1 = await r4Person(ot, O, o1, "po1");
  await r4Ask(O, o1, r3Domain(O, 1), { done: [R1, R2], found: po1, run: open });
  const tables = [mt.companies, mt.people, ot.companies, ot.people];
  const rowsNow = () => all(`SELECT id, run_status, updated_at FROM enrich_rows WHERE table_id = ANY($1::uuid[]) ORDER BY id`, [tables]);
  const rowsBefore = await rowsNow();
  const aiarkBefore = await one(
    `SELECT (SELECT count(*) FROM aiark_people_run_companies WHERE company_row_id = $1)::int AS entries, (SELECT people_settled_at FROM enrich_companies WHERE row_id = $1) AS settled`,
    [c[12]]
  );

  section("P11a. The sweep: a company whose round has ended settles found (someone usable there, from any source) or all_roles (every role asked, nobody usable), once its last pull has ended and nobody under it is being worked");
  // A Start (or a page) holding the fourth company's asks row while the sweep runs: skipped, never waited for.
  const holder = await pool.connect();
  let s1 = null;
  let took = 0;
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT 1 FROM clay_company_asks WHERE company_row_id = $1 AND demo = false FOR UPDATE`, [c[4]]);
    const t0s = Date.now();
    s1 = await sweep();
    took = Date.now() - t0s;
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }
  const got = (r) => (r?.companies ?? []).map((x) => [x.row_id, x.demo, x.why, x.found_row_id]);
  check("settled: the first (its round's person usable) live and demo, the second (waiting for Enrichley), the eleventh (usable from another source) found; the third (its person no usable email, its pull cancelled) and the twelfth (nobody) all_roles; lowest row first",
    s1?.ready === true && same(got(s1), [
      [c[1], false, "found", p1], [c[1], true, "found", p1], [c[2], false, "found", p2], [c[3], false, "all_roles", p3], [c[11], false, "found", q11], [c[12], false, "all_roles", null],
    ]) && s1.settled === 6 && s1.found === 4 && s1.all_roles === 2,
    JSON.stringify(s1));
  const a = {};
  for (let n = 1; n <= 13; n++) a[n] = await r4AskOf(c[n]);
  const oneDayMs = 864e5;
  check("... each settled with its reason and when (the days before it is asked again count from now), its roles as they were; found_row_id the person that made it found, else the round's own",
    [1, 2, 3, 11, 12].every((n) => a[n]?.state === "settled" && a[n].settled_at !== null && Math.abs(Date.now() - new Date(a[n].settled_at).getTime()) < oneDayMs) &&
      a[1].settled_why === "found" && Number(a[1].found_row_id) === p1 && same(a[1].roles_done, [R1]) && a[2].settled_why === "found" && Number(a[2].found_row_id) === p2 &&
      a[3].settled_why === "all_roles" && Number(a[3].found_row_id) === p3 && a[11].settled_why === "found" && Number(a[11].found_row_id) === q11 && same(a[11].roles_done, [R1]) &&
      a[12].settled_why === "all_roles" && a[12].found_row_id === null && (await r4AskOf(c[1], true))?.settled_why === "found",
    JSON.stringify([1, 2, 3, 11, 12].map((n) => r4Brief(a[n]))));
  check("left asking: the fourth (a Start held its row: skipped, the sweep never waited), the fifth to the eighth (their person held, queued, running, waiting), the ninth (someone usable, someone else still queued), the tenth (a role left, its person no usable email)",
    [4, 5, 6, 7, 8, 9, 10].every((n) => a[n]?.state === "asking" && a[n].settled_why === null && a[n].settled_at === null) && took < 5_000 &&
      same(PEOPLE_IN_WORK, ["held", "queued", "running", "waiting"]),
    JSON.stringify({ took, left: [4, 5, 6, 7, 8, 9, 10].map((n) => r4Brief(a[n])) }));
  const ao1 = await r4AskOf(o1);
  check("... the other client's company left too: every role asked, its person worked, but its pull still open (its engine's); a settled one (refused 10 days ago) untouched",
    ao1?.state === "asking" && a[13]?.state === "settled" && a[13].settled_why === "refused" && new Date(a[13].settled_at).toISOString() === refusedAt &&
      a[13].refused === "Invalid company domain",
    JSON.stringify({ o1: r4Brief(ao1), c13: r4Brief(a[13]) }));
  const rowsAfter = await rowsNow();
  const aiarkAfter = await one(
    `SELECT (SELECT count(*) FROM aiark_people_run_companies WHERE company_row_id = $1)::int AS entries, (SELECT people_settled_at FROM enrich_companies WHERE row_id = $1) AS settled`,
    [c[12]]
  );
  const pa = source("scripts/lib/enrich/pipeline-actions.mjs");
  check("nothing but asks rows written: no company or People row queued again or touched (the AI Ark company row, the twelfth, as it was: no AI Ark entry, no people settled)",
    rowsBefore.length > 20 && same(rowsAfter, rowsBefore) && same(aiarkAfter, aiarkBefore) && aiarkAfter.entries === 0 && aiarkAfter.settled === null,
    JSON.stringify({ before: rowsBefore.length, after: rowsAfter.length, aiarkAfter }));
  const asksSrc = source("scripts/lib/clay/asks.mjs");
  check("... the AI Ark company rows' hold (the one-button build): people_at_company reads run 2's live asks row as a people source; the sweep writes no row but the AI Ark company rows it queues again (P11h), never a People row",
    pa.includes(`export const PEOPLE_SOURCES = Object.freeze(["ai_ark", "clay"]);`) && pa.includes("FROM clay_company_asks WHERE company_row_id = $1 AND NOT demo") &&
      /UPDATE enrich_rows r\s+SET run_status = 'queued'/.test(asksSrc) && (asksSrc.match(/UPDATE enrich_rows/g) ?? []).length === 1 && !/INSERT INTO enrich_rows/.test(asksSrc));
  check("its log line names how many settled, how, and for which clients",
    settleLogLine(s1, CLAY_LABELS.peopleAtCompanies) === `Find People from LinkedIn (Clay): at its companies: 6 companies settled, 4 found, 2 asked every role (${M} 6)` &&
      settleLogLine({ ready: true, settled: 0, found: 0, all_roles: 0, companies: [] }, CLAY_LABELS.peopleAtCompanies) === null);
  const s2 = await sweep();
  const s3 = await sweep();
  check("the next sweep settles the fourth (its row no longer held: all_roles); the one after settles nothing",
    same(got(s2), [[c[4], false, "all_roles", null]]) && s3.settled === 0 && s3.companies.length === 0, JSON.stringify({ s2, s3 }));

  section("P11b. Once its people have been worked: settled at the next sweep; the open pull's company once its pull has ended");
  await r4Worked(mt, M, pw[5], c[5], { usable: true });
  await r4Worked(mt, M, pw[6], c[6]);
  await r4Worked(mt, M, q9w, c[9]);
  await pool.query(`UPDATE clay_runs SET status = 'done', finished_at = now() WHERE id = $1`, [open]);
  const s4 = await sweep();
  check("the fifth found (its person usable), the sixth all_roles (its person kept), the ninth found (the usable one, not the one still queued before), the other client's all_roles; the seventh and eighth still being worked, the tenth still a role left",
    same(got(s4), [[c[5], false, "found", pw[5]], [c[6], false, "all_roles", pw[6]], [c[9], false, "found", q9u], [o1, false, "all_roles", po1]].sort((x, y) => Number(x[0]) - Number(y[0]))) &&
      (await r4AskOf(c[7]))?.state === "asking" && (await r4AskOf(c[8]))?.state === "asking" && (await r4AskOf(c[10]))?.state === "asking",
    JSON.stringify(s4));
  const next10 = await atCompaniesRead(pool, { tag: M, roles: R4_ROLES });
  check("... the tenth, a role left and nobody usable, is the one company the next pull would ask, carrying its round on at its next role",
    same(next10?.companies.map((x) => [x.row_id, x.resuming, x.role, x.roles_done]), [[c[10], true, R2, [R1]]]) && next10?.counts.recent === 5 && next10.counts.goodLead === 5 &&
      next10.counts.inWork === 2,
    JSON.stringify({ companies: next10?.companies, counts: next10?.counts }));

  section("P11c. The limit: only the companies that settle count towards it, lowest row first, so one still being worked never holds the rest back");
  /** @type {Record<number, number>} */
  const e = {};
  for (const n of [14, 15, 16]) {
    e[n] = await r2Company(mt, M, 400 + n, { domain: md(n) });
    await r4Ask(M, e[n], md(n), { done: [R1, R2], run: ended });
  }
  const l1 = await sweep({ limit: 1 });
  const l2 = await sweep({ limit: 1 });
  const l3 = await sweep();
  check("limit 1: the fourteenth (the seventh and eighth, lower rows still being worked, take no room); then the fifteenth; then the sixteenth",
    same(got(l1), [[e[14], false, "all_roles", null]]) && same(got(l2), [[e[15], false, "all_roles", null]]) && same(got(l3), [[e[16], false, "all_roles", null]]) &&
      (await sweep({ limit: 0 })).settled === 0,
    JSON.stringify({ l1: got(l1), l2: got(l2), l3: got(l3) }));

  section("P11d. The days before a settled company is asked again (clay_search.at_companies.recheck_days): counted from when it settled");
  await pool.query(`UPDATE clay_company_asks SET settled_at = now() - interval '100 days' WHERE company_row_id = ANY($1::bigint[]) AND demo = false`, [[c[3], c[13]]]);
  const back = await atCompaniesRead(pool, { tag: M, roles: R4_ROLES, recheckDays: 90 });
  const now0 = await atCompaniesRead(pool, { tag: M, roles: R4_ROLES, recheckDays: 0 });
  const byRow = (r) => Object.fromEntries((r?.companies ?? []).map((x) => [x.row_id, [x.resuming, x.role]]));
  check("settled 100 days ago (past 90): the third (all_roles) and the thirteenth (refused) come back to begin a new round at the first role; those settled lately don't; the found ones stay out with their usable person",
    same(byRow(back), { [c[3]]: [false, R1], [c[10]]: [true, R2], [c[13]]: [false, R1] }) && back?.counts.recent === 6 && back.counts.goodLead === 5,
    JSON.stringify({ companies: back?.companies, counts: back?.counts }));
  check("... with 0 days, every company settled all_roles is back at once (none recent), the found ones still out with their usable person",
    now0?.counts.recent === 0 && now0.counts.goodLead === 5 && [c[4], c[6], c[12], e[14], e[15], e[16]].every((id) => byRow(now0)[id]?.[0] === false),
    JSON.stringify(now0?.counts));

  section("P11e. Judged again: what another session commits between the lock and the settle is what the settle reads");
  for (const n of [17, 18]) {
    e[n] = await r2Company(mt, M, 400 + n, { domain: md(n) });
    await r4Ask(M, e[n], md(n), { done: [R1, R2], run: ended });
  }
  /** @type {any} */
  let lockedNow = null;
  /** @type {Record<number, number>} */
  const late = {};
  const j1 = await sweep({
    onLocked: async (keys) => {
      lockedNow = keys;
      late[17] = await r4Person(mt, M, e[17], "late17", { status: "queued" });
      late[18] = await r4Person(mt, M, e[18], "late18", { usable: true });
    },
  });
  check("both locked with nobody under them; a person queued under one and a usable one written under the other meanwhile: the first left asking (in work now), the second settled found with that person, not all_roles",
    same(lockedNow, [{ row_id: e[17], demo: false }, { row_id: e[18], demo: false }]) && same(got(j1), [[e[18], false, "found", late[18]]]) &&
      (await r4AskOf(e[17]))?.state === "asking",
    JSON.stringify({ lockedNow, j1 }));
  await r4Worked(mt, M, late[17], e[17]);
  const j2 = await sweep();
  check("... once that person has been worked (no usable email), the next sweep settles the first all_roles", same(got(j2), [[e[17], false, "all_roles", null]]),
    JSON.stringify(j2));

  section("P11f. Through the engine: a round carried on at its next role by a later pull, settled by the sweep once its person has been worked, asked again only after its days");
  const F = R4_TAGS.flow;
  const ft = await inTx(pool, (cl) => ensurePipelineTables(cl, F));
  const fd = (n) => r3Domain(F, n);
  /** @type {Record<number, number>} */
  const f = {};
  for (const n of [1, 2, 3]) f[n] = await r2Company(ft, F, 400 + n, { domain: fd(n), company: demoCompanyName(fd(n)) });
  const personAtRow = (rowId) =>
    one(
      `SELECT r.id, r.run_status FROM enrich_rows r JOIN enrich_cells x ON x.row_id = r.id AND x.column_key = 'company_row' AND x.value #>> '{}' = $2
        WHERE r.table_id = $1 AND starts_with(r.row_key, 'clay:') ORDER BY r.id LIMIT 1`,
      [ft.people, String(rowId)]
    );
  const rf1 = (await r2Start(F, { size: 40 })).run;
  const [fr1, fr2] = (rf1?.filters?.parts?.roles ?? []).map((r) => r.role);
  const g1 = r3Rig();
  g1.state.atByDomain = { [fd(1)]: "name", [fd(3)]: "name" };
  const d1 = await eDrive(rf1.id, g1.clientFor);
  const [pf1, pf3] = [await personAtRow(f[1]), await personAtRow(f[3])];
  const f1a = await r4AskOf(f[1]);
  check("the first pull: someone written at the first and third companies (held, waiting for the people release), the second asked both roles and settled all_roles by the engine; the first and third still asking at their first role",
    d1.status === "done" && pf1?.run_status === "held" && pf3?.run_status === "held" && (await r4AskOf(f[2]))?.settled_why === "all_roles" &&
      same(f1a?.roles_done, [fr1]) && f1a.state === "asking" && Number(f1a.found_row_id) === Number(pf1.id) && (await r4AskOf(f[3]))?.state === "asking",
    JSON.stringify({ d: d1.status, pf1, pf3, f1: r4Brief(f1a) }));
  const sf1 = await sweep();
  check("... the sweep leaves both: their people are held, still to be worked", sf1.settled === 0, JSON.stringify(sf1));
  await r4Worked(ft, F, Number(pf1.id), f[1]);
  await r4Worked(ft, F, Number(pf3.id), f[3], { usable: true });
  const sf2 = await sweep();
  check("worked: the third (its person usable) settled found; the first (its person no usable email, a role left) left asking for the next pull",
    same(got(sf2), [[f[3], false, "found", Number(pf3.id)]]) && (await r4AskOf(f[1]))?.state === "asking", JSON.stringify(sf2));
  const rf2 = (await r2Start(F, { size: 40 })).run;
  check("the next Start asks only the first company, at its second role (its round carried on); the second settled lately and the third with its usable person are left",
    same(rf2?.queries?.map((q) => [q.role, q.rows]), [[fr2, [f[1]]]]) && (await r4AskOf(f[1]))?.last_run_id === rf2.id,
    JSON.stringify(rf2?.queries?.map((q) => ({ role: q.role, rows: q.rows })) ?? rf2));
  const d2 = await eDrive(rf2.id, r3Rig().clientFor);
  const f1b = await r4AskOf(f[1]);
  check("... nobody there at its second role: every role asked, but its round wrote someone, so the engine leaves it asking (whether anyone usable is there is the sweep's)",
    d2.status === "done" && f1b?.state === "asking" && same(f1b.roles_done, [fr1, fr2]) && Number(f1b.found_row_id) === Number(pf1.id),
    JSON.stringify({ d: d2.status, f1: r4Brief(f1b) }));
  const sf3 = await sweep();
  check("... the sweep then settles it all_roles, its round's person kept", same(got(sf3), [[f[1], false, "all_roles", Number(pf1.id)]]), JSON.stringify(sf3));
  const rf3 = await r2Start(F, { size: 40 });
  check("a Start now finds nothing to ask (each company settled lately or with someone usable), in words, nothing written",
    rf3.code === "no_companies" && rf3.status === 409 && (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE client_tag = $1 AND status IN ('queued', 'running')`, [F]))?.n === 0,
    JSON.stringify(rf3));
  await pool.query(`UPDATE clay_company_asks SET settled_at = now() - interval '100 days' WHERE company_row_id = $1 AND demo = false`, [f[1]]);
  await pool.query(`UPDATE clay_company_asks SET settled_at = now() - interval '40 days' WHERE company_row_id = $1 AND demo = false`, [f[2]]);
  const rf4 = (await r2Start(F, { size: 40 })).run;
  const f1c = await r4AskOf(f[1]);
  const f2c = await r4AskOf(f[2]);
  check("100 days on: the first company begins a new round at the first role (its roles, its person and its round's start begun again); the second, settled 40 days ago, is left (the setting's 90 days)",
    same(rf4?.queries?.map((q) => [q.role, q.rows]), [[fr1, [f[1]]]]) && f1c?.state === "asking" && f1c.roles_done.length === 0 && f1c.found_row_id === null &&
      f1c.last_run_id === rf4.id && Math.abs(Date.now() - new Date(f1c.round_started_at).getTime()) < oneDayMs &&
      f2c?.state === "settled" && f2c.settled_why === "all_roles" && f2c.last_run_id === rf1.id,
    JSON.stringify({ q: rf4?.queries?.map((q) => ({ role: q.role, rows: q.rows })), f1: r4Brief(f1c), f2: r4Brief(f2c) }));
  if (rf4) await cancelClayRun(pool, { id: rf4.id });
  // The days are the setting's (clay_search.at_companies.recheck_days), read at each Start: at 30, the second is back.
  await switches({ extra: { at_companies: { recheck_days: 30 } } });
  const rf5 = await r2Start(F, { size: 40 });
  await switches({ extra: { at_companies: {} } });
  const f2d = await r4AskOf(f[2]);
  check("... with the days set to 30, the next Start asks the second again too, a new round at the first role, after the first (its round carried on from the cancelled pull)",
    same(rf5.run?.queries?.map((q) => [q.role, q.rows]), [[fr1, [f[1], f[2]]]]) && rf5.run.filters?.recheck_days === 30 && f2d?.state === "asking" &&
      f2d.settled_why === null && f2d.settled_at === null && f2d.roles_done.length === 0 && f2d.last_run_id === rf5.run.id &&
      Math.abs(Date.now() - new Date(f2d.round_started_at).getTime()) < oneDayMs,
    JSON.stringify({ q: rf5.run?.queries?.map((q) => ({ role: q.role, rows: q.rows })) ?? rf5, f2: r4Brief(f2d) }));
  if (rf5.run) await cancelClayRun(pool, { id: rf5.run.id });
  // A Start and the sweep at once: between the Start's read and its lock, the first company's person turns usable and
  // the worker's sweep (its own transaction) settles it found.
  const runsBefore = (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE client_tag = $1`, [F])).n;
  /** @type {any} */
  let raced = null;
  const rf6 = await r2Start(F, {
    size: 40,
    onCompaniesRead: async () => {
      await pool.query(`UPDATE enrich_contacts SET usable = true, verdict = 'approved', outcome = 'Approved email' WHERE row_id = $1`, [Number(pf1.id)]);
      raced = await sweep();
    },
  });
  const f2e = await r4AskOf(f[2]);
  check("a Start the sweep overtakes (the first company, read as carrying on its round, settled found before the Start locked it): refused (409 companies_changed), nothing written",
    rf6.status === 409 && rf6.code === "companies_changed" && same(got(raced), [[f[1], false, "found", Number(pf1.id)]]) &&
      (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE client_tag = $1`, [F])).n === runsBefore && f2e?.state === "asking" &&
      f2e.last_run_id === rf5.run?.id,
    JSON.stringify({ rf6, raced, f2: r4Brief(f2e) }));

  section("P11g. Its guards: a pool only, the tags a list, the hook a function, and before 161 nothing");
  const cl = await pool.connect();
  let notPool = null;
  try {
    notPool = await failure(settleClayAsks(cl));
  } finally {
    cl.release();
  }
  const badTags = await failure(settleClayAsks(pool, { tags: "CLTEST_R4A" }));
  const badHook = await failure(settleClayAsks(pool, { tags: R4_ALL, onLocked: /** @type {any} */ ("later") }));
  const missing = {
    totalCount: 0,
    connect: async () => ({
      query: async (sql) => {
        if (/clay_company_asks/.test(sql)) throw Object.assign(new Error('relation "clay_company_asks" does not exist'), { code: "42P01" });
        return { rows: [] };
      },
      release() {},
    }),
  };
  const before161 = await settleClayAsks(missing);
  check("a client (not a pool), tags that are not a list and a hook that is not a function are refused in words; before 161 (no asks table) nothing is settled and it says so (ready false), never throwing",
    /needs a pool/.test(notPool?.message ?? "") && /tags must be a list/.test(badTags?.message ?? "") && /onLocked must be a function/.test(badHook?.message ?? "") &&
      before161.ready === false && before161.settled === 0,
    JSON.stringify({ notPool: notPool?.message, badTags: badTags?.message, badHook: badHook?.message, before161 }));

  section("P11h. The AI Ark company rows' hold: once a company's live ask has settled, its AI Ark row is queued again until its people_at_company reads it, so its AI searches can run");
  /** An AI Ark company row of a client (an aiark_id), with its people_at_company cell as a pass left it (clay: the run-2 source it read; null: no cell). */
  const hRow = async (tables, tag, n, { aiark = true, clay = "looking", status = "done", finished = "1 hour" } = {}) => {
    const id = await r2Company(tables, tag, 600 + n, { domain: r3Domain(tag, 600 + n) });
    if (aiark) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'aiark_id', $2, 'done', $3::jsonb)`, [id, tables.companies, JSON.stringify(`cltest-h-${n}`)]);
    }
    if (clay !== null) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'people_at_company', $2, 'done', $3::jsonb)`, [
        id, tables.companies, JSON.stringify({ looked: true, settled: false, sources: { ai_ark: "not_looked", clay } }),
      ]);
    }
    await pool.query(
      `UPDATE enrich_rows SET run_status = $2, finished_at = now() - $3::interval,
              attempts = CASE WHEN $2 = 'error' THEN 3 ELSE attempts END, last_error = CASE WHEN $2 = 'error' THEN 'a made-up error' END
        WHERE id = $1`,
      [id, status, finished]
    );
    return id;
  };
  const settledAsk = (tag, id, n, { demo = false, ago = "5 minutes" } = {}) =>
    pool.query(
      `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at, last_run_id)
       VALUES ($1, $2, $3, $4, $5, 2, 'settled', 'all_roles', now() - $6::interval, $7)`,
      [id, demo, tag, r3Domain(tag, 600 + n), R4_ROLES, ago, ended]
    );
  const h = {};
  h.due = await hRow(mt, M, 1); // done before the settle, its cell reading run 2 as asking: queued again
  h.read = await hRow(mt, M, 2, { clay: "settled" }); // its cell reads the settle already
  h.maps = await hRow(mt, M, 3, { aiark: false }); // no AI Ark id (a Google Maps place, a Clay company): its AI searches never waited
  h.demo = await hRow(mt, M, 4); // only a demo pull's ask settled
  h.running = await hRow(mt, M, 5, { status: "running" }); // being worked now: left for its own pass
  h.later = await hRow(mt, M, 6, { finished: "1 hour" }); // worked well after its ask settled, its cell still not reading it: never again
  h.old = await hRow(mt, M, 7, { finished: "4 days" }); // settled 3 days ago: outside the 2 days
  h.nocell = await hRow(mt, M, 8, { clay: null }); // its people side never worked: no cell to read the settle
  h.error = await hRow(mt, M, 9, { status: "error" }); // its last pass failed: queued again too
  const ho = await hRow(ot, O, 10); // another client's
  for (const [k, n] of [["due", 1], ["read", 2], ["maps", 3], ["running", 5], ["nocell", 8], ["error", 9]]) await settledAsk(M, h[k], n);
  await settledAsk(M, h.demo, 4, { demo: true });
  await settledAsk(M, h.later, 6, { ago: "3 hours" });
  await settledAsk(M, h.old, 7, { ago: "3 days" });
  await settledAsk(O, ho, 10);
  const statusOf = async (id) => (await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [id])).run_status;
  const q1 = await settleClayAsks(pool, { tags: [M] });
  const queued = Object.fromEntries(await Promise.all(Object.entries(h).map(async ([k, id]) => [k, await statusOf(id)])));
  check("queued again: the AI Ark row done (or in error) before its live ask settled whose people_at_company does not read run 2 as settled; left: one reading it, one with no AI Ark id, a demo ask's, one being worked, one worked well after the settle, an ask settled 3 days ago, one with no cell, another client's",
    same(q1.requeued, [h.due, h.error].sort((a, b) => a - b)) && queued.due === "queued" && queued.error === "queued" &&
      ["read", "maps", "demo", "later", "old", "nocell"].every((k) => queued[k] === "done") && queued.running === "running" && (await statusOf(ho)) === "done" &&
      CLAY_ASKS_REQUEUE_MINUTES === 30 && CLAY_ASKS_REQUEUE_LIMIT === 500,
    JSON.stringify({ requeued: q1.requeued, h, queued }));
  const errAfter = await one(`SELECT attempts, last_error, claim_token, next_run_at <= now() AS due FROM enrich_rows WHERE id = $1`, [h.error]);
  check("... with no attempt or error carried over, due now; and its log line says so",
    errAfter.due === true && errAfter.attempts === 0 && errAfter.last_error === null && errAfter.claim_token === null &&
      settleLogLine({ ...q1, settled: 0, companies: [] }, CLAY_LABELS.peopleAtCompanies) === "Find People from LinkedIn (Clay): at its companies: 2 AI Ark company rows queued again for their AI searches" &&
      settleLogLine({ ready: true, settled: 1, found: 0, all_roles: 1, companies: [{ client_tag: M }], requeued: [h.due] }, CLAY_LABELS.peopleAtCompanies) ===
        `Find People from LinkedIn (Clay): at its companies: 1 company settled, 0 found, 1 asked every role (${M} 1); 1 AI Ark company row queued again for their AI searches`,
    JSON.stringify(await one(`SELECT attempts, last_error FROM enrich_rows WHERE id = $1`, [h.error])));
  const q2 = await settleClayAsks(pool, { tags: [M] });
  // Its pass reads the settle: done again, its cell now reading run 2 as settled.
  await pool.query(`UPDATE enrich_rows SET run_status = 'done', finished_at = now() WHERE id = ANY($1::bigint[])`, [[h.due, h.error]]);
  await pool.query(`UPDATE enrich_cells SET value = jsonb_set(value, '{sources,clay}', '"settled"') WHERE row_id = ANY($1::bigint[]) AND column_key = 'people_at_company'`, [[h.due, h.error]]);
  const q3 = await settleClayAsks(pool, { tags: [M] });
  const q4 = await settleClayAsks(pool, { tags: [O] });
  check("never twice: a row already queued is left; once its pass reads the settle it is never queued again; the other client's when its own sweep comes",
    same(q2.requeued, []) && same(q3.requeued, []) && same(q4.requeued, [ho]) && (await statusOf(ho)) === "queued", JSON.stringify({ q2: q2.requeued, q3: q3.requeued, q4: q4.requeued }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [ho]);

  section("P11i. A company marked a duplicate after its round found someone (C6 build stage 10: the person then listed under its own row): both rounds settle found");
  /** @type {Record<number, number>} */
  const hd = {};
  for (const n of [19, 20]) hd[n] = await r2Company(mt, M, 400 + n, { domain: md(n) });
  // The nineteenth's round found someone usable at its first role; then it is marked a duplicate of the twentieth (asked
  // at its first role, nobody found there), and its person follows to the twentieth.
  const ph = await r4Person(mt, M, hd[19], "p19", { usable: true });
  await pool.query(`UPDATE enrich_companies SET duplicate_of = $2 WHERE row_id = $1`, [hd[19], hd[20]]);
  const hm = await followOwnRows(pool, [hd[19]]);
  await r4Ask(M, hd[19], md(19), { done: [R1], found: ph, run: ended });
  await r4Ask(M, hd[20], md(20), { done: [R1], run: ended });
  const placedH = await one(`SELECT company_row_id::bigint AS under, moved_from::bigint AS moved FROM enrich_contacts WHERE row_id = $1`, [ph]);
  const hs = await sweep();
  const [h19, h20] = [await r4AskOf(hd[19]), await r4AskOf(hd[20])];
  check("the duplicate's round settles found by the person found under it (listed under the own row, moved_from it); the own row's by that person listed under it; a role left on each",
    hm.moved === 1 && Number(placedH?.under) === hd[20] && Number(placedH?.moved) === hd[19] &&
      h19?.state === "settled" && h19.settled_why === "found" && Number(h19.found_row_id) === ph &&
      h20?.state === "settled" && h20.settled_why === "found" && Number(h20.found_row_id) === ph && same(h19.roles_done, [R1]) && same(h20.roles_done, [R1]),
    JSON.stringify({ hm, placedH, h19: r4Brief(h19), h20: r4Brief(h20), sweep: got(hs) }));
}

/**
 * P11's plan check, inside P9e's transaction (its 20,000 company rows and 3,000 People rows, rolled back with it): each
 * company row an asks row (asking, its last pull ended; every other one with every role asked), then the sweep's two
 * statements EXPLAINed and run on that client.
 */
async function p11BigPlan(c, tag) {
  section("P9f. Run 2's sweep (asks.mjs, part P11) on these 20,000 company rows: its plan (the same transaction, rolled back)");
  await c.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, last_run_id)
     SELECT e.row_id, false, $1, e.domain, CASE WHEN e.row_id % 2 = 0 THEN ARRAY['facility_office', 'ceo'] ELSE ARRAY['facility_office'] END, 2, 'asking', NULL
       FROM enrich_companies e WHERE e.client_tag = $1`,
    [tag]
  );
  await c.query("ANALYZE clay_company_asks");
  const plans = [];
  for (const [sql, params] of [
    [CLAY_ASKS_LOCK_SQL, [500, [tag]]], [CLAY_ASKS_LOCK_SQL, [500, null]], [CLAY_ASKS_SETTLE_SQL, [JSON.stringify([{ row_id: 1, demo: false }])]],
    [CLAY_ASKS_REQUEUE_SQL, [500, [tag], CLAY_ASKS_REQUEUE_MINUTES]], [CLAY_ASKS_REQUEUE_SQL, [500, null, CLAY_ASKS_REQUEUE_MINUTES]],
  ]) {
    const { rows: [ex] } = await c.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
    plans.push(planNodes(ex["QUERY PLAN"][0].Plan));
  }
  const seq = plans.flat().filter((x) => x["Node Type"] === "Seq Scan" && ["enrich_cells", "enrich_rows", "enrich_contacts", "leads"].includes(x["Relation Name"]));
  const cellIdx = new Set(plans.flat().filter((x) => /^enrich_cells_/.test(x["Index Name"] ?? "")).map((x) => x["Index Name"]));
  check("EXPLAIN (a client's sweep, every client's, the settle, and the AI Ark rows' queue again for a client and for all): no Seq Scan on enrich_cells, enrich_rows, enrich_contacts or leads; enrich_cells only by its primary key",
    seq.length === 0 && same([...cellIdx], ["enrich_cells_pkey"]),
    JSON.stringify({ seq: seq.map((x) => ({ rel: x["Relation Name"], filter: x.Filter })), cellIdx: [...cellIdx] }));
  const t0 = Date.now();
  const { rows: locked } = await c.query(CLAY_ASKS_LOCK_SQL, [CLAY_ASKS_SETTLE_LIMIT, [tag]]);
  const { rows: settledBig } = await c.query(CLAY_ASKS_SETTLE_SQL, [JSON.stringify(locked.map((r) => ({ row_id: Number(r.company_row_id), demo: r.demo })))]);
  const ms = Date.now() - t0;
  check(`... run on those 20,000 asks rows: ${CLAY_ASKS_SETTLE_LIMIT} locked and settled, each all_roles or found, in well under its 30 s`,
    locked.length === CLAY_ASKS_SETTLE_LIMIT && settledBig.length === CLAY_ASKS_SETTLE_LIMIT && settledBig.every((r) => ["all_roles", "found"].includes(r.settled_why)) && ms < 15_000,
    JSON.stringify({ locked: locked.length, settled: settledBig.length, ms }));
}

// ── P9. Run 2's companies (scripts/lib/clay/companies.mjs): seeded rows, no Clay ─
// Made-up clients (tags CLTEST_AT...). Their Companies (pipeline), People
// (pipeline) and AI Ark tab tables are made by hand (the rule reads no column
// definition), with company rows carrying the cells and summaries the rule
// reads, People rows and their contacts, AI Ark tab people, an open client
// run, an open AI Ark people run, an open Clay pull and asks rows. All of it is
// removed at the end (atCleanup, eCleanup). The big client's 20,000 rows live
// inside one transaction that is rolled back.

const AT_TAGS = { main: `${CL}AT1`, big: `${CL}AT2` };
eMade.tags.push(...Object.values(AT_TAGS));
const AT_KEYWORD = "quuxatword";
const AT_ROLES = ["facility_office", "operations", "ceo"];

/** The asks rows, client runs and AI Ark people runs of the P9 clients, removed (their tables go with eCleanup). */
async function atCleanup() {
  const tags = Object.values(AT_TAGS);
  await pool.query(`DELETE FROM clay_company_asks WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM aiark_people_runs WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM client_runs WHERE client_tag = ANY($1::text[])`, [tags]);
}

/** A made-up client with its people keywords (read when no keywords are given); no originals: the rule reads no template. */
async function atClient(tag) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, NULL)`, [tag, `Clay test ${tag.slice(CL.length)}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', '{}', false, now())`,
    [tag, JSON.stringify([SPRINGFIELD_IL])]
  );
  await pool.query(
    `INSERT INTO client_linkedin_settings (client_tag, kind, include_locations, exclude_locations, exclude_keywords, source)
     VALUES ($1, 'people', $2, '[]', $3, 'manual')`,
    [tag, JSON.stringify([SPRINGFIELD_IL]), [AT_KEYWORD]]
  );
}

/** A client's Companies (pipeline), People (pipeline) and AI Ark tab tables, made by hand on `db`. */
async function atTables(db, tag) {
  const make = async (kind, name, template) =>
    (await db.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, $2, $3, $4) RETURNING id`, [tag, kind, name, template])).rows[0].id;
  return {
    co: await make("companies", "Companies (pipeline)", "companies_v2"),
    pe: await make("people", "People (pipeline)", "people_v1"),
    ak: await make("ai_ark", "AI Ark pull (made up)", null),
  };
}

/** A row with its cells (each a JSON value; undefined: no cell). */
async function atRow(tableId, rowKey, cells, { status = "done", clientRun = null } = {}) {
  const { rows: [r] } = await pool.query(
    `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status, client_run_id) VALUES ($1, $2, '', $3, $4) RETURNING id`,
    [tableId, rowKey, status, clientRun]
  );
  for (const [k, v] of Object.entries(cells)) {
    if (v !== undefined) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [r.id, k, tableId, JSON.stringify(v)]);
    }
  }
  return Number(r.id);
}

const atDomain = (n) => `cltest-at${n}.example`;

/**
 * A company row of the main P9 client with the cells the rule reads (in_area, held_people, the domain input, the
 * description) and its summary; by default a plain row run 2 would ask about. held null: no held_people cell (the
 * database check has not answered); summary false: a row still in its first pass, with no summary yet.
 */
async function atCompany(t, n, over = {}) {
  const o = {
    status: "done", passes: true, never_contact: false, outcome: "No general email found", in_area: true, held: 0, summary: true, domain: atDomain(n),
    domainInput: undefined, company: `Madeup Firm ${n}`, industry: "Widget Making", description: "A made-up firm.", clientRun: null, duplicateOf: null, ...over,
  };
  const id = await atRow(t.co, `cltest-at:${n}`, {
    in_area: o.in_area, held_people: o.held === null ? undefined : { count: o.held }, domain: o.domainInput ?? o.domain ?? "", description: o.description,
  }, { status: o.status, clientRun: o.clientRun });
  if (o.summary) {
    await pool.query(
      `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, industry, passes, never_contact, outcome, duplicate_of)
       VALUES ($1, $2, $3, 'Google Maps', $4, $5, $6, $7, $8, $9, $10)`,
      [id, t.co, AT_TAGS.main, o.company, o.domain, o.industry, o.passes, o.never_contact, o.outcome, o.duplicateOf]
    );
  }
  return id;
}

/** A People row (under a company row or not), with its outcome and use_domain when given. */
const atPerson = (t, key, { status = "done", companyRow = null, outcome = undefined, useDomain = undefined } = {}) =>
  atRow(t.pe, `cltest-atp:${key}`, { company_row: companyRow == null ? undefined : String(companyRow), person_outcome: outcome, use_domain: useDomain }, { status });

/** A People row's contact (enrich_contacts), as its projection writes it. */
const atContact = (t, personRow, companyRow, { usable, verdict, outcome }) =>
  pool.query(
    `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, verdict, usable, outcome) VALUES ($1, $2, $3, $4, 'person', $5, $6, $7)`,
    [personRow, companyRow, t.pe, AT_TAGS.main, verdict, usable, outcome]
  );

/** A company's asks row (161): settled some days ago, or still asking with the roles done so far. */
const atAsk = (rowId, domain, { demo = false, state = "settled", why = "all_roles", daysAgo = 0, rolesDone = [], rolesTotal = 3, lastRun = null } = {}) =>
  pool.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at, last_run_id, last_asked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7 = 'settled' THEN now() - make_interval(days => $9::int) END, $10, now())`,
    [rowId, demo, AT_TAGS.main, domain, rolesDone, rolesTotal, state, state === "settled" ? why : null, daysAgo, lastRun]
  );

/** Every node of an EXPLAIN (FORMAT JSON) plan, the init plans, sub plans and CTEs included. */
const planNodes = (plan, out = []) => {
  out.push(plan);
  for (const p of plan.Plans ?? []) planNodes(p, out);
  return out;
};

// The big client: 20,000 company rows (one in ten not passing, one in ten queued, one in fifty with a lead held there,
// every hundredth on the previous row's domain), 500 more still in their first pass (no summary), 3,000 People rows
// (a third in work, a third approved at a company's domain, half of those with a usable contact) and 1,000 AI Ark tab
// people (half Ready to add). $1 the table, $2 the client.
const AT_BIG_COMPANIES_SQL = `
  WITH r AS (
    INSERT INTO enrich_rows (table_id, row_key, search_text, run_status)
    SELECT $1, 'cltest-big:' || g, '', CASE WHEN g % 10 = 1 THEN 'queued' ELSE 'done' END FROM generate_series(1, 20000) g
    RETURNING id, split_part(row_key, ':', 2)::int AS g
  ), s AS (
    INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, industry, passes, never_contact, outcome)
    SELECT r.id, $1, $2, 'Google Maps', 'Madeup Big Firm ' || r.g, 'cltest-big' || CASE WHEN r.g % 100 = 0 THEN r.g - 1 ELSE r.g END || '.example',
           'Widget Making', r.g % 10 <> 0, false, 'No general email found'
      FROM r
    RETURNING 1
  )
  INSERT INTO enrich_cells (row_id, column_key, table_id, status, value)
  SELECT r.id, k.key, $1, 'done',
         CASE k.key WHEN 'in_area' THEN 'true'::jsonb
                    WHEN 'held_people' THEN jsonb_build_object('count', CASE WHEN r.g % 50 = 2 THEN 1 ELSE 0 END)
                    WHEN 'domain' THEN to_jsonb('cltest-big' || r.g || '.example')
                    WHEN 'description' THEN to_jsonb('A made-up firm.'::text)
                    ELSE to_jsonb('Made-up value'::text) END
    FROM r CROSS JOIN (VALUES ('in_area'), ('held_people'), ('domain'), ('description'), ('company'), ('use_state')) k(key)`;
const AT_BIG_NEW_SQL = `
  WITH r AS (
    INSERT INTO enrich_rows (table_id, row_key, search_text, run_status)
    SELECT $1, 'cltest-big-new:' || g, '', 'queued' FROM generate_series(1, 500) g
    RETURNING id, split_part(row_key, ':', 2)::int AS g
  )
  INSERT INTO enrich_cells (row_id, column_key, table_id, status, value)
  SELECT r.id, 'domain', $1, 'done', to_jsonb('https://www.branch.cltest-big' || (r.g * 13) || '.example/') FROM r`;
const AT_BIG_PEOPLE_SQL = `
  WITH p AS (
    INSERT INTO enrich_rows (table_id, row_key, search_text, run_status)
    SELECT $1, 'cltest-bigp:' || g, '', CASE WHEN g % 3 = 0 THEN 'queued' ELSE 'done' END FROM generate_series(1, 3000) g
    RETURNING id, split_part(row_key, ':', 2)::int AS g
  ), co AS (
    SELECT p.id, p.g, (SELECT r.id FROM enrich_rows r WHERE r.table_id = $2 AND r.row_key = 'cltest-big:' || (p.g * 5)) AS company_row FROM p
  ), cells AS (
    INSERT INTO enrich_cells (row_id, column_key, table_id, status, value)
    SELECT co.id, k.key, $1, 'done',
           CASE k.key WHEN 'company_row' THEN to_jsonb(co.company_row::text)
                      WHEN 'person_outcome' THEN to_jsonb(CASE WHEN co.g % 3 = 1 THEN 'Approved email' ELSE 'No email yet' END)
                      WHEN 'use_domain' THEN to_jsonb('cltest-big' || (co.g * 5 + 2) || '.example')
                      ELSE to_jsonb('Made-up Person ' || co.g) END
      FROM co CROSS JOIN (VALUES ('company_row'), ('person_outcome'), ('use_domain'), ('full_name')) k(key)
    RETURNING 1
  )
  INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, verdict, usable, outcome)
  SELECT co.id, co.company_row, $1, $3, 'person', 'approved', true, 'Approved email' FROM co WHERE co.g % 3 = 1 AND co.g <= 1500`;
const AT_BIG_AIARK_SQL = `
  WITH a AS (
    INSERT INTO enrich_rows (table_id, row_key, search_text, run_status)
    SELECT $1, 'cltest-bigak:' || g, '', 'done' FROM generate_series(1, 1000) g
    RETURNING id, split_part(row_key, ':', 2)::int AS g
  )
  INSERT INTO enrich_cells (row_id, column_key, table_id, status, value)
  SELECT a.id, k.key, $1, 'done',
         CASE k.key WHEN 'domain' THEN to_jsonb('https://www.cltest-big' || (a.g * 7) || '.example/')
                    ELSE to_jsonb(CASE WHEN a.g % 2 = 1 THEN 'Ready to add' ELSE 'No email' END) END
    FROM a CROSS JOIN (VALUES ('domain'), ('outcome')) k(key)`;

async function partP9() {
  await atCleanup();
  const T = AT_TAGS.main;
  await atClient(T);
  const t = await atTables(pool, T);

  section("P9a. The host checks (no database): what Clay's company filter can't take");
  const hosts = {
    "cltest-at1.example": null, "cltest.co.uk": null, "": "not_a_domain", localhost: "not_a_domain", "co.uk": "not_a_domain", "10.0.0.1": "ip",
    "yelp.com": "directory", "maps.apple.com": "directory", "biz.yelp.com": "directory", "joe.wixsite.com": "builder", "wixsite.com": "builder",
    "cltest-shop.myshopify.com": "builder", "cltest.webflow.io": "builder", "bio.link": "link_page", "agents.cltest-brand.example": "subdomain",
    "shop.cltest.co.uk": "subdomain",
  };
  const got = Object.fromEntries(Object.keys(hosts).map((h) => [h, hostProblem(h)]));
  check("hostProblem: a registrable domain passes; an IP, nothing a domain, a directory (or a page under it), a website builder, a link page and a subdomain don't",
    same(got, hosts), JSON.stringify(got));
  check("the website builders of the design's list are all held back",
    ["wixsite.com", "squarespace.com", "godaddysites.com", "weebly.com", "wordpress.com", "blogspot.com", "myshopify.com", "webflow.io"].every((d) => WEBSITE_BUILDERS.includes(d)));
  check("hostProblem and WEBSITE_BUILDERS are domain.mjs's own, moved there unchanged for the company key (C6/C7) and exported here as before",
    hostProblem === domainLists.hostProblem && WEBSITE_BUILDERS === domainLists.WEBSITE_BUILDERS && Object.isFrozen(WEBSITE_BUILDERS) && WEBSITE_BUILDERS.length === 17);
  check("the reasons, in the order they are tried", same(AT_COMPANIES_REASONS, ["firstPass", "noDomain", "goodLead", "inWork", "overlap", "recent", "blocked", "shared"]) &&
    AT_COMPANIES_TIMEOUT_MS === 5_000);

  section("P9b. Each seeded case left out under its own reason, and the counts are the list");
  /** @type {Record<number, number>} */
  const ids = {};
  const C = async (n, over) => (ids[n] = await atCompany(t, n, over));
  const { rows: [openRun] } = await pool.query(`INSERT INTO client_runs (client_tag, trigger, mode, status, started_at) VALUES ($1, 'run_now', 'live', 'running', now()) RETURNING id`, [T]);
  const { rows: [closedRun] } = await pool.query(
    `INSERT INTO client_runs (client_tag, trigger, mode, status, started_at, finished_at) VALUES ($1, 'run_now', 'live', 'done', now(), now()) RETURNING id`, [T]);
  const { rows: [openPeopleRun] } = await pool.query(`INSERT INTO aiark_people_runs (client_tag, mode, status, max_people, filters) VALUES ($1, 'live', 'looked', 10, '{}') RETURNING id`, [T]);
  const { rows: [donePeopleRun] } = await pool.query(
    `INSERT INTO aiark_people_runs (client_tag, mode, status, max_people, filters, finished_at) VALUES ($1, 'live', 'done', 10, '{}', now()) RETURNING id`, [T]);
  const { rows: [openPull] } = await pool.query(`INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested) VALUES ($1, 'people', 'live', 'running', 10) RETURNING id`, [T]);
  const { rows: [donePull] } = await pool.query(
    `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, finished_at) VALUES ($1, 'people', 'live', 'done', 10, now()) RETURNING id`, [T]);

  await C(1); // a plain row: asked
  await C(2, { passes: false });
  await C(3, { never_contact: true });
  await C(4, { status: "error", outcome: "Error" });
  await C(5, { status: "waiting", outcome: "Waiting for a key" });
  await C(6, { in_area: false }); // the office outside the area
  await C(7, { status: "queued" });
  await C(8, { status: "running" });
  await C(9, { status: "held" });
  await C(10, { held: null }); // the database check has not answered
  await C(11, { domain: null, domainInput: "" });
  await C(12, { held: 2 }); // held_people counted two leads there
  for (const n of [13, 14, 15, 16, 17, 18, 19, 20, 21]) await C(n);
  await C(22, { clientRun: openRun.id }); // stamped by another open client run
  await C(23); // in an open AI Ark people run
  await C(24); // asking, its Clay pull still open
  await C(25); // settled 30 days ago
  await C(26); // settled 100 days ago: back
  await C(27); // asking, role 2 next
  await C(28); // asking, every role of its round asked
  await C(29); // a demo ask settled 10 days ago
  await C(30, { domain: "cltest-at30.wixsite.com" });
  await C(31, { domain: "agents.cltest-brand31.example" });
  await C(32, { domain: "yelp.com" });
  await C(33, { company: "Quuxatword Firm 33" }); // the client's keyword in the name
  await C(34, { description: "A made-up firm, quuxatword and more." }); // ... in the description
  await C(35, { domain: "cltest-shared35.example" });
  await C(36, { domain: "cltest-shared35.example", passes: false }); // the same domain on a row that doesn't qualify
  await C(37, { domain: "cltest-par37.example" });
  await C(38, { summary: false, status: "queued", domainInput: "https://www.branch.cltest-par37.example/" }); // a subdomain, still in its first pass
  await C(39); // asking, its written person worked with no usable email
  await C(40); // asking, the 3 roles the client has now asked of a round of 4
  await C(41, { clientRun: closedRun.id }); // stamped by a client run that has closed: no overlap
  await C(42, { company: "Madeup Firm 1", duplicateOf: ids[1], outcome: "Duplicate of another row" }); // C6: row 1's company, marked its duplicate
  await pool.query(`UPDATE enrich_cells SET status = 'empty', value = NULL WHERE row_id = $1 AND column_key = 'held_people'`, [ids[26]]); // empty reads as 0

  const p13 = await atPerson(t, 13, { companyRow: ids[13] });
  await atContact(t, p13, ids[13], { usable: true, verdict: "approved", outcome: "Approved email" });
  const p14 = await atPerson(t, 14, { companyRow: ids[14] });
  await atContact(t, p14, ids[14], { usable: false, verdict: "enrichley", outcome: "Waiting for Enrichley" });
  await atPerson(t, 15, { outcome: "Approved email", useDomain: `https://www.${atDomain(15)}/team` }); // no company_row: an AI Ark tab copy
  await atRow(t.ak, "cltest-atak:16", { domain: `http://${atDomain(16)}`, outcome: "Ready to add" });
  await atRow(t.ak, "cltest-atak:17", { domain: `shop.${atDomain(17)}`, outcome: "Already in the database" }); // by registrable domain
  for (const [n, status] of [[18, "held"], [19, "queued"], [20, "running"], [21, "waiting"]]) await atPerson(t, n, { status, companyRow: ids[n] });
  // What doesn't count: a People row in error and one rejected at row 1's domain, an AI Ark tab person with no email there.
  await atPerson(t, "1a", { status: "error", companyRow: ids[1] });
  await atPerson(t, "1b", { outcome: "Rejected by Reoon", useDomain: atDomain(1) });
  await atRow(t.ak, "cltest-atak:1", { domain: atDomain(1), outcome: "No email" });
  await pool.query(`INSERT INTO aiark_people_run_companies (run_id, company_row_id, company_id, batch) VALUES ($1, $2, 'cltest-aiark-23', 0), ($3, $4, 'cltest-aiark-1', 0)`,
    [openPeopleRun.id, ids[23], donePeopleRun.id, ids[1]]);
  await atAsk(ids[24], atDomain(24), { state: "asking", rolesDone: ["facility_office"], lastRun: openPull.id });
  await atAsk(ids[25], atDomain(25), { daysAgo: 30 });
  await atAsk(ids[26], atDomain(26), { daysAgo: 100, why: "found" });
  await atAsk(ids[27], atDomain(27), { state: "asking", rolesDone: ["facility_office"], lastRun: donePull.id });
  await atAsk(ids[28], atDomain(28), { state: "asking", rolesDone: AT_ROLES, rolesTotal: 3 });
  await atAsk(ids[29], atDomain(29), { demo: true, daysAgo: 10 });
  await atAsk(ids[39], atDomain(39), { state: "asking", rolesDone: ["facility_office"] });
  await atPerson(t, 39, { companyRow: ids[39], outcome: "No email yet", useDomain: atDomain(39) });
  await atAsk(ids[40], atDomain(40), { state: "asking", rolesDone: AT_ROLES, rolesTotal: 4 });

  /** Each case's reason (null: not passing, never counted), with the client's three roles given. */
  const want = {
    1: "ready", 2: null, 3: null, 4: null, 5: null, 6: null, 7: "firstPass", 8: "firstPass", 9: "firstPass", 10: "firstPass", 11: "noDomain",
    12: "goodLead", 13: "goodLead", 14: "goodLead", 15: "goodLead", 16: "goodLead", 17: "goodLead", 18: "inWork", 19: "inWork", 20: "inWork", 21: "inWork",
    22: "overlap", 23: "overlap", 24: "overlap", 25: "recent", 26: "ready", 27: "ready", 28: "recent", 29: "ready", 30: "blocked", 31: "blocked",
    32: "blocked", 33: "blocked", 34: "blocked", 35: "shared", 36: null, 37: "shared", 38: null, 39: "ready", 40: "recent", 41: "ready", 42: null,
  };
  const reasonsOf = (read) => {
    const by = new Map([...read.left.map((x) => [x.row_id, x.reason]), ...read.companies.map((c) => [c.row_id, "ready"])]);
    return Object.fromEntries(Object.keys(want).map((n) => [n, by.get(ids[Number(n)]) ?? null]));
  };
  const tally = (w) => {
    const c = { passing: 0, firstPass: 0, noDomain: 0, goodLead: 0, inWork: 0, overlap: 0, recent: 0, blocked: 0, shared: 0, ready: 0 };
    for (const r of Object.values(w)) if (r) { c.passing++; c[r]++; }
    return c;
  };
  const asksBefore = (await one(`SELECT count(*)::int AS n, coalesce(max(updated_at), 'epoch') AS at FROM clay_company_asks WHERE client_tag = $1`, [T]));
  const read = await atCompaniesRead(pool, { tag: T, roles: AT_ROLES });
  const reasons = read ? reasonsOf(read) : null;
  check("every case under its own reason: not passing (rules, never-contact, Error, Waiting for a key, office outside); first pass not done (queued, running, held, " +
    "the database check unanswered); no domain; a good lead (held_people, a usable or Enrichley person, an approved person by domain only, the AI Ark tab at the " +
    "domain or under it); a person in work (held, queued, running, waiting); another open run (client run, AI Ark people run, Clay pull); settled 30 days ago; " +
    "every role asked; a website builder, a subdomain, a directory, a keyword in the name or the description; a domain shared by registrable domain",
    reasons !== null && same(reasons, want), JSON.stringify(Object.fromEntries(Object.entries(reasons ?? {}).filter(([n, r]) => r !== want[Number(n)]))));
  const { resuming, ...counted } = read?.counts ?? {};
  check("the counts are the cases' (each passing row once, under its first reason), resuming among the ready",
    read !== null && same(counted, tally(want)) && resuming === 2 && read.counts.passing === Object.values(read.counts).reduce((a, b) => a + b, 0) - read.counts.passing - resuming,
    JSON.stringify(read?.counts));
  check("the order: resuming first (role 2 next), then never asked or back after 90 days, lowest row id first; each with its domain, name and next role",
    same(read?.companies, [
      { row_id: ids[27], domain: atDomain(27), company: "Madeup Firm 27", resuming: true, roles_done: ["facility_office"], role: "operations" },
      { row_id: ids[39], domain: atDomain(39), company: "Madeup Firm 39", resuming: true, roles_done: ["facility_office"], role: "operations" },
      { row_id: ids[1], domain: atDomain(1), company: "Madeup Firm 1", resuming: false, roles_done: [], role: "facility_office" },
      { row_id: ids[26], domain: atDomain(26), company: "Madeup Firm 26", resuming: false, roles_done: [], role: "facility_office" },
      { row_id: ids[29], domain: atDomain(29), company: "Madeup Firm 29", resuming: false, roles_done: [], role: "facility_office" },
      { row_id: ids[41], domain: atDomain(41), company: "Madeup Firm 41", resuming: false, roles_done: [], role: "facility_office" },
    ]), JSON.stringify(read?.companies));
  const forList = await atCompaniesFor(pool, { tag: T, roles: AT_ROLES });
  const forCounts = await atCompaniesCounts(pool, { tag: T, roles: AT_ROLES });
  check("atCompaniesFor is the list and atCompaniesCounts the counts of the same read: the ready count is the list's length",
    same(forList, read?.companies) && same(forCounts, read?.counts) && forList?.length === forCounts?.ready, JSON.stringify({ forCounts }));
  check("a limit takes the first of the list; the counts stay those of all",
    same((await atCompaniesFor(pool, { tag: T, roles: AT_ROLES, limit: 2 }))?.map((c) => c.row_id), [ids[27], ids[39]]) &&
      (await atCompaniesRead(pool, { tag: T, limit: 0 }))?.companies.length === 0);
  const asksAfter = (await one(`SELECT count(*)::int AS n, coalesce(max(updated_at), 'epoch') AS at FROM clay_company_asks WHERE client_tag = $1`, [T]));
  check("reading writes nothing (the asks rows as they were)", same(asksBefore, asksAfter));

  section("P9c. The options: the asking run, the roles, the keywords, the days, demo or live");
  const reasonOf = async (opts, n) => reasonsOf(/** @type {any} */ (await atCompaniesRead(pool, { tag: T, ...opts })))[n];
  check("the client run asking: its own rows are never another run's (row 22 asked)", (await reasonOf({ runId: openRun.id, roles: AT_ROLES }, 22)) === "ready");
  const noRoles = await atCompaniesRead(pool, { tag: T });
  const r40 = noRoles?.companies.find((c) => c.row_id === ids[40]);
  check("no roles given: no role named, and a company is held back only by its round (3 of 4 asked: asked again, resuming)",
    noRoles !== null && noRoles.companies.every((c) => c.role === null) && r40?.resuming === true && same(r40.roles_done, AT_ROLES) && noRoles.counts.resuming === 3,
    JSON.stringify(noRoles?.counts));
  check("no keywords given: the client's people keywords (what a people pull keeps) are read; keywords given are used instead (none: both asked)",
    (await reasonOf({ roles: AT_ROLES }, 33)) === "blocked" && (await reasonOf({ roles: AT_ROLES, keywords: [] }, 33)) === "ready" &&
      (await reasonOf({ roles: AT_ROLES, keywords: [] }, 34)) === "ready" && (await reasonOf({ roles: AT_ROLES, keywords: [" QUUXATWORD "] }, 34)) === "blocked");
  check("recheck days 0: a company settled 30 days ago is asked again (one still asking every role stays out)",
    (await reasonOf({ roles: AT_ROLES, recheckDays: 0 }, 25)) === "ready" && (await reasonOf({ roles: AT_ROLES, recheckDays: 0 }, 28)) === "recent" &&
      (await reasonOf({ roles: AT_ROLES, recheckDays: 31 }, 25)) === "recent");
  const demo = await atCompaniesRead(pool, { tag: T, demo: true, roles: AT_ROLES });
  const demoReasons = demo ? reasonsOf(demo) : {};
  check("a demo ask doesn't block a live one, and a live one doesn't block a demo pull: each reads its own mode's asks",
    want[29] === "ready" && demoReasons[29] === "recent" && demoReasons[25] === "ready" && demoReasons[24] === "ready" && demoReasons[27] === "ready" &&
      demo?.companies.find((c) => c.row_id === ids[27])?.resuming === false, JSON.stringify(demoReasons));
  check("a bad client run id or no tag: refused before anything is read",
    (await failure(atCompaniesFor(pool, { tag: T, runId: "not-a-run" })))?.message?.includes("runId") === true &&
      (await failure(atCompaniesFor(pool, { tag: " " })))?.message?.includes("tag") === true);

  section("P9d. A pool, the caller's transaction, or a client outside one");
  const c1 = await pool.connect();
  try {
    await c1.query("BEGIN");
    await c1.query("SET LOCAL statement_timeout = '45s'");
    const inTxCounts = await atCompaniesCounts(c1, { tag: T, roles: AT_ROLES });
    const after = (await c1.query("SHOW statement_timeout")).rows[0].statement_timeout;
    const ro = (await c1.query("SHOW transaction_read_only")).rows[0].transaction_read_only;
    check("inside the caller's transaction: the same counts, and the caller's own timeout and its writes back after it (a savepoint)",
      same(inTxCounts, read?.counts) && after === "45s" && ro === "off", JSON.stringify({ after, ro }));
  } finally {
    await c1.query("ROLLBACK").catch(() => {});
    c1.release();
  }
  const c2 = await pool.connect();
  try {
    const before = (await c2.query("SHOW statement_timeout")).rows[0].statement_timeout;
    const outCounts = await atCompaniesCounts(c2, { tag: T, roles: AT_ROLES });
    const after = (await c2.query("SHOW statement_timeout")).rows[0].statement_timeout;
    const open = (await c2.query("SELECT now() = statement_timestamp() AS fresh")).rows[0].fresh;
    check("a client outside any transaction: a read-only one of its own, closed after (the session's timeout untouched)",
      same(outCounts, read?.counts) && before === after && open === true, JSON.stringify({ before, after, open }));
  } finally {
    c2.release();
  }

  section("P9g. Run 1: a person whose company's domain two rows hold goes under the company's own row, not its duplicate (C6, migration 164)");
  // After P9b to P9d's reads of this table: these rows are seen by nothing after them.
  const dupDom = "cltest-atdup.example";
  const loneDom = "cltest-atdup3.example";
  const firstRow = await atRow(t.co, "cltest-atdup:1", { domain: dupDom }); // the lower row id: marked a duplicate
  const ownRow = await atRow(t.co, "cltest-atdup:2", { domain: dupDom });
  const loneDup = await atRow(t.co, "cltest-atdup:3", { domain: loneDom }); // a duplicate no other row of its domain stands for
  await pool.query(
    `INSERT INTO enrich_companies (row_id, table_id, client_tag, source, company, domain, passes, never_contact, outcome, duplicate_of)
     VALUES ($1, $2, $3, 'Google Maps', 'Madeup Dup Firm', $4, true, false, 'Duplicate of another row', $5),
            ($5, $2, $3, 'Google Maps', 'Madeup Dup Firm', $4, true, false, 'No general email found', NULL),
            ($6, $2, $3, 'Google Maps', 'Madeup Dup Three', $7, true, false, 'Duplicate of another row', $5)`,
    [firstRow, t.co, T, dupDom, ownRow, loneDup, loneDom]
  );
  const pick = async (domains) =>
    Object.fromEntries((await pool.query(PERSON_COMPANY_ROW_SQL, [t.co, domains])).rows.map((r) => [r.domain, Number(r.row_id)]));
  const picked = await pick([dupDom, loneDom, atDomain(1)]);
  check("by domain: the company's own row before its duplicate (whatever their row ids), a lone duplicate still its domain's row (its contact is then listed under its own row: stage 10), a row with no mark as before",
    picked[dupDom] === ownRow && firstRow < ownRow && picked[loneDom] === loneDup && picked[atDomain(1)] === ids[1], JSON.stringify(picked));
  await pool.query(`UPDATE enrich_companies SET duplicate_of = NULL WHERE row_id = $1`, [firstRow]);
  check("... without the mark the lowest row id is taken, as before C6", (await pick([dupDom]))[dupDom] === firstRow);

  section("P9e. 20,000 company rows (one transaction, rolled back): the plan, the read, and past its timeout");
  const B = AT_TAGS.big;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL statement_timeout = '120s'");
    const bt = await atTables(c, B);
    await c.query(AT_BIG_COMPANIES_SQL, [bt.co, B]);
    await c.query(AT_BIG_NEW_SQL, [bt.co]);
    await c.query(AT_BIG_PEOPLE_SQL, [bt.pe, bt.co, B]);
    await c.query(AT_BIG_AIARK_SQL, [bt.ak]);
    // The planner's statistics for the made-up rows (taken inside this transaction; ANALYZE samples its own rows).
    await c.query("ANALYZE enrich_rows, enrich_cells, enrich_companies, enrich_contacts");
    const { rows: [ex] } = await c.query(`EXPLAIN (FORMAT JSON) ${AT_COMPANIES_SQL}`, [B, false, 90, null]);
    const nodes = planNodes(ex["QUERY PLAN"][0].Plan);
    const seq = nodes.filter((x) => x["Node Type"] === "Seq Scan" && ["enrich_cells", "leads"].includes(x["Relation Name"]));
    const cellIdx = new Set(nodes.filter((x) => /^enrich_cells_/.test(x["Index Name"] ?? "")).map((x) => x["Index Name"]));
    check("EXPLAIN on 20,000 company rows: no Seq Scan on enrich_cells or leads", seq.length === 0,
      JSON.stringify(seq.map((x) => ({ type: x["Node Type"], rel: x["Relation Name"], filter: x.Filter }))));
    check("... enrich_cells is read only through its primary key and enrich_cells_filter_idx, and both are used",
      same([...cellIdx].sort(), ["enrich_cells_filter_idx", "enrich_cells_pkey"]), JSON.stringify([...cellIdx]));
    const t0 = Date.now();
    const big = await atCompaniesRead(c, { tag: B, keywords: [] });
    const ms = Date.now() - t0;
    const bc = big?.counts;
    check("... read at that size inside the caller's transaction, within its 5 s: 18,000 passing, 2,000 still in their first pass, each row once",
      big !== null && bc?.passing === 18_000 && bc.firstPass === 2_000 && bc.goodLead > 0 && bc.inWork > 0 && bc.shared > 0 && bc.ready > 0 &&
        bc.passing === bc.firstPass + bc.noDomain + bc.goodLead + bc.inWork + bc.overlap + bc.recent + bc.blocked + bc.shared + bc.ready &&
        big.companies.length === bc.ready && big.left.length === bc.passing - bc.ready && ms < AT_COMPANIES_TIMEOUT_MS,
      JSON.stringify({ counts: bc, ms }));
    const late = await atCompaniesCounts(c, { tag: B, keywords: [], timeoutMs: 1 });
    const lateList = await atCompaniesFor(c, { tag: B, keywords: [], timeoutMs: 1 });
    const still = (await c.query("SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = $1", [bt.co])).rows[0].n;
    const tmo = (await c.query("SHOW statement_timeout")).rows[0].statement_timeout;
    check("past its timeout: null, \"not counted\" (never \"none ready\"), and the caller's transaction goes on with its own timeout",
      late === null && lateList === null && still === 20_500 && tmo === "2min", JSON.stringify({ late, still, tmo }));
    // Part P11's plan check: the sweep on these rows, in this transaction (rolled back with them).
    await p11BigPlan(c, B);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
  check("... and the 20,000 rows went with the rollback", (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE client_tag = $1`, [B]))?.n === 0);
}

let eSaved = null;
/** Every row parts E and R made, removed (also before they start, after a run that failed half way). */
async function eCleanup() {
  const tags = eMade.tags;
  const tables = (await all(`SELECT id FROM enrich_tables WHERE client_tag = ANY($1::text[])`, [tags])).map((x) => x.id);
  const runIds = (await all(`SELECT id FROM clay_runs WHERE client_tag = ANY($1::text[])`, [tags])).map((x) => x.id);
  await pool.query(`DELETE FROM clay_client_records WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM clay_records WHERE first_run_id = ANY($1::uuid[])`, [runIds]);
  await pool.query(`DELETE FROM clay_company_asks WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM clay_runs WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM enrich_memory WHERE client_tag = ANY($1::text[]) OR table_id = ANY($2::uuid[])`, [tags, tables]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
  await pool.query(`DELETE FROM enrich_originals WHERE variant = ANY($1::text[])`, [tags.map((x) => x.toLowerCase())]);
  await pool.query(`DELETE FROM client_linkedin_settings_log WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM client_linkedin_settings WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY($1::text[])`, [tags]);
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id LIKE 'cltest-%'`);
}
/** The two switches parts E and R change, put back as they were. */
async function eRestore() {
  for (const x of eSaved ?? []) await pool.query(`UPDATE enrich_settings SET value = $2::jsonb WHERE key = $1`, [x.key, JSON.stringify(x.value)]);
}

// ── R. The Clay tab's routes: setup, runs (poll and start), cancel, pause ───

let RL = null;
/** The Find People sheet's words (src/lib/clay/sheet.ts), loaded through the routes' TypeScript loader. */
const sheetWords = () => loader().srcModule("lib/clay/sheet.ts");
/** The routes' loader, registered once for the run. */
const loader = () => (RL ??= routeLoader("71000000-0000-4000-8000-0000000000cc"));

async function partR() {
  section("R. The routes: roles, the plan, a Start, the poll, a Cancel, clearing a pause; each with its audit line");
  const { T, route, call } = loader();
  const setup = await route("clay/search/setup");
  const runs = await route("clay/search/runs");
  const cancel = await route("clay/search/runs/cancel");
  const pause = await route("clay/search/pause/clear");
  const tag = E_TAGS.route;
  await eSwitches({ extra: { page_size: 25, reserve_pct: 15 } });
  T.worker = {
    id: "routes-test", online: true, seconds_ago: 2,
    info: { capabilities: ["company_runs", "pipeline_v2", "clay_search"], clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } } },
  };
  T.role = "viewer";
  check("a viewer can't read the panel, start, cancel or clear a pause (403)",
    (await call(setup.GET, { query: { tag, kind: "companies" } })).status === 403 && (await call(runs.POST, { body: { tag } })).status === 403 &&
      (await call(cancel.POST, { body: { id: randomUUID() } })).status === 403 && (await call(pause.POST, { body: { mode: "live" } })).status === 403);
  T.role = null;
  check("no session: 401", (await call(setup.GET, { query: { tag } })).status === 401);
  T.role = "manager";
  check("a bad tag or kind: 400", (await call(setup.GET, { query: { tag: "not a tag!" } })).status === 400 && (await call(setup.GET, { query: { tag, kind: "places" } })).status === 400);
  const s = await call(setup.GET, { query: { tag, kind: "companies" } });
  const b = s.body;
  check("a manager reads the panel: switched on, the worker ready, live ready (no key value anywhere), the default size, no pulls yet",
    s.status === 200 && b.built === true && b.blocked === null && b.worker.capable && b.worker.key && b.modes.live.ready && !b.modes.demo.ready &&
      b.sizes.default === 500 && same(b.sizes.presets, [25, 100, 500, 1000]) && b.sizes.max === 50000 && b.runs.length === 0 && b.canClearPause === false && !safeJson(b).includes(KEY),
    JSON.stringify({ st: s.status, err: b?.error, blocked: b?.blocked, modes: b?.modes }));
  check("... the plan: the client's Clay lists, one query with its text, the keywords, nothing blocking",
    b.plan?.listsFrom === "clay" && b.plan.queries.length === 1 && b.plan.queries[0].text.startsWith("select from companies") && b.plan.keywords.union > 0 &&
      b.plan.blockers.length === 0 && b.plan.sent.places.some((x) => /Springfield/.test(x)) && typeof b.plan.version === "string", JSON.stringify(b.plan).slice(0, 400));
  check("... the allowance: not read yet (the first page asks for 25)", b.quota.live?.known === false && b.quota.live.reservePct === 15 && b.quota.demo === null, JSON.stringify(b.quota));
  T.role = "admin";
  check("an admin may clear a pause", (await call(setup.GET, { query: { tag, kind: "companies" } })).body.canClearPause === true);
  T.role = "manager";
  const noVersion = await call(runs.POST, { body: { tag, kind: "companies", mode: "live", size: 25 } });
  check("a Start without the plan's version: 400, nothing queued", noVersion.status === 400 && /version/.test(noVersion.body.error));
  const badSize = await call(runs.POST, { body: { tag, kind: "companies", mode: "live", size: 50001, version: b.plan.version } });
  check("a size over 50,000: 400", badSize.status === 400);
  T.audits = [];
  const started = await call(runs.POST, { body: { tag, kind: "companies", mode: "live", size: 25, version: b.plan.version } });
  check("a Start: 201 with the pull, its audit line (no key in it)", started.status === 201 && started.body.run?.status === "queued" && started.body.run.size_requested === 25 &&
    T.audits.some((a) => a.action === "clay_search_run" && a.details.includes(tag) && a.details.includes(started.body.run.id) && !a.details.includes(KEY)), JSON.stringify(started.body));
  const again = await call(runs.POST, { body: { tag, kind: "companies", mode: "live", size: 25, version: b.plan.version } });
  check("a second Start: 409 pull_active, in plain words", again.status === 409 && again.body.code === "pull_active" && /already has a Find Companies from LinkedIn \(Clay\) pull going/.test(again.body.error));
  const poll = await call(runs.GET, { query: { tag, kind: "companies" } });
  check("the poll: the pull, newest first, and the allowance", poll.status === 200 && poll.body.runs[0]?.id === started.body.run.id && poll.body.runs[0].queries === 1 && "live" in poll.body.quota);
  T.audits = [];
  const cancelled = await call(cancel.POST, { body: { id: started.body.run.id } });
  check("a Cancel: 200, the pull cancelled, its audit line", cancelled.status === 200 && (await eRun(started.body.run.id)).status === "cancelled" &&
    T.audits.some((a) => a.action === "clay_search_cancel" && a.details.includes(started.body.run.id)));
  const twice = await call(cancel.POST, { body: { id: started.body.run.id } });
  check("... a second Cancel: 409", twice.status === 409 && (await call(cancel.POST, { body: { id: "x" } })).status === 400);
  await eSwitches({ clay: false });
  const off = await call(runs.POST, { body: { tag, kind: "companies", mode: "live", size: 25, version: b.plan.version } });
  check("the Clay searches switched off: a Start is refused (409 clay_off)", off.status === 409 && off.body.code === "clay_off");
  const offSetup = await call(setup.GET, { query: { tag, kind: "companies" } });
  check("... and the panel says why", offSetup.body.blocked?.code === "clay_off");
  await eSwitches({ extra: { page_size: 25 } });
  T.role = "manager";
  check("a manager can't clear a pause (403)", (await call(pause.POST, { body: { mode: "live" } })).status === 403);
  T.role = "admin";
  const notPaused = await call(pause.POST, { body: { mode: "live" } });
  check("an admin, nothing paused: 409", notPaused.status === 409 && /not paused/.test(notPaused.body.error));
  const waiting = (await eStart(tag, { size: 25 })).run;
  await pool.query(`UPDATE clay_runs SET status = 'running', progress = '{"waiting": {"why": "paused"}}', next_try_at = now() + interval '15 minutes' WHERE id = $1`, [waiting.id]);
  await recordClayPause(pool, { workspaceId: E_WS, message: "Not enough data credits." });
  T.audits = [];
  const cleared = await call(pause.POST, { body: { mode: "live" } });
  const w2 = await eRun(waiting.id);
  check("an admin clears it: the pause gone (Clay's words kept), the waiting pull looked at again now, the audit line",
    cleared.status === 200 && cleared.body.woken === 1 && (await readClayQuota(pool, { workspaceId: E_WS }))?.pause.paused === false &&
      (await readClayQuota(pool, { workspaceId: E_WS }))?.paused_message === "Not enough data credits." && Date.parse(w2.next_try_at) <= Date.now() + 1000 &&
      T.audits.some((a) => a.action === "clay_search_pause_clear"), JSON.stringify(cleared.body));
  await cancelClayRun(pool, { id: waiting.id });
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  T.role = null;
}

// ── K. Clay counts (C10 step 3) on the stand-in (local database) ────────────
// Made-up clients (tags CLTEST_K...): companies clients as part E makes them, a
// people client as part P makes it, and one for a demo count; company pulls,
// people runs and the Clay searches on for them only, with the count's own
// settings small (clay_search.count: a check-in of 30, a ceiling of 100, pages
// of 40, remake_max 40), all put back at the end. Clay is the stand-in, each
// search with its own scripted pages (kRig), or the demo stand-in itself
// (clayFor with CLAY_DEMO=1). Every count, pull, record and row made is removed
// (eCleanup), so 166's back-out finds no count after the run. Needs 166 (this
// branch's gate applies it for the run and backs it out after).

const K_TAGS = {
  lost: `${CL}KC1`, dedupe: `${CL}KC2`, checkIn: `${CL}KC3`, stopHere: `${CL}KC4`, pull: `${CL}KC5`, remake: `${CL}KC6`, expired: `${CL}KC7`, waits: `${CL}KC8`,
  cancel: `${CL}KC9`, pullEnd: `${CL}KCA`, demo: `${CL}KD1`, people: `${CL}KP1`, routes: `${CL}KCB`,
};
eMade.tags.push(...Object.values(K_TAGS));
const K_ALL = Object.values(K_TAGS);
/** The count's settings part K runs with. */
const K_COUNT = Object.freeze({ check_in: 30, ceiling: 100, page_size: 40, keep_days: 90, remake_max: 40, disk_line_gib: 500 });

/**
 * A client on the stand-in whose searches each have their own scripted pages: the n-th search made takes the n-th list
 * of `searches` (each a list of pages, each a list of records), and a run call takes its search's next page, with
 * has_more true while that search has pages left. Faults (tx.state.faults) still apply first; a search made expired
 * (tx.state.searches) answers 404. `hooks.onRun` runs before a run call is answered.
 */
function kRig({ searches = [], periodLimit = 1_000_000, periodUsed = 0 } = {}) {
  const clk = clock();
  const tx = createClayDemoTransport({ key: KEY, periodLimit, periodUsed, matches: 100_000, resetsAt: RESET });
  const script = { searches: searches.map((s) => [...s]), byId: new Map(), asked: [], hooks: { onRun: null } };
  const transport = async (req) => {
    const path = new URL(req.url).pathname.replace(/^\/public\/v0/, "");
    const isCreate = req.method === "POST" && path === "/search/query-mode";
    const isRun = req.method === "POST" && /\/run$/.test(path);
    if (isRun) {
      script.asked.push(JSON.parse(req.body).limit);
      if (script.hooks.onRun) await script.hooks.onRun();
    }
    const res = await tx(req);
    if (isCreate && res.status === 200) {
      script.byId.set(JSON.parse(res.text).search_id, [...(script.searches.shift() ?? [])]);
      return res;
    }
    if (!isRun || res.status !== 200) return res;
    const body = JSON.parse(res.text);
    if (!Array.isArray(body.data)) return res;
    const pages = script.byId.get(decodeURIComponent(path.split("/")[3])) ?? [];
    body.data = (pages.shift() ?? []).slice(0, JSON.parse(req.body).limit);
    body.has_more = pages.length > 0;
    if (!body.has_more) body.exhaustion_reason = "no_more_results";
    else delete body.exhaustion_reason;
    return { ...res, text: JSON.stringify(body) };
  };
  const client = createClay({ key: KEY, transport, rps: 5, wait: clk.wait, now: clk.now });
  return { clk, tx, state: tx.state, client, script, clientFor: () => ({ client }) };
}

/** The worker as a count's Start reads it: eWorker's, with clay_count (each overridable). */
const kWorker = (over = {}) => eWorker({ capabilities: ["company_runs", "pipeline_v2", "clay_search", "clay_count"], ...over });
/** The database's size as a count's Start reads it, made up: `gib` GiB and `walGib` of WAL. */
const kDisk = (gib, walGib = 0) => async () => ({ bytes: gib * 1024 ** 3, walBytes: walGib * 1024 ** 3 });
const kStart = (tag, opts = {}) => inTx(pool, (c) => startClayCount(c, { tag, kind: "companies", mode: "live", createdBy: null, worker: kWorker(), disk: kDisk(1), ...opts }));
const kContinue = (id, opts = {}) => inTx(pool, (c) => continueClayRun(c, { id, worker: kWorker(), disk: kDisk(1), ...opts }));
const kStop = (id) => inTx(pool, (c) => stopCountHere(c, { id }));
/** Company pulls and the Clay searches on for part K's clients, pages of 25 for pulls, and the count's settings (its switch on for them, C10 step 4). */
const kSwitches = (count = K_COUNT, over = {}) => eSwitches({ tags: K_ALL, ...over, extra: { page_size: 25, count: { enabled: true, tags: K_ALL, ...count } } });
/** Made-up companies from..from+n-1 (fakeCompany), each with its own web address. */
const kCompanies = (from, n) => Array.from({ length: n }, (_, i) => fakeCompany(from + i));
/** A client's records (clay_client_records) of a kind, by Clay id. */
const kRecords = async (tag, kind = "companies") => new Map((await all(`SELECT * FROM clay_client_records WHERE client_tag = $1 AND kind = $2`, [tag, kind])).map((r) => [r.clay_id, r]));
/** Works one slice of this pull or count: every other made-up open one is put off an hour first, so this one is taken. */
async function kSlice(id, clientFor, opts = {}) {
  await pool.query(`UPDATE clay_runs SET next_try_at = now() + interval '1 hour' WHERE status IN ('queued', 'running') AND id <> $1 AND starts_with(client_tag, $2)`, [id, CL]);
  await pool.query(`UPDATE clay_runs SET next_try_at = now() WHERE id = $1`, [id]);
  return advanceOneClayRun({ pool, clientFor, log: eLog, ...opts });
}
/** Works its slices until it ends (or `limit` slices). */
async function kDrive(id, clientFor, { limit = 40, ...opts } = {}) {
  for (let i = 0; i < limit; i++) {
    const r = await eRun(id);
    if (!["queued", "running"].includes(r.status)) return r;
    await kSlice(id, clientFor, opts);
  }
  return eRun(id);
}
const kBrief = (r) => ({
  st: r?.status, sz: r?.size_requested, f: r?.fetched, w: r?.written, h: r?.already_held, sb: r?.seen_before, o: r?.over_room, s: r?.skipped, l: r?.lost_results,
  a: r?.attempts, sr: r?.stop_reason, e: r?.last_error, code: r?.progress?.stop_code, c: r?.progress?.counted, d: r?.progress?.dupes, m: r?.progress?.missing, q: r?.progress?.query,
});
const ended = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i, "no_more_results"]));
/** The made-up workspace's allowance forgotten, so a count's first page probes (25) again. */
const kUnknown = () => pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
const lostTwice = () => [{ on: "run", lost: true, billed: true }, { on: "run", lost: true, billed: true }];
const four429 = () => Array.from({ length: 4 }, () => ({ on: "run", status: 429, retryAfter: "1" }));

async function partK() {
  section("K0. A count's numbers and words (count.mjs), its refusals' words, and the web's side of it (no database)");
  const kRow = (over = {}) => ({
    kind: "companies", size_requested: 30, fetched: 0, lost_results: 0, queries: [{ text: "q" }],
    filters: { count: { check_in: 30, ceiling: 100, remake_max: 40, search_max: 50_000 } }, progress: {}, ...over,
  });
  const counted = (over = {}) => ({ ...kRow(over), purpose: "count" });
  check("what a row is for: a count, an add, else a pull (a row before 166 has none); a count's tries 12, a pull's 6; the most one count's search reads before it asks is what one pull reads",
    clayPurposeOf({ purpose: "count" }) === "count" && clayPurposeOf({ purpose: "add" }) === "add" && clayPurposeOf({}) === "pull" && clayPurposeOf({ purpose: "x" }) === "pull" &&
      isClayCount({ purpose: "count" }) && !isClayCount({}) && same(CLAY_PURPOSE_KINDS, CLAY_PURPOSES) && COUNT_ATTEMPTS === 12 && PULL_ATTEMPTS === 6 &&
      COUNT_SEARCH_MAX === CLAY_SIZE_MAX);
  check("a count's own numbers: as its Start kept them, each in bounds (one missing reads as the setting's default), search_max at least its check-in and at most what one pull reads",
    same(countNumbersOf(kRow()), { check_in: 30, ceiling: 100, remake_max: 40, search_max: 50_000 }) &&
      same(countNumbersOf({ filters: {} }), { check_in: 25_000, ceiling: 200_000, remake_max: 20_000, search_max: 50_000 }) &&
      countNumbersOf(kRow({ filters: { count: { check_in: 30, ceiling: 100, search_max: 10 } } })).search_max === 30 &&
      countNumbersOf(kRow({ filters: { count: { check_in: 30, ceiling: 100, search_max: 80_000 } } })).search_max === 50_000 &&
      countNumbersOf(kRow({ filters: { count: { check_in: 500, ceiling: 100 } } })).check_in === 100);
  check("its check-in is ahead while its size is under its ceiling (Keep counting raises it); the most it reads now is its ceiling either way; a pull has no check-in",
    countAhead(counted()) && countMost(counted()) === 100 && !countAhead(counted({ size_requested: 100 })) && countMost(counted({ size_requested: 100 })) === 100 &&
      !countAhead(kRow()) && countMost(kRow({ size_requested: 77 })) === 77);
  check("the records it read, each once (less the same record twice on a page or again later); exact only when every search ended with Clay having no more and no page is missing",
    countMatchesOf({ fetched: 13, progress: { skipped_why: { twice: 1 }, dupes: { record: 2 } } }) === 10 && countMatchesOf({}) === 0 &&
      countExact({ queries: 2, progress: { ended: ended(2) } }) && !countExact({ queries: 2, progress: { ended: ended(1) } }) &&
      !countExact({ queries: 1, progress: { ended: { 0: "query_limit" } } }) && !countExact({ queries: 1, progress: { ended: ended(1), missing: 25 } }) &&
      countExact({ queries: [{}], progress: { ended: ended(1), lost_pages: 2 } }) && countSearchName(kRow(), 0) === "the search");
  const words = {
    exact: countStopWords(counted({ fetched: 31, progress: { ended: ended(1), dupes: { record: 1 } } }), "done"),
    people: countStopWords(counted({ kind: "people", queries: [{}, {}], fetched: 13, progress: { ended: ended(2), dupes: { record: 1 } } }), "done"),
    none: countStopWords(counted({ progress: { ended: ended(1) } }), "done"),
    missing: countStopWords(counted({ fetched: 10, lost_results: 25, progress: { ended: ended(1), missing: 25 } }), "done"),
    limit: countStopWords(counted({ fetched: 10, progress: { ended: { 0: "query_limit" } } }), "done"),
    checkIn: countStopWords(counted({ fetched: 50 }), "check_in"),
    ceiling: countStopWords(counted({ size_requested: 100, fetched: 100 }), "ceiling"),
    reserve: countStopWords(counted({ fetched: 10 }), "reserve", { quota: { resetsAt: RESET }, pct: 15 }),
    lost: countStopWords(counted({ fetched: 25 }), "lost", { streak: 3 }),
    expired: countStopWords(counted({ fetched: 10 }), "expired", { remade: 3 }),
    remake: countStopWords(counted({
      kind: "people", fetched: 65, queries: [{ role: "owner" }], filters: { ...kRow().filters, sent: { roles: [{ role: "owner", label: "Owner or CEO" }] } }, progress: { dupes: { record: 10 } },
    }), "remake", { query: 0, read: 65 }),
    byYou: countStopWords(counted({ fetched: 50 }), "by_you"),
  };
  check("its stop words, exact or at least N, each as its stop says it", words.exact === "All 30 matches counted: Clay had no more companies for this search." &&
    words.people === "All 12 matches counted: Clay had no more people for these searches." && words.none === "Nothing matches: Clay had no companies for this search." &&
    words.missing === "At least 10 match: every search was read to its end, but 25 results Clay may have served never reached us, so up to that many may be missing." &&
    words.limit === "At least 10 match: Clay stopped the search at its own limit, so it may have more." &&
    words.checkIn === "At least 50 match so far, and Clay has more. Counting stopped after 50 of Clay's search results to ask: keep counting (one count reads at most 100 in all) or stop here." &&
    words.ceiling === "At least 100 match: one count reads at most 100 of Clay's search results (a setting)." &&
    words.reserve === `At least 10 match. Stopped: counting more would leave under 15% of Clay's search results for this period (it resets on ${RESET_DAY}).` &&
    words.lost === "At least 25 match. Stopped: Clay's answer was lost 3 times in a row, so nothing more was asked." &&
    words.expired === "At least 10 match. Stopped: Clay dropped the search 3 times (404), so nothing more was asked." &&
    words.remake === `At least 55 match. Clay dropped the "Owner or CEO" search after 65 people. Reading it again from the top would use about 65 of Clay's search results again, so counting stopped here; Continue counting reads it again.` &&
    words.byYou === "At least 50 match. You stopped counting here.", JSON.stringify(words));
  const room = startRoom({ size: 30, quota: { limit: 1000, remaining: 170, resetsAt: RESET }, noun: "count" });
  const noRoom = startRoom({ size: 30, quota: { limit: 1000, remaining: 100, resetsAt: RESET }, noun: "count" });
  const pullRoom = startRoom({ size: 30, quota: { limit: 1000, remaining: 170, resetsAt: RESET } });
  check("the reserve at a count's Start, in a count's words (a pull's unchanged)",
    room.largest === 20 &&
      room.reason === `A count that reads 30 before it stops to ask would leave under 15% of Clay's search results for this period (170 left, resetting on ${RESET_DAY}). The most a count can read now is 20.` &&
      noRoom.reason === `No Clay count can start: 100 search results are left this period, resetting on ${RESET_DAY}, and 15% of the period's 1,000 is kept back.` &&
      pullRoom.reason === `A pull of 30 would leave under 15% of Clay's search results for this period (170 left, resetting on ${RESET_DAY}). The largest pull now is 20.` &&
      reserveStopText(null, 15) === "Stopped: pulling more would leave under 15% of Clay's search results for this period." &&
      reserveStopText(null, 15, "count") === "Stopped: counting more would leave under 15% of Clay's search results for this period.", JSON.stringify([room, noRoom, pullRoom]));
  const GIB = 1024 ** 3;
  check("the disk line: refused at or over it (the database and its WAL), in words; under it nothing; its size unread: refused (never counted blind); the WAL unread: the database's own size checked",
    countDiskRefusal({ bytes: 117 * GIB, walBytes: 1 * GIB }, 118)?.error ===
      "Not counted: the database is nearly full (118.0 GiB with its WAL, at or over the 118 GiB line). A count keeps about 1.5 KB for each match (about 0.3 GB for 200,000), so counting waits until room is made." &&
      countDiskRefusal({ bytes: 116 * GIB, walBytes: 1.9 * GIB }, 118) === null && countDiskRefusal({ bytes: null }, 118)?.code === "disk_unknown" &&
      countDiskRefusal({ bytes: 117.5 * GIB, walBytes: null }, 118) === null && countDiskRefusal({ bytes: 118 * GIB, walBytes: null }, 118)?.code === "disk_line" &&
      /^Not continued: /.test(countDiskRefusal({ bytes: 200 * GIB }, 118, "continued")?.error ?? ""));
  check("a worker that doesn't count: refused in words, for a Start and for Continue",
    countWorkerRefusal(true) === null && countWorkerRefusal(false)?.code === "worker_count" &&
      countWorkerRefusal(false)?.error === "The worker that is running can't count Clay matches yet, so nothing was counted. Deploy the latest worker first." &&
      countWorkerRefusal(false, "continued")?.error === "The worker that is running can't go on with a Clay count or pull it stopped yet, so nothing was continued. Deploy the latest worker first.");
  const lib = (f) => source(`scripts/lib/clay/${f}`);
  check("the web's side (start.mjs, which the routes import) never imports the engine or the Clay client; count.mjs only the settings and the allowance's words",
    !/from "\.\/(runs|client)\.mjs"/.test(lib("start.mjs")) && !/from "\.\/(runs|client|demo|start)\.mjs"/.test(lib("count.mjs")));

  const has166 = (await one(`SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.clay_runs'::regclass AND attname = 'purpose' AND NOT attisdropped) AS ok`)).ok;
  check("166 is applied for the count's checks (this branch's gate applies it for the run: scripts/fixtures/migration-166.mjs apply)", has166 === true);
  if (!has166) return;

  section("K1. A count's Start: a pull's refusals in a count's words and its own (clay_count, run 2, the disk line, its check-in past the reserve), nothing written; the count: no table, delivery or row, its numbers kept");
  for (const k of ["lost", "dedupe", "checkIn", "stopHere", "pull", "remake", "expired", "waits", "cancel", "pullEnd", "demo", "routes"]) await eClient(K_TAGS[k]);
  await pClient(K_TAGS.people);
  await kSwitches();
  await pPeople({ tags: [K_TAGS.people] });
  const T = K_TAGS.lost;
  const kRuns = async () => (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1)`, [`${CL}K`])).n;
  const runsBefore = await kRuns();
  let r = await kStart(T, { worker: eWorker() });
  check("a worker whose heartbeat doesn't list clay_count: refused (worker_count), in words", r.code === "worker_count" && /can't count Clay matches yet/.test(r.error), JSON.stringify(r));
  r = await kStart(T, { who: "companies" });
  const rKind = await kStart(T, { kind: "places" });
  const rMode = await kStart(T, { mode: "test" });
  check("run 2 is not counted (its companies are counted from our own tables), nor a kind or a mode there isn't (400)",
    r.code === "who" && r.status === 400 && rKind.code === "kind" && rMode.code === "mode", JSON.stringify([r, rKind, rMode]));
  r = await kStart(T, { disk: kDisk(499, 1) });
  const rUnknown = await kStart(T, { disk: async () => ({ bytes: null, walBytes: null }) });
  check("the database at the disk line (500 GiB here, with its WAL): refused in words; its size unread: refused too",
    r.code === "disk_line" && /nearly full \(500\.0 GiB with its WAL/.test(r.error) && rUnknown.code === "disk_unknown", JSON.stringify([r, rUnknown]));
  const size = await inTx(pool, (c) => databaseSize(c));
  check("the database's size as a Start reads it (pg_database_size, and the WAL where the role may read it)", size.bytes > 0 && (size.walBytes === null || size.walBytes >= 0), JSON.stringify(size));
  await recordPeriodQuota(pool, { workspaceId: E_WS, quota: periodQuotaOf({ limit: 1000, used: 830, remaining: 170, resets_at: RESET }) });
  r = await kStart(T);
  check("its check-in past the room above the reserve: refused with the most a count can read now, in a count's words",
    r.code === "clay_quota" && r.largest === 20 && /^A count that reads 30 before it stops to ask/.test(r.error) && /Nothing was counted\.$/.test(r.error), JSON.stringify(r));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1`, [E_WS]);
  await recordClayPause(pool, { workspaceId: E_WS, message: "Not enough data credits." });
  r = await kStart(T);
  check("Clay paused after a 402: refused (clay_paused), nothing counted", r.code === "clay_paused" && /Nothing was counted\.$/.test(r.error), JSON.stringify(r));
  await clearClayPause(pool, { workspaceId: E_WS });
  await kSwitches(K_COUNT, { clay: false });
  r = await kStart(T);
  check("the Clay searches off: refused (clay_off), nothing counted", r.code === "clay_off" && /nothing was counted/.test(r.error), JSON.stringify(r));
  await kSwitches({ ...K_COUNT, enabled: false });
  r = await kStart(T);
  await kSwitches({ ...K_COUNT, tags: [K_TAGS.dedupe] });
  const rListed = await kStart(T);
  await kSwitches(K_COUNT, { clay: false });
  const rBoth = await kStart(T);
  check("the counts' own switch off (count_off), or the client not on its list (count_not_listed): refused in words; the Clay searches off named first",
    r.code === "count_off" && r.error === "Clay counts are off, so nothing was counted. An admin can switch them on in the settings." &&
      rListed.code === "count_not_listed" && rListed.error === `${T} is not on the Clay counts' client list, so nothing was counted. An admin adds it in the settings.` &&
      rBoth.code === "clay_off", JSON.stringify([r, rListed, rBoth]));
  await kSwitches();
  r = await kStart(T, { mode: "demo" });
  const rOff = await kStart(T, { worker: kWorker({ online: false }) });
  check("demo counts off on the worker (demo_off) and the worker off (worker_offline), in a count's words",
    r.code === "demo_off" && /^Demo Clay counts are off/.test(r.error) && rOff.code === "worker_offline" && /^Counts can't start yet/.test(rOff.error), JSON.stringify([r, rOff]));
  r = await kStart(T, { version: "an old version" });
  check("a plan changed since the page loaded it: 409 changed, nothing counted", r.code === "changed" && r.changed === true && /nothing was counted/.test(r.error), JSON.stringify(r));
  check("... none of them wrote anything", (await kRuns()) === runsBefore);
  const plan = await inTx(pool, async (c) => clayPlan(c, { tag: T, kind: "companies", settings: settingsFrom(await all(`SELECT key, value FROM enrich_settings`)) }));
  const cnt = (await kStart(T, { version: plan.version })).run;
  check("the count: purpose count, its size its check-in (30), its own numbers kept (filters.count), today's plan of searches, the workspace; no delivery, and no table for a client that has none",
    cnt?.purpose === "count" && cnt.status === "queued" && cnt.size_requested === 30 && same(cnt.filters.count, { check_in: 30, ceiling: 100, remake_max: 40, search_max: 50_000 }) &&
      cnt.queries.length === plan.plan.queries.length && cnt.queries[0].text === plan.plan.queries[0].text && cnt.queries[0].search_id === null && cnt.filters.version === plan.version &&
      cnt.workspace_id === E_WS && cnt.source_id === null && cnt.company_source_id === null && cnt.table_id === null &&
      (await one(`SELECT count(*)::int AS n FROM enrich_tables WHERE client_tag = $1`, [T])).n === 0, JSON.stringify(cnt).slice(0, 600));
  r = await kStart(T);
  const rPull = await eStart(T);
  check("one open pull or count a client and kind: a second count refused, and a pull's Start names the count going (pull_active)",
    r.code === "pull_active" && r.error === `${T} already has a Find Companies from LinkedIn (Clay) count going. Cancel it or let it finish first.` &&
      rPull.code === "pull_active" && rPull.error === r.error, JSON.stringify([r, rPull]));

  section("K2. A count's pages: records and outcomes in one statement, no row, cell or delivery; its own page size; the same record again and a web address it counted already (across pages), the client's table (any source), an earlier pull's record, one an earlier count only listed (weighed again)");
  const D = K_TAGS.dedupe;
  const dTables = await inTx(pool, (c) => ensurePipelineTables(c, D));
  await pRow(dTables.companies, "aiark:cltest-k-held", { company: "Held K Co", domain: "held-k.cltest.example", client_tag: D });
  const otherRun = randomUUID();
  await pool.query(
    `INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, first_run_id, last_run_id, row_id, outcome, domain)
     VALUES ($1, 'companies', '880009001', false, $2, $2, 123456789, 'written', 'co9001.cltest.example'),
            ($1, 'companies', '880009002', false, $2, $2, NULL, 'counted', 'co9002.cltest.example')`,
    [D, otherRun]
  );
  const dRows = async () => (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = ANY($1::uuid[])`, [[dTables.companies, dTables.people]])).n;
  const dSources = async () => (await one(`SELECT count(*)::int AS n FROM enrich_sources WHERE table_id = ANY($1::uuid[])`, [[dTables.companies, dTables.people]])).n;
  const [rowsBefore, sourcesBefore] = [await dRows(), await dSources()];
  const dCount = (await kStart(D)).run;
  check("a client with tables: the count names its Companies table (made none), and its query leaves out what the client holds but never a record a count only listed",
    dCount?.table_id === dTables.companies && dCount.queries[0].text.includes(`"held-k.cltest.example"`) && dCount.queries[0].text.includes(`"co9001.cltest.example"`) &&
      !dCount.queries[0].text.includes("co9002.cltest.example"), dCount?.queries?.[0]?.text?.slice(-300));
  const kd = kRig({
    searches: [[
      [...kCompanies(9101, 20), fakeCompany(9001), fakeCompany(9002), fakeCompany(9121, { domain: "held-k.cltest.example" }), fakeCompany(9122), fakeCompany(9123, { domain: "co9122.cltest.example" })],
      [fakeCompany(9101), fakeCompany(9130, { domain: "co9105.cltest.example" }), ...kCompanies(9131, 5)],
    ]],
  });
  const dEnd = await kDrive(dCount.id, kd.clientFor);
  check("pages of 25 (the probe), then of the count's own size (40, where pulls ask 25); 32 read: 27 counted, 4 already held, 1 seen before; nothing written",
    same(kd.script.asked, [25, 40]) && dEnd.fetched === 32 && dEnd.progress.counted === 27 && dEnd.already_held === 4 && dEnd.seen_before === 1 && dEnd.skipped === 0 && dEnd.written === 0 &&
      same(dEnd.progress.dupes, { record: 1, web: 2, person: 0 }), JSON.stringify(kBrief(dEnd)));
  check("its search ended with Clay having no more and no page lost: done, exact (31 matches: the same record read twice is one)",
    dEnd.status === "done" && dEnd.progress.stop_code === "done" && dEnd.stop_reason === "All 31 matches counted: Clay had no more companies for this search." &&
      dEnd.progress.answer?.pages === 2 && dEnd.progress.answer.total_ms >= 0 && dEnd.progress.answer.max_ms >= dEnd.progress.answer.last_ms, JSON.stringify(kBrief(dEnd)));
  check("no row, cell or delivery: the client's tables hold what they held", (await dRows()) === rowsBefore && (await dSources()) === sourcesBefore &&
    (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE starts_with(row_key, 'clay:88000910')`)).n === 0);
  const dRec = await kRecords(D);
  const rec = (n) => dRec.get(String(880_000_000 + n));
  check("which client got which record: counted (no row), the same record again kept as counted, an earlier count's listed one now this count's, the table's held, another record with a web address it counted a duplicate (never held), the earlier pull's untouched",
    rec(9101)?.outcome === "counted" && rec(9101).row_id === null && rec(9101).seen_count === 2 && rec(9101).last_run_id === dCount.id &&
      rec(9002)?.outcome === "counted" && rec(9002).first_run_id === otherRun && rec(9002).last_run_id === dCount.id &&
      rec(9001)?.outcome === "written" && String(rec(9001).row_id) === "123456789" && rec(9121)?.outcome === "already_held" && rec(9123)?.outcome === "duplicate" &&
      rec(9130)?.outcome === "duplicate" && rec(9130).row_id === null && (await one(`SELECT count(*)::int AS n FROM clay_records WHERE first_run_id = $1`, [dCount.id])).n === 31,
    JSON.stringify([9101, 9002, 9001, 9121, 9123, 9130].map((n) => rec(n) && [n, rec(n).outcome, rec(n).seen_count])));

  section("K3. Weighed again: a record a count only listed is new to the client until a row is made: a later pull writes it (it leaves the list) or finds it held now; the next query never leaves it out; a later count counts it again");
  await pRow(dTables.companies, "aiark:cltest-k-held-2", { company: "Held K Co 2", domain: "co9132.cltest.example", client_tag: D });
  const heldNow = await heldDomains(pool, { tag: D, tableId: dTables.companies, demo: false, limit: 200 });
  check("the next query's held domains: the table's and the earlier pull's, never one a count only listed (counted, or a duplicate of one it counted)",
    heldNow.includes("held-k.cltest.example") && heldNow.includes("co9001.cltest.example") && !heldNow.includes("co9105.cltest.example") && !heldNow.includes("co9002.cltest.example"),
    JSON.stringify(heldNow));
  const dPull = (await eStart(D, { size: 30 })).run;
  const kdp = kRig({ searches: [[[fakeCompany(9105), fakeCompany(9130, { domain: "co9105.cltest.example" }), fakeCompany(9132), fakeCompany(9001)]]] });
  const dPullEnd = await kDrive(dPull.id, kdp.clientFor);
  const dRec2 = await kRecords(D);
  check("a later pull: the listed record written (a row, and it leaves the list), its duplicate weighed again and held now, the one held now already held (it leaves the list too), the earlier pull's seen before",
    dPullEnd.written === 1 && dPullEnd.already_held === 2 && dPullEnd.seen_before === 1 && dRec2.get("880009105")?.outcome === "written" && dRec2.get("880009105").row_id !== null &&
      dRec2.get("880009130")?.outcome === "already_held" &&
      dRec2.get("880009105").first_run_id === dCount.id && dRec2.get("880009105").last_run_id === dPull.id && dRec2.get("880009132")?.outcome === "already_held" &&
      dRec2.get("880009132").row_id === null &&
      (await one(`SELECT count(*)::int AS n FROM clay_client_records WHERE client_tag = $1 AND outcome = 'counted' AND row_id IS NULL`, [D])).n === 25,
    JSON.stringify({ p: kBrief(dPullEnd), r: ["880009105", "880009132"].map((id) => dRec2.get(id) && [dRec2.get(id).outcome, dRec2.get(id).row_id]) }));
  const dCount2 = (await kStart(D)).run;
  const kd2 = kRig({ searches: [[[fakeCompany(9106), fakeCompany(9105)]]] });
  const dCount2End = await kDrive(dCount2.id, kd2.clientFor);
  check("a later count: the one still only listed is counted again (this count's now), the one written since is seen before",
    dCount2End.progress.counted === 1 && dCount2End.seen_before === 1 && (await kRecords(D)).get("880009106")?.last_run_id === dCount2.id &&
      (await kRecords(D)).get("880009106")?.outcome === "counted" && dCount2End.stop_reason === "All 2 matches counted: Clay had no more companies for this search.",
    JSON.stringify(kBrief(dCount2End)));

  section("K4. The check-in: past it, a count reads on to the end of the search it is on, at most the most one search reads, then stops to ask; Keep counting raises its size to the ceiling and reads on in the same search; then its ceiling");
  await kUnknown();
  const C3 = (await kStart(K_TAGS.checkIn)).run;
  await pool.query(`UPDATE clay_runs SET filters = jsonb_set(filters, '{count,search_max}', '50') WHERE id = $1`, [C3.id]);
  const ck = kRig({ searches: [[kCompanies(9201, 25), kCompanies(9226, 25), kCompanies(9251, 40), kCompanies(9291, 40), kCompanies(9331, 40)]] });
  await kSlice(C3.id, ck.clientFor);
  let c3 = await eRun(C3.id);
  check("page 1 (25, the probe): under its check-in, it reads on", c3.status === "running" && c3.fetched === 25 && same(ck.script.asked, [25]), JSON.stringify(kBrief(c3)));
  await kSlice(C3.id, ck.clientFor);
  c3 = await eRun(C3.id);
  check("page 2 asks only what the search may still read before it asks (25 of its 50); past its check-in, at the most one search reads, it stops to ask, its search kept",
    same(ck.script.asked, [25, 25]) && c3.status === "stopped" && c3.progress.stop_code === "check_in" && c3.fetched === 50 && c3.progress.query === 0 && Boolean(c3.queries[0].search_id) &&
      c3.stop_reason === "At least 50 match so far, and Clay has more. Counting stopped after 50 of Clay's search results to ask: keep counting (one count reads at most 100 in all) or stop here." &&
      Boolean(c3.finished_at), JSON.stringify(kBrief(c3)));
  r = await kContinue(C3.id, { keep: true, worker: eWorker() });
  check("Keep counting with a worker that doesn't count: refused (worker_count), nothing changed", r.code === "worker_count" && (await eRun(C3.id)).status === "stopped", JSON.stringify(r));
  r = await kContinue(C3.id, { keep: true });
  c3 = await eRun(C3.id);
  check("Keep counting: its size raised to the ceiling (100), back in the queue, its stop words and code gone, what it read kept",
    r.run?.id === C3.id && c3.status === "queued" && c3.size_requested === 100 && c3.filters.count.ceiling === 100 && c3.finished_at === null && c3.stop_reason === null &&
      !c3.progress.stop_code && c3.fetched === 50 && c3.progress.continued === 1, JSON.stringify(kBrief(c3)));
  const searchId3 = c3.queries[0].search_id;
  const c3End = await kDrive(C3.id, ck.clientFor);
  check("it reads on in the same search (none made again), past its check-in with no second question, to its ceiling: at least 100 match",
    c3End.status === "done" && c3End.progress.stop_code === "ceiling" && c3End.fetched === 100 && same(ck.script.asked, [25, 25, 40, 10]) && c3End.queries[0].search_id === searchId3 &&
      ck.state.calls.filter((x) => x.path === "/search/query-mode").length === 1 &&
      c3End.stop_reason === "At least 100 match: one count reads at most 100 of Clay's search results (a setting).", JSON.stringify(kBrief(c3End)));
  r = await kContinue(C3.id);
  check("... at its ceiling: Continue refused (at_ceiling)", r.code === "at_ceiling", JSON.stringify(r));

  section("K5. Stop here at the check-in: its words say so; Continue still reads on (to the ceiling, no second question)");
  await kUnknown();
  const C4 = (await kStart(K_TAGS.stopHere)).run;
  await pool.query(`UPDATE clay_runs SET filters = jsonb_set(filters, '{count,search_max}', '50') WHERE id = $1`, [C4.id]);
  const sh = kRig({ searches: [[kCompanies(9401, 25), kCompanies(9426, 25), kCompanies(9451, 20)]] });
  await kSlice(C4.id, sh.clientFor);
  await kSlice(C4.id, sh.clientFor);
  const stopped = await kStop(C4.id);
  const c4 = await eRun(C4.id);
  const stopAgain = await kStop(C4.id);
  const keepAfter = await kContinue(C4.id, { keep: true });
  check("Stop here: stopped by the person, in words; asked again, or Keep counting after it: refused (not_at_check_in)",
    stopped.run?.id === C4.id && c4.status === "stopped" && c4.progress.stop_code === "by_you" && c4.stop_reason === "At least 50 match. You stopped counting here." &&
      stopAgain.code === "not_at_check_in" && keepAfter.code === "not_at_check_in", JSON.stringify({ c4: kBrief(c4), stopAgain, keepAfter }));
  await kSwitches({ ...K_COUNT, enabled: false });
  const contOff = await kContinue(C4.id);
  await kSwitches();
  check("Continue with the counts' switch off: refused (count_off), nothing changed", contOff.code === "count_off" && /nothing was continued/.test(contOff.error) &&
    (await eRun(C4.id)).status === "stopped", JSON.stringify(contOff));
  r = await kContinue(C4.id);
  const c4End = await kDrive(C4.id, sh.clientFor);
  check("Continue after Stop here: its size raised to the ceiling, the search read to its end: every match counted",
    r.run?.size_requested === 100 && c4End.status === "done" && c4End.fetched === 70 && c4End.progress.stop_code === "done" && same(sh.script.asked, [25, 25, 40]) &&
      c4End.stop_reason === "All 70 matches counted: Clay had no more companies for this search.", JSON.stringify(kBrief(c4End)));
  r = await kContinue(C4.id);
  check("... every search read to its end: Continue refused (read_to_end)", r.code === "read_to_end", JSON.stringify(r));

  section("K6. A people count: its own LinkedIn addresses and names (on a page, across pages and job types), the same person under a second job type counted once, the room at a company with the People table's people and its own, no company; no People or company row written");
  const P = K_TAGS.people;
  const pTables = await inTx(pool, (c) => ensurePipelineTables(c, P));
  const co20 = await pRow(pTables.companies, "aiark:cltest-k-co20", { company: "Made-up People Co 5020", domain: "pco5020.cltest.example", client_tag: P });
  await pRow(pTables.people, "aiark:cltest-k-held-person", {
    find_people_from_linkedin_company_url: { name: "Held K Person", url: "https://www.linkedin.example/in/cltest-k-held/" }, company_row: String(co20), client_tag: P, found_by: "aiark",
  }, { status: "held" });
  const pRowsOf = async () => (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = ANY($1::uuid[])`, [[pTables.companies, pTables.people]])).n;
  const pRowsBefore = await pRowsOf();
  const pc = (await kStart(P, { kind: "people" })).run;
  const pk = kRig({
    searches: [
      [
        [
          fakePerson(5001, { co: 5001 }), fakePerson(5002, { co: 5001 }), fakePerson(5003, { co: 5002 }),
          fakePerson(5004, { co: 5004, linkedin_url: "https://www.linkedin.example/in/cltest-person-5003/" }), fakePerson(5005, { matched_experiences: [] }),
          fakePerson(5020, { co: 5020 }), fakePerson(5022, { co: 5022, linkedin_url: "https://www.linkedin.example/in/cltest-k-held/" }),
        ],
        [fakePerson(5006, { co: 5001 }), fakePerson(5021, { co: 5020 })],
      ],
      [[fakePerson(5001, { co: 5001 }), fakePerson(5007, { co: 5002, name: "Person5003 Cltest", first_name: "Person5003" }), fakePerson(5009, { co: 5001 }), fakePerson(5008, { co: 5003 })]],
    ],
  });
  const pEnd = await kDrive(pc.id, pk.clientFor);
  check("one search a job type, read in turn: 13 read, 5 counted, 4 already held (the People table's, its own on a page, by name at the same company, the same person again), 3 past the room, 1 with no company",
    pc.queries.length >= 2 && pEnd.status === "done" && pEnd.fetched === 13 && pEnd.progress.counted === 5 && pEnd.already_held === 4 && pEnd.over_room === 3 && pEnd.skipped === 1 &&
      pEnd.seen_before === 0 && same(pEnd.progress.dupes, { record: 1, web: 0, person: 2 }) && pEnd.written === 0 &&
      pEnd.stop_reason === "All 12 matches counted: Clay had no more people for these searches.", JSON.stringify(kBrief(pEnd)));
  const pRec = await kRecords(P, "people");
  const pr = (n) => pRec.get(String(770_000_000 + n));
  check("the room at a company: the People table's people there and those this count counted (across pages and job types); the same person as one counted a duplicate; the records keep their keys",
    pr(5020)?.outcome === "counted" && pr(5021)?.outcome === "over_room" && pr(5006)?.outcome === "over_room" && pr(5009)?.outcome === "over_room" &&
      pr(5001)?.outcome === "counted" && pr(5001).seen_count === 2 && pr(5005)?.outcome === "skipped" && pr(5004)?.outcome === "duplicate" && pr(5007)?.outcome === "duplicate" &&
      pr(5022)?.outcome === "already_held" &&
      pr(5020).company_key === "pco5020.cltest.example" && pr(5020).name_key === "person5020 cltest|pco5020.cltest.example" && pr(5020).row_id === null,
    JSON.stringify([5001, 5004, 5005, 5006, 5009, 5020, 5021, 5022].map((n) => pr(n) && [n, pr(n).outcome])));
  check("no People row and no company row written (the tables hold what they held)", (await pRowsOf()) === pRowsBefore, String(await pRowsOf()));
  const pp = (await pStart(P, { size: 25 })).run;
  const ppk = kRig({ searches: [[[fakePerson(5002, { co: 5001 }), fakePerson(5008, { co: 5003 })]]] });
  const ppEnd = await kDrive(pp.id, ppk.clientFor);
  const pRec2 = await kRecords(P, "people");
  check("a later people pull: the people a count only listed are weighed again and written (held rows), and leave the list",
    ppEnd.written === 2 && pRec2.get("770005002")?.outcome === "written" && pRec2.get("770005002").row_id !== null && pRec2.get("770005002").first_run_id === pc.id &&
      pRec2.get("770005002").last_run_id === pp.id && pRec2.get("770005008")?.outcome === "written", JSON.stringify(kBrief(ppEnd)));

  section("K7. Lost answers: three in a row stop a count at least N; Continue reads on from its cursor (a lost answer asked again is served again: possibly used, never missing, so the count is exact)");
  await pool.query(`UPDATE clay_runs SET filters = jsonb_set(filters, '{count,ceiling}', '1000') WHERE id = $1`, [cnt.id]);
  const lr = kRig({ searches: [[kCompanies(9501, 25), kCompanies(9526, 30)]] });
  await kSlice(cnt.id, lr.clientFor);
  for (let i = 0; i < 3; i++) {
    lr.state.faults.push(...lostTwice());
    await kSlice(cnt.id, lr.clientFor);
  }
  const c1 = await eRun(cnt.id);
  check("stopped after 3 lost answers in a row: at least 25 match, every failed call possibly used, nothing missing",
    c1.status === "stopped" && c1.progress.stop_code === "lost" && c1.fetched === 25 && c1.lost_results === 240 && !c1.progress.missing &&
      c1.stop_reason === "At least 25 match. Stopped: Clay's answer was lost 3 times in a row, so nothing more was asked.", JSON.stringify(kBrief(c1)));
  const notCounting = await kContinue(cnt.id, { worker: eWorker() });
  const pullMeanwhile = await eStart(T, { size: 25 });
  const busy = await kContinue(cnt.id);
  await cancelClayRun(pool, { id: pullMeanwhile.run?.id ?? randomUUID() });
  r = await kContinue(cnt.id);
  const going = await kContinue(cnt.id);
  check("Continue: refused while the worker doesn't count (worker_count) or a pull of the kind is going (pull_active); then back in the queue (the run of lost answers begun again); again: still going",
    notCounting.code === "worker_count" && /nothing was continued/.test(notCounting.error) && Boolean(pullMeanwhile.run) && busy.code === "pull_active" && /pull going/.test(busy.error) &&
      r.run?.status === "queued" && r.run.progress.lost_in_row === 0 && r.run.progress.continued === 1 && r.run.size_requested === 30 && going.code === "going",
    JSON.stringify({ notCounting, busy: busy.code, r: kBrief(r.run), going }));
  const c1End = await kDrive(cnt.id, lr.clientFor);
  check("it reads on from its cursor (its tables made meanwhile only read) to Clay's end: every match counted, the lost answers still possibly used",
    c1End.status === "done" && c1End.fetched === 55 && c1End.lost_results === 240 && c1End.progress.counted === 55 &&
      c1End.stop_reason === "All 55 matches counted: Clay had no more companies for this search." &&
      (await one(`SELECT count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id WHERE t.client_tag = $1`, [T])).n === 0, JSON.stringify(kBrief(c1End)));

  section("K8. Continue for a pull: it reads on from its cursor to its size or Clay's end; refused for run 2, a lead run's pull, one at its size, an add, one not there");
  const P5 = K_TAGS.pull;
  const pl = (await eStart(P5, { size: 200 })).run;
  const plr = kRig({ searches: [[kCompanies(9601, 25), kCompanies(9626, 20)]] });
  await kSlice(pl.id, plr.clientFor);
  for (let i = 0; i < 3; i++) {
    plr.state.faults.push(...lostTwice());
    await kSlice(pl.id, plr.clientFor);
  }
  const p5 = await eRun(pl.id);
  // The counts' own switch (C10 step 4) is a count's: a pull is continued with counts off.
  await kSwitches({ ...K_COUNT, enabled: false });
  r = await kContinue(pl.id);
  await kSwitches();
  const p5End = await kDrive(pl.id, plr.clientFor);
  check("a pull stopped on lost answers, continued (with the counts' switch off: a pull doesn't need it): it reads on from its cursor, writes its rows and ends as a pull ends",
    p5.status === "stopped" && p5.progress.stop_code === "lost" && r.run?.status === "queued" && p5End.status === "done" && p5End.fetched === 45 && p5End.written === 45 &&
      p5End.stop_reason === "All matches pulled: Clay had no more companies for this search.", JSON.stringify({ p5: kBrief(p5), end: kBrief(p5End) }));
  const closed = async (over) => (await one(
    `INSERT INTO clay_runs (client_tag, kind, mode, status, size_requested, queries, filters, progress, fetched, finished_at, purpose)
     VALUES ($1, $2, 'live', $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, now(), $9) RETURNING id`,
    [P5, over.kind ?? "companies", over.status ?? "stopped", over.size ?? 50, JSON.stringify([{ text: "x" }]), JSON.stringify(over.filters ?? {}), JSON.stringify({ query: 0 }),
      over.fetched ?? 0, over.purpose ?? "pull"]
  )).id;
  const refusedCodes = [
    await kContinue(await closed({ kind: "people", filters: { phase: "at_companies" } })), await kContinue(await closed({ filters: { client_run: { id: randomUUID(), step: "companies_linkedin" } } })),
    await kContinue(await closed({ status: "done", size: 10, fetched: 10 })), await kContinue(await closed({ purpose: "add", size: 10 })), await kContinue(randomUUID()), await kContinue("not-an-id"),
  ].map((x) => x.code);
  check("refused: run 2 (its next pull carries each company on), a lead run's pull, a pull at its size, an add, one not there", same(refusedCodes, ["run2", "client_run", "at_size", "not_continued", "not_found", "not_found"]),
    JSON.stringify(refusedCodes));

  section("K9. Clay drops a count's search: made again from the top while it had read at most remake_max (its own records left out first, each still counted once); past it, the count stops and says so, and Continue reads it again");
  await kUnknown();
  const C6 = (await kStart(K_TAGS.remake)).run;
  const firstPage = kCompanies(9701, 25);
  const rm = kRig({ searches: [[firstPage, kCompanies(9801, 25)], [[...firstPage.slice(0, 10), ...kCompanies(9726, 30)], kCompanies(9901, 25)], [kCompanies(9756, 35)]] });
  await kSlice(C6.id, rm.clientFor);
  let c6 = await eRun(C6.id);
  rm.state.searches.get(c6.queries[0].search_id).expired = true;
  await kSlice(C6.id, rm.clientFor);
  c6 = await eRun(C6.id);
  check("dropped after 25 (under remake_max, 40): made again from the top, the count's own web addresses left out first",
    c6.status === "running" && c6.queries[0].search_id === null && c6.progress.remade?.[0] === 1 && c6.progress.dropped?.[0] === 25 &&
      /clay\.exclude_company_identifiers\(\("co97\d\d\.cltest\.example"/.test(c6.queries[0].text), JSON.stringify({ b: kBrief(c6), q: c6.queries[0].text.slice(-200) }));
  await kSlice(C6.id, rm.clientFor);
  c6 = await eRun(C6.id);
  check("the search made again reads from the top: the records it read already are already held (each counted once), the rest counted",
    c6.fetched === 65 && c6.progress.counted === 55 && c6.progress.dupes.record === 10 && c6.already_held === 10 && same(rm.script.asked, [25, 40, 40]), JSON.stringify(kBrief(c6)));
  rm.state.searches.get(c6.queries[0].search_id).expired = true;
  await kSlice(C6.id, rm.clientFor);
  c6 = await eRun(C6.id);
  check("dropped again after 65 (past remake_max): the count stops and says so, and reads nothing again",
    c6.status === "stopped" && c6.progress.stop_code === "remake" && c6.progress.dropped?.[0] === 65 &&
      c6.stop_reason === "At least 55 match. Clay dropped the search after 65 companies. Reading it again from the top would use about 65 of Clay's search results again, so counting stopped here; Continue counting reads it again." &&
      rm.state.calls.filter((x) => x.path === "/search/query-mode").length === 2, JSON.stringify(kBrief(c6)));
  r = await kContinue(C6.id);
  const c6End = await kDrive(C6.id, rm.clientFor);
  check("Continue counting: the search made again anyway (the person's choice), read to its end: every match counted, each once",
    r.run?.progress?.remake_ok === 0 && c6End.status === "done" && c6End.fetched === 100 && c6End.progress.counted === 90 && !("remake_ok" in c6End.progress) &&
      c6End.stop_reason === "All 90 matches counted: Clay had no more companies for this search." && rm.state.calls.filter((x) => x.path === "/search/query-mode").length === 3,
    JSON.stringify(kBrief(c6End)));

  section("K10. Clay drops a count's search three times: it stops, at least N; Continue reads on");
  const C7 = (await kStart(K_TAGS.expired)).run;
  const first7 = kCompanies(10001, 10);
  const ex = kRig({ searches: [[first7, kCompanies(10101, 10)], [], [[...first7.slice(0, 5), ...kCompanies(10011, 5)]]] });
  await kSlice(C7.id, ex.clientFor);
  for (let i = 0; i < 3; i++) {
    ex.state.faults.push({ on: "run", status: 404, message: "Search not found or expired" });
    await kSlice(C7.id, ex.clientFor);
  }
  const c7 = await eRun(C7.id);
  check("dropped three times (each under remake_max): stopped, at least 10 match",
    c7.status === "stopped" && c7.progress.stop_code === "expired" && c7.progress.remade?.[0] === 3 &&
      c7.stop_reason === "At least 10 match. Stopped: Clay dropped the search 3 times (404), so nothing more was asked.", JSON.stringify(kBrief(c7)));
  r = await kContinue(C7.id);
  const c7End = await kDrive(C7.id, ex.clientFor);
  check("Continue: it reads on in the search it was on, to its end: every match counted, each once",
    r.run?.progress?.remade?.[0] === undefined && c7End.status === "done" && c7End.fetched === 20 && c7End.progress.counted === 15 &&
      c7End.stop_reason === "All 15 matches counted: Clay had no more companies for this search.", JSON.stringify(kBrief(c7End)));

  section("K11. A 402 pauses a count as it pauses a pull, and it reads on once cleared; a 429 given up backs it off, try by try: a count's twelfth try ends it, a pull's sixth");
  const C8 = (await kStart(K_TAGS.waits)).run;
  const wr = kRig({ searches: [[kCompanies(10201, 25), kCompanies(10226, 25), kCompanies(10251, 25)]] });
  wr.state.faults.push({ on: "run", status: 402, message: `Your workspace has used its period result limit of 1,000,000 results. The limit resets at ${RESET}.` });
  await kSlice(C8.id, wr.clientFor);
  let c8 = await eRun(C8.id);
  const q8 = await readClayQuota(pool, { workspaceId: E_WS });
  check("a 402 naming the period's limit: Clay paused until the reset, the count waits (not ended), saying why",
    q8?.pause?.paused === true && c8.status === "running" && c8.claim_token === null && /402/.test(c8.progress.waiting?.why ?? "") && c8.fetched === 0, JSON.stringify(kBrief(c8)));
  await clearClayPause(pool, { workspaceId: E_WS });
  await kSlice(C8.id, wr.clientFor);
  c8 = await eRun(C8.id);
  check("cleared: it reads on, the wait gone", c8.fetched === 25 && !c8.progress.waiting && c8.status === "running", JSON.stringify(kBrief(c8)));
  wr.state.faults.push(...four429());
  await kSlice(C8.id, wr.clientFor);
  c8 = await eRun(C8.id);
  check("still limited after the waits: backed off, one try counted, nothing counted as used",
    c8.status === "running" && c8.attempts === 1 && /429/.test(c8.last_error ?? "") && c8.lost_results === 0 && Date.parse(c8.next_try_at) > Date.now() + 10_000, JSON.stringify(kBrief(c8)));
  await pool.query(`UPDATE clay_runs SET attempts = 10 WHERE id = $1`, [C8.id]);
  wr.state.faults.push(...four429());
  await kSlice(C8.id, wr.clientFor);
  const c8Eleven = await eRun(C8.id);
  wr.state.faults.push(...four429());
  await kSlice(C8.id, wr.clientFor);
  c8 = await eRun(C8.id);
  check("a count gets 12 tries: the eleventh backs off again, the twelfth ends it in error",
    c8Eleven.status === "running" && c8Eleven.attempts === 11 && c8.status === "error" && /^Gave up after 12 tries: /.test(c8.last_error ?? ""), JSON.stringify([kBrief(c8Eleven), kBrief(c8)]));
  const PE = K_TAGS.pullEnd;
  const p6 = (await eStart(PE, { size: 100 })).run;
  await pool.query(`UPDATE clay_runs SET attempts = 4 WHERE id = $1`, [p6.id]);
  const tr = kRig({ searches: [[kCompanies(10501, 25)]] });
  tr.state.faults.push(...four429());
  await kSlice(p6.id, tr.clientFor);
  const p6Five = await eRun(p6.id);
  tr.state.faults.push(...four429());
  await kSlice(p6.id, tr.clientFor);
  const p6End = await eRun(p6.id);
  check("... a pull keeps 6: its fifth backs off, its sixth ends it in error",
    p6Five.status === "running" && p6Five.attempts === 5 && p6End.status === "error" && /^Gave up after 6 tries: /.test(p6End.last_error ?? ""), JSON.stringify([kBrief(p6Five), kBrief(p6End)]));

  section("K12. Cancel: seen before a page is asked; a page Clay already answered is still written, and what was counted stays in the list; Continue reads on");
  const C9 = (await kStart(K_TAGS.cancel)).run;
  const cr = kRig({ searches: [[kCompanies(10301, 25), kCompanies(10326, 25), kCompanies(10351, 10)]] });
  await kSlice(C9.id, cr.clientFor);
  cr.script.hooks.onRun = async () => {
    cr.script.hooks.onRun = null;
    await cancelClayRun(pool, { id: C9.id });
  };
  await kSlice(C9.id, cr.clientFor);
  const c9 = await eRun(C9.id);
  const listed9 = (await one(`SELECT count(*)::int AS n FROM clay_client_records WHERE client_tag = $1 AND outcome = 'counted' AND row_id IS NULL`, [K_TAGS.cancel])).n;
  check("cancelled while Clay answered: the page is written, the count stays cancelled, the 50 it counted stay in the list",
    c9.status === "cancelled" && c9.fetched === 50 && c9.progress.counted === 50 && c9.claim_token === null && listed9 === 50 && !c9.progress.inflight, JSON.stringify(kBrief(c9)));
  await pool.query(`UPDATE clay_runs SET claim_token = gen_random_uuid(), claimed_at = now() WHERE id = $1`, [C9.id]);
  const finishing = await kContinue(C9.id);
  await pool.query(`UPDATE clay_runs SET claimed_at = now() - make_interval(mins => $2 + 1) WHERE id = $1`, [C9.id, CLAY_LEASE_MIN]);
  r = await kContinue(C9.id);
  check("Continue while a worker still holds it (cancelled mid-page): refused (finishing); once its claim is older than the lease (that worker died): back in the queue, the claim let go",
    finishing.code === "finishing" && /still finishing the page it was on/.test(finishing.error) && r.run?.status === "queued" && r.run.claim_token === null,
    JSON.stringify({ finishing, r: kBrief(r.run) }));
  const c9End = await kDrive(C9.id, cr.clientFor);
  check("Continue after a cancel: it reads on from its cursor (past its check-in, to the end of the search it is on): every match counted",
    c9End.status === "done" && c9End.fetched === 60 && c9End.stop_reason === "All 60 matches counted: Clay had no more companies for this search.",
    JSON.stringify(kBrief(c9End)));

  section("K13. A pull whose last page fills its size and ends its search: Clay had no more, in words (the size was checked first, so it ended with none)");
  const pe = (await eStart(PE, { size: 30 })).run;
  const per = kRig({ searches: [[kCompanies(10401, 25), kCompanies(10426, 5)]] });
  const peEnd = await kDrive(pe.id, per.clientFor);
  check("done at its size with its search read to its end: All matches pulled",
    peEnd.status === "done" && peEnd.fetched === 30 && same(per.script.asked, [25, 5]) && peEnd.stop_reason === "All matches pulled: Clay had no more companies for this search.",
    JSON.stringify(kBrief(peEnd)));

  section("K14. A demo count on the stand-in itself (CLAY_DEMO=1 on the worker): the stand-in's own matches read to their end, every one counted");
  const demoQuotaBefore = await one(`SELECT 1 AS x FROM clay_quota WHERE workspace_id = $1 AND demo = true`, [DEMO_WORKSPACE.id]);
  await kSwitches({ ...K_COUNT, ceiling: 1000 });
  const dm = (await kStart(K_TAGS.demo, { mode: "demo", worker: kWorker({ clay: { key: false, demo: true, workspace: null } }) })).run;
  resetClayClients();
  let dmEnd = await eRun(dm.id);
  for (let i = 0; i < 40 && dmEnd && ["queued", "running"].includes(dmEnd.status); i++) {
    await pool.query(`UPDATE clay_runs SET next_try_at = now() + interval '1 hour' WHERE status IN ('queued', 'running') AND id <> $1 AND starts_with(client_tag, $2)`, [dm.id, CL]);
    await pool.query(`UPDATE clay_runs SET next_try_at = now() WHERE id = $1`, [dm.id]);
    await advanceOneClayRun({ pool, env: { CLAY_DEMO: "1" }, log: eLog });
    dmEnd = await eRun(dm.id);
  }
  resetClayClients();
  check("a demo count: the demo workspace, the stand-in's 250 matches read to their end, every one counted, kept as demo records",
    dm?.mode === "demo" && dm.workspace_id === DEMO_WORKSPACE.id && dmEnd?.status === "done" && dmEnd.fetched === 250 && dmEnd.progress.counted === 250 &&
      dmEnd.stop_reason === "All 250 matches counted: Clay had no more companies for this search." &&
      (await one(`SELECT count(*)::int AS n FROM clay_client_records WHERE client_tag = $1 AND demo = true AND outcome = 'counted'`, [K_TAGS.demo])).n === 250, JSON.stringify(kBrief(dmEnd)));
  if (!demoQuotaBefore) await pool.query(`DELETE FROM clay_quota WHERE workspace_id = $1 AND demo = true`, [DEMO_WORKSPACE.id]);
  await kSwitches();

  section("K15. Since step 5 the worker claims an add and the due check counts one: an add naming no count ends in error, in words; a count due is (in a transaction rolled back)");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`UPDATE clay_runs SET next_try_at = now() + interval '1 day' WHERE status IN ('queued', 'running')`);
    const { rows: [add] } = await c.query(
      `INSERT INTO clay_runs (client_tag, kind, mode, purpose, size_requested, next_try_at) VALUES ($1, 'companies', 'live', 'add', 10, now() - interval '1 hour') RETURNING id`,
      [PE]
    );
    const dueAdd = await clayRunDue(c);
    const worked = await advanceOneClayRun({ pool: c, clientFor: () => ({ client: null, why: "no client in this check" }), log: eLog });
    const { rows: [addAfter] } = await c.query(`SELECT status, claim_token FROM clay_runs WHERE id = $1`, [add.id]);
    await c.query(`INSERT INTO clay_runs (client_tag, kind, mode, purpose, size_requested, next_try_at) VALUES ($1, 'people', 'live', 'count', 10, now() - interval '1 hour')`, [PE]);
    const dueCount = await clayRunDue(c);
    const { rows: [addErr] } = await c.query(`SELECT last_error FROM clay_runs WHERE id = $1`, [add.id]);
    check("an add that is due is seen as due and claimed; one naming no count ends in error in words, its claim let go; a count due is",
      dueAdd === true && worked === add.id && addAfter?.status === "error" && addAfter.claim_token === null && addErr?.last_error === "This add names no Clay count to take its records from." &&
        dueCount === true, JSON.stringify({ dueAdd, worked, addAfter, addErr, dueCount }));
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }

  section("K16. The count card's numbers (count.mjs countCardOf) and reads (start.mjs): every record by where it landed, the results used, a few counted records read free from the list, a people count's companies, the Pulls list without counts");
  const dRow = await clayCountById(pool, dCount.id);
  const dCard = countCardOf(dRow);
  check("a companies count's numbers: 31 match (the same record again counted once), 27 new, 1 in the client's table, 2 sharing a web address with another match, 1 from an earlier pull; 32 results used; exact; its own numbers",
    same({ m: dCard.matches, c: dCard.counted, t: dCard.in_tables, r: dCard.same_record, w: dCard.web, p: dCard.person, s: dCard.seen_before, o: dCard.over_room, u: dCard.used },
      { m: 31, c: 27, t: 1, r: 1, w: 2, p: 0, s: 1, o: 0, u: 32 }) && dCard.exact && dCard.stop_code === "done" && dCard.check_in === 30 && dCard.ceiling === 100 &&
      dCard.tries.most === COUNT_ATTEMPTS && dCard.per_company === null &&
      dCard.matches === dCard.counted + dCard.in_tables + dCard.web + dCard.person + dCard.seen_before + dCard.over_room + dCard.no_company + dCard.no_id,
    JSON.stringify(dCard));
  const pRow2 = await clayCountById(pool, pc.id);
  const pCard = countCardOf(pRow2);
  check("a people count's numbers: 12 match, 5 new, 1 in the People table, 2 the same person as another match, 3 past the room of 2 a company, 1 with no company; Clay's 13 results, one the same person again",
    same({ m: pCard.matches, c: pCard.counted, t: pCard.in_tables, r: pCard.same_record, p: pCard.person, o: pCard.over_room, n: pCard.no_company, u: pCard.used, pc: pCard.per_company },
      { m: 12, c: 5, t: 1, r: 1, p: 2, o: 3, n: 1, u: 13, pc: 2 }) && pCard.exact &&
      pCard.matches === pCard.counted + pCard.in_tables + pCard.web + pCard.person + pCard.seen_before + pCard.over_room + pCard.no_company + pCard.no_id,
    JSON.stringify(pCard));
  check("... a count still ahead of its check-in, at it, and one whose search Clay dropped (what it had read then, by search)",
    countCardOf({ ...dRow, size_requested: 30 }).ahead && !countCardOf({ ...dRow, size_requested: 100 }).ahead && countCardOf({ ...dRow, size_requested: 100 }).most === 100 &&
      same(countCardOf({ ...dRow, progress: { ...dRow.progress, dropped: { 1: 65, 0: 40 } } }).dropped, [{ query: 0, read: 40 }, { query: 1, read: 65 }]) &&
      countCardOf({ ...dRow, attempts: 3 }).tries.failed === 3);
  const dEx = await clayCountExamples(pool, { id: dCount.id, tag: D, kind: "companies", demo: false });
  check(`a few of the companies it counted (${COUNT_EXAMPLES}), read free from its list: name, website, head office, employees, industry, as a row would hold them`,
    dEx.length === COUNT_EXAMPLES && dEx.every((x) => /^Made-up Co \d+$/.test(x.name) && /^https:\/\/co\d+\.cltest\.example$/.test(x.website) && x.office === "Springfield, Illinois" &&
      x.employees === "11-50 employees" && x.industry === "Facilities Services"), JSON.stringify(dEx));
  const pEx = await clayCountExamples(pool, { id: pc.id, tag: P, kind: "people", demo: false });
  check("... a people count's: only those still in its list (a later pull wrote two of its five, so three), with their name, job title, company and where they live",
    pEx.length === 3 && pEx.every((x) => /^Person\d+ Cltest$/.test(x.name) && x.title === "Facilities Manager" && /^Made-up People Co \d+$/.test(x.company) &&
      x.place === "Springfield, Illinois, United States") && same(countExampleOf("people", fakePerson(5901, { co: 5901 })),
      { name: "Person5901 Cltest", title: "Facilities Manager", company: "Made-up People Co 5901", place: "Springfield, Illinois, United States" }), JSON.stringify(pEx));
  const pCos = await inTx(pool, (c) => clayCountCompanies(c, { id: pc.id, tag: P, demo: false }));
  const pCosLate = await inTx(pool, (c) => clayCountCompanies(c, { id: pc.id, tag: P, demo: false, timeoutMs: 1 }).catch((e) => e));
  check("a people count's companies: the 3 its listed people work at, 1 the client has no row for (one has its web address in the Companies table, one a company row K6's later people pull built); past its time limit, null (never none)",
    same(pCos, { companies: 3, new: 1 }) && (pCosLate === null || same(pCosLate, { companies: 3, new: 1 })), JSON.stringify([pCos, pCosLate]));
  const dCounts = await clayCountsFor(pool, { tag: D, kind: "companies", limit: 5 });
  const dPulls = await clayRunsFor(pool, { tag: D, kind: "companies" });
  check("the count card's list holds counts only, the newest first; the Pulls list pulls only",
    dCounts.length === 2 && dCounts[0].id === dCount2.id && dCounts[1].id === dCount.id && dPulls.length === 1 && dPulls[0].id === dPull.id &&
      (await clayCountById(pool, dPull.id)) === null && (await clayCountById(pool, "not-a-count")) === null, JSON.stringify([dCounts.map((x) => x.id), dPulls.map((x) => x.id)]));

  section("K17. The routes: a count's Start (POST /api/clay/search/count), Stop here (/count/stop), Continue and Keep counting (/runs/continue), Cancel; roles, refusals in words, the audit lines");
  const RL2 = loader();
  const countRoute = await RL2.route("clay/search/count");
  const stopRoute = await RL2.route("clay/search/count/stop");
  const contRoute = await RL2.route("clay/search/runs/continue");
  const setupRoute = await RL2.route("clay/search/setup");
  const runsRoute = await RL2.route("clay/search/runs");
  const cancelRoute = await RL2.route("clay/search/runs/cancel");
  const { T: RT, call: rcall } = RL2;
  const RTAG = K_TAGS.routes;
  const kHeartbeat = (caps = ["company_runs", "pipeline_v2", "clay_search", "clay_count"]) => ({
    id: "routes-test", online: true, seconds_ago: 2, info: { capabilities: caps, clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } } },
  });
  RT.worker = kHeartbeat();
  await kUnknown();
  RT.role = "viewer";
  check("a viewer can't count, stop, continue or keep counting (403); no session: 401",
    (await rcall(countRoute.POST, { body: { tag: RTAG } })).status === 403 && (await rcall(stopRoute.POST, { body: { id: randomUUID() } })).status === 403 &&
      (await rcall(contRoute.POST, { body: { id: randomUUID(), keep: true } })).status === 403 &&
      (RT.role = null, (await rcall(countRoute.POST, { body: { tag: RTAG } })).status === 401));
  RT.role = "manager";
  let rs = await rcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  const cs0 = rs.body.count;
  check("the panel's count card: 166 applied, the count settings now, nothing blocking, live ready, the disk under its line, no count yet",
    rs.status === 200 && cs0?.migrated === true && same(cs0.numbers, { check_in: 30, ceiling: 100, page_size: 40, search_max: 50_000 }) && cs0.blocked === null &&
      cs0.modes.live.ready === true && cs0.modes.demo.ready === false && cs0.disk.why === null && cs0.disk.line === 500 && cs0.disk.gib > 0 && cs0.latest === null &&
      rs.body.countError === null && rs.body.worker.count === true, JSON.stringify({ count: cs0, err: rs.body.countError }));
  const version = rs.body.plan.version;
  const bad = [
    await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live" } }), await rcall(countRoute.POST, { body: { tag: RTAG, kind: "places", mode: "live", version } }),
    await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "test", version } }), await rcall(countRoute.POST, { body: { tag: "not a tag!", mode: "live", version } }),
    await rcall(countRoute.POST, { body: { tag: RTAG, kind: "people", mode: "live", version, who: "companies" } }),
  ];
  check("refused 400: no version (load the search first), a kind, a mode or a tag there isn't, and run 2 (counted from our own tables)",
    same(bad.map((x) => x.status), [400, 400, 400, 400, 400]) && /version/.test(bad[0].body.error) && bad[4].body.code === "who", JSON.stringify(bad.map((x) => x.body)));
  RT.worker = kHeartbeat(["company_runs", "pipeline_v2", "clay_search"]);
  rs = await rcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  let rc = await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live", version } });
  check("a worker whose heartbeat doesn't list clay_count: the card says so before a click, and a count is refused (409 worker_count)",
    rs.body.count.modes.live.why === "The worker that is running can't count Clay matches yet. Deploy the latest worker first." && rc.status === 409 &&
      rc.body.code === "worker_count" && /nothing was counted/.test(rc.body.error), JSON.stringify([rs.body.count.modes, rc.body]));
  RT.worker = kHeartbeat();
  await kSwitches({ ...K_COUNT, enabled: false });
  rs = await rcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  rc = await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live", version } });
  await kSwitches({ ...K_COUNT, disk_line_gib: 1 });
  const rsDisk = await rcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  const rcDisk = await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live", version } });
  await kSwitches();
  check("the counts' switch off: the card says so before a click (the database's size not read for it), and a count is refused (409 count_off); the disk at its line (1 GiB here): the same (409 disk_line)",
    same(rs.body.count.blocked, { code: "count_off", error: "Clay counts are off. An admin can switch them on in the settings." }) && rc.status === 409 && rc.body.code === "count_off" &&
      rs.body.count.disk.gib === null && rs.body.count.disk.why === null &&
      /^The database is nearly full \(/.test(rsDisk.body.count.disk.why ?? "") && rcDisk.status === 409 && rcDisk.body.code === "disk_line" && /^Not counted: /.test(rcDisk.body.error),
    JSON.stringify([rs.body.count.blocked, rc.body, rsDisk.body.count.disk, rcDisk.body]));
  RT.audits = [];
  rc = await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live", version } });
  const rCount = rc.body.count;
  check("a count: 201 with the count as the card shows it (queued, its check-in its size, its own numbers, no examples while it goes), its audit line",
    rc.status === 201 && rCount?.status === "queued" && rCount.size_requested === 30 && rCount.kind === "companies" && rCount.card.check_in === 30 && rCount.card.ceiling === 100 &&
      rCount.card.matches === 0 && rCount.examples === null && rCount.companies === null && rCount.queries === 1 &&
      RT.audits.some((a) => a.action === "clay_search_count" && a.details.includes(RTAG) && a.details.includes(rCount.id) && /before it asks to go on/.test(a.details) && !a.details.includes(KEY)),
    JSON.stringify({ st: rc.status, body: rc.body, audits: RT.audits }));
  const again2 = await rcall(countRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live", version } });
  const pullAgain = await rcall(runsRoute.POST, { body: { tag: RTAG, kind: "companies", mode: "live", size: 25, version } });
  check("one open pull or count a client and kind: a second count and a pull's Start both refused (409 pull_active), naming the count going",
    again2.status === 409 && again2.body.code === "pull_active" && /count going/.test(again2.body.error) && pullAgain.status === 409 && pullAgain.body.code === "pull_active" &&
      /count going/.test(pullAgain.body.error), JSON.stringify([again2.body, pullAgain.body]));
  const poll2 = await rcall(runsRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  check("the poll: the count (its numbers, no examples), and the pulls list without it", poll2.status === 200 && poll2.body.count?.id === rCount.id &&
    poll2.body.count.examples === null && !poll2.body.runs.some((x) => x.id === rCount.id), JSON.stringify(poll2.body).slice(0, 400));
  const stopQueued = await rcall(stopRoute.POST, { body: { id: rCount.id } });
  const keepQueued = await rcall(contRoute.POST, { body: { id: rCount.id, keep: true } });
  check("Stop here and Keep counting on a count still going: refused (409), nothing changed",
    stopQueued.status === 409 && stopQueued.body.code === "not_at_check_in" && keepQueued.status === 409 && keepQueued.body.code === "going" &&
      (await eRun(rCount.id)).status === "queued", JSON.stringify([stopQueued.body, keepQueued.body]));
  RT.audits = [];
  const cancelled2 = await rcall(cancelRoute.POST, { body: { id: rCount.id } });
  check("Cancel on a count: 200, cancelled, its audit line names a count (no row written)",
    cancelled2.status === 200 && (await eRun(rCount.id)).status === "cancelled" &&
      RT.audits.some((a) => a.action === "clay_search_cancel" && a.details === `${RTAG}: Find Companies from LinkedIn (Clay) count ${rCount.id} cancelled at 0 results read, 0 new counted (no row written)`),
    JSON.stringify(RT.audits));
  RT.audits = [];
  const cont = await rcall(contRoute.POST, { body: { id: rCount.id } });
  check("Continue counting a cancelled count: 200 with the count queued again, its audit line",
    cont.status === 200 && cont.body.count?.id === rCount.id && cont.body.count.status === "queued" && cont.body.count.card.continued === 1 &&
      RT.audits.some((a) => a.action === "clay_search_continue" && a.details.includes(rCount.id) && /count .* continued from 0/.test(a.details)), JSON.stringify([cont.body, RT.audits]));
  await pool.query(`UPDATE clay_runs SET filters = jsonb_set(filters, '{count,search_max}', '50') WHERE id = $1`, [rCount.id]);
  const rr = kRig({ searches: [[kCompanies(9901, 25), kCompanies(9926, 25), kCompanies(9951, 10)]] });
  const atCheckIn = await kDrive(rCount.id, rr.clientFor);
  RT.audits = [];
  const stopped2 = await rcall(stopRoute.POST, { body: { id: rCount.id } });
  check("at its check-in, Stop here: 200, stopped by the person in words, a few counted read free with it, its audit line",
    atCheckIn.progress.stop_code === "check_in" && stopped2.status === 200 && stopped2.body.count.card.stop_code === "by_you" &&
      stopped2.body.count.stop_reason === "At least 50 match. You stopped counting here." && stopped2.body.count.examples?.length === COUNT_EXAMPLES &&
      RT.audits.some((a) => a.action === "clay_search_count_stop" && a.details.includes(rCount.id) && /at least 50 matching \(50 new\)/.test(a.details)),
    JSON.stringify([kBrief(atCheckIn), stopped2.body, RT.audits]));
  const keepAfterStop = await rcall(contRoute.POST, { body: { id: rCount.id, keep: true } });
  const cont2 = await rcall(contRoute.POST, { body: { id: rCount.id } });
  const rEnd = await kDrive(rCount.id, rr.clientFor);
  rs = await rcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  const latest = rs.body.count.latest;
  check("... Keep counting after it refused (409 not_at_check_in); Continue counting reads on to its ceiling: every match counted, exact; the card's count with its examples",
    keepAfterStop.status === 409 && keepAfterStop.body.code === "not_at_check_in" && cont2.status === 200 && cont2.body.count.size_requested === 100 &&
      rEnd.status === "done" && rEnd.fetched === 60 && latest?.id === rCount.id && latest.card.exact === true && latest.card.matches === 60 && latest.card.counted === 60 &&
      latest.examples?.length === COUNT_EXAMPLES && latest.companies === null && latest.stop_reason === "All 60 matches counted: Clay had no more companies for this search.",
    JSON.stringify([keepAfterStop.body, kBrief(rEnd), latest]));
  const readAll = await rcall(contRoute.POST, { body: { id: rCount.id } });
  check("Continue on a count every search of which was read: refused (409 read_to_end); a bad id 400, one not there 404",
    readAll.status === 409 && readAll.body.code === "read_to_end" && (await rcall(contRoute.POST, { body: { id: "x" } })).status === 400 &&
      (await rcall(contRoute.POST, { body: { id: randomUUID() } })).status === 404 && (await rcall(contRoute.POST, { body: { id: rCount.id, keep: "yes" } })).status === 400 &&
      (await rcall(stopRoute.POST, { body: { id: randomUUID() } })).status === 404);
  const hist = await inTx(pool, async (c) => (await RL2.srcModule("lib/pull/server.ts")).pullHistory(c, { tag: RTAG, kind: "companies" }));
  check("the one pull's history lists pulls only: no count in it", Array.isArray(hist.entries) && !hist.entries.some((e) => e.id === rCount.id), JSON.stringify(hist.entries?.map((e) => [e.kind, e.id])));

  section("K18. A people count on the card: its numbers, a few people read free from its list, and the companies they work at that the client doesn't have yet");
  rs = await rcall(setupRoute.GET, { query: { tag: P, kind: "people" } });
  const pl2 = rs.body.count?.latest;
  check("the Find People panel's count card: the newest people count, its numbers, its people and their companies (3, 1 new to the client)",
    rs.status === 200 && pl2?.id === pc.id && pl2.kind === "people" && pl2.card.matches === 12 && pl2.card.counted === 5 && pl2.card.per_company === 2 &&
      pl2.examples?.length === 3 && same(pl2.companies, { companies: 3, new: 1 }) && Array.isArray(pl2.query_roles) && pl2.query_roles.length === pl2.queries,
    JSON.stringify({ c: rs.body.count, e: rs.body.countError }).slice(0, 700));
  RT.worker = null;
  RT.role = null;
  check("K. nothing of part K's is left open", (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1) AND status IN ('queued', 'running')`, [`${CL}K`])).n === 0);
}

// ── L. Add from the count (C10 step 5) on the stand-in (local database) ─────
// Made-up clients (tags CLTEST_L...): companies clients as part E makes them
// and a people client as part P makes it, with company pulls, people runs, the
// Clay searches and counts on for them only (part K's small count settings).
// Each counts on its own scripted stand-in search, then adds what it counted:
// no Clay call is made by an add. The rows still to work an add waits on are
// made-up filler rows (row keys cltest-l-...), removed as soon as a check is
// done; a slice's moments are reached through its disk hook, which runs after
// the claim and before the list is read (a Stop adding, a claim taken over, a
// failing slice). Every count, add, record, row and delivery made is removed
// (eCleanup). Needs 166, as part K does.

const L_TAGS = {
  start: `${CL}LC1`, all: `${CL}LC2`, some: `${CL}LC3`, waits: `${CL}LC4`, people: `${CL}LP1`, routes: `${CL}LC5`, later: `${CL}LC6`, six: `${CL}LC7`, peopleRoom: `${CL}LP2`,
};
eMade.tags.push(...Object.values(L_TAGS));
const L_ALL = Object.values(L_TAGS);
const lSwitches = (over = {}) => eSwitches({ tags: L_ALL, ...over, extra: { page_size: 25, count: { enabled: true, tags: L_ALL, ...K_COUNT }, ...(over.extra ?? {}) } });
/** The worker as an add's Start reads it: with clay_count and clay_add (each overridable). */
const lWorker = (over = {}) => eWorker({ capabilities: ["company_runs", "pipeline_v2", "clay_search", "clay_count", "clay_add"], ...over });
const lAdd = (id, opts = {}) => inTx(pool, (c) => startClayAdd(c, { id, size: null, createdBy: null, worker: lWorker(), disk: kDisk(1), ...opts }));
/** A count of `tag` over one scripted search of these pages, driven to its end. */
async function lCount(tag, pages, kind = "companies") {
  await kUnknown();
  const started = await inTx(pool, (c) => startClayCount(c, { tag, kind, mode: "live", createdBy: null, worker: lWorker(), disk: kDisk(1) }));
  if (!started.run) throw new Error(`part L's count for ${tag} did not start: ${JSON.stringify(started)}`);
  const rig = kRig({ searches: [pages] });
  return kDrive(started.run.id, rig.clientFor);
}
const lLeft = (cnt) => inTx(pool, (c) => clayCountLeft(c, { id: cnt.id, tag: cnt.client_tag, kind: cnt.kind, demo: false }));
const lBrief = (r) => ({ st: r?.status, sz: r?.size_requested, w: r?.written, h: r?.already_held, sb: r?.seen_before, o: r?.over_room, s: r?.skipped, f: r?.fetched,
  sr: r?.stop_reason, e: r?.last_error, a: r?.attempts, code: r?.progress?.stop_code, taken: r?.progress?.taken, pages: r?.progress?.pages, wait: r?.progress?.waiting });
const noClay = () => ({ client: null, why: "an add asks Clay nothing" });
/** `n` made-up rows still to work (`status`: held, queued...) in a table, the room an add waits on; lUnfill removes them. */
const lFill = (tableId, n, status = "queued") =>
  pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) SELECT $1, 'cltest-l-fill-' || g, '', $3 FROM generate_series(1, $2::int) g`, [tableId, n, status]);
const lUnfill = (tableId) => pool.query(`DELETE FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, 'cltest-l-fill-')`, [tableId]);
/** An add's delivery as it stands (received, created). */
const lDelivery = (sourceId) => one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [sourceId]);
/** The rows an add's delivery holds. */
const lRowsOf = async (sourceId) => (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE source_id = $1`, [sourceId])).n;

async function partL() {
  section("L0. An add's numbers and words (add.mjs), its refusals' words, and the worker's checks (no database)");
  const GIB = 1024 ** 3;
  check("its slice is a People release's page (500); it writes while its table has fewer than 2,000 rows still to work; it looks again in a minute for room, in 5 minutes for the disk",
    ADD_SLICE === 500 && ADD_OPEN_MAX === 2000 && ADD_LOOK_MS === 60_000 && ADD_DISK_LOOK_MS === 300_000 && CLAY_ADD_SIZE_MAX === 1_000_000 &&
      isClayAdd({ purpose: "add" }) && !isClayAdd({ purpose: "count" }) && !isClayAdd({}));
  const roomCo = addRoom({ tag: "ABC", kind: "companies", open: { table: 49_782 } });
  const roomP = addRoom({ tag: "ABC", kind: "people", open: { table: 100, companies: 2_000 } });
  check("the room: the table it writes under 2,000 rows still to work (and for people the Companies table too), else it waits, in words",
    same(addRoom({ tag: "ABC", kind: "companies", open: { table: 1_500 } }), { room: 500, why: null }) && roomCo.room === 0 &&
      roomCo.why === "Adding waits while ABC's Companies table has 2,000 or more rows still to work (49,782 now). Nothing is lost." &&
      roomP.room === 0 && roomP.why === "Adding waits while ABC's Companies table has 2,000 or more rows still to work (2,000 now): each person added may bring their company's row. Nothing is lost." &&
      addRoom({ tag: "ABC", kind: "people", open: { table: 2_500, companies: 0 } }).why === "Adding waits while ABC's People table has 2,000 or more people still to work (2,500 now: held, queued or being worked). Nothing is lost." &&
      same(addRoom({ tag: "ABC", kind: "people", open: { table: 1_900, companies: 1_000 } }), { room: 100, why: null }) &&
      addRoom({ tag: "ABC", kind: "companies", open: { table: 5_000_000 } }).why.includes("(1,000,000 or more now)"), JSON.stringify([roomCo, roomP]));
  check("the disk: the database and its WAL at or over the line pause an add, in words; under it nothing; its size unread pauses it too (never added blind)",
    diskGibOf({ bytes: 2 * GIB, walBytes: 1 * GIB }) === 3 && diskGibOf({ bytes: null }) === null && diskGibOf({ bytes: GIB, walBytes: null }) === 1 &&
      addDiskWait({ bytes: 117 * GIB, walBytes: 1 * GIB }, 118) === "Adding is paused because the database is nearly full (118.0 GiB with its WAL, at or over the 118 GiB line). It carries on once room is made. Nothing is lost." &&
      addDiskWait({ bytes: 100 * GIB }, 118) === null &&
      addDiskWait(null, 118) === "Adding waits: the database's size could not be read, and adding never goes on blind to the disk. It looks again in 5 minutes. Nothing is lost.");
  check("its Start's own refusals: a worker that doesn't add (worker_add), the disk line and its size unread, in words",
    addWorkerRefusal(true) === null && addWorkerRefusal(false)?.code === "worker_add" &&
      addWorkerRefusal(false)?.error === "The worker that is running can't add counted Clay records yet, so nothing was added. Deploy the latest worker first." &&
      addDiskRefusal({ bytes: 118 * GIB }, 118)?.error === "Not added: the database is nearly full (118.0 GiB with its WAL, at or over the 118 GiB line). Each record added becomes a row and then its enrichment, so adding waits until room is made." &&
      addDiskRefusal({ bytes: 1 * GIB }, 118) === null && addDiskRefusal({ bytes: null }, 118)?.code === "disk_unknown" && CLAY_ADD_CAPABILITY === "clay_add");
  const view = (caps, over = {}) => clayWorkerView({ online: true, capabilities: caps, ...over });
  check("the worker an add needs, in order: online, the pipeline, the Clay searches, clay_add; no Clay key and no CLAY_DEMO (an add asks Clay nothing)",
    addModeRefusal(view(["pipeline_v2", "clay_search", "clay_add"], { online: false }))?.code === "worker_offline" &&
      addModeRefusal(view(["clay_search", "clay_add"]))?.code === "worker_old" && addModeRefusal(view(["pipeline_v2", "clay_add"]))?.code === "worker_clay" &&
      addModeRefusal(view(["pipeline_v2", "clay_search"]))?.code === "worker_add" && addModeRefusal(view(["pipeline_v2", "clay_search", "clay_add"])) === null);
  const row = (over = {}) => ({ size_requested: 1_000_000, written: 0, already_held: 0, seen_before: 0, over_room: 0, skipped: 0, filters: { add: { count_id: "c-1" } }, progress: {}, ...over });
  check("its numbers: taken from its progress, those in the tables now (held or seen before), past the room, skipped, company rows built, the count it takes from",
    same(addCardOf(row({ written: 27, already_held: 2, seen_before: 1, over_room: 3, skipped: 1, progress: { taken: 34, companies_made: 5, stop_code: "done" } })),
      { size: 1_000_000, taken: 34, written: 27, held: 3, over_room: 3, skipped: 1, companies_made: 5, stop_code: "done", count_id: "c-1" }) &&
      addCardOf({}).count_id === null && addCardOf({}).taken === 0);
  check("its stop words: every record left taken (with what was left out, and a people add's company rows), or its size taken with the rest counted for later; nothing left",
    addStopWords(row({ written: 29, already_held: 1, progress: { taken: 30 } }), "done") ===
      "Every record left in the count's list was taken (30): 29 added, 1 already in the client's tables now (they reached them after the count)." &&
      addStopWords(row({ written: 4, progress: { taken: 4, companies_made: 3 } }), "done") === "Every record left in the count's list was taken (4): 4 added. 3 company rows were built for them." &&
      addStopWords(row({ written: 10, progress: { taken: 10 } }), "size") === "10 taken from the count's list, as asked: 10 added. The rest stays counted, and Add takes it later." &&
      addStopWords(row(), "done") === "Nothing was left in the count's list to add.");
  check("... an Add all that took its size (what was left at its Start) while its count listed more since (Keep counting, Continue): those wait for the next Add, in its own words",
    addStopWords(row({ written: 48, already_held: 2, filters: { add: { count_id: "c-1", all: true } }, progress: { taken: 50 } }), "size") ===
      "50 taken from the count's list, as many as were left when adding started: 48 added, 2 already in the client's tables now (they reached them after the count). The count has listed more since: they stay counted, and Add takes them later." &&
      addStopWords(row({ written: 3, filters: { add: { count_id: "c-1", all: true } }, progress: { taken: 3 } }), "done") === "Every record left in the count's list was taken (3): 3 added.");

  section("L1. An add's Start: its refusals in words, nothing written; the add: purpose add, its size, its count's filters, its delivery, no query; a lead run's Clay stage beside it");
  for (const k of ["start", "all", "some", "waits", "routes", "later", "six"]) await eClient(L_TAGS[k]);
  for (const k of ["people", "peopleRoom"]) await pClient(L_TAGS[k]);
  await lSwitches();
  await pPeople({ tags: [L_TAGS.people, L_TAGS.peopleRoom] });
  const S1 = L_TAGS.start;
  const c1 = await lCount(S1, [kCompanies(9401, 25), kCompanies(9426, 5)]);
  check("a count to add from: done, 30 counted, all still in its list", c1.status === "done" && c1.progress.counted === 30 && (await lLeft(c1)) === 30, JSON.stringify(kBrief(c1)));
  const runsOf = async (tag) => (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE client_tag = $1`, [tag])).n;
  const before = await runsOf(S1);
  let r = await lAdd(c1.id, { size: 0 });
  const rBig = await lAdd(c1.id, { size: CLAY_ADD_SIZE_MAX + 1 });
  const rNone = await lAdd(randomUUID());
  check("a size not from 1 to 1,000,000 (400); a count that isn't there (404)",
    r.code === "size" && r.status === 400 && rBig.code === "size" && rNone.code === "not_found" && rNone.status === 404 && rNone.error === "That Clay count is not there.",
    JSON.stringify([r, rBig, rNone]));
  r = await lAdd(c1.id, { worker: eWorker({ capabilities: ["company_runs", "pipeline_v2", "clay_search", "clay_count"] }) });
  const rOff = await lAdd(c1.id, { worker: lWorker({ online: false }) });
  check("a worker that doesn't add (worker_add), or is off: refused in words",
    r.code === "worker_add" && r.error === "The worker that is running can't add counted Clay records yet, so nothing was added. Deploy the latest worker first." &&
      rOff.code === "worker_offline" && rOff.error === "Adds can't start yet: the service that runs them is off, so nothing was added.", JSON.stringify([r, rOff]));
  r = await lAdd(c1.id, { disk: kDisk(499, 1) });
  const rUnknown = await lAdd(c1.id, { disk: async () => ({ bytes: null, walBytes: null }) });
  check("the database at the disk line (500 GiB here): refused in an add's words; its size unread: refused too",
    r.code === "disk_line" && r.error === "Not added: the database is nearly full (500.0 GiB with its WAL, at or over the 500 GiB line). Each record added becomes a row and then its enrichment, so adding waits until room is made." &&
      rUnknown.code === "disk_unknown", JSON.stringify([r, rUnknown]));
  await lSwitches({ extra: { count: { enabled: false, tags: L_ALL, ...K_COUNT } } });
  r = await lAdd(c1.id);
  await lSwitches({ clay: false });
  const rClay = await lAdd(c1.id);
  await lSwitches();
  check("the counts' own switch off, or the Clay searches off: refused in words, nothing added",
    r.code === "count_off" && r.error === "Clay counts are off, so nothing was added. An admin can switch them on in the settings." &&
      rClay.code === "clay_off" && rClay.error === "Clay searches are off, so nothing was added. An admin can switch them on in the settings.", JSON.stringify([r, rClay]));
  const going = await inTx(pool, (c) => startClayCount(c, { tag: L_TAGS.routes, kind: "companies", mode: "live", createdBy: null, worker: lWorker(), disk: kDisk(1) }));
  r = await lAdd(going.run.id);
  check("a count still going: refused (going), in words", r.code === "going" && r.error === "This Find Companies from LinkedIn (Clay) count is still going, so nothing was added. Add what it counted once it stops.",
    JSON.stringify(r));
  // A lead run's pull (client-runs/pull.mjs planPull, read only; the default split, so Clay's Find Companies has a share):
  // its Clay stage waits on a pull or a count of the kind (they share the slot), never on an add.
  const pullWorker = { ...(await lWorker()()), aiark: { key: false, demo: false } };
  const planOf = (tag) => inTx(pool, (c) => planPull(c, { tag, size: 500, mode: "live", worker: pullWorker, runs: clientRunsFrom({}) }));
  const besideCount = (await planOf(L_TAGS.routes)).stages.clay_companies;
  check("a lead run's Clay Find Companies stage while a count of the kind is going: it waits (pull_active), in words",
    besideCount.will === "wait" && besideCount.code === "pull_active" &&
      besideCount.reason === `Waits: ${L_TAGS.routes} already has a Clay Find Companies pull going; this stage starts when it ends.`, JSON.stringify(besideCount));
  await inTx(pool, (c) => cancelClayRun(c, { id: going.run.id }));
  check("... none of them wrote anything", (await runsOf(S1)) === before);
  const t1 = await inTx(pool, (c) => ensurePipelineTables(c, S1));
  const sourcesBefore = (await one(`SELECT count(*)::int AS n FROM enrich_sources WHERE table_id = $1`, [t1.companies])).n;
  const started = await lAdd(c1.id);
  const a1 = started.run;
  check("the add: purpose add, queued, Add all (its size what was left at its Start, 30, never the most an add may take), its count's filters without the count's own numbers, no query, its count's workspace, a delivery in the Companies table",
    started.left === 30 && a1?.purpose === "add" && a1.status === "queued" && a1.size_requested === 30 && same(a1.filters.add, { count_id: c1.id, all: true, left: 30 }) &&
      a1.filters.count === undefined && a1.filters.version === c1.filters.version && same(a1.filters.keywords, c1.filters.keywords) && same(a1.queries, []) &&
      a1.workspace_id === c1.workspace_id && a1.table_id === t1.companies && a1.source_id !== null && a1.company_source_id === null &&
      (await one(`SELECT count(*)::int AS n FROM enrich_sources WHERE table_id = $1`, [t1.companies])).n === sourcesBefore + 1 &&
      (await one(`SELECT kind, label FROM enrich_sources WHERE id = $1`, [a1.source_id]))?.label === "Find Companies from LinkedIn (Clay)", JSON.stringify(a1).slice(0, 600));
  r = await lAdd(c1.id);
  check("one open add a client and kind: a second refused (add_active), in words", r.code === "add_active" &&
    r.error === `${S1} already has a Find Companies from LinkedIn (Clay) add going, so nothing was added. Stop it or let it finish first.`, JSON.stringify(r));
  const besideAdd = (await planOf(S1)).stages.clay_companies;
  check("an add holds no lead run back: its Clay Find Companies stage runs beside the open add (its own slot)",
    besideAdd.will === "run" && besideAdd.code === null && besideAdd.reason === null, JSON.stringify(besideAdd));
  const pullBeside = await eStart(S1);
  check("an add holds no pull back: a pull starts beside it (its own slot)", Boolean(pullBeside.run) && pullBeside.run.purpose === "pull", JSON.stringify(pullBeside).slice(0, 300));
  await inTx(pool, (c) => cancelClayRun(c, { id: pullBeside.run.id }));

  section("L2. Stop adding: nothing taken, the delivery's counts, everything left counted; an add is never continued");
  const stoppedAdd = await inTx(pool, (c) => cancelClayRun(c, { id: a1.id }));
  const aStopped = await eRun(a1.id);
  const cont = await kContinue(a1.id);
  check("a cancel stops it at once (purpose add, 0 taken), the delivery received nothing, its count's 30 still in the list; Continue refused (not_continued)",
    stoppedAdd?.purpose === "add" && stoppedAdd.taken === 0 && aStopped.status === "cancelled" && (await lLeft(c1)) === 30 &&
      (await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [a1.source_id]))?.received === 0 &&
      cont.code === "not_continued" && cont.error === "An add is not continued: Add from its count again, and it takes what is left in the count's list.", JSON.stringify([stoppedAdd, cont]));
  check("a cancelled add is never claimed again", (await kSlice(a1.id, noClay)) === null || (await eRun(a1.id)).status === "cancelled");
  // Stop adding landing mid-slice: the disk hook runs after the claim and before the list is read, so the cancel reaches
  // the slice's write as one from the card would.
  const a1b = (await lAdd(c1.id)).run;
  await kSlice(a1b.id, noClay, { disk: async () => { await inTx(pool, (c) => cancelClayRun(c, { id: a1b.id })); return { bytes: GIB, walBytes: 0 }; } });
  const mid = await eRun(a1b.id);
  check("Stop adding landing mid-slice (after the claim, before the write): no row, nothing taken off the list, no counter, stop code cancelled, the delivery received nothing",
    mid.status === "cancelled" && mid.progress.stop_code === "cancelled" && mid.written === 0 && mid.already_held === 0 && mid.seen_before === 0 && mid.skipped === 0 &&
      !mid.progress.taken && (await lRowsOf(a1b.source_id)) === 0 && (await lLeft(c1)) === 30 && same(await lDelivery(a1b.source_id), { received: 0, created: 0 }),
    JSON.stringify(lBrief(mid)));
  // The room a slice takes, then Stop adding after some were taken: 1,990 rows still to work leave room for 10; the
  // eleventh record reached the table after the count.
  await pRow(t1.companies, "aiark:cltest-l-held-9411", { company: "Held L Co", domain: "co9411.cltest.example", client_tag: S1 });
  await lFill(t1.companies, 1990);
  const a1c = (await lAdd(c1.id)).run;
  await kSlice(a1c.id, noClay);
  let part = await eRun(a1c.id);
  check("1,990 rows still to work: a slice takes exactly the 10 the room leaves, writes them and lets go, still running, 20 left",
    part.status === "running" && part.progress.taken === 10 && part.progress.pages === 1 && part.written === 10 && !part.progress.waiting && (await lLeft(c1)) === 20,
    JSON.stringify(lBrief(part)));
  await kSlice(a1c.id, noClay);
  part = await eRun(a1c.id);
  check("... then its table has 2,000 rows still to work: the next waits (code rows), nothing more taken, in words",
    part.status === "running" && part.progress.waiting?.code === "rows" && part.progress.taken === 10 && part.written === 10 && (await lLeft(c1)) === 20 &&
      part.progress.waiting.why === `Adding waits while ${S1}'s Companies table has 2,000 or more rows still to work (2,000 now). Nothing is lost.`, JSON.stringify(lBrief(part)));
  await pool.query(`DELETE FROM enrich_rows WHERE id = (SELECT id FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, 'cltest-l-fill-') LIMIT 1)`, [t1.companies]);
  await kSlice(a1c.id, noClay);
  part = await eRun(a1c.id);
  check("... one row worked leaves room for 1: the next takes it (the eleventh, already in the table now: no row), its wait cleared, 19 left",
    part.status === "running" && part.progress.taken === 11 && part.written === 10 && part.already_held === 1 && !part.progress.waiting && (await lLeft(c1)) === 19,
    JSON.stringify(lBrief(part)));
  const stopAfter = await inTx(pool, (c) => cancelClayRun(c, { id: a1c.id }));
  check("Stop adding after 11 were taken: the delivery received what it took (11) and created what it wrote (10); its rows stay; the 19 left stay counted",
    stopAfter?.purpose === "add" && stopAfter.taken === 11 && (await eRun(a1c.id)).status === "cancelled" && same(await lDelivery(a1c.source_id), { received: 11, created: 10 }) &&
      (await lRowsOf(a1c.source_id)) === 10 && (await lLeft(c1)) === 19, JSON.stringify(stopAfter));
  await lUnfill(t1.companies);

  section("L3. Add all: a slice whose claim was taken over before its write writes nothing; then one slice writes every record left as queued rows, no Clay call and no registry write; one that reached the table after the count is held; done, in words");
  const A = L_TAGS.all;
  const cA = await lCount(A, [kCompanies(9501, 25), kCompanies(9526, 5)]);
  const tA = await inTx(pool, (c) => ensurePipelineTables(c, A));
  await pRow(tA.companies, "aiark:cltest-l-late", { company: "Late L Co", domain: "co9503.cltest.example", client_tag: A });
  const regBefore = await one(`SELECT count(*)::int AS n, sum(seen_count)::int AS seen FROM clay_records WHERE clay_id = ANY($1::text[])`,
    [Array.from({ length: 30 }, (_, i) => String(880_000_000 + 9501 + i))]);
  const aA = (await lAdd(cA.id)).run;
  // Its claim moved before the write (the disk hook runs after the claim): as when another worker takes the add over
  // after the 10-minute lease (a new claim), or takes it and lets it go (no claim).
  const claimTo = (token) => ({
    disk: async () => {
      await pool.query(`UPDATE clay_runs SET claim_token = $2 WHERE id = $1`, [aA.id, token]);
      return { bytes: GIB, walBytes: 0 };
    },
  });
  const untouched = async () => {
    const r0 = await eRun(aA.id);
    return r0.status === "running" && r0.written === 0 && r0.already_held === 0 && r0.seen_before === 0 && r0.skipped === 0 && !r0.progress.taken && !r0.progress.last_page &&
      (await lRowsOf(aA.source_id)) === 0 && (await lLeft(cA)) === 30;
  };
  const lostSaid = (from) => eLogs.slice(from).some((m) => m.includes(`add ${aA.id.slice(0, 8)}: claim lost mid-slice`));
  let logsFrom = eLogs.length;
  await kSlice(aA.id, noClay, claimTo(randomUUID()));
  check("a slice whose claim another worker took over before its write: no row, nothing taken off the list, no counter or cursor, and the slice says it lost its claim",
    (await untouched()) && lostSaid(logsFrom), JSON.stringify(lBrief(await eRun(aA.id))));
  await pool.query(`UPDATE clay_runs SET claim_token = NULL, claimed_at = NULL WHERE id = $1`, [aA.id]);
  logsFrom = eLogs.length;
  await kSlice(aA.id, noClay, claimTo(null));
  check("... and one whose claim was taken and let go meanwhile (no claim at all): nothing either", (await untouched()) && lostSaid(logsFrom),
    JSON.stringify(lBrief(await eRun(aA.id))));
  const aEnd = await kDrive(aA.id, noClay);
  check("done: 30 taken in one slice, 29 written, 1 already in the table now (nothing counted twice after the slices that lost their claim); nothing read from Clay (fetched 0); its words",
    aEnd.status === "done" && aEnd.progress.stop_code === "done" && aEnd.progress.taken === 30 && aEnd.progress.pages === 1 && aEnd.written === 29 && aEnd.already_held === 1 && aEnd.fetched === 0 &&
      aEnd.stop_reason === "Every record left in the count's list was taken (30): 29 added, 1 already in the client's tables now (they reached them after the count).",
    JSON.stringify(lBrief(aEnd)));
  const aRows = await all(`SELECT row_key, run_status FROM enrich_rows WHERE source_id = $1`, [aA.source_id]);
  const aRec = await kRecords(A);
  const recA = (n) => aRec.get(String(880_000_000 + n));
  check("its rows: clay:<id>, queued, in its delivery (received 30, created 29); each record left the list: written with its row, or held; its times seen kept; the registry untouched",
    aRows.length === 29 && aRows.every((x) => /^clay:88000\d+$/.test(x.row_key) && x.run_status === "queued") &&
      same(await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [aA.source_id]), { received: 30, created: 29 }) &&
      recA(9501)?.outcome === "written" && recA(9501).row_id !== null && recA(9501).last_run_id === aA.id && recA(9501).seen_count === 1 &&
      recA(9503)?.outcome === "already_held" && recA(9503).row_id === null && recA(9503).last_run_id === aA.id && (await lLeft(cA)) === 0 &&
      same(await one(`SELECT count(*)::int AS n, sum(seen_count)::int AS seen FROM clay_records WHERE clay_id = ANY($1::text[])`,
        [Array.from({ length: 30 }, (_, i) => String(880_000_000 + 9501 + i))]), regBefore), JSON.stringify({ rows: aRows.length, r1: recA(9501), r3: recA(9503) }).slice(0, 600));
  const rowsCell = await one(`SELECT c.value #>> '{}' AS run FROM enrich_cells c JOIN enrich_rows r ON r.id = c.row_id WHERE r.source_id = $1 AND c.column_key = 'clay_run' LIMIT 1`, [aA.source_id]);
  check("each row's Clay run is the add, whose filters keep the count's keyword union (the rule check reads it)", rowsCell?.run === aA.id && same(aA.filters.keywords, cA.filters.keywords),
    JSON.stringify(rowsCell));
  r = await lAdd(cA.id);
  check("nothing left in the count's list: refused (nothing_left), in words",
    r.code === "nothing_left" && r.error === "Nothing is left in this count's list, so nothing was added: every record it counted has a row now (added, or taken by a pull since).", JSON.stringify(r));

  section("L4. Add N, then Add all: N taken (the rest stays counted, in words), then the rest");
  const SM = L_TAGS.some;
  const cS = await lCount(SM, [kCompanies(9601, 25), kCompanies(9626, 5)]);
  const s10 = await lAdd(cS.id, { size: 10 });
  const sEnd = await kDrive(s10.run.id, noClay);
  check("Add 10: size 10, 10 taken and written, stop code size, the rest stays counted (20 left)",
    s10.run.size_requested === 10 && same(s10.run.filters.add, { count_id: cS.id, all: false, left: 30 }) && sEnd.status === "done" && sEnd.progress.stop_code === "size" &&
      sEnd.written === 10 && sEnd.stop_reason === "10 taken from the count's list, as asked: 10 added. The rest stays counted, and Add takes it later." && (await lLeft(cS)) === 20,
    JSON.stringify(lBrief(sEnd)));
  const s99 = await lAdd(cS.id, { size: 99 });
  const s99End = await kDrive(s99.run.id, noClay);
  check("Add 99 with 20 left: its size is what is left (20), and it ends done (the list is empty)",
    s99.run.size_requested === 20 && s99End.progress.stop_code === "done" && s99End.written === 20 && (await lLeft(cS)) === 0 &&
      s99End.stop_reason === "Every record left in the count's list was taken (20): 20 added.", JSON.stringify(lBrief(s99End)));
  const added = await inTx(pool, (c) => clayAddsFor(c, { tag: SM, kind: "companies", countId: cS.id, limit: 5 }));
  check("the count card's reads: the count's adds, newest first, by id; its rows through their first steps (none yet: all queued)",
    added.length === 2 && added[0].id === s99.run.id && added[1].id === s10.run.id && same(added[0].add, { count_id: cS.id, all: false, left: 20 }) &&
      (await inTx(pool, (c) => clayAddById(c, s10.run.id)))?.id === s10.run.id && (await inTx(pool, (c) => clayAddById(c, cS.id))) === null &&
      (await inTx(pool, (c) => clayAddWorked(c, s10.run.source_id))) === 0 && (await inTx(pool, (c) => clayAddWorked(c, null))) === null);

  section("L5. The waits: its table has 2,000 rows still to work (it waits, nothing taken, in words); a failing slice after it (the wait dropped); the disk line and its size unread (it waits); counts switched off (it reads on); a pipeline switched off (it stops); then it adds");
  const W = L_TAGS.waits;
  const cW = await lCount(W, [kCompanies(9701, 12)]);
  const tW = await inTx(pool, (c) => ensurePipelineTables(c, W));
  await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) SELECT $1, 'cltest-l-open-' || g, '', 'queued' FROM generate_series(1, 2000) g`, [tW.companies]);
  const aW = (await lAdd(cW.id)).run;
  await kSlice(aW.id, noClay);
  let w = await eRun(aW.id);
  check("2,000 rows still to work in its table: it waits (code rows, in words), nothing taken, and looks again in about a minute",
    w.status === "running" && w.progress.waiting?.code === "rows" && w.written === 0 && !w.progress.taken &&
      w.progress.waiting.why === `Adding waits while ${W}'s Companies table has 2,000 or more rows still to work (2,000 now). Nothing is lost.` &&
      (await one(`SELECT next_try_at > now() + interval '50 seconds' AS later FROM clay_runs WHERE id = $1`, [aW.id])).later === true && (await lLeft(cW)) === 12,
    JSON.stringify(lBrief(w)));
  // A slice that fails after that wait (here its disk reader throws; in the worker, mostly the database): the card reads
  // the failure, not the old wait (sheet.ts addWaitWords puts a wait first).
  await kSlice(aW.id, noClay, { disk: () => { throw new Error("made-up slice failure"); } });
  w = await eRun(aW.id);
  check("a slice that fails after a wait: its wait dropped and its failure kept (try 1 of 6, backed off about 30 s), so the card shows the failure; nothing taken",
    w.status === "running" && w.progress.waiting === undefined && w.attempts === 1 && w.last_error === "made-up slice failure" && w.written === 0 && !w.progress.taken &&
      (await one(`SELECT next_try_at > now() + interval '20 seconds' AS later FROM clay_runs WHERE id = $1`, [aW.id])).later === true && (await lLeft(cW)) === 12,
    JSON.stringify(lBrief(w)));
  await pool.query(`DELETE FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, 'cltest-l-open-')`, [tW.companies]);
  await kSlice(aW.id, noClay, { disk: kDisk(600) });
  w = await eRun(aW.id);
  const diskSince = w.progress.waiting?.since;
  check("the database at its disk line: it waits (code disk, in words), nothing taken",
    w.progress.waiting?.code === "disk" && w.written === 0 &&
      w.progress.waiting.why === "Adding is paused because the database is nearly full (600.0 GiB with its WAL, at or over the 500 GiB line). It carries on once room is made. Nothing is lost.",
    JSON.stringify(lBrief(w)));
  await kSlice(aW.id, noClay, { disk: async () => { throw new Error("no size here"); } });
  w = await eRun(aW.id);
  check("its size unread: it waits too, the same wait kept since it began",
    w.progress.waiting?.code === "disk" && /could not be read/.test(w.progress.waiting.why) && w.progress.waiting.since === diskSince && w.written === 0, JSON.stringify(lBrief(w)));
  await lSwitches({ extra: { count: { enabled: false, tags: L_ALL, ...K_COUNT } } });
  await kSlice(aW.id, noClay, { disk: kDisk(600) });
  w = await eRun(aW.id);
  check("counts switched off: an add going reads on, as a count going does (the counts' own switch gates a Start; the pipelines' or the Clay searches' switch, or Stop adding, stops one going): here still waiting at the disk line",
    w.status === "running" && w.progress.waiting?.code === "disk" && w.progress.waiting.since === diskSince && !w.progress.stop_code && (await lLeft(cW)) === 12,
    JSON.stringify(lBrief(w)));
  await lSwitches({ pulls: false });
  await kSlice(aW.id, noClay);
  w = await eRun(aW.id);
  check("company pulls switched off: it stops (code switch), in words, its wait cleared, the rest still counted",
    w.status === "stopped" && w.progress.stop_code === "switch" && w.progress.waiting === undefined &&
      w.stop_reason === "Stopped: Company pulls are off, so nothing was added after that. An admin can switch them on in the settings." && (await lLeft(cW)) === 12, JSON.stringify(lBrief(w)));
  await lSwitches();
  const aW2 = (await lAdd(cW.id)).run;
  const w2 = await kDrive(aW2.id, noClay);
  check("Add again: it takes what is left and writes it", w2.status === "done" && w2.written === 12 && (await lLeft(cW)) === 0, JSON.stringify(lBrief(w2)));

  section("L6. A people add: held People rows with their company rows built free from their jobs (a second delivery), the room at a company weighed again now; no registry write and its records' times seen kept");
  const P = L_TAGS.people;
  const cP = await lCount(P, [[fakePerson(6101, { co: 6101 }), fakePerson(6102, { co: 6101 }), fakePerson(6103, { co: 6102 }), fakePerson(6104, { co: 6103 })]], "people");
  check("a people count to add from: 4 counted", cP.status === "done" && cP.progress.counted === 4 && (await lLeft(cP)) === 4, JSON.stringify(kBrief(cP)));
  const tP = await inTx(pool, (c) => ensurePipelineTables(c, P));
  const co6103 = await pRow(tP.companies, "aiark:cltest-l-co6103", { company: "Made-up People Co 6103", domain: "pco6103.cltest.example", client_tag: P });
  for (const i of [1, 2]) {
    await pRow(tP.people, `aiark:cltest-l-p6103-${i}`, {
      find_people_from_linkedin_company_url: { name: `Held L Person ${i}`, url: `https://www.linkedin.example/in/cltest-l-${i}/` }, company_row: String(co6103), client_tag: P, found_by: "aiark",
    }, { status: "held" });
  }
  // What the registry and the client's records say of the four, before the add: an add is no sighting.
  const pIds = [6101, 6102, 6103, 6104].map((i) => String(770_000_000 + i));
  const pSeen = async () => ({
    registry: await one(`SELECT count(*)::int AS n, sum(seen_count)::int AS seen, max(last_seen_at) AS last FROM clay_records WHERE kind = 'people' AND demo = false AND clay_id = ANY($1::text[])`, [pIds]),
    client: await all(`SELECT clay_id, seen_count, last_seen_at FROM clay_client_records WHERE client_tag = $1 AND kind = 'people' AND clay_id = ANY($2::text[]) ORDER BY clay_id`, [P, pIds]),
  });
  const pSeenBefore = await pSeen();
  const aP = (await lAdd(cP.id)).run;
  const pEnd = await kDrive(aP.id, noClay);
  const pSeenAfter = await pSeen();
  check("no registry write, and each record's times seen and when last seen kept (the registry's and the client's), as a companies add keeps them",
    pSeenBefore.registry.n === 4 && pSeenBefore.client.length === 4 && same(pSeenAfter, pSeenBefore), JSON.stringify({ pSeenBefore, pSeenAfter }).slice(0, 700));
  const pRows = await all(`SELECT r.run_status, c.value #>> '{}' AS company_row FROM enrich_rows r LEFT JOIN enrich_cells c ON c.row_id = r.id AND c.column_key = 'company_row' WHERE r.source_id = $1`, [aP.source_id]);
  const coRows = await all(`SELECT row_key, run_status FROM enrich_rows WHERE source_id = $1`, [aP.company_source_id]);
  check("done: 3 written held, each under a company row; 1 past the room now (2 already at its company); 2 company rows built in the second delivery; its words",
    pEnd.status === "done" && pEnd.written === 3 && pEnd.over_room === 1 && pEnd.progress.companies_made === 2 && pRows.length === 3 &&
      pRows.every((x) => x.run_status === "held" && x.company_row) && coRows.length === 2 && coRows.every((x) => x.row_key.startsWith("clay-co:")) &&
      same(await one(`SELECT received, created FROM enrich_sources WHERE id = $1`, [aP.company_source_id]), { received: 2, created: 2 }) &&
      pEnd.stop_reason === "Every record left in the count's list was taken (4): 3 added, 1 past the people a company holds now. 2 company rows were built for them." &&
      (await lLeft(cP)) === 0, JSON.stringify({ e: lBrief(pEnd), pRows, coRows }));

  section("L7. The routes: Add (POST /api/clay/search/add) and Stop adding (the cancel route); roles, refusals in words; the count card's add in the setup and the poll");
  const RL3 = loader();
  const addRoute = await RL3.route("clay/search/add");
  const setupRoute = await RL3.route("clay/search/setup");
  const runsRoute = await RL3.route("clay/search/runs");
  const cancelRoute = await RL3.route("clay/search/runs/cancel");
  const { T: LT, call: lcall } = RL3;
  const RTAG = L_TAGS.routes;
  const cR = await lCount(RTAG, [kCompanies(9801, 8)]);
  const beat = (caps) => ({ id: "routes-test", online: true, seconds_ago: 2, info: { capabilities: caps, clay: { key: true, demo: false, workspace: { id: E_WS, name: "Made-up workspace" } } } });
  LT.worker = beat(["company_runs", "pipeline_v2", "clay_search", "clay_count", "clay_add"]);
  LT.role = "viewer";
  check("a viewer can't add (403); no session: 401",
    (await lcall(addRoute.POST, { body: { id: cR.id } })).status === 403 && (LT.role = null, (await lcall(addRoute.POST, { body: { id: cR.id } })).status === 401));
  LT.role = "manager";
  let rs = await lcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  check("the setup's count card: its add part (why none, 8 left in the newest count's list, no add yet, Add 1,000 offered)",
    rs.status === 200 && rs.body.count?.latest?.id === cR.id && same(rs.body.count.add, { why: null, disk: null, left: 8, latest: null, some: 1000 }), JSON.stringify(rs.body.count?.add));
  check("bad bodies: an id that isn't one, a size that isn't all or a whole number (400)",
    (await lcall(addRoute.POST, { body: { id: "x" } })).status === 400 && (await lcall(addRoute.POST, { body: { id: cR.id, size: 0 } })).status === 400 &&
      (await lcall(addRoute.POST, { body: { id: cR.id, size: "some" } })).status === 400 && (await lcall(addRoute.POST, { body: { id: cR.id, size: 2.5 } })).status === 400);
  LT.worker = beat(["company_runs", "pipeline_v2", "clay_search", "clay_count"]);
  rs = await lcall(addRoute.POST, { body: { id: cR.id, size: "all" } });
  const rsSetup = await lcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  check("a worker that doesn't add: 409 worker_add in words, and the setup says why before a click",
    rs.status === 409 && rs.body.code === "worker_add" && rsSetup.body.count?.add?.why === "The worker that is running can't add counted Clay records yet. Deploy the latest worker first.",
    JSON.stringify([rs.body, rsSetup.body.count?.add?.why]));
  LT.worker = beat(["company_runs", "pipeline_v2", "clay_search", "clay_count", "clay_add"]);
  rs = await lcall(addRoute.POST, { body: { id: cR.id, size: "all" } });
  const ad = rs.body.add;
  check("Add all: 201, the add as the card shows it (queued, Add all, 8 left, its count, nothing taken yet)",
    rs.status === 201 && ad?.status === "queued" && ad.all === true && ad.left === 8 && ad.card.count_id === cR.id && ad.card.taken === 0 && ad.kind === "companies",
    JSON.stringify(rs.body).slice(0, 500));
  const poll = await lcall(runsRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  check("the poll lists the newest add", poll.status === 200 && poll.body.add?.id === ad.id && poll.body.add.status === "queued", JSON.stringify(poll.body.add));
  rs = await lcall(cancelRoute.POST, { body: { id: ad.id } });
  const again = await lcall(cancelRoute.POST, { body: { id: ad.id } });
  check("Stop adding through the cancel route: 200; again: 409 in words", rs.status === 200 && rs.body.cancelled === true && again.status === 409 &&
    again.body.error === "That Clay pull, count or add is not queued or running", JSON.stringify([rs.body, again.body]));
  rs = await lcall(setupRoute.GET, { query: { tag: RTAG, kind: "companies" } });
  check("... the setup: the add stopped, the 8 still left to add", rs.body.count?.add?.latest?.id === ad.id && rs.body.count.add.latest.status === "cancelled" && rs.body.count.add.left === 8,
    JSON.stringify(rs.body.count?.add));
  LT.worker = null;
  LT.role = null;

  section("L8. Add all takes what was left at its Start: what its count lists later (Keep counting) waits for the next Add, in Add all's words; an add whose list empties while it waits (a later count took the rest) ends done at its next look, at the disk line or with no room");
  const LT8 = L_TAGS.later;
  await kUnknown();
  const c8 = (await inTx(pool, (c) => startClayCount(c, { tag: LT8, kind: "companies", mode: "live", createdBy: null, worker: lWorker(), disk: kDisk(1) }))).run;
  // Its one search reads at most 50 before it asks (as in K4), so it stops at its check-in with Clay having more.
  await pool.query(`UPDATE clay_runs SET filters = jsonb_set(filters, '{count,search_max}', '50') WHERE id = $1`, [c8.id]);
  const rig8 = kRig({ searches: [[kCompanies(12001, 25), kCompanies(12026, 25), kCompanies(12051, 40), kCompanies(12091, 40), kCompanies(12131, 40)]] });
  let k8 = await kDrive(c8.id, rig8.clientFor);
  check("a count stopped at its check-in: 50 counted, all in its list", k8.status === "stopped" && k8.progress.stop_code === "check_in" && k8.progress.counted === 50 &&
    (await lLeft(k8)) === 50, JSON.stringify(kBrief(k8)));
  const all8 = await lAdd(c8.id);
  check("Add all: its size what is left at its Start (50), Add all in its filters (its words say so)",
    all8.run?.size_requested === 50 && all8.left === 50 && same(all8.run.filters.add, { count_id: c8.id, all: true, left: 50 }), JSON.stringify(all8).slice(0, 400));
  const keep8 = await kContinue(c8.id, { keep: true });
  k8 = await kDrive(c8.id, rig8.clientFor);
  check("Keep counting with the add still queued (an add holds no count back): the count reads on to its ceiling, 50 more in its list (100)",
    keep8.run?.id === c8.id && k8.status === "done" && k8.progress.stop_code === "ceiling" && k8.progress.counted === 100 && (await lLeft(k8)) === 100, JSON.stringify(kBrief(k8)));
  const a8 = await kDrive(all8.run.id, noClay);
  const rec8 = await kRecords(LT8);
  check("the add takes the 50 left at its Start (the oldest first) and ends at its size: the 50 its count listed since wait for the next Add, in Add all's words",
    a8.status === "done" && a8.progress.stop_code === "size" && a8.progress.taken === 50 && a8.written === 50 && (await lLeft(k8)) === 50 &&
      rec8.get(String(880_000_000 + 12001))?.outcome === "written" && rec8.get(String(880_000_000 + 12100))?.outcome === "counted" &&
      rec8.get(String(880_000_000 + 12100))?.row_id === null &&
      a8.stop_reason === "50 taken from the count's list, as many as were left when adding started: 50 added. The count has listed more since: they stay counted, and Add takes them later.",
    JSON.stringify(lBrief(a8)));
  const again8 = (await lAdd(c8.id)).run;
  await kSlice(again8.id, noClay, { disk: kDisk(600) });
  let w8 = await eRun(again8.id);
  check("Add all again (its size the 50 left): at the disk line it waits (code disk)",
    again8.size_requested === 50 && w8.status === "running" && w8.progress.waiting?.code === "disk" && (await lLeft(k8)) === 50, JSON.stringify(lBrief(w8)));
  const k8b = await lCount(LT8, [kCompanies(12051, 25), kCompanies(12076, 25)]);
  check("a later count, started beside the add, lists the same 50 again: they are its list now, none is left in the first count's",
    k8b.status === "done" && k8b.progress.counted === 50 && (await lLeft(k8b)) === 50 && (await lLeft(k8)) === 0, JSON.stringify(kBrief(k8b)));
  await kSlice(again8.id, noClay, { disk: kDisk(600) });
  w8 = await eRun(again8.id);
  check("... the add's next look, still at the disk line, ends it done instead of waiting on (nothing left to wait for): its wait cleared, in words, its delivery's counts given",
    w8.status === "done" && w8.progress.stop_code === "done" && w8.progress.waiting === undefined && w8.written === 0 &&
      w8.stop_reason === "Nothing was left in the count's list to add." && same(await lDelivery(again8.source_id), { received: 0, created: 0 }), JSON.stringify(lBrief(w8)));
  const t8 = await inTx(pool, (c) => ensurePipelineTables(c, LT8));
  await lFill(t8.companies, 2000);
  const rows8 = (await lAdd(k8b.id)).run;
  await kSlice(rows8.id, noClay);
  let r8 = await eRun(rows8.id);
  check("Add all from the later count while its table has 2,000 or more rows still to work: it waits (code rows)",
    r8.status === "running" && r8.progress.waiting?.code === "rows" && (await lLeft(k8b)) === 50, JSON.stringify(lBrief(r8)));
  const k8c = await lCount(LT8, [kCompanies(12051, 25), kCompanies(12076, 25)]);
  await kSlice(rows8.id, noClay);
  r8 = await eRun(rows8.id);
  check("... a third count lists them again: the add's next look ends it done instead of waiting for room it no longer needs, and frees its slot",
    (await lLeft(k8c)) === 50 && r8.status === "done" && r8.progress.stop_code === "done" && r8.progress.waiting === undefined &&
      r8.stop_reason === "Nothing was left in the count's list to add." &&
      (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE client_tag = $1 AND purpose = 'add' AND status IN ('queued', 'running')`, [LT8])).n === 0, JSON.stringify(lBrief(r8)));
  await lUnfill(t8.companies);

  section("L9. Add 600 over 610 records: two slices (500, a slice's most; then the 100 left of its size, its own 500 rows to work leaving room for them), then it ends at its size; the 10 left stay counted");
  const SX = L_TAGS.six;
  // The count's own settings raised for this one count (pages of 500, a check-in and a ceiling past 610), then put back.
  await lSwitches({ extra: { count: { enabled: true, tags: L_ALL, ...K_COUNT, check_in: 1000, ceiling: 1000, page_size: 500 } } });
  const c9 = await lCount(SX, [kCompanies(13001, 25), kCompanies(13026, 500), kCompanies(13526, 85)]);
  await lSwitches();
  check("a count of 610 to add from", c9.status === "done" && c9.progress.counted === 610 && (await lLeft(c9)) === 610, JSON.stringify(kBrief(c9)));
  const s600 = (await lAdd(c9.id, { size: 600 })).run;
  await kSlice(s600.id, noClay);
  const x9 = await eRun(s600.id);
  check("Add 600: its first slice takes 500 (a slice's most), writes them and lets go",
    s600.size_requested === 600 && x9.status === "running" && x9.progress.taken === 500 && x9.progress.pages === 1 && x9.written === 500 && (await lLeft(c9)) === 110,
    JSON.stringify(lBrief(x9)));
  const x9End = await kDrive(s600.id, noClay);
  check("... its second takes the 100 left of its size and it ends at its size: 600 taken and written, its delivery 600 and 600, 10 still counted, in words",
    x9End.status === "done" && x9End.progress.stop_code === "size" && x9End.progress.taken === 600 && x9End.progress.pages === 2 && x9End.written === 600 &&
      (await lLeft(c9)) === 10 && x9End.stop_reason === "600 taken from the count's list, as asked: 600 added. The rest stays counted, and Add takes it later." &&
      same(await lDelivery(s600.source_id), { received: 600, created: 600 }), JSON.stringify(lBrief(x9End)));

  section("L10. A people add's room: 2,000 held People rows, or 2,000 rows still to work in its Companies table, and it waits; the room left taken, then it waits again; Stop adding then (each delivery's counts)");
  const PQ = L_TAGS.peopleRoom;
  const cQ = await lCount(PQ, [[fakePerson(6201, { co: 6201 }), fakePerson(6202, { co: 6202 }), fakePerson(6203, { co: 6203 })]], "people");
  check("a people count to add from: 3 counted", cQ.status === "done" && cQ.progress.counted === 3 && (await lLeft(cQ)) === 3, JSON.stringify(kBrief(cQ)));
  const tQ = await inTx(pool, (c) => ensurePipelineTables(c, PQ));
  await lFill(tQ.people, 2000, "held");
  const aQ = (await lAdd(cQ.id)).run;
  await kSlice(aQ.id, noClay);
  let pq = await eRun(aQ.id);
  check("2,000 held People rows (held is still to work: an add's own People rows are held until released): it waits (code rows), in words, nothing taken",
    pq.status === "running" && pq.progress.waiting?.code === "rows" && pq.written === 0 && !pq.progress.taken &&
      pq.progress.waiting.why === `Adding waits while ${PQ}'s People table has 2,000 or more people still to work (2,000 now: held, queued or being worked). Nothing is lost.`,
    JSON.stringify(lBrief(pq)));
  await lUnfill(tQ.people);
  await lFill(tQ.companies, 2000);
  await kSlice(aQ.id, noClay);
  pq = await eRun(aQ.id);
  check("2,000 rows still to work in its Companies table (each person may bring their company's row): it waits too, in words",
    pq.status === "running" && pq.progress.waiting?.code === "rows" && pq.written === 0 &&
      pq.progress.waiting.why === `Adding waits while ${PQ}'s Companies table has 2,000 or more rows still to work (2,000 now): each person added may bring their company's row. Nothing is lost.`,
    JSON.stringify(lBrief(pq)));
  await lUnfill(tQ.companies);
  await lFill(tQ.people, 1999, "held");
  await kSlice(aQ.id, noClay);
  pq = await eRun(aQ.id);
  check("1,999 held People rows leave room for 1: it takes the first person, written held under a company row it built, and lets go (2 left)",
    pq.status === "running" && pq.progress.taken === 1 && pq.written === 1 && pq.progress.companies_made === 1 && pq.progress.waiting === undefined && (await lLeft(cQ)) === 2,
    JSON.stringify(lBrief(pq)));
  await kSlice(aQ.id, noClay);
  pq = await eRun(aQ.id);
  check("... its own held row makes 2,000: the next waits again, nothing more taken", pq.status === "running" && pq.progress.waiting?.code === "rows" && pq.progress.taken === 1,
    JSON.stringify(lBrief(pq)));
  const qStop = await inTx(pool, (c) => cancelClayRun(c, { id: aQ.id }));
  check("Stop adding: the People delivery received what it took (1) and created what it wrote (1), the company delivery the company rows it built (1); 2 still counted",
    qStop?.taken === 1 && qStop.companies_made === 1 && (await eRun(aQ.id)).status === "cancelled" && same(await lDelivery(aQ.source_id), { received: 1, created: 1 }) &&
      same(await lDelivery(aQ.company_source_id), { received: 1, created: 1 }) && (await lLeft(cQ)) === 2, JSON.stringify(qStop));
  await lUnfill(tQ.people);

  check("L. nothing of part L's is left open", (await one(`SELECT count(*)::int AS n FROM clay_runs WHERE starts_with(client_tag, $1) AND status IN ('queued', 'running')`, [`${CL}L`])).n === 0);
}

// ── Run ─────────────────────────────────────────────────────────────────────

const t0 = Date.now();
try {
  const ready = await one(`SELECT to_regclass('public.client_run_steps') IS NOT NULL AND to_regclass('public.enrich_settings') IS NOT NULL AS ok`);
  if (!ready.ok) throw new Error("this database lacks 124 or 156: apply them before 158");
  partA();
  partQ();
  await partB();
  await partM();
  await partC();
  eSaved = await all(`SELECT key, value FROM enrich_settings WHERE key IN ('company_pipeline', 'clay_search', 'people_pipeline')`);
  await eCleanup();
  await partE();
  await partR();
  await partP();
  await partR2();
  await partP10();
  await partP9();
  await partP11();
  await partK();
  await partL();
  await eRestore();
  await partS();
  await partH();
} catch (e) {
  failed++;
  console.log(`  FAIL the run stopped: ${e?.stack ?? e}`);
} finally {
  await eRestore().catch((e) => console.log(`  FAIL putting the switches back: ${e?.message ?? e}`));
  await eCleanup().catch((e) => console.log(`  FAIL removing what parts E and R made: ${e?.message ?? e}`));
  await atCleanup().catch((e) => console.log(`  FAIL removing what part P9 made: ${e?.message ?? e}`));
  await restoreSettings().catch((e) => console.log(`  FAIL putting the settings back: ${e?.message ?? e}`));
  await pool.query(`DELETE FROM clay_quota WHERE workspace_id LIKE 'cltest-%'`).catch(() => {});
  const left = await one(
    `SELECT (SELECT count(*) FROM clay_runs WHERE starts_with(client_tag, $1))::int + (SELECT count(*) FROM clay_client_records WHERE starts_with(client_tag, $1))::int
          + (SELECT count(*) FROM clay_records WHERE clay_id LIKE '88000%' OR clay_id LIKE '77000%')::int + (SELECT count(*) FROM enrich_tables WHERE starts_with(client_tag, $1))::int
          + (SELECT count(*) FROM client_tags WHERE starts_with(tag, $1))::int + (SELECT count(*) FROM enrich_originals WHERE starts_with(variant, lower($1)))::int AS n`,
    ["CLTEST_"]
  ).catch(() => ({ n: -1 }));
  check("Z. no made-up client, table, Clay pull, record or variant is left", left?.n === 0, JSON.stringify(left));
  const atLeft = await one(
    `SELECT (SELECT count(*) FROM clay_company_asks WHERE starts_with(client_tag, $1))::int + (SELECT count(*) FROM client_runs WHERE starts_with(client_tag, $1))::int
          + (SELECT count(*) FROM aiark_people_runs WHERE starts_with(client_tag, $1))::int AS n`,
    ["CLTEST_"]
  ).catch(() => ({ n: -1 }));
  check("Z. no made-up asks row, client run or AI Ark people run (part P9's) is left", atLeft?.n === 0, JSON.stringify(atLeft));
  check("Z. the switches parts E and R changed are back as they were",
    eSaved !== null && same(await all(`SELECT key, value FROM enrich_settings WHERE key IN ('company_pipeline', 'clay_search', 'people_pipeline') ORDER BY key`), [...eSaved].sort((a, b) => a.key.localeCompare(b.key))));
  check("Z. the engine's log lines hold no key", eLogs.length > 0 && !eLogs.some((l) => l.includes(KEY)), String(eLogs.length));
  const back = savedRows ? await all(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [savedRows.map((r) => r.key)]) : [];
  check("Z. every settings row the route reads is back as it was", savedRows !== null && savedRows.every((r) => same(back.find((b) => b.key === r.key)?.value, r.value)));
  check("Z. no made-up clay_quota row is left", (await one(`SELECT count(*)::int AS n FROM clay_quota WHERE workspace_id LIKE 'cltest-%'`).catch(() => ({ n: -1 })))?.n === 0);
  check("Z. nothing reached a network: no address but Clay's was asked, and each Clay request was refused here", net.other === 0 && net.dns === 0 && net.clay.length === 2,
    JSON.stringify({ other: net.other, dns: net.dns, clay: net.clay.length }));
  check("Z. the made-up key is in no console line", lines.length > 50 && !lines.some((l) => l.includes(KEY)), String(lines.length));
  await pool.end();
  for (const p of globalThis.__crPools ?? []) await p.end().catch(() => {});
}
console.log(`\n${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
process.exit(failed ? 1 : 0);
