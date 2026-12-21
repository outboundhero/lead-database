// The People template (enrich_tables.template = 'people_v1', "People (pipeline)"):
// one row per person at a pipeline company, compiled from the
// original Clay People table (P#n) in enrich_originals (2A.4).
//
// This public file holds keys, which original each column comes from, our own
// formulas and the REFS: no prompt and no list. compile-original.mjs compiles
// the rest from the database.
//
// Who writes People rows:
//   - AI Ark people runs (people-runs.mjs): a person bought (stage bought or
//     no_email), or a person another run already bought, copied free with their
//     email (stage copied). Row key "aiark:<person id>".
//   - LinkedIn people runs (linkedin-people.mjs, migration 128): the same
//     stages and row key, found_by linkedin, and the office's city and state as
//     the written place (D13).
//   - The AI searches' write-tos on the company row (C#43, C#51, C#58): row key
//     "w:<company row id>:<writer column key>", stage found, no email until a
//     finder finds one.
//   - An upload's no-email rows (migration 130, upload-move.mjs): the worker
//     copies each row an upload kept back for having no usable email into the
//     client's People table as a held row. Row key "upload:<batch id>:<seq>",
//     found_by upload, stage uploaded, the Source "Upload: <file>", no company
//     row and no AI Ark record: the person's name, title, company, website,
//     LinkedIn link and place are the written values. The worker releases them
//     only while the client is on the people_pipeline switch.
//   - Find People from LinkedIn (Clay) (migration 158, scripts/lib/clay/):
//     held rows keyed "clay:<clay_profile_id>", found_by clay, stage found,
//     the source object (P#1) built from Clay's record as sourceObject() builds
//     it from AI Ark's (so the paid Current Employer step never runs on one),
//     the person's own place as the written city and state, a company row (the
//     client's with that domain, else one built from the person's job),
//     person_clay_id and clay_run (the pull: its excluded keywords are checked
//     by rule_match). The worker releases them as an upload's.
// Each writer writes input cells only (PEOPLE_INPUTS); every other column is
// worked by the engine.
//
// The email finders (P#46 to P#54) and Enrichley (P#13 and the finder checks
// P#49, P#54) are real steps, each run only while its key is on the worker
// (config.key_env, pipeline-actions.mjs KEYED_STEPS); without it the step is
// skipped with "Needs <KEY> (not held)", read as empty, and the row never waits.
//
// Upload rows (130): every step that can spend runs on one only for a person
// inside the client's area and clear of its rules (UPLOAD_AREA_GATED), and
// Current Employer and the personalisation steps never run on one
// (UPLOAD_NEVER): their answers never reach the lead a found email becomes.
// The clause is added to the original's run condition (applyChanges "and");
// on every other row it is true without reading the area or the rules. A
// Clay row (158) takes the area gate too (nobody checked its person before
// the row was written either), never UPLOAD_NEVER: its answers reach its lead.

import { TRACKS } from "./settings.mjs";
import { bareDomain } from "./domain.mjs";
import { CLAY_FOUND_BY } from "../clay/labels.mjs";
import { compileColumn, compileWhenRead, parseFrom, refMap } from "./compile-original.mjs";
import { CLAY_TOOL_ACTIONS, toolInputs } from "./clay-tools.mjs";
import { ORIGINAL_KEYS } from "./original-keys.mjs";
import { NOT_UPLOAD_ROW, UPLOAD_AREA_GATED, UPLOAD_FOUND_BY, UPLOAD_NEVER, UPLOAD_SPEND_GATE, UPLOAD_STAGE } from "./upload-people.mjs";

export { TRACKS };
export const PEOPLE_TEMPLATE = "people_v1";
export const PEOPLE_TABLE_NAME = "People (pipeline)";

