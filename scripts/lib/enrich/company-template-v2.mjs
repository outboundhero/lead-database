// The Companies template, version 2 (enrich_tables.template = 'companies_v2',
// "Companies (pipeline)"): the only Companies template a pull uses. It keeps
// phase 1's inputs, client-rule checks and database checks (T#1 to T#26 of
// company-template.mjs) and compiles every other step from the
// original Clay Companies table (C#n) in enrich_originals (2A.2). Its rows
// come from AI Ark pulls and, since migration 129, from Google Maps places
// sent to the client's inbound URL (maps-place.mjs), which arrive held.
//
// This public file holds keys, which original each column comes from, our own
// formulas, the changes and the REFS: no prompt and no list.
//
// Order of work (the engine follows the dependencies): the office and the
// client's rules (phase 1), the brand check C#16, the inclusion keyword
// filter C#69 (an extension column, compiled only when the originals hold it)
// and the Master Filter C#17, the duplicate check (ours, "Duplicate of", C6,
// migration 164: behind the company_duplicates switch; a duplicate makes no
// paid step, engine.mjs), the database check (held inbox, never contact, named
// people held: C#13 SAFE
// TO RUN), the website chain C#24 to C#29, the first general email (C#30's
// place: a held inbox, else AI Ark's email once Reoon approves it by G#40's
// rule), C#31 then C#32 (under the 3-month general email rule, C7, migration
// 164: the engine records each search against the company and, within the
// days, a row takes the recorded answer instead of searching again;
// search-ledger.mjs), C#34 and C#36 (each address its own row of the General
// table), the Facebook steps (ours, C8: behind the facebook_emails switch; for a
// row C#36 wrote no address for, the location's own Facebook page found and
// read through AnyAPI, and its email written to the General table by C#36
// compiled a second time: facebook-actions.mjs), then the people side
// (people_at_company; with the AI searches on, C#41,
// C#48, C#50, C#56 and their write-tos). C#41 and C#56 wait for a people run to
// settle their track with nobody found (an AI Ark people run, or Clay's run 2
// asking about the company role by role: people_at_company's sources), except
// at a company with no AI Ark id (a Google Maps place, a Clay company), where
// they run at once.

import { compileColumn, instanceMap, parseFrom, refMap } from "./compile-original.mjs";
import { ORIGINAL_KEYS } from "./original-keys.mjs";
import { INBOX_INPUT_KEYS } from "./inbox-template.mjs";
import { PEOPLE_INPUT_KEYS, PEOPLE_REFS, PEOPLE_WRITERS, PEOPLE_WRITTEN_KEYS, writtenKey } from "./people-template.mjs";
import { INBOX_REFS } from "./inbox-template.mjs";
import { PAGE_READ_COLUMNS } from "./page-read.mjs";
import { DUPLICATE_COLUMN, DUPLICATE_FLAG } from "./company-records.mjs";
import { FACEBOOK_FLAG } from "./facebook.mjs";

export const COMPANY_TEMPLATE_V2 = "companies_v2";
/** The same name as phase 1's table: a client with a companies_v1 table is refused until the owner decides (D24). */
export const COMPANY_TABLE_NAME_V2 = "Companies (pipeline)";
/** Row key of a company row, as phase 1 writes it (company-runs.mjs). */
export const companyRowKey = (aiarkId) => `aiark:${String(aiarkId).trim()}`;

/**
 * REFS: our overrides on ORIGINAL_KEYS.companies (position to key), where an
 * original's reference must read something else (2A.2).
 */
export const COMPANY_REFS = Object.freeze({
  1: "imported_companies", // our source object (C#1, CHANGE)
  2: "imported_jobs", // no such column: read as empty
  3: "apify_indeed_sources", // no such column: read as empty
  9: "client_tag", // the new input: the table's own tag
  13: "safe_to_run", // ours (D28)
  14: "exclusion_keywords_filter", // ours (D15, M2)
  15: "service_area_check", // ours
  21: "domain", // C#21 and C#22 read the source's domain first: AI Ark's domain
  22: "domain",
  23: "clearbit", // not used: reads empty
  30: "first_general_email", // C#30's place (D8)
  59: "use_address", // phase 1's office address
  66: "additional_category", // no such column: empty
});

/**
 * Keys an original may read that are no column of this template: they read as
 * empty, as when the Clay column did not run. The finder keys appear only in
 * the changes' find text (C#41, C#56).
 */
export const COMPANY_ABSENT_KEYS = Object.freeze([
  "imported_jobs", "apify_indeed_sources", "clearbit", "additional_category",
  "findymail_domain_search_operations", "anymail_operations", "findymail_domain_search_ceo", "anymail_ceo",
]);

/**
 * G#38, G#39 and G#40 compiled a second time onto the company row, to check
 * AI Ark's head-office email (D8): their own references (General table
 * positions) read these company keys.
 */
export const AIARK_EMAIL_INSTANCE_REFS = Object.freeze({
  13: "aiark_email", // the address
  5: "safe_to_run", // C#30, whose place this fills, was gated by C#13
  37: "exclusion_large_company_check", // the company row's own C#16
  38: "aiark_email_qualified",
  39: "aiark_email_reoon",
  40: "aiark_email_approved",
});

/** What is appended to G#39's run condition on the company row (D8). */
export const AIARK_EMAIL_REOON_APPEND = " && {{passes_filters}} && !{{held_usable}} && {{office}}?.hq === true";

/**
 * The input cells a pull writes for each company: phase 1's T#1 to T#16
 * (companyInputs() in company-template.mjs, unchanged), plus client_tag (C#9),
 * the table's own tag, written by the pull on every row, and two a LinkedIn
 * pull writes on its own rows (migration 128): hq_only ("true": the office
 * check judges the head office alone) and linkedin_run (the pull's id: the
 * client's exclusion check also reads that pull's LinkedIn keywords). Both are
 * absent on every other row, which is judged as before 128. A Find Companies
 * from LinkedIn (Clay) row (158) writes hq_only too, with its own two below.
 *
 * A Google Maps place from the client's inbound URL (migration 129) fills the
 * shared ones (company, website, domain, phone, industry, offices,
 * office_count, source, client_tag) and the Maps inputs below: six under the
 * originals' own keys (C#6, C#60, C#62, C#61, C#63 and C#68), so a compiled
 * original that reads one sees the place's value on a Maps row and nothing on
 * an AI Ark row (maps-place.mjs placeInputs), and since migration 139 the
 * chunk's location filter (location_filter, ours: stored, read by nothing yet),
 * then Google's cid (cid, ours: the row's key when Google sent no place id).
 * The intake counts a table ready for Maps places only when it has every one of
 * them (gmaps.ts findMapsTable), so an older table is compiled again first.
 */
