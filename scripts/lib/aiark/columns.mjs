// The columns of an AI Ark run's Clay-tab table. Every run gets the same set:
// what AI Ark returned for the person (inputs), then the steps that work out
// the person's outcome — the checks the lead database applies to anyone it
// sends to, run here before anyone is added. Who has an email goes on to the
// database; who has none waits here for the email-finding steps (add.mjs).
//
// Shared by the run route (which creates the table) and the worker (which
// fills it). Plain JavaScript so both Node and Next.js can import it.

const USABLE = `({{email_verdict}} === "Valid" || {{email_verdict}} === "Catch-all")`;

/** @type {Array<Record<string, unknown>>} */
const COLUMNS = [
  // ── What AI Ark returned ──────────────────────────────────────────────────
  { key: "full_name", name: "Name", kind: "input", description: "The person's name on their AI Ark profile." },
  { key: "first_name", name: "First name", kind: "input", hidden: true },
  { key: "last_name", name: "Last name", kind: "input", hidden: true },
  { key: "title", name: "Job title", kind: "input", description: "Current job title." },
  { key: "seniority", name: "Seniority", kind: "input" },
  { key: "department", name: "Department", kind: "input" },
  { key: "company", name: "Company", kind: "input" },
  { key: "domain", name: "Company domain", kind: "input", data_type: "url" },
  { key: "company_industry", name: "Industry", kind: "input", description: "AI Ark's industry for the company." },
  { key: "company_size", name: "Employees", kind: "input", description: "AI Ark's headcount figure or band for the company." },
  {
    key: "size_check", name: "Company size check", kind: "input", provider: "Client rules", hidden: true,
    description: "Only in a pull made with company size N/A on, which asks AI Ark for any size: the company's size when it is known and outside the client's size ranges, or No company when AI Ark gives the person none. Those people are not added. Empty: inside the ranges, or a size AI Ark doesn't know.",
  },
  { key: "city", name: "City", kind: "input", description: "Where the person is, as AI Ark has it." },
  { key: "state", name: "State", kind: "input" },
  { key: "country", name: "Country", kind: "input" },
  { key: "email", name: "Email (AI Ark)", kind: "input", description: "The address AI Ark found when the person was exported. Empty when it found none." },
  {
    key: "email_status", name: "Email check", kind: "input",
    description: "AI Ark's own check of the address at export time: VALID or INVALID (with the reason when it gave one). PENDING: AI Ark was still checking when the run stopped waiting. Nothing updates a PENDING row later.",
  },
  {
    key: "email_domain_type", name: "Mailbox type", kind: "input",
    description: "SMTP: a normal mailbox. CATCH_ALL: the domain accepts every address, so this one cannot be proved. UNKNOWN: AI Ark could not tell.",
  },
  { key: "email_provider", name: "Mail provider", kind: "input", description: "The provider behind the domain's MX record, as AI Ark reports it." },
  { key: "linkedin", name: "LinkedIn", kind: "input", data_type: "url" },
  { key: "company_linkedin", name: "Company LinkedIn", kind: "input", data_type: "url", hidden: true },
  { key: "company_description", name: "Company description", kind: "input", hidden: true },
  { key: "aiark_id", name: "AI Ark id", kind: "input", description: "AI Ark's id for the person. Later runs ask AI Ark to leave out the newest 100,000 ids held, as far as the day's exclusion lists allow." },
  {
    key: "pulled_before", name: "Bought before", kind: "input",
    description: "Filled in an export run when an earlier run had already bought this person (it can happen past AI Ark's list limits). The job paid for them again; they are not added to the database twice. A single run skips such people, so they never get a row.",
  },

  // ── Steps ─────────────────────────────────────────────────────────────────
  {
    key: "email_verdict", name: "Email verdict", kind: "formula",
    formula: `!{{email}} ? ({{email_status}} === "PENDING" ? "Pending" : "Not found") : {{email_status}} !== "VALID" ? "Invalid" : {{email_domain_type}} === "CATCH_ALL" ? "Catch-all" : "Valid"`,
    description: "Only addresses AI Ark marked VALID are used. A catch-all domain's address is kept as catch-all, the way the lead database already treats them. Pending: AI Ark had not finished checking when the run stopped waiting, so the person may well have an email.",
  },
  {
    key: "in_database", name: "Lead database", kind: "action", action: "lead_lookup", data_type: "json",
    inputs: { email: "{{email}}", verdict: "{{email_verdict}}", first_name: "{{first_name}}", last_name: "{{last_name}}", full_name: "{{full_name}}", company: "{{company}}", domain: "{{domain}}" },
    run_if: `{{email_verdict}} !== "Pending"`, provider: "Lead database",
    description: "Looks the person up in the lead database, in its copy of Email Bison and on the never-contact list (which survives a lead being deleted). An address only in the Email Bison copy counts as already in the database. Bounced means the lead is marked bounced: a hard bounce, or one not classified or not yet checked. Someone with a usable email is looked up by that address alone. Someone with none is also looked for by the addresses people usually have at their company's domain, with the same name on the row, and then by the same name and company, so a person already held doesn't go to the pipeline.",
  },
  {
    key: "in_area", name: "Inside the client's area", kind: "action", action: "client_area", data_type: "boolean",
    inputs: { city: "{{city}}", state: "{{state}}", country: "{{country}}" }, provider: "Client rules",
    description: "Re-checks the person's own city and state the way the location resolver and the send gate would place them. Places go to AI Ark as 'City, State', a form its docs don't define, so this catches anyone returned from somewhere else.",
  },
  {
    key: "rule_match", name: "Client exclusions", kind: "action", action: "client_exclusions",
    inputs: { company: "{{company}}", industry: "{{company_industry}}", description: "{{company_description}}", title: "{{title}}" },
    provider: "Client rules",
    description: "Re-checks the company against the client's exclusion terms. The company name and industry the way the lead database does: a term of 5 characters or fewer as a whole word, a longer one anywhere in the text, which is stricter than AI Ark's whole-word match. The company description as whole words, whatever the term's length, as the lead never holds it: \"housing\" doesn't catch \"warehousing\" there. For cleaning clients the job title is also checked against the cleaning title exclusions, and the company against every excluded keyword the pull kept (the standard keywords, the built-in competitors list from the Lists page and the client's own terms), as whole words, whether or not AI Ark's request had room for it.",
  },
  {
    key: "outcome", name: "Outcome", kind: "formula",
    formula:
      `{{email_verdict}} === "Pending" ? "Email still being checked"` +
      ` : {{pulled_before}} ? "Bought in an earlier run"` +
      ` : {{in_database}}?.never_contact ? "On the never-contact list"` +
      ` : {{in_database}}?.bounced ? "Bounced"` +
      ` : {{in_database}}?.lead_id || {{in_database}}?.in_bison ? "Already in the database"` +
      ` : {{in_area}} === false ? "Outside the client's area"` +
      ` : {{size_check}} === "No company" ? "No company"` +
      ` : {{size_check}} ? "Outside the company size"` +
      ` : {{rule_match}} ? "Excluded by the client's rules"` +
      ` : !${USABLE} ? "No email"` +
      ` : "Ready to add"`,
    description: "Ready to add: a valid email, not already in the database or on the never-contact list, inside the client's area and clear of its exclusions. Those people go to the lead database when the pull has finished. No email: the same checks passed, and no usable address. They wait here for the email-finding steps, and go to the database if one finds an address. Email still being checked: AI Ark had not finished when the run stopped waiting; nothing updates these rows later, and later runs leave the person out. Outside the company size / No company: only in a pull made with company size N/A on (Company size check); never added.",
  },

  // ── Later phases: two of the steps still to come, shown and not run yet.
  // The others planned for these people have no column.
  {
    key: "find_email", name: "Find email", kind: "action", action: "later", phase: 3, provider: "Email finders",
    run_if: `{{outcome}} === "No email"`,
    description: "People whose Outcome is No email are copied to the client's People (pipeline) table once the client is on People runs; the email finders look for an address there, and one found comes back here, is checked again and goes to the database.",
  },
  // Phase 4 keeps the engine off it: only adding to the database (scripts/lib/aiark/add.mjs) writes these cells.
  {
    key: "add_to_database", name: "Add to the database", kind: "action", action: "later", phase: 4, provider: "Lead database",
    run_if: `{{outcome}} === "Ready to add"`,
    description: "Filled once the pull has finished. Added: a new lead with source AI Ark, tagged with the client, which goes out from the Leads tab like any other lead. Already in the database / On the never-contact list: skipped, as the database had moved on since the outcome was worked out. Not added: the import could not store the person; the next add tries again.",
  },
];

/** enrich_columns rows for a new run table, positions in order. */
export const RUN_COLUMNS = COLUMNS.map((c, i) => ({
  key: c.key,
  name: c.name,
  position: i + 1,
  kind: c.kind,
  action: c.action ?? null,
  formula: c.formula ?? null,
  waterfall: null,
  inputs: c.inputs ?? {},
  config: {},
  run_if: c.run_if ?? null,
  data_type: c.data_type ?? "text",
  description: c.description ?? null,
  provider: c.provider ?? (c.kind === "input" ? "AI Ark" : c.kind === "formula" ? "Formula" : null),
  needs_env: [],
  phase: c.phase ?? 1,
  hidden: c.hidden ?? false,
}));

/** The input keys a run writes for each person. */
export const RUN_INPUT_KEYS = RUN_COLUMNS.filter((c) => c.kind === "input").map((c) => c.key);

/** Text a person row is found by in the Clay tab's search box. */
export const PERSON_SEARCH_KEYS = ["full_name", "title", "company", "domain", "email", "city", "state"];
