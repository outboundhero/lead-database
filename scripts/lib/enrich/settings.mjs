// Run-time settings for the Clay tab's pipeline (enrich_settings, migrations
// 124 to 126, 128 and 129): the switches and their client lists, the caps, how
// long paid answers are remembered, the people runs, the spend caps (with the
// daily calls of the email finders and Enrichley, 129), the fit
// scorer, promotion and the gate (promotion needs no fit score: the scorer and
// the gate are kept for v2, off), the LinkedIn sources and their starter
// keywords, and the model for each AI step, so a model is swapped without a
// deploy. The worker reads them through readSettings(),
// at most 30 seconds old; the routes read them fresh and pass the rows to
// settingsFrom().
//
// Every value is checked as it is read: one that isn't valid counts as unset
// and its default applies, except a model, which has no default once the
// models row holds its key (ai_web then refuses to guess: a missing setting is
// an error, never a fallback to some other model).
//
// Switches: every switch that spends money or reaches a send path has a client
// list (tags), which ships empty, so turning a switch on covers no client until
// a tag is added. flagOn(name, tag) says whether a switch is on for a client:
// on, and the client on its list. A sub-switch (ai_searches, auto_buy,
// linkedin_profile_reads) is on only when its parent switch is on for the client,
// and so are the LinkedIn sources (linkedin_companies needs company_pipeline,
// linkedin_people needs people_pipeline, migration 128).
//
// Overlap sharing, the weekly top-up and never-contact inboxes (migrations 134
// to 136) keep their settings here too: overlap_sharing (the switch, its
// client list, the sharing pools, the push switch and caps, the tag writes),
// weekly_topup (the flag pass, the minimum, the pulls and their budget) and
// never_contact_inboxes (the switch, the Clay General inboxes filter the seed
// read, the daily cap). clientPool() is the pool rule (SQL twin:
// fn_client_pool_value, 134) and inboxPatternOf() the "is the filter loaded"
// rule (SQL twin: fn_never_contact_inbox_pattern_value, 136). The cleanX()
// functions check the settings sheet's edits before a save.
//
// aiark_clay_lists (P3, 2026-12-12, no migration: a missing row reads as off)
// is the switch "Clay lists in AI Ark searches" with its client list: for a
// listed client, the AI Ark searches use its own Clay lists when nothing is
// saved on the AI Ark tab (the one list order, standard-filters.mjs).
//
// facebook_emails (C8, 2026-12-18, no migration: a missing row reads as off)
// is the switch "Facebook emails" with its client list: for a listed client
// whose company pulls are on, a company that passed its rules and for which
// the whole email chain wrote no address has its own location's Facebook page
// found and read through AnyAPI (facebook-actions.mjs), within the day's
// AnyAPI calls (spend_caps.vendor_calls_per_day.anyapi, 0 until an admin sets
// a number: no call at all). Never added by the new-client sweep. Its key
// search (free links first, the owner's plan of 2026-12-22; no migration) is
// the page search's own switch, off unless stored as true (a missing key, or
// any value but true, reads as off): while it is off only a free link is used
// (the place's Google Maps listing's, the website's redirect, a link on the
// company's own site), and its page read is the one AnyAPI call; a company with
// no free link is never searched (facebook-actions.mjs searchHeldBack).
// flagOn('facebook_search', tag): facebook_emails on for the client and search
// on.
//
// clay_search (migration 158, seeded off; a missing row reads as off) is the
// switch for the two Clay searches, "Find Companies from LinkedIn (Clay)" and
// "Find People from LinkedIn (Clay)", with its client list and how they ask
// Clay: results a page, people a company, the share of the period's results
// kept back (the one limit on them: no other cap), the lead runs' sizes, the
// longest query, the held records left out in a query, and whether a person's
// company is fetched from Clay. claySearchFrom() reads it, cleanClaySearch()
// checks the settings sheet's edits. clay_companies needs company pulls on for
// the client; clay_people needs people runs and company pulls (each person's
// company row is worked by the company pipeline). clay_search.at_companies
// (161, no seed: a missing key reads as its defaults) holds run 2's numbers,
// "Find People from LinkedIn (Clay): at its companies": its size in a lead
// run, the days before a company is asked about again, the companies in one
// query, its own longest query (run 1 keeps query_chars) and whether its
// query keeps to the client's own states. A run-2 pull, started from the Clay
// tab's Find People sheet, reads them all (start.mjs, query.mjs,
// companies.mjs); lead runs make no run 2 yet, so run_size is only the size
// the sheet offers run 2 at. clay_search.count (C10 step 2, migration 166; no
// seed: a missing key reads as its defaults) holds the Clay count's numbers:
// the results a count reads before it asks to go on, the most one count
// reads, its page size, the days a counted record stays in the list, the most
// a dropped search may have read to be read again, and the disk line; and
// (C10 step 4) the counts' own switch and client list (enabled, tags: off, no
// client), so the count route's push starts nothing until an admin switches
// counts on for a client (flagOn "clay_count", on top of the Clay searches'
// own switch). The count engine reads the numbers from step 3; the count
// route, Keep counting and Continue read the switch.
//
// company_pipeline holds three keys of C6 and C7 too (migration 164, which
// writes each only when missing; a missing key reads as its default), shown
// read-only on the settings sheet (company-records-words.mjs) and kept by
// its saves:
//   duplicates            {enabled, tags}, off for no client: the duplicate
//                         check. flagOn('company_duplicates', tag): the
//                         "Duplicate of" step claims the client's companies,
//                         the engine stops paid steps on its duplicates, and
//                         C7 lets another row of a company take its recorded
//                         answer (C7 records every search whatever the switch)
//   general_search_days   90 (0 to 3650; 0: no column is ever skipped, every
//                         search still recorded): the days a company's
//                         general email is not searched again
//   bulk_write_limit_gib  118 (1 to 100,000 GiB): the bulk scripts' writes
//                         (the backfill's, the seed's and the recompile's
//                         --apply) refuse to start while the database and its
//                         WAL take this much or more (headroom.mjs)

import { createHash } from "node:crypto";

const TTL_MS = 30_000;

export const MODEL_ID = /^[a-z0-9][a-z0-9.-]{1,60}$/;
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/** A Luna model refuses "minimal" (research note 4.3): it is dropped from a Luna setting. */
const LUNA_MODEL = /luna/;

/**
 * One model setting per AI step: the thirteen original Clay AI columns, then the
 * fit scorer. The key is the column's own key, except the personalisation
 * columns, whose keys repeat in two templates (people_claygent is P#60's
 * claygent, inbox_claygent G#48's, and so on).
 */
export const MODEL_SETTINGS = [
  "companys_website", // C#24
  "email_extraction_claygent", // C#31
  "email_extraction_claygent_2", // C#32
  "company_decision_maker_facilities_1_claygent", // C#41
  "company_decision_maker_facilities_2_claygent", // C#48
  "company_decision_maker_location_company_check", // C#50
  "company_decision_maker_ceo_claygent", // C#56
  "current_employer", // P#27
  "people_claygent", // P#60
  "people_question_ai", // P#61
  "inbox_first_name_ai", // G#19
  "inbox_claygent", // G#48
  "inbox_question_ai", // G#49
  "fit_score", // the fit scorer (phase 3), no original
];

/** The people tracks, in Spencer's order (D11): operations, then facility and office, then CEO or owner. */
export const TRACKS = ["operations", "facility_office", "ceo"];

/**
 * Every switch flagOn() knows. The first four, company_duplicates (the
 * "Duplicate of" column, 164) and facebook_emails (the Facebook steps, C8) are
 * the ones a template column can carry in config.flag.
 */
export const FLAGS = [
  "people_pipeline", "ai_searches", "linkedin_profile_reads", "personalisation",
  "company_pipeline", "auto_buy", "promotion", "promotion_push", "fit_gate", "fit_scoring",
  "linkedin_sources", "linkedin_companies", "linkedin_people",
  "overlap_sharing", "share_push", "share_tag_writes", "weekly_topup", "topup_pull", "never_contact_inboxes",
  "aiark_clay_lists", "clay_search", "clay_companies", "clay_people", "clay_count",
  "company_duplicates", "facebook_emails", "facebook_search",
];

/**
 * C7's days (company_pipeline.general_search_days, 164) and the bulk write
 * limit (company_pipeline.bulk_write_limit_gib, 164): each one's range. A
 * stored value out of range, or not a number of the right kind (days are
 * whole), reads as its default.
 */
export const COMPANY_RECORD_RANGES = Object.freeze({
  general_search_days: Object.freeze({ min: 0, max: 3650 }),
  bulk_write_limit_gib: Object.freeze({ min: 1, max: 100_000 }),
});

/** A sharing pool's name (overlap_sharing.pools), as fn_client_pool_value() reads it (134). */
export const POOL_NAME = /^[a-z][a-z0-9_]{0,31}$/;
/** overlap_sharing.mode: preview stops a job at "previewed"; apply applies it unless a receiver is over a cap. */
export const SHARE_MODES = Object.freeze(["preview", "apply"]);
/** weekly_topup.pull_mode: off makes no pull; prepare writes pulls a manager starts; auto starts them within the budget. */
export const TOPUP_PULL_MODES = Object.freeze(["off", "prepare", "auto"]);
/** scraper_cards.mode (143): dry_run plans and changes nothing; apply makes the URLs and changes the scraper cards. */
export const SCRAPER_CARD_MODES = Object.freeze(["dry_run", "apply"]);
/**
 * The shape a never-contact inboxes pattern must have to be used: letters,
 * digits, @ _ . - and the escape \. only, alternatives joined by | and none
 * empty, so it reads the same in JavaScript and in Postgres and can never match
 * every address. As fn_never_contact_inbox_pattern_value() (136).
 */
export const INBOX_PATTERN_SHAPE = /^(?:[A-Za-z0-9@_.-]|\\\.)+(?:\|(?:[A-Za-z0-9@_.-]|\\\.)+)*$/;
export const INBOX_PATTERN_MAX = 4000;
/** A client tag as the settings sheet takes it (src/lib/companies/server.ts TAG_TEXT). */
const TAG_TEXT = /^[A-Z0-9][A-Z0-9_&-]{0,63}$/;
/** An isolated tag suffix as the settings sheet takes it, after trim and upper case. */
const SUFFIX_TEXT = /^[A-Z0-9_&-]{1,16}$/;

/** LinkedIn people runs buy at most this many people a company (D-P4-6): the newest Clay template's limit. */
export const PEOPLE_PER_COMPANY = 13;