export const COMPANY_MAPS_INPUT_KEYS = Object.freeze([
  "place_id", "actual_city", "actual_state", "call_city", "call_state", "call_category", "location_filter", "cid",
]);

/**
 * The two a Find Companies from LinkedIn (Clay) pull writes on its own rows
 * (migration 158, scripts/lib/clay/map.mjs), beside the shared ones and
 * hq_only: clay_id (Clay's id for the company: the row's key is clay: and it)
 * and clay_run (the pull's id: the client's exclusion check also reads that
 * pull's excluded keywords). A Find People from LinkedIn (Clay) pull writes
 * clay_run alone on the company rows it builds from its people's jobs (key
 * clay-co:, no hq_only: any of their places counts). Absent on every other row.
 */
export const COMPANY_CLAY_INPUT_KEYS = Object.freeze(["clay_id", "clay_run"]);

export const COMPANY_INPUT_KEYS_V2 = Object.freeze([
  "company", "aiark_id", "website", "domain", "linkedin", "phone", "aiark_email", "industry", "employees",
  "company_type", "description", "offices", "office_count", "aiark_updated", "pulled_before", "source", "client_tag",
  "hq_only", "linkedin_run",
  ...COMPANY_MAPS_INPUT_KEYS,
  ...COMPANY_CLAY_INPUT_KEYS,
]);

/** The switches the people side carries (2A.2). */
const PEOPLE = ["people_pipeline"];
const AI_SEARCH = ["people_pipeline", "ai_searches"];

// ── The Facebook steps (C8, behind the facebook_emails switch) ──────────────

/** The six Facebook columns, in order, right after C#36. */
export const FACEBOOK_COLUMN_KEYS = Object.freeze([
  "facebook_link", "facebook_search", "facebook_page", "facebook_page_contact", "facebook_email", "facebook_email_write_to",
]);
/** The key AnyAPI's two steps run with (anyapi.mjs; pipeline-actions.mjs OPTIONAL_KEYS). */
export const FACEBOOK_KEY_ENV = "ANYAPI_API_KEY";
/** The shared memory of the two AnyAPI steps: a search 90 days ("email"), a page's read a year ("website"). */
export const FACEBOOK_MEMORY = Object.freeze({
  search: Object.freeze({ memory: "facebook_search_v1", memory_days: "email" }),
  page: Object.freeze({ memory: "facebook_page_contact_v1", memory_days: "website" }),
});

/**
 * The rows the Facebook steps run on, on every one of the six: the company passes the client's rules (C#17), is safe
 * to run (C#13: not never contact, no named people held), holds no usable general inbox (T#25) and no first general
 * email (C#30's place), is not a duplicate (C6), has a city and a state, and C#36 wrote no address. Exactly the rows
 * whose outcome would otherwise be "No working website", "Searched before, nothing found" or "No general email
 * found". In strict mode a failed or waiting C#31, C#32, C#34 or C#36 makes these columns fail or wait with it.
 */
export const FACEBOOK_ELIGIBLE = [
  "{{passes_filters}} === true",
  "{{safe_to_run}} === true",
  "!{{held_usable}}",
  "!{{first_general_email}}",
  `!{{${DUPLICATE_COLUMN}}}?.row_id`,
  "!!{{use_city}}",
  "!!{{use_state}}",
  "!({{general_email_write_to}}?.written > 0)",
].join(" && ");

/** The page search's query, as the 12-16 test sent it: "<company> <city> <ST> facebook", single spaces. */
export const FACEBOOK_QUERY = `[{{company}}, {{use_city}}, {{use_state}}, "facebook"].map((x) => String(x ?? "").trim()).filter(Boolean).join(" ").replace(/\\s+/g, " ")`;

/**
 * The page search runs only for a row with a company name: with none, the query would be "<city> <ST> facebook", and
 * no result can name the company. The step itself sends nothing for a name no result could name either (a
 * placeholder, "N/A"; only legal words, "The Company LLC": facebook-actions.mjs).
 */
export const FACEBOOK_SEARCH_NAMED = `!!String({{company}} ?? "").trim()`;

/** C#36's references for its second compile: C#34's place read from facebook_email, every other one as C#36 reads it. */
export const FACEBOOK_WRITE_REFS = Object.freeze({ 34: "facebook_email" });

/**
 * The computed columns, in order. from: "C#n" (compiled from the original),
 * "G#n" (an instance of an inbox original, D8), "T#n" (phase 1's own column,
 * unchanged) or null (ours). Our own formulas are given in full.
 *
 * instance_refs (the Facebook write-to, C8): the original is compiled a second time with these references replacing
 * the template's own (C#36 reading facebook_email where it reads C#34).
 *
 * @type {ReadonlyArray<import("./compile-original.mjs").ColumnSpec & { formula?: string, note?: string, run_if?: string, inputs?: Record<string, string>, instance_refs?: Record<number, string> }>}
 */