/** stage: how the row came. */
export const PEOPLE_STAGES = Object.freeze(["bought", "no_email", "copied", "found", UPLOAD_STAGE]);
/** found_by: who found the person. */
export const PEOPLE_FOUND_BY = Object.freeze(["aiark", "linkedin", "facilities_1", "facilities_2", "ceo", UPLOAD_FOUND_BY, CLAY_FOUND_BY]);
/** The AI searches' write-to columns on the company row, the writer each one is, and its track. */
export const PEOPLE_WRITERS = Object.freeze({
  person_2_facilities_1_write_to: { found_by: "facilities_1", track: "operations" }, // C#43, from C#41
  person_3_facilities_2_write_to: { found_by: "facilities_2", track: "facility_office" }, // C#51, from C#48
  person_1_ceo_write_to: { found_by: "ceo", track: "ceo" }, // C#58, from C#56
});

/** Row keys: an AI Ark person is one row however they came; a write-to's person is one row per company and writer. */
export const aiarkPersonRowKey = (personId) => `aiark:${String(personId).trim()}`;
export const writtenPersonRowKey = (companyRowId, writerKey) => `w:${companyRowId}:${writerKey}`;

/** REFS: our overrides on ORIGINAL_KEYS.people (position to key). P#4's place is the database check. */
export const PEOPLE_REFS = Object.freeze({ 4: "in_database" });

/**
 * People columns that are formulas in the originals but that the write-tos
 * fill (D30): each gets a hidden input written_<key>, and the column becomes
 * a waterfall, the written value first, then the original formula verbatim.
 * P#17, P#20, P#22, P#28, P#31, P#33, P#34, P#43, P#44, P#45.
 */
export const PEOPLE_WRITTEN_KEYS = Object.freeze([
  "company_phone_number", "city", "state", "company", "company_address", "category", "sub_category",
  "full_name", "title", "person_linkedin_url",
]);
export const writtenKey = (key) => `written_${key}`;

/**
 * The input cells a writer may write. Every value is text, except the source
 * object (P#1), which is a JSON object (the originals read it as
 * {{find_people_from_linkedin_company_url}}.name, so it must not be a string).
 *
 * @type {ReadonlyArray<{ key: string, from: string | null, description: string }>}
 */