/**
 * The Clay searches' numbers (enrich_settings.clay_search, migration 158):
 * each one's range. A stored value out of range reads as its default; a save
 * out of range is refused.
 *   page_size           results one call to Clay asks for (Clay: 500 a call on paid plans, 50 on Free and Trial)
 *   people_per_company  the most people Find People keeps at one company
 *   reserve_pct         the share of the period's search results a pull never goes under
 *   run_size            a lead run's Clay step (run_sizes.people and run_sizes.companies); a pull's size has the same bounds
 *   query_chars         the longest query sent to Clay (8,000 until the pilot shows longer is safe)
 *   exclude_max         held records left out inside a query (Clay documents 1,000 identifiers a list)
 *   at_companies        run 2, "Find People from LinkedIn (Clay): at its companies" (161):
 *     run_size          its size in a lead run (0: lead runs make no run 2), once lead runs make one; until then only
 *                       the size the Find People sheet offers run 2 at (0: run_sizes.people's)
 *     recheck_days      the days, from when a company settles, before run 2 asks about it again
 *     batch_ids         the most company domains in one run-2 query (company.domain in, inside the job's block).
 *                       At most 500: Clay refuses a query of more than 1,000 inline identifiers, and the companies
 *                       share them with the query's held addresses (the pilot probe, 2026-12-15)
 *     query_chars       run 2's own longest query (the probe saw 31,979 characters taken; run 1 keeps query_chars)
 *   count               the Clay count (C10 step 2, migration 166): read every match into our own list, no rows
 *     enabled, tags     the counts' own switch and client list (C10 step 4; off, no client): a count starts, keeps
 *                       counting or is continued only for a client on this list too, with the Clay searches on for it
 *     check_in          the results a count reads before it stops, at the end of the search it is on, to ask "Keep
 *                       counting" or "Stop here". Inside one search it reads at most what one pull reads (50,000,
 *                       start.mjs CLAY_SIZE_MAX) before it asks, so this is at most that too
 *     ceiling           the most one count reads in all ("Keep counting" raises its size to this): at least the
 *                       check-in (a check-in over it reads as the ceiling), at most 1,000,000 (a count's
 *                       clay_runs.size_requested, 166, and the most one Clay search returns)
 *     page_size         results one call asks Clay for in a count (Clay: at most 500 a call); pulls keep page_size
 *     keep_days         the days a counted record no add has written stays in the list for a later pull to take
 *                       first (C10 step 6); 0: none is taken
 *     remake_max        the most a search may have read for a count to read it again from the top after Clay dropped
 *                       it (404: every result read again counts again); past it the count stops and says so
 *     disk_line_gib     the database's size plus its WAL, in GiB, at or over which a count is refused at its Start
 *                       and an add waits (118: the line agreed with the database session on 2026-12-17 for the
 *                       135 GB disk)
 */
export const CLAY_SEARCH_RANGES = Object.freeze({
  page_size: Object.freeze({ min: 1, max: 500 }),
  people_per_company: Object.freeze({ min: 1, max: 100 }),
  reserve_pct: Object.freeze({ min: 0, max: 90 }),
  run_size: Object.freeze({ min: 1, max: 50_000 }),
  query_chars: Object.freeze({ min: 1_000, max: 100_000 }),
  exclude_max: Object.freeze({ min: 0, max: 1_000 }),
  at_companies: Object.freeze({
    run_size: Object.freeze({ min: 0, max: 50_000 }),
    recheck_days: Object.freeze({ min: 0, max: 365 }),
    batch_ids: Object.freeze({ min: 1, max: 500 }),
    query_chars: Object.freeze({ min: 1_000, max: 30_000 }),
  }),
  count: Object.freeze({
    check_in: Object.freeze({ min: 1, max: 50_000 }),
    ceiling: Object.freeze({ min: 1, max: 1_000_000 }),
    page_size: Object.freeze({ min: 1, max: 500 }),
    keep_days: Object.freeze({ min: 0, max: 365 }),
    remake_max: Object.freeze({ min: 0, max: 1_000_000 }),
    disk_line_gib: Object.freeze({ min: 1, max: 100_000 }),
  }),
});

/**
 * The paid steps with a daily cap of calls (spend_caps.vendor_calls_per_day,
 * migration 129): the three email finders and Enrichley, and AnyAPI (C8: the
 * Facebook steps' page searches and page reads, one cap for both). Each paid
 * call counts one in enrich_spend_daily under the kind "<vendor>_calls"
 * (spend.mjs). A cap of 0, the default, allows no call: the step waits, as
 * when Reoon's share is used up, until an admin sets a number on the
 * Companies tab's settings.
 */
export const VENDOR_CAP_KEYS = Object.freeze(["findymail", "prospeo", "anymail_finder", "enrichley", "anyapi"]);
/** Their names, as the settings sheet and the audit log say them. */
export const VENDOR_CAP_LABELS = Object.freeze({
  findymail: "Findymail",
  prospeo: "Prospeo",
  anymail_finder: "Anymail Finder",
  enrichley: "Enrichley",
  anyapi: "AnyAPI",
});
/**
 * The vendor caps added after the settings sheet first shipped (AnyAPI, C8): a save from a sheet opened before them
 * leaves them out, and what is stored is kept (cleanVendorCaps), never refused.
 */
export const VENDOR_CAPS_ADDED = Object.freeze(["anyapi"]);
/** The most calls a day a vendor cap takes (as reoon_checks_per_day). */
export const VENDOR_CALLS_MAX = 100_000;
/** The starter list's limits (enrich_settings.linkedin_starter_keywords, written by scripts/linkedin-seed.mjs). */
const STARTER_MAX = 2000;
const KEYWORD_MAX = 120;

const LUNA = "gpt-6-luna";

/** Deep-frozen, so no reader can change a default by accident. */
function frozen(v) {
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) frozen(x);
    Object.freeze(v);
  }
  return v;
}

/**
 * What applies until the table says otherwise: the values migrations 124 to
 * 126, 128, 134 to 136, 158 and 164 seed (126's fit settings, 128's LinkedIn ones,
 * 134 to 136's sharing, top-up and never-contact ones, 158's Clay searches
 * and 164's duplicate check, days and bulk write limit included, so the shape
 * is the same before they are applied).
 */
export const SETTINGS_DEFAULTS = frozen({
  company_pipeline: {
    enabled: false,
    tags: [],
    max_pull_size: 1000,
    linkedin_profile_reads: false,
    inboxes_per_company: 5,
    min_balance: 500,
    memory_days: { website: 365, email: 90, nothing_found: 30 },
    /** C6 (164): the duplicate check, off, for no client. */
    duplicates: { enabled: false, tags: [] },
    /** C7 (164): a company's general email is not searched again for this many days (0: never skipped, still recorded). */
    general_search_days: 90,
    /** 164: the bulk scripts' writes refuse to start while the database and its WAL take this many GiB or more. */
    bulk_write_limit_gib: 118,
  },
  people_pipeline: {
    enabled: false,
    tags: [],
    auto_buy: false,
    ai_searches: false,
    ids_per_search: 50,
    pages_per_search: 5,
    tries_per_track: 1,
    max_people_per_run: 300,
    recheck_days: 90,
    skip_company_when_held: true,
    min_balance: 500,
  },
  personalisation: { enabled: false, tags: [], shared_text_ok: false },
  spend_caps: {
    reoon_checks_per_day: 1500,
    openai_usd_per_day: { pipeline: 20, fit: 25 },
    /** Not set until an admin sets them: 0 allows no call (VENDOR_CAP_KEYS). */
    vendor_calls_per_day: { findymail: 0, prospeo: 0, anymail_finder: 0, enrichley: 0, anyapi: 0 },
    openai_prices: {
      "gpt-4o-mini": { in: 0.15, out: 0.6, search_tokens: 8000 },
      [LUNA]: { in: 0.1, out: 0.5 },
      web_search_call: 0.01,
    },
  },
  models: {
    companys_website: { model: LUNA, max_searches: 3 },
    email_extraction_claygent: { model: LUNA, max_searches: 2 },
    email_extraction_claygent_2: { model: LUNA, max_searches: 2 },
    company_decision_maker_facilities_1_claygent: { model: LUNA, max_searches: 2 },
    company_decision_maker_facilities_2_claygent: { model: LUNA, max_searches: 3 },
    company_decision_maker_location_company_check: { model: LUNA, max_searches: 1 },
    company_decision_maker_ceo_claygent: { model: LUNA, max_searches: 2 },
    current_employer: { model: LUNA, max_searches: 2 },
    people_claygent: { model: LUNA, max_searches: 2 },
    people_question_ai: { model: LUNA },
    inbox_first_name_ai: { model: LUNA },
    inbox_claygent: { model: LUNA, max_searches: 3 },
    inbox_question_ai: { model: LUNA },
    fit_score: { model: LUNA, reasoning_effort: "low" },
  },
  /** Written by scripts/enrich-seed-originals.mjs from the originals; null until then (people runs refuse). */
  people_tracks: null,
  fit_rule: { prompt: null, version: null },
  fit_scoring: { enabled: false, batch_size: 25, calls_in_flight: 2 },
  /**
   * Promotion into leads: the switch and its client list are set on the
   * Companies tab's settings sheet. No fit score is needed (2026-11-20: fit
   * scoring is kept for v2), so min_fit_score is kept as stored and not read.
   * auto_push (migration 140, set on the same sheet) pushes the leads a round
   * adds into the client's campaigns, for the clients on promotion.tags.
   */
  promotion: {
    promote_to_leads: false,
    tags: [],
    min_fit_score: 2,
    batch_max: 1000,
    require_question: true,
    source_label: "Companies (AI Ark)",
    auto_push: false,
  },
  fit_gate: { enabled: false, tags: [], threshold: 2, client_types: ["Cleaning", "Canada Cleaning"], require_scored: true },
  fit_gate_refresh: { pending: false, since: null },
  /** One switch for both LinkedIn sources, with its client list (D-P4-7), and the people a company (D-P4-6). */
  linkedin_sources: { enabled: false, tags: [], people_per_company: PEOPLE_PER_COMPANY },
  /**
   * Clay lists in AI Ark searches (P3): off, no client. For a listed client, its AI Ark people and
   * company searches use its own Clay lists (client_linkedin_settings.clay_filters, migration 147)
   * while nothing is saved on the AI Ark tab. No migration: a missing row reads as this.
   */
  aiark_clay_lists: { enabled: false, tags: [] },
  /**
   * Facebook emails (C8): off, no client. For a listed client whose company pulls are on, a company the email chain
   * found no address for has its own location's Facebook page found and read (facebook-actions.mjs), within the day's
   * AnyAPI calls (vendor_calls_per_day.anyapi, 0: none). search: the page search's own switch, off (free links first:
   * only a link on the place's listing or the company's own site is read; nothing is searched). No migration: a missing
   * row, or a missing search key, reads as this.
   */
  facebook_emails: { enabled: false, tags: [], search: false },
  /**
   * The Clay searches (158): off, no client. Small sizes for lead runs (200 people, 500 companies), 100
   * results a page, 15% of the period's results kept back, queries of at most 8,000 characters holding at
   * most 200 held records (only as many as fit), each person's company built from their job (free).
   * at_companies (161, not seeded): run 2's size in a lead run 200, a company asked about again 90 days
   * after it settles, at most 100 company domains a query and queries of at most 12,000 characters (the
   * pilot probe's numbers: more companies a query left more people at none of them), and its query kept
   * to the client's own states. count (C10 step 2, migration 166, not seeded; nothing reads it until the
   * count engine, step 3): a count asks to go on after 25,000 results, reads at most 200,000 in all, in
   * pages of 500; a counted record stays in the list 90 days; a dropped search that had read over 20,000
   * is not read again from the top; and the disk line is 118 GiB (the database and its WAL), the line
   * agreed with the database session on 2026-12-17. Its switch and client list (C10 step 4): off, no
   * client, so no count starts until an admin switches counts on for a client.
   */
  clay_search: {
    enabled: false,
    tags: [],
    page_size: 100,
    people_per_company: PEOPLE_PER_COMPANY,
    reserve_pct: 15,
    run_sizes: { people: 200, companies: 500 },
    query_chars: 8000,
    exclude_max: 200,
    people_company_lookup: false,
    at_companies: { run_size: 200, recheck_days: 90, batch_ids: 100, query_chars: 12000, state_guard: true },
    count: { enabled: false, tags: [], check_in: 25_000, ceiling: 200_000, page_size: 500, keep_days: 90, remake_max: 20_000, disk_line_gib: 118 },
  },
  /** The excluded keywords of a client with no LinkedIn row (D-P4-5): empty until the seed writes them. */
  linkedin_starter_keywords: { items: [], version: null, source: null, sha256: null, seeded_at: null },
  /**
   * Overlap sharing (134): off, no client, preview only. Sharing happens only
   * inside a pool (clientPool). since: the go-live time; batches before it are
   * never looked at, and with none set the share step looks at nothing.
   */
  overlap_sharing: {
    enabled: false,
    tags: [],
    mode: "preview",
    pools: { cleaning: ["Cleaning", "Canada Cleaning"] },
    isolated_tag_suffixes: ["-OS"],
    push_tags: [],
    push_every_minutes: 15,
    push_max_per_job: 1000,
    push_max_per_day: 2000,
    held_retry_days: 7,
    write_tags: false,
    tag_rows_per_day: 20000,
    since: null,
    wait_location_minutes: 180,
    recheck_days: 7,
  },
  /** The weekly top-up (135): the flag pass off, no pulls; a budget of 25,000 credits a week in all and per client. */
  weekly_topup: {
    enabled: false,
    client_types: ["Cleaning", "Canada Cleaning"],
    default_minimum: 500,
    pull_mode: "off",
    pull_tags: [],
    weekly_credits: 25000,
    client_weekly_credits: 25000,
    max_pull_size: 1000,
    pulls_per_day: 3,
  },
  /** Never-contact inboxes (136): off; the filter is null until the seed reads it from the Clay originals. */
  never_contact_inboxes: {
    enabled: false,
    pattern: null,
    source: null,
    sha256: null,
    read_at: null,
    rows_per_day: 5000,
    chunk_rows: 500,
  },
  /**
   * The scraper cards job (143): off, dry run, every 15 minutes. On, the worker
   * keeps each client's GMaps scraper card on its inbound URL only
   * (scripts/lib/enrich/scraper-cards.mjs). tags: when not empty, only these
   * clients are looked at (a pilot). hold_tags: clients put back as the job
   * found them and then left alone.
   */
  scraper_cards: { enabled: false, mode: "dry_run", every_minutes: 15, tags: [], hold_tags: [] },
});

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const wholeIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const numberIn = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const bool = (v, d) => (typeof v === "boolean" ? v : d);
const whole = (v, lo, hi, d) => (wholeIn(v, lo, hi) ? v : d);
const amount = (v, lo, hi, d) => (numberIn(v, lo, hi) ? v : d);
const objectOr = (v) => (isObject(v) ? v : {});