export const COMPANY_COLUMNS_V2 = Object.freeze([
  {
    key: "imported_companies", from: "C#1", change: true, kind: "formula",
    formula: "({ name: {{company}}, linkedin_url: {{linkedin}}, domain: {{domain}}, location: {{use_address}}, industry: {{industry}}, description: {{description}} })",
    note: "The object the originals read from Clay's company source, built from AI Ark.",
  },
  { key: "office", from: "T#17", kind: "action", action: "client_office" },
  { key: "use_city", from: "T#18", kind: "formula", note: "C#7's place." },
  { key: "use_state", from: "T#19", kind: "formula", note: "C#8's place: a state code." },
  { key: "use_address", from: "T#20", kind: "formula", note: "C#59's place." },
  { key: "in_area", from: "T#21", kind: "formula" },
  { key: "rule_match", from: "T#22", kind: "action", action: "client_exclusions" },
  { key: "exclusion_keywords_filter", from: "C#14", change: true, kind: "formula", formula: "!{{rule_match}}", note: "The client's own exclusion terms in C#14's place (D15)." },
  { key: "service_area_check", from: "C#15", change: true, kind: "formula", formula: "{{in_area}} === true" },
  { key: "company_linkedin_url", from: "C#20", kind: "formula" },
  { key: "category", from: "C#64", kind: "formula" },
  { key: "sub_category", from: "C#65", kind: "formula" },
  { key: "exclusion_large_company_check", from: "C#16", kind: "formula" },
  {
    key: "inclusion_keywords_filter", from: "C#69", change: true, kind: "action", action: "client_inclusions", optional: true,
    data_type: "boolean", provider: "Client rules", run_if: null,
    inputs: { company: "{{company}}", industry: "{{industry}}", description: "{{description}}" },
    note: "The client's own inclusion terms (client_targeting.include_terms) in C#69's place, matched as its exclusion terms are; a client with none lets every company through. Never the template client's list: an inclusion list is each client's own. Master Filter (C#17) reads it. Compiled only when the originals hold C#69.",
  },
  { key: "master_filter", from: "C#17", kind: "formula" },
  { key: "passes_filters", from: "T#23", change: true, kind: "formula", formula: "{{master_filter}} === true" },
  {
    // Right after the client's rules, so it runs before every paid step (the engine's gate fails closed otherwise).
    // street: the chosen office's street (the street rule, option B). The office is already upstream (use_city and
    // use_state read it), so the order is unchanged; a failed office blocks the input, so the gate still fails closed.
    // domain: the input domain, which the key reads, and which joins a name's streets into one company when their rows
    // share it as a website of their own (the website refinement: no new input).
    key: DUPLICATE_COLUMN, from: null, kind: "action", action: "company_record", flag: [DUPLICATE_FLAG], run_if: null,
    inputs: {
      company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}", domain: "{{domain}}", passes: "{{passes_filters}}",
      street: "{{office}}?.office?.street",
    },
    note: "C6 (migration 164), behind the company_duplicates switch. Free and never cached: it looks the company up on every pass.",
  },
  { key: "held_email", from: "T#24", kind: "action", action: "held_general_email" },
  { key: "held_usable", from: "T#25", kind: "formula" },
  { key: "never_contact", from: "T#26", kind: "formula" },
  {
    key: "held_people", from: null, kind: "action", action: "held_people",
    run_if: "{{passes_filters}} && !{{never_contact}}",
    inputs: { company: "{{company}}", state: "{{use_state}}", country: "{{office}}?.office?.country" },
    note: "No switch: the database is always checked first (D11, D28).",
  },
  { key: "safe_to_run", from: "C#13", change: true, kind: "formula", formula: "!{{never_contact}} && !({{held_people}}?.count > 0)" },
  { key: "companys_website", from: "C#24", kind: "action", action: "ai_web", model_setting: "companys_website", tool: "web_search" },
  { key: "company_website_response", from: "C#25", kind: "formula" },
  { key: "use_website", from: "C#26", kind: "waterfall" },
  { key: "check_if_url_is_valid", from: "C#27", kind: "action", action: "check_url" },
  { key: "normalize_a_domain", from: "C#28", kind: "action", action: "normalize_url" },
  { key: "use_domain", from: "C#29", kind: "waterfall", note: "Text (the bare domain), not phase 1's { normalizedUrl } object." },
  { key: "aiark_email_qualified", from: "G#38", kind: "formula", note: "G#38 on {{aiark_email}} (AIARK_EMAIL_INSTANCE_REFS)." },
  { key: "aiark_email_reoon", from: "G#39", change: true, kind: "action", action: "reoon_verify", note: "G#39's run condition with AIARK_EMAIL_REOON_APPEND appended." },
  { key: "aiark_email_approved", from: "G#40", kind: "formula" },
  {
    key: "first_general_email", from: "C#30", change: true, kind: "formula",
    // Our own name, and no vendor's name in the description: the original's vendor is never called (2026-11-30).
    name: "First general email", original_label: "general email lookup",
    formula: "{{held_usable}} ? { emails: [{ email: {{held_email}}?.email }], source: \"database\" } : {{aiark_email_approved}} === true ? { emails: [{ email: {{aiark_email}} }], source: \"aiark\" } : undefined",
    note: "The email we already hold for the company, else AI Ark's email once Reoon approves it by G#40's rule. Shaped like the answer Clay gave here, so C#31, C#32 and C#34 read it verbatim (D8).",
  },
  { key: "email_extraction_claygent", from: "C#31", kind: "action", action: "ai_web", model_setting: "email_extraction_claygent", tool: "web_search" },
  { key: "email_extraction_claygent_2", from: "C#32", kind: "action", action: "ai_web", model_setting: "email_extraction_claygent_2", tool: "web_search" },
  { key: "extract_urls_and_emails_from_text", from: "C#34", change: true, kind: "action", action: "find_emails_in_text", note: "A named stand-in for Clay's tool (D38): emails only, each tagged with where it was found." },
  { key: "general_email_write_to", from: "C#36", kind: "action", action: "write_to_table", note: "Each address its own row of the General table, mapping verbatim, at most company_pipeline.inboxes_per_company." },
  // C8: cheapest first. Always in the template (switched off, a client off skips them), so a later switch never prunes
  // them with their cells.
  {
    key: "facebook_link", from: null, kind: "action", action: "facebook_link", flag: [FACEBOOK_FLAG],
    run_if: FACEBOOK_ELIGIBLE,
    inputs: { company: "{{company}}", website: "{{website}}", redirect: "{{check_if_url_is_valid}}?.url", domain: "{{use_domain}}", source: "{{source}}" },
  },
  {
    key: "facebook_search", from: null, kind: "action", action: "anyapi_google_search", flag: [FACEBOOK_FLAG], key_env: FACEBOOK_KEY_ENV,
    run_if: `${FACEBOOK_ELIGIBLE} && ${FACEBOOK_SEARCH_NAMED} && !{{facebook_link}}?.url`,
    inputs: { query: FACEBOOK_QUERY, memory_key: `(${FACEBOOK_QUERY}).toLowerCase()`, company: "{{company}}" },
    config: { ...FACEBOOK_MEMORY.search },
  },
  {
    // Rules 2 (the C8 fix): the row's phone and own site, which in a result's snippet tie it to the row.
    key: "facebook_page", from: null, kind: "action", action: "facebook_page_pick", flag: [FACEBOOK_FLAG],
    run_if: `${FACEBOOK_ELIGIBLE} && (!!{{facebook_link}}?.url || !!{{facebook_search}})`,
    inputs: {
      company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}", link: "{{facebook_link}}", search: "{{facebook_search}}",
      phone: "{{phone}}", website: "{{website}}", domain: "{{use_domain}}",
    },
  },
  {
    key: "facebook_page_contact", from: null, kind: "action", action: "anyapi_page_contact", flag: [FACEBOOK_FLAG], key_env: FACEBOOK_KEY_ENV,
    run_if: `${FACEBOOK_ELIGIBLE} && !!{{facebook_page}}?.url`,
    inputs: { page: "{{facebook_page}}?.url", memory_key: "{{facebook_page}}?.page_key" },
    config: { ...FACEBOOK_MEMORY.page },
  },
  {
    // Rules 2 (the C8 fix): the chosen office's street (C6 reads it too), the row's website and domain, its source, and
    // whether its office is the head office (an AI Ark branch row's phone and website are the head office's).
    key: "facebook_email", from: null, kind: "action", action: "facebook_email_check", flag: [FACEBOOK_FLAG],
    run_if: `${FACEBOOK_ELIGIBLE} && (!!{{facebook_page_contact}} || (!!{{facebook_page}} && !{{facebook_page}}?.url))`,
    inputs: {
      company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}", phone: "{{phone}}", page: "{{facebook_page}}", contact: "{{facebook_page_contact}}",
      street: "{{office}}?.office?.street", website: "{{website}}", domain: "{{use_domain}}", source: "{{source}}", hq: "{{office}}?.hq",
    },
  },
  {
    key: "facebook_email_write_to", from: "C#36", kind: "action", action: "write_to_table", flag: [FACEBOOK_FLAG], name: "Facebook email to General",
    instance_refs: FACEBOOK_WRITE_REFS,
  },
  {
    key: "people_at_company", from: null, kind: "action", action: "people_at_company", flag: PEOPLE,
    run_if: "{{passes_filters}} && !{{never_contact}}",
    inputs: { held: "{{held_people}}?.count ?? 0" },
    note: "Never cached. Value in pipeline-actions.mjs (PeopleAtCompany).",
  },
  { key: "company_decision_maker_facilities_1_claygent", from: "C#41", change: true, kind: "action", action: "ai_web", model_setting: "company_decision_maker_facilities_1_claygent", tool: "web_search", flag: AI_SEARCH, note: "Run condition: the finder clauses replaced by the operations track settled with nobody found, with a live website (D10)." },
  { key: "person_2_name_check", from: "C#42", kind: "formula", flag: PEOPLE },
  { key: "person_2_facilities_1_write_to", from: "C#43", kind: "action", action: "write_to_table", flag: PEOPLE },
  { key: "company_decision_maker_facilities_2_claygent", from: "C#48", kind: "action", action: "ai_web", model_setting: "company_decision_maker_facilities_2_claygent", tool: "web_search", flag: AI_SEARCH },
  { key: "person_3_name_check", from: "C#49", kind: "formula", flag: PEOPLE },
  { key: "company_decision_maker_location_company_check", from: "C#50", kind: "action", action: "ai_web", model_setting: "company_decision_maker_location_company_check", tool: "web_search", flag: [...AI_SEARCH, "linkedin_profile_reads"] },
  { key: "person_3_facilities_2_write_to", from: "C#51", kind: "action", action: "write_to_table", flag: PEOPLE },
  { key: "company_decision_maker_ceo_claygent", from: "C#56", change: true, kind: "action", action: "ai_web", model_setting: "company_decision_maker_ceo_claygent", tool: "web_search", flag: AI_SEARCH, note: "Run condition: the finder clauses replaced by the CEO track settled with nobody found (D10)." },
  { key: "person_1_name_check", from: "C#57", kind: "formula", flag: PEOPLE },
  { key: "person_1_ceo_write_to", from: "C#58", kind: "action", action: "write_to_table", flag: PEOPLE },
  { key: "company_outcome", from: null, kind: "formula" },
  {
    key: "fit_score", from: null, kind: "action", action: "fit_lookup", provider: "Fit score (shared)",
    inputs: { domain: "{{use_domain}}", company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}" },
    config: { show: "score" },
    note: "The shared fit score of this company (company_fit, one per company for every client), by its domain, else its name, city and state. Free and never cached: a score given later shows the next time the row is worked. Empty while the company is not scored.",
  },
  {
    key: "home_office", from: null, kind: "action", action: "fit_lookup", provider: "Fit score (shared)",
    inputs: { domain: "{{use_domain}}", company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}" },
    config: { show: "home_office" },
    note: "The home-office flag beside the shared fit score (fit_lookup). Empty while the company is not scored.",
  },
]);

