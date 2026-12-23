#!/usr/bin/env node
// End-to-end checks for the pipeline's templates on the made-up originals
// (design 8.2): company rows, their General rows and People rows,
// worked as the enrichment worker works them, with OpenAI, Reoon, Google's
// DNS, the email finders, Enrichley and the websites answering from stubs.
// LOCAL DATABASE ONLY: made-up clients (tags starting PVTEST_), their tables,
// a few made-up leads and never-contact rows, removed at the end.
//
//   node --env-file=.env.local scripts/test-pipeline-v2.mjs
//
// Stop the enrichment worker first. No paid key is read from the environment;
// the keys here are made up, and fetch refuses every address but the stubs'.
//
//   C. company rows end to end: filters, the database first, the website, the
//      first general email, the email searches, inbox rows, strict rules, caps
//      and the sweep, the people side, a second pass, ai_web's requests, quirks;
//      a Find Companies from LinkedIn (Clay) row (migration 158): its pull's
//      excluded keywords caught through clay_run, its head office judged alone
//   L. a Find People from LinkedIn (Clay) row (migration 158): P#1 from Clay's
//      record (Current Employer never runs with it filled), the database check
//      before any finder (the row's own domain while its company row is not
//      worked), the finders for a new person, the spend gate (outside the area,
//      the pull's keyword) and the company row built from the job; L2, run 2's
//      rows ("at its companies", written as the Clay engine writes them): a
//      person living outside the client's cities, at a company whose office is
//      inside, is Inside by the office (D13); the database check comes before
//      the finders, and one already a lead gets no finder call; one living in
//      another country is Outside
//      C8b, run 2 ("at its companies", migration 161's asks rows) as a
//      people source: peopleAtCompanyValue's combinations pinned; an AI Ark
//      row's C#41 and C#56 wait while nobody has looked, while run 2 asks
//      and while an AI Ark people run still looks, a demo ask never counts,
//      and they run once run 2 has settled it; AI searches off, nothing runs
//   D. projections and listing
//   E. the email finders and Enrichley, by their keys
//   F. personalisation, switched off and on
//   G. text Postgres refuses inside jsonb (a NUL, a lone half of a surrogate pair) made safe
//      before a row's cells (a formula's objects too), run records and shared answers are saved
//   C12. duplicate rows (C6, migration 164) under the street rule (option B: rows at two or more different streets
//      are different companies): the "Duplicate of" step switched off and on, the claim (a row at the same street a
//      duplicate, at another street a company of its own; two rows at once; a row with no street and a street row
//      at once, 20 times, one own row; the no-name and no-place forms, rule 4 marked under the street's record or
//      under K), the engine's gate (no paid call, saved answers kept, forcing never passes, it fails closed: a
//      refused claim, a column with no street input, a base's lock held over 5 s; the column first, no column no
//      gate), the takeovers and re-queues whatever the order (own row stops passing, moves, is deleted, is parked
//      in error; a new own row that fails too, with neither row queued again; a running or held duplicate), a
//      reviewer's split (named by the base, found under its street records), the listing (a duplicate is never
//      listed; its own row is); contacts follow the company's own row (build stage 10: a duplicate's contacts
//      listed and promoted under its own row, back once it is no longer one, never deleted with an own row deleted
//      in the Clay section); C12k-C12m the street rule's own cases (adoption, K added for the street's own row, a
//      second street splitting the company with no street off, one street again merging it back, a yield, a row
//      unsure while K's holder is worked, checked again through recheck_at and the sweep); C12n-C12r the 2026-12-19
//      review's: a rule-4 row's passing mark under a street's record never keeps that street live (C12n2, NF1: in its
//      first pass, parked after a failed office step, or once it gets a place, the worker keeping its office cell and its
//      mark in step; a placed row's mark kept when its office step fails); a claim that changed
//      nothing queues no other duplicate while its own row is worked (a new duplicate's fresh mark counted); the sweep's
//      base look moving on through the bases on a client of its own (PVTEST_F), a failed look stopping none of the
//      other repairs; C12p2-C12p3 the look's window (2026-12-22, PVTEST_G: moving on by its window when few match and
//      by its limit when many do, a cycle finding what the look before the window found on every C12 client, each
//      statement of the sweep in a transaction of its own whose SET LOCAL statement_timeout the server keeps, the
//      requeue and then the rechecks' clear in one; a base read, a requeue or a clear the server stops queueing nothing,
//      clearing no recheck and keeping where the next look starts, the next sweep finding the same rows; a queued row's
//      recheck, the only write, cleared alone; a recheck set after the sweep read the mark kept for the next sweep; two
//      marks read with different rechecks in one clear, each compared with its own: both cleared, and one set again after
//      the read by a claim whose transaction began before it, its recheck older than the one read, kept alone); a
//      failed nudge undoing the claim, the retry nudging; a marked duplicate moved to another street of
//      its town; C12s-C12z the website refinement (streets whose rows share a website of their own are one company: a
//      second street's row its duplicate, paying nothing, the note naming the website; a third street with another
//      website its own company; two own rows glued by a row and merged, the contacts following; the glue deleted and the
//      company split by the sweep; a shared website joining nothing, and one made shared splitting a company through the
//      sweep; a race of two streets on one website giving one own row; the unsure row's reservation; a released
//      street's queued rows keeping it live and joined). Needs 164 applied; the shared sites' stamp is written for the run when there is none, and put back
//   H. the C6 scripts (build stages 6 and 7), run as commands on a made-up client (PVTEST_H): H1 the recompile
//      (scripts/recompile-pipeline-tables.mjs: the dry run on an older compile, its refusals, the worker's capabilities
//      (C8's facebook_emails and the street rule's too, each refused while the worker lists all the others) and the
//      bulk write limit, --apply adding the column and the Outcome's line with every
//      saved cell kept, the next pass paying nothing, a second run writing nothing, a 'Duplicate of' compiled before
//      the street rule given its street input as a free change, and a compile that would take one of its inputs away
//      refused (the C6 review's D2)); H2 and H3 today's duplicates under the street rule
//      (scripts/mark-duplicate-companies.mjs) on rows worked end to end, each company's rows at one street written
//      several ways: H2 the dry run (its counts and the street rule's line, nothing written), the review file (only
//      outside the repo, its columns: the base, the company's street record, each row's street and street key) and
//      a reviewer's 'no' read as a row split; H3 --apply and --undo (the three capabilities and the street input
//      refused without, claims on the street's record with live claims winning, marks, outcomes, listings, a split
//      row left its own company, nothing deleted, the live step's own pass on a marked row keeping its mark and paying
//      nothing, a second run writing nothing, a running row caught by the next run, --undo putting outcomes and
//      listings back and queueing what the worker marked; the contacts of the marked rows moved under their own rows,
//      and back exactly). The street rule's own shapes (two streets, rows with no street, a failing row at another
//      street, the review sample's strata and verdicts, the base locks) are scripts/test-duplicate-backfill.mjs's. The
//      global state they touch (company_pipeline, the shared sites and their stamp, a
//      test heartbeat, the audit rows) is put back; H4 the search record's seed (scripts/seed-search-ledger.mjs: the
//      dry run writing nothing, its refusals, --apply writing the newest answer per column across a company's rows as
//      the live path recorded them, a second run writing nothing, a newer live entry kept); H5 the recompile's --kinds
//      on a made-up client of its own (PVTEST_KINDS) whose People table lags two paid steps' run conditions: a run of
//      all three refused, --kinds=companies planning and writing the Companies table alone (the People and General
//      tables byte for byte as they were, each kind left out shown in a line), the guards kept, a second run writing
//      nothing, and go 4 run again for the street rule: a 'Duplicate of' without its street input given it back as
//      a free step's change, refusing nothing
//   C13. the 3-month general email rule (C7, migration 164) on made-up clients PVTEST_S (the duplicate check off) and
//      PVTEST_R (on): what is recorded (provider answers, memory hits dated at the payer's search; not errors or cap
//      waits), the record key (C6's; r1 for a row with none), a row's own saved answer kept after the days (should-fix
//      b), another row's answer taken only with the duplicate check on (should-fix c), taking and stepping aside (a
//      step-aside kept past the days too), the reuse count, the 0-day switch, forcing, a missing
//      enrich_search_ledger, a held inbox or a duplicate never reading the record, a reviewer's split (by hand and
//      through addCompanySplit, of a row or a whole company) and the check switched off dropping an answer taken
//      from another row (and --undo's rows holding one), C6's street rule (C13q: one record per name, city and state
//      as before; another row's answer taken only between rows with the same own row: a row at another street
//      searches for itself, a row with no street that took its company over takes the answer), an own row deleted (the
//      takeover takes its answers: the street claim and the single-key ns1 claim, C13t), the own rows' read failing
//      (C13u), the panel's line and the Companies tab's date per company with the check on (C13v), a company a website
//      joins sharing its own row's answers and a reviewer's split taking them apart (C13w), and the cell
//      panel's line through the cell route

import pg from "pg";
import { randomUUID } from "node:crypto";
import { checker, dropPaidKeys, installNet, localDatabaseUrl, routeLoader, seedFixtureVariant, tableDef, WORKER_SQL, workRow } from "./fixtures/test-support.mjs";
import { FIXTURE_MARKER } from "./fixtures/clay-originals/fixtures.mjs";
import { ensurePipelineTables } from "./lib/enrich/templates.mjs";
import { companyInputs, SOURCE_BOUGHT } from "./lib/enrich/company-template.mjs";
import { sourceObject } from "./lib/enrich/people-template.mjs";
import { contactSummary } from "./lib/enrich/project-contacts.mjs";
import { resetClientChecks } from "./lib/enrich/client-checks.mjs";
import { COMPANY_ACTIONS, requeueRowsForHeldKeys, requeueWaitingTemplateRows, resetCompanyActions } from "./lib/enrich/company-actions.mjs";
import { absentKeyNote, OPTIONAL_KEYS, PEOPLE_SOURCES, peopleAtCompanyValue } from "./lib/enrich/pipeline-actions.mjs";
import { linkedinLink } from "./lib/enrich/email-vendors.mjs";
import { runRow } from "./lib/enrich/engine.mjs";
import { settingsFrom } from "./lib/enrich/settings.mjs";
import { evaluate, makeContext } from "./lib/enrich/formula.mjs";
import { companyOutcomeFormula, COMPANY_OUTCOMES } from "./lib/enrich/company-template-v2.mjs";
import { jsonbSafe, jsonbText } from "./lib/enrich/jsonb.mjs";
import { clayCompanyInputs, clayPersonInputs, matchedJobAt, officePlaceOf, personCompanyInputs, personSourceObject } from "./lib/clay/map.mjs";
import { CLAY_LABELS } from "./lib/clay/labels.mjs";
import { ACTIONS } from "./lib/enrich/actions.mjs";
import { companyKeyOf, keyName } from "./lib/enrich/company-key.mjs";
import { resetKeyListsCache, SHARED_SITES_STAMP_KEY } from "./lib/enrich/company-key-lists.mjs";
import {
  addCompanySplit, BASE_LOCK_SPACE, BASE_ROW_MARK, BASES_MARKS_SQL, BASES_READ_SQL, DUPLICATE_CHECK_UNFINISHED, DUPLICATE_COLUMN, DUPLICATES_SWEEP_STATEMENT_TIMEOUT,
  duplicateGate, removeCompanySplit, resetSweepBasesState, STREET_INPUT_MISSING, sweepBasesState, sweepCompanyDuplicates,
} from "./lib/enrich/company-records.mjs";
import { homeKeyOf, streetKey } from "./lib/enrich/company-street.mjs";
import { companySummaryV2, DUPLICATE_ROW_OUTCOME } from "./lib/enrich/project-company.mjs";
import { COMPANY_RECORDS_CAPABILITY, COMPANY_SITE_CAPABILITY, COMPANY_STREET_CAPABILITY } from "./lib/enrich/company-records.mjs";
import { copiedAnswerRows, parseCsv, REVIEW_COLUMNS } from "./lib/enrich/duplicate-backfill.mjs";
import { describePlan, unchosenLines } from "./lib/enrich/recompile.mjs";
import { promotable } from "./lib/enrich/promote.mjs";
import { keyLists } from "./lib/enrich/company-key-lists.mjs";
import {
  asideOf, GENERAL_SEARCH_CAPABILITY, markerOf, resetSearchLedgerState, retryLedgerNow, searchLedgerState, setLedgerLog,
} from "./lib/enrich/search-ledger.mjs";
import {
  generalSearchLine, generalSearchSummary, LEDGER_BACK_LOG, LEDGER_MISSING_LOG, searchedAgainNote, searchedNote, SEARCHED_ON_REQUEST, takenNote,
} from "./lib/enrich/search-ledger-words.mjs";
import { SEARCHED_BEFORE_OUTCOME, FACEBOOK_COLUMN_KEYS, FACEBOOK_ELIGIBLE, FACEBOOK_OUTCOMES } from "./lib/enrich/company-template-v2.mjs";
import { FACEBOOK_CAPABILITY, FACEBOOK_RULES_CAPABILITY } from "./lib/enrich/facebook.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const url = localDatabaseUrl();
dropPaidKeys();
const net = installNet();
const count = checker();
const { check, section } = count;

const pool = new pg.Pool({ connectionString: url, max: 6 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;

const PREFIX = "PVTEST_";
const RUN = randomUUID().slice(0, 6);
const HOST = "pvtest.example";
const dom = (slug) => `${slug}-${RUN}.${HOST}`;
const at = (slug, local) => `${local}@${dom(slug)}`;
const tag = (s) => `${PREFIX}${s}`;
const SUPPRESS_REASON = "pipeline v2 test";
const A = tag("A"); // company steps only, Springfield and Peoria, "janitorial" excluded
const B = tag("B"); // the same places: shared answers
const P = tag("P"); // people on, AI searches on
const Q = tag("Q"); // people on, AI searches off
const D = tag("D"); // C12: duplicate rows, Springfield and Peoria, "pvexcludeme" excluded
const E = tag("E"); // C12: duplicate rows, the whole of Illinois (a row with no city can pass)
const F = tag("F"); // C12p: the sweep's look at the bases, on a client of its own (Springfield and Peoria)
const G = tag("G"); // C12p2: the look's window and the sweep's transactions, on a client of its own (Springfield and Peoria)
const H = tag("H"); // H: the C6 scripts, Springfield and Peoria, "pvhexclude" excluded
const KINDS_CLIENT = tag("KINDS"); // H5: the recompile's --kinds, Springfield
const S = tag("S"); // C13: the 3-month general email rule with the duplicate check off, Springfield and Peoria
const R = tag("R"); // C13: the 3-month general email rule with the duplicate check on, Springfield and Peoria
const KEYS = { OPENAI_API_KEY: "made-up-openai-key", ENRICH_REOON_API_KEY: "made-up-reoon-key" };
const FINDER_KEYS = {
  FINDYMAIL_API_KEY: "made-up-findymail-0001", PROSPEO_API_KEY: "made-up-prospeo-0002",
  ANYMAIL_FINDER_API_KEY: "made-up-anymail-0003", ENRICHLEY_API_KEY: "made-up-enrichley-0004",
};
const IL = (city) => ({ city, state: "IL", country: "US" });
const SPRINGFIELD = { street: "100 Main Street", city: "Springfield", state: "Illinois", country: "United States", postal_code: "62701" };
const PEORIA = { street: "200 Oak Avenue", city: "Peoria", state: "IL", country: "United States", postal_code: "61602" };
const BISMARCK = { street: "300 Lake Road", city: "Bismarck", state: "North Dakota", country: "United States", postal_code: "58501" };
const created = { leads: 0 };
const tables = {};

async function addClient(t, { places, terms = [] }) {
  await pool.query(`INSERT INTO client_tags (tag, name, client_type) VALUES ($1, $2, NULL)`, [t, `Pipeline test ${t.slice(PREFIX.length)}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, exclude_locations, exclude_terms, commercial_cleaning, updated_at)
     VALUES ($1, '{US}', $2, '[]', $3, false, now())`,
    [t, JSON.stringify(places), terms]
  );
  await seedFixtureVariant(pool, t);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    tables[t] = await ensurePipelineTables(c, t);
    await c.query("COMMIT");
  } finally {
    c.release();
  }
}

let seq = 0;
/** A made-up AI Ark company. website/domain: "auto" for its own made-up site, a string, or null for none. */
function company(slug, name, { hq = SPRINGFIELD, branches = [], website = "auto", domain = "auto", email = null, industry = "dental", description = null } = {}) {
  const d = dom(slug);
  const site = website === "auto" ? `https://www.${d}` : website;
  return {
    id: `pvtest-${RUN}-${++seq}`,
    summary: { name: `${name} ${RUN}`, industry, type: "PRIVATELY_HELD", staff: { total: 20, range: { start: 11, end: 50 } }, description: description ?? `${name} is a made-up business for the pipeline tests.` },
    link: { ...(site ? { website: site } : {}), ...(domain === "auto" ? { domain: d } : domain ? { domain } : {}), linkedin: `https://linkedin.${HOST}/company/${slug}-${RUN}` },
    contact: { ...(email ? { email } : {}), phone: { raw: "(217) 555-0100", sanitized: "2175550100" } },
    location: { headquarter: hq, locations: [hq, ...branches] },
    industries: [industry],
    last_updated: "2026-10-01",
  };
}
const nameOf = (record) => record.summary.name;

/**
 * A company row as a bought page writes it: its input cells, the table's own tag, queued. maps: as a Google Maps
 * place comes in instead, with no AI Ark id (no aiark_id cell, a key of its own).
 */
async function addCompanyRow(t, record, { maps = false } = {}) {
  const bought = companyInputs(record, { source: SOURCE_BOUGHT });
  const inputs = maps
    ? { ...Object.fromEntries(Object.entries(bought).filter(([k]) => k !== "aiark_id")), source: "Google Maps", client_tag: t }
    : { ...bought, client_tag: t };
  const key = maps ? `place:${record.id}` : `aiark:${record.id}`;
  const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [tables[t].companies, key]);
  await pool.query(
    `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
     SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
    [r.id, tables[t].companies, JSON.stringify(inputs)]
  );
  return Number(r.id);
}

/** A People row as a people run writes it: input cells only (the source object as JSON). */
async function addPersonRow(t, { companyRowId, key, person, email = "", stage = "bought", track = "operations", website, city = "Springfield", state = "IL" }) {
  const src = sourceObject(person);
  const inputs = {
    find_people_from_linkedin_company_url: src, email, client_tag: t, company_website: website, written_city: city, written_state: state,
    company_row: String(companyRowId), person_aiark_id: key, found_by: "aiark", stage, track, rank: "0",
    person_first_name: person.profile?.first_name ?? "", person_last_name: person.profile?.last_name ?? "", person_country: "US", source: "AI Ark people run",
  };
  const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [tables[t].people, `aiark:${key}`]);
  for (const [k, v] of Object.entries(inputs)) {
    if (v === "" || v == null) continue;
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [r.id, k, tables[t].people, JSON.stringify(v)]);
  }
  return Number(r.id);
}
/** linkedin: true for a made-up link, false for none, or the field's own text (an AI search's "N/A"). */
const madeUpPerson = (first, last, record, { linkedin = true, title = "Office Manager" } = {}) => ({
  profile: { first_name: first, last_name: last, full_name: `${first} ${last}`, title },
  company: { summary: { name: nameOf(record) }, link: { domain: record.link.domain } },
  link: linkedin === true ? { linkedin: `https://linkedin.${HOST}/in/${first.toLowerCase()}-${RUN}` } : linkedin ? { linkedin } : {},
  location: { city: "Springfield", state: "Illinois", country: "United States" },
});

const BASE_ROWS = [];
/** The stored settings with some keys replaced: what runRow gets (the database's rows stay as they are). */
function settingsWith(over = {}) {
  const rows = BASE_ROWS.filter((r) => !(r.key in over)).concat(Object.entries(over).map(([key, value]) => ({ key, value })));
  return settingsFrom(rows);
}
// The email finders' and Enrichley's daily calls too (129): at 0, the default, section E's steps would wait instead of calling.
const HIGH_CAPS = {
  reoon_checks_per_day: 100_000,
  openai_usd_per_day: { pipeline: 10_000, fit: 10_000 },
  vendor_calls_per_day: { findymail: 100_000, prospeo: 100_000, anymail_finder: 100_000, enrichley: 100_000 },
};
let SA;
let SP;
let SQ;
let SDUP; // SA with the duplicate check on for D and E
let SH; // SA with the duplicate check on for H (part H's live step)
const settingsFor = (t) => (t === P ? SP : t === Q ? SQ : SA);

const work = (rowId, { env = KEYS, settings = SA } = {}) => workRow(pool, net, rowId, { env, settings });
/** Works every queued row of a client's three tables (inbox and People rows a write-to made), until none is left. */
async function drain(t, { env = KEYS, settings = settingsFor(t) } = {}) {
  const ids = [tables[t].companies, tables[t].inboxes, tables[t].people];
  const done = [];
  for (let round = 0; round < 8; round++) {
    const queued = await all(`SELECT id FROM enrich_rows WHERE table_id = ANY($1::uuid[]) AND run_status = 'queued' AND next_run_at <= now() ORDER BY id`, [ids]);
    if (!queued.length) break;
    for (const q of queued) done.push(await work(Number(q.id), { env, settings }));
  }
  return done;
}
/** A company row added, worked, and its inbox and People rows worked too. */
async function runCompany(t, record, { env = KEYS, settings = settingsFor(t), maps = false } = {}) {
  const rowId = await addCompanyRow(t, record, { maps });
  const w = await work(rowId, { env, settings });
  const followers = await drain(t, { env, settings });
  return { rowId, w, followers, s: await summaryOf(rowId), inboxes: await inboxesOf(t, rowId), cells: await cellsOf(rowId) };
}
const summaryOf = (rowId) => one(`SELECT * FROM enrich_companies WHERE row_id = $1`, [rowId]);
const cellsOf = async (rowId) => Object.fromEntries((await all(`SELECT column_key, status, value, note FROM enrich_cells WHERE row_id = $1`, [rowId])).map((c) => [c.column_key, c]));
const inboxesOf = async (t, companyRowId) =>
  Promise.all(
    (await all(`SELECT id, run_status FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, $2) ORDER BY id`, [tables[t].inboxes, `w:${companyRowId}:`])).map(async (r) => ({
      id: Number(r.id), status: r.run_status, cells: await cellsOf(r.id), contact: await one(`SELECT * FROM enrich_contacts WHERE row_id = $1`, [r.id]),
    }))
  );
const valueOf = (cells, k) => (cells[k]?.status === "done" ? cells[k].value : undefined);
const plan = (marker, record, answer) => net.openai.set(`${marker}|${nameOf(record)}`, answer);
const reoon = (map) => Object.entries(map).forEach(([e, s]) => net.reoon.set(e, s));
async function lead(email, extra = {}) {
  const cols = { email, company: "Pipeline test lead", ...extra };
  await pool.query(`INSERT INTO leads (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(cols));
  created.leads++;
}
const openaiFor = (marker, record) => net.asked.filter((x) => x.marker === marker && x.who === nameOf(record)).length;
/** One route loader for the suite (its module hooks are registered once): C12j's row delete, C13r's cell panel. */
let ROUTES = null;
const routes = () => (ROUTES ??= routeLoader(randomUUID()));
/** Where a contact is listed, and the row it was found under when that is another (C6 stage 10): "<company_row_id>/<moved_from or ->". */
const placedOf = async (ids) =>
  Object.fromEntries((await all(`SELECT row_id::text AS id, company_row_id::text AS under, moved_from::text AS moved FROM enrich_contacts WHERE row_id = ANY($1::bigint[])`, [ids]))
    .map((r) => [r.id, `${r.under}/${r.moved ?? "-"}`]));

// ── C. Company rows end to end ──────────────────────────────────────────────

async function partC() {
  section("C1. The client's rules, the brand list and the Master Filter");
  const brand = company("brand", "Brand Outlet", { domain: "shop.megamart.example", website: "https://shop.megamart.example" });
  const c1 = await runCompany(A, brand);
  const skipped = (cells, k) => cells[k]?.status === "skipped";
  check("C#16's brand list stops a brand: its outcome, and not listed", valueOf(c1.cells, "exclusion_large_company_check") === false && c1.s.outcome === "A large company (brand list)" && !c1.s.listed && c1.s.passes === false, c1.s?.outcome);
  check("... and every paid step's condition then fails: nothing searched, checked or probed",
    ["companys_website", "email_extraction_claygent", "email_extraction_claygent_2", "aiark_email_reoon", "check_if_url_is_valid"].every((k) => skipped(c1.cells, k)) && c1.w.paid.openai + c1.w.paid.reoon + c1.w.paid.probe === 0);
  const masterFormula = (await one(`SELECT formula FROM enrich_columns WHERE table_id = $1 AND key = 'master_filter'`, [tables[A].companies])).formula;
  check("the Master Filter's job-row clause reads a source the pipeline never fills, so it never passes through it", masterFormula.includes("{{imported_jobs}}?.company_name") && valueOf(c1.cells, "master_filter") === false);
  const inDescription = company("descr", "Corner Supplies", { description: "We resell bigbox.example gear to offices." });
  const c1b = await runCompany(A, inDescription);
  check("quirk 11: a brand domain inside the description (read as the sub-category) stops the company too", c1b.s.outcome === "A large company (brand list)" && c1b.w.paid.openai === 0);
  const excluded = await runCompany(A, company("janitor", "Riverbend Janitorial"));
  check("the client's own exclusions (C#14's place) stop a company, with nothing paid", excluded.s.outcome === "Excluded by the client's rules" && valueOf(excluded.cells, "exclusion_keywords_filter") === false && excluded.w.paid.openai + excluded.w.paid.reoon + excluded.w.paid.probe === 0);
  const outside = await runCompany(A, company("away", "Lakeside Dental Away", { hq: BISMARCK }));
  check("outside the client's places (C#15's place): its outcome, nothing paid", outside.s.outcome === "Outside the client's area" && valueOf(outside.cells, "service_area_check") === false && outside.w.paid.openai + outside.w.paid.probe === 0);

  // The Outcome names why the Master Filter stopped a company: the inclusion
  // keyword list (C#69, where compiled), or any other clause of its own; both
  // used to read "No general email found". Evaluated on plain values (the
  // fixture originals hold no C#69), then the compiled fixture table is read.
  const outcomeFromValues = (values, inclusion = true) => evaluate(makeContext(), companyOutcomeFormula({ inclusion }), values);
  const passing = { in_area: true, rule_match: false, exclusion_large_company_check: true, never_contact: false, use_website: "acme.xxtest.example" };
  check("Outcome: a company the inclusion keyword list stops says so",
    outcomeFromValues({ ...passing, inclusion_keywords_filter: false, master_filter: false, passes_filters: false }) === "No inclusion keyword matched");
  check("Outcome: another Master Filter clause says the client's filters stopped it (inclusion list passed, or not compiled)",
    outcomeFromValues({ ...passing, inclusion_keywords_filter: true, master_filter: false, passes_filters: false }) === "Stopped by the client's filters"
      && outcomeFromValues({ ...passing, master_filter: false, passes_filters: false }, false) === "Stopped by the client's filters");
  check("Outcome: the earlier reasons still come first (area, exclusions, brand list) and a passing company is unchanged",
    outcomeFromValues({ ...passing, in_area: false, inclusion_keywords_filter: false, passes_filters: false }) === "Outside the client's area"
      && outcomeFromValues({ ...passing, rule_match: true, inclusion_keywords_filter: false, passes_filters: false }) === "Excluded by the client's rules"
      && outcomeFromValues({ ...passing, exclusion_large_company_check: false, inclusion_keywords_filter: false, passes_filters: false }) === "A large company (brand list)"
      && outcomeFromValues({ ...passing, inclusion_keywords_filter: true, master_filter: true, passes_filters: true }) === "No general email found");
  check("Outcome: every outcome the formula can give is in COMPANY_OUTCOMES",
    [...companyOutcomeFormula().matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((s) => /^[A-Z]/.test(s)).every((s) => COMPANY_OUTCOMES.includes(s)));
  const compiledOutcome = (await one(`SELECT formula FROM enrich_columns WHERE table_id = $1 AND key = 'company_outcome'`, [tables[A].companies])).formula;
  check("Outcome: a table without the inclusion list compiles the Outcome without it, with the filters line",
    !compiledOutcome.includes("inclusion_keywords_filter") && compiledOutcome.includes("Stopped by the client's filters"));

  section("C1b. A Find Companies from LinkedIn (Clay) row: its pull's keywords (clay_run) and its head office");
  // A Clay pull's row, as scripts/lib/clay/runs.mjs writes it (clayCompanyInputs): the pull keeps its keywords' whole
  // union in clay_runs.filters (158), which the row's rule_match reads through clay_run.
  const clayRun = randomUUID();
  await pool.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, status, size_requested, table_id, filters, finished_at)
     VALUES ($1, $2, 'companies', 'demo', 'done', 25, $3, $4, now())`,
    [clayRun, A, tables[A].companies, JSON.stringify({ keywords: { union: ["pvclaykeyword"] } })]
  );
  const addClayRow = async (n, over) => {
    const record = { clay_company_id: `pvtest${RUN}${n}`.replace(/[^A-Za-z0-9]/g, ""), name: `Clay Row ${n} ${RUN}`, domain: dom(`clay${n}`), country: "United States",
      location: "Springfield, Illinois, United States", industry: "Medical Practices", size: "11-50 employees", type: "Privately Held", description: "A made-up practice.", ...over };
    const inputs = clayCompanyInputs(record, { runId: clayRun, clientTag: A });
    const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [tables[A].companies, `clay:${inputs.clay_id}`]);
    await pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
       SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
      [r.id, tables[A].companies, JSON.stringify(inputs)]
    );
    const w = await work(Number(r.id));
    await drain(A);
    return { rowId: Number(r.id), w, s: await summaryOf(r.id), cells: await cellsOf(r.id) };
  };
  const clayHit = await addClayRow(1, { description: "We are a pvclaykeyword practice." });
  check("a keyword the Clay pull kept is caught after the pull on the Clay row: Excluded by the client's rules, nothing paid",
    clayHit.s.outcome === "Excluded by the client's rules" && valueOf(clayHit.cells, "rule_match") === `Excluded keyword "pvclaykeyword" in the company description` &&
      /Clay pull's excluded keyword/.test(clayHit.cells.rule_match?.note ?? "") && clayHit.w.paid.openai + clayHit.w.paid.reoon + clayHit.w.paid.probe === 0,
    JSON.stringify({ outcome: clayHit.s?.outcome, rule: clayHit.cells.rule_match }));
  check("... and it projects as LinkedIn (Clay), with no AI Ark id", clayHit.s.source === "LinkedIn (Clay)" && clayHit.s.aiark_id === null, JSON.stringify(clayHit.s));
  net.dead.add(dom("clay2"));
  const clayPass = await addClayRow(2, {});
  check("a Clay row without one passes the exclusions, naming the Clay pull's keywords; its head office alone is judged (Clay was asked for it)",
    clayPass.cells.rule_match?.status === "empty" && /Clay pull's 1 excluded keywords/.test(clayPass.cells.rule_match?.note ?? "") &&
      valueOf(clayPass.cells, "office")?.inside === true && valueOf(clayPass.cells, "office")?.hq === true && /Clay was asked for head offices only/.test(clayPass.cells.office?.note ?? ""),
    JSON.stringify({ rule: clayPass.cells.rule_match, office: clayPass.cells.office }));

  section("C2. The database first (D28)");
  const heldCo = company("heldp", "Harborview Dental Held");
  await lead(`jane@${dom("heldp")}`, { company: nameOf(heldCo), email_type: "personal", state: "IL", first_name: "Jane", last_name: "Held", title: "Office Manager" });
  plan("C31", heldCo, { company_emails_found: at("heldp", "info") });
  const c2 = await runCompany(P, heldCo);
  const hp = valueOf(c2.cells, "held_people");
  check("a usable named lead at the company and state: held_people counts it, with its title", hp?.count === 1 && JSON.stringify(hp.titles) === '["Office Manager"]', JSON.stringify(hp));
  check("... SAFE TO RUN is false, and C#31, C#32 and C#48 don't run (AI searches on)",
    valueOf(c2.cells, "safe_to_run") === false && ["email_extraction_claygent", "email_extraction_claygent_2", "company_decision_maker_facilities_2_claygent"].every((k) => c2.cells[k]?.status === "skipped" && c2.cells[k].note === "Run condition not met") && c2.w.paid.openai === 0,
    JSON.stringify(Object.fromEntries(["email_extraction_claygent", "company_decision_maker_facilities_2_claygent"].map((k) => [k, c2.cells[k]?.note]))));
  check("... its outcome: People already in the database", c2.s.outcome === "People already in the database");
  const heldA = company("helda", "Harborview Dental Held A");
  await lead(`john@${dom("helda")}`, { company: nameOf(heldA), email_type: "personal", state: "IL", first_name: "John", last_name: "Held" });
  const c2b = await runCompany(A, heldA);
  check("held_people runs with people switched off for the client", c2b.cells.held_people?.status === "done" && valueOf(c2b.cells, "held_people")?.count === 1 && c2b.cells.people_at_company?.note === "Switched off: people_pipeline");

  section("C3. The website (D5)");
  const withDomain = company("site1", "Northgate Dental Site");
  plan("C31", withDomain, { company_emails_found: at("site1", "office") });
  reoon({ [at("site1", "office")]: "safe" });
  const c3a = await runCompany(A, withDomain);
  check("AI Ark gave a domain: no website search, the site checked for free", c3a.cells.companys_website?.status === "skipped" && openaiFor("C24", withDomain) === 0 && valueOf(c3a.cells, "check_if_url_is_valid")?.valid === true && valueOf(c3a.cells, "use_domain") === dom("site1"));
  check("use_domain is text, the bare domain", typeof valueOf(c3a.cells, "use_domain") === "string" && c3a.s.domain === dom("site1"));
  const noDomain = company("site2", "Northgate Dental Found", { website: null, domain: null });
  plan("C24", noDomain, { response: `https://www.${dom("site2")}` });
  plan("C31", noDomain, { company_emails_found: "N/A" });
  const c3b = await runCompany(A, noDomain);
  check("no domain: one website search, its answer checked by C#27, then C#28 and C#29",
    openaiFor("C24", noDomain) === 1 && valueOf(c3b.cells, "company_website_response") === `https://www.${dom("site2")}` && valueOf(c3b.cells, "check_if_url_is_valid")?.valid === true && valueOf(c3b.cells, "use_domain") === dom("site2"),
    JSON.stringify({ calls: openaiFor("C24", noDomain), domain: valueOf(c3b.cells, "use_domain") }));
  const listing = company("site3", "Northgate Dental Listing", { website: null, domain: null });
  plan("C24", listing, { response: `https://listings.example/biz/site3-${RUN}` });
  const c3c = await runCompany(A, listing);
  check("a blocklisted answer is dropped by C#26: no website, no email search", !valueOf(c3c.cells, "use_website") && c3c.s.outcome === "No working website" && openaiFor("C31", listing) === 0);
  const na = company("site4", "Northgate Dental Unknown", { website: null, domain: null });
  plan("C24", na, { response: "N/A" });
  const c3d = await runCompany(A, na);
  check("an N/A answer stays N/A through C#25, C#26 and C#29", valueOf(c3d.cells, "company_website_response") === "N/A" && valueOf(c3d.cells, "use_website") === "N/A" && valueOf(c3d.cells, "use_domain") === "N/A");
  check("... C#31 needs a valid URL and doesn't run; C#32 then runs, as in Clay", c3d.cells.email_extraction_claygent?.status === "skipped" && openaiFor("C32", na) === 1 && c3d.s.outcome === "No working website", c3d.s?.outcome);

  section("C4. The first general email, in C#30's place (D8)");
  const heldInbox = company("hinbox", "Harborview Dental Inbox");
  await lead(at("hinbox", "info"));
  const c4a = await runCompany(A, heldInbox);
  const first = valueOf(c4a.cells, "first_general_email");
  check("a held inbox fills it, and C#31 and C#32 don't run", first?.source === "database" && first.emails?.[0]?.email === at("hinbox", "info") && openaiFor("C31", heldInbox) + openaiFor("C32", heldInbox) === 0, JSON.stringify(first));
  check("... C#34 and C#36 write it as an inbox row, found in the database, which is Already in the database with no Reoon call",
    c4a.inboxes.length === 1 && c4a.inboxes[0].contact?.found_by === "database" && valueOf(c4a.inboxes[0].cells, "inbox_outcome") === "Already in the database" && c4a.inboxes[0].cells.reoon_validation?.status === "skipped" && c4a.followers.every((f) => f.paid.reoon === 0),
    JSON.stringify(c4a.inboxes.map((x) => valueOf(x.cells, "inbox_outcome"))));
  check("... and the company is listed as Already in the database", (await summaryOf(c4a.rowId)).listed === true && (await summaryOf(c4a.rowId)).outcome === "Already in the database");
  const aiEmail = company("aimail", "Harborview Dental Mail", { email: at("aimail", "office") });
  reoon({ [at("aimail", "office")]: "safe" });
  const reoonBefore = net.calls.reoon;
  const c4b = await runCompany(A, aiEmail);
  const firstB = valueOf(c4b.cells, "first_general_email");
  check("AI Ark's head-office email, approved by G#40's rule, fills it", valueOf(c4b.cells, "aiark_email_approved") === true && firstB?.source === "aiark" && openaiFor("C31", aiEmail) === 0, JSON.stringify(firstB));
  check("... its inbox row is Approved, and the reoon_v1 memory makes its check free: one Reoon call in all",
    c4b.inboxes.length === 1 && valueOf(c4b.inboxes[0].cells, "inbox_outcome") === "Approved" && net.calls.reoon - reoonBefore === 1 && /^Reused/.test(c4b.inboxes[0].cells.reoon_validation?.note ?? ""),
    `${net.calls.reoon - reoonBefore} calls; ${c4b.inboxes[0]?.cells.reoon_validation?.note}`);
  check("... and the company is listed with a general email", (await summaryOf(c4b.rowId)).outcome === "Has a general email" && (await summaryOf(c4b.rowId)).general_email === at("aimail", "office"));
  const branchEmail = company("brmail", "Harborview Dental Branch", { hq: BISMARCK, branches: [PEORIA], email: at("brmail", "office") });
  plan("C31", branchEmail, { company_emails_found: "N/A" });
  const c4br = await runCompany(A, branchEmail);
  check("not at the head office: AI Ark's email isn't checked (it is the head office's)", c4br.cells.aiark_email_reoon?.status === "skipped" && !net.verified.includes(at("brmail", "office")));
  const roleEmail = company("rolemail", "Harborview Dental Role", { email: at("rolemail", "info") });
  reoon({ [at("rolemail", "info")]: "role_account" });
  plan("C31", roleEmail, { company_emails_found: at("rolemail", "frontdesk") });
  const c4c = await runCompany(A, roleEmail);
  check("Reoon role_account for it: it doesn't fill the place, and C#31 runs", valueOf(c4c.cells, "aiark_email_approved") === false && !valueOf(c4c.cells, "first_general_email") && openaiFor("C31", roleEmail) === 1);

  section("C5. The email searches");
  const deadSite = company("dead", "Harborview Dental Dead");
  net.dead.add(dom("dead"));
  plan("C32", deadSite, { company_emails_found: at("dead", "hello") });
  const c5a = await runCompany(A, deadSite);
  check("C#31 runs only with a live URL", valueOf(c5a.cells, "check_if_url_is_valid")?.valid === false && c5a.cells.email_extraction_claygent?.status === "skipped");
  check("quirk 5: C#32 has no URL check, so it runs for a dead site, as in Clay", openaiFor("C32", deadSite) === 1 && c5a.inboxes.length === 1 && c5a.inboxes[0].contact?.found_by === "claygent_2");
  const junk = company("junk", "Harborview Dental Junk");
  plan("C31", junk, { company_emails_found: "none found" });
  plan("C32", junk, { company_emails_found: at("junk", "office") });
  const c5b = await runCompany(A, junk);
  check("C#32 runs after a junk C#31 answer", openaiFor("C31", junk) === 1 && openaiFor("C32", junk) === 1 && c5b.inboxes.length === 1);
  const mixed = company("mixed", "Harborview Dental Mixed");
  plan("C31", mixed, { company_emails_found: `${at("mixed", "info")}, https://www.${dom("mixed")}/contact, ${at("mixed", "sales")}` });
  const c5c = await runCompany(A, mixed);
  const found = valueOf(c5c.cells, "extract_urls_and_emails_from_text")?.urlsAndEmails ?? [];
  check("C#34 pulls the addresses out, emails only, each tagged with where it was found",
    JSON.stringify(found.map((x) => [x.type, x.value, x.found_in])) === JSON.stringify([["email", at("mixed", "info"), "claygent_1"], ["email", at("mixed", "sales"), "claygent_1"]]), JSON.stringify(found));
  check("... and C#36 writes one inbox row each, with C#36's mapping", c5c.inboxes.length === 2 && valueOf(c5c.inboxes[0].cells, "client_tag") === A && valueOf(c5c.inboxes[0].cells, "domain") === dom("mixed") && valueOf(c5c.inboxes[0].cells, "city") === "Springfield" && valueOf(c5c.inboxes[0].cells, "company_row") === String(c5c.rowId));
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued', run_force = '{general_email_write_to}' WHERE id = $1`, [c5c.rowId]);
  const again = await work(c5c.rowId);
  check("written idempotently: a forced write again makes no new row", (await inboxesOf(A, c5c.rowId)).length === 2 && valueOf(await cellsOf(c5c.rowId), "general_email_write_to")?.written === 2 && again.paid.openai === 0);
  const many = company("many", "Harborview Dental Many");
  const seven = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((l) => at("many", l));
  plan("C31", many, { company_emails_found: seven.join(", ") });
  const c5d = await runCompany(A, many);
  const wt = valueOf(c5d.cells, "general_email_write_to");
  check("inboxes_per_company stops at 5, the first five in order, and counts the rest",
    wt?.written === 5 && wt.capped === 2 && JSON.stringify(c5d.inboxes.map((x) => valueOf(x.cells, "general_email"))) === JSON.stringify(seven.slice(0, 5)), JSON.stringify(wt));

  section("C6. Inbox rows");
  const statuses = company("verdicts", "Harborview Dental Verdicts");
  const addrs = { ok: at("verdicts", "office"), role: at("verdicts", "info"), catchall: at("verdicts", "contact"), unknown: at("verdicts", "front"), bad: at("verdicts", "gone") };
  reoon({ [addrs.ok]: "safe", [addrs.role]: "role_account", [addrs.catchall]: "catch_all", [addrs.unknown]: "unknown", [addrs.bad]: "invalid" });
  plan("C31", statuses, { company_emails_found: Object.values(addrs).join(", ") });
  const c6 = await runCompany(A, statuses);
  const outcomeOf = (email) => {
    const x = c6.inboxes.find((i) => valueOf(i.cells, "general_email") === email);
    return { outcome: x && valueOf(x.cells, "inbox_outcome"), status: x?.status, contact: x?.contact };
  };
  check("Reoon \"safe\" with all three flags: Approved, usable", outcomeOf(addrs.ok).outcome === "Approved" && outcomeOf(addrs.ok).contact?.usable === true && outcomeOf(addrs.ok).contact.verdict === "approved");
  check("role_account, catch_all and unknown: Waiting for Enrichley, and the row ends done, not waiting",
    [addrs.role, addrs.catchall, addrs.unknown].every((e) => outcomeOf(e).outcome === "Waiting for Enrichley" && outcomeOf(e).status === "done" && outcomeOf(e).contact?.verdict === "enrichley" && outcomeOf(e).contact.usable === false),
    JSON.stringify([addrs.role, addrs.catchall, addrs.unknown].map(outcomeOf)));
  const enrichleyCell = c6.inboxes.find((i) => valueOf(i.cells, "general_email") === addrs.role)?.cells.enrichly_validation;
  check("... G#41 shows the key it needs, with no call", enrichleyCell?.status === "skipped" && enrichleyCell.note === absentKeyNote("ENRICHLEY_API_KEY") && net.calls.enrichley === 0);
  check("invalid: Rejected by Reoon", outcomeOf(addrs.bad).outcome === "Rejected by Reoon" && outcomeOf(addrs.bad).contact?.verdict === "rejected");
  check("the company is listed once, with its one approved address", (await summaryOf(c6.rowId)).listed && (await summaryOf(c6.rowId)).general_emails === 1 && (await summaryOf(c6.rowId)).general_waiting === 3);
  const skipCo = company("skip", "Harborview Dental Skip");
  await pool.query(`INSERT INTO email_validations (email, status, native_status, provider, validated_at) VALUES ($1, 'invalid', 'invalid', 'reoon', now())`, [at("skip", "billing")]);
  plan("C31", skipCo, { company_emails_found: `${at("skip", "careers")}, dean@college-${RUN}.edu, ${at("skip", "billing")}` });
  const before6 = net.calls.reoon;
  const c6b = await runCompany(A, skipCo);
  const ob = (email) => valueOf(c6b.inboxes.find((i) => valueOf(i.cells, "general_email") === email)?.cells ?? {}, "inbox_outcome");
  check("G#38 skips a junk address with no call", ob(at("skip", "careers")) === "Not checked: not a qualified address");
  check("G#39's regex skips another with no call (its \\.edu)", ob(`dean@college-${RUN}.edu`) === "Not checked: a role or junk address");
  check("a final rejection held in email_validations makes no call", ob(at("skip", "billing")) === "Rejected by Reoon" && net.calls.reoon === before6, `${net.calls.reoon - before6} calls`);
  const shared = company("verdicts", "Harborview Dental Verdicts");
  plan("C31", shared, { company_emails_found: addrs.ok });
  const before6c = net.calls.reoon;
  const c6c = await runCompany(B, { ...shared, id: `pvtest-${RUN}-b-${++seq}` });
  const okB = c6c.inboxes.find((i) => valueOf(i.cells, "general_email") === addrs.ok);
  check("another client's row for the same company and office reuses the search (the same prompt), and its addresses' checks (reoon_v1)",
    c6c.inboxes.length === 5 && valueOf(okB?.cells ?? {}, "inbox_outcome") === "Approved" && net.calls.reoon === before6c && /^Reused: found for PVTEST_A/.test(c6c.cells.email_extraction_claygent?.note ?? "") && /^Reused/.test(okB?.cells.reoon_validation?.note ?? ""),
    `${net.calls.reoon - before6c} Reoon calls; ${c6c.cells.email_extraction_claygent?.note}`);

  section("C7. Strict rules, Reoon's credits, the daily caps and the sweep");
  const others = await one(
    `SELECT count(*)::int AS n FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id
      WHERE t.template IS NOT NULL AND r.run_status = 'waiting' AND NOT starts_with(t.client_tag, $1)`,
    [PREFIX]
  );
  const waitCo = company("waits", "Harborview Dental Waits");
  const waitAddrs = ["w1", "w2", "w3"].map((l) => at("waits", l));
  plan("C31", waitCo, { company_emails_found: waitAddrs.join(", ") });
  waitAddrs.forEach((e) => net.reoon.set(e, "safe"));
  const cw = await runCompany(A, waitCo, { env: { OPENAI_API_KEY: KEYS.OPENAI_API_KEY } });
  const waitRows = cw.inboxes;
  check("no Reoon key: G#39 waits, the inbox row waits, and its contact says so",
    waitRows.length === 3 && waitRows.every((x) => x.status === "waiting" && x.cells.reoon_validation?.status === "needs_key" && x.contact?.outcome === "Waiting for a key" && x.contact.usable === false),
    JSON.stringify(waitRows.map((x) => [x.status, x.cells.reoon_validation?.note])));
  resetCompanyActions();
  net.balance = { daily: 0, instant: 0 };
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [waitRows[0].id]);
  const noDaily = await work(waitRows[0].id);
  check("Reoon's daily credits used up: it waits, nothing checked", noDaily.status === "waiting" && /daily credits are used up/.test(noDaily.cell("reoon_validation")?.note ?? "") && noDaily.paid.reoon === 0);
  resetCompanyActions();
  net.balance = { daily: 400, instant: 7 };
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [waitRows[1].id]);
  const instant = await work(waitRows[1].id);
  check("instant credits on the account: it waits, nothing checked", instant.status === "waiting" && /instant credits/.test(instant.cell("reoon_validation")?.note ?? "") && instant.paid.reoon === 0);
  resetCompanyActions();
  net.balance = { daily: 400, instant: 0 };
  const noShare = settingsWith({ spend_caps: { ...HIGH_CAPS, reoon_checks_per_day: 0 } });
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [waitRows[2].id]);
  const shareUsed = await work(waitRows[2].id, { settings: noShare });
  check("the pipeline's own daily share used up: it waits, nothing checked", shareUsed.status === "waiting" && shareUsed.cell("reoon_validation")?.note === "Today's Reoon share is used up" && shareUsed.paid.reoon === 0, shareUsed.cell("reoon_validation")?.note);
  if (others.n) {
    check("no other client's template rows waiting (the sweep would queue them too)", false, `${others.n} rows`);
  } else {
    resetCompanyActions();
    const noKey = await requeueWaitingTemplateRows(pool, { OPENAI_API_KEY: KEYS.OPENAI_API_KEY }, { settings: SA, pageSize: 2 });
    resetCompanyActions();
    net.balance = { daily: 400, instant: 3 };
    const stillInstant = await requeueWaitingTemplateRows(pool, KEYS, { settings: SA, pageSize: 2 });
    resetCompanyActions();
    net.balance = { daily: 400, instant: 0 };
    const capFull = await requeueWaitingTemplateRows(pool, KEYS, { settings: noShare, pageSize: 2 });
    resetCompanyActions();
    const ready = await requeueWaitingTemplateRows(pool, KEYS, { settings: SA, pageSize: 2 });
    check("the sweep leaves rows waiting while their reason holds: no Reoon key, instant credits",
      noKey.queued === 0 && noKey.waiting === 3 && /Needs ENRICH_REOON_API_KEY/.test(noKey.why ?? "") && stillInstant.queued === 0 && /instant/.test(stillInstant.why ?? ""),
      JSON.stringify({ noKey, stillInstant }));
    check("... queues only the rows whose own reason cleared, in pages: the share used up keeps its row",
      capFull.queued === 2 && capFull.waiting === 1 && capFull.why === "Today's Reoon share is used up" && ready.queued === 1 &&
        (await all(`SELECT id FROM enrich_rows WHERE id = ANY($1::bigint[]) AND run_status = 'queued'`, [waitRows.map((x) => x.id)])).length === 3,
      JSON.stringify({ capFull, ready }));
    await drain(A);
    const after = await inboxesOf(A, cw.rowId);
    check("... then they finish, and their company is listed", after.every((x) => x.status === "done" && valueOf(x.cells, "inbox_outcome") === "Approved") && (await summaryOf(cw.rowId)).listed === true);
  }
  const openaiCap = company("capped", "Harborview Dental Capped");
  const capped = await runCompany(A, openaiCap, { settings: settingsWith({ spend_caps: { ...HIGH_CAPS, openai_usd_per_day: { pipeline: 0, fit: 0 } } }) });
  check("the day's OpenAI cap makes the paid cell wait, with no call, and the tab says why",
    capped.cells.email_extraction_claygent?.status === "needs_key" && capped.cells.email_extraction_claygent.note === "Today's OpenAI cap for the pipeline is reached" && capped.w.status === "waiting" && openaiFor("C31", openaiCap) === 0 && capped.s.outcome === "Waiting for a key");
  check("... and C#32, which reads it, waits too rather than read nothing found", capped.cells.email_extraction_claygent_2?.status === "needs_key");

  section("C8. The people side");
  const pplOff = c3a; // client A: people switched off
  const offKeys = ["people_at_company", "company_decision_maker_facilities_1_claygent", "person_2_name_check", "person_2_facilities_1_write_to", "company_decision_maker_facilities_2_claygent", "company_decision_maker_location_company_check", "person_1_ceo_write_to"];
  check("people off: people_at_company and C#41 to C#58 are Switched off, nothing paid", offKeys.every((k) => pplOff.cells[k]?.status === "skipped" && pplOff.cells[k].note === "Switched off: people_pipeline") && pplOff.w.paid.openai === 1);
  const qCo = company("qco", "Lakeview Office Q");
  plan("C31", qCo, { company_emails_found: "N/A" });
  const cq = await runCompany(Q, qCo);
  check("people on, AI searches off: people_at_company runs; C#41, C#48, C#50 and C#56 are Switched off",
    cq.cells.people_at_company?.status === "done" && ["company_decision_maker_facilities_1_claygent", "company_decision_maker_facilities_2_claygent", "company_decision_maker_location_company_check", "company_decision_maker_ceo_claygent"].every((k) => cq.cells[k]?.note === "Switched off: ai_searches") && openaiFor("C48", qCo) === 0,
    JSON.stringify(Object.fromEntries(["people_at_company", "company_decision_maker_facilities_2_claygent"].map((k) => [k, cq.cells[k]?.note ?? cq.cells[k]?.status]))));
  const pAt = valueOf(cq.cells, "people_at_company");
  check("... its value: nobody looked yet, every track open", pAt?.looked === false && pAt.settled === false && pAt.sources?.ai_ark === "not_looked" && pAt.tracks.operations.settled === false && pAt.total === 0, JSON.stringify(pAt));
  // AI searches on, first pass.
  const pCo = company("pco", "Lakeview Office P");
  plan("C31", pCo, { company_emails_found: "N/A" });
  plan("C48", pCo, { Person_3_Full_Name: `Wanda Wrangler`, Person_3_Title: "Office Wrangler", Person_3_LinkedIn_URL: `https://linkedin.${HOST}/in/wanda-${RUN}` });
  const cp = await runCompany(P, pCo);
  check("AI searches on: C#48 runs on the first pass for a company not held with a live site", openaiFor("C48", pCo) === 1 && cp.cells.company_decision_maker_facilities_2_claygent?.status === "done");
  check("... C#41 and C#56 wait for their track to settle", cp.cells.company_decision_maker_facilities_1_claygent?.note === "Run condition not met" && cp.cells.company_decision_maker_ceo_claygent?.note === "Run condition not met" && openaiFor("C41", pCo) + openaiFor("C56", pCo) === 0);
  check("C#50 is Switched off while linkedin_profile_reads is off, so C#51 writes nobody with a profile link",
    cp.cells.company_decision_maker_location_company_check?.note === "Switched off: linkedin_profile_reads" && cp.cells.person_3_facilities_2_write_to?.status === "skipped" && openaiFor("C50", pCo) === 0);
  const pCo2 = company("pco2", "Lakeview Office P2");
  plan("C31", pCo2, { company_emails_found: "N/A" });
  plan("C48", pCo2, { Person_3_Full_Name: "Fred Keeper", Person_3_Title: "Facility Keeper", Person_3_LinkedIn_URL: "" });
  const cp2 = await runCompany(P, pCo2);
  const fred = await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = $2`, [tables[P].people, `w:${cp2.rowId}:person_3_facilities_2_write_to`]);
  const fredCells = fred ? await cellsOf(fred.id) : {};
  check("... and does write one with no profile link, with C#51's mapping, as found_by facilities_2 on the facility track",
    fred && valueOf(fredCells, "written_full_name") === "Fred Keeper" && valueOf(fredCells, "found_by") === "facilities_2" && valueOf(fredCells, "track") === "facility_office" && valueOf(fredCells, "stage") === "found" && valueOf(fredCells, "written_city") === "Springfield" && valueOf(fredCells, "client_tag") === P,
    JSON.stringify(Object.fromEntries(Object.entries(fredCells).map(([k, v]) => [k, v.value]))));
  check("... that person has no email yet, and never makes the company listed", valueOf(fredCells, "person_outcome") === "No email yet" && (await summaryOf(cp2.rowId)).listed === false);
  // A Google Maps place has no AI Ark id: no people run can look at it, so C#41 and C#56 don't wait for one (2026-12-01).
  const mCo = company("mco", "Lakeview Office M");
  plan("C31", mCo, { company_emails_found: "N/A" });
  plan("C48", mCo, { Person_3_Full_Name: "N/A" });
  plan("C41", mCo, { Person_2_Full_Name: "Mona Mender", Person_2_Title: "Director of Facilities", Person_2_LinkedIn_URL: "" });
  plan("C56", mCo, { Person_1_Full_Name: "Max Proprietor", Person_1_Title: "Owner", Person_1_LinkedIn_URL: "" });
  const cm = await runCompany(P, mCo, { maps: true });
  const mPeople = (await all(`SELECT row_key FROM enrich_rows WHERE table_id = $1 AND starts_with(row_key, $2) ORDER BY row_key`, [tables[P].people, `w:${cm.rowId}:`]))
    .map((r) => r.row_key);
  check("a Google Maps place (no AI Ark id): C#41 and C#56 run on the first pass, with no people run, and their write-tos write both people",
    openaiFor("C41", mCo) === 1 && openaiFor("C56", mCo) === 1 && cm.cells.company_decision_maker_facilities_1_claygent?.status === "done" &&
      cm.cells.company_decision_maker_ceo_claygent?.status === "done" &&
      JSON.stringify(mPeople) === JSON.stringify([`w:${cm.rowId}:person_1_ceo_write_to`, `w:${cm.rowId}:person_2_facilities_1_write_to`]),
    JSON.stringify({
      c41: cm.cells.company_decision_maker_facilities_1_claygent?.note ?? cm.cells.company_decision_maker_facilities_1_claygent?.status,
      c56: cm.cells.company_decision_maker_ceo_claygent?.note ?? cm.cells.company_decision_maker_ceo_claygent?.status,
      people: mPeople,
    }));
  check("... while its people_at_company still says nobody looked (no people run can)", valueOf(cm.cells, "people_at_company")?.looked === false,
    JSON.stringify(valueOf(cm.cells, "people_at_company")));
  // A people run settles the operations and CEO tracks with nobody found.
  const settle = async (rowId, { found = [] } = {}) => {
    const { rows: [run] } = await pool.query(`INSERT INTO aiark_people_runs (client_tag, mode, status, max_people, filters, finished_at) VALUES ($1, 'demo', 'done', 10, '{}', now()) RETURNING id`, [P]);
    await pool.query(
      `INSERT INTO aiark_people_run_companies (run_id, company_row_id, company_id, batch, state, tracks, settled_at)
       VALUES ($1, $2, $3, 0, 'settled', $4, now())`,
      [run.id, rowId, `pvtest-company-${rowId}`, JSON.stringify({ operations: { tried: 1, found: 0, settled: true }, facility_office: { tried: 1, found: 0, settled: true }, ceo: { tried: 1, found: 0, settled: true } })]
    );
    for (const f of found) {
      const personRow = await addPersonRow(P, { companyRowId: rowId, key: `pvtest-found-${RUN}-${++seq}`, person: madeUpPerson("Cathy", "Catchall", pCo), email: f.email, track: f.track, website: `https://www.${dom("pco")}` });
      await pool.query(
        `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, email, verdict, usable, track, found_by, stage, outcome)
         VALUES ($1, $2, $3, $4, 'person', $5, 'enrichley', false, $6, 'aiark', 'bought', 'Waiting for Enrichley')`,
        [personRow, rowId, tables[P].people, P, f.email, f.track]
      );
      await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [personRow]);
    }
    await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [rowId]);
  };
  plan("C41", pCo, { Person_2_Full_Name: "Olive Operator", Person_2_Title: "Marketing Intern", Person_2_LinkedIn_URL: `https://linkedin.${HOST}/in/olive-${RUN}` });
  plan("C56", pCo, { Person_1_Full_Name: "Gadget Bot Owner", Person_1_Title: "Owner", Person_1_LinkedIn_URL: "" });
  await settle(cp.rowId);
  const openai0 = net.calls.openai;
  const second = await work(cp.rowId, { settings: SP });
  await drain(P);
  const pAt2 = valueOf(await cellsOf(cp.rowId), "people_at_company");
  check("once the tracks settle with nobody found: people_at_company says so", pAt2?.settled === true && pAt2.looked === true && pAt2.sources.ai_ark === "settled" && pAt2.tracks.operations.found === false, JSON.stringify(pAt2));
  check("... C#41 runs for the operations track (the site is live), and C#56 for the CEO track", openaiFor("C41", pCo) === 1 && openaiFor("C56", pCo) === 1 && second.cell("company_decision_maker_facilities_1_claygent")?.status === "done");
  check("... its cell shows Clay's first answer field (the name)", second.cell("company_decision_maker_facilities_1_claygent")?.display === "Olive Operator", second.cell("company_decision_maker_facilities_1_claygent")?.display);
  check("... while C#48's answer is reused: the second pass pays only for the two new searches", net.calls.openai - openai0 === 2 && openaiFor("C48", pCo) === 1, `${net.calls.openai - openai0} calls`);
  const olive = await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = $2`, [tables[P].people, `w:${cp.rowId}:person_2_facilities_1_write_to`]);
  const gadget = await one(`SELECT id FROM enrich_rows WHERE table_id = $1 AND row_key = $2`, [tables[P].people, `w:${cp.rowId}:person_1_ceo_write_to`]);
  const oliveCells = olive ? await cellsOf(olive.id) : {};
  check("quirk 3: C#43's \"||\" clause writes an intern its title filter would drop, with C#43's mapping",
    olive && valueOf(oliveCells, "written_title") === "Marketing Intern" && valueOf(oliveCells, "written_full_name") === "Olive Operator" && valueOf(oliveCells, "found_by") === "facilities_1" && valueOf(oliveCells, "track") === "operations" && valueOf(oliveCells, "full_name") === "Olive Operator",
    JSON.stringify(Object.fromEntries(Object.entries(oliveCells).map(([k, v]) => [k, v.value]))));
  check("quirk 2: C#58 checks Person_2 fields, so a CEO whose name its filter would drop is written", Boolean(gadget) && valueOf(await cellsOf(gadget.id), "written_full_name") === "Gadget Bot Owner");
  const c51 = (await one(`SELECT run_if FROM enrich_columns WHERE table_id = $1 AND key = 'person_3_facilities_2_write_to'`, [tables[P].companies])).run_if;
  check("quirk 2: C#51 reads C#41's title", c51.includes(`{{company_decision_maker_facilities_1_claygent}}?.["Person_2_Title"]`));
  const pCo3 = company("pco3", "Lakeview Office P3");
  plan("C31", pCo3, { company_emails_found: "N/A" });
  plan("C48", pCo3, { Person_3_Full_Name: "N/A" });
  const cp3 = await runCompany(P, pCo3);
  await settle(cp3.rowId, { found: [{ email: at("pco3", "cathy"), track: "ceo" }] });
  const third = await work(cp3.rowId, { settings: SP });
  const pAt3 = third.values.people_at_company;
  check("a person of the track waiting for Enrichley counts as found: C#56 doesn't run, C#41 does",
    pAt3?.tracks.ceo.found === true && pAt3.tracks.operations.found === false && third.cell("company_decision_maker_ceo_claygent")?.note === "Run condition not met" && openaiFor("C41", pCo3) === 1 && openaiFor("C56", pCo3) === 0,
    JSON.stringify(pAt3?.tracks));

  section("C8b. Run 2 (Clay, at its companies) as a people source: an AI Ark company row's AI searches wait for it as for an AI Ark people run (the one-button build)");
  const allSettled = { operations: { settled: true }, facility_office: { settled: true }, ceo: { settled: true } };
  const aiEntry = (state, runStatus, tracks = null) => ({ source: "ai_ark", state, tracks, run_status: runStatus });
  const pv = (parts) => peopleAtCompanyValue({ entries: [], counts: [], held: 0, ...parts });
  const every = (v) => ["operations", "facility_office", "ceo"].every((t) => v.tracks[t].settled === true);
  const none = (v) => ["operations", "facility_office", "ceo"].every((t) => v.tracks[t].settled === false);
  const v = {
    nobody: pv({}),
    aiSettled: pv({ entries: [aiEntry("settled", "done", allSettled)] }),
    clay: pv({ ask: { state: "settled" } }),
    aiLooking: pv({ entries: [aiEntry("looked", "running")], ask: { state: "settled" } }),
    clayAsking: pv({ entries: [aiEntry("settled", "done", allSettled)], ask: { state: "asking" } }),
    aiStopped: pv({ entries: [aiEntry("looked", "cancelled")], ask: { state: "settled" } }),
    stoppedAlone: pv({ entries: [aiEntry("looked", "cancelled")] }),
    linkedin: pv({ entries: [{ source: "linkedin", state: "settled", tracks: allSettled, run_status: "done" }] }),
    found: pv({ ask: { state: "settled" }, counts: [{ track: "ceo", total: 1, usable: 1, found: 1 }] }),
  };
  check("peopleAtCompanyValue pinned: run 2 is the second source; with nobody looking every track is open; the AI Ark people run alone settles as before; run 2 settled alone settles every track",
    JSON.stringify([...PEOPLE_SOURCES]) === JSON.stringify(["ai_ark", "clay"]) && none(v.nobody) && v.nobody.looked === false && v.nobody.sources.clay === "not_looked" &&
      every(v.aiSettled) && v.aiSettled.sources.ai_ark === "settled" && v.aiSettled.sources.clay === "not_looked" &&
      every(v.clay) && v.clay.settled === true && v.clay.looked === true && v.clay.sources.clay === "settled" && v.clay.sources.ai_ark === "not_looked",
    JSON.stringify({ nobody: v.nobody, clay: v.clay }));
  check("... a source still looking holds every track open whatever the other says (an AI Ark people run going, run 2's round still asking); one that ended unsettled neither holds nor settles",
    none(v.aiLooking) && v.aiLooking.sources.ai_ark === "looking" && none(v.clayAsking) && v.clayAsking.sources.clay === "looking" &&
      every(v.aiStopped) && v.aiStopped.sources.ai_ark === "stopped" && none(v.stoppedAlone) && v.stoppedAlone.looked === true,
    JSON.stringify({ aiLooking: v.aiLooking.tracks, clayAsking: v.clayAsking.tracks, aiStopped: v.aiStopped.tracks }));
  check("... a LinkedIn people run still counts as having looked and settles nothing (as before); found stays each track's own (enrich_contacts)",
    v.linkedin.looked === true && none(v.linkedin) && v.found.tracks.ceo.found === true && v.found.tracks.operations.found === false && every(v.found),
    JSON.stringify({ linkedin: v.linkedin, found: v.found.tracks }));
  /** The company's asks row (161) as run 2 leaves it: asking, or settled with every role asked and nobody found; a live pull's unless demo. */
  const ask = (rowId, state, { demo = false } = {}) =>
    pool.query(
      `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at)
       VALUES ($1, $2, $3, $4, '{facility_office}', 1, $5, CASE WHEN $5 = 'settled' THEN 'all_roles' END, CASE WHEN $5 = 'settled' THEN now() END)
       ON CONFLICT (company_row_id, demo) DO UPDATE SET state = EXCLUDED.state, settled_why = EXCLUDED.settled_why, settled_at = EXCLUDED.settled_at`,
      [rowId, demo, P, dom(`ask${rowId}`), state]
    );
  const rCo = company("rco", "Lakeview Office R");
  plan("C31", rCo, { company_emails_found: "N/A" });
  plan("C48", rCo, { Person_3_Full_Name: "N/A" });
  plan("C41", rCo, { Person_2_Full_Name: "Rhea Runner", Person_2_Title: "Facilities Director", Person_2_LinkedIn_URL: "" });
  plan("C56", rCo, { Person_1_Full_Name: "Rex Proprietor", Person_1_Title: "Owner", Person_1_LinkedIn_URL: "" });
  const cr = await runCompany(P, rCo);
  const waits = (w, rec) => w.cell("company_decision_maker_facilities_1_claygent")?.note === "Run condition not met" &&
    w.cell("company_decision_maker_ceo_claygent")?.note === "Run condition not met" && openaiFor("C41", rec) + openaiFor("C56", rec) === 0;
  check("with the AI searches on, an AI Ark row no people source has looked at: C#41 and C#56 still wait (unchanged)",
    cr.cells.company_decision_maker_facilities_1_claygent?.note === "Run condition not met" && cr.cells.company_decision_maker_ceo_claygent?.note === "Run condition not met" &&
      openaiFor("C41", rCo) + openaiFor("C56", rCo) === 0 && valueOf(cr.cells, "people_at_company")?.sources.clay === "not_looked");
  await ask(cr.rowId, "settled", { demo: true });
  const rDemo = await work(cr.rowId, { settings: SP });
  check("a demo pull's run 2 settled it: no real search unlocked, still waiting (a demo ask is never read)",
    waits(rDemo, rCo) && rDemo.values.people_at_company?.sources.clay === "not_looked", JSON.stringify(rDemo.values.people_at_company));
  await ask(cr.rowId, "asking");
  const rAsking = await work(cr.rowId, { settings: SP });
  check("run 2's round asking about it: people_at_company reads run 2 as looking, and C#41 and C#56 still wait",
    waits(rAsking, rCo) && rAsking.values.people_at_company?.sources.clay === "looking" && rAsking.values.people_at_company.looked === true &&
      /Run 2 \(Clay, at its companies\): asking$/.test(rAsking.cell("people_at_company")?.note ?? ""),
    JSON.stringify({ v: rAsking.values.people_at_company, note: rAsking.cell("people_at_company")?.note }));
  await ask(cr.rowId, "settled");
  const rSettled = await work(cr.rowId, { settings: SP });
  await drain(P);
  check("run 2 settled it with nobody found: people_at_company settled, C#41 runs for the operations track (its site live) and C#56 for the CEO track",
    rSettled.values.people_at_company?.settled === true && rSettled.values.people_at_company.sources.clay === "settled" && openaiFor("C41", rCo) === 1 && openaiFor("C56", rCo) === 1 &&
      rSettled.cell("company_decision_maker_facilities_1_claygent")?.status === "done" && rSettled.cell("company_decision_maker_ceo_claygent")?.status === "done",
    JSON.stringify({ v: rSettled.values.people_at_company, c41: rSettled.cell("company_decision_maker_facilities_1_claygent")?.note }));
  const sCo = company("sco", "Lakeview Office S");
  plan("C31", sCo, { company_emails_found: "N/A" });
  plan("C48", sCo, { Person_3_Full_Name: "N/A" });
  const cs = await runCompany(P, sCo);
  const { rows: [looking] } = await pool.query(`INSERT INTO aiark_people_runs (client_tag, mode, status, max_people, filters) VALUES ($1, 'demo', 'running', 10, '{}') RETURNING id`, [P]);
  await pool.query(`INSERT INTO aiark_people_run_companies (run_id, company_row_id, company_id, batch, state) VALUES ($1, $2, $3, 0, 'looked')`, [looking.id, cs.rowId, `pvtest-company-${cs.rowId}`]);
  await ask(cs.rowId, "settled");
  const sWork = await work(cs.rowId, { settings: SP });
  check("an AI Ark row an AI Ark people run is still looking at: C#41 and C#56 wait, even with run 2 settled",
    waits(sWork, sCo) && sWork.values.people_at_company?.sources.ai_ark === "looking" && sWork.values.people_at_company.sources.clay === "settled",
    JSON.stringify(sWork.values.people_at_company));
  const qCo2 = company("qco2", "Lakeview Office Q2");
  plan("C31", qCo2, { company_emails_found: "N/A" });
  const cq2 = await runCompany(Q, qCo2);
  await pool.query(
    `INSERT INTO clay_company_asks (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, settled_why, settled_at)
     VALUES ($1, false, $2, $3, '{facility_office}', 1, 'settled', 'all_roles', now())`,
    [cq2.rowId, Q, dom("askq2")]
  );
  const q2Work = await work(cq2.rowId, { settings: SQ });
  check("with the AI searches off, run 2 settled changes nothing: C#41 and C#56 stay switched off",
    q2Work.values.people_at_company?.settled === true && ["company_decision_maker_facilities_1_claygent", "company_decision_maker_ceo_claygent"].every((k) => q2Work.cell(k)?.note === "Switched off: ai_searches") &&
      openaiFor("C41", qCo2) + openaiFor("C56", qCo2) === 0, JSON.stringify(q2Work.values.people_at_company));

  section("C9. A second pass makes no repeat paid call");
  for (const r of [c3a, c5c, c6, c4b]) await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [r.rowId]);
  const before9 = { ...net.calls };
  const redo = await drain(A);
  check("the same rows worked again: no OpenAI, Reoon or probe call, nothing written twice",
    redo.length === 4 && net.calls.openai === before9.openai && net.calls.reoon === before9.reoon && net.calls.probe === before9.probe && redo.every((x) => x.status === "done") && (await inboxesOf(A, c5c.rowId)).length === 2,
    JSON.stringify({ worked: redo.length, openai: net.calls.openai - before9.openai, reoon: net.calls.reoon - before9.reoon }));

  section("C10. ai_web's requests");
  const c41Body = net.bodies.find((x) => /\[fx:C41\]/.test(x?.input ?? ""));
  const props = c41Body?.text?.format?.schema;
  check("the answer schema: Clay's fields in order, all required, nothing else", props?.required?.join() === "Person_2_Full_Name,confidence,reasoning,Person_2_Title,Person_2_LinkedIn_URL" && props.additionalProperties === false && c41Body.text.format.strict === true,
    JSON.stringify(c41Body?.text).slice(0, 500));
  check("the model from its setting (gpt-6-luna), the web search tool with no location, max_tool_calls from it, no reasoning effort",
    c41Body?.model === "gpt-6-luna" && JSON.stringify(c41Body.tools) === '[{"type":"web_search"}]' && c41Body.max_tool_calls === 2 && !("reasoning" in c41Body),
    JSON.stringify({ model: c41Body?.model, tools: c41Body?.tools, max: c41Body?.max_tool_calls }));
  const c24Body = net.bodies.find((x) => /\[fx:C24\]/.test(x?.input ?? ""));
  check("C#24 asks with its own cap of 3 tool calls", c24Body?.max_tool_calls === 3);
  const noTool = await runRow({
    row: { id: 0, created_at: new Date() }, table: { client_tag: A, template: "companies_v2" }, cells: new Map(), env: KEYS, db: null, settings: SA,
    columns: [{ key: "zz_q", name: "zz", kind: "action", action: "ai_web", phase: 1, position: 1, inputs: { prompt: '"[fx:ZZ] business=nobody; Write one question."' }, config: { model_setting: "inbox_question_ai", tool: "none", answer: { response: { type: "string", description: "" } }, user_location: false, keep_na: true } }],
  });
  const zz = net.bodies.at(-1);
  check("a use-ai column sends no tool and no tool cap", noTool.calls === 1 && !("tools" in zz) && !("max_tool_calls" in zz) && zz.model === "gpt-6-luna");
  const effort = settingsWith({ spend_caps: HIGH_CAPS, models: { ...BASE_ROWS.find((r) => r.key === "models")?.value, inbox_question_ai: { model: "gpt-6-luna", reasoning_effort: "low" } } });
  await runRow({
    row: { id: 0, created_at: new Date() }, table: { client_tag: A, template: "companies_v2" }, cells: new Map(), env: KEYS, db: null, settings: effort,
    columns: [{ key: "zz_q", name: "zz", kind: "action", action: "ai_web", phase: 1, position: 1, inputs: { prompt: '"[fx:ZZ] business=nobody; Again."' }, config: { model_setting: "inbox_question_ai", tool: "none", answer: { response: { type: "string", description: "" } }, user_location: false, keep_na: true } }],
  });
  check("... and a reasoning effort only when its setting has one", net.bodies.at(-1)?.reasoning?.effort === "low");
  // One send per attempt; a third send with no answer refused.
  const lostCo = company("lost", "Harborview Dental Lost", { website: null, domain: null });
  const lostRow = await addCompanyRow(A, lostCo);
  net.openaiFail = [0];
  const l1 = await work(lostRow);
  net.openaiFail = [0];
  const l2 = await work(lostRow);
  const l3 = await work(lostRow);
  check("an OpenAI answer lost: sent once per attempt, the row tried again later",
    l1.status === "queued" && l2.status === "queued" && l1.paid.openai === 1 && l2.paid.openai === 1 && l1.cell("companys_website")?.status === "error",
    JSON.stringify([l1.status, l2.status, l1.paid.openai, l2.paid.openai]));
  check("... and after two sends with no answer it is not sent again (it may have been billed)", l3.paid.openai === 0 && l3.status === "error" && /Sent 2 times with no answer/.test(l3.cell("companys_website")?.note ?? ""), l3.cell("companys_website")?.note);
  const billCo = company("bill", "Harborview Dental Billing");
  net.openaiFail = [{ status: 429, body: { error: { code: "insufficient_quota", message: "made up" } } }];
  const bill = await runCompany(A, billCo);
  check("a billing 429 is never sent again: one call, the row in error", bill.w.paid.openai === 1 && bill.w.status === "error" && /billing \(insufficient_quota\)/.test(bill.cells.email_extraction_claygent?.note ?? ""), bill.cells.email_extraction_claygent?.note);
  const searchCo = company("search", "Harborview Dental Searches");
  plan("C31", searchCo, { company_emails_found: "N/A" });
  net.searchItems = [{ type: "web_search_call" }, { type: "web_search_call", action: { type: "open_page" } }, { type: "web_search_call", action: { type: "search" } }];
  const searchRun = await runCompany(A, searchCo);
  net.searchItems = null;
  const runRec = await one(`SELECT response FROM enrich_cell_runs WHERE row_id = $1 AND column_key = 'email_extraction_claygent' ORDER BY id DESC LIMIT 1`, [searchRun.rowId]);
  check("a web_search_call with no action counts as a search, an open_page does not", runRec?.response?.web_searches === 2, JSON.stringify(runRec?.response));
  check("... and the call's cost is counted from its usage", typeof runRec?.response?.cost_usd === "number" && runRec.response.cost_usd > 0);
  const mem = await one(`SELECT key FROM enrich_memory WHERE kind = 'companys_website_v1' AND row_id = $1`, [c3b.rowId]);
  check("a remembered AI answer is keyed by the model and the prompt, hashed (enrich_memory's key)", /^sha256:[0-9a-f]{64}$/.test(mem?.key ?? ""), mem?.key);
  const twoOffices = company("offices", "Harborview Dental Offices", { website: null, domain: null });
  const officeB = { ...twoOffices, id: `pvtest-${RUN}-o-${++seq}`, location: { headquarter: PEORIA, locations: [PEORIA] } };
  await runCompany(A, twoOffices);
  await runCompany(A, officeB);
  check("two offices of one company each pay for C#24 (its prompt names the office)", openaiFor("C24", twoOffices) === 2);
  const swapped = settingsWith({ spend_caps: HIGH_CAPS, models: { ...BASE_ROWS.find((r) => r.key === "models")?.value, companys_website: { model: "gpt-6-luna-test", max_searches: 3 } } });
  const swapB = await runCompany(B, { ...noDomain, id: `pvtest-${RUN}-s-${++seq}` }, { settings: swapped });
  const sameB = await runCompany(B, { ...listing, id: `pvtest-${RUN}-t-${++seq}` });
  check("another client's row for the same office reuses the answer with the same model, and pays again with another",
    openaiFor("C24", noDomain) === 2 && net.bodies.some((x) => x?.model === "gpt-6-luna-test") && /^Reused/.test(sameB.cells.companys_website?.note ?? "") && swapB.cells.companys_website?.status === "done",
    JSON.stringify({ calls: openaiFor("C24", noDomain), note: sameB.cells.companys_website?.note }));

  section("C11. Quirks, verbatim");
  const canada = await runCompany(A, company("maple", "Maple Dental", { domain: `maple-${RUN}.ca`, website: `https://www.maple-${RUN}.ca` }));
  check("quirk 6: \".ca\" in C#26's list drops a Canadian website", !valueOf(canada.cells, "use_website") && canada.s.outcome === "No working website" && net.calls.refused === 0);
  check("quirk 10: C#24 joins the city and the state with no space", /place=SpringfieldIL;/.test(c24Body?.input ?? ""), (c24Body?.input ?? "").slice(0, 160));
  const heldNoDomain = company("held2", "Harborview Dental Held Two", { website: null, domain: null });
  await lead(`kate@${dom("held2")}`, { company: nameOf(heldNoDomain), email_type: "personal", state: "IL", first_name: "Kate", last_name: "Held" });
  const q15 = await runCompany(A, heldNoDomain);
  check("quirk 15: C#24 has no SAFE TO RUN clause, so a held company still pays for its website search", valueOf(q15.cells, "safe_to_run") === false && openaiFor("C24", heldNoDomain) === 1);
  const p8 = (await one(`SELECT run_if FROM enrich_columns WHERE table_id = $1 AND key = 'lookup_company_data'`, [tables[A].people])).run_if;
  check("quirk 14: P#8's run condition keeps its single \"|\"", p8 === "!!{{full_name}} | !!{{company_website}}", p8);
  return { c3a, c4a, c4b, c5a, c6, cp, cp2, pCo };
}

// ── D. Projections and listing ──────────────────────────────────────────────

async function partD(c) {
  section("D1. enrich_contacts");
  const inboxRows = await all(`SELECT r.id FROM enrich_rows r WHERE r.table_id = ANY($1::uuid[]) AND r.run_status IN ('done', 'waiting', 'error')`, [[tables[A].inboxes, tables[B].inboxes]]);
  const contacts = await all(`SELECT row_id FROM enrich_contacts WHERE kind = 'general' AND row_id = ANY($1::bigint[])`, [inboxRows.map((r) => r.id)]);
  check("one summary per finished inbox row", inboxRows.length > 10 && contacts.length === inboxRows.length, `${contacts.length} of ${inboxRows.length}`);
  const s = contactSummary("person", { person_outcome: "Approved email", use_work_email: "A@B.example", question: "how do you ...?", track: "ceo", stage: "bought", company_row: "12", rank: "2" });
  check("a contact's verdict, usable and has_question from its row's values", s.verdict === "approved" && s.usable && s.has_question && s.email === "a@b.example" && s.company_row_id === 12 && s.rank === 2);

  section("D2. Listing");
  const listedOf = async (rowId) => (await summaryOf(rowId))?.listed === true;
  const peopleOnly = company("ponly", "Lakeview People Only");
  plan("C31", peopleOnly, { company_emails_found: "N/A" });
  const po = await runCompany(P, peopleOnly);
  check("no usable email: not listed", (await summaryOf(po.rowId)).listed === false && (await summaryOf(po.rowId)).outcome === "No general email found");
  net.reoon.set(at("ponly", "pat"), "safe");
  const pat = await addPersonRow(P, { companyRowId: po.rowId, key: `pvtest-pat-${RUN}`, person: madeUpPerson("Pat", "Person", peopleOnly), email: at("ponly", "pat"), website: valueOf(po.cells, "use_website") });
  const patW = await work(pat, { settings: SP });
  const patC = await one(`SELECT * FROM enrich_contacts WHERE row_id = $1`, [pat]);
  check("a bought person's email checked by P#11 to P#56: Approved email, usable", patW.values.person_outcome === "Approved email" && patC?.usable === true && patC.verdict === "approved" && patC.email === at("ponly", "pat") && patC.track === "operations" && patC.found_by === "aiark", JSON.stringify({ outcome: patW.values.person_outcome, contact: patC }));
  check("people only: listed, with people emails", (await listedOf(po.rowId)) && (await summaryOf(po.rowId)).outcome === "Has people emails" && (await summaryOf(po.rowId)).people_emails === 1);
  check("the People row's lead fields come from the company row (P#8's record)", patW.values.company === nameOf(peopleOnly) && patW.values.use_domain === dom("ponly") && patW.values.category === "dental" && patW.values.use_address === "100 Main Street, Springfield, IL 62701", JSON.stringify({ company: patW.values.company, domain: patW.values.use_domain, address: patW.values.use_address }));
  check("a general email only: listed (C4)", (await listedOf(c.c4b.rowId)) && (await summaryOf(c.c4b.rowId)).outcome === "Has a general email");
  net.reoon.set(at("aimail", "mia"), "safe");
  const mia = await addPersonRow(A, { companyRowId: c.c4b.rowId, key: `pvtest-mia-${RUN}`, person: madeUpPerson("Mia", "Both", { summary: { name: `Harborview Dental Mail ${RUN}` }, link: { domain: dom("aimail") } }), email: at("aimail", "mia"), website: `https://www.${dom("aimail")}` });
  await work(mia);
  check("both: listed, with general and people emails", (await summaryOf(c.c4b.rowId)).outcome === "General and people emails");
  check("held only: listed as Already in the database (C4)", (await summaryOf(c.c4a.rowId)).outcome === "Already in the database" && (await listedOf(c.c4a.rowId)));
  const waitingCo = company("wco", "Lakeview Waiting");
  const wco = await runCompany(P, waitingCo, { env: { ENRICH_REOON_API_KEY: KEYS.ENRICH_REOON_API_KEY } });
  check("a company row waiting on a key: Waiting for a key, not listed", wco.w.status === "waiting" && (await summaryOf(wco.rowId)).outcome === "Waiting for a key" && !(await listedOf(wco.rowId)));
  net.reoon.set(at("wco", "wes"), "safe");
  const wes = await addPersonRow(P, { companyRowId: wco.rowId, key: `pvtest-wes-${RUN}`, person: madeUpPerson("Wes", "Waits", waitingCo), email: at("wco", "wes"), website: `https://www.${dom("wco")}` });
  await work(wes, { settings: SP });
  check("... with an approved person: listed (its passes cells are known)", await listedOf(wco.rowId), (await summaryOf(wco.rowId))?.outcome);
  const twin = { ...company("aimail", "Harborview Dental Mail Twin", { email: at("aimail", "office") }) };
  const tw = await runCompany(A, twin);
  check("the same company and office twice: listed once, the second Listed under another row, at no cost",
    !(await listedOf(tw.rowId)) && (await summaryOf(tw.rowId)).outcome === "Listed under another row" && tw.w.paid.reoon + tw.followers.reduce((n, f) => n + f.paid.reoon, 0) === 0,
    (await summaryOf(tw.rowId))?.outcome);

  section("D3. People and inbox rows are never projected as companies; v1 rows are never worked");
  const wrong = await one(`SELECT count(*)::int AS n FROM enrich_companies WHERE table_id = ANY($1::uuid[])`, [Object.values(tables).flatMap((x) => [x.inboxes, x.people])]);
  const peopleRows = await all(`SELECT id FROM enrich_rows WHERE table_id = ANY($1::uuid[]) AND run_status IN ('done', 'waiting', 'error')`, [Object.values(tables).map((x) => x.people)]);
  const peopleContacts = await one(`SELECT count(*)::int AS n FROM enrich_contacts WHERE row_id = ANY($1::bigint[]) AND kind = 'person'`, [peopleRows.map((r) => r.id)]);
  check("no inbox or People row in enrich_companies; every finished People row in enrich_contacts", wrong.n === 0 && peopleRows.length > 3 && peopleContacts.n === peopleRows.length, JSON.stringify({ wrong: wrong.n, people: peopleRows.length, contacts: peopleContacts.n }));
  const v1Tag = tag("V1");
  await pool.query(`INSERT INTO client_tags (tag, name) VALUES ($1, 'Pipeline test V1')`, [v1Tag]);
  const { rows: [v1] } = await pool.query(`INSERT INTO enrich_tables (client_tag, kind, name, template) VALUES ($1, 'companies', 'Companies (pipeline)', 'companies_v1') RETURNING id`, [v1Tag]);
  const { rows: [v1row] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, 'aiark:pvtest-v1', 'queued') RETURNING id`, [v1.id]);
  const cl = await pool.connect();
  let claimed = [];
  try {
    await cl.query("BEGIN");
    claimed = (await cl.query(WORKER_SQL.claim, [randomUUID(), 100_000, ["companies_v1"]])).rows.map((r) => Number(r.id));
  } finally {
    await cl.query("ROLLBACK");
    cl.release();
  }
  check("the worker's claim never takes a row of a companies_v1 table", !claimed.includes(Number(v1row.id)) && (await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [v1row.id])).run_status === "queued");

  section("D5. Nothing reaches the lead database");
  const leadCount = await one(`SELECT count(*)::int AS n FROM leads`);
  const pushCount = await one(`SELECT count(*)::int AS n FROM push_items`);
  check("leads and push_items: only the test's own made-up leads were added", leadCount.n === baseline.leads + created.leads && pushCount.n === baseline.push, JSON.stringify({ leads: leadCount.n, base: baseline.leads, ours: created.leads }));
}

// ── E. The email finders and Enrichley ──────────────────────────────────────

async function partE() {
  const finderCo = company("finder", "Lakeview Finders");
  plan("C31", finderCo, { company_emails_found: "N/A" });
  const fc = await runCompany(P, finderCo);
  const site = valueOf(fc.cells, "use_website");
  const person = (first, last, opts) => madeUpPerson(first, last, finderCo, opts);
  const addNoEmail = (first, last, opts = {}) => addPersonRow(P, { companyRowId: fc.rowId, key: `pvtest-${first.toLowerCase()}-${RUN}`, person: person(first, last, opts), stage: "no_email", website: opts.website === undefined ? site : opts.website });

  section("E1. Without their keys");
  const nora = await addNoEmail("Nora", "Nokey");
  const n1 = await work(nora, { settings: SP });
  const needs = (k) => n1.cell(k)?.status === "skipped" ? n1.cell(k).note : `${n1.cell(k)?.status}: ${n1.cell(k)?.note}`;
  check("each finder shows the key it needs, in the originals' order",
    needs("find_work_email_findymail") === absentKeyNote("FINDYMAIL_API_KEY") && needs("find_work_email_prospeo") === absentKeyNote("PROSPEO_API_KEY") &&
      needs("find_work_email_anymail_finder") === absentKeyNote("ANYMAIL_FINDER_API_KEY") && needs("find_work_email_from_linkedin_url_findymail") === absentKeyNote("FINDYMAIL_API_KEY") &&
      needs("find_work_email_and_enrich_person_from_linkedin_url") === absentKeyNote("PROSPEO_API_KEY") && needs("find_work_email_from_linkedin_url_anymail_finder") === absentKeyNote("ANYMAIL_FINDER_API_KEY"),
    JSON.stringify(["find_work_email_findymail", "find_work_email_prospeo", "find_work_email_anymail_finder", "find_work_email_from_linkedin_url_findymail"].map(needs)));
  check("... and never makes the row wait: it ends done, No email, with no call and no run record",
    n1.status === "done" && n1.values.person_outcome === "No email (AI Ark found none)" && n1.calls === 0 && ["findymail", "prospeo", "anymail", "enrichley"].every((v) => net.calls[v] === 0) && n1.runs.length === 0,
    JSON.stringify({ status: n1.status, outcome: n1.values.person_outcome, calls: n1.calls }));
  check("the Anymail checks that read nothing don't run", n1.cell("validate_email_anymail_finder_find_work_email")?.note === "Run condition not met" && n1.cell("validate_email_anymail_finder_from_linkedin")?.note === "Run condition not met");

  section("E2. With their keys (made up), against stubbed vendors");
  const fiona = await addNoEmail("Fiona", "Findy");
  net.vendors.findymail.set(`Fiona Findy`, `fiona@${dom("finder")}`);
  const f1 = await work(fiona, { env: { ...KEYS, FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY }, settings: SP });
  const fReq = net.requests.find((x) => x.vendor === "findymail");
  check("Findymail by name and domain: its request, and its answer read as the original reads it (.email)",
    fReq?.path === "/api/search/name" && fReq.auth === `Bearer ${FINDER_KEYS.FINDYMAIL_API_KEY}` && fReq.body?.name === "Fiona Findy" && fReq.body.domain === dom("finder") && f1.values.find_work_email_findymail?.email === `fiona@${dom("finder")}`,
    JSON.stringify({ req: { ...fReq, auth: fReq?.auth ? "set" : null }, value: f1.values.find_work_email_findymail }));
  check("... into Valid Work Email and Use Work Email, approved with no Reoon check, as in the original",
    f1.values.valid_work_email === `fiona@${dom("finder")}` && f1.values.use_work_email === `fiona@${dom("finder")}` && f1.values.person_outcome === "Approved email" && !net.verified.includes(`fiona@${dom("finder")}`) && f1.cell("find_work_email_prospeo")?.note === "Run condition not met");
  check("... and the company is listed with a person's email", (await summaryOf(fc.rowId)).outcome === "Has people emails");
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [fiona]);
  const findyCalls = net.calls.findymail;
  await work(fiona, { env: { ...KEYS, FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY }, settings: SP });
  check("a second pass makes no repeat call (the cell's cache)", net.calls.findymail === findyCalls);
  const paul = await addNoEmail("Paul", "Prospect");
  net.vendors.prospeo.set("Paul Prospect", `paul@${dom("finder")}`);
  const p1 = await work(paul, { env: { ...KEYS, PROSPEO_API_KEY: FINDER_KEYS.PROSPEO_API_KEY }, settings: SP });
  const pReq = net.requests.find((x) => x.vendor === "prospeo");
  check("Prospeo after Findymail found nothing (its key absent here): .email filled from Enrich Person",
    pReq?.path === "/enrich-person" && pReq.auth === FINDER_KEYS.PROSPEO_API_KEY && pReq.body?.data?.full_name === "Paul Prospect" && pReq.body.data.company_website === dom("finder") && pReq.body.only_verified_email === true &&
      p1.values.find_work_email_prospeo?.email === `paul@${dom("finder")}` && p1.values.use_work_email === `paul@${dom("finder")}`,
    JSON.stringify({ body: pReq?.body, value: p1.values.find_work_email_prospeo }));
  const amy = await addNoEmail("Amy", "Anymail");
  net.vendors.anymail.set("Amy Anymail", { email: `amy@${dom("finder")}`, validation: "valid" });
  const a1 = await work(amy, { env: { ...KEYS, ANYMAIL_FINDER_API_KEY: FINDER_KEYS.ANYMAIL_FINDER_API_KEY }, settings: SP });
  const aReq = net.requests.find((x) => x.vendor === "anymail");
  check("Anymail Finder: the original's request as compiled, the Authorization header the key itself",
    aReq?.path === "/v5.1/fixture/person" && aReq.auth === FINDER_KEYS.ANYMAIL_FINDER_API_KEY && aReq.body?.full_name === "Amy Anymail" && aReq.body.domain === dom("finder") && aReq.body.company_name === nameOf(finderCo),
    JSON.stringify({ path: aReq?.path, body: aReq?.body }));
  check("... its answer kept as sent: P#50 reads results.email when results.validation is valid; P#49 shows the Enrichley key it needs",
    a1.values.valid_work_email === `amy@${dom("finder")}` && a1.values.use_work_email === `amy@${dom("finder")}` && a1.cell("validate_email_anymail_finder_find_work_email")?.note === absentKeyNote("ENRICHLEY_API_KEY"));
  const una = await addNoEmail("Una", "Unknown");
  net.vendors.anymail.set("Una Unknown", { email: `una@${dom("finder")}`, validation: "unknown" });
  net.vendors.enrichley.set(`una@${dom("finder")}`, { valid: true, result: "catch_all_validated" });
  const u1 = await work(una, { env: { ...KEYS, ANYMAIL_FINDER_API_KEY: FINDER_KEYS.ANYMAIL_FINDER_API_KEY, ENRICHLEY_API_KEY: FINDER_KEYS.ENRICHLEY_API_KEY }, settings: SP });
  const eReq = net.requests.find((x) => x.vendor === "enrichley");
  check("an Anymail address not valid: Enrichley (P#49) checks it, and its answer (.valid, .email) decides",
    eReq?.path === "/api/v1/validate-single-email" && eReq.auth === FINDER_KEYS.ENRICHLEY_API_KEY && eReq.body?.email === `una@${dom("finder")}` && u1.values.validate_email_anymail_finder_find_work_email?.valid === true && u1.values.valid_work_email === `una@${dom("finder")}`,
    JSON.stringify({ value: u1.values.validate_email_anymail_finder_find_work_email, valid: u1.values.valid_work_email }));
  const lena = await addNoEmail("Lena", "Linked", { website: null });
  net.vendors.findymail.set(`https://linkedin.${HOST}/in/lena-${RUN}`, `lena@${dom("finder")}`);
  const l1 = await work(lena, { env: { ...KEYS, FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY }, settings: SP });
  const lReq = net.requests.filter((x) => x.vendor === "findymail").at(-1);
  check("no domain for the name search: Findymail by LinkedIn URL (P#51), read as .email into Use Work Email",
    lReq?.path === "/api/search/business-profile" && lReq.body?.linkedin_url === `https://linkedin.${HOST}/in/lena-${RUN}` && l1.cell("find_work_email_findymail")?.note === "Run condition not met" && l1.values.use_work_email === `lena@${dom("finder")}`,
    JSON.stringify({ path: lReq?.path, use: l1.values.use_work_email, p46: l1.cell("find_work_email_findymail")?.note }));
  // The AI people searches write "N/A" for a link they did not find: no finder is sent that as a link (2026-12-01).
  check("linkedinLink: a LinkedIn web address is a link; N/A, none, a blank or another site's address is not",
    linkedinLink("https://www.linkedin.com/in/someone") === "https://www.linkedin.com/in/someone" && linkedinLink("www.linkedin.com/in/someone") === "www.linkedin.com/in/someone" &&
      linkedinLink(`https://linkedin.${HOST}/in/x`) !== "" && ["N/A", "n/a", "none", "Not found", "-", "", null, "https://www.facebook.com/someone"].every((v) => linkedinLink(v) === ""));
  const nadia = await addNoEmail("Nadia", "Nolink", { linkedin: "N/A" });
  const sentBefore = net.requests.length;
  const na1 = await work(nadia, { env: { ...KEYS, ...FINDER_KEYS }, settings: SP });
  const sentNa = net.requests.slice(sentBefore);
  const asLink = sentNa.filter((x) => x.body?.linkedin_url !== undefined || x.body?.data?.linkedin_url !== undefined);
  check("a LinkedIn field of N/A, the name searches finding nothing: the three LinkedIn finders send nothing and read as No LinkedIn URL, and the row ends done, not failed",
    asLink.length === 0 && sentNa.length > 0 && na1.status === "done" &&
      ["find_work_email_from_linkedin_url_findymail", "find_work_email_and_enrich_person_from_linkedin_url", "find_work_email_from_linkedin_url_anymail_finder"]
        .every((k) => na1.cell(k)?.status !== "error" && (na1.cell(k)?.status !== "empty" || na1.cell(k).note === "No LinkedIn URL")) &&
      na1.cell("find_work_email_from_linkedin_url_anymail_finder")?.note === "No LinkedIn URL",
    JSON.stringify({
      status: na1.status, sentAsLink: asLink.map((x) => x.vendor), sent: sentNa.map((x) => x.vendor),
      cells: Object.fromEntries(["find_work_email_from_linkedin_url_findymail", "find_work_email_and_enrich_person_from_linkedin_url", "find_work_email_from_linkedin_url_anymail_finder", "use_work_email"]
        .map((k) => [k, `${na1.cell(k)?.status}: ${na1.cell(k)?.note ?? ""}`])),
    }));
  net.vendorFail.findymail = 401;
  const rex = await addNoEmail("Rex", "Refused");
  const r1 = await work(rex, { env: { ...KEYS, FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY }, settings: SP });
  check("a vendor refusing the key: an error that is not tried again, naming the key but never its value",
    r1.cell("find_work_email_findymail")?.status === "error" && r1.cell("find_work_email_findymail").note === "Findymail refused FINDYMAIL_API_KEY (HTTP 401)" && r1.status === "error");
  // Findymail answers 422 to a domain it can't search (an IP address, linktr.ee): 48 people stopped there by 11-24 (2026-12-10).
  net.vendorFail.findymail = 422;
  const quinn = await addNoEmail("Quinn", "Unusable");
  net.vendors.prospeo.set("Quinn Unusable", `quinn@${dom("finder")}`);
  const q1 = await work(quinn, { env: { ...KEYS, FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY, PROSPEO_API_KEY: FINDER_KEYS.PROSPEO_API_KEY }, settings: SP });
  const qp46 = q1.cell("find_work_email_findymail");
  check("Findymail refusing the input (HTTP 422): no email from Findymail, so Prospeo (P#47) runs next and its address is used, and the row is not failed",
    qp46?.status === "empty" && /^Findymail could not use this input \(HTTP 422\)/.test(qp46.note ?? "") &&
      q1.values.find_work_email_prospeo?.email === `quinn@${dom("finder")}` && q1.values.use_work_email === `quinn@${dom("finder")}` && q1.status !== "error",
    JSON.stringify({ p46: `${qp46?.status}: ${qp46?.note ?? ""}`, prospeo: q1.values.find_work_email_prospeo, use: q1.values.use_work_email, status: q1.status }));
  // Anymail Finder answers 400 bad_request to a name it can't use (a name written without a space): 10 people stopped there by 12-10.
  net.vendorFail.anymail = { status: 400, body: { error: "bad_request", success: false, error_explained: 'The "full_name" should contain at least a first and last name.' } };
  const hana = await addNoEmail("Hana", "Hangul");
  net.vendors.anymail.set(`https://linkedin.${HOST}/in/hana-${RUN}`, { email: `hana@${dom("finder")}`, validation: "valid" });
  net.vendors.enrichley.set(`hana@${dom("finder")}`, { valid: true, result: "ok" });
  const h1 = await work(hana, { env: { ...KEYS, ANYMAIL_FINDER_API_KEY: FINDER_KEYS.ANYMAIL_FINDER_API_KEY, ENRICHLEY_API_KEY: FINDER_KEYS.ENRICHLEY_API_KEY }, settings: SP });
  const hp48 = h1.cell("find_work_email_anymail_finder");
  check("Anymail Finder refusing the name (HTTP 400 naming full_name): no email from it by name, so its LinkedIn search (P#53) runs next, Enrichley (P#54) checks that address and it is used, and the row is not failed",
    hp48?.status === "empty" && /^Anymail Finder could not use this input \(HTTP 400\): The "full_name"/.test(hp48.note ?? "") &&
      h1.values.use_work_email === `hana@${dom("finder")}` && h1.status !== "error",
    JSON.stringify({ p48: `${hp48?.status}: ${hp48?.note ?? ""}`, p53: `${h1.cell("find_work_email_from_linkedin_url_anymail_finder")?.status}`, use: h1.values.use_work_email, status: h1.status }));

  section("E3. Enrichley on general and personal addresses (G#41, P#13)");
  const enCo = company("enrich", "Harborview Dental Enrichley");
  reoon({ [at("enrich", "info")]: "role_account", [at("enrich", "contact")]: "catch_all" });
  net.vendors.enrichley.set(at("enrich", "info"), { valid: true, result: "ok" });
  net.vendors.enrichley.set(at("enrich", "contact"), { valid: false, result: "invalid" });
  plan("C31", enCo, { company_emails_found: `${at("enrich", "info")}, ${at("enrich", "contact")}` });
  const ec = await runCompany(A, enCo, { env: { ...KEYS, ENRICHLEY_API_KEY: FINDER_KEYS.ENRICHLEY_API_KEY } });
  const eo = (email) => valueOf(ec.inboxes.find((i) => valueOf(i.cells, "general_email") === email)?.cells ?? {}, "inbox_outcome");
  check("role_account, then Enrichley valid: Approved (G#42, G#44)", eo(at("enrich", "info")) === "Approved");
  check("catch_all, then Enrichley not valid: Rejected by Enrichley", eo(at("enrich", "contact")) === "Rejected by Enrichley");
  check("... and the result field (G#43) is Enrichley's", valueOf(ec.inboxes.find((i) => valueOf(i.cells, "general_email") === at("enrich", "contact"))?.cells ?? {}, "result") === "invalid");
  net.reoon.set(at("finder", "carla"), "catch_all");
  net.vendors.enrichley.set(at("finder", "carla"), { valid: true, result: "catch_all_validated" });
  const carla = await addPersonRow(P, { companyRowId: fc.rowId, key: `pvtest-carla-${RUN}`, person: person("Carla", "Catch"), email: at("finder", "carla"), website: site });
  const c1 = await work(carla, { env: { ...KEYS, ENRICHLEY_API_KEY: FINDER_KEYS.ENRICHLEY_API_KEY }, settings: SP });
  check("a person's catch-all email: P#13 checks it, P#14 approves it, P#15 takes it", c1.values.enrichly_stamp_of_approval === true && c1.values.final_validated_email === at("finder", "carla") && c1.values.person_outcome === "Approved email");
  const carlaNoKey = await addPersonRow(P, { companyRowId: fc.rowId, key: `pvtest-carl-${RUN}`, person: person("Carl", "Catch"), email: at("finder", "carl"), website: site });
  net.reoon.set(at("finder", "carl"), "catch_all");
  const cn = await work(carlaNoKey, { settings: SP });
  check("... without the key: Waiting for Enrichley, and the row ends done", cn.values.person_outcome === "Waiting for Enrichley" && cn.status === "done" && cn.cell("enrichly_validation")?.note === absentKeyNote("ENRICHLEY_API_KEY"));

  section("E4. The keys stay out of every cell and run record, and their rows come back when a key is set");
  const leaked = await one(
    `SELECT count(*)::int AS n FROM (
       SELECT value::text || coalesce(note, '') AS t FROM enrich_cells WHERE table_id = ANY($1::uuid[])
       UNION ALL
       SELECT coalesce(request::text, '') || coalesce(response::text, '') || coalesce(error, '') FROM enrich_cell_runs r JOIN enrich_rows x ON x.id = r.row_id WHERE x.table_id = ANY($1::uuid[])
     ) s WHERE ${Object.values(FINDER_KEYS).map((_, i) => `strpos(s.t, $${i + 2}) > 0`).join(" OR ")}`,
    [Object.values(tables).flatMap((x) => [x.companies, x.inboxes, x.people]), ...Object.values(FINDER_KEYS)]
  );
  check("no made-up key in any cell or run record", leaked.n === 0, `${leaked.n} found`);
  const elsewhere = await one(
    `SELECT count(*)::int AS n FROM enrich_cells c JOIN enrich_tables t ON t.id = c.table_id
      WHERE t.template IS NOT NULL AND c.status = 'skipped' AND c.note = ANY($1::text[]) AND NOT starts_with(t.client_tag, $2)`,
    [OPTIONAL_KEYS.map(absentKeyNote), PREFIX]
  );
  if (elsewhere.n) {
    check("no other client's rows wait on a key (the re-queue would take them too)", false, `${elsewhere.n} cells`);
  } else {
    const none = await requeueRowsForHeldKeys(pool, {}, { keys: OPTIONAL_KEYS, noteOf: absentKeyNote });
    const withFindy = await requeueRowsForHeldKeys(pool, { FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY }, { keys: OPTIONAL_KEYS, noteOf: absentKeyNote, pageSize: 2 });
    const noraNow = await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [nora]);
    check("with no key held, nothing is queued again; with Findymail's set, the rows its steps skipped are",
      none.queued === 0 && withFindy.queued >= 2 && noraNow.run_status === "queued" && JSON.stringify(withFindy.keys) === '["FINDYMAIL_API_KEY"]',
      JSON.stringify({ none, withFindy, nora: noraNow.run_status }));
    net.vendors.findymail.set("Nora Nokey", `nora@${dom("finder")}`);
    const n2 = await work(nora, { env: { ...KEYS, FINDYMAIL_API_KEY: FINDER_KEYS.FINDYMAIL_API_KEY }, settings: SP });
    check("... and then the step runs", n2.values.use_work_email === `nora@${dom("finder")}` && n2.values.person_outcome === "Approved email");
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE table_id = ANY($1::uuid[]) AND run_status = 'queued'`, [Object.values(tables).flatMap((x) => [x.companies, x.inboxes, x.people])]);
  }
}

// ── F. Personalisation ──────────────────────────────────────────────────────

// ── L. A Find People from LinkedIn (Clay) row ───────────────────────────────

async function partL() {
  section("L. A Find People from LinkedIn (Clay) row (158): P#1 from Clay's record, Current Employer never runs, the database check first, then the finders");
  // A Clay people pull (as scripts/lib/clay/runs.mjs keeps it): its keywords' whole union, read through each row's clay_run.
  const pull = randomUUID();
  await pool.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, status, size_requested, table_id, companies_table_id, filters, finished_at)
     VALUES ($1, $2, 'people', 'demo', 'done', 25, $3, $4, $5, now())`,
    [pull, P, tables[P].people, tables[P].companies, JSON.stringify({ keywords: { union: ["pvclaypeopleword"] } })]
  );
  const coName = `Clay People Co ${RUN}`;
  const clayPerson = (first, last, over = {}) => ({
    clay_profile_id: `pv${RUN}${first}`.replace(/[^A-Za-z0-9]/g, ""),
    name: `${first} ${last}`, first_name: first, last_name: last,
    linkedin_url: `https://linkedin.${HOST}/in/${first.toLowerCase()}-clay-${RUN}`,
    location: { name: "Springfield, Illinois, United States", city: "Springfield", state_or_province: "Illinois" },
    matched_experiences: [{ company: coName, title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2021-01", end_date: null, company_domain: dom("claypco"), is_current: true }],
    ...over,
  });
  // The person's company row as the pull builds it from the job (free), not worked yet: no use_domain of its own.
  const coInputs = personCompanyInputs(clayPerson("Any", "One"), { runId: pull, clientTag: P });
  const { rows: [coRow] } = await pool.query(
    `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`,
    [tables[P].companies, `clay-co:${dom("claypco")}`]
  );
  await pool.query(
    `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
     SELECT $1, kv.key, $2, 'done', to_jsonb(kv.value), left(kv.value, 300) FROM jsonb_each_text($3::jsonb) AS kv`,
    [coRow.id, tables[P].companies, JSON.stringify(coInputs)]
  );
  const addClayPerson = async (rec) => {
    const inputs = { ...clayPersonInputs(rec, { runId: pull, clientTag: P, track: "facility_office", rank: 0 }), company_row: String(coRow.id) };
    const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [tables[P].people, `clay:${inputs.person_clay_id}`]);
    for (const [k, v] of Object.entries(inputs)) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [r.id, k, tables[P].people, JSON.stringify(v)]);
    }
    return Number(r.id);
  };
  // Profile reads on (the paid Current Employer step's switch), OpenAI's key and every finder's key held: only the row decides.
  const cpBase = BASE_ROWS.find((r) => r.key === "company_pipeline")?.value ?? {};
  const SL = settingsWith({
    spend_caps: HIGH_CAPS, people_pipeline: { enabled: true, tags: [P, Q], ai_searches: true },
    company_pipeline: { ...cpBase, enabled: true, tags: [P], linkedin_profile_reads: true },
  });
  const env = { ...KEYS, ...FINDER_KEYS };
  const p27 = (who) => net.asked.filter((x) => x.marker === "P27" && x.who === who).length;
  const finderCalls = () => net.calls.findymail + net.calls.prospeo + net.calls.anymail + net.calls.enrichley;

  const cleo = clayPerson("Cleo", "Clayfound");
  net.vendors.findymail.set("Cleo Clayfound", `cleo@${dom("claypco")}`);
  const c1 = await work(await addClayPerson(cleo), { env, settings: SL });
  check("P#1 holds Clay's record as the originals read it, so full name, title, LinkedIn URL and company are filled from it",
    c1.values.full_name === "Cleo Clayfound" && c1.values.title === "Facilities Manager" && c1.values.person_linkedin_url === cleo.linkedin_url && c1.values.company === coName &&
      JSON.stringify(Object.entries(c1.values.find_people_from_linkedin_company_url ?? {}).sort()) === JSON.stringify(Object.entries(personSourceObject(cleo)).sort()),
    JSON.stringify({ name: c1.values.full_name, title: c1.values.title, url: c1.values.person_linkedin_url, company: c1.values.company }));
  check("the paid Current Employer web search (P#27) does not run with P#1 filled, though its switch is on and OpenAI's key is held",
    c1.cell("current_employer")?.status === "skipped" && c1.cell("current_employer")?.note === "Run condition not met" && p27("Cleo Clayfound") === 0,
    JSON.stringify({ cell: c1.cell("current_employer"), asked: p27("Cleo Clayfound") }));
  const fReq = net.requests.filter((x) => x.vendor === "findymail").at(-1);
  check("a new person goes through the email finders as usual: Findymail by name at the job's domain, Approved email",
    fReq?.body?.name === "Cleo Clayfound" && fReq.body.domain === dom("claypco") && c1.values.use_work_email === `cleo@${dom("claypco")}` && c1.values.person_outcome === "Approved email",
    JSON.stringify({ req: fReq?.body, outcome: c1.values.person_outcome, use: c1.values.use_work_email }));

  const rita = clayPerson("Rita", "Runsce", { matched_experiences: [] });
  const r1 = await work(await addClayPerson(rita), { env, settings: SL });
  check("... the same row with no current job in P#1: Current Employer runs (an OpenAI call), so it is P#1 that keeps it from running",
    r1.cell("current_employer")?.status !== "skipped" && p27("Rita Runsce") === 1, JSON.stringify({ cell: r1.cell("current_employer")?.status, asked: p27("Rita Runsce") }));

  // Held under another company name, so only his likely address at the job's domain finds him (not the name-and-company check).
  await lead(`hank.heldclay@${dom("claypco")}`, { company: `Another Name ${RUN}`, email_type: "personal", state: "IL", first_name: "Hank", last_name: "Heldclay", title: "Facilities Manager" });
  net.vendors.findymail.set("Hank Heldclay", `hank.heldclay@${dom("claypco")}`);
  const before = finderCalls();
  const h1 = await work(await addClayPerson(clayPerson("Hank", "Heldclay")), { env, settings: SL });
  check("a person already in the lead database: the database check (P#4) finds their likely address at the job's domain, though their company row is not worked yet; no finder runs",
    h1.values.in_database?.lead_id && h1.values.in_database?.matched_on === "likely address" && h1.values.safe_to_run === false && h1.values.person_outcome === "Already in the database" &&
      finderCalls() === before && p27("Hank Heldclay") === 0,
    JSON.stringify({ db: h1.values.in_database, safe: h1.values.safe_to_run, outcome: h1.values.person_outcome, calls: finderCalls() - before }));

  net.vendors.findymail.set("Otto Outside", `otto@${dom("claypco")}`);
  const before2 = finderCalls();
  const o1 = await work(await addClayPerson(clayPerson("Otto", "Outside", {
    location: { name: "Bismarck, North Dakota, United States", city: "Bismarck", state_or_province: "North Dakota" },
  })), { env, settings: SL });
  check("a Clay person outside the client's area: no finder, Reoon or Enrichley runs (the spend gate an upload's rows have), Outside the client's area",
    o1.values.in_area === false && o1.values.person_outcome === "Outside the client's area" && finderCalls() === before2 &&
      o1.cell("find_work_email_findymail")?.note === "Run condition not met", JSON.stringify({ area: o1.values.in_area, outcome: o1.values.person_outcome, calls: finderCalls() - before2 }));

  net.vendors.findymail.set("Kim Keyword", `kim@${dom("claypco")}`);
  const before3 = finderCalls();
  const k1 = await work(await addClayPerson(clayPerson("Kim", "Keyword", {
    matched_experiences: [{ company: `Pvclaypeopleword Supplies ${RUN}`, title: "Owner", location: "Springfield, Illinois", end_date: null, company_domain: dom("claypco"), is_current: true }],
  })), { env, settings: SL });
  check("a keyword the Clay pull kept, in the person's company: Excluded by the client's rules (the pull's keywords, through clay_run), no finder runs",
    /Clay pull's excluded keyword "pvclaypeopleword"/.test(k1.cell("rule_match")?.note ?? "") && k1.values.person_outcome === "Excluded by the client's rules" && finderCalls() === before3,
    JSON.stringify({ rule: k1.cell("rule_match"), outcome: k1.values.person_outcome, calls: finderCalls() - before3 }));

  // The company row built from the job, worked as any company row: the places Clay gave for the person, any counting.
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [coRow.id]);
  const cw = await work(Number(coRow.id), { env: KEYS, settings: SL });
  const office = cw.cell("office");
  check("the company row built from a person's job: inside by the place Clay gave for the person (worded as Clay's, no head office claimed), the pull's keywords checked",
    office?.value?.inside === true && office.value.hq === false && /A place Clay gave for one of its people/.test(office.note ?? "") &&
      /Clay pull's 1 excluded keywords/.test(cw.cell("rule_match")?.note ?? ""), JSON.stringify({ office, rule: cw.cell("rule_match") }));

  section("L2. Run 2's rows (Find People from LinkedIn (Clay): at its companies): judged by the office of the company asked about (D13); the database check before the finders");
  // A run-2 pull (as scripts/lib/clay/runs.mjs keeps it): phase at_companies, its keywords' whole union.
  const pull2 = randomUUID();
  await pool.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, status, size_requested, table_id, companies_table_id, filters, finished_at)
     VALUES ($1, $2, 'people', 'demo', 'done', 25, $3, $4, $5, now())`,
    [pull2, P, tables[P].people, tables[P].companies, JSON.stringify({ phase: "at_companies", keywords: { union: ["pvclaypeopleword"] } })]
  );
  // The company asked about: one of the client's rows its pipeline judged inside (its office cell as client_office
  // answers it: Springfield, the client's one city), its domain worked out. Run 2 asks only about such rows.
  const r2Domain = dom("clayrtwo");
  const r2Name = `Clay Rtwo Facilities ${RUN}`;
  const r2Offices = JSON.stringify([{ ...SPRINGFIELD, hq: true }]);
  const r2Office = await COMPANY_ACTIONS.client_office.run({ inputs: { offices: r2Offices }, table: { client_tag: P }, row: null, db: pool });
  const { rows: [r2Row] } = await pool.query(
    `INSERT INTO enrich_rows (table_id, row_key, search_text, run_status) VALUES ($1, $2, '', 'done') RETURNING id`, [tables[P].companies, `pvtest-rtwo:${RUN}`]
  );
  const r2Cells = { company: r2Name, domain: r2Domain, website: `https://${r2Domain}`, offices: r2Offices, client_tag: P, office: r2Office.value, in_area: true, use_domain: r2Domain };
  for (const [k, v] of Object.entries(r2Cells)) {
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [r2Row.id, k, tables[P].companies, JSON.stringify(v)]);
  }
  // A person Clay found there, in Clay's real shape (the pilot probe): the job's company by its name only (here with a
  // ", LLC" Clay may add), no company_domain, no is_current.
  const r2Person = (first, last, location) => ({
    clay_profile_id: `pvr2${RUN}${first}`.replace(/[^A-Za-z0-9]/g, ""),
    name: `${first} ${last}`, first_name: first, last_name: last,
    linkedin_url: `https://linkedin.${HOST}/in/${first.toLowerCase()}-rtwo-${RUN}`,
    location,
    matched_experiences: [{ company: `${r2Name}, LLC`, title: "Facilities Manager", location: "Springfield, Illinois", start_date: "2021-03", end_date: "" }],
  });
  /** Its People row as the Clay engine writes a run-2 person (runs.mjs sortPeople: matchedJobAt, then the overrides). */
  const addRunTwoPerson = async (rec) => {
    const m = matchedJobAt(rec, [{ row_id: Number(r2Row.id), domain: r2Domain, name: r2Name }], { askedCurrent: true });
    const inputs = {
      ...clayPersonInputs(rec, {
        runId: pull2, clientTag: P, track: "facility_office", rank: 0, source: CLAY_LABELS.peopleAtCompanies, job: m.job, written: officePlaceOf(r2Office.value),
        website: `https://${r2Domain}`,
      }),
      company_row: String(m.target?.row_id ?? ""),
    };
    const { rows: [r] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, search_text) VALUES ($1, $2, '') RETURNING id`, [tables[P].people, `clay:${inputs.person_clay_id}`]);
    for (const [k, v] of Object.entries(inputs)) {
      await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [r.id, k, tables[P].people, JSON.stringify(v)]);
    }
    return { rowId: Number(r.id), m, inputs };
  };
  const chicago = { name: "Chicago, Illinois, United States", city: "Chicago", state_or_province: "Illinois" };
  check("the company asked about is inside by its office (Springfield), as client_office answers it, and Clay's person is matched back to it by name",
    r2Office.value?.inside === true && officePlaceOf(r2Office.value)?.city === "Springfield" &&
      matchedJobAt(r2Person("Any", "One", chicago), [{ row_id: Number(r2Row.id), domain: r2Domain, name: r2Name }], { askedCurrent: true }).tier === "name",
    JSON.stringify(r2Office.value));

  // The order the People table works a row in: the database check, then safe_to_run (which reads it), then the finders
  // (each run only when safe_to_run is true).
  const pcols = await all(`SELECT key, position, run_if FROM enrich_columns WHERE table_id = $1`, [tables[P].people]);
  const pc = (k) => pcols.find((c) => c.key === k);
  const finders = ["find_work_email_findymail", "find_work_email_prospeo", "find_work_email_anymail_finder"];
  check("the People table's order: the database check (P#4), then safe_to_run (P#5, which reads it), then each finder, only when safe_to_run is true",
    pc("in_database")?.position < pc("safe_to_run")?.position && finders.every((k) => pc(k) && pc("safe_to_run").position < pc(k).position && String(pc(k).run_if ?? "").includes("{{safe_to_run}} === true")),
    JSON.stringify(pcols.filter((c) => ["in_database", "safe_to_run", ...finders].includes(c.key)).map((c) => [c.key, c.position, String(c.run_if ?? "").slice(0, 160)])));

  net.vendors.findymail.set("Lena Livesfar", `lena@${r2Domain}`);
  const beforeL = finderCalls();
  const lena = await addRunTwoPerson(r2Person("Lena", "Livesfar", chicago));
  const l1 = await work(lena.rowId, { env, settings: SL });
  check("a run-2 person living in Chicago (outside the client's one city), at the company asked about: written at its office, so Inside the client's area (D13)",
    lena.inputs.written_city === "Springfield" && lena.inputs.written_state === "Illinois" && lena.inputs.person_city === "Chicago" && l1.values.in_area === true &&
      l1.values.city === "Springfield" && l1.values.person_city === "Chicago" && lena.inputs.source === CLAY_LABELS.peopleAtCompanies && lena.inputs.company_row === String(r2Row.id),
    JSON.stringify({ area: l1.values.in_area, cell: l1.cell("in_area"), city: l1.values.city, inputs: { ...lena.inputs, find_people_from_linkedin_company_url: undefined } }));
  const lReq = net.requests.filter((x) => x.vendor === "findymail").at(-1);
  check("... the database check first (it looked for their likely addresses at the asked company's domain and found nobody), then the finders: Findymail by name there, Approved email",
    l1.cell("in_database")?.status === "empty" && /Nothing in the lead database or its copy of Email Bison matches their likely addresses/.test(l1.cell("in_database")?.note ?? "") &&
      l1.values.safe_to_run === true && finderCalls() > beforeL && lReq?.body?.name === "Lena Livesfar" && lReq.body.domain === r2Domain &&
      l1.values.use_work_email === `lena@${r2Domain}` && l1.values.person_outcome === "Approved email",
    JSON.stringify({ db: l1.cell("in_database"), safe: l1.values.safe_to_run, req: lReq?.body, outcome: l1.values.person_outcome }));

  // Already a lead: held under another company name, so only the likely address at the asked company's domain finds him.
  await lead(`hal.heldlead@${r2Domain}`, { company: `Another Rtwo Name ${RUN}`, email_type: "personal", state: "IL", first_name: "Hal", last_name: "Heldlead", title: "Facilities Manager" });
  net.vendors.findymail.set("Hal Heldlead", `hal.heldlead@${r2Domain}`);
  const beforeH = finderCalls();
  const hal = await addRunTwoPerson(r2Person("Hal", "Heldlead", chicago));
  const h2 = await work(hal.rowId, { env, settings: SL });
  check("a run-2 person already in the lead database: the database check finds their likely address at the asked company's domain; no finder call",
    h2.values.in_database?.lead_id && h2.values.in_database?.matched_on === "likely address" && h2.values.safe_to_run === false &&
      h2.values.person_outcome === "Already in the database" && finderCalls() === beforeH && h2.values.in_area === true,
    JSON.stringify({ db: h2.values.in_database, safe: h2.values.safe_to_run, outcome: h2.values.person_outcome, calls: finderCalls() - beforeH }));

  net.vendors.findymail.set("Tove Torontoan", `tove@${r2Domain}`);
  const beforeT = finderCalls();
  const tove = await addRunTwoPerson(r2Person("Tove", "Torontoan", { name: "Toronto, Ontario, Canada", city: "Toronto", state_or_province: "Ontario" }));
  const t2 = await work(tove.rowId, { env, settings: SL });
  check("a run-2 person living in another country (Canada), at the same company: written at its office, still Outside the client's area by their own country; no finder call",
    tove.inputs.written_city === "Springfield" && tove.inputs.person_country === "Canada" && t2.values.in_area === false &&
      t2.values.person_outcome === "Outside the client's area" && finderCalls() === beforeT && t2.cell("find_work_email_findymail")?.note === "Run condition not met",
    JSON.stringify({ area: t2.values.in_area, cell: t2.cell("in_area"), outcome: t2.values.person_outcome, calls: finderCalls() - beforeT }));
}

async function partF() {
  section("F. Personalisation (P#57 to P#62, G#45 to G#50): compiled, switched off");
  const pzCo = company("pz", "Harborview Dental Personal");
  net.reoon.set(at("pz", "office"), "safe");
  plan("C31", pzCo, { company_emails_found: at("pz", "office") });
  plan("G49", pzCo, { response: "Would a made-up question help?" });
  const off = await runCompany(A, pzCo);
  const inbox = off.inboxes[0];
  check("off: the question steps are Switched off, nothing called", ["email_domain", "email_host_lookup_google_dns", "claygent", "question_ai", "question"].every((k) => inbox?.cells[k]?.note === "Switched off: personalisation") && net.calls.dns === 0);
  const on = settingsWith({ spend_caps: HIGH_CAPS, personalisation: { enabled: true, tags: [A], shared_text_ok: false } });
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [inbox.id]);
  const w = await work(inbox.id, { settings: on });
  check("on for a client with its own originals: the MX lookup calls Google's DNS only, the summary search runs",
    w.cell("email_host_lookup_google_dns")?.status === "done" && net.calls.dns === 1 && w.cell("claygent")?.status === "done" && net.calls.refused === 0);
  const g49Sent = net.bodies.filter((b) => String(b?.input ?? "").includes(`[fx:G49] business=${nameOf(pzCo)};`));
  const g49Examples = (await one(`SELECT config->>'examples_text' AS t FROM enrich_columns WHERE table_id = $1 AND key = 'question_ai'`, [tables[A].inboxes])).t;
  check("... and the question runs with its examples: the question is written",
    w.cell("question_ai")?.status === "done" && w.values.question === "would a made-up question help?" &&
      (await one(`SELECT has_question FROM enrich_contacts WHERE row_id = $1`, [inbox.id])).has_question === true &&
      g49Sent.length === 1 && Boolean(g49Examples) && g49Sent[0].instructions === g49Examples,
    JSON.stringify({ status: w.cell("question_ai")?.status, note: w.cell("question_ai")?.note, question: w.values.question ?? null, sent: g49Sent.length }));
  const shared = settingsWith({ spend_caps: HIGH_CAPS, personalisation: { enabled: true, tags: [A], shared_text_ok: false } });
  const def = await runRow({
    row: { id: 0, created_at: new Date() }, table: { client_tag: A, template: "inboxes_v1", variant: "default" }, cells: new Map(), env: KEYS, db: null, settings: shared,
    columns: [{ key: "email_domain", name: "Email Domain", kind: "formula", formula: '"x"', config: { flag: ["personalisation"] }, phase: 1, position: 1 }],
  });
  check("... while a client on the default originals stays off unless shared_text_ok", def.values.email_domain === undefined);
}

// ── G. Text Postgres refuses inside jsonb ───────────────────────────────────

async function partG() {
  section("G. Text Postgres refuses inside jsonb (a NUL, a lone half of a surrogate pair), made safe before it is saved");
  const pair = "\u{1F600}";
  check("jsonbText: a NUL dropped, a lone half (high or low) made U+FFFD, two halves around a NUL never joined, a whole pair and every other character kept",
    jsonbText("a\u0000b") === "ab" && jsonbText("x\ud83d") === "x\ufffd" && jsonbText("\ude00y") === "\ufffdy" && jsonbText("\ud83d\u0000\ude00") === "\ufffd\ufffd" &&
      jsonbText(`ok ${pair} \u0001\t é`) === `ok ${pair} \u0001\t é`);
  const when = new Date("2026-12-11T00:00:00Z");
  const safe = jsonbSafe({ "k\u0000ey": ["v\u0000", 1, true, null, { deep: "\ud800" }], when, n: 2.5 });
  check("jsonbSafe: every string at any depth, object keys too; numbers, booleans, null and a Date kept as they are",
    JSON.stringify(safe) === JSON.stringify({ key: ["v", 1, true, null, { deep: "\ufffd" }], when, n: 2.5 }) && safe.when === when, JSON.stringify(safe));
  const refused = async (v) => {
    try {
      await pool.query(`SELECT $1::jsonb`, [JSON.stringify(v)]);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const raw = { nul: "a\u0000b", half: "x\ud83d", "k\u0000": 1 };
  check("Postgres refuses the raw text in jsonb as the 12-07 and 12-10 saves were refused, and takes it made safe",
    /unsupported Unicode escape sequence/.test((await refused({ t: raw.nul })) ?? "") && /invalid input syntax for type json/.test((await refused({ t: raw.half })) ?? "") &&
      (await refused(jsonbSafe(raw))) === null);
  // A formula's objects come from its own node:vm context (formula.mjs), with that context's Object.prototype.
  const pageJson = '{"t":"a\\u0000b","k\\u0000":["x\\ud83d"]}';
  const fromFormula = {
    cut: evaluate(makeContext(), "({ first: {{name}}.slice(0, 5) })", { name: `Pat ${pair} Smith` }),
    parsed: evaluate(makeContext(), "JSON.parse({{raw}})", { raw: pageJson }),
  };
  const formulaSafe = { cut: { first: "Pat \ufffd" }, parsed: { t: "ab", k: ["x\ufffd"] } };
  check("... a formula's objects too (one it builds around a cut that splits a pair, one its JSON.parse gives): Postgres refuses them raw and takes them made safe",
    JSON.stringify(jsonbSafe(fromFormula)) === JSON.stringify(formulaSafe) &&
      /invalid input syntax for type json/.test((await refused(fromFormula.cut)) ?? "") && /unsupported Unicode escape sequence/.test((await refused(fromFormula.parsed)) ?? "") &&
      (await refused(jsonbSafe(fromFormula))) === null,
    JSON.stringify(jsonbSafe(fromFormula)));

  // A company row end to end: its page and its email search's answer hold both, as a scraped page can.
  const odd = company("oddtext", "Harborview Dental Odd Text");
  for (const origin of [`https://www.${dom("oddtext")}`, `https://${dom("oddtext")}`]) {
    net.pages.set(`${origin}/`, "<html><head><title>Odd Text Dental</title></head><body><p>Call the front desk\u0000 at (217) 555-0100 \ud83d</p></body></html>");
  }
  // The answer: a NUL, a lone low half, then a whole pair that the 300-character display cuts in two.
  const head = "N/A\u0000 none on the site \ude00 ";
  const pad = "x".repeat(299 - head.length);
  plan("C31", odd, { company_emails_found: `${head}${pad}${pair} end` });
  plan("C32", odd, { company_emails_found: "N/A" });
  let r = null;
  let err = null;
  try {
    r = await runCompany(A, odd);
  } catch (e) {
    err = e;
  }
  check("the row is worked and saved, its summary too: no Postgres refusal", !err && r?.w.status === "done" && Boolean(r?.s), err?.message ?? r?.w.status);
  const value = `N/A none on the site \ufffd ${pad}${pair} end`;
  const display = `N/A none on the site \ufffd ${pad}\ufffd`;
  const cell = await one(`SELECT status, value, display FROM enrich_cells WHERE row_id = $1 AND column_key = 'email_extraction_claygent'`, [r?.rowId ?? 0]);
  check("... the email search's cell: the NUL dropped and the lone half made U+FFFD, the whole pair kept in the value, the half the display's cut left made U+FFFD",
    cell?.status === "done" && cell.value?.company_emails_found === value && cell.display === display, JSON.stringify(cell));
  const run = await one(`SELECT request, response FROM enrich_cell_runs WHERE row_id = $1 AND column_key = 'email_extraction_claygent' ORDER BY id DESC LIMIT 1`, [r?.rowId ?? 0]);
  check("... its run record: the page's text it sent and the answer, kept the same way",
    String(run?.request?.pages_text ?? "").includes("Call the front desk at (217) 555-0100 \ufffd") && run?.response?.answer?.company_emails_found === value,
    JSON.stringify({ pages: String(run?.request?.pages_text ?? "").slice(0, 400), answer: run?.response?.answer }));
  const mem = await one(`SELECT value, display FROM enrich_memory WHERE row_id = $1 AND value->>'company_emails_found' LIKE 'N/A none%'`, [r?.rowId ?? 0]);
  check("... and the answer shared with other rows (enrich_memory), kept the same way", mem?.value?.company_emails_found === value && mem.display === display, JSON.stringify(mem));

  // A table's own formula columns that build objects, worked and saved by the worker's own statements.
  const { rows: [ft] } = await pool.query(`INSERT INTO enrich_tables (client_tag, kind, name) VALUES ($1, 'companies', 'Formula objects (pipeline test)') RETURNING id`, [A]);
  const formulaCols = [["name", "input", null], ["raw", "input", null], ["cut", "formula", "({ first: {{name}}.slice(0, 5) })"], ["parsed", "formula", "JSON.parse({{raw}})"]];
  for (const [i, [key, kind, formula]] of formulaCols.entries()) {
    await pool.query(`INSERT INTO enrich_columns (table_id, key, name, position, kind, formula) VALUES ($1, $2, $2, $3, $4, $5)`, [ft.id, key, i + 1, kind, formula]);
  }
  const { rows: [fr] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key) VALUES ($1, 'formula-objects') RETURNING id`, [ft.id]);
  for (const [key, v] of Object.entries({ name: `Pat ${pair} Smith`, raw: pageJson })) {
    await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, $2, $3, 'done', $4::jsonb)`, [fr.id, key, ft.id, JSON.stringify(v)]);
  }
  let fw = null;
  let ferr = null;
  try {
    fw = await work(Number(fr.id));
  } catch (e) {
    ferr = e;
  }
  const fcells = await cellsOf(fr.id);
  const parsed = fcells.parsed?.value ?? {};
  check("a table's formula columns that build those objects: the row is worked and saved, each cell made safe",
    !ferr && fw?.status === "done" && fcells.cut?.status === "done" && fcells.parsed?.status === "done" && fcells.cut.value?.first === formulaSafe.cut.first &&
      Object.keys(parsed).sort().join() === "k,t" && parsed.t === formulaSafe.parsed.t && JSON.stringify(parsed.k) === JSON.stringify(formulaSafe.parsed.k),
    ferr?.message ?? JSON.stringify({ status: fw?.status, cut: fcells.cut, parsed: fcells.parsed }));
}

// ── C12. Duplicate rows (C6, migration 164) ─────────────────────────────────

/** Springfield at another street than SPRINGFIELD's: under the street rule (option B) a company of its own. */
const OAK = { ...SPRINGFIELD, street: "200 Oak Avenue", postal_code: "62702" };
/** SPRINGFIELD's street with a suite: the same street (its key drops the unit), so the same company. */
const MAIN2 = { ...SPRINGFIELD, street: "100 Main Street, Suite 2" };
/** Springfield with no street (as a Clay row, or a place with only "City, ST"). */
const NO_STREET = { city: "Springfield", state: "Illinois", country: "United States", postal_code: "62701" };
const NO_CITY = { street: "400 Elm Street", state: "Illinois", country: "United States", postal_code: "62703" };
/** A company's base K (company-key.mjs, unchanged): its name, city and state. */
const keyOf = (record, city = "Springfield", state = "IL") => /** @type {string} */ (companyKeyOf({ company: nameOf(record), city, state })?.key);
/** The street keys of SPRINGFIELD's street (and MAIN2's) and OAK's. */
const MAIN_ST = streetKey(SPRINGFIELD.street);
const OAK_ST = streetKey(OAK.street);
/** A company's street record (the street rule): K|a<street key>. */
const recKey = (record, st = MAIN_ST, city = "Springfield", state = "IL") => homeKeyOf(keyOf(record, city, state), st);
const recordOf = (t, key) => one(`SELECT row_id::text AS row_id, passes FROM enrich_company_records WHERE client_tag = $1 AND key = $2`, [t, key]);
const markOf = (rowId) =>
  one(`SELECT client_tag, key, holder_row_id::text AS holder, passes, recheck_at FROM enrich_company_duplicates WHERE row_id = $1`, [rowId]);
const statusOf = async (rowId) => (await one(`SELECT run_status FROM enrich_rows WHERE id = $1`, [rowId]))?.run_status;
const requeueIds = (ids, force = null) =>
  pool.query(`UPDATE enrich_rows SET run_status = 'queued', next_run_at = now(), attempts = 0, run_force = $2::text[] WHERE id = ANY($1::bigint[])`, [ids, force]);
const setInput = (rowId, key, value) =>
  pool.query(`UPDATE enrich_cells SET value = to_jsonb($3::text), display = left($3, 300) WHERE row_id = $1 AND column_key = $2`, [rowId, key, value]);
/** Every provider call a pass made (the free Reoon balance read aside). */
const paidCalls = (w) => Object.entries(w.paid).filter(([k]) => k !== "balance").reduce((n, [, v]) => n + v, 0);
const own = (cell) => cell?.status === "empty" && /company's own row/.test(cell.note ?? "");
/**
 * The sweep's base look before its window (company-records.mjs BASES until 2026-12-22: one EXISTS over the client's
 * records, which the planner made a hash semi join on the client alone), kept as the reference a cycle of the window's
 * looks must agree with (C12p2, C12p3). $1 the clients, $2 the column, $3 how many, $4 and $5 the record after which.
 */
const BASES_BEFORE_WINDOW = `
  SELECT r.client_tag, r.key, b.base
    FROM enrich_company_records r
    JOIN enrich_rows x ON x.id = r.row_id AND x.run_status IN ('done', 'waiting')
    CROSS JOIN LATERAL (
      SELECT CASE WHEN r.key ~ '^(n1|s1)\\|[^|]+\\|[^|]+\\|[^|]+\\|a[^|]+$' THEN regexp_replace(r.key, '\\|a[^|]+$', '') ELSE r.key END AS base
    ) b
   WHERE r.client_tag = ANY($1::text[])
     AND ($4::text IS NULL OR (r.client_tag, r.key) > ($4::text, $5::text))
     AND r.key ~ '^(n1|s1)\\|[^|]+\\|[^|]+\\|[^|]+(\\|a[^|]+)?$'
     AND EXISTS (SELECT 1 FROM enrich_company_records s
                  WHERE s.client_tag = r.client_tag AND s.key <> r.key
                    AND (s.key = b.base OR (s.key >= (b.base || '|a') AND s.key < (b.base || '|b')))
                    AND (s.row_id = r.row_id OR (r.key = b.base AND s.row_id <> r.row_id)))
     AND EXISTS (SELECT 1 FROM enrich_columns c WHERE c.table_id = x.table_id AND c.key = $2::text)
   ORDER BY r.client_tag, r.key
   LIMIT $3`;

async function partC12() {
  // The shared sites' list must be loaded for the no-name and no-place keys: a stamp for the run when there is none.
  if (!(await one(`SELECT 1 AS ok FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))) {
    await pool.query(`INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb)`, [
      SHARED_SITES_STAMP_KEY, JSON.stringify({ refreshed_at: new Date().toISOString(), domains: 0, rows_read: 0, names_over: 3, test: "pvtest" }),
    ]);
  }
  resetKeyListsCache();
  const { columns: compiled } = await tableDef(pool, tables[D].companies);
  const paidKeys = compiled.filter((c) => c.kind === "action" && ACTIONS[c.action]?.cache !== false).map((c) => c.key);
  const paidCells = (rowId) =>
    all(`SELECT column_key, status, value, note, input_hash, runs FROM enrich_cells WHERE row_id = $1 AND column_key = ANY($2::text[]) ORDER BY column_key`, [rowId, paidKeys]);

  section("C12a. The duplicate check switched off (the default): nothing is checked, and a second row of a company pays as today");
  const offA = company("dpoff1", "Acme Switchoff Dental");
  const offB = company("dpoff2", "Acme Switchoff Dental", { hq: OAK });
  plan("C31", offA, { company_emails_found: "N/A" });
  const a1 = await runCompany(D, offA, { settings: SA });
  const a2 = await runCompany(D, offB, { settings: SA });
  check("the 'Duplicate of' cell reads 'Switched off: company_duplicates'",
    [a1, a2].every((x) => x.cells.duplicate_of?.status === "skipped" && x.cells.duplicate_of.note === "Switched off: company_duplicates"), JSON.stringify(a2.cells.duplicate_of));
  check("the second row with the same name, city and state at another street pays as today", a2.w.paid.openai > 0 && a2.w.paid.probe > 0, JSON.stringify(a2.w.paid));
  check("no record or mark is written, and neither row is marked on the Companies tab",
    !(await recordOf(D, keyOf(offA))) && !(await markOf(a2.rowId)) && a1.s.duplicate_of === null && a2.s.duplicate_of === null);

  section("C12b. Switched on (the street rule): the first row worked at a street is its company's own row; a later row at the same street is its duplicate and pays for nothing; a row at another street is a company of its own and pays");
  const ownCo = company("dpown", "Acme Dupe Dental");
  const dupCo = company("dpdup", "Acme Dupe Dental.", { hq: MAIN2 });
  plan("C31", ownCo, { company_emails_found: "N/A" });
  const o = await runCompany(D, ownCo, { settings: SDUP });
  const k0 = keyOf(ownCo);
  const k1 = recKey(ownCo);
  check("the own row: an empty cell whose note names its street, and one record that passes: its street's (K|a<street key>), not the bare key",
    o.cells.duplicate_of?.status === "empty" &&
      o.cells.duplicate_of.note === "This row is the company's own row: no earlier row of this client has the same name, city and state at this street (100 Main Street)." &&
      k1 === `${k0}|a100mainst` && (await recordOf(D, k1))?.row_id === String(o.rowId) && (await recordOf(D, k1))?.passes === true && !(await recordOf(D, k0)) &&
      o.s.duplicate_of === null && o.w.paid.probe > 0,
    JSON.stringify({ cell: o.cells.duplicate_of, record: await recordOf(D, k1) }));
  const d = await runCompany(D, dupCo, { settings: SDUP });
  const dc = d.cells.duplicate_of;
  check("'Acme Dupe Dental.' at '100 Main Street, Suite 2' (the same street) reads 'Duplicate of row <own>', its note naming the name, city, state and street",
    dc?.status === "done" && dc.value?.row_id === o.rowId && dc.value.key === k1 && dc.value.rule === "n1" &&
      dc.note === `Same company as row ${o.rowId}: the same name, city and state (${nameOf(dupCo)}, Springfield, IL) at the same street (100 Main Street, Suite 2). This row makes no paid step; nothing on it is deleted.`,
    JSON.stringify(dc));
  check("its Outcome is 'Duplicate of another row'; on the Companies tab it is marked under its own row and not listed",
    valueOf(d.cells, "company_outcome") === DUPLICATE_ROW_OUTCOME && d.s.outcome === DUPLICATE_ROW_OUTCOME && Number(d.s.duplicate_of) === o.rowId && d.s.listed === false,
    JSON.stringify({ outcome: d.s.outcome, dup: d.s.duplicate_of }));
  const dPaid = await paidCells(d.rowId);
  check("no paid call of any kind (OpenAI, Reoon, websites, pages, DNS, finders), and no inbox row",
    paidCalls(d.w) === 0 && d.followers.length === 0 && d.inboxes.length === 0, JSON.stringify(d.w.paid));
  check("every paid step is skipped, none ran; the website check and the second email search say why",
    dPaid.length === paidKeys.length && dPaid.every((c) => c.status === "skipped" && c.runs === 0) &&
      d.cells.check_if_url_is_valid?.note === `Not run: this row is a duplicate of row ${o.rowId}` &&
      [`Not run: this row is a duplicate of row ${o.rowId}`, "Run condition not met"].includes(d.cells.email_extraction_claygent_2?.note ?? ""),
    JSON.stringify(dPaid.map((c) => [c.column_key, c.status, c.note])));
  check("the free database checks still run (held inbox, held people)",
    ["held_email", "held_people"].every((k) => d.cells[k] && d.cells[k].status !== "skipped" && !/duplicate/.test(d.cells[k].note ?? "")),
    JSON.stringify([d.cells.held_email, d.cells.held_people]));
  check("the mark: under its street's record, its own row, passing", JSON.stringify(await markOf(d.rowId)) === JSON.stringify({ client_tag: D, key: k1, holder: String(o.rowId), passes: true, recheck_at: null }));
  const oak = await runCompany(D, company("dpoak", "Acme Dupe Dental", { hq: OAK }), { settings: SDUP });
  check("the same name, city and state at another street (200 Oak Avenue): a company of its own, its own row under its street's record, unmarked, and it pays (its own searches too: the record's answer is the other company's)",
    own(oak.cells.duplicate_of) &&
      oak.cells.duplicate_of.note === "This row is the company's own row: no earlier row of this client has the same name, city and state at this street (200 Oak Avenue)." &&
      (await recordOf(D, recKey(ownCo, OAK_ST)))?.row_id === String(oak.rowId) && !(await markOf(oak.rowId)) && oak.w.paid.probe > 0 && oak.w.paid.openai > 0 &&
      oak.s.duplicate_of === null && (await recordOf(D, k1))?.row_id === String(o.rowId),
    JSON.stringify({ cell: oak.cells.duplicate_of, paid: oak.w.paid }));
  const elsewhere = await runCompany(D, company("dpother", "Acme Dupe Dental", { hq: PEORIA }), { settings: SDUP });
  const the = await runCompany(D, company("dpthe", "The Acme Dupe Dental"), { settings: SDUP });
  const away = await runCompany(D, company("dpaway", "Acme Dupe Dental", { hq: BISMARCK }), { settings: SDUP });
  check("not duplicates: the same name in another town, and 'The Acme Dupe Dental' (each its own row)", own(elsewhere.cells.duplicate_of) && own(the.cells.duplicate_of));
  check("the same name in another state is outside the client's area: no record, no mark, and its note says why",
    away.s.passes === false && away.cells.duplicate_of?.status === "empty" && /^Not a duplicate: no row of this client that passes the client's rules/.test(away.cells.duplicate_of.note ?? "") &&
      !(await markOf(away.rowId)) && !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE row_id = $1`, [away.rowId])) && away.s.outcome === "Outside the client's area",
    JSON.stringify(away.cells.duplicate_of));

  section("C12c. Two rows of one company worked at once: one own row (the base's lock); a row with no street and a row at the name's one street, 20 times");
  const twinA = company("dptwin1", "Acme Twin Dental");
  const twinB = company("dptwin2", "Acme Twin Dental", { hq: MAIN2 });
  plan("C31", twinA, { company_emails_found: "N/A" });
  const ta = await addCompanyRow(D, twinA);
  const tb = await addCompanyRow(D, twinB);
  const [wa, wb] = await Promise.all([work(ta, { settings: SDUP }), work(tb, { settings: SDUP })]);
  await drain(D, { settings: SDUP });
  const twinRecords = await all(`SELECT row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 AND (key = $2 OR key = $3)`, [D, keyOf(twinA), recKey(twinA)]);
  const twinMarks = [await markOf(ta), await markOf(tb)].filter(Boolean);
  // The calls a pass counts overlap when two passes run at once, so what ran is read from the duplicate's cells.
  const twinDupPaid = await paidCells((await markOf(ta)) ? ta : tb);
  check("exactly one record (the street's), and the other row is its duplicate, none of whose paid steps ran",
    twinRecords.length === 1 && twinMarks.length === 1 && twinMarks[0].holder === twinRecords[0].row_id && twinMarks[0].key === recKey(twinA) &&
      [wa, wb].filter((w) => w.values.duplicate_of?.row_id).length === 1 && twinDupPaid.length > 0 && twinDupPaid.every((c) => c.runs === 0 && c.status === "skipped"),
    JSON.stringify({ twinRecords, twinMarks }));
  // A row with no street and a row at a street of one name, worked at once: whichever claims first, the other joins it (the
  // row with no street adds K to the street's own row; or the street row is adopted, the row with no street adding the
  // street's record), so one own row holds both records and the other is marked under its own home key. Then the queue
  // and the sweep: nothing changes.
  /** @type {any[]} */
  const raceBad = [];
  let raceStreetFirst = 0;
  for (let i = 0; i < 20; i++) {
    const noStreetCo = company(`dprace${i}n`, `Acme Race ${i} Dental`, { hq: NO_STREET });
    const streetCo = company(`dprace${i}s`, `Acme Race ${i} Dental`);
    plan("C31", streetCo, { company_emails_found: "N/A" });
    const n = await addCompanyRow(D, noStreetCo);
    const s = await addCompanyRow(D, streetCo);
    await Promise.all([work(n, { settings: SDUP }), work(s, { settings: SDUP })]);
    await drain(D, { settings: SDUP });
    await sweepCompanyDuplicates(pool, { settings: SDUP });
    await drain(D, { settings: SDUP });
    const recs = await all(`SELECT key, row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 AND (key = $2 OR key = $3) ORDER BY key`,
      [D, keyOf(streetCo), recKey(streetCo)]);
    const ownId = recs[0]?.row_id;
    const dupId = ownId === String(n) ? s : n;
    const mark = await markOf(dupId);
    const dupPaid = await paidCells(dupId);
    const ok = recs.length === 2 && recs.every((r) => r.row_id === ownId) && (ownId === String(n) || ownId === String(s)) && mark?.holder === ownId &&
      mark.key === (dupId === n ? keyOf(streetCo) : recKey(streetCo)) && dupPaid.length > 0 && dupPaid.every((c) => c.runs === 0 && c.status === "skipped");
    if (ownId === String(s)) raceStreetFirst++;
    if (!ok) raceBad.push({ i, n, s, recs, mark, dupPaid: dupPaid.filter((c) => c.runs > 0 || c.status !== "skipped").map((c) => c.column_key) });
  }
  check("a row with no street and a row at a street of one name, worked at once, 20 times: one own row holding the street's record and the bare key, the other marked under its own home key, none of its paid steps run",
    raceBad.length === 0, JSON.stringify({ raceBad: raceBad.slice(0, 3), raceStreetFirst }));

  section("C12d. The gate: saved answers kept, forcing never passes, it fails closed (a refused claim, a column with no street input, a base's lock held over 5 s), the column comes first, no column no gate");
  const keptCo = company("dpkept1", "Acme Kept Dental");
  plan("C31", keptCo, { company_emails_found: "N/A" });
  const kept = await runCompany(D, keptCo, { settings: SA }); // paid with the check off: no record
  const keptOwn = await runCompany(D, company("dpkept2", "Acme Kept Dental", { hq: MAIN2 }), { settings: SDUP }); // the first row with it on, at the same street
  await pool.query(`UPDATE enrich_cells SET input_hash = 'stale-pvtest' WHERE row_id = $1 AND column_key = ANY($2::text[]) AND status IN ('done', 'empty')`, [kept.rowId, paidKeys]);
  const saved = (rows) => JSON.stringify(rows.filter((c) => c.status === "done" || c.status === "empty"));
  const keptBefore = await paidCells(kept.rowId);
  await requeueIds([kept.rowId]);
  const kw = await work(kept.rowId, { settings: SDUP });
  const keptAfter = await paidCells(kept.rowId);
  check("a row that paid with the check off and is marked later keeps its saved answers exactly (their hashes stale), with no call",
    kw.values.duplicate_of?.row_id === keptOwn.rowId && paidCalls(kw) === 0 && saved(keptAfter) === saved(keptBefore) &&
      keptBefore.some((c) => c.column_key === "email_extraction_claygent" && c.status === "done" && c.input_hash === "stale-pvtest"),
    JSON.stringify({ paid: kw.paid, before: saved(keptBefore).slice(0, 300), after: saved(keptAfter).slice(0, 300) }));
  check("... and it reads 'Duplicate of another row', unlisted", (await summaryOf(kept.rowId)).outcome === DUPLICATE_ROW_OUTCOME && (await summaryOf(kept.rowId)).listed === false);
  for (const force of [["*"], ["email_extraction_claygent"], ["check_if_url_is_valid"]]) {
    await requeueIds([kept.rowId], force);
    const f = await work(kept.rowId, { settings: SDUP });
    check(`a forced re-run (${force.join()}) of a duplicate makes no call`, paidCalls(f) === 0 && f.values.duplicate_of?.row_id === keptOwn.rowId && saved(await paidCells(kept.rowId)) === saved(keptBefore), JSON.stringify(f.paid));
  }

  // Fails closed: a database that refuses the claim (its pool, and the clients it hands out: the street rule's claim runs
  // in a transaction of its own).
  const stub = wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) =>
    /enrich_company_records/.test(sql) ? Promise.reject(Object.assign(new Error("made-up outage"), { code: "57P01" })) : q(sql, params));
  const { table: dTable } = await tableDef(pool, tables[D].companies);
  const inMemory = async (rowId, { columns = compiled, db = stub } = {}) => {
    const stored = new Map((await all(`SELECT column_key, status, value, display, note, input_hash FROM enrich_cells WHERE row_id = $1`, [rowId])).map((c) => [c.column_key, c]));
    const changed = new Map();
    const before = { ...net.calls };
    const out = await runRow({
      row: { id: String(rowId), created_at: new Date(), run_force: null, next_run_at: new Date() }, table: dTable, columns, cells: stored, env: KEYS, db,
      settings: SDUP, hooks: { changed: (k, c) => changed.set(k, c) },
    });
    const calls = Object.keys(net.calls).filter((k) => k !== "balance").reduce((n, k) => n + net.calls[k] - before[k], 0);
    return { out, changed, calls };
  };
  const failRow = await addCompanyRow(D, company("dpfail", "Acme Fail Dental"));
  const fc = await inMemory(failRow);
  check("a claim the database refuses: the 'Duplicate of' cell is an error, retried",
    fc.changed.get("duplicate_of")?.status === "error" && /^The duplicate check could not be done: made-up outage/.test(fc.changed.get("duplicate_of")?.note ?? "") && Boolean(fc.out.retryable),
    JSON.stringify(fc.changed.get("duplicate_of")));
  check("... a paid step that would run is an error too, 'not finished', with no call of any kind",
    fc.changed.get("check_if_url_is_valid")?.status === "error" && fc.changed.get("check_if_url_is_valid")?.note === DUPLICATE_CHECK_UNFINISHED && fc.calls === 0,
    JSON.stringify({ c27: fc.changed.get("check_if_url_is_valid"), calls: fc.calls }));
  const fk = await inMemory(kept.rowId);
  check("... a row with saved answers keeps them as they are (none rewritten), with no call",
    fk.changed.get("duplicate_of")?.status === "error" && fk.calls === 0 &&
      ["check_if_url_is_valid", "email_extraction_claygent", "email_extraction_claygent_2"].every((k) => !fk.changed.has(k)),
    JSON.stringify([...fk.changed.keys()]));
  const keys = compiled.map((c) => c.key);
  const dupAt = keys.indexOf("duplicate_of");
  const paidAt = paidKeys.map((k) => keys.indexOf(k));
  check("in the compiled table, order() puts 'Duplicate of' before every action that is not free",
    dupAt > keys.indexOf("passes_filters") && paidKeys.length >= 8 && paidAt.every((i) => i > dupAt), JSON.stringify({ dupAt, first: Math.min(...paidAt) }));
  const col = compiled.find((c) => c.key === "duplicate_of");
  check("the column: company_record, behind company_duplicates, reading the name, office (its city, state and street), domain and the client's rules, with no run condition",
    col?.action === "company_record" && JSON.stringify(col.config?.flag) === '["company_duplicates"]' && col.run_if === null && col.name === "Duplicate of" &&
      col.provider === "Company records" && JSON.stringify(Object.keys(col.inputs ?? {}).sort()) === '["city","company","domain","passes","state","street"]' &&
      col.inputs?.street === "{{office}}?.office?.street" && ACTIONS.company_record?.cache === false &&
      /^Another row of this client with the same name, city and state at the same street, or at streets whose rows share a website of their own \(rows at streets with different websites, or none, are different companies; /.test(
        (await one(`SELECT description FROM enrich_columns WHERE table_id = $1 AND key = 'duplicate_of'`, [tables[D].companies]))?.description ?? ""),
    JSON.stringify(col));
  const noCol = await addCompanyRow(D, company("dpnocol", "Acme Kept Dental", { hq: { ...SPRINGFIELD, street: "300 Pine Road" } }));
  const nc = await inMemory(noCol, { columns: compiled.filter((c) => c.key !== "duplicate_of"), db: pool });
  check("a table without the column has no gate: the same company's row pays",
    nc.calls > 0 && ![...nc.changed.values()].some((c) => /duplicate/.test(c.note ?? "")), JSON.stringify({ calls: nc.calls }));
  // A column compiled before the street rule (no street input; the recompile's go 4 adds it): never the rule of 12-16.
  const olderCols = compiled.map((c) =>
    c.key === "duplicate_of" ? { ...c, inputs: Object.fromEntries(Object.entries(c.inputs ?? {}).filter(([k]) => k !== "street")) } : c);
  const olderRow = await addCompanyRow(D, company("dpolder", "Acme Older Compile Dental"));
  const oc = await inMemory(olderRow, { columns: olderCols, db: pool });
  check("a 'Duplicate of' compiled before the street rule (no street input): its cell is an error, retried, naming the recompile; every paid step that would run is 'not finished'; no call, no record",
    oc.changed.get("duplicate_of")?.status === "error" && oc.changed.get("duplicate_of")?.note === STREET_INPUT_MISSING && Boolean(oc.out.retryable) &&
      oc.changed.get("check_if_url_is_valid")?.status === "error" && oc.changed.get("check_if_url_is_valid")?.note === DUPLICATE_CHECK_UNFINISHED && oc.calls === 0 &&
      !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE row_id = $1`, [olderRow])) &&
      STREET_INPUT_MISSING === "The duplicate check needs the street input: run scripts/recompile-pipeline-tables.mjs --apply --kinds=companies",
    JSON.stringify({ cell: oc.changed.get("duplicate_of"), c27: oc.changed.get("check_if_url_is_valid"), calls: oc.calls }));
  // A base's lock held by another transaction (another claim of the base, the backfill's writes) for over 5 s.
  const lockedCo = company("dplocked", "Acme Locked Dental");
  const lockedRow = await addCompanyRow(D, lockedCo);
  const holder = await pool.connect();
  /** @type {any} */
  let lk = null;
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2::text || '|' || $3::text))`, [BASE_LOCK_SPACE, D, keyOf(lockedCo)]);
    const t0 = Date.now();
    lk = await inMemory(lockedRow, { db: pool });
    lk.ms = Date.now() - t0;
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }
  check("a base's lock held over 5 s: the claim gives up after 5 s (lock_timeout), its cell an error, retried; every paid step that would run is 'not finished'; no call, no record",
    lk?.changed.get("duplicate_of")?.status === "error" && /^The duplicate check could not be done: .*lock timeout/.test(lk.changed.get("duplicate_of")?.note ?? "") &&
      Boolean(lk.out.retryable) && lk.changed.get("check_if_url_is_valid")?.note === DUPLICATE_CHECK_UNFINISHED && lk.calls === 0 && lk.ms >= 4500 && lk.ms < 25_000 &&
      !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE row_id = $1`, [lockedRow])),
    JSON.stringify({ cell: lk?.changed.get("duplicate_of"), ms: lk?.ms, calls: lk?.calls }));
  const lkw = await work(lockedRow, { settings: SDUP });
  check("... and once the lock is let go, the row claims its street's record as usual", own(lkw.cell("duplicate_of")) && (await recordOf(D, recKey(lockedCo)))?.row_id === String(lockedRow),
    JSON.stringify(lkw.cell("duplicate_of")));

  section("C12e. Takeovers and re-queues (fix a): the company keeps a worked row, whatever order the rows are worked in");
  /**
   * An own row (100 Main Street) and its duplicate (100 Main Street, Suite 2: the same street), both passing. key: their
   * street's record (K|a100mainst); base: K, the key a reviewer's split names.
   */
  const pair = async (slug, name) => {
    const a = company(`${slug}1`, name);
    plan("C31", a, { company_emails_found: "N/A" });
    const A = await runCompany(D, a, { settings: SDUP });
    const B = await runCompany(D, company(`${slug}2`, name, { hq: MAIN2 }), { settings: SDUP });
    return { a, A: A.rowId, B: B.rowId, key: recKey(a), base: keyOf(a), okAtStart: B.cells.duplicate_of?.value?.row_id === A.rowId };
  };
  const exclude = (p) => setInput(p.A, "description", `${nameOf(p.a)} is a pvexcludeme business.`);

  const p1 = await pair("dpstop", "Acme Stop Dental");
  await exclude(p1);
  await requeueIds([p1.A, p1.B]); // Run all after the client's rules changed
  const p1b = await work(p1.B, { settings: SDUP });
  check("own row stops passing, its duplicate worked first: the duplicate still reads its own row", p1.okAtStart && p1b.values.duplicate_of?.row_id === p1.A);
  const p1a = await work(p1.A, { settings: SDUP });
  check("... the own row, worked next, no longer passes: it gives the company up, and the duplicate is queued at once",
    p1a.values.passes_filters === false && !(await recordOf(D, p1.key)) && (await statusOf(p1.B)) === "queued" &&
      /^Not a duplicate: no row of this client that passes/.test(p1a.cell("duplicate_of")?.note ?? ""), JSON.stringify(p1a.cell("duplicate_of")));
  const p1c = await work(p1.B, { settings: SDUP });
  check("... worked again, the duplicate is the company's own row (the street's first passing row now), says so, and works its paid steps",
    p1c.cell("duplicate_of")?.status === "empty" &&
      p1c.cell("duplicate_of")?.note === "This row is the company's own row: no earlier row of this client has the same name, city and state at this street (100 Main Street, Suite 2)." &&
      (await recordOf(D, p1.key))?.row_id === String(p1.B) && !(await markOf(p1.B)) && p1c.paid.probe > 0 && (await summaryOf(p1.B)).duplicate_of === null,
    JSON.stringify({ cell: p1c.cell("duplicate_of"), paid: p1c.paid }));
  const q1 = await pair("dpstop2", "Acme Stop Two Dental");
  await exclude(q1);
  await requeueIds([q1.A, q1.B]);
  await work(q1.A, { settings: SDUP }); // the own row first this time
  const q1b = await work(q1.B, { settings: SDUP });
  check("... and in the other order the same end: the duplicate is the own row", q1.okAtStart && q1b.values.duplicate_of === undefined && (await recordOf(D, q1.key))?.row_id === String(q1.B));

  const p2 = await pair("dpmove", "Acme Move Dental");
  const moved = companyInputs(company("dpmove1", "Acme Move Dental", { hq: PEORIA }), { source: SOURCE_BOUGHT }).offices;
  await setInput(p2.A, "offices", moved);
  await requeueIds([p2.A, p2.B]);
  await work(p2.B, { settings: SDUP });
  const p2a = await work(p2.A, { settings: SDUP });
  check("own row's office moves (to Peoria, 200 Oak Avenue), its duplicate worked first: it holds its new base's street record (the claim locks both bases), gives the old one up, and the duplicate is queued",
    p2.okAtStart && p2a.values.use_city === "Peoria" && (await recordOf(D, recKey(p2.a, OAK_ST, "Peoria")))?.row_id === String(p2.A) && !(await recordOf(D, p2.key)) &&
      (await statusOf(p2.B)) === "queued", JSON.stringify({ city: p2a.values.use_city, status: await statusOf(p2.B) }));
  await work(p2.B, { settings: SDUP });
  check("... the duplicate is then the own row of the old key", (await recordOf(D, p2.key))?.row_id === String(p2.B) && !(await markOf(p2.B)));

  const p3 = await pair("dpgone", "Acme Gone Dental");
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [p3.A]);
  const s3 = await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("own row deleted: the sweep queues its passing duplicate", p3.okAtStart && (s3.why.holder_gone ?? 0) >= 1 && (await statusOf(p3.B)) === "queued", JSON.stringify(s3));
  const p3b = await work(p3.B, { settings: SDUP });
  check("... which takes over, saying so", p3b.cell("duplicate_of")?.note === `This row is now the company's own row: row ${p3.A} was deleted.` && (await recordOf(D, p3.key))?.row_id === String(p3.B),
    JSON.stringify(p3b.cell("duplicate_of")));

  const p4 = await pair("dperr", "Acme Error Dental");
  const p4saved = await paidCells(p4.A);
  await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [p4.A]);
  const s4 = await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("own row parked in error: the sweep queues its passing duplicate", p4.okAtStart && (s4.why.holder_error ?? 0) >= 1 && (await statusOf(p4.B)) === "queued", JSON.stringify(s4));
  const p4b = await work(p4.B, { settings: SDUP });
  check("... which takes over, saying so; the earlier row is marked its duplicate and left parked in error (a takeover never queues a row in error)",
    p4b.cell("duplicate_of")?.note === `This row is now the company's own row: row ${p4.A} stopped with an error.` && (await recordOf(D, p4.key))?.row_id === String(p4.B) &&
      (await markOf(p4.A))?.holder === String(p4.B) && (await statusOf(p4.A)) === "error", JSON.stringify({ cell: p4b.cell("duplicate_of"), a: await statusOf(p4.A) }));
  await requeueIds([p4.A]); // a person's Retry errors
  const p4a = await work(p4.A, { settings: SDUP });
  check("... retried by a person, the earlier row reads 'Duplicate of row <new>', keeps its saved answers, pays nothing, and is unlisted",
    p4a.values.duplicate_of?.row_id === p4.B && paidCalls(p4a) === 0 && saved(await paidCells(p4.A)) === saved(p4saved) &&
      Number((await summaryOf(p4.A)).duplicate_of) === p4.B && (await summaryOf(p4.A)).listed === false);
  const again = await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("a second sweep finds nothing to queue (nothing loops)", again.queued === 0 && again.split === 0, JSON.stringify(again));

  // The new own row's pass ends in error too (a failure every row of the company meets): before the review of 12-17 the
  // takeover queued the errored row back, which then took the company back from the new one, and so on for ever.
  const p7 = await pair("dperr2", "Acme Error Twice Dental");
  await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [p7.A]);
  const s7 = await sweepCompanyDuplicates(pool, { settings: SDUP });
  // Nothing to take: its first email search runs (C7's record is under the base K, the key of 12-16, not the street's).
  await pool.query(`DELETE FROM enrich_search_ledger WHERE client_tag = $1 AND key = $2`, [D, p7.base]);
  net.openaiFail = [400]; // ... and OpenAI refuses it for good (not retried): the pass ends in error
  const p7b = await work(p7.B, { settings: SDUP });
  net.openaiFail = [];
  check("own row parked in error, its duplicate takes over and its own pass ends in error too: the earlier row is not queued",
    p7.okAtStart && (s7.why.holder_error ?? 0) >= 1 && p7b.status === "error" && p7b.paid.openai >= 1 && (await recordOf(D, p7.key))?.row_id === String(p7.B) &&
      (await statusOf(p7.A)) === "error" && (await markOf(p7.A))?.holder === String(p7.B),
    JSON.stringify({ status: p7b.status, paid: p7b.paid, a: await statusOf(p7.A), record: await recordOf(D, p7.key) }));
  const s7b = [await sweepCompanyDuplicates(pool, { settings: SDUP }), await sweepCompanyDuplicates(pool, { settings: SDUP })];
  check("... and the sweeps after it queue neither row: both stay parked, the company with the row that failed last (nothing moves back and forth)",
    s7b.every((s) => s.queued === 0 && s.split === 0) && (await statusOf(p7.A)) === "error" && (await statusOf(p7.B)) === "error" &&
      (await recordOf(D, p7.key))?.row_id === String(p7.B), JSON.stringify(s7b));
  await requeueIds([p7.A]); // a person's Retry errors on the first row
  const p7a = await work(p7.A, { settings: SDUP });
  check("... a person's retry of the first row takes the company back once; the row in error is not queued, so it ends there",
    p7a.cell("duplicate_of")?.note === `This row is now the company's own row: row ${p7.B} stopped with an error.` && (await statusOf(p7.B)) === "error" &&
      (await sweepCompanyDuplicates(pool, { settings: SDUP })).queued === 0, JSON.stringify({ cell: p7a.cell("duplicate_of"), b: await statusOf(p7.B) }));

  const p5 = await pair("dprun", "Acme Running Dental");
  await pool.query(`UPDATE enrich_rows SET run_status = 'running' WHERE id = $1`, [p5.B]);
  await exclude(p5);
  await requeueIds([p5.A]);
  await work(p5.A, { settings: SDUP });
  check("a duplicate running when its own row gives the company up is marked to be checked again, not queued",
    p5.okAtStart && (await statusOf(p5.B)) === "running" && (await markOf(p5.B))?.recheck_at !== null);
  const s5a = await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("... the sweep leaves it while it runs", (await statusOf(p5.B)) === "running" && (await markOf(p5.B))?.recheck_at !== null && !s5a.why.recheck, JSON.stringify(s5a));
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [p5.B]);
  const s5b = await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("... and queues it once it is done, clearing the mark", s5b.why.recheck === 1 && (await statusOf(p5.B)) === "queued" && (await markOf(p5.B))?.recheck_at === null, JSON.stringify(s5b));
  await work(p5.B, { settings: SDUP });
  check("... which then holds the company", (await recordOf(D, p5.key))?.row_id === String(p5.B));

  const p6 = await pair("dpheld", "Acme Held Dental");
  await pool.query(`UPDATE enrich_rows SET run_status = 'held' WHERE id = $1`, [p6.B]);
  await exclude(p6);
  await requeueIds([p6.A]);
  await work(p6.A, { settings: SDUP });
  await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("a held duplicate is never queued (only the worker's release takes a row out of held)", (await statusOf(p6.B)) === "held" && (await markOf(p6.B))?.recheck_at === null);

  section("C12f. The other forms: no city or state (rule 4: marked under the street's record, or under K when its own row holds it), no name (rule 2, by street too)");
  const r4 = await runCompany(D, company("dpr4", "Acme Nocity Dental"), { settings: SDUP });
  const r4row = await runCompany(D, company("dpr4", "Acme Nocity Dental", { hq: NO_CITY }), { settings: SDUP });
  const r4c = r4row.cells.duplicate_of;
  check("a row with no city, the same name and the same website as an own row: its duplicate (by name and website), marked under that row's street record",
    own(r4.cells.duplicate_of) && r4c?.status === "done" && r4c.value?.row_id === r4.rowId && r4c.value.rule === "ns1" &&
      r4c.value.key === `n1|${keyName(`Acme Nocity Dental ${RUN}`)}|IL|springfield|a${MAIN_ST}` &&
      r4c.note === `Same company as row ${r4.rowId}: the same name and the same website (${dom("dpr4")}). This row has no city. This row makes no paid step; nothing on it is deleted.` &&
      r4row.s.passes === false && (await markOf(r4row.rowId))?.key === r4c.value.key,
    JSON.stringify({ r4c, passes: r4row.s.passes }));
  // The own row also holds the bare key K (a row with no street joined its one street): the row with no city is marked under K.
  const r4k = company("dpr4k", "Acme Nocity Alias Dental");
  const r4kOwn = await runCompany(D, r4k, { settings: SDUP });
  const r4kJoined = await runCompany(D, company("dpr4k", "Acme Nocity Alias Dental", { hq: NO_STREET }), { settings: SDUP });
  const r4kRow = await runCompany(D, company("dpr4k", "Acme Nocity Alias Dental", { hq: NO_CITY }), { settings: SDUP });
  check("... and when that own row holds the bare key K too (a row with no street joined it), the row with no city is marked under K",
    own(r4kOwn.cells.duplicate_of) && r4kJoined.cells.duplicate_of?.value?.row_id === r4kOwn.rowId && (await recordOf(D, keyOf(r4k)))?.row_id === String(r4kOwn.rowId) &&
      r4kRow.cells.duplicate_of?.value?.row_id === r4kOwn.rowId && r4kRow.cells.duplicate_of.value.key === keyOf(r4k) && r4kRow.cells.duplicate_of.value.rule === "ns1" &&
      (await markOf(r4kRow.rowId))?.key === keyOf(r4k),
    JSON.stringify({ joined: r4kJoined.cells.duplicate_of, row: r4kRow.cells.duplicate_of }));
  const r4none = await runCompany(D, company("dpr4x", "Acme Nocity Dental", { hq: NO_CITY, website: null, domain: null }), { settings: SDUP });
  const r4fb = await runCompany(D, company("dpr4fb", "Acme Nocity Dental", { hq: NO_CITY, website: "https://www.facebook.com/acme-nocity", domain: "facebook.com" }), { settings: SDUP });
  check("the same name with no website is not checked (a name alone is never matched); nor on a shared site",
    r4none.cells.duplicate_of?.note === "Not checked for duplicates: no city or state, and no website of its own (a name alone is never matched)." &&
      r4fb.cells.duplicate_of?.note === "Not checked for duplicates: no city or state, and facebook.com is a shared site (a name alone is never matched).",
    JSON.stringify([r4none.cells.duplicate_of?.note, r4fb.cells.duplicate_of?.note]));
  const nsKey = `ns1|${keyName(`Acme Statewide Dental ${RUN}`)}|${dom("dpe")}`;
  const e1 = await runCompany(E, company("dpe", "Acme Statewide Dental", { hq: NO_CITY }), { settings: SDUP });
  check("a row with no city that passes (its client takes the whole state) holds ns1|name|site", e1.s.passes === true && own(e1.cells.duplicate_of) && (await recordOf(E, nsKey))?.row_id === String(e1.rowId),
    JSON.stringify({ passes: e1.s.passes, cell: e1.cells.duplicate_of }));
  const e2 = await runCompany(E, company("dpe", "Acme Statewide Dental", { hq: { ...NO_CITY, street: "500 Birch Lane" } }), { settings: SDUP });
  check("... a second such row with the same name and website is its duplicate", e2.cells.duplicate_of?.value?.row_id === e1.rowId && e2.cells.duplicate_of.value.key === nsKey);
  const e3 = await runCompany(E, company("dpe", "Acme Statewide Dental"), { settings: SDUP }); // placed: Springfield
  check("a placed row of the same name and website then holds its own key, and the no-city rows, queued, mark themselves its duplicates",
    own(e3.cells.duplicate_of) && (await markOf(e1.rowId))?.holder === String(e3.rowId) && (await markOf(e2.rowId))?.holder === String(e3.rowId) && !(await recordOf(E, nsKey)),
    JSON.stringify({ e1: await markOf(e1.rowId), e2: await markOf(e2.rowId) }));
  const nameless = (slug, opts) => {
    const r = company(slug, "Nameless", opts);
    r.summary.name = "";
    return r;
  };
  const n1 = await runCompany(D, nameless("dpnn", {}), { settings: SDUP });
  const n2 = await runCompany(D, nameless("dpnn", { hq: MAIN2 }), { settings: SDUP });
  const n4 = await runCompany(D, nameless("dpnn", { hq: OAK }), { settings: SDUP });
  // A made-up domain on the shared sites' list (more than 3 names use it), read again at once.
  await pool.query(`INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, 9) ON CONFLICT (domain) DO NOTHING`, [dom("dpshared")]);
  resetKeyListsCache();
  const n3 = await runCompany(D, nameless("dpshared", {}), { settings: SDUP });
  const s1base = `s1|${dom("dpnn")}|IL|springfield`;
  check("rule 2: two nameless rows with the same own website, city and state at the same street: the second is the first's duplicate, under the street's record",
    own(n1.cells.duplicate_of) && n2.cells.duplicate_of?.value?.row_id === n1.rowId && n2.cells.duplicate_of.value.rule === "s1" &&
      n2.cells.duplicate_of.value.key === homeKeyOf(s1base, MAIN_ST) &&
      n2.cells.duplicate_of.note === `Same company as row ${n1.rowId}: no name, and the same website, city and state (${dom("dpnn")}, Springfield, IL) at the same street (100 Main Street, Suite 2). This row makes no paid step; nothing on it is deleted.`,
    JSON.stringify({ n1: n1.cells.duplicate_of, n2: n2.cells.duplicate_of, passes: n1.s.passes }));
  check("... and a third at another street is the same company (an s1 base is keyed by its website, so its streets are always joined by it: never split by street): " +
    "it adds that street's record for the company's own row and is its duplicate, paying nothing",
    n4.cells.duplicate_of?.value?.row_id === n1.rowId && n4.cells.duplicate_of.value.key === homeKeyOf(s1base, OAK_ST) &&
      (await recordOf(D, homeKeyOf(s1base, OAK_ST)))?.row_id === String(n1.rowId) && paidCalls(n4.w) === 0 &&
      n4.cells.duplicate_of.note === `Same company as row ${n1.rowId}: no name, and the same website, city and state (${dom("dpnn")}, Springfield, IL); row ${n1.rowId} is at another street of this company, this row at 200 Oak Avenue. This row makes no paid step; nothing on it is deleted.`,
    JSON.stringify(n4.cells.duplicate_of));
  check("... but not on a site more than 3 names use (enrich_shared_sites)", n3.cells.duplicate_of?.note === `Not checked for duplicates: no name, and ${dom("dpshared")} is a shared site.`,
    n3.cells.duplicate_of?.note);

  section("C12g. A reviewer's 'not the same company' (fix d): a split names the base K; the rows it concerns are found under K and its street records");
  const sp = await pair("dpsplit", "Acme Split Dental");
  const added = await addCompanySplit(pool, { clientTag: D, key: sp.base, rowId: sp.B, note: "made up: not the same company" });
  check("a row taken out of its company: written once, and the row (marked under the street's record) queued",
    sp.okAtStart && added.added && added.queued === 1 && (await statusOf(sp.B)) === "queued" && !(await addCompanySplit(pool, { clientTag: D, key: sp.base, rowId: sp.B })).added);
  const spb = await work(sp.B, { settings: SDUP });
  check("... it is its own company: its own row under its own key (K|r<row>, whatever its street), and it works its paid steps; the company keeps its own row",
    spb.values.duplicate_of === undefined && (await recordOf(D, `${sp.base}|r${sp.B}`))?.row_id === String(sp.B) && spb.paid.probe > 0 && (await recordOf(D, sp.key))?.row_id === String(sp.A),
    JSON.stringify({ cell: spb.cell("duplicate_of"), paid: spb.paid }));
  const removed = await removeCompanySplit(pool, { clientTag: D, key: sp.base, rowId: sp.B });
  const spb2 = await work(sp.B, { settings: SDUP });
  check("... the split taken back: the row is queued and is the own row's duplicate again, under the street's record",
    removed.removed && removed.queued === 1 && spb2.values.duplicate_of?.row_id === sp.A && spb2.values.duplicate_of?.key === sp.key && !(await recordOf(D, `${sp.base}|r${sp.B}`)));
  let refused = "";
  try {
    await addCompanySplit(pool, { clientTag: D, key: sp.key, rowId: sp.B });
  } catch (e) {
    refused = String(/** @type {any} */ (e)?.message ?? e);
  }
  check("... a split never names a street record (K|a<street>): refused", /is not a company key a reviewer can split/.test(refused), refused);
  const wh = await pair("dpwhole", "Acme Whole Split Dental");
  const whole = await addCompanySplit(pool, { clientTag: D, key: wh.base, rowId: 0 });
  await work(wh.A, { settings: SDUP });
  await work(wh.B, { settings: SDUP });
  check("a whole company split: both rows queued (the street's own row and its duplicate), then each its own company",
    wh.okAtStart && whole.queued === 2 && (await recordOf(D, `${wh.base}|r${wh.A}`))?.row_id === String(wh.A) && (await recordOf(D, `${wh.base}|r${wh.B}`))?.row_id === String(wh.B) &&
      !(await recordOf(D, wh.key)) && !(await recordOf(D, wh.base)) && !(await markOf(wh.B)));
  const sx = await pair("dpsweepsplit", "Acme Sweep Split Dental");
  await pool.query(`INSERT INTO enrich_company_splits (client_tag, key, row_id) VALUES ($1, $2, $3)`, [D, sx.base, sx.B]);
  resetKeyListsCache();
  const sxs = await sweepCompanyDuplicates(pool, { settings: SDUP });
  await work(sx.B, { settings: SDUP });
  check("a split written some other way: the sweep queues the row (marked under the street's record), which keys itself apart",
    sx.okAtStart && sxs.split >= 1 && (await recordOf(D, `${sx.base}|r${sx.B}`))?.row_id === String(sx.B), JSON.stringify(sxs));

  section("C12h. Listing: a duplicate is never listed; its own row is");
  const l1 = company("dplst", "Acme Listing Dental", { email: at("dplst", "office") });
  reoon({ [at("dplst", "office")]: "safe" });
  plan("C31", l1, { company_emails_found: "N/A" });
  const L1 = await runCompany(D, l1, { settings: SA }); // the check off: listed with its general email
  const L2 = await runCompany(D, company("dplst", "Acme Listing Dental", { hq: MAIN2, email: at("dplst", "office") }), { settings: SDUP });
  check("one company, two rows: the first listed while the check was off; the second, worked with it on, is the company's own row and waits 'Listed under another row'",
    (await summaryOf(L1.rowId)).listed === true && own(L2.cells.duplicate_of) && (await summaryOf(L2.rowId)).outcome === "Listed under another row",
    JSON.stringify({ l1: (await summaryOf(L1.rowId))?.outcome, l2: (await summaryOf(L2.rowId))?.outcome }));
  const l1Contacts = (await all(`SELECT row_id::text AS id FROM enrich_contacts WHERE company_row_id = $1`, [L1.rowId])).map((r) => r.id);
  const contactsBefore = await one(`SELECT count(*)::int AS n FROM enrich_contacts WHERE client_tag = $1`, [D]);
  await requeueIds([L1.rowId]);
  const L1b = await work(L1.rowId, { settings: SDUP });
  const s1 = await summaryOf(L1.rowId);
  check("the first row, worked again, is the duplicate: unlisted, nothing paid, and its contacts listed under the company's own row (stage 10: none left under it, none deleted)",
    L1b.values.duplicate_of?.row_id === L2.rowId && s1.listed === false && s1.outcome === DUPLICATE_ROW_OUTCOME && s1.general_emails === 0 && paidCalls(L1b) === 0 &&
      l1Contacts.length === 1 && L1b.projected?.moved === 1 &&
      Object.values(await placedOf(l1Contacts)).every((x) => x === `${L2.rowId}/${L1.rowId}`) &&
      (await one(`SELECT count(*)::int AS n FROM enrich_contacts WHERE client_tag = $1`, [D])).n === contactsBefore.n,
    JSON.stringify({ s1, placed: await placedOf(l1Contacts) }));
  check("... and the listing key it gave up goes to the company's own row, listed with both rows' general emails",
    (await summaryOf(L2.rowId)).listed === true && (await summaryOf(L2.rowId)).outcome === "Has a general email" && (await summaryOf(L2.rowId)).general_emails === 2,
    JSON.stringify(await summaryOf(L2.rowId)));

  section("C12i. The outcome, the summary, the gate's verdicts");
  const outcomeOf = (values) => evaluate(makeContext(), companyOutcomeFormula({ inclusion: false }), values);
  const passing = { in_area: true, rule_match: false, exclusion_large_company_check: true, master_filter: true, passes_filters: true, never_contact: false, use_website: "x.pvtest.example" };
  check("a passing duplicate's outcome is 'Duplicate of another row'", outcomeOf({ ...passing, duplicate_of: { row_id: 5 } }) === DUPLICATE_ROW_OUTCOME);
  check("a duplicate the client's rules stop keeps its own reason, and so does one on the never-contact list (the line comes after them)",
    outcomeOf({ ...passing, in_area: false, master_filter: false, passes_filters: false, duplicate_of: { row_id: 5 } }) === "Outside the client's area" &&
      outcomeOf({ ...passing, never_contact: true, duplicate_of: { row_id: 5 } }) === "On the never-contact list");
  check("COMPANY_OUTCOMES holds it right after the never-contact list", COMPANY_OUTCOMES.indexOf(DUPLICATE_ROW_OUTCOME) === COMPANY_OUTCOMES.indexOf("On the never-contact list") + 1);
  check("the summary carries duplicate_of (a row id, or null)",
    companySummaryV2({ duplicate_of: { row_id: 9 } }).duplicate_of === 9 && companySummaryV2({ duplicate_of: { row_id: "x" } }).duplicate_of === null && companySummaryV2({}).duplicate_of === null);
  check("the gate: not run yet, an error or a wait fail closed; the own row, no key and the switch off let steps run; a duplicate's note names its own row",
    "unfinished" in /** @type {any} */ (duplicateGate(undefined)) && "unfinished" in /** @type {any} */ (duplicateGate({ status: "error" })) &&
      "unfinished" in /** @type {any} */ (duplicateGate({ status: "needs_key" })) && duplicateGate({ status: "empty" }) === null && duplicateGate({ status: "skipped" }) === null &&
      /** @type {any} */ (duplicateGate({ status: "done", value: { row_id: 42 } }))?.note === "Not run: this row is a duplicate of row 42" &&
      "unfinished" in /** @type {any} */ (duplicateGate({ status: "done", value: {} })));

  section("C12j. Contacts follow the company's own row (build stage 10): listed and promoted under it, back when the row is no longer a duplicate, never deleted with the own row");
  const fo = company("dpfol1", "Acme Follow Dental");
  plan("C31", fo, { company_emails_found: "N/A" });
  const F1 = await runCompany(D, fo, { settings: SDUP }); // the company's own row: passes, no general email
  const F2 = await runCompany(D, company("dpfol2", "Acme Follow Dental", { hq: MAIN2 }), { settings: SDUP }); // its duplicate (the same street)
  reoon({ [at("dpfol2", "pat")]: "safe" });
  // A People row found under the duplicate later (as a people run or Clay's run 1 writes one: its company_row the duplicate).
  const fpat = await addPersonRow(D, { companyRowId: F2.rowId, key: `pvtest-fol-${RUN}`, person: madeUpPerson("Pat", "Follow", fo), email: at("dpfol2", "pat"), website: `https://www.${dom("dpfol2")}` });
  const fpatW = await work(fpat, { settings: SDUP });
  const f1s = await summaryOf(F1.rowId);
  const f2s = await summaryOf(F2.rowId);
  check("(setup) the first row is the company's own row, passing with no email, so not listed; the other row is its duplicate",
    own(F1.cells.duplicate_of) && F1.s.passes === true && F1.s.listed === false && F2.cells.duplicate_of?.value?.row_id === F1.rowId && F2.s.listed === false,
    JSON.stringify({ f1: F1.s.outcome, f2: F2.cells.duplicate_of }));
  check("a person found under the duplicate is written under its own row (moved_from the duplicate); the own row is listed with it, the duplicate shows none",
    fpatW.values.person_outcome === "Approved email" && fpatW.projected?.companyRowId === String(F1.rowId) && fpatW.projected.movedFrom === String(F2.rowId) &&
      sameJson(await placedOf([fpat]), { [fpat]: `${F1.rowId}/${F2.rowId}` }) && f1s.listed === true && f1s.outcome === "Has people emails" && f1s.people_emails === 1 &&
      f2s.listed === false && f2s.people_total === 0 && f2s.people_emails === 0,
    JSON.stringify({ projected: fpatW.projected, f1: [f1s.outcome, f1s.people_emails], f2: [f2s.outcome, f2s.people_total] }));
  const promo = await promotable(pool, { tag: D, kind: "person", limit: 1000, settings: settingsWith({ promotion: { require_question: false } }) });
  check("promotion sees it under the listed own row", promo.some((x) => x.row_id === fpat && x.company_row_id === F1.rowId), JSON.stringify(promo.map((x) => [x.row_id, x.company_row_id])));
  // A reviewer takes the duplicate out of the company: worked again, it is its own company, and its contact goes back under it.
  const fkey = keyOf(fo);
  await addCompanySplit(pool, { clientTag: D, key: fkey, rowId: F2.rowId, note: "made up: not the same company" });
  const F2b = await work(F2.rowId, { settings: SDUP });
  check("no longer a duplicate (split): its contact back under it (moved_from cleared); it is listed with it, the own row no longer",
    F2b.values.duplicate_of === undefined && F2b.projected?.moved === 1 && sameJson(await placedOf([fpat]), { [fpat]: `${F2.rowId}/-` }) &&
      (await summaryOf(F2.rowId)).listed === true && (await summaryOf(F2.rowId)).outcome === "Has people emails" && (await summaryOf(F1.rowId)).listed === false,
    JSON.stringify({ placed: await placedOf([fpat]), f2: (await summaryOf(F2.rowId))?.outcome, f1: (await summaryOf(F1.rowId))?.outcome }));
  await removeCompanySplit(pool, { clientTag: D, key: fkey, rowId: F2.rowId });
  const F2c = await work(F2.rowId, { settings: SDUP });
  check("the split taken back: a duplicate again, its contact under the own row again",
    F2c.values.duplicate_of?.row_id === F1.rowId && sameJson(await placedOf([fpat]), { [fpat]: `${F1.rowId}/${F2.rowId}` }) && (await summaryOf(F1.rowId)).listed === true,
    JSON.stringify(await placedOf([fpat])));
  // An admin deletes the own row in the Clay section: the contact it listed for the duplicate is not deleted with it.
  const { T: RT, route, call } = routes();
  const rowsRoute = await route("enrich/rows");
  RT.role = "admin";
  const del = await call(rowsRoute.DELETE, { body: { table: tables[D].companies, ids: [F1.rowId] } });
  RT.role = "manager";
  check("the own row deleted: the duplicate's contact goes back under the row it was found under, not deleted",
    del.status === 200 && del.body?.deleted === 1 && !(await summaryOf(F1.rowId)) && sameJson(await placedOf([fpat]), { [fpat]: `${F2.rowId}/-` }),
    JSON.stringify({ del: del.body, placed: await placedOf([fpat]) }));

  section("C12k. The street rule: a row with no street and the name's one street are one company, whichever is worked first (adoption; K added for the street's own row)");
  const adCo = company("dpadopt1", "Acme Adopt Dental", { hq: NO_STREET });
  plan("C31", adCo, { company_emails_found: "N/A" });
  const AL = await runCompany(D, adCo, { settings: SDUP }); // no street, the first of its name: the company with no street, on K
  check("(setup) a row with no street, the first of its name: its own row, holding the bare key K, and it pays",
    own(AL.cells.duplicate_of) && AL.cells.duplicate_of.note === "This row is the company's own row: no earlier row of this client has the same name, city and state and no street." &&
      (await recordOf(D, keyOf(adCo)))?.row_id === String(AL.rowId) && AL.w.paid.probe > 0, JSON.stringify(AL.cells.duplicate_of));
  const AS = await runCompany(D, company("dpadopt2", "Acme Adopt Dental"), { settings: SDUP }); // 100 Main Street: the name's only street
  check("a row at a street then (the name's only street): adopted; the row with no street stays the company's own row and holds the street's record too; the street row is its duplicate and pays nothing",
    AS.cells.duplicate_of?.value?.row_id === AL.rowId && AS.cells.duplicate_of.value.key === recKey(adCo) &&
      AS.cells.duplicate_of.note === `Same company as row ${AL.rowId}: the same name, city and state (${nameOf(adCo)}, Springfield, IL); row ${AL.rowId} has no street, and the name is one company there, at this row's street (100 Main Street). This row makes no paid step; nothing on it is deleted.` &&
      (await recordOf(D, recKey(adCo)))?.row_id === String(AL.rowId) && (await recordOf(D, keyOf(adCo)))?.row_id === String(AL.rowId) && paidCalls(AS.w) === 0 &&
      (await markOf(AS.rowId))?.key === recKey(adCo),
    JSON.stringify({ cell: AS.cells.duplicate_of, paid: AS.w.paid }));
  await requeueIds([AL.rowId]);
  const ALb = await work(AL.rowId, { settings: SDUP });
  check("... worked again, the row with no street keeps both records, saying it has no street and the name has one street there; no call",
    ALb.cell("duplicate_of")?.note === "This row is the company's own row; it has no street, and the name has one street there." && paidCalls(ALb) === 0 &&
      (await recordOf(D, recKey(adCo)))?.row_id === String(AL.rowId) && (await recordOf(D, keyOf(adCo)))?.row_id === String(AL.rowId),
    JSON.stringify(ALb.cell("duplicate_of")));
  const akCo = company("dpaddk1", "Acme Addk Dental");
  plan("C31", akCo, { company_emails_found: "N/A" });
  const KS = await runCompany(D, akCo, { settings: SDUP }); // 100 Main Street first
  const KM = await runCompany(D, company("dpaddk2", "Acme Addk Dental", { hq: NO_STREET }), { settings: SDUP });
  check("a row at a street first, then a row with no street: the street's own row takes the bare key K too (its alias); the row with no street is its duplicate under K and pays nothing",
    own(KS.cells.duplicate_of) && KM.cells.duplicate_of?.value?.row_id === KS.rowId && KM.cells.duplicate_of.value.key === keyOf(akCo) &&
      KM.cells.duplicate_of.note === `Same company as row ${KS.rowId}: the same name, city and state (${nameOf(akCo)}, Springfield, IL); this row has no street, and the name is one company there. This row makes no paid step; nothing on it is deleted.` &&
      (await recordOf(D, keyOf(akCo)))?.row_id === String(KS.rowId) && (await recordOf(D, recKey(akCo)))?.row_id === String(KS.rowId) && paidCalls(KM.w) === 0,
    JSON.stringify({ cell: KM.cells.duplicate_of, paid: KM.w.paid }));

  section("C12l. The street rule: a second street splits the company with no street off (it takes K and pays); one street again merges it back; a street row yields to a worked row with no street");
  const KB = await runCompany(D, company("dpaddk3", "Acme Addk Dental", { hq: OAK }), { settings: SDUP });
  // runCompany's drain works the rows the base check queued: the first street's own row (it gives K up), then the row with
  // no street (queued as K's duplicate).
  const kmCells = await cellsOf(KM.rowId);
  const kmPaid = await paidCells(KM.rowId);
  check("a row at a second street: a company of its own (it pays); the first street's own row gives K up; the row with no street, worked again, is the company with no street's own row on K, and pays (the name is at 2 streets)",
    own(KB.cells.duplicate_of) && KB.w.paid.probe > 0 && (await recordOf(D, recKey(akCo, OAK_ST)))?.row_id === String(KB.rowId) &&
      (await recordOf(D, recKey(akCo)))?.row_id === String(KS.rowId) && (await recordOf(D, keyOf(akCo)))?.row_id === String(KM.rowId) && !(await markOf(KM.rowId)) &&
      kmCells.duplicate_of?.status === "empty" &&
      kmCells.duplicate_of.note === "This row is the company's own row: no earlier row of this client has the same name, city and state and no street; the name is 2 companies there (at streets with no website of their own in common)." &&
      kmPaid.some((c) => c.runs > 0),
    JSON.stringify({ km: kmCells.duplicate_of, ran: kmPaid.filter((c) => c.runs > 0).map((c) => c.column_key) }));
  await setInput(KB.rowId, "description", `${nameOf(akCo)} is a pvexcludeme business.`);
  await requeueIds([KB.rowId]);
  const KBb = await work(KB.rowId, { settings: SDUP });
  await drain(D, { settings: SDUP });
  check("the second street's only row stops passing: back to one street, the company with no street merges into it (the base check): K moves to the street's own row, the row with no street is its duplicate under K",
    KBb.values.passes_filters === false && !(await recordOf(D, recKey(akCo, OAK_ST))) && (await recordOf(D, keyOf(akCo)))?.row_id === String(KS.rowId) &&
      (await markOf(KM.rowId))?.holder === String(KS.rowId) && (await markOf(KM.rowId))?.key === keyOf(akCo) && (await cellsOf(KM.rowId)).duplicate_of?.value?.row_id === KS.rowId,
    JSON.stringify({ k: await recordOf(D, keyOf(akCo)), km: await markOf(KM.rowId) }));
  // A yield: a row with no street holds K beside two streets; one street's only row is deleted (no claim runs); the other
  // street's own row, worked again first (Run all), hands its street over to the worked row with no street.
  const yCo = company("dpyield1", "Acme Yield Dental");
  plan("C31", yCo, { company_emails_found: "N/A" });
  const YA = await runCompany(D, yCo, { settings: SDUP }); // 100 Main Street
  const YB = await runCompany(D, company("dpyield2", "Acme Yield Dental", { hq: OAK }), { settings: SDUP });
  const YL = await runCompany(D, company("dpyield3", "Acme Yield Dental", { hq: NO_STREET }), { settings: SDUP });
  check("(setup) two streets, each its own company, and the company with no street on K",
    own(YA.cells.duplicate_of) && own(YB.cells.duplicate_of) && own(YL.cells.duplicate_of) && (await recordOf(D, keyOf(yCo)))?.row_id === String(YL.rowId),
    JSON.stringify([YA.cells.duplicate_of, YB.cells.duplicate_of, YL.cells.duplicate_of]));
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [YB.rowId]);
  await requeueIds([YA.rowId]);
  const YAb = await work(YA.rowId, { settings: SDUP });
  check("... one street's row deleted, the other street's own row worked again: one street now, so it yields its record to the row with no street (a worked own row), and is its duplicate",
    YAb.values.duplicate_of?.row_id === YL.rowId && YAb.values.duplicate_of?.key === recKey(yCo) && (await recordOf(D, recKey(yCo)))?.row_id === String(YL.rowId) &&
      (await recordOf(D, keyOf(yCo)))?.row_id === String(YL.rowId) && paidCalls(YAb) === 0,
    JSON.stringify({ cell: YAb.cell("duplicate_of"), recs: [await recordOf(D, recKey(yCo)), await recordOf(D, keyOf(yCo))] }));

  section("C12m. The street rule: K's holder being worked while its street can't be read (it holds K and a street's record): a new row is its duplicate for now, checked again (recheck_at, the sweep)");
  const uCo = company("dpunsure1", "Acme Unsure Dental", { hq: NO_STREET });
  plan("C31", uCo, { company_emails_found: "N/A" });
  const UL = await runCompany(D, uCo, { settings: SDUP }); // no street: K
  const UA = await runCompany(D, company("dpunsure2", "Acme Unsure Dental"), { settings: SDUP }); // 100 Main Street: adopted
  await setInput(UA.rowId, "description", `${nameOf(uCo)} is a pvexcludeme business.`);
  await requeueIds([UA.rowId]);
  await work(UA.rowId, { settings: SDUP }); // it stops passing: no live street now, and the base check queues the row with no street
  check("(setup) adopted, then the street's only row stops passing: it is free, and the row with no street (still holding the street's record) is queued",
    UA.cells.duplicate_of?.value?.row_id === UL.rowId && !(await markOf(UA.rowId)) && (await recordOf(D, recKey(uCo)))?.row_id === String(UL.rowId) &&
      (await statusOf(UL.rowId)) === "queued", JSON.stringify({ ua: UA.cells.duplicate_of, ul: await statusOf(UL.rowId) }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'running' WHERE id = $1`, [UL.rowId]); // the worker took it
  const UB = await runCompany(D, company("dpunsure3", "Acme Unsure Dental", { hq: OAK }), { settings: SDUP });
  const ubMark = await markOf(UB.rowId);
  check("a row at another street meanwhile: K's holder is being worked and holds K and a street's record, so its street can't be read; the decision differs with it, so the row is its duplicate for now, recheck_at set, paying nothing: under its own street's record, which it reserves for K's holder (the website refinement: the next row at that street is unsure too)",
    UB.cells.duplicate_of?.value?.row_id === UL.rowId && UB.cells.duplicate_of.value.key === recKey(uCo, OAK_ST) && (await recordOf(D, recKey(uCo, OAK_ST)))?.row_id === String(UL.rowId) &&
      UB.cells.duplicate_of.note === `Duplicate of row ${UL.rowId} for now: row ${UL.rowId} is being worked and its street can't be read; this row is checked again when that is done. This row makes no paid step; nothing on it is deleted.` &&
      ubMark?.key === recKey(uCo, OAK_ST) && ubMark?.recheck_at !== null && paidCalls(UB.w) === 0,
    JSON.stringify({ cell: UB.cells.duplicate_of, mark: ubMark, paid: UB.w.paid }));
  const ULb = await work(UL.rowId, { settings: SDUP });
  const us = await sweepCompanyDuplicates(pool, { settings: SDUP });
  check("... the row with no street, worked, gives up the street that stopped passing and keeps K with the street reserved for it (the unsure row's passing " +
    "mark keeps that street live: its company's); then the sweep queues the row checked again, clearing recheck_at",
    own(ULb.cell("duplicate_of")) && !(await recordOf(D, recKey(uCo))) && (await recordOf(D, keyOf(uCo)))?.row_id === String(UL.rowId) &&
      (await recordOf(D, recKey(uCo, OAK_ST)))?.row_id === String(UL.rowId) &&
      (us.why.recheck ?? 0) >= 1 && (await statusOf(UB.rowId)) === "queued" && (await markOf(UB.rowId))?.recheck_at === null,
    JSON.stringify({ us, ul: ULb.cell("duplicate_of") }));
  const UBb = await work(UB.rowId, { settings: SDUP });
  check("... worked again it decides for sure: its street is the name's only live street, so the row with no street adopts it (K's holder adds its record), and it stays a duplicate that never paid",
    UBb.values.duplicate_of?.row_id === UL.rowId && UBb.values.duplicate_of?.key === recKey(uCo, OAK_ST) && (await recordOf(D, recKey(uCo, OAK_ST)))?.row_id === String(UL.rowId) &&
      paidCalls(UBb) === 0 && (await paidCells(UB.rowId)).every((c) => c.runs === 0),
    JSON.stringify({ cell: UBb.cell("duplicate_of"), mark: await markOf(UB.rowId) }));

  section("C12n. A row with no city or state (rule 4) marked under a street's record never makes that street live: the base's read counts the marks of its own rows only (the review's CC5)");
  const nlCo = company("dpns1a", "Acme Rulefour Dental"); // 100 Main Street
  plan("C31", nlCo, { company_emails_found: "N/A" });
  const NA = await runCompany(E, nlCo, { settings: SDUP }); // street A's own row
  const NB = await runCompany(E, company("dpns1b", "Acme Rulefour Dental", { hq: OAK }), { settings: SDUP }); // street B's own row
  const NN = await runCompany(E, company("dpns1a", "Acme Rulefour Dental", { hq: NO_CITY }), { settings: SDUP }); // no city, street A's own row's website
  const nk = keyOf(nlCo);
  const nnMark = await markOf(NN.rowId);
  check("(setup) two streets, each a company of its own; a row with no city (rule 4: it passes, the client takes the whole state) marked under street A's record, its own row's (it has the same website)",
    own(NA.cells.duplicate_of) && own(NB.cells.duplicate_of) && NN.s.passes === true && NN.cells.duplicate_of?.value?.rule === "ns1" &&
      nnMark?.key === recKey(nlCo) && nnMark?.holder === String(NA.rowId) && nnMark?.passes === true && !(await recordOf(E, nk)),
    JSON.stringify({ nn: NN.cells.duplicate_of, mark: nnMark }));
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [NA.rowId]); // street A's only row of the base deleted (its record stays, no claim runs)
  const NL = await runCompany(E, company("dpns1l", "Acme Rulefour Dental", { hq: NO_STREET }), { settings: SDUP });
  check("a passing row with no street then: the rule-4 row's passing mark under A's record keeps A from being live (it is no row of the base), so one street is live (B), and the row joins B's company (K added for B's own row), paying nothing",
    NL.cells.duplicate_of?.value?.row_id === NB.rowId && NL.cells.duplicate_of.value.key === nk && (await recordOf(E, nk))?.row_id === String(NB.rowId) &&
      paidCalls(NL.w) === 0 && (await markOf(NL.rowId))?.key === nk,
    JSON.stringify({ cell: NL.cells.duplicate_of, paid: NL.w.paid, k: await recordOf(E, nk) }));

  section("C12n2. The read tells a rule-4 row's mark by the row's office cell, so the worker keeps the two in step: the pass's cells are written before the claim, and a rule-4 row's mark is given up before its office cell is written again (the review's NF1)");
  const n2Co = company("dpnf1a", "Acme Rulefour Two Dental"); // 100 Main Street
  plan("C31", n2Co, { company_emails_found: "N/A" });
  const N2A = await runCompany(E, n2Co, { settings: SDUP }); // street A's own row
  const N2B = await runCompany(E, company("dpnf1b", "Acme Rulefour Two Dental", { hq: OAK }), { settings: SDUP }); // street B's own row
  const n2k = keyOf(n2Co);
  // A new row with no city and street A's own row's website, worked with a database that looks, when the claim writes
  // the row's mark (SETTLE), at its office cell then, and at whether the base's read (BASE_ROW_MARK) counts the mark.
  const n2Row = await addCompanyRow(E, company("dpnf1a", "Acme Rulefour Two Dental", { hq: NO_CITY }));
  /** @type {Array<{ office: any, counted?: number }>} */
  const atMark = [];
  const markWatch = wrappedDb((q) => async (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
    const settling = /INSERT INTO enrich_company_duplicates/.test(sql) && String(params?.[0]) === String(n2Row);
    if (settling) {
      atMark.push({ office: await one(`SELECT status, value #>> '{office,city}' AS city FROM enrich_cells WHERE row_id = $1 AND column_key = 'office'`, [n2Row]) ?? null });
    }
    const res = await q(sql, params);
    if (settling) atMark[atMark.length - 1].counted = (await one(`SELECT count(*)::int AS n FROM enrich_company_duplicates d WHERE d.row_id = $1 AND ${BASE_ROW_MARK}`, [n2Row])).n;
    return res;
  });
  const n2w = await workRow(pool, net, n2Row, { env: KEYS, settings: SDUP, db: markWatch });
  check("a new row with no city (rule 4): its claim writes its mark (under street A's record, its own row's) with the pass's office cell already written, " +
    "done with no city, so from the moment the mark is there the base's read leaves it out (before, the cell came after the claim and the mark counted for the rest of the pass)",
    n2w.values.duplicate_of?.row_id === N2A.rowId && n2w.values.duplicate_of?.rule === "ns1" && (await markOf(n2Row))?.key === recKey(n2Co) &&
      atMark.length === 1 && atMark[0].office?.status === "done" && !atMark[0].office.city && atMark[0].counted === 0 && paidCalls(n2w) === 0,
    JSON.stringify({ atMark, cell: n2w.cell("duplicate_of"), mark: await markOf(n2Row) }));
  // Its next pass finds the office step failed (the client's rules can't be read), on its last try: parked in error.
  resetClientChecks();
  const officeFails = wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) =>
    /client_targeting/.test(sql) ? Promise.reject(Object.assign(new Error("made-up outage"), { code: "57P01" })) : q(sql, params));
  await requeueIds([n2Row]);
  await pool.query(`UPDATE enrich_rows SET attempts = 2 WHERE id = $1`, [n2Row]);
  const n2f = await workRow(pool, net, n2Row, { env: KEYS, settings: SDUP, db: officeFails });
  resetClientChecks();
  const n2Cells = await cellsOf(n2Row);
  check("... its next pass finds the office step failed and the row is parked in error: the worker gave its mark up before writing the failed office cell " +
    "(no rule-4 mark beside an office cell that is not done); its 'Duplicate of' is an error, so nothing paid runs",
    n2f.status === "error" && n2Cells.office?.status === "error" && n2Cells.duplicate_of?.status === "error" && !(await markOf(n2Row)) && paidCalls(n2f) === 0,
    JSON.stringify({ status: n2f.status, office: n2Cells.office?.status, dup: n2Cells.duplicate_of, mark: await markOf(n2Row) }));
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [N2A.rowId]); // street A's only row of the base deleted (its record stays, no claim runs)
  const N2L = await runCompany(E, company("dpnf1l", "Acme Rulefour Two Dental", { hq: NO_STREET }), { settings: SDUP });
  check("a passing row with no street then: the parked row with no city keeps no street live (it holds no mark), so one street is live (B) and the row joins B's company " +
    "(K added for B's own row), paying nothing (before, its mark stayed, read as a row of the base while its office cell was not done: street A live, and this row the company with no street, paying)",
    N2L.cells.duplicate_of?.value?.row_id === N2B.rowId && N2L.cells.duplicate_of.value.key === n2k && (await recordOf(E, n2k))?.row_id === String(N2B.rowId) &&
      paidCalls(N2L.w) === 0,
    JSON.stringify({ cell: N2L.cells.duplicate_of, paid: N2L.w.paid, k: await recordOf(E, n2k) }));
  // A placed row's mark stays when its office step fails: it counts as its last claim left it (only a rule-4 row's goes).
  const n3Co = company("dpnf3a", "Acme Rulefour Three Dental");
  plan("C31", n3Co, { company_emails_found: "N/A" });
  const N3A = await runCompany(E, n3Co, { settings: SDUP });
  const N3D = await runCompany(E, company("dpnf3d", "Acme Rulefour Three Dental", { hq: MAIN2 }), { settings: SDUP });
  const n3Before = await markOf(N3D.rowId);
  resetClientChecks();
  await requeueIds([N3D.rowId]);
  await pool.query(`UPDATE enrich_rows SET attempts = 2 WHERE id = $1`, [N3D.rowId]);
  const n3f = await workRow(pool, net, N3D.rowId, { env: KEYS, settings: SDUP, db: officeFails });
  resetClientChecks();
  check("a placed duplicate whose office step fails (parked in error) keeps its mark under its street's record: a row of the base counts as its last claim left it",
    n3Before?.key === recKey(n3Co) && n3Before.holder === String(N3A.rowId) && n3f.status === "error" && (await cellsOf(N3D.rowId)).office?.status === "error" &&
      JSON.stringify(await markOf(N3D.rowId)) === JSON.stringify(n3Before),
    JSON.stringify({ before: n3Before, after: await markOf(N3D.rowId), status: n3f.status }));
  // A row with no city that gets a place (its office now at street A's address): its rule-4 mark is given up before its new
  // office cell is written, so its street claim starts with no mark (an old rule-4 mark never stands beside a placed cell).
  const n3Row = await addCompanyRow(E, company("dpnf3a", "Acme Rulefour Three Dental", { hq: NO_CITY }));
  const n3r = await work(n3Row, { settings: SDUP });
  const n3Mark = await markOf(n3Row);
  await setInput(n3Row, "offices", /** @type {string} */ (companyInputs(n3Co, { source: SOURCE_BOUGHT }).offices));
  await requeueIds([n3Row]);
  /** @type {Array<{ mark: any, office: any }>} */
  const atClaim = [];
  const claimWatch = wrappedDb((q) => async (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
    if (/FROM enrich_company_duplicates d WHERE d\.row_id = \$1::bigint/.test(sql) && String(params?.[0]) === String(n3Row) && !atClaim.length) {
      atClaim.push({ mark: (await markOf(n3Row)) ?? null,
        office: await one(`SELECT status, value #>> '{office,city}' AS city FROM enrich_cells WHERE row_id = $1 AND column_key = 'office'`, [n3Row]) ?? null });
    }
    return q(sql, params);
  });
  const n3p = await workRow(pool, net, n3Row, { env: KEYS, settings: SDUP, db: claimWatch });
  check("a row with no city (rule 4, marked under the company's record) that gets a place at its own row's street: the worker gave its rule-4 mark up before writing its new office cell, " +
    "so its street claim starts with the placed office cell written and no mark; it is then that street's duplicate, paying nothing",
    n3r.values.duplicate_of?.rule === "ns1" && n3Mark?.holder === String(N3A.rowId) && atClaim.length === 1 && atClaim[0].mark === null &&
      atClaim[0].office?.status === "done" && atClaim[0].office.city === "Springfield" && n3p.values.duplicate_of?.row_id === N3A.rowId &&
      (await markOf(n3Row))?.key === recKey(n3Co) && paidCalls(n3p) === 0,
    JSON.stringify({ n3Mark, atClaim, cell: n3p.cell("duplicate_of"), mark: await markOf(n3Row) }));

  section("C12o. A claim that changed nothing queues no other duplicate while the company's own row is worked; one that changed something queues them once (the review's B3)");
  const qCo = company("dpquiet1", "Acme Quiet Dental", { hq: NO_STREET });
  plan("C31", qCo, { company_emails_found: "N/A" });
  const QL = await runCompany(D, qCo, { settings: SDUP }); // no street, the first of its name: K
  const Q1 = await runCompany(D, company("dpquiet2", "Acme Quiet Dental"), { settings: SDUP }); // 100 Main Street: adopted
  const Q2 = await runCompany(D, company("dpquiet3", "Acme Quiet Dental", { hq: MAIN2 }), { settings: SDUP }); // the same street
  // A new duplicate's fresh mark must count in its own claim's look at the base, else the adopted street (live only
  // through it) reads as not live there, which then queues the row with no street and rechecks the new row, on every new
  // duplicate (the read counts every mark but a rule-4 row's: BASE_ROW_MARK; the worker writes the pass's cells, its
  // office cell with them, before the claim).
  check("(setup) the row with no street holds K and the street's record (it adopted the street); two rows at the street are its duplicates under the street's record, " +
    "neither rechecked (a new duplicate's fresh mark counts in its own claim's look at the base)",
    (await recordOf(D, keyOf(qCo)))?.row_id === String(QL.rowId) && (await recordOf(D, recKey(qCo)))?.row_id === String(QL.rowId) &&
      (await markOf(Q1.rowId))?.holder === String(QL.rowId) && (await markOf(Q2.rowId))?.holder === String(QL.rowId) &&
      (await statusOf(Q1.rowId)) === "done" && (await statusOf(Q2.rowId)) === "done" &&
      (await markOf(Q1.rowId))?.recheck_at === null && (await markOf(Q2.rowId))?.recheck_at === null,
    JSON.stringify({ q1: await markOf(Q1.rowId), q2: await markOf(Q2.rowId) }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'running' WHERE id = $1`, [QL.rowId]); // its own pass under way (minutes of paid steps)
  const qq1b = await work(Q1.rowId, { settings: SDUP });
  check("its own row being worked: a duplicate worked again, its claim changing nothing, is still its duplicate and queues no other duplicate (the other stays done, nothing rechecked)",
    qq1b.values.duplicate_of?.row_id === QL.rowId && paidCalls(qq1b) === 0 && (await statusOf(Q2.rowId)) === "done" && (await markOf(Q2.rowId))?.recheck_at === null &&
      (await markOf(Q1.rowId))?.recheck_at === null,
    JSON.stringify({ q2: await statusOf(Q2.rowId), q2m: await markOf(Q2.rowId), q1m: await markOf(Q1.rowId), cell: qq1b.cell("duplicate_of"), ql: await statusOf(QL.rowId) }));
  const q3Row = await addCompanyRow(D, company("dpquiet4", "Acme Quiet Dental", { hq: { ...SPRINGFIELD, street: "100 Main Street, Suite 3" } }));
  const q3 = await work(q3Row, { settings: SDUP });
  check("... a new row's claim (a new mark: the base changed) queues the company's other duplicates once, while its own row is worked",
    q3.values.duplicate_of?.row_id === QL.rowId && (await statusOf(Q1.rowId)) === "queued" && (await statusOf(Q2.rowId)) === "queued",
    JSON.stringify({ q1: await statusOf(Q1.rowId), q2: await statusOf(Q2.rowId) }));
  const qd = [await work(Q1.rowId, { settings: SDUP }), await work(Q2.rowId, { settings: SDUP })];
  check("... each of them, worked again (changing nothing), queues none of the others back: the new row stays done (before the review each claim queued the others, for the whole of the own row's pass)",
    qd.every((w) => w.values.duplicate_of?.row_id === QL.rowId && paidCalls(w) === 0) && (await statusOf(Q1.rowId)) === "done" && (await statusOf(Q2.rowId)) === "done" &&
      (await statusOf(q3Row)) === "done",
    JSON.stringify({ q1: await statusOf(Q1.rowId), q2: await statusOf(Q2.rowId), q3: await statusOf(q3Row) }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [QL.rowId]);

  section("C12p. The sweep's look at the bases: at most `limit` a sweep, each sweep after the base the last one stopped at, back to the first at the end (the review's B5); a look that fails stops none of the sweep's other repairs (CC4)");
  await addClient(F, { places: [IL("Springfield"), IL("Peoria")] });
  resetClientChecks();
  const cpF = BASE_ROWS.find((r) => r.key === "company_pipeline")?.value ?? {};
  const SF = settingsWith({ spend_caps: HIGH_CAPS, company_pipeline: { ...cpF, duplicates: { enabled: true, tags: [F] } } });
  // Two streets and the company with no street (its own row holds K beside the street records two other rows hold).
  const threeCos = async (/** @type {string} */ slug, /** @type {string} */ name) => {
    const a = company(`${slug}a`, name);
    plan("C31", a, { company_emails_found: "N/A" });
    const A1 = await runCompany(F, a, { settings: SF });
    const B1 = await runCompany(F, company(`${slug}b`, name, { hq: OAK }), { settings: SF });
    const L1 = await runCompany(F, company(`${slug}l`, name, { hq: NO_STREET }), { settings: SF });
    return { A: A1.rowId, B: B1.rowId, L: L1.rowId, base: keyOf(a), ok: own(A1.cells.duplicate_of) && own(B1.cells.duplicate_of) && own(L1.cells.duplicate_of) };
  };
  const bx = await threeCos("dpcura", "Acme Cursor A Dental"); // X: settled (its K holder's own pass changes nothing)
  const by = await threeCos("dpcurb", "Acme Cursor B Dental"); // Y: one street's only row deleted below (no claim runs)
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [by.B]);
  check("(setup) two bases each with two street companies and the company with no street, X sorting before Y; one of Y's streets' only row deleted (its K holder's own pass would now merge it into the street left)",
    bx.ok && by.ok && bx.base < by.base, JSON.stringify({ x: bx.base, y: by.base }));
  resetSweepBasesState();
  const bl1 = await sweepCompanyDuplicates(pool, { settings: SF, limit: 1 });
  const at1 = sweepBasesState().after;
  const bl2 = await sweepCompanyDuplicates(pool, { settings: SF, limit: 1 });
  const at2 = sweepBasesState().after;
  const bl3 = await sweepCompanyDuplicates(pool, { settings: SF, limit: 1 });
  const at3 = sweepBasesState().after;
  check("one base a sweep (limit 1): the first looks at X (settled: nothing queued); the next goes on to Y and queues every holder whose own pass would change anything (why.base: K's holder, to merge into the street left, and that street's own row, which would yield to it); the next finds no base after Y and starts from the first again (a fixed first base read on every sweep would never reach Y)",
    bl1.bases === 1 && !bl1.why.base && at1?.tag === F && at1?.key === bx.base && (await statusOf(bx.L)) === "done" &&
      bl2.bases === 1 && bl2.why.base === 2 && at2?.key === by.base && (await statusOf(by.L)) === "queued" && (await statusOf(by.A)) === "queued" && bl3.bases === 0 && at3 === null &&
      !bl1.baseError && !bl2.baseError && !bl3.baseError,
    JSON.stringify({ bl1, at1, bl2, at2, bl3, at3 }));
  const cz = company("dpcurz", "Acme Cursor Z Dental");
  plan("C31", cz, { company_emails_found: "N/A" });
  const ZA = await runCompany(F, cz, { settings: SF });
  const ZD = await runCompany(F, company("dpcurz2", "Acme Cursor Z Dental", { hq: MAIN2 }), { settings: SF });
  const bl5 = await sweepCompanyDuplicates(pool, { settings: SF, limit: 1 }); // the look starts from the first again: X
  const at5 = sweepBasesState().after;
  const zdAt5 = await statusOf(ZD.rowId);
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [ZA.rowId]); // its own row deleted: the sweep queues it to take over
  const timesOut = wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) =>
    /regexp_replace\(r\.key/.test(sql) ? Promise.reject(Object.assign(new Error("made-up: canceling statement due to statement timeout"), { code: "57014" })) : q(sql, params));
  const bl6 = await sweepCompanyDuplicates(timesOut, { settings: SF });
  check("a look at the bases that fails (a made-up statement timeout): counted (baseError), where the next look starts kept, and the sweep's other repairs queued all the same (the deleted own row's passing duplicate, to take over)",
    ZD.cells.duplicate_of?.value?.row_id === ZA.rowId && at5?.key === bx.base && !(bl5.why.holder_gone) && zdAt5 === "done" &&
      /made-up: canceling statement due to statement timeout/.test(bl6.baseError ?? "") && (bl6.why.holder_gone ?? 0) === 1 && (await statusOf(ZD.rowId)) === "queued" &&
      sweepBasesState().after?.key === bx.base,
    JSON.stringify({ bl5, at5, bl6, after: sweepBasesState().after }));
  resetSweepBasesState();

  await partC12Window();

  section("C12q. The nudge of a no-place holder runs inside the claim's transaction: a nudge that fails fails the claim, which is tried again whole and nudges (the review's E7)");
  const nzCo = company("dpnudge", "Acme Nudge Dental", { hq: NO_CITY });
  plan("C31", nzCo, { company_emails_found: "N/A" });
  const NZ = await runCompany(E, nzCo, { settings: SDUP }); // no city, passing (the client takes the whole state): it holds ns1|<name>|<site>
  const nzKey = `ns1|${keyName(nameOf(nzCo))}|${dom("dpnudge")}`;
  const pzRow = await addCompanyRow(E, company("dpnudge", "Acme Nudge Dental")); // placed (Springfield, 100 Main Street), the same website
  let nudgeFails = 1;
  const nudgeDb = wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) =>
    /LEFT JOIN enrich_companies e ON e\.row_id = r\.row_id/.test(sql) && nudgeFails-- > 0
      ? Promise.reject(Object.assign(new Error("made-up: the connection dropped"), { code: "08006" }))
      : q(sql, params));
  const { table: eTable, columns: eCols } = await tableDef(pool, tables[E].companies);
  const pzChanged = new Map();
  const pz1 = await runRow({
    row: { id: String(pzRow), created_at: new Date(), run_force: null, next_run_at: new Date() }, table: eTable, columns: eCols,
    cells: new Map((await all(`SELECT column_key, status, value, display, note, input_hash FROM enrich_cells WHERE row_id = $1`, [pzRow])).map((c) => [c.column_key, c])),
    env: KEYS, db: nudgeDb, settings: SDUP, hooks: { changed: (k, c) => pzChanged.set(k, c) },
  });
  check("(setup) the row with no city holds its ns1 key; a placed row of the same name and website, its first pass's nudge failing: its cell an error, retried; its claim undone whole (no record), and nothing queued",
    (await recordOf(E, nzKey))?.row_id === String(NZ.rowId) && pzChanged.get("duplicate_of")?.status === "error" &&
      /^The duplicate check could not be done: made-up: the connection dropped/.test(pzChanged.get("duplicate_of")?.note ?? "") && Boolean(pz1.retryable) &&
      !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE row_id = $1`, [pzRow])) && (await statusOf(NZ.rowId)) === "done",
    JSON.stringify({ cell: pzChanged.get("duplicate_of"), nz: await statusOf(NZ.rowId) }));
  const pz2 = await work(pzRow, { settings: SDUP });
  check("... tried again, it claims its street's record and nudges: the row with no city is queued",
    own(pz2.cell("duplicate_of")) && (await recordOf(E, recKey(nzCo)))?.row_id === String(pzRow) && (await statusOf(NZ.rowId)) === "queued",
    JSON.stringify({ cell: pz2.cell("duplicate_of"), nz: await statusOf(NZ.rowId) }));
  await work(NZ.rowId, { settings: SDUP });
  check("... which, worked, marks itself the placed row's duplicate and gives its ns1 key up",
    (await markOf(NZ.rowId))?.holder === String(pzRow) && (await markOf(NZ.rowId))?.key === recKey(nzCo) && !(await recordOf(E, nzKey)),
    JSON.stringify(await markOf(NZ.rowId)));

  section("C12r. A marked duplicate whose office moves to another street of its town, worked again: a company of its own at the new street (it pays), or that street's duplicate; a backfill mark's was and marked dropped (the review's E8)");
  const mvCo = company("dpmv1", "Acme Moving Dental");
  plan("C31", mvCo, { company_emails_found: "N/A" });
  const MV1 = await runCompany(D, mvCo, { settings: SDUP }); // 100 Main Street: its own row
  const MV2 = await runCompany(D, company("dpmv2", "Acme Moving Dental", { hq: MAIN2 }), { settings: SDUP }); // the same street: its duplicate
  const MV3 = await runCompany(D, company("dpmv3", "Acme Moving Dental", { hq: { ...SPRINGFIELD, street: "100 Main Street, Suite 3" } }), { settings: SDUP });
  // As the backfill marks a row (stage 7): the outcome it replaced (was) and when (marked), kept on the cell.
  for (const id of [MV2.rowId, MV3.rowId]) {
    await pool.query(`UPDATE enrich_cells SET value = value || '{"was": "No general email found", "marked": "2026-12-19"}'::jsonb WHERE row_id = $1 AND column_key = 'duplicate_of'`, [id]);
  }
  check("(setup) one company at 100 Main Street: its own row and two duplicates, each marked by the backfill (was and marked on the cell)",
    own(MV1.cells.duplicate_of) && [MV2, MV3].every((x) => x.cells.duplicate_of?.value?.row_id === MV1.rowId) &&
      (await cellsOf(MV2.rowId)).duplicate_of?.value?.was === "No general email found" && (await cellsOf(MV3.rowId)).duplicate_of?.value?.marked === "2026-12-19");
  await setInput(MV2.rowId, "offices", companyInputs(company("dpmv2", "Acme Moving Dental", { hq: OAK }), { source: SOURCE_BOUGHT }).offices);
  await requeueIds([MV2.rowId]);
  const mv2 = await work(MV2.rowId, { settings: SDUP });
  check("a duplicate moved to 200 Oak Avenue (the same town), no row of its name there yet: its own company, that street's record its own, its mark and the backfill's was and marked gone, and it pays; the old street's company keeps its own row",
    own(mv2.cell("duplicate_of")) && mv2.cell("duplicate_of")?.note === "This row is the company's own row: no earlier row of this client has the same name, city and state at this street (200 Oak Avenue)." &&
      !mv2.cell("duplicate_of")?.value && (await recordOf(D, recKey(mvCo, OAK_ST)))?.row_id === String(MV2.rowId) && !(await markOf(MV2.rowId)) && mv2.paid.probe > 0 &&
      (await recordOf(D, recKey(mvCo)))?.row_id === String(MV1.rowId),
    JSON.stringify({ cell: mv2.cell("duplicate_of"), paid: mv2.paid }));
  await setInput(MV3.rowId, "offices", companyInputs(company("dpmv3", "Acme Moving Dental", { hq: OAK }), { source: SOURCE_BOUGHT }).offices);
  await requeueIds([MV3.rowId]);
  const mv3 = await work(MV3.rowId, { settings: SDUP });
  const mv3v = mv3.cell("duplicate_of")?.value ?? {};
  check("... another such duplicate moved there: that street's duplicate (of the row that moved there first), paying nothing, the backfill's was and marked dropped with the old own row and key",
    mv3v.row_id === MV2.rowId && mv3v.key === recKey(mvCo, OAK_ST) && !("was" in mv3v) && !("marked" in mv3v) && paidCalls(mv3) === 0 &&
      (await markOf(MV3.rowId))?.key === recKey(mvCo, OAK_ST) && (await markOf(MV3.rowId))?.holder === String(MV2.rowId),
    JSON.stringify({ cell: mv3.cell("duplicate_of"), paid: mv3.paid }));

  await partC12Website(paidCells);
  await partC12WindowAll();
}

/**
 * C12p2: the sweep's base look by its window (2026-12-22), and the sweep's statements each in a transaction of its own
 * with SET LOCAL statement_timeout (the writes in one), on a client of its own (PVTEST_G).
 */
async function partC12Window() {
  section("C12p2. The look's window (2026-12-22): a look walks at most `window` records after where the last one stopped and reads the bases of at most `limit` that match, moving on by the window when few or none match and by the limit when many do, back to the first after the end, so every base is looked at in turn and a cycle finds what the look before the window found; each statement of the sweep runs in a transaction of its own with SET LOCAL statement_timeout, so the server stops one the worker gives up on; the requeue and then the rechecks' clear run in one, and where the next look starts moves only once they are in, so a base read, a requeue or a clear the server stops loses nothing; the clear leaves a recheck set after the sweep read the mark, each mark compared with the recheck_at it was itself read with");
  await addClient(G, { places: [IL("Springfield"), IL("Peoria")] });
  resetClientChecks();
  const cpG = BASE_ROWS.find((r) => r.key === "company_pipeline")?.value ?? {};
  const SGWIN = settingsWith({ spend_caps: HIGH_CAPS, company_pipeline: { ...cpG, duplicates: { enabled: true, tags: [G] } } });
  const threeOn = async (/** @type {string} */ slug, /** @type {string} */ name) => {
    const a = company(`${slug}a`, name);
    plan("C31", a, { company_emails_found: "N/A" });
    const A1 = await runCompany(G, a, { settings: SGWIN });
    const B1 = await runCompany(G, company(`${slug}b`, name, { hq: OAK }), { settings: SGWIN });
    const L1 = await runCompany(G, company(`${slug}l`, name, { hq: NO_STREET }), { settings: SGWIN });
    return { A: A1.rowId, B: B1.rowId, L: L1.rowId, co: a, ok: own(A1.cells.duplicate_of) && own(B1.cells.duplicate_of) && own(L1.cells.duplicate_of) };
  };
  const wx = await threeOn("dpwina", "Acme Window A Dental"); // X: K held by its company with no street beside two street records
  const wy = await threeOn("dpwinb", "Acme Window B Dental"); // Y: the same
  // Z: a row with no street first (K), then the name's one street: adopted, so the row with no street holds K and the
  // street's record (two records of one holder: both match).
  const wzCo = company("dpwincl", "Acme Window C Dental", { hq: NO_STREET });
  plan("C31", wzCo, { company_emails_found: "N/A" });
  const WZL = await runCompany(G, wzCo, { settings: SGWIN });
  const WZA = await runCompany(G, company("dpwinca", "Acme Window C Dental"), { settings: SGWIN });
  const byKey = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);
  const wantKeys = [keyOf(wx.co), recKey(wx.co, MAIN_ST), recKey(wx.co, OAK_ST), keyOf(wy.co), recKey(wy.co, MAIN_ST), recKey(wy.co, OAK_ST), keyOf(wzCo), recKey(wzCo, MAIN_ST)].sort(byKey);
  const gRecs = (await all(`SELECT key FROM enrich_company_records WHERE client_tag = $1 ORDER BY key`, [G])).map((r) => r.key);
  // The look before the window, as it read the records (BASES_BEFORE_WINDOW): K beside street records, and Z's two
  // records (one holder holding both).
  const gRef = (await all(BASES_BEFORE_WINDOW, [[G], DUPLICATE_COLUMN, 1_000_000, null, null])).map((r) => r.key);
  const wantHits = [keyOf(wx.co), keyOf(wy.co), keyOf(wzCo), recKey(wzCo, MAIN_ST)].sort(byKey);
  check("(setup) a client of its own with 8 records in 3 bases, in (client, key) order: X and Y three each (K and two streets) and Z two (K and its street, both held by the row with no street that adopted the street's row); the look before the window finds X's K, Y's K and both of Z's",
    wx.ok && wy.ok && own(WZL.cells.duplicate_of) && WZA.cells.duplicate_of?.value?.row_id === WZL.rowId &&
      JSON.stringify(gRecs) === JSON.stringify(wantKeys) && JSON.stringify(gRef) === JSON.stringify(wantHits),
    JSON.stringify({ gRecs, gRef, z: WZA.cells.duplicate_of }));
  const posOf = (/** @type {string} */ k) => gRecs.indexOf(k);
  /** The rows each look's walk gave (BASES), and each sweep's bases, base queues, error and where the next look starts. */
  const lookRows = /** @type {any[][]} */ ([]);
  const recording = wrappedDb((q) => async (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
    const r = await q(sql, params);
    if (/row_number\(\) OVER/.test(sql)) lookRows.push(r.rows);
    return r;
  });
  const cycle = async (/** @type {number} */ looks, /** @type {{ limit?: number, window?: number }} */ opts) => {
    resetSweepBasesState();
    lookRows.length = 0;
    const out = [];
    for (let i = 0; i < looks; i++) {
      const s = await sweepCompanyDuplicates(recording, { settings: SGWIN, ...opts });
      const after = sweepBasesState().after;
      out.push({ bases: s.bases, base: s.why.base ?? 0, error: s.baseError, at: after ? (after.tag === G ? posOf(after.key) : `other:${after.tag}`) : null });
    }
    const hits = lookRows.flat().filter((r) => r.hit === true).map((r) => r.key);
    return { out, hits, given: lookRows.map((rows) => rows.length) };
  };
  // Window 2: [X.K, X.a] [X.a, Y.K] [Y.a, Y.a] [Z.K, Z.a] [] and then from the first again.
  const w2 = await cycle(6, { window: 2 });
  const w2First = w2.hits.slice(0, 4);
  check("window 2: each look walks 2 records; the first reads X (its window's last record no match: the next look starts after it), the second Y, the third none and still moves on by its window, the fourth Z (both its records, one base), the fifth finds the end and the sixth starts from the first; the cycle's matches are the look before the window's, each once, in order",
    JSON.stringify(w2.out.map((o) => [o.bases, o.at])) === JSON.stringify([[1, 1], [1, 3], [0, 5], [1, 7], [0, null], [1, 1]]) &&
      w2.out.every((o) => o.base === 0 && o.error === null) && JSON.stringify(w2First) === JSON.stringify(gRef),
    JSON.stringify(w2));
  // Limit 1, window 3: each look stops at its first match; the window still bounds a walk with none.
  const l1 = await cycle(5, { limit: 1, window: 3 });
  check("limit 1 and window 3: each look stops at its first match (X's K, then Y's K as its window's last record, then Z's K, then Z's street) and the next starts after it; then the end; the same matches",
    JSON.stringify(l1.out.map((o) => [o.bases, o.at])) === JSON.stringify([[1, 0], [1, 3], [1, 6], [1, 7], [0, null]]) &&
      JSON.stringify(l1.hits) === JSON.stringify(gRef) && l1.out.every((o) => o.error === null),
    JSON.stringify(l1));
  // Limit 2, window 3: the window's last record (no match) as the limit's second row, then two matches in one look.
  const l2 = await cycle(4, { limit: 2, window: 3 });
  check("limit 2 and window 3: a window of one match ends on a record that is none (the next look starts after it); Z's two matches fill a look's limit; then the end; the same matches",
    JSON.stringify(l2.out.map((o) => [o.bases, o.at])) === JSON.stringify([[1, 2], [1, 5], [1, 7], [0, null]]) &&
      JSON.stringify(l2.hits) === JSON.stringify(gRef) && l2.given.every((n) => n <= 2) && l2.out.every((o) => o.error === null),
    JSON.stringify(l2));
  // A base that changed with no claim running, in a later window than the first look's: found when its window comes.
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [wy.B]); // Y's Oak Avenue's only row: K's holder would merge into Main Street
  const ch = await cycle(2, { window: 2 });
  check("Y changed (its Oak Avenue's only row deleted): the first look (X) queues nothing, the next one walks to Y's K and queues every holder whose own pass would change anything (K's holder and Main Street's own row)",
    ch.out[0].base === 0 && ch.out[1].bases === 1 && ch.out[1].base === 2 && (await statusOf(wy.L)) === "queued" && (await statusOf(wy.A)) === "queued" &&
      (await statusOf(wx.L)) === "done",
    JSON.stringify(ch));

  // The statements: each in a transaction of its own on a client (BEGIN, SET LOCAL statement_timeout, the statement,
  // COMMIT), but the base look's in one read-only transaction and the writes in one (the requeue, then the rechecks'
  // clear); on the pool itself only keyLists' reads. A sweep that has all of them: Z's duplicate marked recheck_at, and
  // Y's holders done again (as before the sweep above queued them), so its look (window 4: X's K to Y's K) queues them;
  // where the next look starts is noted at each statement.
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = ANY($1::bigint[])`, [[wy.L, wy.A]]);
  await pool.query(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1`, [WZA.rowId]);
  /** @type {Array<{ on: string | number, sql: string, at: string | null }>} */
  const stmts = [];
  let clients = 0;
  const logged = {
    query: (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
      stmts.push({ on: "pool", sql: sql.trim(), at: sweepBasesState().after?.key ?? null });
      return pool.query(sql, params);
    },
    connect: async () => {
      const c = await pool.connect();
      const id = ++clients;
      return {
        query: (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
          stmts.push({ on: id, sql: sql.trim(), at: sweepBasesState().after?.key ?? null });
          return c.query(sql, params);
        },
        release: (/** @type {any} */ e) => c.release(e),
      };
    },
  };
  resetSweepBasesState();
  const lg = await sweepCompanyDuplicates(logged, { settings: SGWIN, window: 4 });
  const lgAfter = sweepBasesState().after;
  /** @type {Map<string | number, Array<{ on: string | number, sql: string, at: string | null }>>} */
  const perClient = new Map();
  for (const s of stmts) perClient.set(s.on, [...(perClient.get(s.on) ?? []), s]);
  const onClients = [...perClient].filter(([on]) => on !== "pool").map(([, list]) => list);
  const txs = onClients.map((list) => list.map((s) => s.sql));
  const lookTx = txs.find((l) => l.some((s) => /row_number\(\) OVER/.test(s)));
  const writes = onClients.find((list) => list.some((s) => /^WITH q AS \(UPDATE enrich_rows/.test(s.sql)));
  const writeTx = txs.find((l) => l.some((s) => /^WITH q AS \(UPDATE enrich_rows/.test(s)));
  check("each statement of the sweep in a transaction of its own on a client: BEGIN, SET LOCAL statement_timeout = '60s' (under the pool's 70 s query timeout), the statement, COMMIT; the base look's BASES and the bases' reads in one read-only transaction; the writes in one, the requeue and then the rechecks' clear (both or neither, the marks locked only for the clear), where the next look starts moved only after its COMMIT; on the pool only keyLists' reads; never a session SET",
    DUPLICATES_SWEEP_STATEMENT_TIMEOUT === "60s" && txs.length === 5 && !lg.baseError && lg.bases === 2 &&
      lg.cleared === 1 && lg.queued === 3 && lg.why.recheck === 1 && lg.why.base === 2 &&
      txs.every((l) => /^BEGIN( READ ONLY)?$/.test(l[0]) && l[1] === "SET LOCAL statement_timeout = '60s'" && l[l.length - 1] === "COMMIT" && l.length >= 4) &&
      txs.filter((l) => l !== lookTx && l !== writeTx).every((l) => l.length === 4) &&
      lookTx?.[0] === "BEGIN READ ONLY" && lookTx.length === 6 && /CROSS JOIN LATERAL \(\s*SELECT r0\.key/.test(lookTx[3]) && /FROM enrich_company_duplicates d\s+JOIN enrich_rows y/.test(lookTx[4]) &&
      writeTx?.[0] === "BEGIN" && writeTx.length === 5 && /^WITH q AS \(UPDATE enrich_rows/.test(writeTx[2]) && /^UPDATE enrich_company_duplicates d SET recheck_at = NULL/.test(writeTx[3]) &&
      (writes ?? []).every((s) => s.at === null) && lgAfter?.key === gRecs[3] &&
      (await markOf(WZA.rowId))?.recheck_at === null && (await statusOf(WZA.rowId)) === "queued" && (await statusOf(wy.L)) === "queued" && (await statusOf(wy.A)) === "queued" &&
      (perClient.get("pool") ?? []).every((s) => !/enrich_company_records|enrich_company_duplicates|enrich_rows\b/.test(s.sql)) &&
      stmts.every((s) => !/^\s*SET (SESSION )?statement_timeout/i.test(s.sql)),
    JSON.stringify({ n: txs.length, lengths: txs.map((l) => l.length), look: lookTx?.map((s) => s.slice(0, 40)), writeTx: writeTx?.map((s) => s.slice(0, 40)),
      writesAt: writes?.map((s) => s.at), lgAfter: lgAfter?.key === gRecs[3], lg, pool: (perClient.get("pool") ?? []).map((s) => s.sql.slice(0, 60)) }));
  const worker = readFileSync(fileURLToPath(new URL("./enrich-worker.mjs", import.meta.url)), "utf8");
  check("... the worker's sweep runs on the housekeeping pool, whose query timeout (70 s, the client's alone) is longer than the statement timeout",
    /const housekeepingPool = new pg\.Pool\(\{[^}]*query_timeout: 70_000,/.test(worker) && /sweepCompanyDuplicates\(housekeepingPool, \{ settings \}\)/.test(worker) &&
      Number(DUPLICATES_SWEEP_STATEMENT_TIMEOUT.replace(/s$/, "")) * 1000 < 70_000);
  // The server stops a statement at the timeout: a statement made slow (a 3 s sleep in its place) with a 300 ms timeout,
  // on a pool of one connection (the same backend before and after), whose client sets no query timeout of its own.
  const one1 = new pg.Pool({ connectionString: url, max: 1 });
  try {
    /** @type {Array<{ on: number, sql: string, stopped: boolean, rows: any[] | null }>} */
    const seen1 = [];
    let n1 = 0;
    /**
     * A pool on one1 whose statements `stops` picks sleep 3 s instead; each client's statements noted in seen1. `before`,
     * when given, runs before each of the clients' statements (on the test's pool: another connection, outside the sweep's
     * transactions).
     */
    const stopping = (/** @type {(sql: string) => boolean} */ stops, /** @type {((sql: string) => Promise<void>) | null} */ before = null) => ({
      query: (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => one1.query(sql, params),
      connect: async () => {
        const c = await one1.connect();
        const id = ++n1;
        return {
          query: async (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
            if (before) await before(sql);
            const s = { on: id, sql: sql.trim(), stopped: stops(sql), rows: /** @type {any[] | null} */ (null) };
            seen1.push(s);
            const r = await (s.stopped ? c.query("SELECT pg_sleep(3) AS slept_for_c12p2") : c.query(sql, params));
            s.rows = r.rows;
            return r;
          },
          release: (/** @type {any} */ e) => c.release(e),
        };
      },
    });
    /** A statement of seen1 by its name (BASES, READ, MARKS, CLEAR, REQUEUE, else its text), "!" when it was stopped. */
    const label = (/** @type {{ sql: string, stopped: boolean }} */ s) =>
      (/row_number\(\) OVER/.test(s.sql) ? "BASES" : s.sql === BASES_READ_SQL.trim() ? "READ" : s.sql === BASES_MARKS_SQL.trim() ? "MARKS"
        : /^UPDATE enrich_company_duplicates d SET recheck_at = NULL/.test(s.sql) ? "CLEAR" : /^WITH q AS \(UPDATE enrich_rows/.test(s.sql) ? "REQUEUE"
          : s.sql) + (s.stopped ? "!" : "");
    /** seen1's transactions, one a client, their statements named. */
    const txsOf = () => {
      /** @type {Map<number, string[]>} */
      const m = new Map();
      for (const s of seen1) m.set(s.on, [...(m.get(s.on) ?? []), label(s)]);
      return [...m.values()];
    };
    /** The one connection's backend and its statement_timeout, outside any transaction. */
    const conn1 = async () => (await one1.query(`SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout`)).rows[0];
    const own1 = await conn1();
    const T300 = "SET LOCAL statement_timeout = '300ms'";
    const statuses = (/** @type {unknown[]} */ ids) => Promise.all(ids.map((id) => statusOf(id)));

    // A look made slow: a sleep in place of BASES.
    resetSweepBasesState();
    await sweepCompanyDuplicates(recording, { settings: SGWIN, window: 1 }); // the next look starts after X's K
    const before = sweepBasesState().after;
    const t1 = Date.now();
    const sl = await sweepCompanyDuplicates(stopping((sql) => /row_number\(\) OVER/.test(sql)), { settings: SGWIN, window: 1, statementTimeout: "300ms" });
    const took = Date.now() - t1;
    const left = await one(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%slept_for_c12p2%' AND pid <> pg_backend_pid()`);
    const after = await conn1();
    check("a look slower than the statement timeout: the server cancels it (57014) well before the 3 s it asked for, nothing of it left running, counted as baseError with where the next look starts kept, and the connection's statement_timeout back to its own afterwards (SET LOCAL, never the session's)",
      /canceling statement due to statement timeout/.test(sl.baseError ?? "") && took < 2500 && left.n === 0 && before?.key === gRecs[0] &&
        sweepBasesState().after?.key === gRecs[0] && after.pid === own1.pid && after.timeout === own1.timeout && after.timeout !== "300ms",
      JSON.stringify({ sl, took, left, after, own1 }));

    // BASES goes through and a read of its bases does not (the review's M4: where the next look starts must stay). Y's
    // holders and Z's duplicate done again (the sweep of the statements above queued them), and the next look starting
    // after X's last record, so a look of window 1 walks Y's K: a match whose two holders its base read would queue.
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = ANY($1::bigint[])`, [[wy.L, wy.A, WZA.rowId]]);
    resetSweepBasesState();
    const at3 = await sweepCompanyDuplicates(recording, { settings: SGWIN, window: 3 });
    const from3 = sweepBasesState().after?.key;
    for (const [name, readSql, stopped] of /** @type {Array<[string, string, string[]]>} */ ([
      ["BASES_READ_SQL", BASES_READ_SQL, ["READ!"]],
      ["BASES_MARKS_SQL", BASES_MARKS_SQL, ["READ", "MARKS!"]],
    ])) {
      seen1.length = 0;
      const rf = await sweepCompanyDuplicates(stopping((sql) => sql === readSql), { settings: SGWIN, window: 1, statementTimeout: "300ms" });
      const txs1 = txsOf();
      const walked = seen1.find((s) => label(s) === "BASES")?.rows ?? [];
      const st = await statuses([wy.L, wy.A]);
      const conn = await conn1();
      check(`BASES goes through (Y's K a match) and the server stops ${name} (57014): counted as baseError, the look's transaction rolled back, where the next look starts kept (after X's last record, not moved to Y's K), nothing queued (Y's two holders still done), neither a requeue nor a clear run (no recheck cleared), and the connection's statement_timeout back to its own`,
        from3 === gRecs[2] && at3.queued === 0 && !at3.baseError && /canceling statement due to statement timeout/.test(rf.baseError ?? "") &&
          JSON.stringify(txs1.find((l) => l.includes("BASES"))) === JSON.stringify(["BEGIN READ ONLY", T300, "BASES", ...stopped, "ROLLBACK"]) &&
          walked.some((x) => x.key === gRecs[3] && x.hit === true) && sweepBasesState().after?.key === gRecs[2] &&
          rf.queued === 0 && rf.cleared === 0 && !rf.why.base && st.every((s) => s === "done") && txs1.flat().every((s) => !/^(CLEAR|REQUEUE)/.test(s)) &&
          conn.pid === own1.pid && conn.timeout === own1.timeout,
        JSON.stringify({ at3: { queued: at3.queued, error: at3.baseError }, from3, rf, txs1, walked, after: sweepBasesState().after, st, conn, own1 }));
    }

    // The writes' one transaction, the requeue first and then the clear: Z's duplicate marked recheck_at again, the look
    // going through (Y's K: its two holders to queue), and the server stopping the requeue (the clear never runs), then
    // the clear (the requeue that ran before it in the same transaction is undone with it).
    await pool.query(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1`, [WZA.rowId]);
    for (const [name, stops, writes1, how] of /** @type {Array<[string, (sql: string) => boolean, string[], string]>} */ ([
      ["the requeue", (sql) => /^\s*WITH q AS \(UPDATE enrich_rows/.test(sql), ["BEGIN", T300, "REQUEUE!", "ROLLBACK"], "the clear never run"],
      ["the clear", (sql) => /^\s*UPDATE enrich_company_duplicates d SET recheck_at = NULL/.test(sql), ["BEGIN", T300, "REQUEUE", "CLEAR!", "ROLLBACK"],
        "the requeue that ran before it in the same transaction undone"],
    ])) {
      seen1.length = 0;
      const wf = await sweepCompanyDuplicates(stopping(stops), { settings: SGWIN, window: 1, statementTimeout: "300ms" })
        .then(() => ({ code: "none", message: "" }), (e) => ({ code: String(e?.code), message: String(e?.message ?? e) }));
      const wfTxs = txsOf();
      const wfMark = await markOf(WZA.rowId);
      const wfSt = await statuses([WZA.rowId, wy.L, wy.A]);
      const wfConn = await conn1();
      check(`the look goes through (Y's K, two holders to queue) with a recheck to clear (Z's duplicate), and the server stops ${name} (57014): the sweep throws with neither the requeue nor the clear written (${how}: the recheck kept, nothing queued), where the next look starts kept though the look went through, and the connection's statement_timeout back to its own`,
        wf.code === "57014" && /canceling statement due to statement timeout/.test(wf.message) &&
          JSON.stringify(wfTxs.find((l) => l.includes("BASES"))) === JSON.stringify(["BEGIN READ ONLY", T300, "BASES", "READ", "MARKS", "COMMIT"]) &&
          JSON.stringify(wfTxs.find((l) => l.some((s) => /^(REQUEUE|CLEAR)/.test(s)))) === JSON.stringify(writes1) &&
          wfMark != null && wfMark.recheck_at != null && wfSt.every((s) => s === "done") && sweepBasesState().after?.key === gRecs[2] &&
          wfConn.pid === own1.pid && wfConn.timeout === own1.timeout,
        JSON.stringify({ wf, wfTxs, wfMark, wfSt, after: sweepBasesState().after, wfConn, own1 }));
    }
    const rc = await sweepCompanyDuplicates(recording, { settings: SGWIN, window: 1 });
    const rcMark = await markOf(WZA.rowId);
    const rcSt = await statuses([WZA.rowId, wy.L, wy.A]);
    check("... and the next sweep, nothing stopped, finds the same rows again: the recheck cleared and its row queued, Y's two holders queued, and where the next look starts moved on to Y's K",
      rc.cleared === 1 && rc.queued === 3 && rc.why.recheck === 1 && rc.why.base === 2 && !rc.baseError && sweepBasesState().after?.key === gRecs[3] &&
        rcMark != null && rcMark.recheck_at === null && rcSt.every((s) => s === "queued"),
      JSON.stringify({ rc, after: sweepBasesState().after, rcMark, rcSt }));

    // A queued row's recheck as the sweep's only work (the re-review's X3: rechecks to clear and nothing to queue still
    // clear): Z's duplicate, queued by the sweep above, marked recheck_at again; Y's holders queued too, and the look's one
    // record (after Y's K) no match.
    const T60 = `SET LOCAL statement_timeout = '${DUPLICATES_SWEEP_STATEMENT_TIMEOUT}'`;
    await pool.query(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1`, [WZA.rowId]);
    seen1.length = 0;
    const qo = await sweepCompanyDuplicates(stopping(() => false), { settings: SGWIN, window: 1 });
    const qoTxs = txsOf().filter((l) => l.some((s) => /^(REQUEUE|CLEAR)/.test(s)));
    const qoMark = await markOf(WZA.rowId);
    check("a queued row's recheck the sweep's only work: cleared 1 and queued 0 (nothing else found, no base looked at), the mark cleared and the row still queued, and the writes' transaction exactly BEGIN, SET LOCAL statement_timeout, the clear, COMMIT",
      qo.cleared === 1 && qo.queued === 0 && JSON.stringify(qo.why) === "{}" && qo.split === 0 && qo.bases === 0 && !qo.baseError &&
        qoMark != null && qoMark.recheck_at === null && (await statusOf(WZA.rowId)) === "queued" &&
        JSON.stringify(qoTxs) === JSON.stringify([["BEGIN", T60, "CLEAR", "COMMIT"]]),
      JSON.stringify({ qo, qoTxs, qoMark }));

    // A recheck a claim sets after the sweep read the mark (the re-review's race): Z's duplicate done with a recheck, and
    // between the sweep's read and its clear (just before the clear, after the requeue, on another connection, as a
    // claim's would be) its mark set again. The clear empties only a mark whose recheck_at is still the one the sweep
    // read, so the newer one stays, and the next sweep (the row's pass over, done again) queues the row again and clears
    // it.
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [WZA.rowId]);
    const read0 = (await one(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1 RETURNING recheck_at::text AS at`, [WZA.rowId])).at;
    /** @type {string | null} */
    let newer = null;
    const markAgain = async (/** @type {string} */ sql) => {
      if (newer !== null || !/^\s*UPDATE enrich_company_duplicates d SET recheck_at = NULL/.test(sql)) return;
      newer = (await one(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1 RETURNING recheck_at::text AS at`, [WZA.rowId])).at;
    };
    seen1.length = 0;
    const nr = await sweepCompanyDuplicates(stopping(() => false, markAgain), { settings: SGWIN, window: 1 });
    const nrTxs = txsOf().filter((l) => l.some((s) => /^(REQUEUE|CLEAR)/.test(s)));
    const nrAt = (await one(`SELECT recheck_at::text AS at FROM enrich_company_duplicates WHERE row_id = $1`, [WZA.rowId]))?.at ?? null;
    const nrSt = await statusOf(WZA.rowId);
    check("a recheck set after the sweep read the mark (between its read and its clear): the requeue and the clear in one as ever, the row queued for the recheck read, and the newer recheck_at kept as it was set (cleared 0), for the next sweep",
      typeof read0 === "string" && typeof newer === "string" && newer !== read0 && nr.cleared === 0 && nr.queued === 1 && nr.why.recheck === 1 && !nr.baseError &&
        JSON.stringify(nrTxs) === JSON.stringify([["BEGIN", T60, "REQUEUE", "CLEAR", "COMMIT"]]) && nrAt === newer && nrSt === "queued",
      JSON.stringify({ read0, newer, nr, nrTxs, nrAt, nrSt }));
    await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [WZA.rowId]); // its pass over
    const nx = await sweepCompanyDuplicates(recording, { settings: SGWIN, window: 1 });
    const nxMark = await markOf(WZA.rowId);
    check("... and the next sweep handles it: the row queued again for the newer recheck and the mark cleared",
      nx.cleared === 1 && nx.queued === 1 && nx.why.recheck === 1 && !nx.why.base && !nx.baseError && nxMark != null && nxMark.recheck_at === null &&
        (await statusOf(WZA.rowId)) === "queued",
      JSON.stringify({ nx, nxMark }));

    // Each mark compared with the recheck_at it was itself read with (the re-review's MA, the read values handed to the
    // wrong marks, passed every check of one mark): two marks in one clear, read with different rechecks (Z's duplicate
    // and a second row at Z's street, its duplicate too). Unchanged, both are cleared. Then one is set again after the
    // read by a claim whose transaction began before it: now() is a transaction's start, so the recheck it writes is
    // older than the one read, and only the compare with the value read itself keeps it ("at most the one read" empties
    // it).
    const wzbId = await addCompanyRow(G, company("dpwinccb", "Acme Window C Dental"));
    const wzb = await work(wzbId, { settings: SGWIN });
    const two = [WZA.rowId, wzbId].sort((a, b) => a - b); // SWEEP's order (row id), so the clear's
    /** Both rows done and their marks given two different rechecks (the first row's a second older): each one set, by row. */
    const recheckTwo = async () => {
      await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = ANY($1::bigint[])`, [two]);
      const set = await all(
        `UPDATE enrich_company_duplicates SET recheck_at = now() - CASE WHEN row_id = $1 THEN interval '1 second' ELSE interval '0' END
          WHERE row_id = ANY($2::bigint[]) RETURNING row_id::text AS id, recheck_at::text AS at`,
        [two[0], two]
      );
      return Object.fromEntries(set.map((r) => [r.id, r.at]));
    };
    /** The two marks' recheck_at as the sweep's read gave them (seen1), by row. */
    const readTwo = () =>
      Object.fromEntries((seen1.find((s) => /d\.recheck_at::text AS recheck_at/.test(s.sql))?.rows ?? [])
        .filter((r) => two.some((id) => String(id) === r.row_id)).map((r) => [r.row_id, r.recheck_at]));
    const atsTwo = () => Promise.all(two.map(async (id) => (await one(`SELECT recheck_at::text AS at FROM enrich_company_duplicates WHERE row_id = $1`, [id]))?.at ?? null));
    const writesTwo = () => txsOf().filter((l) => l.some((s) => /^(REQUEUE|CLEAR)/.test(s)));
    const set2 = await recheckTwo();
    seen1.length = 0;
    const b2 = await sweepCompanyDuplicates(stopping(() => false), { settings: SGWIN, window: 1 });
    const b2Read = readTwo();
    const b2Txs = writesTwo();
    const b2At = await atsTwo();
    check("two marks in one clear, read with different rechecks (Z's duplicate and a second row at its street, its duplicate too): each compared with the recheck_at it was itself read with, both cleared (cleared 2) and both rows queued, in one requeue and one clear",
      b2.cleared === 2 && b2.queued === 2 && JSON.stringify(b2.why) === JSON.stringify({ recheck: 2 }) && !b2.baseError &&
        set2[two[0]] !== set2[two[1]] && two.every((id) => typeof set2[id] === "string" && b2Read[id] === set2[id]) &&
        wzb.cell("duplicate_of")?.value?.row_id === WZL.rowId && JSON.stringify(b2Txs) === JSON.stringify([["BEGIN", T60, "REQUEUE", "CLEAR", "COMMIT"]]) &&
        b2At.every((a) => a === null) && (await statuses(two)).every((s) => s === "queued"),
      JSON.stringify({ b2, b2At, set2, b2Read, b2Txs, wzb: wzb.cell("duplicate_of")?.value }));
    // The claim: BEGIN on a connection of its own before the two rechecks are set (its now() fixed then), and its write
    // of the second mark's recheck sent between the sweep's read and its clear (just before the clear, after the
    // requeue), then committed.
    const late = await pool.connect();
    try {
      await late.query("BEGIN");
      const began = (await late.query(`SELECT now()::text AS at`)).rows[0].at;
      const set3 = await recheckTwo();
      /** @type {string | null} */
      let wrote = null;
      const lateClaim = async (/** @type {string} */ sql) => {
        if (wrote !== null || !/^\s*UPDATE enrich_company_duplicates d SET recheck_at = NULL/.test(sql)) return;
        wrote = (await late.query(`UPDATE enrich_company_duplicates SET recheck_at = now() WHERE row_id = $1 RETURNING recheck_at::text AS at`, [two[1]])).rows[0].at;
        await late.query("COMMIT");
      };
      seen1.length = 0;
      const b3 = await sweepCompanyDuplicates(stopping(() => false, lateClaim), { settings: SGWIN, window: 1 });
      const b3Read = readTwo();
      const b3Txs = writesTwo();
      const b3At = await atsTwo();
      const older = (await one(`SELECT $1::timestamptz < $2::timestamptz AS x`, [began, set3[two[1]]]))?.x === true;
      check("... one of them set again after the read by a claim whose transaction began before it (its now(), the transaction's start, older than the recheck read): only that mark kept, as the claim wrote it, the other cleared (cleared 1), both rows queued",
        b3.cleared === 1 && b3.queued === 2 && JSON.stringify(b3.why) === JSON.stringify({ recheck: 2 }) && !b3.baseError &&
          b3At[0] === null && b3At[1] === wrote && wrote === began && older &&
          set3[two[0]] !== set3[two[1]] && two.every((id) => typeof set3[id] === "string" && b3Read[id] === set3[id]) &&
          JSON.stringify(b3Txs) === JSON.stringify([["BEGIN", T60, "REQUEUE", "CLEAR", "COMMIT"]]) && (await statuses(two)).every((s) => s === "queued"),
        JSON.stringify({ b3, b3At, wrote, began, older, set3, b3Read, b3Txs }));
    } finally {
      late.release(true); // its connection closed: a claim that never wrote (no clear sent) rolled back with it
    }
  } finally {
    await one1.end();
  }
  resetSweepBasesState();
}

/**
 * C12p3: whole cycles of the window's looks against the look before the window, on every client the C12 sections made
 * (every shape they left: K beside streets, aliases, adopters, companies of two or more streets, holders deleted,
 * parked in error or queued, split and no-place keys), with the sweep's writes held back so nothing changes while it
 * walks.
 */
async function partC12WindowAll() {
  section("C12p3. A cycle of the window's looks finds what the look before the window found, on every client of the C12 sections: each match once, in order, whatever the window and the limit");
  const tags = (await all(`SELECT DISTINCT client_tag FROM enrich_company_records WHERE starts_with(client_tag, $1) ORDER BY 1`, [PREFIX])).map((r) => r.client_tag);
  const ref = (await all(BASES_BEFORE_WINDOW, [tags, DUPLICATE_COLUMN, 1_000_000, null, null])).map((r) => `${r.client_tag}|${r.key}|${r.base}`);
  const records = (await one(`SELECT count(*)::int AS n FROM enrich_company_records WHERE client_tag = ANY($1::text[])`, [tags])).n;
  const settings = { company_pipeline: { duplicates: { enabled: true, tags } } };
  /** What each look's walk matched, the sweep's writes held back (its reads and the base look run as they are). */
  const seen = /** @type {string[]} */ ([]);
  const writesHeld = wrappedDb((q) => async (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
    if (/^\s*(WITH q AS \(UPDATE enrich_rows|UPDATE enrich_company_duplicates|DELETE FROM enrich_company_duplicates)/.test(sql)) return { rows: [{ n: 0 }], rowCount: 0 };
    const r = await q(sql, params);
    if (/row_number\(\) OVER/.test(sql)) seen.push(...r.rows.filter((x) => x.hit === true).map((x) => `${x.client_tag}|${x.key}|${x.base}`));
    return r;
  });
  const results = [];
  for (const opts of [{ limit: 3, window: 7 }, { limit: 1, window: 1 }, { limit: 5, window: 64 }, {}]) {
    resetSweepBasesState();
    seen.length = 0;
    let looks = 0;
    let error = null;
    do {
      const s = await sweepCompanyDuplicates(writesHeld, { settings, ...opts });
      looks++;
      if (s.baseError) {
        error = s.baseError;
        break;
      }
    } while (sweepBasesState().after !== null && looks < 20_000);
    results.push({ opts, looks, error, found: seen.length, same: JSON.stringify(seen) === JSON.stringify(ref) });
  }
  resetSweepBasesState();
  check(`... ${ref.length} matches among ${records} records of ${tags.length} clients: the same, in order, each once, for each window and limit (7 and 3, 1 and 1, 64 and 5, the defaults), each cycle ending at the end`,
    tags.length >= 4 && ref.length > 0 && results.every((r) => r.same && !r.error), JSON.stringify(results));
}

const PINE = { ...SPRINGFIELD, street: "300 Pine Road", postal_code: "62704" };
const PINE_ST = streetKey(PINE.street);
/** A made-up company on a website of its own that rows of another slug share: its domain and its address. */
const sharedWeb = (/** @type {string} */ slug) => ({ domain: dom(slug), website: `https://www.${dom(slug)}/locations` });

/**
 * C12s to C12z: the website refinement in the live claim (the owner's decision of 2026-12-18/19).
 *
 * @param {(rowId: number) => Promise<any[]>} paidCells  a row's paid steps' cells (partC12's)
 */
async function partC12Website(paidCells) {
  section("C12s. The website refinement: two streets of one name whose rows share a website of their own are one company: the second street's row is the first's duplicate (the company's own row holds that street's record too) and makes no paid call; its note names the website");
  const chain = sharedWeb("dpchain");
  const chainCo = company("dpchain1", "Acme Chain Dental", chain);
  plan("C31", chainCo, { company_emails_found: "N/A" });
  const CA = await runCompany(D, chainCo, { settings: SDUP }); // 100 Main Street
  const CB = await runCompany(D, company("dpchain2", "Acme Chain Dental", { hq: OAK, ...chain }), { settings: SDUP });
  const cbPaid = await paidCells(CB.rowId);
  check("the second street's row: 'Duplicate of row <own>' under its own street's record, which the own row now holds; no paid call; the note names the website and both streets",
    own(CA.cells.duplicate_of) && CB.cells.duplicate_of?.value?.row_id === CA.rowId && CB.cells.duplicate_of.value.key === recKey(chainCo, OAK_ST) &&
      (await recordOf(D, recKey(chainCo, OAK_ST)))?.row_id === String(CA.rowId) && (await recordOf(D, recKey(chainCo)))?.row_id === String(CA.rowId) &&
      paidCalls(CB.w) === 0 && cbPaid.every((c) => c.runs === 0) &&
      CB.cells.duplicate_of.note === `Same company as row ${CA.rowId}: the same name, city and state (${nameOf(chainCo)}, Springfield, IL) and the same website (${chain.domain}); row ${CA.rowId} is at another street of this company, this row at 200 Oak Avenue. This row makes no paid step; nothing on it is deleted.`,
    JSON.stringify({ cell: CB.cells.duplicate_of, paid: CB.w.paid }));

  section("C12t. ... a third street of the name with another website of its own (or none) is a company of its own, and pays");
  const CC = await runCompany(D, company("dpchain3", "Acme Chain Dental", { hq: PINE }), { settings: SDUP });
  check("a row at a third street with its own website: its own row, its street's record its own, and it pays; the chain's own row keeps its two streets",
    own(CC.cells.duplicate_of) && (await recordOf(D, recKey(chainCo, PINE_ST)))?.row_id === String(CC.rowId) && CC.w.paid.probe > 0 &&
      (await recordOf(D, recKey(chainCo, OAK_ST)))?.row_id === String(CA.rowId), JSON.stringify({ cell: CC.cells.duplicate_of, paid: CC.w.paid }));

  section("C12u. A row that glues two own rows' companies (its street's own row has another website; its own website is the other's): the companies merge on one own row (done, then the lowest id), the other marked under its own street's record and worked again: its paid steps stop, its contacts follow");
  const glue = sharedWeb("dpglue");
  const glueCo = company("dpglue1", "Acme Glue Dental", glue);
  plan("C31", glueCo, { company_emails_found: "N/A" });
  const GA = await runCompany(D, glueCo, { settings: SDUP }); // 100 Main Street, the glue's website
  const gbAddress = at("dpglue2", "office");
  plan("C31", glueCo, { company_emails_found: gbAddress });
  reoon({ [gbAddress]: "safe" });
  const GB = await runCompany(D, company("dpglue2", "Acme Glue Dental", { hq: OAK }), { settings: SDUP }); // 200 Oak Avenue, its own website: its own company
  const gbContacts = (await all(`SELECT row_id::text AS id FROM enrich_contacts WHERE company_row_id = $1`, [GB.rowId])).map((r) => r.id);
  check("(setup) two own rows at two streets of one name, different websites, each paid; the second found a general email",
    own(GA.cells.duplicate_of) && own(GB.cells.duplicate_of) && GB.w.paid.probe > 0 && gbContacts.length === 1, JSON.stringify({ gb: GB.cells.duplicate_of, gbContacts }));
  plan("C31", glueCo, { company_emails_found: "N/A" });
  const GC = await runCompany(D, company("dpglue3", "Acme Glue Dental", { hq: OAK, ...glue }), { settings: SDUP }); // 200 Oak Avenue on the glue's website
  const gbMark = await markOf(GB.rowId);
  check("the gluing row is the merged company's duplicate, paying nothing; the second own row's street record moved to the first, the second marked under it and worked again (now its duplicate, its paid steps not run again)",
    GC.cells.duplicate_of?.value?.row_id === GA.rowId && GC.cells.duplicate_of.value.key === recKey(glueCo, OAK_ST) && paidCalls(GC.w) === 0 &&
      (await recordOf(D, recKey(glueCo, OAK_ST)))?.row_id === String(GA.rowId) && (await recordOf(D, recKey(glueCo)))?.row_id === String(GA.rowId) &&
      gbMark?.key === recKey(glueCo, OAK_ST) && gbMark?.holder === String(GA.rowId) && (await cellsOf(GB.rowId)).duplicate_of?.value?.row_id === GA.rowId,
    JSON.stringify({ gc: GC.cells.duplicate_of, gbMark, gb: (await cellsOf(GB.rowId)).duplicate_of }));
  check("... the second own row's contact is listed under the company's own row now (stage 10), keeping the row it was found under",
    sameJson(await placedOf(gbContacts), { [gbContacts[0]]: `${GA.rowId}/${GB.rowId}` }) && (await summaryOf(GB.rowId)).listed === false,
    JSON.stringify(await placedOf(gbContacts)));

  section("C12v. The gluing row deleted (no claim runs): the sweep's look at the bases finds the company's own row holding two streets, queues it, and its own pass gives the street the website no longer joins back; that street's row claims it again");
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [GC.rowId]);
  resetSweepBasesState();
  const gs = await sweepCompanyDuplicates(pool, { settings: SDUP });
  const gaQueued = await statusOf(GA.rowId);
  await drain(D, { settings: SDUP });
  check("the sweep queues the merged company's own row (why.base); worked again it keeps its own street alone, and the other street's row, queued as it gave that up, is that street's own row again (no new payment: its paid answers are saved)",
    (gs.why.base ?? 0) >= 1 && gaQueued === "queued" && (await recordOf(D, recKey(glueCo)))?.row_id === String(GA.rowId) &&
      (await recordOf(D, recKey(glueCo, OAK_ST)))?.row_id === String(GB.rowId) && !(await markOf(GB.rowId)) && own((await cellsOf(GB.rowId)).duplicate_of),
    JSON.stringify({ gs, gaQueued, oak: await recordOf(D, recKey(glueCo, OAK_ST)), gb: (await cellsOf(GB.rowId)).duplicate_of }));
  resetSweepBasesState();

  section("C12w. A shared website (more than 3 names use it: enrich_shared_sites) never joins streets; a website becoming shared splits the company it joined, through the sweep (the daily refresh queues nothing)");
  const sh = sharedWeb("dpsharedweb");
  await pool.query(`INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, 9) ON CONFLICT (domain) DO NOTHING`, [sh.domain]);
  resetKeyListsCache();
  const shCo = company("dpshw1", "Acme Shared Web Dental", sh);
  plan("C31", shCo, { company_emails_found: "N/A" });
  const SW1 = await runCompany(D, shCo, { settings: SDUP });
  const SW2 = await runCompany(D, company("dpshw2", "Acme Shared Web Dental", { hq: OAK, ...sh }), { settings: SDUP });
  check("two streets on a shared website: two companies, each its own row and each paying",
    own(SW1.cells.duplicate_of) && own(SW2.cells.duplicate_of) && SW2.w.paid.probe > 0 && (await recordOf(D, recKey(shCo, OAK_ST)))?.row_id === String(SW2.rowId),
    JSON.stringify([SW1.cells.duplicate_of, SW2.cells.duplicate_of]));
  // The chain of C12s: its website made shared (as the daily refresh would find it), with no claim running.
  await pool.query(`INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, 9) ON CONFLICT (domain) DO NOTHING`, [chain.domain]);
  resetKeyListsCache();
  resetSweepBasesState();
  const cs = await sweepCompanyDuplicates(pool, { settings: SDUP });
  const caQueued = await statusOf(CA.rowId);
  await drain(D, { settings: SDUP });
  check("... the chain's website made shared: the sweep queues its own row, which keeps its own street alone; the second street's row, queued, is its own company again",
    (cs.why.base ?? 0) >= 1 && caQueued === "queued" && (await recordOf(D, recKey(chainCo)))?.row_id === String(CA.rowId) &&
      (await recordOf(D, recKey(chainCo, OAK_ST)))?.row_id === String(CB.rowId) && !(await markOf(CB.rowId)),
    JSON.stringify({ cs, caQueued, oak: await recordOf(D, recKey(chainCo, OAK_ST)) }));
  await pool.query(`DELETE FROM enrich_shared_sites WHERE domain = ANY($1::text[])`, [[sh.domain, chain.domain]]);
  resetKeyListsCache();
  resetSweepBasesState();

  section("C12x. Two rows of one name at two streets on one website, worked at once, 20 times: one own row (the base's lock), the other its duplicate, none of whose paid steps ran");
  /** @type {any[]} */
  const raceBad = [];
  for (let i = 0; i < 20; i++) {
    const w = sharedWeb(`dpwrace${i}`);
    const a = company(`dpwrace${i}a`, `Acme Web Race ${i} Dental`, w);
    const b = company(`dpwrace${i}b`, `Acme Web Race ${i} Dental`, { hq: OAK, ...w });
    plan("C31", a, { company_emails_found: "N/A" });
    const ra = await addCompanyRow(D, a);
    const rb = await addCompanyRow(D, b);
    await Promise.all([work(ra, { settings: SDUP }), work(rb, { settings: SDUP })]);
    await drain(D, { settings: SDUP });
    await sweepCompanyDuplicates(pool, { settings: SDUP });
    await drain(D, { settings: SDUP });
    const recs = await all(`SELECT key, row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 AND (key = $2 OR key = $3) ORDER BY key`,
      [D, recKey(a), recKey(a, OAK_ST)]);
    const ownId = recs[0]?.row_id;
    const dupId = ownId === String(ra) ? rb : ra;
    const mark = await markOf(dupId);
    const dupPaid = await paidCells(dupId);
    const ok = recs.length === 2 && recs.every((r) => r.row_id === ownId) && mark?.holder === ownId && mark.key === (dupId === ra ? recKey(a) : recKey(a, OAK_ST)) &&
      dupPaid.length > 0 && dupPaid.every((c) => c.runs === 0 && c.status === "skipped");
    if (!ok) raceBad.push({ i, ra, rb, recs, mark, dupPaid: dupPaid.filter((c) => c.runs > 0 || c.status !== "skipped").map((c) => c.column_key) });
  }
  resetSweepBasesState();
  check("20 races: one own row holding both streets' records each time, the other marked under its own street's record, no paid step of it run", raceBad.length === 0,
    JSON.stringify(raceBad.slice(0, 3)));

  section("C12y. The reservation: K's holder being worked holds K and a street's record (its street can't be read), and a row's company hangs on it (at none, its street apart; at its street, joined to it by a website): the row is unsure, reserves its street's record for that holder and is marked under it; the next row at that street, with no website, is unsure too and pays nothing");
  const res = sharedWeb("dpresv");
  const resCo = company("dpresv1", "Acme Reserve Dental", { hq: PINE, ...res });
  plan("C31", resCo, { company_emails_found: "N/A" });
  const R1 = await runCompany(D, resCo, { settings: SDUP }); // 300 Pine Road, the website: its own row
  const RL = await runCompany(D, company("dpresv2", "Acme Reserve Dental", { hq: NO_STREET }), { settings: SDUP }); // no street: K added for it
  const RB = await addCompanyRow(D, company("dpresv3", "Acme Reserve Dental", { hq: OAK })); // 200 Oak Avenue, its own website
  await work(RB, { settings: SDUP }); // a second street: its own company; the look after it queues R1 (its K is the company with no street's now)
  check("(setup) a street's own row with K too (its alias), then a second street's own row: the first queued to give K up",
    own(R1.cells.duplicate_of) && RL.cells.duplicate_of?.value?.row_id === R1.rowId && (await recordOf(D, keyOf(resCo)))?.row_id === String(R1.rowId) &&
      (await recordOf(D, recKey(resCo, PINE_ST)))?.row_id === String(R1.rowId) && (await recordOf(D, recKey(resCo, OAK_ST)))?.row_id === String(RB) &&
      (await statusOf(R1.rowId)) === "queued", JSON.stringify({ r1: await statusOf(R1.rowId) }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'running' WHERE id = $1`, [R1.rowId]); // the worker took it: its street can't be read now
  const R6 = await addCompanyRow(D, company("dpresv6", "Acme Reserve Dental", res)); // 100 Main Street, the website of 300 Pine Road
  const r6 = await work(R6, { settings: SDUP });
  const R7 = await addCompanyRow(D, company("dpresv7", "Acme Reserve Dental", { hq: MAIN2, website: null, domain: null })); // 100 Main Street, no website
  const r7 = await work(R7, { settings: SDUP });
  const m6 = await markOf(R6);
  const m7 = await markOf(R7);
  check("the row at 100 Main Street on that website: unsure, 'Duplicate of' K's holder for now, its street's record added for that holder (the reservation) and the row marked under it, recheck_at; the next row there with no website: unsure too (never a new own row); neither pays",
    r6.values.duplicate_of?.row_id === R1.rowId && r6.values.duplicate_of?.key === recKey(resCo) && (await recordOf(D, recKey(resCo)))?.row_id === String(R1.rowId) &&
      m6?.key === recKey(resCo) && m6?.recheck_at !== null && r7.values.duplicate_of?.row_id === R1.rowId && m7?.key === recKey(resCo) && m7?.recheck_at !== null &&
      paidCalls(r6) === 0 && paidCalls(r7) === 0 && /for now: row \d+ is being worked and its street can't be read/.test(r7.cell("duplicate_of")?.note ?? ""),
    JSON.stringify({ r6: r6.cell("duplicate_of"), r7: r7.cell("duplicate_of"), m6, m7 }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'queued' WHERE id = $1`, [R1.rowId]);
  await work(R1.rowId, { settings: SDUP }); // its pass: at 300 Pine Road, its website joins 100 Main Street (the rows marked there): it keeps both, and gives K up
  await sweepCompanyDuplicates(pool, { settings: SDUP }); // the unsure rows checked again
  await drain(D, { settings: SDUP });
  check("... once K's holder is worked: it keeps its street and the street its website joins (the unsure rows' marks keep it live), and gives K to the company with no street; the two rows, checked again, are its duplicates and never paid",
    (await recordOf(D, recKey(resCo, PINE_ST)))?.row_id === String(R1.rowId) && (await recordOf(D, recKey(resCo)))?.row_id === String(R1.rowId) &&
      (await recordOf(D, keyOf(resCo)))?.row_id === String(RL.rowId) && (await markOf(R6))?.holder === String(R1.rowId) && (await markOf(R7))?.holder === String(R1.rowId) &&
      (await paidCells(R6)).every((c) => c.runs === 0) && (await paidCells(R7)).every((c) => c.runs === 0),
    JSON.stringify({ k: await recordOf(D, keyOf(resCo)), m6: await markOf(R6), m7: await markOf(R7) }));
  resetSweepBasesState();

  section("C12z. A street whose record was given up: its rows' passing marks (queued to claim again) keep it live, with their website, until they claim, so a row arriving meanwhile joins their company rather than paying for it");
  const rel = sharedWeb("dprel");
  const relCo = company("dprel1", "Acme Released Dental", rel);
  plan("C31", relCo, { company_emails_found: "N/A" });
  const L1 = await runCompany(D, relCo, { settings: SDUP }); // 100 Main Street: its own row
  const L2 = await runCompany(D, company("dprel2", "Acme Released Dental", { hq: OAK, ...rel }), { settings: SDUP }); // 200 Oak Avenue on its website: joined
  const L3 = await runCompany(D, company("dprel3", "Acme Released Dental", { hq: MAIN2, ...rel }), { settings: SDUP }); // 100 Main Street: a duplicate
  await setInput(L1.rowId, "description", `${nameOf(relCo)} is a pvexcludeme business.`);
  await requeueIds([L1.rowId]);
  await work(L1.rowId, { settings: SDUP }); // it stops passing: it gives both streets' records up, and the rows under them are queued
  check("(setup) one company over two streets on one website; its own row stops passing and gives both records up; the rows marked under them, queued, still marked",
    L2.cells.duplicate_of?.value?.row_id === L1.rowId && L3.cells.duplicate_of?.value?.row_id === L1.rowId && !(await recordOf(D, recKey(relCo))) &&
      !(await recordOf(D, recKey(relCo, OAK_ST))) && (await statusOf(L2.rowId)) === "queued" && (await statusOf(L3.rowId)) === "queued" &&
      (await markOf(L2.rowId))?.key === recKey(relCo, OAK_ST), JSON.stringify({ l2: await markOf(L2.rowId), l3: await markOf(L3.rowId) }));
  const L4 = await addCompanyRow(D, company("dprel4", "Acme Released Dental", { hq: OAK, website: null, domain: null })); // 200 Oak Avenue, no website
  const l4 = await work(L4, { settings: SDUP });
  const l3 = await work(L3.rowId, { settings: SDUP });
  check("a row with no website at the released street claims it first (the company's own row now: the queued rows' marks keep both streets live and joined); the queued row at the other street then adds its street's record for it and is its duplicate, paying nothing",
    own(l4.cell("duplicate_of")) && (await recordOf(D, recKey(relCo, OAK_ST)))?.row_id === String(L4) && l3.values.duplicate_of?.row_id === L4 &&
      (await recordOf(D, recKey(relCo)))?.row_id === String(L4) && paidCalls(l3) === 0,
    JSON.stringify({ l4: l4.cell("duplicate_of"), l3: l3.cell("duplicate_of") }));
  await drain(D, { settings: SDUP });
}

// ── C13. The 3-month general email rule (C7, migration 164) ─────────────────

const C31 = "email_extraction_claygent";
const C32 = "email_extraction_claygent_2";
/** C13's settings: the days, and the duplicate check off (PVTEST_S) or on for PVTEST_R. */
function ruleSettings({ days = 90, dup = false, caps = HIGH_CAPS } = {}) {
  const cp = BASE_ROWS.find((r) => r.key === "company_pipeline")?.value ?? {};
  return settingsWith({ spend_caps: caps, company_pipeline: { ...cp, general_search_days: days, duplicates: { enabled: dup, tags: dup ? [R] : [] } } });
}
const ledgerOf = (t, key) =>
  one(
    `SELECT key, searched_at, answers, reuses, now() - searched_at < interval '10 minutes' AS fresh
       FROM enrich_search_ledger WHERE kind = 'general_email' AND client_tag = $1 AND key = $2`,
    [t, key]
  );
const ledgerCount = async (t) => (await one(`SELECT count(*)::int AS n FROM enrich_search_ledger WHERE client_tag = $1`, [t])).n;
const searchCell = (rowId, key) =>
  one(`SELECT status, value, display, note, input_hash, runs, updated_at::text AS at FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [rowId, key]);
/** A company's record moved back `days` days: its date and its answers' dates. */
const ageLedger = (t, key, days) =>
  pool.query(
    `UPDATE enrich_search_ledger
        SET searched_at = searched_at - make_interval(days => $3::int),
            answers = (SELECT coalesce(jsonb_object_agg(k, v || jsonb_build_object('at', to_char(((v ->> 'at')::timestamptz - make_interval(days => $3::int))
                                 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))), '{}'::jsonb)
                         FROM jsonb_each(answers) AS e(k, v))
      WHERE kind = 'general_email' AND client_tag = $1 AND key = $2`,
    [t, key, days]
  );
/** The office moved down the street (same city and state): the first email search's prompt (it names the address) changes, the company key does not. */
const moveStreet = (rowId, record) =>
  setInput(rowId, "offices", companyInputs({ ...record, location: { headquarter: OAK, locations: [OAK] } }, { source: SOURCE_BOUGHT }).offices);
/** The page both email searches open first moves (their inputs change), and so does the office: the company key does not. */
const moveStreetAndPage = async (rowId, record, slug) => {
  await moveStreet(rowId, record);
  await setInput(rowId, "website", `https://www.${dom(slug)}/contact`);
};
/**
 * A pool-like database whose statements go through `wrap` (the pool's, and those of the clients it hands out: the street
 * rule's claim runs in a transaction on a client of its own).
 *
 * @param {(q: (sql: string, params?: unknown[]) => Promise<any>) => (sql: string, params?: unknown[]) => Promise<any>} wrap
 */
const wrappedDb = (wrap) => ({
  query: wrap((sql, params) => pool.query(sql, params)),
  connect: async () => {
    const c = await pool.connect();
    return { query: wrap((sql, params) => c.query(sql, params)), release: (/** @type {any} */ e) => c.release(e) };
  },
});
/** A database that counts the statements reading or writing the search record. */
function countingDb() {
  const db = {
    ledger: 0,
    ...wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) => {
      if (/enrich_search_ledger/.test(sql)) db.ledger++;
      return q(sql, params);
    }),
  };
  return db;
}
/** A database whose search record statements fail with 42P01 naming `relation`. */
const missingDb = (relation) =>
  wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) =>
    /enrich_search_ledger/.test(sql)
      ? Promise.reject(Object.assign(new Error(`relation "${relation}" does not exist`), { code: "42P01" }))
      : q(sql, params));

async function partC13() {
  await addClient(S, { places: [IL("Springfield"), IL("Peoria")] });
  await addClient(R, { places: [IL("Springfield"), IL("Peoria")] });
  resetClientChecks();
  const S90 = ruleSettings();
  const R90 = ruleSettings({ dup: true });
  const days = 90;
  /** @type {string[]} */
  const lines = [];
  setLedgerLog((m) => lines.push(m));
  resetSearchLedgerState();
  /** A row of a client's Companies table worked by the engine on its stored cells, nothing saved; calls: OpenAI's. */
  const inMemory = async (t, rowId, db, settings) => {
    const { table, columns } = await tableDef(pool, tables[t].companies);
    const stored = new Map((await all(`SELECT column_key, status, value, display, note, input_hash FROM enrich_cells WHERE row_id = $1`, [rowId])).map((c) => [c.column_key, c]));
    const changed = new Map();
    const before = net.calls.openai;
    const out = await runRow({
      row: { id: String(rowId), created_at: new Date(), run_force: null, next_run_at: new Date() }, table, columns, cells: stored, env: KEYS, db, settings,
      hooks: { changed: (k, c) => changed.set(k, c) },
    });
    return { out, changed, calls: net.calls.openai - before };
  };

  section("C13a. A paid search is recorded against the company, and its note gives the date");
  const a = company("slrec", "Acme Record Dental");
  plan("C31", a, { company_emails_found: "N/A" });
  const ra = await runCompany(S, a, { settings: S90 });
  const ka = keyOf(a);
  const ea = await ledgerOf(S, ka);
  const c6key = companyKeyOf({
    company: valueOf(ra.cells, "company"), city: valueOf(ra.cells, "use_city"), state: valueOf(ra.cells, "use_state"), domain: valueOf(ra.cells, "domain"),
    clientTag: S, rowId: ra.rowId,
  }, await keyLists(pool))?.key;
  check("one record: the client, the company key (C6's, from the same values), a date of now, each search's answer naming this row, nothing found",
    Boolean(ea?.fresh) && ea.key === c6key && ea.reuses === 0 && ea.answers[C31]?.status === "done" && ea.answers[C31].row_id === ra.rowId &&
      ea.answers[C31].found === false && ea.answers[C31].emails === 0 && ea.answers[C32]?.row_id === ra.rowId && ra.w.paid.openai === 2,
    JSON.stringify({ ea, c6key, paid: ra.w.paid }));
  check("searched_at is the newest search of either column",
    ea?.searched_at?.getTime() === Math.max(Date.parse(ea?.answers?.[C31]?.at), Date.parse(ea?.answers?.[C32]?.at)));
  const n31 = (await searchCell(ra.rowId, C31))?.note;
  check("the search's note: 'General email searched for this company on <day>. Not searched again before <day + 90>.'",
    n31 === searchedNote({ at: Date.parse(ea?.answers?.[C31]?.at), days, now: Date.now() }), n31);

  section("C13b. The duplicate check off: another row of the company searches for itself; nothing is copied between rows (should-fix c)");
  const rb = await runCompany(S, company("slrec2", "Acme Record Dental", { hq: OAK }), { settings: S90 });
  const eb = await ledgerOf(S, ka);
  check("a second row (the same name, city and state, another street) pays for its own searches, takes nothing, and the record now names it; no reuse counted",
    rb.w.paid.openai === 2 && !markerOf(await searchCell(rb.rowId, C31)) && eb?.answers?.[C31]?.row_id === rb.rowId && eb.reuses === 0,
    JSON.stringify({ paid: rb.w.paid, rec: eb?.answers?.[C31] }));

  section("C13c. The same row, its inputs changed inside the days: it takes its own recorded answer, with no call");
  const c = company("slself", "Acme Self Dental");
  plan("C31", c, { company_emails_found: "N/A" });
  const rc = await runCompany(S, c, { settings: S90 });
  const kc = keyOf(c);
  await moveStreetAndPage(rc.rowId, c, "slself");
  await requeueIds([rc.rowId]);
  const rc2 = await work(rc.rowId, { settings: S90 });
  const ec = await ledgerOf(S, kc);
  const t31 = await searchCell(rc.rowId, C31);
  check("the first search takes its record: the answer, reused_search naming this row, its runs unchanged, input_hash NULL, no call",
    rc2.paid.openai === 0 && t31?.status === "done" && t31.value?.company_emails_found === "N/A" && markerOf(t31)?.row === rc.rowId && markerOf(t31)?.from === C31 &&
      markerOf(t31)?.found === false && t31.input_hash === null && t31.runs === 1 && t31.note === takenNote({ answer: ec?.answers?.[C31], rowId: String(rc.rowId), days }),
    JSON.stringify({ paid: rc2.paid, t31 }));
  check("... the second search too; the Outcome reads 'Searched before, nothing found' (the Clay grid and the Companies tab); one reuse counted for each",
    markerOf(await searchCell(rc.rowId, C32))?.from === C32 && rc2.values.company_outcome === SEARCHED_BEFORE_OUTCOME &&
      (await summaryOf(rc.rowId))?.outcome === SEARCHED_BEFORE_OUTCOME && ec?.reuses === 2,
    JSON.stringify({ outcome: rc2.values.company_outcome, reuses: ec?.reuses }));
  await requeueIds([rc.rowId]);
  const rc3 = await work(rc.rowId, { settings: S90 });
  check("a second pass: no call, the taken cells not written again, the count unchanged",
    rc3.paid.openai === 0 && (await searchCell(rc.rowId, C31))?.at === t31?.at && (await ledgerOf(S, kc))?.reuses === 2);

  section("C13d. Two companies on one shared site in one town never share an answer: different names, different keys (the C7 blocker)");
  await pool.query(`INSERT INTO enrich_shared_sites (domain, names) VALUES ($1, 9) ON CONFLICT (domain) DO NOTHING`, [dom("slhost")]);
  resetKeyListsCache();
  const sh1 = company("slhost", "Harbor Hosted Bakery", { website: `https://www.${dom("slhost")}/harbor` });
  const sh2 = company("slhost", "Lakeside Hosted Florist", { website: `https://www.${dom("slhost")}/lakeside`, hq: OAK });
  plan("C31", sh1, { company_emails_found: at("slhost", "harbor") });
  reoon({ [at("slhost", "harbor")]: "safe" });
  await runCompany(R, sh1, { settings: R90 });
  const rsh2 = await runCompany(R, sh2, { settings: R90 });
  const v2 = (await searchCell(rsh2.rowId, C31))?.value;
  check("with the duplicate check on (a company's rows share), the second business searches for itself and no address is copied",
    keyOf(sh1) !== keyOf(sh2) && rsh2.w.paid.openai >= 1 && !markerOf({ status: "done", value: v2 }) && !JSON.stringify(v2 ?? null).includes(at("slhost", "harbor")) &&
      (await ledgerOf(R, keyOf(sh1)))?.answers?.[C31]?.found === true && (await ledgerOf(R, keyOf(sh2)))?.answers?.[C31]?.found === false,
    JSON.stringify({ paid: rsh2.w.paid, v2 }));

  section("C13e. After the days (1 day here, the records moved back 2): a row's saved answer keeps counting; only a search asked for on purpose searches (should-fix b)");
  const S1 = ruleSettings({ days: 1 });
  const e = company("slwin", "Acme Window Dental");
  plan("C31", e, { company_emails_found: "N/A" });
  const re = await runCompany(S, e, { settings: S90 });
  const ke = keyOf(e);
  await ageLedger(S, ke, 2);
  await ageLedger(S, kc, 2); // C13c's row, whose answers were taken from the record
  await requeueIds([re.rowId, rc.rowId]); // Run all
  const runAll = [await work(re.rowId, { settings: S1 }), await work(rc.rowId, { settings: S1 })];
  check("Run all past the days: a row's own answers, and the answers a row took, are kept, with no call",
    runAll.every((w) => w.paid.openai === 0) && !markerOf(await searchCell(re.rowId, C31)) && markerOf(await searchCell(rc.rowId, C31))?.row === rc.rowId,
    JSON.stringify(runAll.map((w) => w.paid)));
  await requeueIds([re.rowId], ["*"]);
  const star = await work(re.rowId, { settings: S1 });
  await requeueIds([re.rowId], ["company_outcome"]);
  const free = await work(re.rowId, { settings: S1 });
  check("Re-run row ('*') and a free column's re-run past the days: no search either", star.paid.openai === 0 && free.paid.openai === 0, JSON.stringify([star.paid, free.paid]));
  const agedAt = Date.parse((await ledgerOf(S, ke))?.answers?.[C31]?.at);
  await requeueIds([re.rowId], [C31]);
  const onPurpose = await work(re.rowId, { settings: S1 });
  const eAfter = await ledgerOf(S, ke);
  const nP = (await searchCell(re.rowId, C31))?.note ?? "";
  check("Re-run this cell on the first search: it searches, says it was asked for, and the record's date moves",
    onPurpose.paid.openai === 1 && nP.startsWith(`${SEARCHED_ON_REQUEST} General email searched for this company on `) && eAfter?.fresh === true &&
      Date.parse(eAfter.answers[C31].at) > agedAt, JSON.stringify({ paid: onPurpose.paid, nP }));
  const f = company("slnone", "Acme Nosave Dental");
  plan("C31", f, { company_emails_found: "N/A" });
  const rf = await runCompany(S, f, { settings: S90 });
  const kf = keyOf(f);
  await ageLedger(S, kf, 2);
  const lastF = Date.parse((await ledgerOf(S, kf))?.answers?.[C31]?.at);
  await pool.query(`DELETE FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [rf.rowId, C31]);
  await pool.query(`DELETE FROM enrich_memory WHERE row_id = $1`, [rf.rowId]); // its shared answers too: the call is what is checked
  await requeueIds([rf.rowId]);
  const rf2 = await work(rf.rowId, { settings: S1 });
  const nF = (await searchCell(rf.rowId, C31))?.note ?? "";
  check("a row with no answer of its own past the days searches: 'Searched again: the last search was on <day>, more than 1 day ago.'",
    rf2.paid.openai === 1 && nF.startsWith(searchedAgainNote({ last: lastF, days: 1 })), nF);
  const g = company("slnorec", "Acme Norecord Dental");
  plan("C31", g, { company_emails_found: "N/A" });
  const rg = await runCompany(S, g, { settings: S90 });
  await pool.query(`DELETE FROM enrich_search_ledger WHERE client_tag = $1 AND key = $2`, [S, keyOf(g)]);
  await requeueIds([rg.rowId]);
  const rg2 = await work(rg.rowId, { settings: S90 });
  check("a row whose company has no record keeps its saved answer and makes no call", rg2.paid.openai === 0 && !(await ledgerOf(S, keyOf(g))));

  section("C13f. 0 days: nothing is ever taken, and every search is still recorded");
  const z = company("slzero", "Acme Zero Dental");
  plan("C31", z, { company_emails_found: "N/A" });
  const rz = await runCompany(S, z, { settings: S90 });
  const kz = keyOf(z);
  const zBefore = Date.parse((await ledgerOf(S, kz))?.answers?.[C31]?.at);
  const z32 = await searchCell(rz.rowId, C32);
  await moveStreet(rz.rowId, z); // the first search's prompt names the address; the second's does not
  await requeueIds([rz.rowId]);
  const rz2 = await work(rz.rowId, { settings: ruleSettings({ days: 0 }) });
  const ez = await ledgerOf(S, kz);
  check("the first search, its inputs changed, searches instead of taking its record, and the record is written all the same; the second keeps its own answer",
    rz2.paid.openai === 1 && !markerOf(await searchCell(rz.rowId, C31)) && Date.parse(ez?.answers?.[C31]?.at) > zBefore && ez?.reuses === 0 &&
      (await searchCell(rz.rowId, C32))?.at === z32?.at, JSON.stringify({ paid: rz2.paid }));
  check("... its note gives the date alone (no 'not searched again before')",
    (await searchCell(rz.rowId, C31))?.note === searchedNote({ at: Date.parse(ez?.answers?.[C31]?.at), days: 0, now: Date.now() }));

  section("C13g. Forcing inside the days: Re-run this cell searches; Re-run row and Retry errors read the record");
  const fo = company("slforce", "Acme Force Dental");
  plan("C31", fo, { company_emails_found: "N/A" });
  const rfo = await runCompany(S, fo, { settings: S90 });
  const kfo = keyOf(fo);
  const firstAt = Date.parse((await ledgerOf(S, kfo))?.answers?.[C31]?.at);
  await requeueIds([rfo.rowId], [C31]);
  const f1 = await work(rfo.rowId, { settings: S90 });
  check("Re-run this cell on a done first search: it searches again inside the days, and the date moves",
    f1.paid.openai === 1 && Date.parse((await ledgerOf(S, kfo))?.answers?.[C31]?.at) > firstAt && Boolean((await searchCell(rfo.rowId, C31))?.note?.startsWith(SEARCHED_ON_REQUEST)),
    JSON.stringify(f1.paid));
  await requeueIds([rfo.rowId], ["*"]);
  const f2 = await work(rfo.rowId, { settings: S90 });
  check("Re-run row ('*'): the email searches read the record like any pass: no search", f2.paid.openai === 0, JSON.stringify(f2.paid));
  await pool.query(`UPDATE enrich_cells SET status = 'error', value = NULL, display = NULL, note = 'made-up failure', input_hash = NULL WHERE row_id = $1 AND column_key = $2`, [rfo.rowId, C31]);
  await requeueIds([rfo.rowId], [C31]); // as Retry errors forces the failed cells
  const f3 = await work(rfo.rowId, { settings: S90 });
  check("Retry errors on a failed first search: it takes the recorded answer, with no call",
    f3.paid.openai === 0 && markerOf(await searchCell(rfo.rowId, C31))?.row === rfo.rowId, JSON.stringify(f3.paid));

  section("C13h. The two searches together: the second takes the address the first found; the first steps aside for the second's answer; a search whose second half never answered is finished");
  // The duplicate check on: the company's own row (a live website) found an address; it is parked in error, and its duplicate at
  // the same street (a dead website, so its first search can't run) takes over, the earlier row marked under it (the street
  // rule: another row's answer is taken only between rows with the same own row, so a deleted row's answers no longer are).
  const live = company("sllive", "Acme Found Dental");
  plan("C31", live, { company_emails_found: at("sllive", "office") });
  reoon({ [at("sllive", "office")]: "safe" });
  const LA = await runCompany(R, live, { settings: R90 });
  net.dead.add(dom("sldead"));
  const LB = await runCompany(R, company("sldead", "Acme Found Dental", { hq: MAIN2 }), { settings: R90 });
  check("(setup) the own row found an address; the other row is its duplicate", LA.inboxes.length === 1 && LB.cells.duplicate_of?.value?.row_id === LA.rowId,
    JSON.stringify({ inboxes: LA.inboxes.length, dup: LB.cells.duplicate_of }));
  await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [LA.rowId]);
  await sweepCompanyDuplicates(pool, { settings: R90 });
  const reoonBefore = net.calls.reoon;
  const LB2 = await work(LB.rowId, { settings: R90 });
  await drain(R, { settings: R90 });
  const lb31 = await searchCell(LB.rowId, C31);
  const lb32 = await searchCell(LB.rowId, C32);
  check("the new own row: its first search can't run (a dead website); the second takes the address the first found, with no call",
    LB2.paid.openai === 0 && lb31?.status === "skipped" && markerOf(lb32)?.from === C31 && markerOf(lb32)?.found === true && markerOf(lb32)?.row === LA.rowId &&
      Boolean(lb32?.note?.startsWith("Not searched again: the first email search found this company's general email on ")),
    JSON.stringify({ paid: LB2.paid, lb31: lb31?.note, lb32 }));
  const lbInbox = await inboxesOf(R, LB.rowId);
  check("... its inbox row is written from it and checked from the shared answers (no Reoon call); its Outcome: 'General emails sent to checks'",
    lbInbox.length === 1 && net.calls.reoon === reoonBefore && LB2.values.company_outcome === "General emails sent to checks",
    JSON.stringify({ inbox: lbInbox.length, reoon: net.calls.reoon - reoonBefore, outcome: LB2.values.company_outcome }));
  const asideCo = company("slside1", "Acme Aside Dental");
  net.dead.add(dom("slside1"));
  const asideOwn = await runCompany(R, asideCo, { settings: R90 }); // a dead website: only its second search runs and is recorded
  const asideDup = await runCompany(R, company("slside2", "Acme Aside Dental", { hq: MAIN2 }), { settings: R90 });
  const eside = await ledgerOf(R, keyOf(asideCo));
  check("(setup) the own row recorded only its second search; the other row is its duplicate",
    Boolean(eside) && !eside.answers[C31] && eside.answers[C32]?.row_id === asideOwn.rowId && asideDup.cells.duplicate_of?.value?.row_id === asideOwn.rowId,
    JSON.stringify(eside));
  await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [asideOwn.rowId]);
  await sweepCompanyDuplicates(pool, { settings: R90 });
  const asideW = await work(asideDup.rowId, { settings: R90 });
  const as31 = await searchCell(asideDup.rowId, C31);
  check("the new own row's first search steps aside (read as empty), naming the second search; the second takes its answer: no call, 'Searched before, nothing found'",
    asideW.paid.openai === 0 && as31?.status === "skipped" && Boolean(as31.note?.startsWith("Not searched: this company's general email was searched on ")) &&
      Boolean(as31.note?.includes(`by the second email search (row ${asideOwn.rowId})`)) && markerOf(await searchCell(asideDup.rowId, C32))?.from === C32 &&
      asideW.values.company_outcome === SEARCHED_BEFORE_OUTCOME && asideOf(as31)?.row === asideOwn.rowId && asideOf(as31)?.key === keyOf(asideCo) &&
      Boolean(asideOf(as31)?.input_hash),
    JSON.stringify({ paid: asideW.paid, as31, outcome: asideW.values.company_outcome }));
  // Past the days (1 day here, the record moved back 2), a re-work with the same inputs: the step-aside counts as the row's
  // own, as a taken answer does (fix b; before the review of 12-17 the first search searched here).
  await ageLedger(R, keyOf(asideCo), 2);
  await requeueIds([asideDup.rowId]);
  const asideLate = await work(asideDup.rowId, { settings: ruleSettings({ days: 1, dup: true }) });
  check("... re-worked past the days with its inputs unchanged: the step-aside and the taken answer are kept as they are, no call",
    asideLate.paid.openai === 0 && (await searchCell(asideDup.rowId, C31))?.at === as31?.at && markerOf(await searchCell(asideDup.rowId, C32))?.row === asideOwn.rowId,
    JSON.stringify(asideLate.paid));
  await requeueIds([asideDup.rowId]);
  const asideOff = await work(asideDup.rowId, { settings: ruleSettings({ days: 1, dup: false }) });
  check("... with the duplicate check off, the step-aside and the answer taken from another row are dropped: both searches search for this row",
    asideOff.paid.openai >= 2 && !asideOf(await searchCell(asideDup.rowId, C31)) && markerOf(await searchCell(asideDup.rowId, C32))?.row !== asideOwn.rowId,
    JSON.stringify(asideOff.paid));
  const half = company("slhalf", "Acme Half Dental");
  plan("C31", half, { company_emails_found: "N/A" });
  const hRow = await addCompanyRow(S, half);
  net.openaiFail = [null, 500]; // the first search answers, the second fails
  const hw1 = await work(hRow, { settings: S90 });
  net.openaiFail = [];
  const eh1 = await ledgerOf(S, keyOf(half));
  check("(setup) the second search failed (an OpenAI 500): only the first's answer is recorded, and the row is tried again",
    hw1.status === "queued" && Boolean(eh1?.answers?.[C31]) && !eh1.answers[C32], JSON.stringify({ status: hw1.status, eh1 }));
  const hw2 = await work(hRow, { settings: S90 });
  const eh2 = await ledgerOf(S, keyOf(half));
  check("... the next pass keeps the first search's answer; the second searches and its answer is added",
    hw2.paid.openai === 1 && eh2?.answers?.[C32]?.row_id === hRow && !markerOf(await searchCell(hRow, C31)), JSON.stringify({ paid: hw2.paid, eh2 }));

  section("C13i. An OpenAI failure and a cap wait record nothing; the search that answers later is recorded once");
  const err = company("slfail", "Acme Fail Search Dental");
  plan("C31", err, { company_emails_found: "N/A" });
  const eRow = await addCompanyRow(S, err);
  net.openaiFail = [500];
  const ew1 = await work(eRow, { settings: S90 });
  net.openaiFail = [];
  check("an OpenAI 500: the cell is an error, the row is tried again, nothing is recorded",
    ew1.status === "queued" && (await searchCell(eRow, C31))?.status === "error" && !(await ledgerOf(S, keyOf(err))));
  const ew2 = await work(eRow, { settings: ruleSettings({ caps: { ...HIGH_CAPS, openai_usd_per_day: { pipeline: 0, fit: 10_000 } } }) });
  check("the day's OpenAI cap reached: the search waits, nothing is recorded",
    ew2.status === "waiting" && (await searchCell(eRow, C31))?.status === "needs_key" && !(await ledgerOf(S, keyOf(err))), ew2.status);
  const ew3 = await work(eRow, { settings: S90 });
  check("once it can run, it searches and is recorded", ew3.paid.openai >= 1 && (await ledgerOf(S, keyOf(err)))?.answers?.[C31]?.row_id === eRow);

  section("C13j. An answer from the shared answers records the company, dated at the payer's search; dates never move back");
  const m = company("slmemo", "Acme Memory Dental");
  plan("C31", m, { company_emails_found: "N/A" });
  const mS = await runCompany(S, m, { settings: S90 }); // pays: remembered for every client
  const mem = await one(`SELECT created_at FROM enrich_memory WHERE kind = 'email_extraction_claygent_v1_pages1' AND row_id = $1`, [mS.rowId]);
  const mS2 = await runCompany(S, { ...m, id: `pvtest-${RUN}-m-${++seq}` }, { settings: S90 }); // the same company and office again, same client
  const emS = await ledgerOf(S, keyOf(m));
  check("a row of the same client answered from the shared answers: no call, and the record still names the row that paid (its search), not this one",
    mS2.w.paid.openai === 0 && emS?.answers?.[C31]?.row_id === mS.rowId && !emS.answers[C31].memory && emS.reuses === 0,
    JSON.stringify({ paid: mS2.w.paid, c31: emS?.answers?.[C31] }));
  const mR = await runCompany(R, { ...m, id: `pvtest-${RUN}-m-${++seq}` }, { settings: R90 }); // the same company for another client
  const em = await ledgerOf(R, keyOf(m));
  const mNote = (await searchCell(mR.rowId, C31))?.note ?? "";
  check("another client's row answered from the shared answers: no call, recorded for its own client, dated at the payer's search, naming its own row",
    Boolean(mem) && mR.w.paid.openai === 0 && em?.answers?.[C31]?.memory === true && em.answers[C31].row_id === mR.rowId &&
      em.answers[C31].at === new Date(mem.created_at).toISOString() && new RegExp(`^Reused: (found|nothing found) for ${S} on \\d{4}-\\d{2}-\\d{2}\\. General email searched for this company on `).test(mNote),
    JSON.stringify({ paid: mR.w.paid, em: em?.answers?.[C31], mem, mNote }));
  await pool.query(
    `UPDATE enrich_search_ledger SET searched_at = now(),
            answers = jsonb_set(answers, '{email_extraction_claygent,at}', to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      WHERE client_tag = $1 AND key = $2`,
    [R, keyOf(m)]
  );
  const newer = (await ledgerOf(R, keyOf(m)))?.answers?.[C31]?.at;
  await pool.query(`DELETE FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [mR.rowId, C31]);
  await requeueIds([mR.rowId]);
  const mR2 = await work(mR.rowId, { settings: ruleSettings({ days: 0, dup: true }) }); // 0 days: the record is not taken, so the shared answers answer again
  check("an older shared answer never moves the record's date back", mR2.paid.openai === 0 && (await ledgerOf(R, keyOf(m)))?.answers?.[C31]?.at === newer,
    JSON.stringify({ paid: mR2.paid, newer }));

  section("C13l. enrich_search_ledger missing (42P01): the rule is off with one log line and tried again 5 minutes later; another missing relation is an error");
  lines.length = 0;
  resetSearchLedgerState();
  const lr = await addCompanyRow(S, company("slmiss", "Acme Missing Ledger Dental"));
  const l1 = await inMemory(S, lr, missingDb("enrich_search_ledger"), S90);
  check("the row searches as today, the search is not recorded, and one line is logged",
    l1.calls === 2 && l1.changed.get(C31)?.status === "done" && !/General email searched/.test(l1.changed.get(C31)?.note ?? "") && searchLedgerState().off &&
      lines.length === 1 && lines[0] === LEDGER_MISSING_LOG, JSON.stringify({ calls: l1.calls, lines, note: l1.changed.get(C31)?.note }));
  const quiet = countingDb();
  const l2 = await inMemory(S, lr, quiet, S90);
  check("... for 5 minutes the record is not even looked at, and nothing more is logged", quiet.ledger === 0 && lines.length === 1 && !l2.out.errors,
    JSON.stringify({ ledger: quiet.ledger, lines }));
  retryLedgerNow(); // as if the 5 minutes were over
  const back = countingDb();
  await inMemory(S, lr, back, S90);
  check("... then it is tried again, with no restart: the record is read and written, and its return is logged once",
    back.ledger >= 2 && !searchLedgerState().off && lines.length === 2 && lines[1] === LEDGER_BACK_LOG, JSON.stringify({ ledger: back.ledger, lines }));
  resetSearchLedgerState();
  const otherRow = await addCompanyRow(S, company("slmiss2", "Acme Other Missing Dental"));
  const l4 = await inMemory(S, otherRow, missingDb("enrich_pvtest_other"), S90);
  check("another missing relation is no outage: the search's cell is an error, tried again, with no call",
    l4.changed.get(C31)?.status === "error" && /^The search record could not be read: relation "enrich_pvtest_other" does not exist/.test(l4.changed.get(C31)?.note ?? "") &&
      Boolean(l4.out.retryable) && l4.calls === 0 && !searchLedgerState().off, JSON.stringify(l4.changed.get(C31)));
  const writeFails = {
    query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) =>
      /INSERT INTO enrich_search_ledger/.test(sql) ? Promise.reject(Object.assign(new Error("made-up write failure"), { code: "57014" })) : pool.query(sql, params),
  };
  const wfRow = await addCompanyRow(S, company("slwrite", "Acme Write Fail Dental"));
  const l5 = await inMemory(S, wfRow, writeFails, S90);
  check("a record that can't be written: the paid answer stands, its note says it was not recorded, and the row is not tried again for it",
    l5.calls === 2 && l5.changed.get(C31)?.status === "done" && /\(not recorded for the 3-month rule: made-up write failure\)$/.test(l5.changed.get(C31)?.note ?? "") &&
      !l5.out.retryable && !l5.out.errors, JSON.stringify(l5.changed.get(C31)));

  section("C13m. A held inbox never reaches the rule; with the duplicate check on, a duplicate never reads or writes the record");
  const heldCo = company("slheld", "Acme Held Inbox Dental");
  await lead(at("slheld", "info"));
  const hr = await addCompanyRow(S, heldCo);
  const hc = countingDb();
  const hm = await inMemory(S, hr, hc, S90);
  check("a company whose inbox the database holds: the email searches don't run, and the record is not read",
    hc.ledger === 0 && hm.calls === 0 && hm.changed.get(C31)?.status === "skipped", JSON.stringify({ ledger: hc.ledger, c31: hm.changed.get(C31) }));
  const dupOwn = await runCompany(R, company("sldupown", "Acme Dupe Search Dental"), { settings: R90 });
  const dupRow = await addCompanyRow(R, company("sldupown2", "Acme Dupe Search Dental", { hq: MAIN2 }));
  const dc = countingDb();
  const dm = await inMemory(R, dupRow, dc, R90);
  check("a duplicate: no email search runs, and the record is neither read nor written",
    dm.out.values.duplicate_of?.row_id === dupOwn.rowId && dc.ledger === 0 && dm.calls === 0, JSON.stringify({ dup: dm.out.values.duplicate_of, ledger: dc.ledger }));

  section("C13n. A row with no company key is recorded under its own r1 key");
  const kl = company("slr1", "Acme Keyless Dental", { hq: NO_CITY, website: null, domain: null });
  plan("C24", kl, { response: `https://www.${dom("slr1")}` });
  plan("C31", kl, { company_emails_found: "N/A" });
  const rk = await runCompany(E, kl, { settings: SDUP });
  const rowKey = (await one(`SELECT row_key FROM enrich_rows WHERE id = $1`, [rk.rowId]))?.row_key;
  const er1 = await ledgerOf(E, `r1|${rowKey}|IL|-|-`);
  check("no city and no website of its own (the one C#24 finds never changes a key): recorded as r1|<row key>|IL|-|-",
    Boolean(rk.cells.duplicate_of?.note?.startsWith("Not checked for duplicates:")) && er1?.answers?.[C31]?.row_id === rk.rowId,
    JSON.stringify({ er1, rowKey, dup: rk.cells.duplicate_of?.note }));

  section("C13o. A reviewer's 'not the same company', and the check switched off: another row's answer is no longer taken or kept (the review of 12-17)");
  // The company's own row (A) found an address; a reviewer takes it out by hand (the record still holds its answer). Its
  // duplicate (B) never took anything: it claims the company once A keys apart, and must search rather than take A's address.
  const g0 = company("slfree1", "Acme Freed Split Dental");
  plan("C31", g0, { company_emails_found: at("slfree1", "office") });
  reoon({ [at("slfree1", "office")]: "safe" });
  const G0 = await runCompany(R, g0, { settings: R90 });
  const G1 = await runCompany(R, company("slfree2", "Acme Freed Split Dental", { hq: MAIN2 }), { settings: R90 });
  await pool.query(`INSERT INTO enrich_company_splits (client_tag, key, row_id, note) VALUES ($1, $2, $3, 'made up: not the same company')`, [R, keyOf(g0), G0.rowId]);
  resetKeyListsCache();
  await requeueIds([G0.rowId]);
  await work(G0.rowId, { settings: R90 }); // it keys apart and gives the company's key up: its duplicate is queued
  plan("C31", g0, { company_emails_found: "N/A" }); // the stub answers by name: a search of the other row now finds nothing
  const g1w = await work(G1.rowId, { settings: R90 });
  check("a reviewer takes the company's own row out by hand (its found address still in the record): the next row claims the company and searches for itself",
    G1.cells.duplicate_of?.value?.row_id === G0.rowId && (await recordOf(R, recKey(g0)))?.row_id === String(G1.rowId) && g1w.paid.openai >= 1 &&
      (await ledgerOf(R, keyOf(g0)))?.answers?.[C31]?.row_id === G0.rowId && !JSON.stringify((await searchCell(G1.rowId, C31))?.value ?? null).includes(at("slfree1", "office")),
    JSON.stringify({ paid: g1w.paid, c31: await searchCell(G1.rowId, C31) }));

  /**
   * A company's own row (A) that found an address, its duplicate (B) at the same street (a suite); A parked in error, B takes
   * over (A marked under it: the same own row) and takes the address.
   */
  const tookOver = async (/** @type {string} */ slug, /** @type {string} */ name) => {
    const a = company(`${slug}1`, name);
    const address = at(`${slug}1`, "office");
    plan("C31", a, { company_emails_found: address });
    reoon({ [address]: "safe" });
    const own = await runCompany(R, a, { settings: R90 });
    const dup = await runCompany(R, company(`${slug}2`, name, { hq: MAIN2 }), { settings: R90 });
    await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [own.rowId]);
    await sweepCompanyDuplicates(pool, { settings: R90 });
    const w = await work(dup.rowId, { settings: R90 });
    const c31 = await searchCell(dup.rowId, C31);
    plan("C31", a, { company_emails_found: "N/A" }); // the stub answers by name: a later search of the second row finds nothing
    return {
      A: own.rowId, B: dup.rowId, key: keyOf(a), address,
      ok: dup.cells.duplicate_of?.value?.row_id === own.rowId && w.paid.openai === 0 && markerOf(c31)?.row === own.rowId && markerOf(c31)?.key === keyOf(a),
    };
  };
  const notTaken = async (/** @type {number} */ rowId, /** @type {string} */ address) => {
    const c = await searchCell(rowId, C31);
    return !markerOf(c) && !JSON.stringify(c?.value ?? null).includes(address);
  };

  const h1 = await tookOver("slhand", "Acme Hand Split Dental");
  await pool.query(`INSERT INTO enrich_company_splits (client_tag, key, row_id, note) VALUES ($1, $2, $3, 'made up: not the same company')`, [R, h1.key, h1.A]);
  resetKeyListsCache();
  const hs = await sweepCompanyDuplicates(pool, { settings: R90 });
  check("(setup) the new own row took the address the first row found; a reviewer then takes that first row out by hand: the sweep queues the own row",
    h1.ok && hs.split >= 1 && (await statusOf(h1.B)) === "queued" && (await ledgerOf(R, h1.key))?.answers?.[C31]?.row_id === h1.A, JSON.stringify({ h1, hs }));
  const h1w = await work(h1.B, { settings: R90 });
  check("... worked again, it drops that address (its inputs unchanged) and searches for itself; the record's answer of the row taken out is not taken",
    h1w.paid.openai >= 1 && (await notTaken(h1.B, h1.address)), JSON.stringify({ paid: h1w.paid, c31: await searchCell(h1.B, C31) }));

  const h2 = await tookOver("slapi", "Acme Api Split Dental");
  const sp2 = await addCompanySplit(pool, { clientTag: R, key: h2.key, rowId: h2.A, note: "made up: not the same company" });
  check("(setup) the same through addCompanySplit: the first row's answers leave the company's record, and the own row that took one is queued at once",
    h2.ok && sp2.added && sp2.answers === 1 && !(await ledgerOf(R, h2.key))?.answers?.[C31] && (await statusOf(h2.B)) === "queued",
    JSON.stringify({ sp2, record: await ledgerOf(R, h2.key) }));
  const h2w = await work(h2.B, { settings: R90 });
  check("... it drops the address and searches for itself, and its own answer is the company's record now",
    h2w.paid.openai >= 1 && (await notTaken(h2.B, h2.address)) && (await ledgerOf(R, h2.key))?.answers?.[C31]?.row_id === h2.B,
    JSON.stringify({ paid: h2w.paid, record: await ledgerOf(R, h2.key) }));

  const h3 = await tookOver("slwhole", "Acme Whole Took Dental");
  const sp3 = await addCompanySplit(pool, { clientTag: R, key: h3.key, rowId: 0, note: "made up: all different" });
  check("(setup) a whole company split: the own row that took the first row's address is queued (it holds the key)", h3.ok && sp3.added && (await statusOf(h3.B)) === "queued");
  const h3w = await work(h3.B, { settings: R90 });
  check("... it keys apart, so the address taken under the company's key is dropped and it searches for itself",
    h3w.paid.openai >= 1 && (await notTaken(h3.B, h3.address)) && (await recordOf(R, `${h3.key}|r${h3.B}`))?.row_id === String(h3.B), JSON.stringify(h3w.paid));

  const h4 = await tookOver("sloff", "Acme Off Took Dental");
  const copied = await copiedAnswerRows(pool, { tags: [R] });
  check("--undo's own rows holding another row's answer (it queues them): the own row that took the address is one; one that searched for itself is not",
    h4.ok && copied.some((x) => x.id === String(h4.B)) && !copied.some((x) => x.id === String(h1.B)), JSON.stringify(copied));
  await requeueIds([h4.B]);
  const h4w = await work(h4.B, { settings: ruleSettings({ dup: false }) });
  check("with the duplicate check off (switched off, or --undo), the copied address is dropped and the row searches for itself; it is no longer one of --undo's rows",
    h4w.paid.openai >= 1 && (await notTaken(h4.B, h4.address)) && !(await copiedAnswerRows(pool, { tags: [R] })).some((x) => x.id === String(h4.B)),
    JSON.stringify(h4w.paid));

  section("C13p. A first search that stepped aside for the row's own second search, re-worked past the days with its inputs unchanged: no search (fix b)");
  const sa = company("slaside3", "Acme Late Aside Dental");
  net.dead.add(dom("slaside3"));
  const saRow = await runCompany(S, sa, { settings: S90 }); // a dead website: only its second search runs (its own answer, recorded)
  net.dead.delete(dom("slaside3"));
  await requeueIds([saRow.rowId], ["check_if_url_is_valid"]); // the website answers now
  const sa2 = await work(saRow.rowId, { settings: S90 });
  const sa31 = await searchCell(saRow.rowId, C31);
  check("(setup) the website answers again: the first search may run, and steps aside for the row's own second search, with no call",
    sa2.paid.openai === 0 && sa31?.status === "skipped" && asideOf(sa31)?.row === saRow.rowId && Boolean(asideOf(sa31)?.input_hash), JSON.stringify({ paid: sa2.paid, sa31 }));
  await ageLedger(S, keyOf(sa), 2);
  await requeueIds([saRow.rowId]); // Run all, past the days
  const sa3 = await work(saRow.rowId, { settings: ruleSettings({ days: 1 }) });
  check("Run all past the days: the step-aside is kept as it is, the second search keeps its answer, no call",
    sa3.paid.openai === 0 && (await searchCell(saRow.rowId, C31))?.at === sa31?.at, JSON.stringify(sa3.paid));
  await requeueIds([saRow.rowId], [C31]);
  const sa4 = await work(saRow.rowId, { settings: ruleSettings({ days: 1 }) });
  check("... only a search asked for on purpose (Re-run this cell) searches it",
    sa4.paid.openai >= 1 && Boolean((await searchCell(saRow.rowId, C31))?.note?.startsWith(SEARCHED_ON_REQUEST)), JSON.stringify(sa4.paid));

  section("C13q. C6's street rule and the record: one record per name, city and state (C7's keys unchanged); another row's answer is taken only within one company (the same own row)");
  // Two streets of one name, city and state: the first street's own row finds an address; the second street's row (a
  // company of its own) searches for itself.
  const twoCo = company("slstreeta", "Acme Two Streets Dental");
  const twoAddress = at("slstreeta", "office");
  plan("C31", twoCo, { company_emails_found: twoAddress });
  reoon({ [twoAddress]: "safe" });
  const TA = await runCompany(R, twoCo, { settings: R90 });
  plan("C31", twoCo, { company_emails_found: "N/A" }); // the stub answers by name: the second street's own search finds nothing
  const TB = await runCompany(R, company("slstreetb", "Acme Two Streets Dental", { hq: OAK }), { settings: R90 });
  const tb31 = await searchCell(TB.rowId, C31);
  const twoRec = await ledgerOf(R, keyOf(twoCo));
  const streetLedger = await one(`SELECT count(*)::int AS n FROM enrich_search_ledger WHERE client_tag = $1 AND starts_with(key, $2)`, [R, `${keyOf(twoCo)}|`]);
  check("the same name, city and state at another street (its own company): its own row searches for itself, and the address the first street's row found is not taken",
    TA.inboxes.length === 1 && own(TB.cells.duplicate_of) && TB.w.paid.openai >= 1 && !markerOf(tb31) && !JSON.stringify(tb31?.value ?? null).includes(twoAddress),
    JSON.stringify({ paid: TB.w.paid, tb31 }));
  check("... both rows' searches are under one record, the key of 12-16 (C7's keys unchanged: no record under a street's key)",
    Boolean(twoRec) && twoRec.key === keyOf(twoCo) && twoRec.answers?.[C31]?.found === true && twoRec.answers[C31].row_id === TA.rowId && streetLedger?.n === 0,
    JSON.stringify({ twoRec, streetLedger }));
  // One street: a row with no street joins it (K added for the street's own row). The own row parked in error, the row with no
  // street takes the company over (K and the street's record), so the two have one own row: it takes the address.
  const joinCo = company("slstreetc", "Acme Joined Street Dental");
  const joinAddress = at("slstreetc", "office");
  plan("C31", joinCo, { company_emails_found: joinAddress });
  reoon({ [joinAddress]: "safe" });
  const JA = await runCompany(R, joinCo, { settings: R90 });
  const JM = await runCompany(R, company("slstreetc2", "Acme Joined Street Dental", { hq: NO_STREET }), { settings: R90 });
  await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [JA.rowId]);
  await sweepCompanyDuplicates(pool, { settings: R90 });
  plan("C31", joinCo, { company_emails_found: "N/A" }); // were it searched, it would find nothing
  const jmw = await work(JM.rowId, { settings: R90 });
  const jm31 = await searchCell(JM.rowId, C31);
  check("a row with no street of that company (joined to its one street) takes the company over from its own row parked in error, and with it the address that row found, with no call",
    JM.cells.duplicate_of?.value?.row_id === JA.rowId && JM.cells.duplicate_of.value.key === keyOf(joinCo) &&
      jmw.cell("duplicate_of")?.note === `This row is now the company's own row: row ${JA.rowId} stopped with an error.` &&
      (await recordOf(R, keyOf(joinCo)))?.row_id === String(JM.rowId) && (await recordOf(R, recKey(joinCo)))?.row_id === String(JM.rowId) &&
      (await markOf(JA.rowId))?.holder === String(JM.rowId) && jmw.paid.openai === 0 && markerOf(jm31)?.row === JA.rowId && markerOf(jm31)?.key === keyOf(joinCo),
    JSON.stringify({ cell: jmw.cell("duplicate_of"), paid: jmw.paid, jm31 }));

  section("C13w. C7 in a company a website joins (C6's website refinement): its rows have one own row, which holds every street's record, so a row at its other street that takes the company over takes the address the first own row found, with no call; once a reviewer takes that first row out, the answer is no longer taken and the row searches again");
  const webJoin = { domain: dom("slwebjoin"), website: `https://www.${dom("slwebjoin")}/` };
  const wjCo = company("slwebjoin1", "Acme Web Joined Dental", webJoin);
  const wjAddress = at("slwebjoin1", "office");
  plan("C31", wjCo, { company_emails_found: wjAddress });
  reoon({ [wjAddress]: "safe" });
  const WA = await runCompany(R, wjCo, { settings: R90 }); // 100 Main Street: it finds the address
  plan("C31", wjCo, { company_emails_found: "N/A" }); // were it searched again, it would find nothing
  const WB = await runCompany(R, company("slwebjoin2", "Acme Web Joined Dental", { hq: OAK, ...webJoin }), { settings: R90 });
  check("(setup) a row at another street on the same website is the first row's duplicate (one company over two streets); the first found the address",
    WA.inboxes.length === 1 && WB.cells.duplicate_of?.value?.row_id === WA.rowId && WB.cells.duplicate_of.value.key === recKey(wjCo, OAK_ST) &&
      (await recordOf(R, recKey(wjCo, OAK_ST)))?.row_id === String(WA.rowId), JSON.stringify(WB.cells.duplicate_of));
  await pool.query(`UPDATE enrich_rows SET run_status = 'error', last_error = 'made-up: parked' WHERE id = $1`, [WA.rowId]);
  await sweepCompanyDuplicates(pool, { settings: R90 }); // its own row in error: the duplicate is queued to take over
  const wbw = await work(WB.rowId, { settings: R90 });
  const wb31 = await searchCell(WB.rowId, C31);
  check("the row at the other street takes the company over from its own row parked in error (both streets' records), and with it the address that row found, with no call",
    wbw.cell("duplicate_of")?.note === `This row is now the company's own row: row ${WA.rowId} stopped with an error.` &&
      (await recordOf(R, recKey(wjCo)))?.row_id === String(WB.rowId) && (await recordOf(R, recKey(wjCo, OAK_ST)))?.row_id === String(WB.rowId) &&
      (await markOf(WA.rowId))?.holder === String(WB.rowId) && wbw.paid.openai === 0 && markerOf(wb31)?.row === WA.rowId,
    JSON.stringify({ cell: wbw.cell("duplicate_of"), paid: wbw.paid, wb31 }));
  await addCompanySplit(pool, { clientTag: R, key: keyOf(wjCo), rowId: WA.rowId, note: "made up: not the same company" });
  const wbw2 = await work(WB.rowId, { settings: R90 });
  const wb31b = await searchCell(WB.rowId, C31);
  check("... a reviewer takes the first row out of the company: the answer it found is no longer this company's, so the row searches again (and pays)",
    wbw2.paid.openai >= 1 && !markerOf(wb31b), JSON.stringify({ paid: wbw2.paid, wb31b }));

  section("C13t. An own row deleted: the row that takes its company over takes its recorded answers too (the claim gives them to it), with no call, as 12-17 did (the review's D3, E2)");
  const goneCo = company("slgone1", "Acme Gone Search Dental");
  const goneAddress = at("slgone1", "office");
  plan("C31", goneCo, { company_emails_found: goneAddress });
  reoon({ [goneAddress]: "safe" });
  const GA = await runCompany(R, goneCo, { settings: R90 });
  const GB = await runCompany(R, company("slgone2", "Acme Gone Search Dental", { hq: MAIN2 }), { settings: R90 });
  check("(setup) the own row found an address (the record names it); the other row, at the same street, is its duplicate",
    GA.inboxes.length === 1 && GB.cells.duplicate_of?.value?.row_id === GA.rowId && (await ledgerOf(R, keyOf(goneCo)))?.answers?.[C31]?.row_id === GA.rowId,
    JSON.stringify({ inboxes: GA.inboxes.length, dup: GB.cells.duplicate_of }));
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [GA.rowId]); // an admin deletes it in the Clay section
  const goneSweep = await sweepCompanyDuplicates(pool, { settings: R90 });
  plan("C31", goneCo, { company_emails_found: "N/A" }); // were it searched again, it would find nothing
  const goneReoon = net.calls.reoon;
  const GB2 = await work(GB.rowId, { settings: R90 });
  await drain(R, { settings: R90 });
  const gb31 = await searchCell(GB.rowId, C31);
  const goneRec = await ledgerOf(R, keyOf(goneCo));
  check("the sweep queues the duplicate, which takes the company over; in the same claim the record's answer comes to it (row_id it, searched_by the deleted row), and its first search takes that answer with no call, its note naming the row that searched",
    (goneSweep.why.holder_gone ?? 0) >= 1 && GB2.cell("duplicate_of")?.note === `This row is now the company's own row: row ${GA.rowId} was deleted.` &&
      (await recordOf(R, recKey(goneCo)))?.row_id === String(GB.rowId) && goneRec?.answers?.[C31]?.row_id === GB.rowId && goneRec.answers[C31].searched_by === GA.rowId &&
      GB2.paid.openai === 0 && markerOf(gb31)?.row === GB.rowId && markerOf(gb31)?.found === true && JSON.stringify(gb31?.value ?? null).includes(goneAddress) &&
      Boolean(gb31?.note?.includes(`(row ${GA.rowId}, deleted since, 1 address found)`)),
    JSON.stringify({ sweep: goneSweep, note: GB2.cell("duplicate_of")?.note, paid: GB2.paid, gb31, rec: goneRec?.answers?.[C31] }));
  check("... its inbox row is written from that address and checked from the shared answers (no Reoon call); its Outcome: 'General emails sent to checks'",
    (await inboxesOf(R, GB.rowId)).length === 1 && net.calls.reoon === goneReoon && GB2.values.company_outcome === "General emails sent to checks",
    JSON.stringify({ outcome: GB2.values.company_outcome, reoon: net.calls.reoon - goneReoon }));
  // The single-key claim (a row with no city or state that owns its ns1 key): the same, in one statement.
  const nsGone = company("slgone3", "Acme Gone Nocity Dental", { hq: NO_CITY });
  plan("C31", nsGone, { company_emails_found: "N/A" });
  const NG1 = await runCompany(E, nsGone, { settings: SDUP }); // no city, passing (the whole state): its ns1 key's own row; it searches
  const NG2 = await runCompany(E, company("slgone3", "Acme Gone Nocity Dental", { hq: { ...NO_CITY, street: "500 Birch Lane" } }), { settings: SDUP });
  const ngKey = `ns1|${keyName(nameOf(nsGone))}|${dom("slgone3")}`;
  check("(setup) a row with no city owns its ns1 key and searched (the record under that key names it); a second such row of the same name and website is its duplicate",
    (await recordOf(E, ngKey))?.row_id === String(NG1.rowId) && NG2.cells.duplicate_of?.value?.row_id === NG1.rowId &&
      (await ledgerOf(E, ngKey))?.answers?.[C31]?.row_id === NG1.rowId,
    JSON.stringify({ dup: NG2.cells.duplicate_of, rec: (await ledgerOf(E, ngKey))?.answers?.[C31] }));
  await pool.query(`DELETE FROM enrich_rows WHERE id = $1`, [NG1.rowId]);
  await sweepCompanyDuplicates(pool, { settings: SDUP });
  const NG2b = await work(NG2.rowId, { settings: SDUP });
  const ngRec = await ledgerOf(E, ngKey);
  check("... the first deleted: the second takes the key over and, in the same statement, its answers (row_id it, searched_by the deleted row); its searches take them with no call",
    (await recordOf(E, ngKey))?.row_id === String(NG2.rowId) && ngRec?.answers?.[C31]?.row_id === NG2.rowId && ngRec.answers[C31].searched_by === NG1.rowId &&
      NG2b.paid.openai === 0 && markerOf(await searchCell(NG2.rowId, C31))?.row === NG2.rowId,
    JSON.stringify({ rec: ngRec?.answers, paid: NG2b.paid, c31: await searchCell(NG2.rowId, C31) }));

  section("C13u. The own rows' read (OWN_ROWS) failing: a row with no saved answer gets an error, retried, and no search is made; a row whose taken answer stands keeps it (the review's E6)");
  const ownRowsFail = wrappedDb((q) => (/** @type {string} */ sql, /** @type {unknown[] | undefined} */ params) =>
    /\)::text AS own\s+FROM unnest\(\$1::bigint\[\]\) AS x\(id\)/.test(sql)
      ? Promise.reject(Object.assign(new Error("made-up: the own rows could not be read"), { code: "57014" }))
      : q(sql, params));
  await pool.query(`DELETE FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [TB.rowId, C31]); // C13q's second street: no saved first search
  const u1 = await inMemory(R, TB.rowId, ownRowsFail, R90);
  check("a row whose company's record holds another row's answer, with no saved answer of its own: its first search's cell is an error (the record could not be read), retried, and nothing is searched",
    u1.changed.get(C31)?.status === "error" && /^The search record could not be read: made-up: the own rows could not be read/.test(u1.changed.get(C31)?.note ?? "") &&
      Boolean(u1.out.retryable) && u1.calls === 0,
    JSON.stringify({ c31: u1.changed.get(C31), calls: u1.calls }));
  const jmBefore = await searchCell(JM.rowId, C31);
  const u2 = await inMemory(R, JM.rowId, ownRowsFail, R90);
  check("... a row that took another row's answer (its inputs unchanged): the read failing, the answer stands, with no call",
    markerOf(jmBefore)?.row === JA.rowId && !u2.changed.has(C31) && u2.calls === 0 && !u2.out.errors,
    JSON.stringify({ c31: u2.changed.get(C31), calls: u2.calls }));

  section("C13v. The cell panel's line and the Companies tab's date under C6's street rule: for a client on the duplicate check, only the row's own company's answers (another street's company's search is not its own); with the check off, the record whole (the review's CC7)");
  // C13q's record (one name, city and state, two streets' companies): only the first street's own row's found address left.
  await pool.query(
    `UPDATE enrich_search_ledger SET answers = jsonb_build_object($3::text, (answers -> $3::text) - 'nothing_since'), searched_at = ((answers -> $3::text) ->> 'at')::timestamptz
      WHERE client_tag = $1 AND key = $2`,
    [R, keyOf(twoCo), C31]
  );
  const vLoader = routes();
  const vCell = await vLoader.route("enrich/cell");
  const ledgerTs = await vLoader.srcModule("lib/enrich/search-ledger.ts");
  const panelOf = async (/** @type {number} */ rowId) => (await vLoader.call(vCell.GET, { query: { row: String(rowId), col: C31 } })).body?.general_search ?? null;
  const datesOf = async (/** @type {number[]} */ rowIds) => {
    const c = await pool.connect();
    try {
      return await ledgerTs.generalSearchedAt(c, { tag: R, rowIds });
    } finally {
      c.release();
    }
  };
  const offB = await panelOf(TB.rowId);
  const offDates = await datesOf([TA.rowId, TB.rowId]);
  // The screens read the stored settings: the client on the duplicate check there for the checks, put back after.
  const storedCpRow = await one(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`);
  let onA = null;
  let onB = null;
  let onGone = null;
  let onDates = new Map();
  try {
    const dupOn = { ...(storedCpRow?.value ?? {}), duplicates: { enabled: true, tags: [R] } };
    await pool.query(`INSERT INTO enrich_settings (key, value) VALUES ('company_pipeline', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(dupOn)]);
    onA = await panelOf(TA.rowId);
    onB = await panelOf(TB.rowId);
    onGone = await panelOf(GB.rowId);
    onDates = await datesOf([TA.rowId, TB.rowId]);
  } finally {
    if (storedCpRow) await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(storedCpRow.value)]);
    else await pool.query(`DELETE FROM enrich_settings WHERE key = 'company_pipeline'`);
  }
  check("with the check off (the stored settings here), the other street's own row reads the record whole: the first street's search, by its row (as before the street rule)",
    offB?.by_row === TA.rowId && offB?.found === 1 && offDates.has(TA.rowId) && offDates.has(TB.rowId), JSON.stringify({ offB, offDates: [...offDates] }));
  check("with the check on: the first street's own row reads its search; the other street's own row reads none ('No general email search recorded for this company yet.', no date on the Companies tab)",
    onA?.by_row === TA.rowId && onA?.found === 1 && /^General email last searched on .* by row \d+: 1 address found\. Not searched again before /.test(onA?.line ?? "") &&
      onB?.searched_at === null && onB?.line === "No general email search recorded for this company yet." && onDates.has(TA.rowId) && !onDates.has(TB.rowId),
    JSON.stringify({ onA, onB, onDates: [...onDates] }));
  check("... and the row that took a deleted own row's company over reads that search as its company's, by the row that searched, deleted since",
    onGone?.by_row === GA.rowId && onGone?.by_deleted === true && Boolean(onGone?.line?.includes(`by row ${GA.rowId} (deleted since): 1 address found.`)),
    JSON.stringify(onGone));

  section("C13r. The Clay cell panel's line, through the cell route (read at display time)");
  const loader = routes();
  const cellRoute = await loader.route("enrich/cell");
  const panel = await loader.call(cellRoute.GET, { query: { row: String(rb.rowId), col: C31 } });
  const want = generalSearchLine(generalSearchSummary(await ledgerOf(S, ka), { days: SA.company_pipeline.general_search_days }));
  check("an email search's panel: 'General email last searched on <day> by row <id>: nothing found. Not searched again before <day>.'",
    panel.status === 200 && panel.body?.general_search?.line === want && panel.body.general_search.by_row === rb.rowId && panel.body.general_search.found === 0 &&
      /^General email last searched on [A-Z][a-z]{2} \d{1,2}, \d{4} by row \d+: nothing found\. Not searched again before /.test(want),
    JSON.stringify(panel.body?.general_search ?? panel.body));
  const outPanel = await loader.call(cellRoute.GET, { query: { row: String(rb.rowId), col: "company_outcome" } });
  const otherPanel = await loader.call(cellRoute.GET, { query: { row: String(rb.rowId), col: "check_if_url_is_valid" } });
  const unrecorded = await loader.call(cellRoute.GET, { query: { row: String(rg.rowId), col: C31 } });
  check("... the Outcome's panel too; another column's panel has none; a company never recorded says so",
    outPanel.body?.general_search?.line === want && otherPanel.status === 200 && !("general_search" in (otherPanel.body ?? {})) &&
      unrecorded.body?.general_search?.line === "No general email search recorded for this company yet.",
    JSON.stringify([outPanel.body?.general_search, unrecorded.body?.general_search]));
  setLedgerLog(console.log);
}

// ── H. The C6 scripts: the recompile, and today's duplicates ────────────────

const H_WORKER = "pvtest-worker";
const SCRIPTS = fileURLToPath(new URL(".", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));
const TODAY = () => new Date().toISOString().slice(0, 10);
/** Objects compared with their keys sorted (jsonb hands keys back in its own order). */
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const sameJson = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
/** One of the scripts run as a command, as a person runs it: the local database, no key, no network. */
function cli(script, args) {
  const r = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { env: { PATH: process.env.PATH, DATABASE_URL: url }, encoding: "utf8", timeout: 300_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const recompile = (...args) => cli("recompile-pipeline-tables.mjs", [`--client=${H}`, ...args]);
const backfill = (...args) => cli("mark-duplicate-companies.mjs", [`--client=${H}`, "--settle-seconds=0", ...args]);
const seedLedger = (...args) => cli("seed-search-ledger.mjs", [`--client=${H}`, ...args]);
/**
 * What the scripts wait for the worker to list: the "Duplicate of" step (C6), the 3-month rule (C7) and the street rule
 * (C6, option B: the recompile adds its street input; the backfill plans by street), and the backfill its website
 * refinement (company_records_site: it plans streets joined by a website as one company). The seed asks for no more.
 */
const ALL_CAPS = [COMPANY_RECORDS_CAPABILITY, GENERAL_SEARCH_CAPABILITY, COMPANY_STREET_CAPABILITY, COMPANY_SITE_CAPABILITY];
/** And the recompile's --apply the Facebook steps too (C8) and their rules 2 (the C8 fix): before every recompile --apply that must go through. */
const RECOMPILE_CAPS = [...ALL_CAPS, FACEBOOK_CAPABILITY, FACEBOOK_RULES_CAPABILITY];
/**
 * A recompile refusal check's heartbeat: every capability the recompile asks for but the one under test. The recompile
 * names only the first one missing, in its own order, so a heartbeat lacking two would test that order, not the guard.
 */
const recompileCapsBut = (cap) => RECOMPILE_CAPS.filter((c) => c !== cap);
/** The test worker's heartbeat, listing these capabilities (seen now). */
const heartbeat = (caps) =>
  pool.query(
    `INSERT INTO enrich_worker_state (id, started_at, last_seen, info) VALUES ($1, now(), now(), $2::jsonb)
     ON CONFLICT (id) DO UPDATE SET last_seen = now(), info = EXCLUDED.info`,
    [H_WORKER, JSON.stringify({ capabilities: caps, test: "pvtest" })]
  );
/** company_pipeline's stored value with some keys replaced (the scripts read it from the database). */
const storeCompanyPipeline = (over) => pool.query(`UPDATE enrich_settings SET value = value || $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(over)]);
const storedCompanyPipeline = async () => (await one(`SELECT value FROM enrich_settings WHERE key = 'company_pipeline'`))?.value ?? null;

/** What part H's scripts change that is global: company_pipeline, the shared sites and their stamp. */
async function hGlobal() {
  return {
    cp: await storedCompanyPipeline(),
    stamp: (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))?.value ?? null,
    sites: await all(`SELECT domain, names, refreshed_at::text AS refreshed_at FROM enrich_shared_sites ORDER BY domain`),
  };
}
async function hPutBack(g) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (g.cp) await c.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(g.cp)]);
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

async function partH1() {
  section("H1. The recompile (scripts/recompile-pipeline-tables.mjs): an older compile, the dry run, its refusals, --apply");
  const ht = tables[H].companies;
  const column = (key) => one(`SELECT key, formula, config FROM enrich_columns WHERE table_id = $1 AND key = $2`, [ht, key]);
  const dupLine = `\n: {{duplicate_of}}?.row_id ? "${DUPLICATE_ROW_OUTCOME}"`;
  // C8's four lines, as the Outcome holds them.
  const fbLines = (await column("company_outcome")).formula.split("\n").filter((l) => /facebook_email/.test(l)).map((l) => `\n${l}`);
  check("(setup) this code compiles the 'Duplicate of' column and the Outcome's line, and C8's six columns and four lines",
    Boolean(await column("duplicate_of")) && (await column("company_outcome")).formula.includes(dupLine) && fbLines.length === 4 &&
      (await all(`SELECT key FROM enrich_columns WHERE table_id = $1 AND key = ANY($2::text[])`, [ht, FACEBOOK_COLUMN_KEYS])).length === 6);
  // The older compile most tables are on: no "Duplicate of" column, and the Outcome without its line; and none of C8's.
  await pool.query(`DELETE FROM enrich_columns WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  await pool.query(`UPDATE enrich_columns SET formula = replace(formula, $2, '') WHERE table_id = $1 AND key = 'company_outcome'`, [ht, dupLine]);
  await pool.query(`DELETE FROM enrich_columns WHERE table_id = $1 AND key = ANY($2::text[])`, [ht, FACEBOOK_COLUMN_KEYS]);
  for (const l of fbLines) await pool.query(`UPDATE enrich_columns SET formula = replace(formula, $2, '') WHERE table_id = $1 AND key = 'company_outcome'`, [ht, l]);
  const r1 = company("hrc1", "Recompile Dental");
  plan("C31", r1, { company_emails_found: "N/A" });
  const w1 = await runCompany(H, r1, { settings: SA });
  check("(setup) a row worked on the older compile pays as today and has no 'Duplicate of' cell", w1.w.paid.openai > 0 && !w1.cells.duplicate_of, JSON.stringify(w1.w.paid));
  const savedCells = async (rowId) =>
    JSON.stringify(await all(`SELECT column_key, status, value, display, note, input_hash, runs, updated_at::text AS at FROM enrich_cells WHERE row_id = $1 ORDER BY column_key`, [rowId]));
  const cellsBefore = await savedCells(w1.rowId);

  const dry = recompile();
  check("the dry run: the column and the Outcome's line to add, no paid step changing, nothing written",
    dry.code === 0 && /^Dry run: 1 client's Companies tables and their General and People tables would be recompiled \(0 already current\); no paid step changes/m.test(dry.out) &&
      /companies\.duplicate_of: 1 table/.test(dry.out) && /companies\.company_outcome \(formula/.test(dry.out) && /Nothing written\./.test(dry.out) && !(await column("duplicate_of")),
    dry.out);
  check("... and C8's six columns added, not refused: their three paid ones (the search, the page read, the write-to) behind facebook_emails",
    FACEBOOK_COLUMN_KEYS.every((k) => dry.out.includes(`companies.${k}: 1 table`)) && !/new paid step/.test(dry.out), dry.out);

  const c31 = await column("email_extraction_claygent");
  await pool.query(`UPDATE enrich_columns SET config = config || '{"pvtest_changed": true}'::jsonb WHERE table_id = $1 AND key = 'email_extraction_claygent'`, [ht]);
  await heartbeat(ALL_CAPS);
  const paidChange = recompile();
  const paidApply = recompile("--apply");
  check("a paid step whose config would change (its saved answers would be paid for again): the dry run and --apply stop, naming it, writing nothing",
    paidChange.code === 2 && /^Stopped: the paid step email_extraction_claygent \(Companies\) would change its config, so saved answers would be paid for again: in 1 table\. Nothing written\./m.test(paidChange.out) &&
      paidApply.code === 2 && /Stopped: the paid step email_extraction_claygent/.test(paidApply.out) && !(await column("duplicate_of")),
    `${paidChange.out}\n${paidApply.out}`);
  await pool.query(`UPDATE enrich_columns SET config = $2::jsonb WHERE table_id = $1 AND key = 'email_extraction_claygent'`, [ht, JSON.stringify(c31.config)]);
  const useCity = await column("use_city");
  await pool.query(`INSERT INTO enrich_columns (table_id, key, name, position, kind) VALUES ($1, 'pvtest_extra', 'Made-up extra', 999, 'input')`, [ht]);
  await pool.query(`INSERT INTO enrich_cells (row_id, column_key, table_id, status, value) VALUES ($1, 'pvtest_extra', $2, 'done', '"made up"')`, [w1.rowId, ht]);
  await pool.query(`UPDATE enrich_columns SET formula = formula || ' ' WHERE table_id = $1 AND key = 'use_city'`, [ht]);
  const other = recompile();
  check("a column the compile no longer has (pruned with its cells) and a formula other than the Outcome's: refused too",
    other.code === 2 && /the column pvtest_extra \(Companies\) would be removed with its cells \(1 cells in this table\): in 1 table/.test(other.out) &&
      /the formula of use_city \(Companies\) would change, and only the Outcome's may: in 1 table/.test(other.out), other.out);
  await pool.query(`DELETE FROM enrich_cells WHERE row_id = $1 AND column_key = 'pvtest_extra'`, [w1.rowId]);
  await pool.query(`DELETE FROM enrich_columns WHERE table_id = $1 AND key = 'pvtest_extra'`, [ht]);
  await pool.query(`UPDATE enrich_columns SET formula = $2 WHERE table_id = $1 AND key = 'use_city'`, [ht, useCity.formula]);

  await heartbeat(["company_runs", "pipeline_v2", ...recompileCapsBut(COMPANY_RECORDS_CAPABILITY)]);
  const noCap = recompile("--apply");
  check("--apply refuses while the worker running doesn't list company_records (it lists the others), and writes nothing",
    noCap.code === 2 && /^Stopped: the enrichment worker running now \(.*pvtest-worker.*\) does not list company_records,/m.test(noCap.out) && !(await column("duplicate_of")), noCap.out);
  await heartbeat(recompileCapsBut(GENERAL_SEARCH_CAPABILITY));
  const noRule = recompile("--apply");
  check("... and while it lists the others but not general_search (the 3-month rule, whose taken answers the Outcome's new line reads)",
    noRule.code === 2 && /does not list general_search/.test(noRule.out) && !(await column("duplicate_of")), noRule.out);
  await heartbeat(recompileCapsBut(FACEBOOK_CAPABILITY));
  const noFacebook = recompile("--apply");
  check("... and while it lists the others but not facebook_emails (C8: the Facebook steps it adds)",
    noFacebook.code === 2 && /does not list facebook_emails, so it would not run the Facebook steps/.test(noFacebook.out) && !(await column("duplicate_of")), noFacebook.out);
  await heartbeat(recompileCapsBut(FACEBOOK_RULES_CAPABILITY));
  const noRules2 = recompile("--apply");
  check("... and while it lists the others but not facebook_rules_v2 (the C8 fix: the Facebook steps' rules 2, whose new inputs it gives the pick and the check)",
    noRules2.code === 2 && /does not list facebook_rules_v2, so it would not run the Facebook steps' rules 2\./.test(noRules2.out) && !(await column("duplicate_of")), noRules2.out);
  await heartbeat(recompileCapsBut(COMPANY_STREET_CAPABILITY));
  const noStreet = recompile("--apply");
  check("... and while it lists the others but not company_records_street (the street rule the column's street input is for: an older worker would run the rule of 12-16)",
    noStreet.code === 2 && /does not list company_records_street, so it would not run the street rule\./.test(noStreet.out) && !(await column("duplicate_of")), noStreet.out);
  await heartbeat(RECOMPILE_CAPS);
  const cpBefore = await storedCompanyPipeline();
  await storeCompanyPipeline({ bulk_write_limit_gib: 1 });
  const tight = recompile("--apply");
  await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(cpBefore)]);
  check("--apply refuses at or over the bulk write limit, printing the numbers (the database and its WAL), and writes nothing",
    tight.code === 2 && /^Stopped: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, at or over the limit of 1 GiB \(company_pipeline\.bulk_write_limit_gib\)\. Nothing written\./m.test(tight.out) &&
      !(await column("duplicate_of")), tight.out);

  await heartbeat(RECOMPILE_CAPS);
  const applied = recompile("--apply");
  const dupCol = await column("duplicate_of");
  const order = (await all(`SELECT key FROM enrich_columns WHERE table_id = $1 ORDER BY position`, [ht])).map((x) => x.key);
  check("--apply: the 'Duplicate of' column right after the client's rules, and the Outcome's line",
    applied.code === 0 && /^Room to write: /m.test(applied.out) && /^Recompiled 1 client's tables; no saved answer was touched\./m.test(applied.out) && Boolean(dupCol) &&
      order.indexOf("duplicate_of") === order.indexOf("passes_filters") + 1 && (await column("company_outcome")).formula.includes(dupLine), applied.out);
  const outcomeNow = (await column("company_outcome")).formula;
  check("... and C8's six columns right after C#36, and its four lines",
    JSON.stringify(order.slice(order.indexOf("general_email_write_to") + 1, order.indexOf("general_email_write_to") + 7)) === JSON.stringify(FACEBOOK_COLUMN_KEYS) &&
      fbLines.every((l) => outcomeNow.includes(l)),
    JSON.stringify(order));
  check("... every saved cell of the row worked before is exactly as it was", (await savedCells(w1.rowId)) === cellsBefore);
  await requeueIds([w1.rowId]);
  const w1b = await work(w1.rowId, { settings: SA });
  check("... and the row's next pass reuses every saved answer: no paid call, the new column switched off, and C8's six too",
    paidCalls(w1b) === 0 && w1b.cell("duplicate_of")?.status === "skipped" && w1b.cell("duplicate_of")?.note === "Switched off: company_duplicates" &&
      FACEBOOK_COLUMN_KEYS.every((k) => w1b.cell(k)?.note === "Switched off: facebook_emails"), JSON.stringify(w1b.paid));
  const again = recompile("--apply");
  const dryAgain = recompile();
  check("a second run finds the tables current: --apply recompiles nothing, the dry run says so",
    again.code === 0 && /^Recompiled 0 clients' tables/m.test(again.out) && dryAgain.code === 0 && /would be recompiled \(1 already current\)/.test(dryAgain.out), `${again.out}\n${dryAgain.out}`);

  // A 'Duplicate of' compiled before the street rule (go 4 run before this code, or a table no pull has brought up to date
  // since): no street input, an older description. The recompile gives it the input as a free step's change.
  const cellsNow = await savedCells(w1.rowId);
  const current = await one(`SELECT inputs, description FROM enrich_columns WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  await pool.query(`UPDATE enrich_columns SET inputs = inputs - 'street', description = 'Made-up older description' WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  const olderDry = recompile();
  check("a 'Duplicate of' compiled before the street rule (no street input): the dry run lists it among the free steps' changes (its inputs; it runs on every pass anyway), refusing nothing",
    olderDry.code === 0 && /would be recompiled \(0 already current\); no paid step changes/.test(olderDry.out) &&
      /^ {2}Free steps whose definition changes \(they run on every pass anyway\):$/m.test(olderDry.out) && /^ {4}companies\.duplicate_of \([^)\n]*inputs[^)\n]*\): 1 table$/m.test(olderDry.out) &&
      !/^Stopped:/m.test(olderDry.out), olderDry.out);
  const olderApply = recompile("--apply");
  const fixedCol = await one(`SELECT inputs, description FROM enrich_columns WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  check("... and --apply gives it back the street input and the street rule's description, every saved cell as it was",
    olderApply.code === 0 && /^Recompiled 1 client's tables; no saved answer was touched\./m.test(olderApply.out) && sameJson(fixedCol?.inputs, current?.inputs) &&
      fixedCol?.inputs?.street === "{{office}}?.office?.street" && fixedCol?.description === current?.description && (await savedCells(w1.rowId)) === cellsNow,
    `${olderApply.out}\n${JSON.stringify(fixedCol)}`);

  // The C6 review's D2: a recompile never takes an input of the 'Duplicate of' column away (without its street input the
  // step fails closed on every row of a client on the check). This code's template always has the street input, so a
  // made-up input it lacks stands for one a later template might drop.
  await pool.query(`UPDATE enrich_columns SET inputs = inputs || '{"pvtest_kept": "{{company}}"}'::jsonb WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  const cellsKept = await savedCells(w1.rowId);
  const lostDry = recompile();
  const lostApply = recompile("--apply");
  const keptCol = await one(`SELECT inputs FROM enrich_columns WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  check("a compile that would take an input of 'Duplicate of' away (a made-up input this code's template lacks): the dry run and --apply stop, naming it, writing nothing",
    lostDry.code === 2 && /^Stopped: the input pvtest_kept of duplicate_of \(Companies\) would be taken away, and a recompile never takes one of its inputs away/m.test(lostDry.out) &&
      lostApply.code === 2 && /^Stopped: the input pvtest_kept of duplicate_of \(Companies\)/m.test(lostApply.out) && keptCol?.inputs?.pvtest_kept === "{{company}}" &&
      keptCol?.inputs?.street === "{{office}}?.office?.street" && (await savedCells(w1.rowId)) === cellsKept,
    `${lostDry.out}\n${lostApply.out}`);
  await pool.query(`UPDATE enrich_columns SET inputs = inputs - 'pvtest_kept' WHERE table_id = $1 AND key = 'duplicate_of'`, [ht]);
  const keptBack = recompile();
  check("... and once the column is as this code compiles it, the tables are current again", keptBack.code === 0 && /would be recompiled \(1 already current\)/.test(keptBack.out),
    keptBack.out);
}

async function partH2(tmp) {
  section("H2. Today's duplicates under the street rule, end to end (scripts/mark-duplicate-companies.mjs on worked rows): the dry run, the review file, a reviewer's verdicts");
  // Each company's rows at one street, written several ways ("100 Main Street", "100 Main Street, Suite 2", "100 Main St"):
  // the street rule's own shapes (two streets, rows with no street, a failing row at another street) are
  // scripts/test-duplicate-backfill.mjs's. Here: the counts, the listings, the contacts and the live step's own pass.
  const N1 = "Backfill Acme Dental";
  const N2 = "Backfill Record Dental";
  const N3 = "Backfill Verdict Dental";
  const N5 = "Backfill Nopass Dental";
  const street = (s) => ({ ...SPRINGFIELD, street: s });
  /** A company with a general email Reoon approves, so its row is listed. */
  const listedCo = (slug, name, opts = {}) => {
    reoon({ [at(slug, "office")]: "safe" });
    return company(slug, name, { email: at(slug, "office"), ...opts });
  };
  const run = async (record) => {
    plan("C31", record, { company_emails_found: "N/A" });
    return runCompany(H, record, { settings: SA }); // the check off, as today's rows were worked
  };
  const a1c = listedCo("hba1", N1);
  const a1 = await run(a1c);
  const a2 = await run(listedCo("hba2", N1, { hq: MAIN2 }));
  const a3 = await run(company("hba3", N1, { hq: street("100 Main St") }));
  const a4 = await run(company("hba4", N1, { hq: street("100 Main Street Ste 4"), description: `${N1} ${RUN} is a pvhexclude business.` }));
  const a5 = await run(company("hba1", N1, { hq: NO_CITY })); // no city: the same name and website as a1
  const a6 = await run(company("hba6", N1, { hq: street("100 Main Street #6") }));
  const xc = listedCo("hbx", N2);
  const x = await run(xc);
  const y = await run(listedCo("hbx", N2, { hq: MAIN2 })); // the same website: the same listing key
  const v1 = await run(company("hbv1", N3));
  const v2 = await run(company("hbv2", N3, { hq: MAIN2 }));
  const s1 = await run(company("hbs1", "Backfill Single Dental"));
  const z1 = await run(company("hbz1", N5, { description: `${N5} ${RUN} is a pvhexclude business.` }));
  const z2 = await run(company("hbz2", N5, { hq: MAIN2, description: `${N5} ${RUN} is a pvhexclude business.` }));
  // The bases (company-key.mjs, unchanged: what the review file's "key" names and a verdict splits) and the street
  // companies' records (K|a<street key>: every row here is at 100 Main Street).
  const b1 = keyOf(a1c);
  const b3 = `n1|${keyName(`${N3} ${RUN}`)}|IL|springfield`;
  const k1 = recKey(a1c);
  const k2 = recKey(xc);
  const k3 = homeKeyOf(b3, MAIN_ST);
  check("(setup) today's rows: two listed rows of one company at one street written two ways, one at its website with no city, one stopped by the client's rules; " +
    "another company listed under one row",
    a1.s.listed && a2.s.listed && a3.s.passes && !a3.s.listed && a4.s.outcome === "Excluded by the client's rules" && a5.s.passes === false && a5.s.city === null &&
      x.s.listed && y.s.outcome === "Listed under another row" && z1.s.passes === false && z2.s.passes === false && v2.s.passes && s1.s.passes &&
      k1 === `${b1}|a100mainst` && [a2, a3, a4, a6, y, v2, z2].every((r) => streetKey(valueOf(r.cells, "office")?.office?.street) === MAIN_ST),
    JSON.stringify({ a1: a1.s.outcome, a2: a2.s.outcome, a4: a4.s.outcome, a5: [a5.s.outcome, a5.s.city], x: x.s.outcome, y: y.s.outcome }));
  // A record the live step wrote earlier: the row waiting "Listed under another row" holds its company (live claims win).
  await pool.query(`INSERT INTO enrich_company_records (client_tag, key, row_id, passes, claimed_at) VALUES ($1, $2, $3, true, now() - interval '1 day')`, [H, k2, y.rowId]);
  await pool.query(`UPDATE enrich_rows SET run_status = 'running' WHERE id = $1`, [a6.rowId]); // being worked now

  const ids = [tables[H].companies, tables[H].inboxes, tables[H].people];
  const hState = async () =>
    JSON.stringify({
      records: await all(`SELECT key, row_id::text AS row_id, claimed_at::text AS at FROM enrich_company_records WHERE client_tag = $1 ORDER BY key`, [H]),
      marks: await all(`SELECT row_id::text AS row_id, key, holder_row_id::text AS holder, marked_at::text AS at FROM enrich_company_duplicates WHERE client_tag = $1 ORDER BY row_id`, [H]),
      splits: await all(`SELECT key, row_id::text AS row_id FROM enrich_company_splits WHERE client_tag = $1 ORDER BY key, row_id`, [H]),
      cells: await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_cells WHERE table_id = ANY($1::uuid[])`, [ids]),
      companies: await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at, count(*) FILTER (WHERE listed)::int AS listed FROM enrich_companies WHERE client_tag = $1`, [H]),
      rows: await one(`SELECT count(*)::int AS n, max(updated_at)::text AS at FROM enrich_rows WHERE table_id = ANY($1::uuid[])`, [ids]),
      contacts: await all(`SELECT row_id::text AS id, company_row_id::text AS under, moved_from::text AS moved, updated_at::text AS at FROM enrich_contacts WHERE client_tag = $1 ORDER BY row_id`, [H]),
      cp: await storedCompanyPipeline(),
      stamp: (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [SHARED_SITES_STAMP_KEY]))?.value ?? null,
      sites: (await one(`SELECT count(*)::int AS n FROM enrich_shared_sites`)).n,
    });
  const before = await hState();
  const dry = backfill("--verbose");
  check("the dry run's counts: 3 companies of two or more rows, 6 rows to mark (4 passing, 2 listed), 1 with no city matched by name and website",
    dry.code === 0 && /^Dry run: 3 groups; 6 rows would be marked as duplicates \(4 pass the client's rules; 2 are listed today and would be unlisted\); 1 rows with no city or state match by name and website\./m.test(dry.out),
    dry.out);
  check("... the street rule's line: 6 bases, one street each, 5 street companies, none kept apart, the 2 rows of the name no passing row has in no company",
    /^ {2}The street rule: 6 bases \(a name, or a website, in a town\); 6 streets; 5 street companies; 0 rows with no street joined to their base's one company; 0 companies with no street in bases with two or more companies; 0 bases the 12-16 rule merged are now kept apart; 2 rows in no company \(/m.test(dry.out),
    dry.out);
  check("... a row being worked left to the live step, nothing by the self-check, a name with no passing row left unmarked, the records it would claim (a live one kept)",
    /0 queued, 1 running, 0 held; 0 rows whose office cell is not done; 0 rows left by the self-check \(expected 0\)\. Groups with no row that passes the client's rules \(nothing marked\): 1\./.test(dry.out) &&
      /Company records: 4 to claim, 0 to replace, 0 to drop\./.test(dry.out),
    dry.out);
  check("... the riskiest merges counted: 2 companies with two websites of their own (1 with two listed rows); a listed row folding into an own row with another website; the own row listed on the key it gives up",
    /Riskiest merges: 2 companies have two or more websites of their own, or two or more streets joined by one \(1 with two or more listed rows\)\. Of the 2 listed rows that would be unlisted, 1 fold into an own row with another website of its own and 0 into one with none\. On the listing keys they give up, 1 rows of the same company and 0 of another company would be listed\./.test(dry.out),
    dry.out);
  check("... the contacts that would move to their company's own row (stage 10): the two listed rows' general emails, both usable and new, one at the duplicate's own website where its own row has another",
    /Contacts that move to their company's own row \(nothing deleted\): 2 general and 0 people under the rows it would mark; 2 general and 0 people emails usable and new \(not already leads\), promotable once the own row is listed; 0 and 0 promoted before\. Of the usable new ones, 1 general and 0 people are at the duplicate's own website where its own row has another\./.test(dry.out),
    dry.out);
  const file = join(tmp, "review.csv");
  const withFile = backfill(`--review-out=${file}`);
  const csv = existsSync(file) ? parseCsv(readFileSync(file, "utf8")) : [];
  const col = (name) => csv[0]?.indexOf(name) ?? -1;
  const lines = csv.slice(1);
  const lineOf = (rowId) => lines.find((l) => l[col("row_id")] === String(rowId));
  check("the review file, written only where it was asked (outside the repository): the street rule's columns, one line a row, a blank verdict",
    withFile.code === 0 && /Review file written \(3 groups, 10 rows/.test(withFile.out) && JSON.stringify(csv[0]) === JSON.stringify([...REVIEW_COLUMNS]) && lines.length === 10 &&
      lines.every((l) => l[col("your_verdict")] === "" && l[col("client")] === H), withFile.out);
  const g1 = lines.filter((l) => l[col("key")] === b1);
  check("... each company's own row first, then its duplicates; the key its base, the company its street's record; the row with no city matched by name and website; " +
    "one street with two or more websites under its stratum",
    g1[0]?.[col("row_id")] === String(a1.rowId) && g1[0]?.[col("role")] === "own row" && g1.length === 6 && g1.every((l) => l[col("company")] === k1 && l[col("streets")] === "1") &&
      lineOf(a2.rowId)?.[col("street")] === MAIN2.street && lineOf(a2.rowId)?.[col("street_key")] === MAIN_ST && lineOf(a5.rowId)?.[col("role")] === "no city or state" &&
      lineOf(a5.rowId)?.[col("match")] === "name_and_site" && g1[0]?.[col("kind")] === "one_street_websites" && lineOf(y.rowId)?.[col("role")] === "own row" &&
      lineOf(a2.rowId)?.[col("listed_now")] === "yes" && lineOf(a4.rowId)?.[col("passes")] === "no" && lineOf(a2.rowId)?.[col("website")].includes(dom("hba2")),
    JSON.stringify(g1.map((l) => [l[col("row_id")], l[col("role")], l[col("kind")], l[col("company")]])));
  const inRepo = join(REPO, "pvtest-review.csv");
  const refusedFile = backfill(`--review-out=${inRepo}`);
  check("... never inside the repository (it names clients): refused, no file", refusedFile.code === 2 && /never written inside this public repository/.test(refusedFile.out) && !existsSync(inRepo),
    refusedFile.out);
  check("the dry runs wrote nothing: records, marks, splits, cells, rows, summaries, settings and the shared sites as they were", (await hState()) === before);

  // The reviewer says the second Verdict row is not the same company.
  const verdicts = join(tmp, "verdicts.csv");
  writeFileSync(verdicts, [csv[0], ...lines.map((l) => (l[col("row_id")] === String(v2.rowId) ? l.map((c, i) => (i === col("your_verdict") ? "no" : c)) : l))]
    .map((l) => l.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n"));
  const withVerdicts = backfill(`--verdicts=${verdicts}`);
  check("the reviewer's 'no': the dry run reads it as a row split and leaves that row its own company (2 companies, 5 rows), still writing nothing",
    withVerdicts.code === 0 && /The review file's verdicts: 1 row split\(s\) \(0 for companies all different\)\./.test(withVerdicts.out) &&
      /^Dry run: 2 groups; 5 rows would be marked as duplicates/m.test(withVerdicts.out) && (await hState()) === before, withVerdicts.out);
  const badFile = join(tmp, "bad.csv");
  writeFileSync(badFile, readFileSync(verdicts, "utf8").replace(/,no$/m, ",perhaps"));
  const bad = backfill(`--verdicts=${badFile}`, "--apply");
  check("... a word that is not a verdict stops even --apply, naming the line, before anything is written",
    bad.code === 2 && /Stopped: the review file's verdicts can't all be read:/.test(bad.out) && /"perhaps" is not a verdict/.test(bad.out) && (await hState()) === before, bad.out);
  return { a1, a2, a3, a4, a5, a6, x, y, v1, v2, s1, z1, z2, b1, b3, k1, k2, k3, verdicts, hState };
}

async function partH3(h) {
  section("H3. Today's duplicates under the street rule: --apply (claims, marks, outcomes, listings), the live step's own pass agreeing, a second run, a running row caught, --undo");
  const { a1, a2, a3, a4, a5, a6, x, y, v1, v2, s1, b1, b3, k1, k2, k3, hState } = h;
  const ids = [tables[H].companies, tables[H].inboxes, tables[H].people];
  await heartbeat(["company_runs"]);
  const noCap = backfill("--apply");
  check("--apply refuses while the worker running doesn't list company_records", noCap.code === 2 && /does not list company_records/.test(noCap.out), noCap.out);
  await heartbeat([COMPANY_RECORDS_CAPABILITY]);
  const noRule = backfill("--apply");
  await heartbeat([COMPANY_RECORDS_CAPABILITY, GENERAL_SEARCH_CAPABILITY]);
  const noStreet = backfill("--apply");
  check("... or lists it but not general_search (the switch also lets a company's rows share its recorded search), or both but not company_records_street (the street rule)",
    noRule.code === 2 && /does not list general_search/.test(noRule.out) && noStreet.code === 2 && /does not list company_records_street/.test(noStreet.out),
    `${noRule.out}\n${noStreet.out}`);
  await heartbeat(ALL_CAPS);
  await pool.query(`DELETE FROM enrich_columns WHERE table_id = $1 AND key = 'duplicate_of'`, [tables[H].companies]);
  const noColumn = backfill("--apply");
  check("... and while a Companies table in scope lacks the 'Duplicate of' column (the recompile first, --kinds=companies)",
    noColumn.code === 2 &&
      /Stopped: 1 Companies table\(s\) lack the "Duplicate of" column or its street input \(PVTEST_H\): run scripts\/recompile-pipeline-tables\.mjs --apply --kinds=companies first\. Nothing written\./.test(noColumn.out),
    noColumn.out);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await ensurePipelineTables(c, H);
    await c.query("COMMIT");
  } finally {
    c.release();
  }
  const cpBefore = await storedCompanyPipeline();
  await storeCompanyPipeline({ bulk_write_limit_gib: 1 });
  const tight = backfill("--apply");
  const tightUndo = backfill("--undo");
  await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(cpBefore)]);
  check("... and at or over the bulk write limit, printing the numbers: --apply and --undo both, nothing written",
    tight.code === 2 && /^Stopped: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, at or over the limit of 1 GiB/m.test(tight.out) &&
      tightUndo.code === 2 && /at or over the limit of 1 GiB/.test(tightUndo.out) && !(await one(`SELECT 1 AS x FROM enrich_company_duplicates WHERE client_tag = $1`, [H])),
    `${tight.out}\n${tightUndo.out}`);

  const cellKeys = async () => new Set((await all(`SELECT row_id::text || ':' || column_key AS k FROM enrich_cells WHERE table_id = ANY($1::uuid[])`, [ids])).map((r) => r.k));
  const countsOf = async () => JSON.stringify({
    rows: (await one(`SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = ANY($1::uuid[])`, [ids])).n,
    contacts: (await one(`SELECT count(*)::int AS n FROM enrich_contacts WHERE client_tag = $1`, [H])).n,
    companies: (await one(`SELECT count(*)::int AS n FROM enrich_companies WHERE client_tag = $1`, [H])).n,
    leads: (await one(`SELECT count(*)::int AS n FROM leads`)).n,
  });
  const keysBefore = await cellKeys();
  const countsBefore = await countsOf();
  const hContacts = (await all(`SELECT row_id::text AS id FROM enrich_contacts WHERE client_tag = $1 ORDER BY row_id`, [H])).map((r) => r.id);
  const placedBefore = await placedOf(hContacts);
  const a2Contacts = (await all(`SELECT row_id::text AS id FROM enrich_contacts WHERE company_row_id = $1`, [a2.rowId])).map((r) => r.id);
  const xContacts = (await all(`SELECT row_id::text AS id FROM enrich_contacts WHERE company_row_id = $1`, [x.rowId])).map((r) => r.id);
  const listingOf = async (rowId) => {
    const r = await summaryOf(rowId);
    return { listed: r.listed, outcome: r.outcome, general_emails: r.general_emails, people_emails: r.people_emails, people_total: r.people_total };
  };
  const listingsBefore = { a1: await listingOf(a1.rowId), a2: await listingOf(a2.rowId), x: await listingOf(x.rowId), y: await listingOf(y.rowId) };
  const yRecord = await one(`SELECT claimed_at::text AS at FROM enrich_company_records WHERE client_tag = $1 AND key = $2`, [H, k2]);
  await heartbeat(ALL_CAPS);
  // The day the command stamps is its own (UTC): a run across midnight stamps either side of it.
  const day0 = TODAY();
  const applied = backfill("--apply", `--verdicts=${h.verdicts}`);
  const days = [day0, TODAY()];
  check("--apply: the verdict written, the shared sites refreshed, the records claimed (the 4 street records and the split row's), the check switched on, 5 rows marked " +
    "in 2 companies, 2 unlisted, the own row relisted",
    applied.code === 0 && /The review's verdicts: 1 split\(s\) written/.test(applied.out) && /^Shared websites refreshed: /m.test(applied.out) &&
      /^Company records: 5 claimed, 0 replaced, 0 dropped; 0 bases changed since the scan, left to the live step\.$/m.test(applied.out) &&
      /^Marked 5 rows as duplicates in 2 groups; 2 unlisted, 1 relisted\. The duplicate check is on for PVTEST_H\./m.test(applied.out) &&
      /^2 contacts moved to their company's own row \(2 general, 0 people; 2 usable and new\)\./m.test(applied.out),
    applied.out.split("\n").filter((l) => /^(The review|Company records|Catch-up|Marked|\d+ contacts)/.test(l)).join("\n"));
  const rec = async (key) => (await one(`SELECT row_id::text AS row_id FROM enrich_company_records WHERE client_tag = $1 AND key = $2`, [H, key]))?.row_id ?? null;
  check("claims: each street company's own row (the listed one, lowest id first) on its street's record and no bare key, singletons too, and the split row its own " +
    "(on its base: the street is not read); the live record kept as it was",
    (await rec(k1)) === String(a1.rowId) && !(await rec(b1)) && (await rec(k3)) === String(v1.rowId) &&
      (await rec(`${b3}|r${v2.rowId}`)) === String(v2.rowId) && (await rec(recKey(company("hbs1", "Backfill Single Dental")))) === String(s1.rowId) &&
      (await rec(k2)) === String(y.rowId) && (await one(`SELECT claimed_at::text AS at FROM enrich_company_records WHERE client_tag = $1 AND key = $2`, [H, k2]))?.at === yRecord?.at &&
      !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE client_tag = $1 AND key LIKE $2`, [H, `n1|${keyName(`Backfill Nopass Dental ${RUN}`)}|%`])) &&
      Boolean(await one(`SELECT 1 AS x FROM enrich_company_splits WHERE client_tag = $1 AND key = $2 AND row_id = $3`, [H, b3, v2.rowId])));
  const cp = await storedCompanyPipeline();
  check("the switch: company_pipeline.duplicates on, with the client listed (an audit row says so)",
    cp?.duplicates?.enabled === true && cp.duplicates.tags.includes(H) &&
      Boolean(await one(`SELECT 1 AS x FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE $1`, [`company_pipeline.duplicates on (mark-duplicate-companies --apply)%${H}%`])),
    JSON.stringify(cp?.duplicates));
  const cellsOfRow = async (rowId) => cellsOf(rowId);
  const a2c = await cellsOfRow(a2.rowId);
  const a2s = await summaryOf(a2.rowId);
  const was2 = valueOf(a2.cells, "company_outcome");
  const stamped = a2c.duplicate_of?.value?.marked;
  check("a listed duplicate: 'Duplicate of row <own>' under its street's record with the outcome it had, its note naming both and the street rule's reason; its Outcome " +
    "'Duplicate of another row'; marked and unlisted",
    a2c.duplicate_of?.status === "done" && days.includes(stamped) && sameJson(a2c.duplicate_of.value, { row_id: a1.rowId, key: k1, rule: "n1", was: was2, marked: stamped }) &&
      a2c.duplicate_of.note === `Marked on ${stamped} with today's duplicates: same company as row ${a1.rowId} (same name, city and state, at the same street). Its outcome before was 'Has a general email'. This row makes no paid step; nothing on it is deleted.` &&
      valueOf(a2c, "company_outcome") === DUPLICATE_ROW_OUTCOME && Number(a2s.duplicate_of) === a1.rowId && a2s.listed === false && a2s.outcome === DUPLICATE_ROW_OUTCOME &&
      sameJson(await markOf(a2.rowId), { client_tag: H, key: k1, holder: String(a1.rowId), passes: true, recheck_at: null }),
    JSON.stringify({ cell: a2c.duplicate_of, outcome: a2s.outcome }));
  const a4c = await cellsOfRow(a4.rowId);
  const a5c = await cellsOfRow(a5.rowId);
  check("a duplicate the client's rules stop keeps its own reason (its Outcome untouched); the row with no city is marked by name and website (rule 4), under the " +
    "street's record (its own row holds no bare key)",
    a4c.duplicate_of?.value?.row_id === a1.rowId && valueOf(a4c, "company_outcome") === "Excluded by the client's rules" && (await summaryOf(a4.rowId)).outcome === "Excluded by the client's rules" &&
      Number((await summaryOf(a4.rowId)).duplicate_of) === a1.rowId && a5c.duplicate_of?.value?.rule === "ns1" && a5c.duplicate_of.value.key === k1 &&
      /\(same name and website; no city or state\)/.test(a5c.duplicate_of.note ?? "") && Number((await summaryOf(a5.rowId)).duplicate_of) === a1.rowId,
    JSON.stringify({ a4: a4c.duplicate_of, a5: a5c.duplicate_of }));
  check("the row being worked is left to the live step (no mark; its cell as it was, switched off); the own rows and the split row are not marked",
    !(await markOf(a6.rowId)) && (await cellsOfRow(a6.rowId)).duplicate_of?.status === "skipped" && !(await markOf(a1.rowId)) && !(await markOf(v2.rowId)) &&
      (await summaryOf(v2.rowId)).duplicate_of === null);
  const xs = await summaryOf(x.rowId);
  const ys = await summaryOf(y.rowId);
  check("the live record's own row, waiting 'Listed under another row', is listed once its duplicate gives the listing key up",
    xs.listed === false && xs.outcome === DUPLICATE_ROW_OUTCOME && Number(xs.duplicate_of) === y.rowId && ys.listed === true && ys.outcome === "Has a general email",
    JSON.stringify({ x: [xs.outcome, xs.listed], y: [ys.outcome, ys.listed] }));
  const keysAfter = await cellKeys();
  check("nothing deleted: every cell is still there (the marks add their own), and the rows, summaries, contacts and leads are as many",
    [...keysBefore].every((k) => keysAfter.has(k)) && (await countsOf()) === countsBefore);
  const placedApplied = await placedOf(hContacts);
  check("the marked rows' contacts are listed under their own rows (stage 10), each keeping the row it was found under; every other contact where it was",
    a2Contacts.length === 1 && xContacts.length === 1 && a2Contacts.every((id) => placedApplied[id] === `${a1.rowId}/${a2.rowId}`) &&
      xContacts.every((id) => placedApplied[id] === `${y.rowId}/${x.rowId}`) &&
      hContacts.filter((id) => !a2Contacts.includes(id) && !xContacts.includes(id)).every((id) => placedApplied[id] === placedBefore[id]),
    JSON.stringify({ placedBefore, placedApplied }));
  const [a1l, a2l] = [await listingOf(a1.rowId), await listingOf(a2.rowId)];
  check("... the duplicates' counts drop to 0; the own row counts both rows' general emails",
    a2l.general_emails === 0 && (await listingOf(x.rowId)).general_emails === 0 && a1l.general_emails === listingsBefore.a1.general_emails + 1 && a1l.listed &&
      (await listingOf(y.rowId)).general_emails === listingsBefore.y.general_emails + 1, JSON.stringify({ a1l, a2l, before: listingsBefore }));
  const hPromo = await promotable(pool, { tag: H, kind: "general", limit: 1000, settings: settingsWith({ promotion: { require_question: false } }) });
  check("... and promotion sees each under its listed own row",
    [...a2Contacts.map((id) => [id, a1.rowId]), ...xContacts.map((id) => [id, y.rowId])].every(([id, own]) => hPromo.some((p) => String(p.row_id) === id && p.company_row_id === own)),
    JSON.stringify(hPromo.map((p) => [p.row_id, p.company_row_id])));

  // The live step agrees: a marked row worked again with the check on (its street read, under the base's lock) keeps its mark
  // (and the outcome it had) and pays nothing.
  await requeueIds([a3.rowId]);
  const a3w = await work(a3.rowId, { settings: SH });
  check("worked again with the check on, a marked row stays the own row's duplicate under the same record, keeps 'was' and 'marked', and pays nothing",
    a3w.values.duplicate_of?.row_id === a1.rowId && a3w.values.duplicate_of.key === k1 && a3w.values.duplicate_of.marked === stamped && "was" in a3w.values.duplicate_of &&
      paidCalls(a3w) === 0 && (await markOf(a3.rowId))?.key === k1,
    JSON.stringify({ v: a3w.values.duplicate_of, paid: a3w.paid }));

  const stateBefore = await hState();
  await heartbeat(ALL_CAPS);
  const second = backfill("--apply", `--verdicts=${h.verdicts}`);
  check("a second run changes nothing: no row marked, no record, mark, split, cell, summary or row written",
    second.code === 0 && /^Marked 0 rows as duplicates/m.test(second.out) && /The review's verdicts: 0 split\(s\) written, 1 already there/.test(second.out) &&
      JSON.stringify({ ...JSON.parse(await hState()), stamp: null, sites: null }) === JSON.stringify({ ...JSON.parse(stateBefore), stamp: null, sites: null }),
    second.out);
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = $1`, [a6.rowId]);
  await heartbeat(ALL_CAPS);
  const third = backfill("--apply");
  check("the row that was being worked is caught by the next run, under its street's record (its street without the unit)",
    third.code === 0 && /^Marked 1 rows as duplicates/m.test(third.out) && (await markOf(a6.rowId))?.holder === String(a1.rowId) && (await markOf(a6.rowId))?.key === k1,
    third.out);
  const a7 = await runCompany(H, company("hba7", "Backfill Acme Dental", { hq: { ...SPRINGFIELD, street: "100 Main Street, Suite 7" } }), { settings: SH });
  check("(setup) a row the live step marks (the same street, another suite)", a7.cells.duplicate_of?.value?.row_id === a1.rowId && a7.cells.duplicate_of.value.key === k1 &&
    /^Same company as row/.test(a7.cells.duplicate_of.note ?? ""));

  const undoDry = backfill("--undo", "--dry-run");
  check("--undo's dry run counts: this script's untouched marks put back, the worker's queued, the records dropped",
    undoDry.code === 0 && /would switch the duplicate check off for PVTEST_H, put 5 marks of this script back \(no row queued\), clear 2 marks of the worker's and queue those rows, and drop 6 company records\. Nothing written\./.test(undoDry.out) &&
      /^It would move 2 contacts \(2 general, 0 people\) back under the rows they were found under\./m.test(undoDry.out),
    undoDry.out);
  const undone = backfill("--undo");
  check("--undo: the check off for the client, 7 marks cleared (5 of this script's put back), the worker's 2 rows queued, the client's records dropped (street records too)",
    undone.code === 0 && /^Duplicate check off for PVTEST_H; 7 marks cleared and their outcomes put back \(5 of this script's, no row queued\); 2 rows marked by the worker queued again; 6 company records dropped\./m.test(undone.out) &&
      !(await storedCompanyPipeline())?.duplicates?.tags?.includes(H) &&
      !(await one(`SELECT 1 AS x FROM enrich_company_duplicates WHERE client_tag = $1`, [H])) && !(await one(`SELECT 1 AS x FROM enrich_company_records WHERE client_tag = $1`, [H])) &&
      /^2 contacts \(2 general, 0 people\) moved back under the rows they were found under\./m.test(undone.out),
    undone.out);
  check("... every contact back exactly where it was before --apply (moved_from cleared); the rows' counts as they were, and the listings (the one key two rows share stays with the company's own row, above)",
    sameJson(await placedOf(hContacts), placedBefore) && sameJson((await listingOf(a1.rowId)), listingsBefore.a1) && sameJson((await listingOf(a2.rowId)), listingsBefore.a2) &&
      (await listingOf(y.rowId)).general_emails === listingsBefore.y.general_emails && (await listingOf(x.rowId)).general_emails === listingsBefore.x.general_emails &&
      !(await one(`SELECT 1 AS x FROM enrich_contacts WHERE client_tag = $1 AND moved_from IS NOT NULL`, [H])),
    JSON.stringify({ placed: await placedOf(hContacts), placedBefore, a1: await listingOf(a1.rowId), before: listingsBefore }));
  const a2u = await cellsOfRow(a2.rowId);
  const a2us = await summaryOf(a2.rowId);
  const xus = await summaryOf(x.rowId);
  check("... a listed duplicate's Outcome and listing are back; the other waits 'Listed under another row' (its company's own row holds the key now)",
    valueOf(a2u, "company_outcome") === was2 && a2u.duplicate_of?.status === "skipped" && a2u.duplicate_of.note === "Switched off: company_duplicates" &&
      a2us.duplicate_of === null && a2us.listed === true && a2us.outcome === "Has a general email" && xus.duplicate_of === null && xus.outcome === "Listed under another row" &&
      valueOf(await cellsOfRow(x.rowId), "company_outcome") === valueOf(x.cells, "company_outcome"),
    JSON.stringify({ a2: [a2us.outcome, a2us.listed], x: xus.outcome }));
  check("... the stopped duplicate's reason untouched, the worker's marks queued (they work as before the switch), the reviewer's split kept",
    valueOf(await cellsOfRow(a4.rowId), "company_outcome") === "Excluded by the client's rules" && (await summaryOf(a4.rowId)).duplicate_of === null &&
      (await statusOf(a3.rowId)) === "queued" && (await statusOf(a7.rowId)) === "queued" && (await statusOf(a2.rowId)) === "done" &&
      Boolean(await one(`SELECT 1 AS x FROM enrich_company_splits WHERE client_tag = $1 AND key = $2`, [H, b3])));
  // The queued rows are left for no worker: put them back to done, so nothing else here picks them up.
  await pool.query(`UPDATE enrich_rows SET run_status = 'done' WHERE id = ANY($1::bigint[])`, [[a3.rowId, a7.rowId]]);
}

async function partH4() {
  section("H4. The search record's seed (scripts/seed-search-ledger.mjs): the dry run, its refusals, --apply, a second run, a newer live entry kept");
  // Two rows of one company searched one after the other, the duplicate check off: the first finds nothing with both searches,
  // the second finds an address with its first search (so its second search does not run).
  const s1 = company("hseed1", "Seed Acme Dental");
  const seedKey = keyOf(s1);
  plan("C31", s1, { company_emails_found: "N/A" });
  const sr1 = await runCompany(H, s1, { settings: SA });
  plan("C31", s1, { company_emails_found: at("hseed2", "office") });
  reoon({ [at("hseed2", "office")]: "safe" });
  const sr2 = await runCompany(H, company("hseed2", "Seed Acme Dental", { hq: OAK }), { settings: SA });
  const live = await ledgerOf(H, seedKey);
  check("(setup) as worked, the record holds the second row's found address for the first search, and the first row's second search",
    live?.answers?.[C31]?.row_id === sr2.rowId && live.answers[C31].found === true && live.answers[C32]?.row_id === sr1.rowId, JSON.stringify(live?.answers));
  await pool.query(`DELETE FROM enrich_search_ledger WHERE client_tag = $1`, [H]); // as before the worker recorded searches

  const dry = seedLedger();
  check("the dry run: how many rows were searched since when, how many companies it would record; nothing written",
    dry.code === 0 && /^Dry run: [\d,]+ company rows searched since \d{4}-\d{2}-\d{2}; [\d,]+ companies to record /m.test(dry.out) && /Nothing written\./.test(dry.out) &&
      (await ledgerCount(H)) === 0, dry.out);
  await heartbeat([COMPANY_RECORDS_CAPABILITY]);
  const noCap = seedLedger("--apply");
  check("--apply refuses while the worker running doesn't list general_search, and writes nothing",
    noCap.code === 2 && /does not list general_search/.test(noCap.out) && (await ledgerCount(H)) === 0, noCap.out);
  await heartbeat(ALL_CAPS);
  const cpBefore = await storedCompanyPipeline();
  await storeCompanyPipeline({ bulk_write_limit_gib: 1 });
  const tight = seedLedger("--apply");
  await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(cpBefore)]);
  check("--apply refuses at or over the bulk write limit, printing the numbers, and writes nothing (fix e)",
    tight.code === 2 && /^Stopped: the database [0-9.]+ GiB \+ its WAL [0-9.]+ GiB = [0-9.]+ GiB, at or over the limit of 1 GiB/m.test(tight.out) && (await ledgerCount(H)) === 0,
    tight.out);

  const applied = seedLedger("--apply");
  const seeded = await ledgerOf(H, seedKey);
  check("--apply: one entry per company, the newest answer of each column across its rows, exactly as the live path recorded it",
    applied.code === 0 && /^Shared websites refreshed: /m.test(applied.out) && /^Recorded [\d,]+ companies \([\d,]+ new, 0 merged into a record there\)/m.test(applied.out) &&
      sameJson(seeded?.answers, live?.answers) && seeded?.searched_at?.getTime() === live?.searched_at?.getTime(),
    `${applied.out}\n${JSON.stringify({ seeded: seeded?.answers, live: live?.answers })}`);
  const stray = await one(
    `SELECT count(*)::int AS n FROM enrich_search_ledger l CROSS JOIN LATERAL jsonb_each(l.answers) AS a(col, ans)
      WHERE l.client_tag = $1 AND NOT EXISTS (
        SELECT 1 FROM enrich_cell_runs r WHERE r.row_id = (a.ans ->> 'row_id')::bigint AND r.column_key = a.col AND r.status = 'done'
           AND r.started_at = (a.ans ->> 'at')::timestamptz)`,
    [H]
  );
  check("... every answer it wrote is a paid search of its row, dated at that answered run", stray?.n === 0 && (await ledgerCount(H)) > 1, JSON.stringify(stray));
  // A newer answer recorded since by the worker is kept; a second run writes nothing.
  await pool.query(
    `UPDATE enrich_search_ledger SET searched_at = now() + interval '1 day',
            answers = jsonb_set(answers, '{email_extraction_claygent,at}', to_jsonb(to_char((now() + interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
      WHERE client_tag = $1 AND key = $2`,
    [H, seedKey]
  );
  const newer = await ledgerOf(H, seedKey);
  const again = seedLedger("--apply");
  const after = await ledgerOf(H, seedKey);
  check("a second run writes nothing, and keeps a newer live entry as it is",
    again.code === 0 && /^Recorded 0 companies \(0 new, 0 merged into a record there\); [\d,]+ left as they were/m.test(again.out) &&
      sameJson(after?.answers, newer?.answers) && after?.searched_at?.getTime() === newer?.searched_at?.getTime(), again.out);
}

/**
 * One table as stored: its enrich_tables row, columns, rows, cells (their input hashes apart too) and counters, each
 * row with its xmin, so a write of the very same values shows as a change.
 */
async function tableState(id) {
  return one(
    `SELECT (SELECT t::text || ' ' || t.xmin::text FROM enrich_tables t WHERE t.id = $1) AS tbl,
            (SELECT count(*)::int FROM enrich_columns c WHERE c.table_id = $1) AS columns,
            (SELECT md5(string_agg(c::text || ' ' || c.xmin::text, chr(10) ORDER BY c.key)) FROM enrich_columns c WHERE c.table_id = $1) AS column_bytes,
            (SELECT count(*)::int FROM enrich_cells x WHERE x.table_id = $1) AS cells,
            (SELECT md5(string_agg(x.row_id || ':' || x.column_key || '=' || coalesce(x.input_hash, '-'), chr(10) ORDER BY x.row_id, x.column_key))
               FROM enrich_cells x WHERE x.table_id = $1) AS hashes,
            (SELECT md5(string_agg(x::text || ' ' || x.xmin::text, chr(10) ORDER BY x.row_id, x.column_key)) FROM enrich_cells x WHERE x.table_id = $1) AS cell_bytes,
            (SELECT md5(string_agg(r::text || ' ' || r.xmin::text, chr(10) ORDER BY r.id)) FROM enrich_rows r WHERE r.table_id = $1) AS row_bytes,
            (SELECT md5(string_agg(k::text, chr(10) ORDER BY k.column_key, k.status, k.bucket)) FROM enrich_counters k WHERE k.table_id = $1) AS counters`,
    [id]
  );
}
/** A table's saved answers alone: its rows, cells, input hashes and counters. */
const savedAnswers = (/** @type {Record<string, unknown>} */ st) => JSON.stringify([st.cells, st.hashes, st.cell_bytes, st.row_bytes, st.counters]);

async function partH5() {
  section("H5. The recompile's --kinds: a People table lagging paid steps' run conditions stops a run of all three; --kinds=companies plans and writes the Companies table alone, " +
    "and run again gives a 'Duplicate of' compiled before the street rule its street input (a free change)");
  // The lines for the kinds left out, on made-up plans (no database): each reason once, with its columns and tables.
  const madeUp = (t, people, general = { refusals: [], changes: 0 }) => ({
    tag: t, skipped: null, variant: "default", fallback: null, kinds: ["companies"], tables: { companies: "c", inboxes: "i", people: "p" }, refusals: [], added: [],
    free: [], allowed: [], cosmetic: [], pruned: [], changes: 1, unchosen: { inboxes: general, people },
  });
  const paidRunIf = (key) => ({ kind: "people", key, why: "paid_change", fields: ["run_if"], action: "made_up" });
  const plans = [
    madeUp("PVTEST_KINDS_1", { refusals: [paidRunIf("reoon_validation"), paidRunIf("find_work_email_findymail")], changes: 2 }),
    madeUp("PVTEST_KINDS_2", { refusals: [paidRunIf("reoon_validation"), { kind: "people", key: "pvtest_new", why: "new_paid", action: "made_up" },
      { kind: "people", key: "pvtest_gone", why: "pruned", cells: 3, action: null }], changes: 3 }, { refusals: [], changes: 4 }),
    madeUp("PVTEST_KINDS_3", { refusals: [], changes: 0 }),
    { ...madeUp("PVTEST_KINDS_4", { refusals: [], changes: 0 }), skipped: "a made-up reason" },
  ];
  const left = unchosenLines(plans);
  check("the lines for the kinds left out: none refused in the General tables (how many would change); in the People tables each reason with its columns and how many tables",
    JSON.stringify(left) === JSON.stringify([
      "  General tables, not in --kinds (left as they are): none would be refused; 1 of 3 tables would change.",
      "  People tables, not in --kinds (left as they are): 2 of 3 tables would be refused: the paid steps reoon_validation (2 tables), " +
        "find_work_email_findymail (1 table) would change their run_if (saved answers would be paid for again); a new paid step pvtest_new (made_up) " +
        "would be added, in 1 table; the column pvtest_gone would be removed with its cells, in 1 table.",
    ]) && unchosenLines(plans.map((p) => ({ ...p, kinds: ["companies", "inboxes", "people"] }))).length === 0, JSON.stringify(left));
  const two = describePlan(plans.map((p) => ({ ...p, kinds: ["companies", "people"], unchosen: { inboxes: { refusals: [], changes: 0 } } })));
  check("... and the dry run's first line names the chosen tables (no paid step changes in them), its kinds left out in a line each",
    two.ok && two.lines[0] === "Dry run: 3 clients' Companies tables and their People tables would be recompiled (0 already current); no paid step changes in them, " +
      "so no saved answer is paid for again. Nothing written." && two.lines.includes("  General tables, not in --kinds (left as they are): none would be refused; 0 of 3 tables would change."),
    JSON.stringify(two.lines));
  await addClient(KINDS_CLIENT, { places: [IL("Springfield")] });
  resetClientChecks();
  const { companies: kc, inboxes: ki, people: kp } = tables[KINDS_CLIENT];
  const run = (...args) => cli("recompile-pipeline-tables.mjs", [`--client=${KINDS_CLIENT}`, ...args]);
  const column = (tableId, key) => one(`SELECT key, formula, inputs, run_if, description FROM enrich_columns WHERE table_id = $1 AND key = $2`, [tableId, key]);
  await heartbeat(RECOMPILE_CAPS);
  const setup = run("--apply"); // the tables as the command compiles them (its settings read from the database)
  const fresh = run();
  const lagging = ["reoon_validation", "find_work_email_findymail"];
  check("(setup) a new client's three tables, current as the command compiles them, with the People steps this part changes",
    setup.code === 0 && fresh.code === 0 && /would be recompiled \(1 already current\)/.test(fresh.out) &&
      (await Promise.all(lagging.map((k) => column(kp, k)))).every(Boolean) && Boolean(await column(kc, "duplicate_of")), `${setup.out}\n${fresh.out}`);

  // The Companies table on the older compile production's are on: no "Duplicate of" column and no Clay inputs, the
  // Outcome without its line, a free step's inputs as they were.
  const dupLine = `\n: {{duplicate_of}}?.row_id ? "${DUPLICATE_ROW_OUTCOME}"`;
  const ruleMatch = await column(kc, "rule_match");
  await pool.query(`DELETE FROM enrich_columns WHERE table_id = $1 AND key = ANY($2::text[])`, [kc, ["duplicate_of", "clay_id", "clay_run"]]);
  await pool.query(`UPDATE enrich_columns SET formula = replace(formula, $2, '') WHERE table_id = $1 AND key = 'company_outcome'`, [kc, dupLine]);
  await pool.query(`UPDATE enrich_columns SET inputs = inputs || '{"pvtest_older": "{{company}}"}'::jsonb WHERE table_id = $1 AND key = 'rule_match'`, [kc]);
  // The People table lags two paid steps' run conditions (production's lagged ten on 2026-12-18), the General table a
  // description.
  await pool.query(`UPDATE enrich_columns SET run_if = coalesce(run_if, 'true') || ' ' WHERE table_id = $1 AND key = ANY($2::text[])`, [kp, lagging]);
  const generalKey = (await one(`SELECT key FROM enrich_columns WHERE table_id = $1 ORDER BY position, key LIMIT 1`, [ki])).key;
  const OLDER = "Made-up older description";
  await pool.query(`UPDATE enrich_columns SET description = $3 WHERE table_id = $1 AND key = $2`, [ki, generalKey, OLDER]);
  // A saved row in each table, with its cells as a pass leaves them (made up: no row is worked in this part).
  const savedRow = async (tableId, rowKey, cells) => {
    const r = await one(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [tableId, rowKey]);
    for (const [key, value] of Object.entries(cells)) {
      await pool.query(
        `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display, input_hash, runs) VALUES ($1, $2, $3, 'done', $4::jsonb, $5, $6, 1)`,
        [r.id, key, tableId, JSON.stringify(value), JSON.stringify(value).slice(0, 40), `pvtest-kinds-${key}`]
      );
    }
  };
  await savedRow(kc, `pvtest-kinds-company-${RUN}`, { email_extraction_claygent: { found: false }, company_outcome: "Made-up outcome" });
  await savedRow(ki, `pvtest-kinds-general-${RUN}`, { [generalKey]: "made up" });
  await savedRow(kp, `pvtest-kinds-person-${RUN}`, { reoon_validation: { status: "safe" }, find_work_email_findymail: { found: false } });
  const before = { companies: await tableState(kc), general: JSON.stringify(await tableState(ki)), people: JSON.stringify(await tableState(kp)) };
  const untouched = async () => JSON.stringify(await tableState(ki)) === before.general && JSON.stringify(await tableState(kp)) === before.people;

  const all3 = run();
  const all3Apply = run("--apply");
  const refusedLine = (out) => lagging.every((k) => new RegExp(`the paid step ${k} \\(People\\) would change its run_if, so saved answers would be paid for again: in 1 table`).test(out));
  check("a run of all three stops on the People table, naming each paid step whose saved answers would be paid for again: the dry run and --apply alike, nothing written",
    all3.code === 2 && /^Stopped: the paid step /m.test(all3.out) && refusedLine(all3.out) && all3Apply.code === 2 && refusedLine(all3Apply.out) &&
      !(await column(kc, "duplicate_of")) && (await untouched()), `${all3.out}\n${all3Apply.out}`);

  const dry = run("--kinds=companies");
  const verbose = run("--kinds=companies", "--verbose");
  check("--kinds=companies: the dry run plans the Companies table alone (the column, the Clay inputs, the Outcome's line, the free step) and refuses nothing",
    dry.code === 0 && /^Dry run: 1 client's Companies tables would be recompiled \(0 already current\); no paid step changes in them, so no saved answer is paid for again\. Nothing written\.$/m.test(dry.out) &&
      ["duplicate_of", "clay_id", "clay_run"].every((k) => new RegExp(`^ {4}companies\\.${k}: 1 table$`, "m").test(dry.out)) &&
      /^ {4}companies\.company_outcome \(formula\): 1 table$/m.test(dry.out) && /^ {4}companies\.rule_match \(inputs\): 1 table$/m.test(dry.out) &&
      !/^ {4}(?:inboxes|people)\./m.test(dry.out) && !(await column(kc, "duplicate_of")) && (await untouched()), dry.out);
  check("... with a line for each kind left out: the People table's refusals in sight (the paid steps, their field, how many tables), the General table's change refusing nothing",
    /^ {2}People tables, not in --kinds \(left as they are\): 1 of 1 table would be refused: the paid steps (?:reoon_validation, find_work_email_findymail|find_work_email_findymail, reoon_validation) would change their run_if \(saved answers would be paid for again\), in 1 table\.$/m.test(dry.out) &&
      /^ {2}General tables, not in --kinds \(left as they are\): none would be refused; 1 of 1 table would change\.$/m.test(dry.out) &&
      /; not in --kinds \(left as they are\): General 1 change\(s\), People 2 change\(s\), 2 refused$/m.test(verbose.out), `${dry.out}\n${verbose.out}`);
  const people = run("--kinds=people");
  const bad = run("--kinds=companies,general");
  const none = run("--kinds=");
  check("a refusal in a chosen kind still stops the run (--kinds=people), and an unknown kind or none is refused (exit 1)",
    people.code === 2 && refusedLine(people.out) && /^ {2}Companies tables, not in --kinds \(left as they are\): none would be refused; 1 of 1 table would change\.$/m.test(people.out) &&
      bad.code === 1 && /^--kinds: unknown kind general \(known: companies, inboxes, people; inboxes is the General table\)$/m.test(bad.out) &&
      none.code === 1 && /^--kinds: no kind chosen/m.test(none.out) && (await untouched()), `${people.out}\n${bad.out}\n${none.out}`);

  await heartbeat(recompileCapsBut(GENERAL_SEARCH_CAPABILITY));
  const noRule = run("--kinds=companies", "--apply");
  await heartbeat(recompileCapsBut(FACEBOOK_CAPABILITY));
  const noFacebook = run("--kinds=companies", "--apply");
  await heartbeat(RECOMPILE_CAPS);
  const cpBefore = await storedCompanyPipeline();
  await storeCompanyPipeline({ bulk_write_limit_gib: 1 });
  const tight = run("--kinds=companies", "--apply");
  await pool.query(`UPDATE enrich_settings SET value = $1::jsonb WHERE key = 'company_pipeline'`, [JSON.stringify(cpBefore)]);
  check("--kinds=companies --apply keeps the guards: it refuses while the worker running doesn't list general_search, and at or over the bulk write limit, writing nothing",
    noRule.code === 2 && /does not list general_search/.test(noRule.out) && tight.code === 2 && /at or over the limit of 1 GiB/.test(tight.out) &&
      !(await column(kc, "duplicate_of")) && (await untouched()), `${noRule.out}\n${tight.out}`);
  check("... and while it lists the others but not facebook_emails (C8: the Facebook steps the recompile adds), whatever the kinds",
    noFacebook.code === 2 && /does not list facebook_emails, so it would not run the Facebook steps/.test(noFacebook.out) &&
      !(await column(kc, "duplicate_of")) && (await untouched()), noFacebook.out);

  await heartbeat(RECOMPILE_CAPS);
  const applied = run("--kinds=companies", "--apply");
  const after = await tableState(kc);
  check("--kinds=companies --apply: the Companies table gets the 'Duplicate of' column, the Clay inputs, the Outcome's line and the free step's inputs",
    applied.code === 0 && /^Plan: 1 client's Companies tables to recompile \(0 already current\); no paid step changes in them\.$/m.test(applied.out) &&
      /^ {2}People tables, not in --kinds \(left as they are\): 1 of 1 table would be refused: /m.test(applied.out) &&
      /^Recompiled 1 client's Companies tables; their General and People tables left as they are; no saved answer was touched\.$/m.test(applied.out) &&
      (await Promise.all(["duplicate_of", "clay_id", "clay_run"].map((k) => column(kc, k)))).every(Boolean) &&
      (await column(kc, "company_outcome")).formula.includes(dupLine) && sameJson((await column(kc, "rule_match")).inputs, ruleMatch.inputs), applied.out);
  check("... the People and General tables byte for byte as they were: their table rows and notes, columns, rows, cells, input hashes and counters (the lag left in place)",
    (await untouched()) && (await column(kp, "reoon_validation")).run_if.endsWith(" ") && (await column(ki, generalKey)).description === OLDER,
    JSON.stringify({ general: [before.general, await tableState(ki)], people: [before.people, await tableState(kp)] }));
  check("... and every saved answer of the Companies table as it was", savedAnswers(after) === savedAnswers(before.companies), JSON.stringify([before.companies, after]));

  const again = run("--kinds=companies", "--apply");
  const dryAgain = run("--kinds=companies");
  check("a second run changes nothing: --apply recompiles nothing, the dry run finds the Companies table current, all three tables as the first run left them",
    again.code === 0 && /^Recompiled 0 clients' Companies tables; their General and People tables left as they are; no saved answer was touched\.$/m.test(again.out) &&
      dryAgain.code === 0 && /^Dry run: 0 clients' Companies tables would be recompiled \(1 already current\)/m.test(dryAgain.out) &&
      JSON.stringify(await tableState(kc)) === JSON.stringify(after) && (await untouched()), `${again.out}\n${dryAgain.out}`);
  const stillAll = run();
  check("... and a run of all three still stops on the People table: the lag stays in sight", stillAll.code === 2 && refusedLine(stillAll.out), stillAll.out);

  // Go 4 again for the street rule (option B): a Companies table given the column by an earlier run has it without the
  // street input and with the older description. --kinds=companies gives both back as one free step's change, refusing
  // nothing (the People table's lag still in its own line) and touching no saved answer.
  const dupNow = await column(kc, "duplicate_of");
  await pool.query(`UPDATE enrich_columns SET inputs = inputs - 'street', description = $2 WHERE table_id = $1 AND key = 'duplicate_of'`, [kc, OLDER]);
  const olderCompanies = await tableState(kc);
  const rerun = run("--kinds=companies");
  check("go 4 run again on a 'Duplicate of' compiled before the street rule (no street input, an older description): --kinds=companies lists it once among the " +
    "free steps' changes (its inputs and description), refuses nothing and writes nothing; the People table's lag in its own line",
    rerun.code === 0 && /^Dry run: 1 client's Companies tables would be recompiled \(0 already current\); no paid step changes in them, so no saved answer is paid for again\. Nothing written\.$/m.test(rerun.out) &&
      /^ {2}Free steps whose definition changes \(they run on every pass anyway\):$/m.test(rerun.out) && /^ {4}companies\.duplicate_of \(inputs, description\): 1 table$/m.test(rerun.out) &&
      /^ {2}People tables, not in --kinds \(left as they are\): 1 of 1 table would be refused: /m.test(rerun.out) &&
      JSON.stringify(await tableState(kc)) === JSON.stringify(olderCompanies) && (await untouched()), rerun.out);
  const rerunApply = run("--kinds=companies", "--apply");
  const streetBack = await column(kc, "duplicate_of");
  const afterStreet = await tableState(kc);
  check("... and --kinds=companies --apply gives it back the street input and the street rule's description: every saved answer of the Companies table as it was, " +
    "the People and General tables untouched",
    rerunApply.code === 0 && /^Recompiled 1 client's Companies tables; their General and People tables left as they are; no saved answer was touched\.$/m.test(rerunApply.out) &&
      streetBack?.inputs?.street === "{{office}}?.office?.street" && sameJson(streetBack?.inputs, dupNow?.inputs) && streetBack?.description === dupNow?.description &&
      savedAnswers(afterStreet) === savedAnswers(olderCompanies) && (await untouched()), rerunApply.out);

  const general = run("--kinds=inboxes", "--apply");
  check("--kinds=inboxes --apply writes the General table alone: its column's description as compiled, the People and Companies tables untouched",
    general.code === 0 && /^Recompiled 1 client's General tables; their Companies and People tables left as they are; no saved answer was touched\.$/m.test(general.out) &&
      (await column(ki, generalKey)).description !== OLDER && JSON.stringify(await tableState(kp)) === before.people && JSON.stringify(await tableState(kc)) === JSON.stringify(afterStreet),
    general.out);
}

async function partH() {
  const saved = await hGlobal();
  const tmp = mkdtempSync(join(tmpdir(), "pvtest-h-"));
  try {
    await addClient(H, { places: [IL("Springfield"), IL("Peoria")], terms: ["pvhexclude"] });
    resetClientChecks();
    await partH1();
    await partH3(await partH2(tmp));
    await partH4();
    await partH5();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    await hPutBack(saved);
  }
}

// ── Run ─────────────────────────────────────────────────────────────────────

const baseline = { leads: 0, push: 0 };
let spendBefore = null;

async function cleanup() {
  const tbl = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM aiark_people_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  // The Clay pull C1b made (migration 158), when this database has its table.
  if ((await one(`SELECT to_regclass('public.clay_runs') IS NOT NULL AS ok`)).ok) await pool.query(`DELETE FROM clay_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  // C8b's asks rows (migration 161), when this database has their table.
  if ((await one(`SELECT to_regclass('public.clay_company_asks') IS NOT NULL AS ok`)).ok) {
    await pool.query(`DELETE FROM clay_company_asks WHERE starts_with(client_tag, $1)`, [PREFIX]);
  }
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tbl]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tbl]);
  await pool.query(`DELETE FROM enrich_originals WHERE starts_with(variant, 'pvtest')`);
  await pool.query(`DELETE FROM email_validations WHERE email LIKE $1`, [`%.${HOST}`]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%.${HOST}`]);
  await pool.query(`DELETE FROM suppressed_emails WHERE reason = $1 OR email LIKE $2`, [SUPPRESS_REASON, `%.${HOST}`]);
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, $1)`, [PREFIX]);
  // C12's company records, marks and splits, and every client's search record (C7 records every client's searches)
  // (164: no foreign key, so by client tag), and the shared sites' stamp it wrote.
  for (const t of ["enrich_company_records", "enrich_company_duplicates", "enrich_company_splits", "enrich_search_ledger"]) {
    if ((await one(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`])).ok) await pool.query(`DELETE FROM ${t} WHERE starts_with(client_tag, $1)`, [PREFIX]);
  }
  if ((await one(`SELECT to_regclass('public.enrich_shared_sites') IS NOT NULL AS ok`)).ok) await pool.query(`DELETE FROM enrich_shared_sites WHERE domain LIKE $1`, [`%.${HOST}`]);
  // Only this suite writes a stamp marked "pvtest" (also one an interrupted run left behind).
  await pool.query(`DELETE FROM enrich_settings WHERE key = $1 AND value->>'test' = 'pvtest'`, [SHARED_SITES_STAMP_KEY]);
  // Part H's test heartbeat and the audit rows its scripts wrote for its client.
  await pool.query(`DELETE FROM enrich_worker_state WHERE id = $1`, [H_WORKER]);
  await pool.query(`DELETE FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE $1`, [`%${H}%`]);
  resetKeyListsCache();
  if (spendBefore) {
    await pool.query(`DELETE FROM enrich_spend_daily WHERE NOT ((day::text || kind) = ANY($1::text[]))`, [spendBefore.map((r) => `${r.day}${r.kind}`)]);
    for (const r of spendBefore) await pool.query(`UPDATE enrich_spend_daily SET used = $3 WHERE day::text = $1 AND kind = $2`, [r.day, r.kind, r.used]);
  }
}

/** C14 (C8): the Facebook steps as each client's Companies table holds them, compiled from the made-up originals. */
async function partC14() {
  section("C14. The Facebook steps (C8), compiled into the client's Companies table");
  const cols = await all(`SELECT key, kind, action, formula, inputs, config, run_if, clay_field_id, position FROM enrich_columns WHERE table_id = $1 ORDER BY position`, [tables[A].companies]);
  const keys = cols.map((c) => c.key);
  const at = keys.indexOf("general_email_write_to");
  const fb = cols.filter((c) => FACEBOOK_COLUMN_KEYS.includes(c.key));
  check("the six columns right after C#36, in their order, each behind facebook_emails and on the Facebook rows' condition",
    JSON.stringify(keys.slice(at + 1, at + 7)) === JSON.stringify(FACEBOOK_COLUMN_KEYS) && fb.every((c) => JSON.stringify(c.config?.flag) === '["facebook_emails"]') &&
      fb.every((c) => (c.run_if ?? "").includes(FACEBOOK_ELIGIBLE)),
    JSON.stringify(keys.slice(at, at + 8)));
  const paid = fb.filter((c) => c.config?.key_env);
  check("... the two AnyAPI steps keyed by ANYAPI_API_KEY, each with its own memory; the free three never cached",
    paid.map((c) => `${c.key}:${c.action}:${c.config.key_env}:${c.config.memory}:${c.config.memory_days}`).join() ===
      "facebook_search:anyapi_google_search:ANYAPI_API_KEY:facebook_search_v1:email,facebook_page_contact:anyapi_page_contact:ANYAPI_API_KEY:facebook_page_contact_v1:website" &&
      ["facebook_link", "facebook_page", "facebook_email"].every((k) => ACTIONS[fb.find((c) => c.key === k).action]?.cache === false),
    JSON.stringify(paid.map((c) => c.config)));
  const c36 = cols.find((c) => c.key === "general_email_write_to");
  const inst = cols.find((c) => c.key === "facebook_email_write_to");
  const swap = (v) => JSON.stringify(v).split("{{extract_urls_and_emails_from_text}}").join("{{facebook_email}}");
  check("C#36's instance: every input and object path as C#36's, reading facebook_email where C#36 reads C#34; its cells, its run condition with the Facebook rows'; no Clay field id",
    swap(c36.inputs) === JSON.stringify(inst.inputs) && JSON.stringify(c36.config.cells) === JSON.stringify(inst.config.cells) &&
      JSON.stringify(c36.config.object_paths) === JSON.stringify(inst.config.object_paths) && inst.config.mode === c36.config.mode &&
      inst.run_if === `(${c36.run_if.split("{{extract_urls_and_emails_from_text}}").join("{{facebook_email}}")}\n) && ${FACEBOOK_ELIGIBLE}` &&
      !JSON.stringify(inst).includes("extract_urls_and_emails_from_text") && inst.clay_field_id === null && Boolean(c36.clay_field_id),
    JSON.stringify({ c36: c36.inputs.items, inst: inst.inputs.items, run_if: inst.run_if }));
  const outcome = cols.find((c) => c.key === "company_outcome").formula.split("\n");
  const after = outcome.findIndex((l) => l.includes(`"General emails sent to checks"`));
  check("the Outcome: the four Facebook lines right after 'General emails sent to checks', each a word of COMPANY_OUTCOMES in its place",
    [FACEBOOK_OUTCOMES.sent, FACEBOOK_OUTCOMES.rejected, FACEBOOK_OUTCOMES.no_email, FACEBOOK_OUTCOMES.no_page].every((w, i) => outcome[after + 1 + i]?.includes(`"${w}"`)) &&
      COMPANY_OUTCOMES.indexOf(FACEBOOK_OUTCOMES.sent) === COMPANY_OUTCOMES.indexOf("General emails sent to checks") + 1 &&
      COMPANY_OUTCOMES.indexOf("No working website") === COMPANY_OUTCOMES.indexOf(FACEBOOK_OUTCOMES.no_page) + 1,
    outcome.slice(after, after + 6).join(" | "));
}

const t0 = Date.now();
try {
  const ready = await one(`SELECT to_regclass('public.enrich_contacts') IS NOT NULL AS ok`);
  if (!ready.ok) throw new Error("migration 125 is not in this database");
  const ready164 = await one(`SELECT to_regclass('public.enrich_company_duplicates') IS NOT NULL AS ok`);
  if (!ready164.ok) throw new Error("migration 164 is not in this database: apply supabase/migrations/164_company_records_search_ledger.sql first");
  await cleanup();
  spendBefore = await all(`SELECT day::text AS day, kind, used::text AS used FROM enrich_spend_daily ORDER BY day, kind`);
  Object.assign(baseline, { leads: (await one(`SELECT count(*)::int AS n FROM leads`)).n, push: (await one(`SELECT count(*)::int AS n FROM push_items`)).n });
  BASE_ROWS.push(...(await all(`SELECT key, value FROM enrich_settings`)));
  SA = settingsWith({ spend_caps: HIGH_CAPS });
  SQ = settingsWith({ spend_caps: HIGH_CAPS, people_pipeline: { enabled: true, tags: [P, Q], ai_searches: false } });
  SP = settingsWith({ spend_caps: HIGH_CAPS, people_pipeline: { enabled: true, tags: [P, Q], ai_searches: true } });
  const storedCp = BASE_ROWS.find((r) => r.key === "company_pipeline")?.value ?? {};
  SDUP = settingsWith({ spend_caps: HIGH_CAPS, company_pipeline: { ...storedCp, duplicates: { enabled: true, tags: [D, E] } } });
  SH = settingsWith({ spend_caps: HIGH_CAPS, company_pipeline: { ...storedCp, duplicates: { enabled: true, tags: [H] } } });
  for (const t of [A, B]) await addClient(t, { places: [IL("Springfield"), IL("Peoria")], terms: ["janitorial"] });
  for (const t of [P, Q]) await addClient(t, { places: [IL("Springfield")] });
  await addClient(D, { places: [IL("Springfield"), IL("Peoria")], terms: ["pvexcludeme"] });
  await addClient(E, { places: [{ state: "IL", country: "US" }] });
  resetClientChecks();
  resetCompanyActions();
  check("the made-up originals compile into each client's tables", Object.values(tables).every((x) => x.variant.startsWith("pvtest")) && (await one(`SELECT count(*)::int AS n FROM enrich_columns WHERE table_id = $1 AND inputs->>'prompt' LIKE $2`, [tables[A].companies, `%${FIXTURE_MARKER}%`])).n > 0);
  const c = await partC();
  await partC14();
  await partD(c);
  await partE();
  await partL();
  await partF();
  await partG();
  await partC12();
  await partC13();
  await partH();
  check("nothing tried to reach any other address", net.calls.refused === 0, `${net.calls.refused} refused`);
} catch (e) {
  count.failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const left = await one(
    `SELECT (SELECT count(*)::int FROM client_tags WHERE starts_with(tag, $1)) AS clients,
            (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, $1)) AS tables,
            (SELECT count(*)::int FROM enrich_originals WHERE starts_with(variant, 'pvtest')) AS originals,
            (SELECT count(*)::int FROM enrich_memory WHERE starts_with(client_tag, $1)) AS memory,
            (SELECT count(*)::int FROM leads WHERE email LIKE $2) AS leads,
            (SELECT count(*)::int FROM email_validations WHERE email LIKE $2) AS validations,
            (SELECT count(*)::int FROM aiark_people_runs WHERE starts_with(client_tag, $1)) AS people_runs,
            (SELECT count(*)::int FROM enrich_company_records WHERE starts_with(client_tag, $1)) AS company_records,
            (SELECT count(*)::int FROM enrich_company_duplicates WHERE starts_with(client_tag, $1)) AS company_marks,
            (SELECT count(*)::int FROM enrich_company_splits WHERE starts_with(client_tag, $1)) AS company_splits,
            (SELECT count(*)::int FROM enrich_search_ledger WHERE starts_with(client_tag, $1)) AS search_record,
            (SELECT count(*)::int FROM enrich_settings WHERE key = $3 AND value->>'test' = 'pvtest') AS sites_stamp,
            (SELECT count(*)::int FROM enrich_shared_sites WHERE domain LIKE $2) AS shared_sites,
            (SELECT count(*)::int FROM enrich_worker_state WHERE id = $4) AS heartbeat,
            (SELECT count(*)::int FROM audit_logs WHERE action = 'enrich_settings' AND details LIKE $5) AS audits,
            (SELECT count(*)::int FROM enrich_settings WHERE key = 'company_pipeline' AND value->'duplicates'->'tags' ? $6) AS switch_left_on`,
    [PREFIX, `%.${HOST}`, SHARED_SITES_STAMP_KEY, H_WORKER, `%${H}%`, H]
  );
  const spendBack = spendBefore ? JSON.stringify(await all(`SELECT day::text AS day, kind, used::text AS used FROM enrich_spend_daily ORDER BY day, kind`)) === JSON.stringify(spendBefore) : true;
  const clean = Object.values(left).every((n) => n === 0) && spendBack;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...left, spendBack })}`}`);
  console.log(`${count.passed} passed, ${count.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await pool.end();
  process.exit(count.failed || !clean ? 1 : 0);
}