/** A text setting: trimmed, at most max characters, else null. */
function textOrNull(v, max) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && t.length <= max ? t : null;
}

/** A client tag as client_tags holds it: trimmed, upper case. */
export function normTag(tag) {
  return String(tag ?? "").trim().toUpperCase();
}

/** A switch's client list: tags upper case, once each. "*" is kept only where a switch allows it (fit_gate). */
function tagsOf(v, { star = false } = {}) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const t of v) {
    if (typeof t !== "string") continue;
    const tag = normTag(t);
    if (!tag || tag.length > 64 || out.includes(tag)) continue;
    if (tag === "*" && !star) continue;
    out.push(tag);
    if (out.length >= 2000) break;
  }
  return out;
}

/** One model setting checked: { model, reasoning_effort?, max_searches? }, or null when it isn't usable. */
export function cleanModelSetting(v) {
  if (!isObject(v) || typeof v.model !== "string" || !MODEL_ID.test(v.model)) return null;
  const out = { model: v.model };
  const effort = v.reasoning_effort;
  if (typeof effort === "string" && REASONING_EFFORTS.includes(effort) && !(effort === "minimal" && LUNA_MODEL.test(v.model))) {
    out.reasoning_effort = effort;
  }
  if (wholeIn(v.max_searches, 1, 5)) out.max_searches = v.max_searches;
  return out;
}

/**
 * The prices the OpenAI caps count, dollars per 1M tokens (in, out) and per
 * web search call. A stored entry replaces the default for its model; a model
 * with no valid entry keeps the default, so the caps never count a known model
 * as free.
 */
function pricesOf(v) {
  const d = SETTINGS_DEFAULTS.spend_caps.openai_prices;
  const stored = objectOr(v);
  const out = { web_search_call: amount(stored.web_search_call, 0, 1, d.web_search_call) };
  const models = new Set([...Object.keys(d), ...Object.keys(stored)].filter((k) => k !== "web_search_call"));
  for (const m of models) {
    if (!MODEL_ID.test(m)) continue;
    const s = stored[m];
    if (isObject(s) && numberIn(s.in, 0, 1000) && numberIn(s.out, 0, 1000)) {
      out[m] = { in: s.in, out: s.out, ...(wholeIn(s.search_tokens, 0, 1_000_000) ? { search_tokens: s.search_tokens } : {}) };
    } else if (d[m]) {
      out[m] = { ...d[m] };
    }
  }
  return out;
}

/**
 * The daily caps of the email finders, Enrichley and AnyAPI as stored: each a
 * whole number of calls from 0 to VENDOR_CALLS_MAX. A missing or invalid one
 * reads as 0, so a vendor with no number set makes no call.
 *
 * @param {unknown} v  spend_caps.vendor_calls_per_day as stored
 * @returns {{ findymail: number, prospeo: number, anymail_finder: number, enrichley: number, anyapi: number }}
 */
function vendorCapsOf(v) {
  const stored = objectOr(v);
  const d = SETTINGS_DEFAULTS.spend_caps.vendor_calls_per_day;
  return /** @type {any} */ (Object.fromEntries(VENDOR_CAP_KEYS.map((k) => [k, whole(stored[k], 0, VENDOR_CALLS_MAX, d[k])])));
}

/**
 * The settings sheet's vendor caps checked for a save (the save path of
 * PUT /api/companies/settings): an object with every key of VENDOR_CAP_KEYS,
 * each a whole number from 0 to VENDOR_CALLS_MAX. Anything else is refused
 * with its reason, never quietly replaced, as the route refuses every other
 * setting. 0 means no call is allowed. A key of VENDOR_CAPS_ADDED (AnyAPI)
 * may be left out, by a sheet opened before it existed: it is then left out
 * of the value, and the caller keeps what is stored.
 *
 * @param {unknown} input
 * @returns {{ value: { findymail: number, prospeo: number, anymail_finder: number, enrichley: number, anyapi?: number } | null, errors: string[] }}
 */
export function cleanVendorCaps(input) {
  if (!isObject(input)) {
    return { value: null, errors: ["Daily calls of the email finders, Enrichley and AnyAPI: must be a number for each of them."] };
  }
  const v = /** @type {Record<string, unknown>} */ (input);
  const errors = [];
  /** @type {Record<string, number>} */
  const out = {};
  for (const k of VENDOR_CAP_KEYS) {
    if (v[k] === undefined && VENDOR_CAPS_ADDED.includes(k)) continue;
    if (wholeIn(v[k], 0, VENDOR_CALLS_MAX)) out[k] = /** @type {number} */ (v[k]);
    else errors.push(`${VENDOR_CAP_LABELS[k]} calls a day must be a whole number from 0 to ${VENDOR_CALLS_MAX.toLocaleString("en-US")}.`);
  }
  return errors.length ? { value: null, errors } : { value: /** @type {any} */ (out), errors };
}

// ── The settings sheet's edits for sharing, the top-up and never-contact inboxes ──
// Each cleanX(input) checks one row as the sheet sends it and answers
// { value, errors }: the row to merge over what is stored, or every reason it
// was refused. Nothing is quietly replaced, as PUT /api/companies/settings
// refuses every other setting.

const fmt = (n) => Number(n).toLocaleString("en-US");

/** The checks one cleanX() shares: each pushes its reason and returns a value of the right type. */
function checks(errors) {
  return {
    flag(v, label) {
      if (typeof v !== "boolean") errors.push(`${label} must be on or off.`);
      return v === true;
    },
    num(v, lo, hi, label) {
      if (wholeIn(v, lo, hi)) return /** @type {number} */ (v);
      errors.push(`${label} must be a whole number from ${fmt(lo)} to ${fmt(hi)}.`);
      return lo;
    },
    tags(v, label) {
      if (!Array.isArray(v)) {
        errors.push(`${label}: the client list must be a list of tags.`);
        return [];
      }
      const out = [];
      const bad = [];
      for (const x of v) {
        const t = typeof x === "string" ? normTag(x) : "";
        if (!t) continue;
        if (!TAG_TEXT.test(t)) bad.push(String(x).slice(0, 40));
        else if (!out.includes(t)) out.push(t);
      }
      if (bad.length) errors.push(`${label}: ${bad.slice(0, 5).join(", ")} ${bad.length === 1 ? "is not a client tag" : "are not client tags"}.`);
      if (out.length > 2000) errors.push(`${label}: at most 2,000 clients.`);
      return out;
    },
    types(v, label, { min = 0, max = 20 } = {}) {
      if (!Array.isArray(v)) {
        errors.push(`${label} must be a list of client types.`);
        return [];
      }
      const out = [];
      for (const x of v) {
        const t = typeof x === "string" ? x.trim() : "";
        if (!t || t.length > 60) {
          errors.push(`${label}: each client type must be 1 to 60 characters.`);
          return [];
        }
        if (!out.some((y) => normTag(y) === normTag(t))) out.push(t);
      }
      if (out.length < min || out.length > max) errors.push(`${label}: ${min ? `${min} to ${max}` : `at most ${max}`} client types.`);
      return out;
    },
  };
}