/**
 * The finder clauses of C#41 and C#56's run conditions, as they read once
 * compiled (built from our keys, so no text of the originals is held here).
 */
const operationsFinders = (fm, am) =>
  `!{{${fm}}}?.contacts?.[0]?.email && {{${fm}}} && !{{${am}}}?.result?.email && ({{${am}}} || !{{${am}}})`;
const ceoFinders = (fm, am) =>
  `((!{{${fm}}}?.contacts?.[0]?.email && {{${fm}}}) || !{{${fm}}}) && !{{${am}}}?.result?.email && ({{${am}}} || !{{${am}}})`;

/**
 * The run-condition changes of D10, as exact replacements in the compiled
 * run_if (after the ids are rewritten to keys). `find` is the originals'
 * finder clauses; the compiler refuses unless it occurs exactly once.
 */
export const COMPANY_RUN_IF_CHANGES = Object.freeze({
  company_decision_maker_facilities_1_claygent: {
    in: "run_if",
    find: operationsFinders(ORIGINAL_KEYS.companies[37], ORIGINAL_KEYS.companies[39]),
    replace: "({{people_at_company}}?.tracks?.operations?.settled === true || !{{aiark_id}}) && !{{people_at_company}}?.tracks?.operations?.found && {{use_domain}} && {{check_if_url_is_valid}}?.valid",
    why: "The role finders are not built (D9): AI Ark's people per track take their place, and C#41 stays the fallback of its own track. A company with no AI Ark id (a Google Maps place) is never looked at by a people run, so there C#41 runs at once (2026-12-01). C#37 ran only with Use Domain and a live URL, so those two gates stay.",
  },
  company_decision_maker_ceo_claygent: {
    in: "run_if",
    find: ceoFinders(ORIGINAL_KEYS.companies[52], ORIGINAL_KEYS.companies[54]),
    replace: "({{people_at_company}}?.tracks?.ceo?.settled === true || !{{aiark_id}}) && !{{people_at_company}}?.tracks?.ceo?.found",
    why: "The role finders are not built (D9): AI Ark's people per track take their place, and C#56 stays the fallback of its own track. A company with no AI Ark id (a Google Maps place) is never looked at by a people run, so there C#56 runs at once (2026-12-01). No website term: in Clay C#56 also ran when the CEO finder did not run.",
  },
});

/**
 * A duplicate's outcome (C6, migration 164): another row of the client is the company's own row. It comes after the
 * client's rules, so a duplicate that doesn't pass them keeps its own reason (the review's nit 5); the engine's gate
 * reads the "Duplicate of" cell itself, not this line.
 */
export const DUPLICATE_ROW_OUTCOME = "Duplicate of another row";