export const PEOPLE_INPUTS = Object.freeze([
  { key: "find_people_from_linkedin_company_url", from: "P#1", description: "The person source object the originals read, built from AI Ark's record by sourceObject(), or from Clay's (the current matched job) by personSourceObject() in scripts/lib/clay/map.mjs: { name, last_name, latest_experience_title, latest_experience_company, url, location_name, domain }. A JSON object, not text. Written by AI Ark people runs and Find People from LinkedIn (Clay); empty for write-to people." },
  { key: "email", from: "P#9", description: "The person's email, lower case: AI Ark's (Export Single, or the registry's on a copy). Empty for a person bought with no email and for write-to people." },
  { key: "client_tag", from: "P#26", description: "The table's own tag (the write-tos' mapping writes it too, and must match)." },
  { key: "additional_category", from: "P#35", description: "Always empty: no source fills it." },
  { key: "company_website", from: "P#36", description: "The company row's use_website (C#26), as the write-tos write it; on an upload's row, the uploaded website as a bare domain. P#37 normalises it into P#38 use_domain." },
  ...PEOPLE_WRITTEN_KEYS.map((k) => ({
    key: writtenKey(k), from: null,
    description: `A value a writer gave ${k}: the write-tos map into it; people runs write only written_city and written_state (D13: an AI Ark person's own place, a LinkedIn person's office in the client's area); an upload's row takes it from the uploaded file.`,
  })),
  { key: "company_row", from: null, description: "The company row's id (enrich_rows.id of the client's Companies (pipeline) table), as text." },
  { key: "company_aiark_id", from: null, description: "AI Ark's company id." },
  { key: "person_aiark_id", from: null, description: "AI Ark's person id. Empty for write-to people." },
  { key: "found_by", from: null, description: "aiark, linkedin, facilities_1, facilities_2, ceo, upload (a row an upload kept back for having no usable email), or clay (Find People from LinkedIn (Clay))." },
  { key: "stage", from: null, description: "bought, no_email, copied, found, or uploaded (an upload's row)." },
  { key: "track", from: null, description: "operations, facility_office or ceo: the candidate's track, or the writer's." },
  { key: "rank", from: null, description: "The candidate's rank in its track (the index of the first phrase its title holds), as text." },
  { key: "person_first_name", from: null, description: "AI Ark's first name, or the uploaded one on an upload's row." },
  { key: "person_last_name", from: null, description: "AI Ark's last name; a Preview's is masked (\"Ba***e\"). The uploaded one on an upload's row." },
  { key: "seniority", from: null, description: "AI Ark's seniority." },
  { key: "department", from: null, description: "AI Ark's departments, up to 3, joined with \", \"." },
  { key: "person_city", from: null, description: "The person's own city, as AI Ark has it." },
  { key: "person_state", from: null, description: "The person's own state, as AI Ark has it." },
  { key: "person_country", from: null, description: "The person's own country, as AI Ark has it." },
  { key: "aiark_email_status", from: null, description: "AI Ark's own check of the email: VALID, INVALID (reason) or PENDING." },
  { key: "aiark_email_domain_type", from: null, description: "SMTP, CATCH_ALL or UNKNOWN, as AI Ark reports the mailbox." },
  { key: "pulled_before", from: null, description: "Filled when the person was bought before by another run (copies)." },
  { key: "source", from: null, description: "Where the row came from, shown on the Clay tab (\"AI Ark people run\", \"LinkedIn people run (AI Ark)\", \"Copied from an earlier run (no charge)\", \"AI search (write-to)\", \"Upload: <file name>\", \"Find People from LinkedIn (Clay)\")." },
  { key: "person_clay_id", from: null, description: "Clay's id for the person (clay_profile_id), on a Find People from LinkedIn (Clay) row: its key is clay: and this id, so each Clay person is stored once per client (migration 158)." },
  { key: "clay_run", from: null, description: "The Find People from LinkedIn (Clay) pull that wrote the row: its excluded keywords (the standard ones, the built-in competitors list and the client's own, in Clay's query or not) are checked with the client's exclusion terms (rule_match)." },
]);

export const PEOPLE_INPUT_KEYS = Object.freeze(PEOPLE_INPUTS.map((c) => c.key));

/**
 * The upload gates (130), as changes to a column's run condition: a paid step
 * on an upload row only inside the client's area and clear of its rules; a
 * step whose answer never reaches the lead, never on one. Every key named in
 * UPLOAD_AREA_GATED and UPLOAD_NEVER (upload-people.mjs) gets its gate here.
 */
const UPLOAD_GATES = Object.freeze({
  area: Object.freeze({
    in: "run_if", and: UPLOAD_SPEND_GATE,
    why: "On an upload row or a Find People from LinkedIn (Clay) row: only for a person inside the client's area and clear of its rules (130, 158).",
  }),
  never: Object.freeze({ in: "run_if", and: NOT_UPLOAD_ROW, why: "Never on an upload row: its answer never reaches the lead (130)." }),
});

/** A column spec with its upload gate, if it has one. */
function withUploadGate(spec) {
  const gate = UPLOAD_AREA_GATED.includes(spec.key) ? UPLOAD_GATES.area : UPLOAD_NEVER.includes(spec.key) ? UPLOAD_GATES.never : null;
  return gate ? Object.freeze({ ...spec, changes: [...(spec.changes ?? []), gate] }) : spec;
}

/**
 * The client's service area (migration 139), ours: its area in words, which a
 * prompt reads as {{Service Area}}. The client_variable action (client-checks.mjs)
 * reads it at run time (serviceAreaFor in service-area.mjs: the value typed on
 * the Clay tab, else the onboarding sheet's places text, else a label of the
 * client's places), so a change applies to the rows worked after it with no
 * recompile. Free, no switch: it runs before the personalisation steps that
 * read it. The General template has the same column.
 */