/**
 * The overlap_sharing row checked for a save. Switching sharing on with no
 * go-live time set starts it now: batches imported before then are never
 * shared. Every client on push_tags must be on tags too.
 *
 * @param {unknown} input
 * @param {{ previous?: Partial<OverlapSharing> | null, now?: Date }} [opts]  previous: the row as read before this save
 * @returns {{ value: OverlapSharing | null, errors: string[] }}
 */
export function cleanOverlapSharing(input, { previous = null, now = new Date() } = {}) {
  if (!isObject(input)) return { value: null, errors: ["Overlap sharing: must be the switch and its settings."] };
  const v = /** @type {Record<string, unknown>} */ (input);
  const errors = [];
  const c = checks(errors);
  const enabled = c.flag(v.enabled, "Overlap sharing");
  const tags = c.tags(v.tags, "Overlap sharing");
  if (!SHARE_MODES.includes(/** @type {any} */ (v.mode))) errors.push("Overlap sharing's mode must be preview or apply.");
  /** @type {Record<string, string[]>} */
  const pools = {};
  if (!isObject(v.pools)) {
    errors.push("Sharing pools: must be named lists of client types.");
  } else {
    const names = Object.keys(/** @type {object} */ (v.pools)).sort();
    if (names.length > 10) errors.push("Sharing pools: at most 10 pools.");
    const owner = new Map();
    for (const name of names) {
      if (!POOL_NAME.test(name)) {
        errors.push(`Sharing pools: "${name.slice(0, 40)}" is not a pool name (lower-case letters, digits and _, starting with a letter).`);
        continue;
      }
      const types = c.types(/** @type {Record<string, unknown>} */ (v.pools)[name], `Sharing pool ${name}`, { min: 1, max: 20 });
      for (const t of types) {
        const k = normTag(t);
        if (owner.has(k)) errors.push(`Sharing pools: the client type ${t} is in both ${owner.get(k)} and ${name}.`);
        else owner.set(k, name);
      }
      pools[name] = types;
    }
  }
  const suffixes = [];
  if (!Array.isArray(v.isolated_tag_suffixes)) {
    errors.push("Isolated tag endings: must be a list.");
  } else {
    for (const x of v.isolated_tag_suffixes) {
      const s = typeof x === "string" ? normTag(x) : "";
      if (!SUFFIX_TEXT.test(s)) errors.push(`Isolated tag endings: ${String(x).slice(0, 20) || "(blank)"} must be 1 to 16 letters, digits, _, & or -.`);
      else if (!suffixes.includes(s)) suffixes.push(s);
    }
    if (suffixes.length > 20) errors.push("Isolated tag endings: at most 20.");
  }
  const pushTags = c.tags(v.push_tags, "Pushed automatically");
  const off = pushTags.filter((t) => !tags.includes(t));
  if (off.length) errors.push(`Pushed automatically: ${off.slice(0, 5).join(", ")} must be on the sharing list too.`);
  let since = null;
  if (v.since !== null && v.since !== undefined && v.since !== "") {
    since = isoOrNull(v.since);
    if (!since) errors.push("Sharing's go-live time must be a date and time, or empty.");
  }
  if (enabled && !since && previous?.enabled !== true) since = now.toISOString();
  const value = {
    enabled,
    tags,
    mode: v.mode === "apply" ? "apply" : "preview",
    pools,
    isolated_tag_suffixes: suffixes,
    push_tags: pushTags,
    push_every_minutes: c.num(v.push_every_minutes, 5, 1440, "Minutes between a client's share pushes"),
    push_max_per_job: c.num(v.push_max_per_job, 1, 25_000, "Most shares pushed to a client from one import"),
    push_max_per_day: c.num(v.push_max_per_day, 1, 100_000, "Most shares pushed to a client a day"),
    held_retry_days: c.num(v.held_retry_days, 0, 30, "Days a held share is tried again"),
    write_tags: c.flag(v.write_tags, "Writing the receiving client's tag on shared leads"),
    tag_rows_per_day: c.num(v.tag_rows_per_day, 0, 200_000, "Tags written a day"),
    since,
    wait_location_minutes: c.num(v.wait_location_minutes, 30, 1440, "Minutes a share waits for places"),
    recheck_days: c.num(v.recheck_days, 0, 30, "Days leads with no usable place are looked at again"),
  };
  return errors.length ? { value: null, errors } : { value: /** @type {OverlapSharing} */ (value), errors };
}

/**
 * The weekly_topup row checked for a save.
 *
 * @param {unknown} input
 * @returns {{ value: WeeklyTopup | null, errors: string[] }}
 */
export function cleanWeeklyTopup(input) {
  if (!isObject(input)) return { value: null, errors: ["Weekly top-up: must be the switch and its settings."] };
  const v = /** @type {Record<string, unknown>} */ (input);
  const errors = [];
  const c = checks(errors);
  if (!TOPUP_PULL_MODES.includes(/** @type {any} */ (v.pull_mode))) errors.push("Top-up pulls must be off, prepare or auto.");
  const value = {
    enabled: c.flag(v.enabled, "The weekly top-up"),
    client_types: c.types(v.client_types, "The top-up's client types", { min: 1, max: 10 }),
    default_minimum: c.num(v.default_minimum, 1, 100_000, "The default minimum of good leads a place"),
    pull_mode: TOPUP_PULL_MODES.includes(/** @type {any} */ (v.pull_mode)) ? /** @type {WeeklyTopup["pull_mode"]} */ (v.pull_mode) : "off",
    pull_tags: c.tags(v.pull_tags, "Top-up pulls"),
    weekly_credits: c.num(v.weekly_credits, 0, 1_000_000, "AI Ark credits a week for top-up pulls"),
    client_weekly_credits: c.num(v.client_weekly_credits, 0, 1_000_000, "AI Ark credits a week for one client's top-up pulls"),
    max_pull_size: c.num(v.max_pull_size, 1, 10_000, "The largest top-up pull"),
    pulls_per_day: c.num(v.pulls_per_day, 0, 4, "New top-up pulls a day"),
  };
  return errors.length ? { value: null, errors } : { value, errors };
}

/**
 * The never_contact_inboxes row's editable part checked for a save: the
 * switch and the pace. The filter itself (pattern, source, sha256, read_at)
 * is written only by the seed and never taken from the sheet; the route keeps
 * it as stored. It can be switched on only while the filter is loaded.
 *
 * @param {unknown} input
 * @param {unknown} stored  the never_contact_inboxes value as stored
 * @returns {{ value: { enabled: boolean, rows_per_day: number, chunk_rows: number } | null, errors: string[] }}
 */
export function cleanNeverContactInboxes(input, stored) {
  if (!isObject(input)) return { value: null, errors: ["Never-contact inboxes: must be the switch and its pace."] };
  const v = /** @type {Record<string, unknown>} */ (input);
  const errors = [];
  const c = checks(errors);
  const value = {
    enabled: c.flag(v.enabled, "Never-contact inboxes"),
    rows_per_day: c.num(v.rows_per_day, 0, 100_000, "General inboxes marked never contact a day"),
    chunk_rows: c.num(v.chunk_rows, 1, 2000, "General inboxes marked in one step"),
  };
  if (value.enabled && inboxPatternOf(stored) === null) {
    errors.push("Never-contact inboxes: the Clay General inboxes filter is not loaded, so they cannot be switched on. Run the seed first.");
  }
  return errors.length ? { value: null, errors } : { value, errors };
}

/**
 * @typedef {{ enabled: boolean, mode: "dry_run" | "apply", every_minutes: number, tags: string[], hold_tags: string[] }} ScraperCards
 */

/**
 * The scraper cards switch as the Clay tab's Inbound URLs sheet sends it
 * ({ enabled?, mode?, every_minutes?, tags?, hold_tags? }), checked. Anything
 * left out keeps its stored value, so saving the client lists alone never
 * changes the switch.
 *
 * @param {unknown} input
 * @param {unknown} stored  the scraper_cards value as stored
 * @returns {{ value: ScraperCards | null, errors: string[] }}
 */
export function cleanScraperCards(input, stored) {
  if (!isObject(input)) return { value: null, errors: ["Scraper cards: must be the switch, its mode or its client lists."] };
  const v = /** @type {Record<string, unknown>} */ (input);
  const before = scraperCardsFrom(stored);
  const errors = [];
  const c = checks(errors);
  const enabled = v.enabled === undefined ? before.enabled : c.flag(v.enabled, "Scraper cards");
  const mode = v.mode === undefined ? before.mode : SCRAPER_CARD_MODES.includes(/** @type {string} */ (v.mode)) ? /** @type {"dry_run" | "apply"} */ (v.mode) : null;
  if (!mode) errors.push(`Scraper cards: the mode must be ${SCRAPER_CARD_MODES.join(" or ")}.`);
  const every_minutes = v.every_minutes === undefined ? before.every_minutes : c.num(v.every_minutes, 5, 1440, "Scraper cards: minutes between runs");
  const tags = v.tags === undefined ? before.tags : c.tags(v.tags, "Scraper cards' clients");
  const hold_tags = v.hold_tags === undefined ? before.hold_tags : c.tags(v.hold_tags, "Scraper cards' held clients");
  return errors.length
    ? { value: null, errors }
    : { value: { enabled, mode: /** @type {"dry_run" | "apply"} */ (mode), every_minutes, tags, hold_tags }, errors };
}

/**
 * The scraper cards setting as stored, laid over the defaults: a mode it does
 * not know reads as dry_run, so a typo can never apply.
 *
 * @param {unknown} v
 * @returns {ScraperCards}
 */
export function scraperCardsFrom(v) {
  const s = objectOr(v);
  const d = SETTINGS_DEFAULTS.scraper_cards;
  return {
    enabled: bool(s.enabled, d.enabled),
    mode: s.mode === "apply" ? "apply" : "dry_run",
    every_minutes: whole(s.every_minutes, 5, 1440, d.every_minutes),
    tags: tagsOf(s.tags),
    hold_tags: tagsOf(s.hold_tags),
  };
}