/**
 * C7 (migration 164, search-ledger.mjs): the company's general email was searched within the days
 * (company_pipeline.general_search_days) with nothing found, so it was not searched again. The line reads the last
 * email search: C#32's taken answer (reused_search) when C#32 has a value, else C#31's. It comes after "No working
 * website", so a row with no working website keeps that outcome; a taken answer that found an address still reaches
 * "General emails sent to checks".
 */
export const SEARCHED_BEFORE_OUTCOME = "Searched before, nothing found";

/**
 * C8: the Facebook steps' four outcomes, right after "General emails sent to checks" (so a row whose own page gave an
 * address says so rather than "No working website"). They apply only when the steps ran: a row switched off, skipped
 * for the key or not eligible keeps its outcome.
 */
export const FACEBOOK_OUTCOMES = Object.freeze({
  sent: "Facebook email sent to checks",
  rejected: "Facebook page not this location's",
  no_email: "No email on its Facebook page",
  no_page: "No Facebook page found",
});

/** The company's own result (ours), the first that applies. The projection adds what its inboxes and people found. */
export const COMPANY_OUTCOMES = Object.freeze([
  "Outside the client's area",
  "Excluded by the client's rules",
  "A large company (brand list)",
  "No inclusion keyword matched",
  "Stopped by the client's filters",
  "On the never-contact list",
  DUPLICATE_ROW_OUTCOME,
  "General inbox already in the database",
  "People already in the database",
  "General emails sent to checks",
  FACEBOOK_OUTCOMES.sent,
  FACEBOOK_OUTCOMES.rejected,
  FACEBOOK_OUTCOMES.no_email,
  FACEBOOK_OUTCOMES.no_page,
  "No working website",
  SEARCHED_BEFORE_OUTCOME,
  "No general email found",
]);

// The Master Filter (C#17) also reads the inclusion keyword list (C#69, when
// the originals hold it) and clauses of its own: a company it stopped for any of
// those used to fall through to "No general email found", since no email step
// runs without passes_filters. The inclusion line is left out where C#69 is not
// compiled (companyColumnsV2), so the formula never reads a missing column.
const INCLUSION_OUTCOME_LINE = `: {{inclusion_keywords_filter}} === false ? "No inclusion keyword matched"`;
const COMPANY_OUTCOME_LINES = Object.freeze([
  `!{{in_area}} ? "Outside the client's area"`,
  `: {{rule_match}} ? "Excluded by the client's rules"`,
  `: {{exclusion_large_company_check}} === false ? "A large company (brand list)"`,
  INCLUSION_OUTCOME_LINE,
  `: {{passes_filters}} === false ? "Stopped by the client's filters"`,
  `: {{never_contact}} ? "On the never-contact list"`,
  `: {{${DUPLICATE_COLUMN}}}?.row_id ? "${DUPLICATE_ROW_OUTCOME}"`,
  `: {{held_usable}} ? "General inbox already in the database"`,
  `: {{held_people}}?.count > 0 ? "People already in the database"`,
  `: {{general_email_write_to}}?.written > 0 ? "General emails sent to checks"`,
  `: {{facebook_email_write_to}}?.written > 0 ? "${FACEBOOK_OUTCOMES.sent}"`,
  `: {{facebook_email}}?.verdict === "rejected" ? "${FACEBOOK_OUTCOMES.rejected}"`,
  `: {{facebook_email}}?.verdict === "no_email" ? "${FACEBOOK_OUTCOMES.no_email}"`,
  `: {{facebook_email}}?.verdict === "no_page" ? "${FACEBOOK_OUTCOMES.no_page}"`,
  `: (!{{use_website}} || /^n\\/?a\\.?$/i.test(String({{use_website}}))) ? "No working website"`,
  `: ({{email_extraction_claygent_2}} ? {{email_extraction_claygent_2}}?.reused_search : {{email_extraction_claygent}}?.reused_search)?.found === false ? "${SEARCHED_BEFORE_OUTCOME}"`,
  `: "No general email found"`,
]);

/**
 * The Outcome formula; inclusion: whether the table compiles the inclusion
 * keyword list (C#69).
 * @param {{ inclusion?: boolean }} [opts]
 */
export function companyOutcomeFormula({ inclusion = true } = {}) {
  return COMPANY_OUTCOME_LINES.filter((l) => inclusion || l !== INCLUSION_OUTCOME_LINE).join("\n");
}

export const COMPANY_OUTCOME_FORMULA = companyOutcomeFormula();

/**
 * What enrich_companies.outcome shows: a listed company's, by what it has
 * (relist(), project-contacts.mjs); an unlisted one's own company_outcome,
 * or one of the projection's own words.
 */
export const LISTED_OUTCOMES_V2 = Object.freeze([
  "General and people emails",
  "Has a general email",
  "Has people emails",
  "Already in the database",
]);


// ── Phase 1's own columns, kept as they were (T#1 to T#26) ──────────────────
// Moved here from company-template.mjs, whose v1 columns and prompts are gone.
// The inputs a pull writes (companyInputs() in company-template.mjs fills them),
// the office and the client's rules, and the database checks. Each input names
// who writes it (provider): AI Ark pulls, Google Maps places from the client's
// inbound URL (maps-place.mjs), or both.

const AI_ARK = "AI Ark";
const MAPS = "Google Maps";
const BOTH = "AI Ark or Google Maps";
const CLAY = "Clay";