export const SERVICE_AREA_COLUMN = Object.freeze({
  key: "service_area", from: null, kind: "action", action: "client_variable", provider: "Client variables", data_type: "text",
  config: { name: "service_area" },
  note: "The client's service area, for prompts ({{Service Area}}): the value typed on the Clay tab (Client setup, Location), else the onboarding sheet's places text, else a label of the client's places. Read at run time, free.",
});

/**
 * The computed columns, in order. kind and action are what each compiles to;
 * flag: switches (config.flag, settings.mjs flagOn); key_env: the key a keyed
 * step runs with (absent: skipped, never waits); written: a D30 waterfall.
 * Our own formulas are given here in full; every other column's text comes
 * from its original. The upload gates are added last (withUploadGate).
 *
 * @type {ReadonlyArray<import("./compile-original.mjs").ColumnSpec & { formula?: string, note?: string }>}
 */
export const PEOPLE_COLUMNS = Object.freeze([
  {
    key: "in_database", from: "P#4", change: true, kind: "action", action: "lead_lookup", provider: "Lead database", run_if: null,
    inputs: {
      email: "{{email}}",
      verdict: "{{email}} ? \"Valid\" : \"Not found\"",
      first_name: "{{first_name}}",
      last_name: "{{person_last_name}} || {{use_last_name}}",
      full_name: "{{full_name}}",
      company: "{{company}}",
      // An upload's row has no company row: its own website's domain then (130). A Clay row's company row may not be
      // worked yet when it is (one built from the person's job): its own company website's domain then (158). Every other
      // row reads the company row's, as before.
      domain: `({{found_by}} === "${UPLOAD_FOUND_BY}" || {{found_by}} === "${CLAY_FOUND_BY}") ? ({{lookup_company_data}}?.row?.use_domain || {{use_domain}}) : {{lookup_company_data}}?.row?.use_domain`,
    },
    note: "The AI Ark tab's check with explicit inputs (2A.4), in DUPE CHECK's place: the address in leads, the Email Bison copy and the never-contact list; with no address, the person's likely addresses at the company's domain (an upload's row: the uploaded website's), then the same name and company. A Preview's masked last name fits by its letters.",
  },
  {
    key: "in_area", from: null, kind: "action", action: "client_area", provider: "Client rules", data_type: "boolean",
    inputs: { city: "{{city}}", state: "{{state}}", country: "{{person_country}}" },
    note: "The person's place against the client's places, as the send gate would place the lead: City and State (P#20, P#22, the written value first) and the person's own country (D13).",
  },
  {
    key: "rule_match", from: null, kind: "action", action: "client_exclusions", provider: "Client rules",
    inputs: { company: "{{company}}", industry: "{{category}}", description: "{{sub_category}}", title: "{{title}}", clay_run: "{{clay_run}}" },
    note: "The client's exclusion terms on the company and its category as the send gate matches them (a term of 5 characters or fewer as a whole word, a longer one anywhere), on its sub-category as whole words (it goes in as the description), and for cleaning clients the title. On a Find People from LinkedIn (Clay) row, its Clay pull's excluded keywords too, as whole words on the company, as Clay's search matches them.",
  },
  { key: "safe_to_run", from: "P#5", change: true, kind: "formula", formula: "!{{in_database}}?.lead_id && !{{in_database}}?.in_bison && !{{in_database}}?.never_contact && !{{in_database}}?.bounced" },
  { key: "check", from: "P#7", kind: "waterfall" },
  {
    key: "lookup_company_data", from: "P#8", change: true, kind: "action", action: "lookup_company_data", inputs: { company_row: "{{company_row}}" },
    note: "The company row by its id ({{company_row}}), not by website text; run condition verbatim.",
  },
  { key: "exclusion_large_company_check", from: "P#10", kind: "formula" },
  { key: "reoon_validation", from: "P#11", kind: "action", action: "reoon_verify" },
  { key: "reoon_stamp_of_approval", from: "P#12", kind: "formula" },
  { key: "enrichly_validation", from: "P#13", kind: "action", action: "enrichley_verify_email", key_env: "ENRICHLEY_API_KEY" },
  { key: "enrichly_stamp_of_approval", from: "P#14", kind: "formula" },
  { key: "final_validated_email", from: "P#15", kind: "waterfall" },
  { key: "push_to_email_waterfall", from: "P#16", kind: "formula" },
  { key: "company_phone_number", from: "P#17", kind: "waterfall", written: true },
  { key: "normalize_phone_number", from: "P#18", kind: "action", action: "clay_normalize_phone_number", provider: "Clay tool (exact copy)", note: "Clay's normalize-phone-number, our exact copy (clay-tools.mjs). P#19 reads its national format." },
  { key: "use_phone_number", from: "P#19", kind: "waterfall" },
  { key: "city", from: "P#20", kind: "waterfall", written: true },
  { key: "use_city", from: "P#21", kind: "formula" },
  { key: "state", from: "P#22", kind: "waterfall", written: true },
  { key: "use_state", from: "P#23", kind: "formula" },
  { key: "google_maps_url", from: "P#24", kind: "formula" },
  { key: "use_google_maps_url", from: "P#25", kind: "waterfall" },
  { key: "current_employer", from: "P#27", kind: "action", action: "ai_web", model_setting: "current_employer", tool: "web_search", flag: ["linkedin_profile_reads"] },
  { key: "company", from: "P#28", kind: "waterfall", written: true },
  { key: "normalize_company_name", from: "P#29", kind: "action", action: "clay_normalize_company_name", provider: "Clay tool (exact copy)", note: "Clay's normalize-company-name, our exact copy (clay-tools.mjs). P#30 reads it." },
  { key: "normalized_company_name", from: "P#30", kind: "formula" },
  { key: "company_address", from: "P#31", kind: "waterfall", written: true },
  { key: "use_address", from: "P#32", kind: "waterfall" },
  { key: "category", from: "P#33", kind: "waterfall", written: true },
  { key: "sub_category", from: "P#34", kind: "waterfall", written: true },
  { key: "normalize_a_domain", from: "P#37", kind: "action", action: "normalize_url" },
  { key: "use_domain", from: "P#38", kind: "formula" },
  { key: "first_name", from: "P#39", kind: "formula" },
  { key: "use_first_name", from: "P#41", kind: "formula" },
  { key: "use_last_name", from: "P#42", kind: "formula" },
  { key: "full_name", from: "P#43", kind: "waterfall", written: true },
  { key: "title", from: "P#44", kind: "waterfall", written: true },
  { key: "person_linkedin_url", from: "P#45", kind: "waterfall", written: true },
  { key: "find_work_email_findymail", from: "P#46", kind: "action", action: "findymail_find_work_email", key_env: "FINDYMAIL_API_KEY" },
  { key: "find_work_email_prospeo", from: "P#47", kind: "action", action: "prospeo_find_work_email", key_env: "PROSPEO_API_KEY" },
  { key: "find_work_email_anymail_finder", from: "P#48", kind: "action", action: "anymail_finder", key_env: "ANYMAIL_FINDER_API_KEY" },
  { key: "validate_email_anymail_finder_find_work_email", from: "P#49", kind: "action", action: "enrichley_verify_email", key_env: "ENRICHLEY_API_KEY" },
  { key: "valid_work_email", from: "P#50", kind: "waterfall" },
  { key: "find_work_email_from_linkedin_url_findymail", from: "P#51", kind: "action", action: "findymail_find_work_email_from_linkedin", key_env: "FINDYMAIL_API_KEY" },
  { key: "find_work_email_and_enrich_person_from_linkedin_url", from: "P#52", kind: "action", action: "prospeo_linkedin_email_search", key_env: "PROSPEO_API_KEY" },
  { key: "find_work_email_from_linkedin_url_anymail_finder", from: "P#53", kind: "action", action: "anymail_finder", key_env: "ANYMAIL_FINDER_API_KEY" },
  { key: "validate_email_anymail_finder_from_linkedin", from: "P#54", kind: "action", action: "enrichley_verify_email", key_env: "ENRICHLEY_API_KEY" },
  { key: "use_work_email", from: "P#55", kind: "waterfall" },
  { key: "qualified_work_email", from: "P#56", kind: "formula" },
  SERVICE_AREA_COLUMN,
  { key: "email_domain", from: "P#57", kind: "formula", flag: ["personalisation"] },
  { key: "email_provider_check_api", from: "P#58", kind: "action", action: "dns_mx", flag: ["personalisation"] },
  {
    key: "esp_check", from: "P#59", kind: "formula", flag: ["personalisation"], when_read: true,
    note: "A free formula on the MX lookup's answer (P#58), compiled only when another column reads it (a client's own research or question step whose run condition does), so that condition is worked out as in Clay instead of reading an empty cell.",
  },
  { key: "claygent", from: "P#60", kind: "action", action: "ai_web", model_setting: "people_claygent", tool: "web_search", flag: ["personalisation"] },
  { key: "question_ai", from: "P#61", kind: "action", action: "ai_web", model_setting: "people_question_ai", tool: "none", flag: ["personalisation"], note: "Its table examples go with every request." },
  { key: "question", from: "P#62", kind: "formula", flag: ["personalisation"] },
  { key: "person_outcome", from: null, kind: "formula" },
  { key: "add_to_database", from: null, kind: "action", action: "later", phase: 4, note: "Written only by promotion (phase 3), and on an upload's row by the adding of its found email (130); the engine never works it." },
].map(withUploadGate));