/**
 * @typedef {{ run_size: number, recheck_days: number, batch_ids: number, query_chars: number, state_guard: boolean }} ClayAtCompanies
 * @typedef {{ enabled: boolean, tags: string[], check_in: number, ceiling: number, page_size: number, keep_days: number, remake_max: number,
 *             disk_line_gib: number }} ClayCount
 * @typedef {{ enabled: boolean, tags: string[], page_size: number, people_per_company: number, reserve_pct: number,
 *             run_sizes: { people: number, companies: number }, query_chars: number, exclude_max: number,
 *             people_company_lookup: boolean, at_companies: ClayAtCompanies, count: ClayCount }} ClaySearch
 */

/**
 * The Clay count's settings (clay_search.count, C10 step 2, migration 166; not
 * seeded) as stored, each laid over its default on its own: a value of the
 * wrong type or out of range reads as its default, and a block that isn't one
 * reads as the defaults. A check-in over the ceiling reads as the ceiling (a
 * count stops at its ceiling whatever its check-in says). The counts' switch
 * and client list (C10 step 4) read as off with no client unless stored, as
 * every spending switch's do.
 *
 * @param {unknown} v  clay_search.count as stored
 * @returns {ClayCount}
 */
export function clayCountFrom(v) {
  const n = objectOr(v);
  const d = SETTINGS_DEFAULTS.clay_search.count;
  const C = CLAY_SEARCH_RANGES.count;
  const ceiling = whole(n.ceiling, C.ceiling.min, C.ceiling.max, d.ceiling);
  return {
    enabled: bool(n.enabled, d.enabled),
    tags: tagsOf(n.tags),
    check_in: Math.min(whole(n.check_in, C.check_in.min, C.check_in.max, d.check_in), ceiling),
    ceiling,
    page_size: whole(n.page_size, C.page_size.min, C.page_size.max, d.page_size),
    keep_days: whole(n.keep_days, C.keep_days.min, C.keep_days.max, d.keep_days),
    remake_max: whole(n.remake_max, C.remake_max.min, C.remake_max.max, d.remake_max),
    disk_line_gib: whole(n.disk_line_gib, C.disk_line_gib.min, C.disk_line_gib.max, d.disk_line_gib),
  };
}

/**
 * The Clay searches' setting as stored (migration 158), laid over the
 * defaults field by field: a value of the wrong type or out of range reads as
 * its default, and a missing row reads as off with no client. Run 2's numbers
 * (at_companies, 161) and the count's (count, 166: clayCountFrom) read the
 * same way, each on its own.
 *
 * @param {unknown} v
 * @returns {ClaySearch}
 */
export function claySearchFrom(v) {
  const s = objectOr(v);
  const d = SETTINGS_DEFAULTS.clay_search;
  const R = CLAY_SEARCH_RANGES;
  const sizes = objectOr(s.run_sizes);
  const at = objectOr(s.at_companies);
  const A = R.at_companies;
  return {
    enabled: bool(s.enabled, d.enabled),
    tags: tagsOf(s.tags),
    page_size: whole(s.page_size, R.page_size.min, R.page_size.max, d.page_size),
    people_per_company: whole(s.people_per_company, R.people_per_company.min, R.people_per_company.max, d.people_per_company),
    reserve_pct: whole(s.reserve_pct, R.reserve_pct.min, R.reserve_pct.max, d.reserve_pct),
    run_sizes: {
      people: whole(sizes.people, R.run_size.min, R.run_size.max, d.run_sizes.people),
      companies: whole(sizes.companies, R.run_size.min, R.run_size.max, d.run_sizes.companies),
    },
    query_chars: whole(s.query_chars, R.query_chars.min, R.query_chars.max, d.query_chars),
    exclude_max: whole(s.exclude_max, R.exclude_max.min, R.exclude_max.max, d.exclude_max),
    people_company_lookup: bool(s.people_company_lookup, d.people_company_lookup),
    at_companies: {
      run_size: whole(at.run_size, A.run_size.min, A.run_size.max, d.at_companies.run_size),
      recheck_days: whole(at.recheck_days, A.recheck_days.min, A.recheck_days.max, d.at_companies.recheck_days),
      batch_ids: whole(at.batch_ids, A.batch_ids.min, A.batch_ids.max, d.at_companies.batch_ids),
      query_chars: whole(at.query_chars, A.query_chars.min, A.query_chars.max, d.at_companies.query_chars),
      state_guard: bool(at.state_guard, d.at_companies.state_guard),
    },
    count: clayCountFrom(s.count),
  };
}

/** The count's settings in a save's words (cleanClaySearch's reasons, and their order): its switch and client list, then its numbers. */
export const CLAY_COUNT_LABELS = Object.freeze({
  enabled: "Clay counts",
  tags: "Clay counts",
  check_in: "Clay counts: the results a count reads before it asks to go on",
  ceiling: "Clay counts: the most one count reads",
  page_size: "Clay counts: results a page",
  keep_days: "Clay counts: the days a counted record is kept for later pulls",
  remake_max: "Clay counts: the most a dropped search may have read to be read again",
  disk_line_gib: "Clay counts: the disk line (GiB of the database and its WAL)",
});

/**
 * The settings sheet's edits of the Clay searches, checked for a save. A
 * field left out keeps its stored value (so an older sheet changes nothing it
 * doesn't show); a field sent must be valid, or the save is refused with its
 * reason, never quietly replaced. The count's numbers (count, 166) the same
 * way, each on its own, and its check-in may not be over its ceiling.
 *
 * @param {unknown} input
 * @param {unknown} stored  the clay_search value as stored (or undefined before 158)
 * @returns {{ value: ClaySearch | null, errors: string[] }}
 */
export function cleanClaySearch(input, stored) {
  if (!isObject(input)) return { value: null, errors: ["Clay searches: must be the switch, its client list and its numbers."] };
  const v = /** @type {Record<string, unknown>} */ (input);
  const before = claySearchFrom(stored);
  const errors = [];
  const c = checks(errors);
  const R = CLAY_SEARCH_RANGES;
  const pick = (key, read) => (v[key] === undefined ? before[key] : read(v[key]));
  let sizes = before.run_sizes;
  if (v.run_sizes !== undefined) {
    if (!isObject(v.run_sizes)) {
      errors.push("Clay searches: the lead runs' sizes must be a number of people and a number of companies.");
    } else {
      const rs = /** @type {Record<string, unknown>} */ (v.run_sizes);
      sizes = {
        people: rs.people === undefined ? before.run_sizes.people : c.num(rs.people, R.run_size.min, R.run_size.max, "Clay searches: a lead run's people"),
        companies: rs.companies === undefined ? before.run_sizes.companies : c.num(rs.companies, R.run_size.min, R.run_size.max, "Clay searches: a lead run's companies"),
      };
    }
  }
  // Run 2's numbers (161): each field left out keeps its stored value.
  let at = before.at_companies;
  if (v.at_companies !== undefined) {
    if (!isObject(v.at_companies)) {
      errors.push(
        "Clay searches: run 2's settings must be its size in a lead run, the days before a company is asked again, the companies a query, its longest query and the state guard."
      );
    } else {
      const a = /** @type {Record<string, unknown>} */ (v.at_companies);
      const A = R.at_companies;
      const was = before.at_companies;
      at = {
        run_size: a.run_size === undefined ? was.run_size : c.num(a.run_size, A.run_size.min, A.run_size.max, "Clay searches: run 2's size in a lead run (0: no run 2)"),
        recheck_days: a.recheck_days === undefined
          ? was.recheck_days
          : c.num(a.recheck_days, A.recheck_days.min, A.recheck_days.max, "Clay searches: the days before run 2 asks about a company again"),
        batch_ids: a.batch_ids === undefined ? was.batch_ids : c.num(a.batch_ids, A.batch_ids.min, A.batch_ids.max, "Clay searches: the companies in one run-2 query"),
        query_chars: a.query_chars === undefined
          ? was.query_chars
          : c.num(a.query_chars, A.query_chars.min, A.query_chars.max, "Clay searches: run 2's longest query (characters)"),
        state_guard: a.state_guard === undefined ? was.state_guard : c.flag(a.state_guard, "Clay searches: keeping run 2 to the client's own states"),
      };
    }
  }
  // The count's settings (166; its switch and client list, C10 step 4): each field left out keeps its stored value;
  // the check-in no more than the ceiling.
  let count = before.count;
  if (v.count !== undefined) {
    if (!isObject(v.count)) {
      errors.push(
        "Clay counts: the count's settings must be its switch and client list, the results it reads before it asks to go on, the most it reads, its page size, the days a counted record is kept, the most a dropped search may have read to be read again and the disk line."
      );
    } else {
      const n = /** @type {Record<string, unknown>} */ (v.count);
      const C = R.count;
      const was = before.count;
      const num = (/** @type {"check_in" | "ceiling" | "page_size" | "keep_days" | "remake_max" | "disk_line_gib"} */ k) =>
        n[k] === undefined ? was[k] : c.num(n[k], C[k].min, C[k].max, CLAY_COUNT_LABELS[k]);
      const before0 = errors.length;
      count = {
        enabled: n.enabled === undefined ? was.enabled : c.flag(n.enabled, CLAY_COUNT_LABELS.enabled),
        tags: n.tags === undefined ? was.tags : c.tags(n.tags, CLAY_COUNT_LABELS.tags),
        check_in: num("check_in"), ceiling: num("ceiling"), page_size: num("page_size"), keep_days: num("keep_days"), remake_max: num("remake_max"),
        disk_line_gib: num("disk_line_gib"),
      };
      if (errors.length === before0 && count.check_in > count.ceiling) {
        errors.push(`${CLAY_COUNT_LABELS.check_in} (${fmt(count.check_in)}) must be no more than the most one count reads (${fmt(count.ceiling)}).`);
      }
    }
  }
  /** @type {ClaySearch} */
  const value = {
    enabled: pick("enabled", (x) => c.flag(x, "Clay searches")),
    tags: pick("tags", (x) => c.tags(x, "Clay searches")),
    page_size: pick("page_size", (x) => c.num(x, R.page_size.min, R.page_size.max, "Clay searches: results a page")),
    people_per_company: pick("people_per_company", (x) => c.num(x, R.people_per_company.min, R.people_per_company.max, "Clay searches: people a company")),
    reserve_pct: pick("reserve_pct", (x) => c.num(x, R.reserve_pct.min, R.reserve_pct.max, "Clay searches: the share of results kept back (per cent)")),
    run_sizes: sizes,
    query_chars: pick("query_chars", (x) => c.num(x, R.query_chars.min, R.query_chars.max, "Clay searches: the longest query (characters)")),
    exclude_max: pick("exclude_max", (x) => c.num(x, R.exclude_max.min, R.exclude_max.max, "Clay searches: held records left out in a query")),
    people_company_lookup: pick("people_company_lookup", (x) => c.flag(x, "Clay searches: fetching each person's company from Clay")),
    at_companies: at,
    count,
  };
  return errors.length ? { value: null, errors } : { value, errors };
}