/** @type {Record<string, Record<string, any>>} */
const PHASE1 = {
  company: { name: "Company", kind: "input", provider: BOTH, description: "The company's name on AI Ark, or the place's name on Google Maps." },
  aiark_id: { name: "AI Ark id", kind: "input", provider: AI_ARK, description: "AI Ark's id for the company. No pull buys a company whose id is already held." },
  website: { name: "Website", kind: "input", provider: BOTH, data_type: "url", description: "AI Ark's website for the company, or the place's website on Google Maps." },
  domain: {
    name: "Domain", kind: "input", provider: BOTH, data_type: "url",
    description: "The bare domain of AI Ark's domain, or of its website. On a Google Maps row, of the place's domain, or of its website.",
  },
  linkedin: { name: "LinkedIn", kind: "input", provider: AI_ARK, data_type: "url" },
  phone: { name: "Phone", kind: "input", provider: BOTH },
  aiark_email: { name: "Email (AI Ark)", kind: "input", provider: AI_ARK, description: "The company email AI Ark lists. Reoon checks it by G#40's rule, only for the head office (D8)." },
  industry: {
    name: "Industry", kind: "input", provider: BOTH,
    description: "AI Ark's industry, or the place's category on Google Maps. C#64 (Category) reads it.",
  },
  employees: { name: "Employees", kind: "input", provider: AI_ARK, description: "AI Ark's headcount figure and band." },
  company_type: { name: "Company type", kind: "input", provider: AI_ARK, hidden: true },
  description: { name: "Description", kind: "input", provider: AI_ARK, hidden: true },
  offices: {
    name: "Offices", kind: "input", provider: BOTH, hidden: true,
    description: "The head office first, then the other offices AI Ark lists, at most 25, as AI Ark writes them. On a Google Maps row, the place itself, as the head office.",
  },
  office_count: { name: "Offices listed", kind: "input", provider: BOTH, hidden: true },
  aiark_updated: { name: "AI Ark updated", kind: "input", provider: AI_ARK, hidden: true, description: "When AI Ark last refreshed the record." },
  // Shown as "Paid for again" since 2026-12-12: the People table's pulled_before means the opposite (reused free). Key and cells as before.
  pulled_before: {
    name: "Paid for again", kind: "input", provider: AI_ARK,
    description: "Filled when AI Ark returned a company an earlier pull had already bought (past its exclusion lists). It was paid for again and is written once.",
  },
  source: {
    name: "Source", kind: "input", provider: BOTH,
    description: "AI Ark pull: bought by the pull. Copied from an earlier pull: bought for any client before, inside this client's places, and copied for free. LinkedIn companies (AI Ark): bought or copied by a LinkedIn pull. LinkedIn people (AI Ark): the company of a person a LinkedIn people run bought. Google Maps: a place the GMaps Scraper app sent to the client's inbound URL. Find Companies from LinkedIn (Clay): a company Clay's search returned. Find People from LinkedIn (Clay): their company: a company a Clay people pull built from a person's job, when the client had no row with its domain.",
  },
  client_tag: { name: "Client tag", kind: "input", provider: BOTH, description: "The table's own client tag, written on every row by the pull or the inbound URL (C#9)." },
  hq_only: {
    name: "Head office only", kind: "input", provider: AI_ARK, hidden: true,
    description: "\"true\" on a LinkedIn pull's rows: only the head office counts for the client's area. Cleared when an AI Ark pull takes the company too, so any office in the area counts again. \"true\" on a Clay row too: Clay was asked for the head office.",
  },
  linkedin_run: {
    name: "LinkedIn pull", kind: "input", provider: AI_ARK, hidden: true,
    description: "The LinkedIn pull that wrote the row: its excluded keywords (the standard ones and the client's own, all of them, sent to AI Ark or not) are checked with the client's exclusion terms. Cleared with Head office only.",
  },
  clay_id: {
    name: "Clay id", kind: "input", provider: CLAY, hidden: true,
    description: "The company's id in Clay's search, on a row Find Companies from LinkedIn (Clay) wrote. The row's key is clay: and this id, so each Clay company is stored once per client.",
  },
  clay_run: {
    name: "Clay pull", kind: "input", provider: CLAY, hidden: true,
    description: "The Clay pull that wrote the row (Find Companies from LinkedIn (Clay), or Find People from LinkedIn (Clay) for a company it built from a person's job): its excluded keywords (the standard ones, the built-in competitors list and the client's own, all of them, in Clay's query or not) are checked with the client's exclusion terms.",
  },
  place_id: {
    name: "Place id", kind: "input", provider: MAPS,
    description: "Google's id for the place, on a Google Maps row (C#6). The row's key is maps: and this id, so each place is stored once per client. A place Google sent without one is keyed by its cid instead.",
  },
  cid: {
    name: "Maps cid", kind: "input", provider: MAPS, hidden: true,
    description: "Google's other id for the place (its cid, digits only), on a Google Maps row. When Google sent no place id, the row's key is maps:cid: and this number, so the place is still stored once per client. A Google Maps ad has none and is skipped.",
  },
  actual_city: { name: "Actual city", kind: "input", provider: MAPS, hidden: true, description: "The place's own city on Google Maps (C#60)." },
  actual_state: {
    name: "Actual state", kind: "input", provider: MAPS, hidden: true,
    description: "The place's own state on Google Maps (C#62), as the Maps provider writes it: usually the full name, not a code.",
  },
  call_city: { name: "Searched city", kind: "input", provider: MAPS, hidden: true, description: "The city the scrape searched, from the scraper app's chunk (C#61)." },
  call_state: { name: "Searched state", kind: "input", provider: MAPS, hidden: true, description: "The state the scrape searched, from the scraper app's chunk (C#63)." },
  call_category: { name: "Searched category", kind: "input", provider: MAPS, hidden: true, description: "The category the scrape searched, from the scraper app's chunk (C#68)." },
  location_filter: {
    name: "Location filter", kind: "input", provider: MAPS, hidden: true, data_type: "json",
    description: "The location filter the scraper app sent with the chunk (extra.location_filter, version 1), cleaned, as compact JSON: what the scrape was limited to (countries, places, zips, a radius, text). Stored only: it filters nothing yet (migration 139).",
  },
  office: {
    name: "Office in the client's area", kind: "action", action: "client_office", data_type: "json", provider: "Client rules",
    inputs: { offices: "{{offices}}", hq_only: "{{hq_only}}", place_id: "{{place_id}}", cid: "{{cid}}", clay_id: "{{clay_id}}", clay_run: "{{clay_run}}" },
    description: "Checks every office against the client's places and excluded places, exactly as the send gate would place a lead there. The head office when it is inside, else the first office inside. Outside: no office is. Can't tell: AI Ark gave no state the lead database could place. On a LinkedIn pull's row only the head office counts: Outside (head office) when it is not inside. On a Google Maps row (its place id or cid is set) the place itself is the one office. On a Clay row (its Clay id is set) the head office Clay gave is the one office, judged alone; on a company a Find People from LinkedIn (Clay) pull built from a person's job, the places Clay gave for the person, any of them counting.",
  },
  use_city: { name: "City", kind: "formula", formula: "{{office}}?.office?.city", description: "The office's city (in C#7's place)." },
  use_state: { name: "State", kind: "formula", formula: "{{office}}?.office?.state", description: "The office's state, as a code (in C#8's place)." },
  use_address: {
    name: "Address", kind: "formula", hidden: true,
    formula: `[{{office}}?.office?.street, {{office}}?.office?.city, [{{office}}?.office?.state, {{office}}?.office?.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ") || undefined`,
    description: "The office's address (in C#59's place).",
  },
  in_area: { name: "Inside the client's area", kind: "formula", data_type: "boolean", formula: "{{office}}?.inside === true" },
  rule_match: {
    name: "Client exclusions", kind: "action", action: "client_exclusions", provider: "Client rules",
    inputs: { company: "{{company}}", industry: "{{industry}}", description: "{{description}}", linkedin_run: "{{linkedin_run}}", clay_run: "{{clay_run}}" },
    description: "The client's exclusion terms: in the company name or industry as the send gate matches them (a term of 5 characters or fewer as a whole word, a longer one anywhere), and as whole words in the description. On a LinkedIn pull's row, the pull's excluded keywords too, as whole words in the name, industry and description, as AI Ark matches them. On a Clay row, its Clay pull's excluded keywords the same way, as Clay's search matches them.",
  },
  passes_filters: {
    name: "Passes the client's rules", kind: "formula", data_type: "boolean", formula: "{{master_filter}} === true",
    description: "Phase 1's key, now reading C#17's Master Filter: the client's places, C#16's brand list and the client's exclusions.",
  },
  held_email: {
    name: "General inbox in the database", kind: "action", action: "held_general_email", data_type: "json", provider: "Lead database",
    inputs: { domain: "{{domain}}", company: "{{company}}", city: "{{use_city}}", state: "{{use_state}}", country: "{{office}}?.office?.country" },
    run_if: "{{passes_filters}}",
    description: "Looks for this company's general inbox in the lead database, its copy of Email Bison and the never-contact list: 14 role addresses at its domain (info@, office@ ...), then general-inbox leads at the same company in the same city and state. Never contact stops the company. A bounced address is searched past, and never used. When neither finds a usable or never-contact address, a general inbox another row (any client's) at the same website in the same city and state found is used if it is a lead, or searched past if it bounced; one on the never-contact list is not counted there (its General row's own check stops it), nor the address this row found itself. Never for a shared, free-mail or directory website, and only once migration 171's index is built.",
  },
  held_usable: {
    name: "Usable inbox held", kind: "formula", data_type: "boolean",
    formula: "Boolean({{held_email}}?.email) && !{{held_email}}?.bounced && !{{held_email}}?.never_contact",
  },
  never_contact: { name: "Never contact", kind: "formula", data_type: "boolean", formula: "{{held_email}}?.never_contact === true" },
};