{
  const keys = new Set(PEOPLE_COLUMNS.map((c) => c.key));
  const missing = [...UPLOAD_AREA_GATED, ...UPLOAD_NEVER].filter((k) => !keys.has(k));
  if (missing.length) throw new Error(`The upload gates name People columns that don't exist: ${missing.join(", ")}`);
}

/** The person's outcome (ours): the first that applies. */
export const PERSON_OUTCOMES = Object.freeze([
  "On the never-contact list",
  "Bounced",
  "Already in the database",
  "Outside the client's area",
  "Excluded by the client's rules",
  "Approved email",
  "Not usable: a role or junk address",
  "Rejected by Enrichley",
  "Waiting for Enrichley",
  "Rejected by Reoon",
  "Not checked: a role or junk address",
  "No email (AI Ark found none)",
  "No email yet",
]);

/**
 * person_outcome's formula. "Waiting for Enrichley" tests Reoon's status the
 * way P#13's own run condition does (an exact match, where G#41 matches by
 * substring) and means the Enrichley key is not held: with the key, P#13 has
 * run and its answer decides. "No email yet": a person with no address from
 * AI Ark or any finder (the finders run only with their keys).
 */
export const PERSON_OUTCOME_FORMULA = [
  `{{in_database}}?.never_contact ? "On the never-contact list"`,
  `: {{in_database}}?.bounced ? "Bounced"`,
  `: ({{in_database}}?.lead_id || {{in_database}}?.in_bison) ? "Already in the database"`,
  `: {{in_area}} === false ? "Outside the client's area"`,
  `: {{rule_match}} ? "Excluded by the client's rules"`,
  `: {{qualified_work_email}} === true ? "Approved email"`,
  `: {{use_work_email}} ? "Not usable: a role or junk address"`,
  `: {{enrichly_validation}} ? "Rejected by Enrichley"`,
  `: /^(?:role_account|catch_all|unknown)$/.test({{reoon_validation}}?.status ?? "") ? "Waiting for Enrichley"`,
  `: {{reoon_validation}} ? "Rejected by Reoon"`,
  `: {{email}} ? "Not checked: a role or junk address"`,
  `: {{stage}} === "no_email" ? "No email (AI Ark found none)"`,
  `: "No email yet"`,
].join("\n");

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());