/**
 * The starter list of excluded keywords (enrich_settings.linkedin_starter_keywords)
 * as the LinkedIn seed wrote it: the items trimmed, once each (case aside), at
 * most 120 characters each and 2,000 in all; anything malformed reads as not
 * loaded (no items). The resolver (scripts/lib/aiark/linkedin-settings.mjs)
 * and settingsFrom() share this reading.
 *
 * @param {unknown} v
 * @returns {{ items: string[], version: number | null, source: string | null, sha256: string | null, seeded_at: string | null }}
 */
export function starterFrom(v) {
  const s = objectOr(v);
  const items = [];
  const seen = new Set();
  for (const x of Array.isArray(s.items) ? s.items : []) {
    if (typeof x !== "string") continue;
    const t = x.replace(/\s+/g, " ").trim();
    if (!t || t.length > KEYWORD_MAX || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    items.push(t);
    if (items.length >= STARTER_MAX) break;
  }
  return {
    items,
    version: wholeIn(s.version, 1, 1_000_000) ? s.version : null,
    source: textOrNull(s.source, 300),
    sha256: typeof s.sha256 === "string" && /^[0-9a-f]{64}$/.test(s.sha256) ? s.sha256 : null,
    seeded_at: textOrNull(s.seeded_at, 64),
  };
}

/** A text value that is a date and time: its ISO form, else null. */
function isoOrNull(v) {
  if (typeof v !== "string" || !v.trim() || v.length > 64) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * The sharing pools as stored: a name (POOL_NAME) for each list of client
 * types, the types trimmed (any case when matched). Not an object: the
 * default pools. An object holds only what is valid in it, maybe nothing
 * (then every client is isolated). As fn_client_pool_value() reads them (134).
 *
 * @param {unknown} v
 * @returns {Record<string, string[]>}
 */
function poolsOf(v) {
  if (!isObject(v)) return { cleaning: [...SETTINGS_DEFAULTS.overlap_sharing.pools.cleaning] };
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const name of Object.keys(v).sort()) {
    const list = /** @type {Record<string, unknown>} */ (v)[name];
    if (!POOL_NAME.test(name) || !Array.isArray(list)) continue;
    const types = [];
    for (const x of list) {
      if (typeof x !== "string") continue;
      const t = x.trim();
      if (t && !types.some((y) => normTag(y) === normTag(t))) types.push(t);
    }
    out[name] = types;
  }
  return out;
}

/** overlap_sharing.isolated_tag_suffixes as stored: trimmed, upper case, once each. Not a list: the default ["-OS"]. */
function suffixesOf(v) {
  if (!Array.isArray(v)) return [...SETTINGS_DEFAULTS.overlap_sharing.isolated_tag_suffixes];
  return [...new Set(v.filter((s) => typeof s === "string").map(normTag).filter(Boolean))];
}

/** A list of client types: trimmed, once each (any case). Not a list: null, so the caller's default applies. */
function typesOf(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const t = x.trim();
    if (t && !out.some((y) => normTag(y) === normTag(t))) out.push(t);
  }
  return out;
}

/** Is this client type on the list? Trimmed, in any case. */
export function typeListed(list, clientType) {
  const t = normTag(clientType);
  return Boolean(t) && Array.isArray(list) && list.some((x) => typeof x === "string" && normTag(x) === t);
}

/**
 * never_contact_inboxes.pattern when it can be used, else null ("not
 * loaded"): text of 1 to INBOX_PATTERN_MAX characters in INBOX_PATTERN_SHAPE
 * whose sha256 is the stored sha256. As fn_never_contact_inbox_pattern_value()
 * (136), so the page, the coverage count, the share step and the writer agree.
 *
 * @param {unknown} v  the never_contact_inboxes value as stored
 * @returns {string | null}
 */
export function inboxPatternOf(v) {
  if (!isObject(v)) return null;
  const s = /** @type {Record<string, unknown>} */ (v);
  if (typeof s.pattern !== "string" || typeof s.sha256 !== "string") return null;
  const p = s.pattern;
  if (p.length < 1 || p.length > INBOX_PATTERN_MAX || !INBOX_PATTERN_SHAPE.test(p)) return null;
  return sha256Hex(p) === s.sha256 ? p : null;
}

/**
 * The sharing pool of a client: null when it is isolated (it never receives a
 * share and its imports are never shared). A tag that ends in one of
 * overlap_sharing.isolated_tag_suffixes is isolated; otherwise the client's
 * type, trimmed and in any case, is looked for in each pool, the pools taken
 * by name in code point order, and the first pool that lists it is the one.
 * No type, or a type in no pool: isolated. The SQL twin is
 * fn_client_pool_value(settings, tag, type) (134).
 *
 * @param {Pick<PipelineSettings, "overlap_sharing"> | null | undefined} settings  settingsFrom()'s value
 * @param {string | null | undefined} tag
 * @param {string | null | undefined} clientType  client_tags.client_type
 * @returns {string | null}
 */
export function clientPool(settings, tag, clientType) {
  const os = settings?.overlap_sharing ?? {
    pools: poolsOf(undefined),
    isolated_tag_suffixes: suffixesOf(undefined),
  };
  const t = normTag(tag);
  if (!t) return null;
  if (os.isolated_tag_suffixes.some((s) => s && t.endsWith(s))) return null;
  const ty = normTag(clientType);
  if (!ty) return null;
  for (const name of Object.keys(os.pools).sort()) {
    if (os.pools[name].some((x) => normTag(x) === ty)) return name;
  }
  return null;
}

/** people_tracks as the seed wrote it, or null when it is missing or malformed (people runs then refuse). */
function tracksOf(v) {
  if (!isObject(v) || !Array.isArray(v.order)) return null;
  const order = v.order.filter((t) => TRACKS.includes(t));
  if (order.length !== TRACKS.length || new Set(order).size !== TRACKS.length) return null;
  const out = { order };
  for (const t of TRACKS) {
    const x = v[t];
    if (!isObject(x) || !Array.isArray(x.phrases)) return null;
    const phrases = x.phrases.filter((p) => typeof p === "string" && p.trim()).map((p) => p.trim());
    if (!phrases.length) return null;
    out[t] = { phrases, from: Array.isArray(x.from) ? x.from.filter((f) => typeof f === "string") : [] };
  }
  return out;
}

/**
 * @typedef {{ model: string, reasoning_effort?: string, max_searches?: number }} ModelSetting
 * @typedef {{ in: number, out: number, search_tokens?: number }} ModelPrice
 * @typedef {{ order: string[], operations: { phrases: string[], from: string[] },
 *             facility_office: { phrases: string[], from: string[] }, ceo: { phrases: string[], from: string[] } }} PeopleTracks
 * @typedef {{ variant?: string, clientType?: string }} FlagContext
 *   variant: the originals variant the client's tables compile from ("default" or the client's own);
 *   clientType: client_tags.client_type, for fit_gate
 * @typedef {{
 *   company_pipeline: { enabled: boolean, tags: string[], max_pull_size: number, linkedin_profile_reads: boolean,
 *                       inboxes_per_company: number, min_balance: number,
 *                       memory_days: { website: number, email: number, nothing_found: number },
 *                       duplicates: { enabled: boolean, tags: string[] }, general_search_days: number,
 *                       bulk_write_limit_gib: number },
 *   people_pipeline: { enabled: boolean, tags: string[], auto_buy: boolean, ai_searches: boolean, ids_per_search: number,
 *                      pages_per_search: number, tries_per_track: number, max_people_per_run: number, recheck_days: number,
 *                      skip_company_when_held: boolean, min_balance: number },
 *   personalisation: { enabled: boolean, tags: string[], shared_text_ok: boolean },
 *   spend_caps: { reoon_checks_per_day: number, openai_usd_per_day: { pipeline: number, fit: number },
 *                 vendor_calls_per_day: { findymail: number, prospeo: number, anymail_finder: number, enrichley: number, anyapi: number },
 *                 openai_prices: Record<string, any> },
 *   models: Record<string, ModelSetting | null>,
 *   people_tracks: PeopleTracks | null,
 *   fit_rule: { prompt: string | null, version: string | null },
 *   fit_scoring: { enabled: boolean, batch_size: number, calls_in_flight: number },
 *   promotion: { promote_to_leads: boolean, tags: string[], min_fit_score: number, batch_max: number,
 *                require_question: boolean, source_label: string, auto_push: boolean },
 *   fit_gate: { enabled: boolean, tags: string[], threshold: number, client_types: string[], require_scored: boolean },
 *   fit_gate_refresh: { pending: boolean, since: string | null },
 *   linkedin_sources: { enabled: boolean, tags: string[], people_per_company: number },
 *   aiark_clay_lists: { enabled: boolean, tags: string[] },
 *   facebook_emails: { enabled: boolean, tags: string[], search: boolean },
 *   clay_search: ClaySearch,
 *   linkedin_starter_keywords: { items: string[], version: number | null, source: string | null, sha256: string | null, seeded_at: string | null },
 *   overlap_sharing: OverlapSharing,
 *   weekly_topup: WeeklyTopup,
 *   never_contact_inboxes: NeverContactInboxes,
 *   scraper_cards: { enabled: boolean, mode: "dry_run" | "apply", every_minutes: number, tags: string[], hold_tags: string[] },
 *   flagOn: (name: string, tag: string, ctx?: FlagContext) => boolean,
 * }} PipelineSettings
 * @typedef {{ enabled: boolean, tags: string[], mode: "preview" | "apply", pools: Record<string, string[]>,
 *             isolated_tag_suffixes: string[], push_tags: string[], push_every_minutes: number, push_max_per_job: number,
 *             push_max_per_day: number, held_retry_days: number, write_tags: boolean, tag_rows_per_day: number,
 *             since: string | null, wait_location_minutes: number, recheck_days: number }} OverlapSharing
 * @typedef {{ enabled: boolean, client_types: string[], default_minimum: number, pull_mode: "off" | "prepare" | "auto",
 *             pull_tags: string[], weekly_credits: number, client_weekly_credits: number, max_pull_size: number,
 *             pulls_per_day: number }} WeeklyTopup
 * @typedef {{ enabled: boolean, pattern: string | null, source: string | null, sha256: string | null, read_at: string | null,
 *             rows_per_day: number, chunk_rows: number }} NeverContactInboxes
 *   pattern: null unless usable (inboxPatternOf); sha256 and source belong to it and are null with it.
 *   spend_caps.openai_prices: { web_search_call: number, [model]: ModelPrice }
 */

/**
 * The settings as stored (rows: [{ key, value }]) laid over the defaults.
 * Exported for the Companies tab's routes and the tests.
 *
 * @param {Array<{ key: string, value: any }> | null | undefined} rows
 * @returns {PipelineSettings}
 */