/** Names and descriptions of our own columns (from: null). */
const OURS = {
  [DUPLICATE_COLUMN]: {
    name: "Duplicate of", data_type: "json", provider: "Company records",
    description:
      "Another row of this client with the same name, city and state at the same street, or at streets whose rows share a website of their own (rows at streets with different websites, or none, are different companies; a row with no street goes with the name's only company there, and with two or more companies the rows with no street are a company of their own; with no name, the same website, city and state; with no city or state, the same name and the same website) is the company's own row: this row reads \"Duplicate of row N\" and makes no paid step, and an answer it already has is kept. The first row worked that passes the client's rules is the company's own row; a row that passes takes over from one deleted or stopped with an error, and the rows marked under a company are worked again when its own row stops passing or changes. A reviewer can split a company (\"not the same company\"). Switched off: company_duplicates while the client is not on the duplicate check. Nothing is deleted.",
  },
  held_people: { name: "People held in the database", data_type: "json", provider: "Lead database" },
  facebook_link: {
    name: "Facebook link", data_type: "json", provider: "Free",
    description:
      "C8, behind the facebook_emails switch. A Facebook page the row already points at, free: its website on record (a Google Maps listing's), the page its website redirects to (the website check), or a link the email searches' page read found on the company's own site (only when the site is the business's own and the link names the company, or is its only one). Empty, with what was looked at, when there is none.",
  },
  facebook_search: {
    name: "Facebook page search", data_type: "json", provider: "AnyAPI",
    description:
      "C8. Only with no free link and a usable company name (never for no name, a placeholder such as \"N/A\", or a name with no word of its own: only legal or generic words, such as \"The Company LLC\" or \"The Repair Center\": nothing is sent), and only while the client's page searches are on (Facebook emails' own search switch, off unless switched on: free links first; off, nothing is sent or reused, the step reads \"No free Facebook link\" and the row keeps its own outcome): AnyAPI's google.search for \"<company> <city> <ST> facebook\", at most $0.0009 a call, the first 10 results kept. Needs ANYAPI_API_KEY (without it, skipped and read as empty), and one of the day's AnyAPI calls (none while the cap is 0: it waits). Remembered 90 days for every row and client with the same name, city and state.",
  },
  facebook_page: {
    name: "Facebook page", data_type: "json", provider: "Free",
    description:
      "C8, rules 2. The page to read: the free link, else the best search result that is a Facebook page (posts and videos skipped) whose title, its place label cut (\"| Springfield IL\"), names the company strictly: every word of its own, abbreviations read out and plurals folded, never inside another word (\"music\" is not in \"Musician\"); a name with one word of its own beside its place may have no word added (\"Zqxfb Group\" is not \"Zqxfb Language Institute\"); its trade word too, when it has one (\"Johnson Roofing\" is not \"Johnson Plumbing\"); or, when the snippet holds the row's phone or own site, most of its words. And the city followed by its state in the title or the snippet, Google's \"Missing:\" note cut (\"Springfield, IL\", never \"Springfield Ave\", \"West Springfield\" or another state's), or for an exact name a part of the title that is the city alone. Exact names first, then the search's order. No page, with why, when no result passes.",
  },
  facebook_page_contact: {
    name: "Facebook page contact", data_type: "json", provider: "AnyAPI",
    description:
      "C8. That one page's contact details from AnyAPI's facebook.page_contact, at most $0.0012 a call (email, phone, website, address, category). Facebook's \"no such page\" and AnyAPI's refusal of a link cost nothing and are kept too. Remembered a year per page, for every row and client.",
  },
  facebook_email: {
    name: "Facebook email check", data_type: "json", provider: "Free",
    description:
      "C8, rules 2. The location check, in order: a page whose address is in another state or country is rejected; a page at the location's own street in its town (its name sharing a word of the company's own, showing the company's own site, or the row a provider's listing), or with the location's own phone (a local number of the row's state, never a head office's on an AI Ark branch row, a toll-free one or a person-built row's), is accepted; a page whose name does not name the company is rejected (a searched page strictly, as the Facebook page step reads names; a site-linked page by most of its words and its trade word); a searched page showing another business's website, or at another street in the row's town, is rejected; an address must be in the row's city (or, naming no other town, at its street or within a block of it); a page with no address needs a local phone of the row's state, a searched one the location's own area code, and an AI Ark branch row, a brand's location page or a pick placed by its title's city alone needs the page's own address. Then an address another business or location already holds (a lead, a general email, finished or still in the General checks) is rejected unless the holder is at the same street in the town, or names the company in the same place. Else the address, for the General table, found in facebook.",
  },
  people_at_company: { name: "People at the company", data_type: "json", provider: "AI Ark" },
  company_outcome: { name: "Outcome", data_type: "text", formula: COMPANY_OUTCOME_FORMULA, description: "The company's own result. The Companies tab shows what its inboxes and people found when it is listed." },
  fit_score: { name: "Fit score", data_type: "number", provider: "OpenAI" },
  home_office: { name: "Home office", data_type: "boolean", provider: "OpenAI" },
};