/**
 * @typedef {{ name: string, last_name: string, latest_experience_title: string, latest_experience_company: string,
 *             url: string, location_name: string, domain: string }} PersonSource
 */

/**
 * The person source object (P#1's place) from an AI Ark person record: an
 * Export Single answer's data, a registry record, or a Preview item (whose
 * last name is masked). The same field paths as personInputs() in
 * scripts/lib/aiark/client.mjs. Every field is text, "" when AI Ark has none.
 *
 * @param {Record<string, any> | null | undefined} p
 * @returns {PersonSource}
 */
export function sourceObject(p) {
  const prof = p?.profile ?? p?.summary ?? {};
  const co = p?.company ?? {};
  const cs = co.summary ?? {};
  const loc = p?.location ?? {};
  const state = text(loc.state).replace(/\s+metropolitan area$/i, "");
  return {
    name: text(prof.full_name) || [text(prof.first_name), text(prof.last_name)].filter(Boolean).join(" "),
    last_name: text(prof.last_name),
    latest_experience_title: text(prof.title),
    latest_experience_company: text(cs.name ?? co.name),
    url: text(p?.link?.linkedin),
    location_name: [text(loc.city), state, text(loc.country)].filter(Boolean).join(", "),
    domain: bareDomain(co.link?.domain) ?? bareDomain(co.link?.website) ?? "",
  };
}