export function settingsFrom(rows) {
  const byKey = new Map((rows ?? []).map((r) => [r.key, r.value]));
  const D = SETTINGS_DEFAULTS;

  const cp = objectOr(byKey.get("company_pipeline"));
  const days = objectOr(cp.memory_days);
  // 164: the duplicate check is a switch with its client list ({enabled, tags}); anything else stored there reads as off.
  const dup = objectOr(cp.duplicates);
  const RR = COMPANY_RECORD_RANGES;
  const company_pipeline = {
    enabled: bool(cp.enabled, D.company_pipeline.enabled),
    tags: tagsOf(cp.tags),
    max_pull_size: whole(cp.max_pull_size, 1, 10_000, D.company_pipeline.max_pull_size),
    linkedin_profile_reads: bool(cp.linkedin_profile_reads, D.company_pipeline.linkedin_profile_reads),
    inboxes_per_company: whole(cp.inboxes_per_company, 1, 30, D.company_pipeline.inboxes_per_company),
    min_balance: amount(cp.min_balance, 0, 1_000_000, D.company_pipeline.min_balance),
    memory_days: Object.fromEntries(
      Object.entries(D.company_pipeline.memory_days).map(([k, v]) => [k, whole(days[k], 1, 3650, v)])
    ),
    duplicates: { enabled: bool(dup.enabled, D.company_pipeline.duplicates.enabled), tags: tagsOf(dup.tags) },
    general_search_days: whole(cp.general_search_days, RR.general_search_days.min, RR.general_search_days.max, D.company_pipeline.general_search_days),
    bulk_write_limit_gib: amount(cp.bulk_write_limit_gib, RR.bulk_write_limit_gib.min, RR.bulk_write_limit_gib.max, D.company_pipeline.bulk_write_limit_gib),
  };

  const pp = objectOr(byKey.get("people_pipeline"));
  const dp = D.people_pipeline;
  const people_pipeline = {
    enabled: bool(pp.enabled, dp.enabled),
    tags: tagsOf(pp.tags),
    auto_buy: bool(pp.auto_buy, dp.auto_buy),
    ai_searches: bool(pp.ai_searches, dp.ai_searches),
    ids_per_search: whole(pp.ids_per_search, 1, 300, dp.ids_per_search),
    pages_per_search: whole(pp.pages_per_search, 1, 20, dp.pages_per_search),
    tries_per_track: whole(pp.tries_per_track, 1, 10, dp.tries_per_track),
    max_people_per_run: whole(pp.max_people_per_run, 1, 10_000, dp.max_people_per_run),
    recheck_days: whole(pp.recheck_days, 1, 365, dp.recheck_days),
    skip_company_when_held: bool(pp.skip_company_when_held, dp.skip_company_when_held),
    min_balance: amount(pp.min_balance, 0, 1_000_000, dp.min_balance),
  };

  const ps = objectOr(byKey.get("personalisation"));
  const personalisation = {
    enabled: bool(ps.enabled, D.personalisation.enabled),
    tags: tagsOf(ps.tags),
    shared_text_ok: bool(ps.shared_text_ok, D.personalisation.shared_text_ok),
  };

  const sc = objectOr(byKey.get("spend_caps"));
  const usd = objectOr(sc.openai_usd_per_day);
  const spend_caps = {
    reoon_checks_per_day: whole(sc.reoon_checks_per_day, 0, 100_000, D.spend_caps.reoon_checks_per_day),
    openai_usd_per_day: {
      pipeline: amount(usd.pipeline, 0, 10_000, D.spend_caps.openai_usd_per_day.pipeline),
      fit: amount(usd.fit, 0, 10_000, D.spend_caps.openai_usd_per_day.fit),
    },
    vendor_calls_per_day: vendorCapsOf(sc.vendor_calls_per_day),
    openai_prices: pricesOf(sc.openai_prices),
  };

  // A stored models row is taken as it is, key by key: a model set to null, or
  // to something that isn't a model id, is unset, and ai_web says so. A key the
  // row doesn't hold takes its default.
  const storedModels = byKey.get("models");
  /** @type {Record<string, ModelSetting | null>} */
  const models = {};
  for (const k of MODEL_SETTINGS) {
    models[k] = isObject(storedModels) && k in storedModels ? cleanModelSetting(storedModels[k]) : cleanModelSetting(D.models[k]);
  }

  const fr = objectOr(byKey.get("fit_rule"));
  const fit_rule = { prompt: textOrNull(fr.prompt, 20_000), version: textOrNull(fr.version, 40) };

  const fs = objectOr(byKey.get("fit_scoring"));
  const fit_scoring = {
    enabled: bool(fs.enabled, D.fit_scoring.enabled),
    batch_size: whole(fs.batch_size, 1, 50, D.fit_scoring.batch_size),
    calls_in_flight: whole(fs.calls_in_flight, 1, 8, D.fit_scoring.calls_in_flight),
  };

  const pr = objectOr(byKey.get("promotion"));
  const promotion = {
    promote_to_leads: bool(pr.promote_to_leads, D.promotion.promote_to_leads),
    tags: tagsOf(pr.tags),
    min_fit_score: whole(pr.min_fit_score, 1, 5, D.promotion.min_fit_score),
    batch_max: whole(pr.batch_max, 1, 2000, D.promotion.batch_max),
    require_question: bool(pr.require_question, D.promotion.require_question),
    source_label: textOrNull(pr.source_label, 80) ?? D.promotion.source_label,
    auto_push: bool(pr.auto_push, D.promotion.auto_push),
  };

  const fg = objectOr(byKey.get("fit_gate"));
  const types = Array.isArray(fg.client_types)
    ? [...new Set(fg.client_types.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim()))]
    : null;
  const fit_gate = {
    enabled: bool(fg.enabled, D.fit_gate.enabled),
    tags: tagsOf(fg.tags, { star: true }),
    threshold: whole(fg.threshold, 1, 5, D.fit_gate.threshold),
    client_types: types ?? [...D.fit_gate.client_types],
    require_scored: bool(fg.require_scored, D.fit_gate.require_scored),
  };

  const rf = objectOr(byKey.get("fit_gate_refresh"));
  const fit_gate_refresh = { pending: bool(rf.pending, false), since: textOrNull(rf.since, 64) };

  const ls = objectOr(byKey.get("linkedin_sources"));
  const linkedin_sources = {
    enabled: bool(ls.enabled, D.linkedin_sources.enabled),
    tags: tagsOf(ls.tags),
    people_per_company: whole(ls.people_per_company, 1, 100, D.linkedin_sources.people_per_company),
  };

  const cl = objectOr(byKey.get("aiark_clay_lists"));
  const aiark_clay_lists = { enabled: bool(cl.enabled, D.aiark_clay_lists.enabled), tags: tagsOf(cl.tags) };

  // C8: a missing row reads as off, with no client. The page search (free links first) is on only when stored as true:
  // a missing key, or any other value, reads as off (fails closed: a search is a paid call).
  const fe = objectOr(byKey.get("facebook_emails"));
  const facebook_emails = { enabled: bool(fe.enabled, D.facebook_emails.enabled), tags: tagsOf(fe.tags), search: fe.search === true };

  const os = objectOr(byKey.get("overlap_sharing"));
  const dos = D.overlap_sharing;
  /** @type {OverlapSharing} */
  const overlap_sharing = {
    enabled: bool(os.enabled, dos.enabled),
    tags: tagsOf(os.tags),
    mode: os.mode === "apply" ? "apply" : "preview",
    pools: poolsOf(os.pools),
    isolated_tag_suffixes: suffixesOf(os.isolated_tag_suffixes),
    push_tags: tagsOf(os.push_tags),
    push_every_minutes: whole(os.push_every_minutes, 5, 1440, dos.push_every_minutes),
    push_max_per_job: whole(os.push_max_per_job, 1, 25_000, dos.push_max_per_job),
    push_max_per_day: whole(os.push_max_per_day, 1, 100_000, dos.push_max_per_day),
    held_retry_days: whole(os.held_retry_days, 0, 30, dos.held_retry_days),
    write_tags: bool(os.write_tags, dos.write_tags),
    tag_rows_per_day: whole(os.tag_rows_per_day, 0, 200_000, dos.tag_rows_per_day),
    since: isoOrNull(os.since),
    wait_location_minutes: whole(os.wait_location_minutes, 30, 1440, dos.wait_location_minutes),
    recheck_days: whole(os.recheck_days, 0, 30, dos.recheck_days),
  };

  const wt = objectOr(byKey.get("weekly_topup"));
  const dwt = D.weekly_topup;
  /** @type {WeeklyTopup} */
  const weekly_topup = {
    enabled: bool(wt.enabled, dwt.enabled),
    client_types: typesOf(wt.client_types) ?? [...dwt.client_types],
    default_minimum: whole(wt.default_minimum, 1, 100_000, dwt.default_minimum),
    pull_mode: TOPUP_PULL_MODES.includes(wt.pull_mode) ? wt.pull_mode : "off",
    pull_tags: tagsOf(wt.pull_tags),
    weekly_credits: whole(wt.weekly_credits, 0, 1_000_000, dwt.weekly_credits),
    client_weekly_credits: whole(wt.client_weekly_credits, 0, 1_000_000, dwt.client_weekly_credits),
    max_pull_size: whole(wt.max_pull_size, 1, 10_000, dwt.max_pull_size),
    pulls_per_day: whole(wt.pulls_per_day, 0, 4, dwt.pulls_per_day),
  };

  const nc = objectOr(byKey.get("never_contact_inboxes"));
  const dnc = D.never_contact_inboxes;
  const pattern = inboxPatternOf(nc);
  /** @type {NeverContactInboxes} */
  const never_contact_inboxes = {
    enabled: bool(nc.enabled, dnc.enabled),
    pattern,
    source: pattern ? textOrNull(nc.source, 300) : null,
    sha256: pattern ? /** @type {string} */ (nc.sha256) : null,
    read_at: pattern ? isoOrNull(nc.read_at) : null,
    rows_per_day: whole(nc.rows_per_day, 0, 100_000, dnc.rows_per_day),
    chunk_rows: whole(nc.chunk_rows, 1, 2000, dnc.chunk_rows),
  };

  const settings = {
    company_pipeline,
    people_pipeline,
    personalisation,
    spend_caps,
    models,
    people_tracks: tracksOf(byKey.get("people_tracks")),
    fit_rule,
    fit_scoring,
    promotion,
    fit_gate,
    fit_gate_refresh,
    linkedin_sources,
    aiark_clay_lists,
    facebook_emails,
    clay_search: claySearchFrom(byKey.get("clay_search")),
    linkedin_starter_keywords: starterFrom(byKey.get("linkedin_starter_keywords")),
    overlap_sharing,
    weekly_topup,
    never_contact_inboxes,
    scraper_cards: scraperCardsFrom(byKey.get("scraper_cards")),
    /** @type {(name: string, tag: string, ctx?: FlagContext) => boolean} */
    flagOn: (name, tag, ctx) => flagOn(settings, name, tag, ctx),
  };
  return settings;
}