/** The cell a write-to fills in its target template: an input as itself, a D30 People column as written_<key>. */
export function writeToCell(kind, key) {
  if (kind === "inboxes") return INBOX_INPUT_KEYS.includes(key) ? key : null;
  if (kind === "people") {
    if (PEOPLE_INPUT_KEYS.includes(key)) return key;
    if (PEOPLE_WRITTEN_KEYS.includes(key)) return writtenKey(key);
  }
  return null;
}

/**
 * The Companies template's enrich_columns rows, compiled from a variant's
 * originals: COMPANY_INPUT_KEYS_V2 as inputs (phase 1's definitions plus
 * client_tag and the Maps inputs, each with the provider its definition
 * names), then COMPANY_COLUMNS_V2: phase 1's T# columns as phase 1
 * defines them, the C# columns through compileColumn() with COMPANY_REFS and
 * the COMPANY_RUN_IF_CHANGES, the G#38 to G#40 instances with
 * AIARK_EMAIL_INSTANCE_REFS, and our own formulas as written here.
 *
 * @param {import("./compile-original.mjs").Originals} originals
 * @returns {Array<Record<string, any>>}
 */
export function companyColumnsV2(originals) {
  const own = refMap(originals, "companies", COMPANY_REFS);
  const targets = { inboxes: refMap(originals, "inboxes", INBOX_REFS), people: refMap(originals, "people", PEOPLE_REFS) };
  const instance = instanceMap(originals, "inboxes", AIARK_EMAIL_INSTANCE_REFS);
  // Whether the inclusion keyword list (C#69, optional) is compiled: the Outcome reads it only then.
  const inclusionAt = parseFrom(COMPANY_COLUMNS_V2.find((s) => s.key === "inclusion_keywords_filter")?.from);
  const hasInclusion = Boolean(inclusionAt && originals.has(`${inclusionAt.kind}:${inclusionAt.position}`));
  const rows = [];
  for (const key of COMPANY_INPUT_KEYS_V2) {
    const p = PHASE1[key];
    if (!p?.provider) throw new Error(`The input ${key} names no provider`);
    rows.push(compileColumn({ key, kind: "input", name: p.name, data_type: p.data_type ?? "text", description: p.description, hidden: p.hidden, provider: p.provider }, originals, { own }));
  }
  for (const spec of COMPANY_COLUMNS_V2) {
    // An extension column (C#69) only when the variant holds its original: the 11-14 layout and every exact-layout
    // variant don't, and their C#17 does not read it.
    const at = parseFrom(spec.from);
    if (spec.optional && at && !originals.has(`${at.kind}:${at.position}`)) continue;
    if (spec.instance_refs) {
      // C8: C#36 compiled a second time, its mapping, object paths and inboxes cap its own, every reference it makes
      // read as C#36 reads it but C#34's, which reads facebook_email; its own run condition kept, and the Facebook
      // rows' condition with it. No Clay field id: no table holds two columns with one.
      const mapped = refMap(originals, "companies", { ...COMPANY_REFS, ...spec.instance_refs });
      const why = "The Facebook rows' condition (C8) added to its own.";
      const row = compileColumn({ ...spec, changes: [{ in: "run_if", and: FACEBOOK_ELIGIBLE, why }] }, originals, { own: mapped, targets, cellFor: writeToCell });
      const description =
        `C8: ${spec.from}'s write to the General table compiled a second time, its mapping as C#36's, reading facebook_email where C#36 reads C#34. ${why} ` +
        "Writes the address the Facebook steps accepted as its own General row (found in facebook), checked there like every general address.";
      rows.push({ ...row, clay_field_id: null, description });
      continue;
    }
    if (String(spec.from ?? "").startsWith("T#")) {
      const p = PHASE1[spec.key];
      if (!p) throw new Error(`No phase 1 column ${spec.key}`);
      const merged = { ...p, ...spec, from: null, name: p.name, change: false };
      rows.push(compileColumn(merged, originals, { own }));
      continue;
    }
    if (!spec.from) {
      const o = OURS[spec.key] ?? {};
      const formula = spec.key === "company_outcome" ? companyOutcomeFormula({ inclusion: hasInclusion }) : spec.formula ?? o.formula;
      rows.push(compileColumn({ ...spec, name: o.name ?? spec.key, data_type: o.data_type, provider: o.provider, formula, description: o.description ?? spec.note }, originals, { own }));
      continue;
    }
    if (String(spec.from).startsWith("G#")) {
      const changes = spec.key === "aiark_email_reoon"
        ? [{ in: "run_if", append: AIARK_EMAIL_REOON_APPEND, why: "Checked on the company row only for a company that passes the client's rules, has no usable inbox held, and whose office in the area is the head office (D8)." }]
        : [];
      rows.push(compileColumn({ ...spec, changes, description: spec.note }, originals, { own: instance }));
      continue;
    }
    /** @type {any[]} */
    const changes = COMPANY_RUN_IF_CHANGES[spec.key] ? [COMPANY_RUN_IF_CHANGES[spec.key]] : [];
    const extra = {};
    if (spec.key === "companys_website") extra.memory_days = "website";
    if (spec.key === "extract_urls_and_emails_from_text") {
      extra.inputs = {
        sources: "({ first: {{first_general_email}}, claygent_1: {{email_extraction_claygent}}?.company_emails_found, claygent_2: {{email_extraction_claygent_2}}?.company_emails_found })",
      };
    }
    // The two email searches open the company's own pages first (page-read.mjs): the place's page (a Maps row's
    // website, with its path) when it is on the site of the website the waterfall chose, else that website.
    if (Object.hasOwn(PAGE_READ_COLUMNS, spec.key)) extra.extra_inputs = { page_url: "{{website}}", site: "{{use_website}}" };
    if (spec.action === "write_to_table" && PEOPLE_WRITERS[spec.key]) extra.config = { writer: { ...PEOPLE_WRITERS[spec.key] } };
    rows.push(compileColumn({ ...spec, ...extra, changes, description: spec.note }, originals, { own, targets, cellFor: writeToCell }));
  }
  return rows.map((r, i) => ({ ...r, position: i + 1 }));
}