/** Names of our own columns and inputs (from: null). */
const NAMES = {
  in_area: "Inside the client's area",
  rule_match: "Client exclusions",
  service_area: "Service Area",
  person_outcome: "Outcome",
  add_to_database: "Added to the database",
  company_row: "Company row",
  company_aiark_id: "AI Ark company id",
  person_aiark_id: "AI Ark person id",
  found_by: "Found by",
  stage: "Stage",
  track: "Track",
  rank: "Rank in the track",
  person_first_name: "First name (AI Ark)",
  person_last_name: "Last name (AI Ark)",
  seniority: "Seniority",
  department: "Department",
  person_city: "Person's city",
  person_state: "Person's state",
  person_country: "Person's country",
  aiark_email_status: "AI Ark email status",
  aiark_email_domain_type: "AI Ark mailbox type",
  // "Reused free" since 2026-12-12: only a free copy of a person an earlier run bought fills it (the Companies table's means paid for again).
  pulled_before: "Reused free",
  source: "Source",
  person_clay_id: "Clay person id",
  clay_run: "Clay pull",
};
const HIDDEN_INPUTS = new Set([
  "company_row", "company_aiark_id", "person_aiark_id", "rank", "person_first_name", "person_last_name", "aiark_email_domain_type", "person_clay_id", "clay_run",
]);

const RECORD_READ = /\{\{lookup_company_data\}\}\?\.record\?\.(?:\["((?:[^"\\]|\\.)*)"\]|([A-Za-z_$][\w$]*))/g;

/**
 * What lookup_company_data answers under each Clay name the compiled People
 * columns read from it ({{lookup_company_data}}?.record?.Phone, ?.["Use State"]
 * ...): the name of a Companies original, mapped to that column's key in the
 * Companies template. The names come from the database, never from this repo.
 *
 * @param {import("./compile-original.mjs").Originals} originals
 * @param {Array<Record<string, any>>} rows  the compiled People columns
 * @param {Record<number, string>} companyKeys  the Companies template's keys by position (ORIGINAL_KEYS with its REFS)
 * @returns {Record<string, string>}
 */