/**
 * Is a switch on for this client? On, and the client on its list.
 *   company_pipeline        enabled, tag on company_pipeline.tags (pulls)
 *   linkedin_profile_reads  company_pipeline on for the client, and linkedin_profile_reads (C#50, P#27)
 *   people_pipeline         enabled, tag on people_pipeline.tags
 *   ai_searches             people_pipeline on for the client, and ai_searches (C#41, C#48, C#50, C#56)
 *   auto_buy                people_pipeline on for the client, and auto_buy
 *   personalisation         enabled, tag on personalisation.tags, and the client's own originals
 *                           loaded (ctx.variant other than "default") unless shared_text_ok.
 *                           Without ctx.variant the client counts as on the default variant.
 *   promotion               promote_to_leads, tag on promotion.tags
 *   promotion_push          promotion on for the client, and promotion.auto_push (the leads a round
 *                           adds are pushed into the client's campaigns, migration 140)
 *   fit_gate                enabled, tag (or "*") on fit_gate.tags, and ctx.clientType on
 *                           fit_gate.client_types; false without ctx.clientType. The SQL
 *                           fn_fit_gate_applies(tag) (migration 126) is what the gate itself reads.
 *   fit_scoring             enabled (no client list: scores are shared by every client)
 *   linkedin_sources        enabled, tag on linkedin_sources.tags (the one LinkedIn switch, D-P4-7)
 *   linkedin_companies      company_pipeline and linkedin_sources both on for the client (LinkedIn company pulls)
 *   linkedin_people         people_pipeline and linkedin_sources both on for the client (LinkedIn people runs)
 *   overlap_sharing         enabled, tag on overlap_sharing.tags (as a source and as a receiver);
 *                           SQL twin fn_overlap_sharing_on(tag) (134). Pools are clientPool()'s.
 *   share_push              overlap_sharing on for the client, and the tag on overlap_sharing.push_tags
 *                           (its applied shares, and own top-up leads, are pushed into its campaigns)
 *   share_tag_writes        overlap_sharing enabled and write_tags (no client list: the paced tag writer)
 *   weekly_topup            enabled, and ctx.clientType on weekly_topup.client_types (trimmed, any case);
 *                           false without ctx.clientType (the flag pass)
 *   topup_pull              weekly_topup on for the client, pull_mode prepare or auto, tag on pull_tags
 *   never_contact_inboxes   enabled, and the filter loaded (inboxPatternOf; no client list)
 *   aiark_clay_lists        enabled, tag on aiark_clay_lists.tags: the client's AI Ark searches use its
 *                           own Clay lists while nothing is saved on the AI Ark tab (P3)
 *   clay_search             enabled, tag on clay_search.tags (the Clay searches' one switch, 158)
 *   clay_companies          company_pipeline and clay_search both on for the client (Find Companies from LinkedIn (Clay))
 *   clay_people             people_pipeline, company_pipeline and clay_search all on for the client (Find People from
 *                           LinkedIn (Clay): each person's company row is worked by the company pipeline)
 *   clay_count              clay_search on for the client, and the counts' own switch on with the client on its list
 *                           (clay_search.count.enabled and .tags, C10 step 4): a Clay count may start, keep counting or
 *                           be continued (each still needs the pipelines its kind needs: refusals.mjs claySwitchRefusal)
 *   company_duplicates      company_pipeline.duplicates enabled, tag on its tags (164): the "Duplicate of" step, the
 *                           engine's gate on duplicates, and C7 sharing a recorded answer between rows of a company.
 *                           Not tied to company pulls (it never starts a paid step). SQL twin:
 *                           fn_enrich_switch_value_on(value -> 'duplicates', tag) on the company_pipeline row (129)
 *   facebook_emails         company_pipeline on for the client, facebook_emails enabled and the tag on its tags (C8):
 *                           the six Facebook steps of a Companies (pipeline) row, and the email searches' page read
 *                           recording the Facebook links it finds
 *   facebook_search         facebook_emails on for the client and facebook_emails.search true (free links first): the
 *                           Facebook page search (AnyAPI) of a row with no free link; off, it is never sent and only a
 *                           free link's page is read
 * An unknown name throws, so a typo can't read as "off" silently.
 *
 * @param {Omit<PipelineSettings, "flagOn"> | PipelineSettings} settings  settingsFrom()'s value
 * @param {string} name
 * @param {string} tag
 * @param {FlagContext} [ctx]
 * @returns {boolean}
 */
export function flagOn(settings, name, tag, ctx = {}) {
  const t = normTag(tag);
  const listed = (tags) => Array.isArray(tags) && tags.includes(t);
  const s = settings;
  switch (name) {
    case "company_pipeline":
      return Boolean(t) && s.company_pipeline.enabled === true && listed(s.company_pipeline.tags);
    case "linkedin_profile_reads":
      return flagOn(s, "company_pipeline", t) && s.company_pipeline.linkedin_profile_reads === true;
    case "people_pipeline":
      return Boolean(t) && s.people_pipeline.enabled === true && listed(s.people_pipeline.tags);
    case "ai_searches":
      return flagOn(s, "people_pipeline", t) && s.people_pipeline.ai_searches === true;
    case "auto_buy":
      return flagOn(s, "people_pipeline", t) && s.people_pipeline.auto_buy === true;
    case "personalisation": {
      if (!(Boolean(t) && s.personalisation.enabled === true && listed(s.personalisation.tags))) return false;
      const variant = ctx?.variant ?? "default";
      return variant !== "default" || s.personalisation.shared_text_ok === true;
    }
    case "promotion":
      return Boolean(t) && s.promotion.promote_to_leads === true && listed(s.promotion.tags);
    case "promotion_push":
      // Fails closed on a settings object made before 140 (no auto_push key).
      return flagOn(s, "promotion", t) && s.promotion.auto_push === true;
    case "fit_gate":
      return (
        Boolean(t) &&
        s.fit_gate.enabled === true &&
        (listed(s.fit_gate.tags) || s.fit_gate.tags.includes("*")) &&
        typeof ctx?.clientType === "string" &&
        s.fit_gate.client_types.includes(ctx.clientType)
      );
    case "fit_scoring":
      return s.fit_scoring.enabled === true;
    case "linkedin_sources":
      // Fail closed on a settings object made before 128 (no linkedin_sources key).
      return Boolean(t) && s.linkedin_sources?.enabled === true && listed(s.linkedin_sources?.tags);
    case "linkedin_companies":
      return flagOn(s, "company_pipeline", t) && flagOn(s, "linkedin_sources", t);
    case "linkedin_people":
      return flagOn(s, "people_pipeline", t) && flagOn(s, "linkedin_sources", t);
    // The five below fail closed on a settings object made before 134 to 136 (no such key).
    case "overlap_sharing":
      return Boolean(t) && s.overlap_sharing?.enabled === true && listed(s.overlap_sharing?.tags);
    case "share_push":
      return flagOn(s, "overlap_sharing", t) && listed(s.overlap_sharing?.push_tags);
    case "share_tag_writes":
      return s.overlap_sharing?.enabled === true && s.overlap_sharing?.write_tags === true;
    case "weekly_topup":
      return (
        s.weekly_topup?.enabled === true &&
        typeof ctx?.clientType === "string" &&
        typeListed(s.weekly_topup?.client_types, ctx.clientType)
      );
    case "topup_pull":
      return (
        Boolean(t) &&
        flagOn(s, "weekly_topup", t, ctx) &&
        (s.weekly_topup?.pull_mode === "prepare" || s.weekly_topup?.pull_mode === "auto") &&
        listed(s.weekly_topup?.pull_tags)
      );
    case "never_contact_inboxes":
      return s.never_contact_inboxes?.enabled === true && typeof s.never_contact_inboxes?.pattern === "string";
    case "aiark_clay_lists":
      // Fails closed on a settings object made before P3 (no aiark_clay_lists key).
      return Boolean(t) && s.aiark_clay_lists?.enabled === true && listed(s.aiark_clay_lists?.tags);
    case "clay_search":
      // Fails closed on a settings object made before 158 (no clay_search key).
      return Boolean(t) && s.clay_search?.enabled === true && listed(s.clay_search?.tags);
    case "clay_companies":
      return flagOn(s, "company_pipeline", t) && flagOn(s, "clay_search", t);
    case "clay_people":
      return flagOn(s, "people_pipeline", t) && flagOn(s, "company_pipeline", t) && flagOn(s, "clay_search", t);
    case "clay_count":
      // Fails closed on a settings object made before C10 step 4 (no count switch).
      return flagOn(s, "clay_search", t) && s.clay_search?.count?.enabled === true && listed(s.clay_search?.count?.tags);
    case "company_duplicates":
      // Fails closed on a settings object made before 164 (no duplicates key).
      return Boolean(t) && s.company_pipeline?.duplicates?.enabled === true && listed(s.company_pipeline?.duplicates?.tags);
    case "facebook_emails":
      // Fails closed on a settings object made before C8 (no facebook_emails key).
      return Boolean(t) && flagOn(s, "company_pipeline", t) && s.facebook_emails?.enabled === true && listed(s.facebook_emails?.tags);
    case "facebook_search":
      // Fails closed on a settings object made before the search key (free links first): only true is on.
      return flagOn(s, "facebook_emails", t) && s.facebook_emails?.search === true;
    default:
      throw new Error(`Unknown switch "${name}"`);
  }
}

let cache = null; // { at, value }

/**
 * The settings, read from enrich_settings at most every 30 seconds. Before
 * migration 124 is applied (no such table) the defaults apply, which keep the
 * pipeline switched off.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ maxAgeMs?: number }} [opts]
 * @returns {Promise<PipelineSettings>}
 */
export async function readSettings(db, { maxAgeMs = TTL_MS } = {}) {
  if (cache && Date.now() - cache.at < maxAgeMs) return cache.value;
  let rows = [];
  try {
    ({ rows } = await db.query(`SELECT key, value FROM enrich_settings`));
  } catch (e) {
    if (e?.code !== "42P01") throw e; // undefined_table: migration 124 not applied yet
  }
  const value = settingsFrom(rows);
  cache = { at: Date.now(), value };
  return value;
}

/** For tests, and after the settings route saves: the next read goes to the database. */
export function resetSettingsCache() {
  cache = null;
}