export function companyRecordMap(originals, rows, companyKeys) {
  const byName = new Map();
  for (const o of originals.values()) if (o.template_kind === "companies") byName.set(o.name, companyKeys[o.position] ?? o.key);
  /** @type {Record<string, string>} */
  const out = {};
  for (const r of rows) {
    for (const t of [r.formula, r.run_if, ...(r.waterfall ?? []), ...Object.values(r.inputs ?? {})]) {
      for (const m of String(t ?? "").matchAll(RECORD_READ)) {
        const name = m[1] != null ? JSON.parse(`"${m[1]}"`) : m[2];
        const key = byName.get(name);
        if (!key) throw new Error(`A People column reads "${name}" from the company row, and no Companies original has that name`);
        out[name] = key;
      }
    }
  }
  return out;
}

/**
 * The People template's enrich_columns rows, compiled from a variant's
 * originals: PEOPLE_INPUTS as input columns, then PEOPLE_COLUMNS through
 * compileColumn() with PEOPLE_REFS, the D30 waterfalls for PEOPLE_WRITTEN_KEYS
 * and person_outcome from PERSON_OUTCOME_FORMULA. lookup_company_data's record
 * names are worked out from the columns that read it (companyRecordMap). A
 * Clay tool column (CLAY_TOOL_ACTIONS) takes the original's own inputs
 * (toolInputs) and its run condition verbatim.
 *
 * @param {import("./compile-original.mjs").Originals} originals
 * @param {import("./settings.mjs").PeopleTracks | null} [tracks]  settings.people_tracks, for the descriptions
 * @param {{ companyKeys?: Record<number, string> }} [opts]  the Companies template's keys by position
 * @returns {Array<Record<string, any>>}
 */
export function peopleColumns(originals, tracks = null, { companyKeys = ORIGINAL_KEYS.companies } = {}) {
  const own = refMap(originals, "people", PEOPLE_REFS);
  const rows = [];
  for (const c of PEOPLE_INPUTS) {
    const written = c.key.startsWith("written_");
    const spec = {
      key: c.key, kind: "input", description: c.description, data_type: c.from === "P#1" ? "json" : undefined,
      hidden: written || HIDDEN_INPUTS.has(c.key), provider: c.from ? "Pipeline" : written ? "Write to table" : "Pipeline",
    };
    rows.push(compileColumn(c.from ? { ...spec, from: c.from } : { ...spec, name: NAMES[c.key] ?? c.key.replace(/_/g, " ") }, originals, { own }));
  }
  const trackNote = tracks
    ? ` Tracks: ${TRACKS.map((t) => `${t} (${tracks[t]?.phrases?.length ?? 0} titles)`).join(", ")}.`
    : "";
  for (const spec of PEOPLE_COLUMNS) {
    if (!spec.from) {
      const formula = spec.key === "person_outcome" ? PERSON_OUTCOME_FORMULA : spec.formula;
      rows.push(compileColumn({ ...spec, name: NAMES[spec.key] ?? spec.key, formula, description: spec.note ?? (spec.key === "person_outcome" ? `The person's result.${trackNote}` : null), provider: spec.key === "add_to_database" ? "Promotion" : spec.provider }, originals, { own }));
      continue;
    }
    const extra = spec.action && Object.hasOwn(CLAY_TOOL_ACTIONS, spec.action)
      ? { inputs: toolInputs(originals, spec.from, own, spec.action) }
      : spec.key === "current_employer" ? { memory_days: "website" } : {};
    const full = { ...spec, ...extra, description: spec.note };
    rows.push(spec.when_read ? { when_read: full } : compileColumn(full, originals, { own }));
  }
  // ESP Check (P#59) is compiled only where a step reads it (compileWhenRead).
  const kept = compileWhenRead(rows, (spec) => compileColumn(spec, originals, { own }));
  const record = companyRecordMap(originals, kept, companyKeys);
  for (const r of kept) if (r.action === "lookup_company_data") r.config = { ...r.config, record };
  return kept.map((r, i) => ({ ...r, position: i + 1 }));
}

/** For checks: the original a People column is compiled from, as { kind, position }, or null. */
export const peopleOriginalOf = (key) => parseFrom(PEOPLE_COLUMNS.find((c) => c.key === key)?.from ?? null);
