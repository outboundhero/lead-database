// Shapes shared by the Companies tab's routes and its page.

import type { ClayNotSent, ClayRenamed, EmployeeBand, Readiness, RunMode } from "@/lib/aiark/types";
import type { RowStatus } from "@/lib/enrich/types";
import type { LinkedinPlanView, PullSource } from "@/lib/linkedin/types";

export type CompanyRunStatus = "queued" | "running" | "done" | "stopped" | "error" | "cancelled";
export const ACTIVE_RUN_STATUSES: CompanyRunStatus[] = ["queued", "running"];

/**
 * What a company pull asks AI Ark for besides the client's rules: the size and
 * industries saved on the AI Ark tab (client_people_filters), or a cleaning
 * client's standard ones while nothing is saved.
 */
export interface CompanyFilters {
  employee_bands: EmployeeBand[];
  industries: string[];
  exclude_industries: string[];
}

/** What AI Ark would be asked, as buildCompanyRequests reports it. */
export interface CompanyPlanReport {
  locations: {
    total: number;
    sent: number;
    requests: number;
    examples: string[];
    dropped: { entry: unknown; why: string; exclude?: boolean }[];
  };
  excludeLocations?: { total: number; sent: number };
  /**
   * standard: how many of them are the cleaning clients' standard keywords; list and checkedAfter (with the
   * built-in competitors list): how many the list adds, and how many the search can't hold (checked after the pull).
   */
  excludeTerms?: { total: number; sent: number; standard?: number; list?: number; checkedAfter?: number };
  /** The built-in competitors list the search leaves out (cleaning clients): terms in it, added beside the others. */
  competitors?: { name: string; from: "database" | "fallback"; terms: number; added: number };
  excludeCompanyTypes?: string[];
  bands?: EmployeeBand[];
  industries?: number;
  excludeIndustries?: number;
  /** The industries to find and to leave out, as AI Ark is sent them. */
  industryValues?: string[];
  excludeIndustryValues?: string[];
  commercialCleaning?: boolean;
}

export interface CompanyPlan {
  /** One Company Search per group of places. */
  searches: number;
  report: CompanyPlanReport;
  notes: string[];
  /** Nothing can be counted or pulled until these are fixed. */
  blockers: string[];
  /** A count is fine; a pull is not. */
  pullBlockers: string[];
  /** The first search's body, exactly as it would be sent. */
  example: object | null;
  /**
   * Every place the searches ask for and every place they leave out, once each, as AI Ark is sent them (a search
   * sends at most 300 left out). For the page only: never stored on a pull.
   */
  placeList?: string[];
  excludePlaceList?: string[];
}

// ── Settings (enrich_settings, migrations 124 and 125) ──────────────────────

/** The original Clay AI steps, one model setting each (enrich_settings.models), in the templates' order. */
export type ModelStep =
  | "companys_website"
  | "email_extraction_claygent"
  | "email_extraction_claygent_2"
  | "company_decision_maker_facilities_1_claygent"
  | "company_decision_maker_facilities_2_claygent"
  | "company_decision_maker_location_company_check"
  | "company_decision_maker_ceo_claygent"
  | "current_employer"
  | "people_claygent"
  | "people_question_ai"
  | "inbox_first_name_ai"
  | "inbox_claygent"
  | "inbox_question_ai";

/** tool: "web" for the Claygent steps (they get the web search tool and a cap on tool calls), "none" for the plain AI steps. */
export const MODEL_STEPS: { key: ModelStep; label: string; hint: string; tool: "web" | "none"; table: "Companies" | "People" | "General" }[] = [
  { key: "companys_website", label: "Company's website", hint: "Finds the website when AI Ark gave no domain.", tool: "web", table: "Companies" },
  { key: "email_extraction_claygent", label: "Email search, first", hint: "Looks for the office's general emails on its website.", tool: "web", table: "Companies" },
  { key: "email_extraction_claygent_2", label: "Email search, second", hint: "Runs when the first search found nothing usable.", tool: "web", table: "Companies" },
  { key: "company_decision_maker_facilities_1_claygent", label: "Decision maker: operations", hint: "AI search for the operations track, only when AI Ark found nobody (AI searches switch).", tool: "web", table: "Companies" },
  { key: "company_decision_maker_facilities_2_claygent", label: "Decision maker: facility and office", hint: "AI search for the facility and office track (AI searches switch).", tool: "web", table: "Companies" },
  { key: "company_decision_maker_location_company_check", label: "Decision maker: location check", hint: "Reads a LinkedIn profile (LinkedIn profile reads switch).", tool: "web", table: "Companies" },
  { key: "company_decision_maker_ceo_claygent", label: "Decision maker: CEO or owner", hint: "AI search for the CEO or owner track, only when AI Ark found nobody (AI searches switch).", tool: "web", table: "Companies" },
  { key: "current_employer", label: "Current employer", hint: "Reads a person's LinkedIn profile (LinkedIn profile reads switch).", tool: "web", table: "People" },
  { key: "people_claygent", label: "Personalisation research (people)", hint: "Personalisation switch.", tool: "web", table: "People" },
  { key: "people_question_ai", label: "Personalisation question (people)", hint: "Personalisation switch. No web search.", tool: "none", table: "People" },
  { key: "inbox_first_name_ai", label: "First name (inboxes)", hint: "Guesses a first name from a general inbox's address, with Clay's examples. No web search.", tool: "none", table: "General" },
  { key: "inbox_claygent", label: "Personalisation research (inboxes)", hint: "Personalisation switch.", tool: "web", table: "General" },
  { key: "inbox_question_ai", label: "Personalisation question (inboxes)", hint: "Personalisation switch. No web search.", tool: "none", table: "General" },
];

/**
 * The email finders, Enrichley and AnyAPI (C8: the Facebook steps), each with
 * a daily cap of paid calls (spend_caps.vendor_calls_per_day, migration 129),
 * in the order and with the names of scripts/lib/enrich/settings.mjs
 * (VENDOR_CAP_KEYS, VENDOR_CAP_LABELS). 0, the default, means not set: no
 * call is made and those steps wait.
 */
export type VendorCapKey = "findymail" | "prospeo" | "anymail_finder" | "enrichley" | "anyapi";
export type VendorCalls = Record<VendorCapKey, number>;
export const VENDOR_CAPS: { key: VendorCapKey; label: string; hint: string }[] = [
  { key: "findymail", label: "Findymail", hint: "Finds a person's email by name or LinkedIn." },
  { key: "prospeo", label: "Prospeo", hint: "Finds a person's email by name or LinkedIn." },
  { key: "anymail_finder", label: "Anymail Finder", hint: "Finds and checks a person's email." },
  { key: "enrichley", label: "Enrichley", hint: "Checks a general inbox or a person's email." },
  { key: "anyapi", label: "AnyAPI", hint: "Facebook page reads, and page searches while those are on (Facebook emails switch). At most $0.0012 a call." },
];

/** The reasoning efforts the settings sheet takes. Left out, none is sent. A Luna model refuses "minimal". */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface ModelSetting {
  model: string;
  /** Sent to OpenAI only when set. */
  reasoning_effort?: Effort;
  /** Sent as max_tool_calls for a step with the web search tool. */
  max_searches?: number;
}

export interface ModelPrice {
  in: number;
  out: number;
  search_tokens?: number;
}

/** The pipeline's settings as the worker reads them (scripts/lib/enrich/settings.mjs settingsFrom), the parts this tab shows. */
export interface PipelineSettings {
  company_pipeline: {
    enabled: boolean;
    tags: string[];
    max_pull_size: number;
    linkedin_profile_reads: boolean;
    inboxes_per_company: number;
    min_balance: number;
    /** How long paid answers are reused, in days. Not edited on the sheet. */
    memory_days: { website: number; email: number; nothing_found: number };
    /**
     * The duplicate check (C6, migration 164): a later row with the same name, city and state at the same street as an
     * earlier row of the same client, or at a street whose rows share a website of their own with its, makes no paid
     * step (rows at streets with different websites, or none, are different companies; a row with no street joins while
     * the name is one company there, else the rows with no street are a company of their own, worked too); C7 shares a
     * recorded search between rows of one company (the same street, or streets joined by the same website) only for
     * these clients. Ships off, no client. Shown read-only on the sheet; its saves keep it as stored.
     */
    duplicates: { enabled: boolean; tags: string[] };
    /** Days a company's general email is not searched again (C7, 164); 0: never skipped, still recorded. Read-only on the sheet. */
    general_search_days: number;
    /** The bulk scripts' writes refuse to start while the database and its WAL take this many GiB or more (164). Read-only on the sheet. */
    bulk_write_limit_gib: number;
  };
  people_pipeline: {
    enabled: boolean;
    tags: string[];
    auto_buy: boolean;
    ai_searches: boolean;
    ids_per_search: number;
    pages_per_search: number;
    tries_per_track: number;
    max_people_per_run: number;
    recheck_days: number;
    skip_company_when_held: boolean;
    min_balance: number;
  };
  personalisation: { enabled: boolean; tags: string[]; shared_text_ok: boolean };
  spend_caps: {
    reoon_checks_per_day: number;
    openai_usd_per_day: { pipeline: number; fit: number };
    /** Paid calls a day of each email finder and Enrichley; 0 is not set, and those steps wait. */
    vendor_calls_per_day: VendorCalls;
    /** Dollars per 1M tokens per model, and web_search_call per search. Not edited on the sheet. */
    openai_prices: Record<string, ModelPrice | number>;
  };
  /** One entry per AI step; fit_score (phase 3) is kept as stored. Null: the step is unset and does not run. */
  models: Record<ModelStep, ModelSetting | null> & Record<string, ModelSetting | null>;
  /**
   * The LinkedIn searches (migration 128): one switch with its client list, and the most people a LinkedIn
   * people run buys at one company. A company search also needs company pulls on for the client, a people
   * search people runs.
   */
  linkedin_sources: { enabled: boolean; tags: string[]; people_per_company: number };
  /**
   * Clay lists in AI Ark searches (P3, no migration: a missing row reads as off): for the listed clients, the AI Ark
   * people and company searches use their own Clay lists while nothing is saved on the AI Ark tab. Ships off.
   */
  aiark_clay_lists: { enabled: boolean; tags: string[] };
  /**
   * Facebook emails (C8, no migration: a missing row reads as off): for the listed clients whose company pulls are on,
   * a company the email chain found no address for has its own location's Facebook page found and read through
   * AnyAPI, within the day's AnyAPI calls (vendor_calls_per_day.anyapi). Ships off, no client. search: the page
   * search's own switch (free links first): off unless stored as true, and while off only a link already on the
   * place's listing or the company's own site is read, nothing is searched.
   */
  facebook_emails: { enabled: boolean; tags: string[]; search: boolean };
  /** The Clay searches (migration 158), as settingsFrom reads them. Ships off, no client. */
  clay_search: ClaySearchSettings;
  /** Promotion into leads (migration 126), as settingsFrom reads it. Ships off. Needs no fit score. */
  promotion: PromotionSettings;
  /** Overlap sharing (migration 134), as settingsFrom reads it. Ships off. */
  overlap_sharing: OverlapSharingSettings;
  /** The weekly top-up (migration 135), as settingsFrom reads it. Ships off. */
  weekly_topup: WeeklyTopupSettings;
  /** Never-contact inboxes (migration 136): the switch and pace, and whether the Clay filter is loaded. Never the filter itself. */
  never_contact_inboxes: NeverContactInboxesView;
  /** The database backfill (migration 138), as scripts/lib/backfill/settings.mjs backfillFrom reads it. Ships off. */
  database_backfill: DatabaseBackfillSettings;
  /** Question variables (migration 139), as scripts/lib/questions/settings.mjs questionSettingsFrom reads them. Ships off. */
  question_variables: QuestionVariablesSettings;
  /** New-lead batches (migration 153), as scripts/lib/new-leads/settings.mjs newLeadBatchesFrom reads them. Ships off. */
  new_lead_batches: NewLeadBatchesSettings;
  /** A manager's one pull on the Clay tab (client_runs, 161), as scripts/lib/client-runs/settings.mjs clientRunsFrom reads it. */
  pulls: PullsSettings;
}

/**
 * A manager's pull (the one pull on the Clay tab; client_runs.triggers.pull and client_runs.pull, 161, not seeded: a
 * missing key reads as its default), as the settings sheet shows and saves it: on unless switched off; the size the
 * Pull card starts at and the sizes it offers (1 to 50,000 each, Clay search results plus AI Ark companies; 1 to 8
 * sizes, each larger than the one before); the split of the one size over its four stages (whole per cents adding to
 * 100: a share of 0 skips its stage); and the most hours run 2 waits for the new companies' first pass (1 to 48).
 * The lead runs' own fields in that row are never edited here.
 */
export interface PullsSettings {
  enabled: boolean;
  size: number;
  presets: number[];
  split: { aiark_companies: number; clay_companies: number; run1: number; run2: number };
  first_pass_hours: number;
}

/**
 * The Clay searches (enrich_settings.clay_search, migration 158): "Find
 * Companies from LinkedIn (Clay)" and "Find People from LinkedIn (Clay)". One
 * switch with its client list (companies also need company pulls on for the
 * client; people need people runs and company pulls), and how they ask Clay:
 * results a page (Clay allows 500 a call on paid plans, 50 on Free and Trial),
 * the most people kept at one company, the share of the workspace's period
 * results a pull never goes under (15%: the one limit, no other cap), the lead
 * runs' Clay step sizes, the longest query and the most held records left out
 * inside one, and whether each person's company is fetched from Clay (1 result
 * each) or built from their job (free). Ships off. at_companies (161, not
 * seeded) holds run 2's numbers, "Find People from LinkedIn (Clay): at its
 * companies"; count (C10 step 2, migration 166, not seeded) the Clay count's.
 */
export interface ClaySearchSettings {
  enabled: boolean;
  tags: string[];
  page_size: number;
  people_per_company: number;
  reserve_pct: number;
  run_sizes: { people: number; companies: number };
  query_chars: number;
  exclude_max: number;
  people_company_lookup: boolean;
  at_companies: ClayAtCompaniesSettings;
  count: ClayCountSettings;
}

/**
 * The Clay count's settings (clay_search.count, C10 step 2, migration 166; a
 * missing key reads as these defaults): the counts' own switch and client
 * list (C10 step 4: off, no client, so no count starts until an admin
 * switches counts on for a client; a count also needs the Clay searches on
 * for it); the results a count reads before it stops, at the end of the
 * search it is on, to ask to go on (25,000; 1 to 50,000, what one pull
 * reads); the most one count reads in all (200,000; 1 to 1,000,000, and at
 * least the check-in); results a page in a count (500; 1 to 500, Clay's most
 * a call); the days a counted record no add has written stays in the list for
 * a later pull to take first (90; 0 to 365); the most a dropped search may
 * have read to be read again from the top (20,000; 0 to 1,000,000); and the
 * disk line, the GiB of the database and its WAL at which a count is refused
 * and an add waits (118; 1 to 100,000). The sheet shows the switch, its
 * clients, the check-in, the ceiling and the page size; the rest keep what is
 * stored.
 */
export interface ClayCountSettings {
  enabled: boolean;
  tags: string[];
  check_in: number;
  ceiling: number;
  page_size: number;
  keep_days: number;
  remake_max: number;
  disk_line_gib: number;
}

/**
 * Run 2's numbers (clay_search.at_companies, 161; a missing key reads as these
 * defaults): its size in a lead run (200; 0: lead runs make no run 2), the days
 * from when a company settles before it is asked about again (90), the most
 * company domains in one query (100, at most 500: Clay takes 1,000 inline
 * identifiers a query, companies and held addresses together), run 2's own
 * longest query (12,000 characters, 1,000 to 30,000; run 1 keeps query_chars)
 * and whether the query keeps to the client's own states (on).
 */
export interface ClayAtCompaniesSettings {
  run_size: number;
  recheck_days: number;
  batch_ids: number;
  query_chars: number;
  state_guard: boolean;
}

/**
 * New-lead batches (enrich_settings.new_lead_batches, migration 153): on the
 * batch days (UTC), every client that can receive leads (or only the listed
 * ones), minus the clients left out, gets new leads bought from AI Ark for up
 * to usd_per_client dollars, the whole batch at most usd_batch_cap, buying
 * stopping before the AI Ark balance goes under min_balance credits. Dollars
 * become credits at usd_per_credit (AI Ark's price, from its invoice; null:
 * not set, and the switch can't be turned on). first_batch is set by the save
 * when the switch is turned on (the next batch day) and cleared when it is
 * turned off. Preview only plans; live buys. Nothing reads it until step 5.
 */
export interface NewLeadBatchesSettings {
  enabled: boolean;
  mode: "preview" | "live";
  clients: "receivers" | "listed";
  tags: string[];
  exclude_tags: string[];
  usd_per_client: number;
  usd_per_credit: number | null;
  usd_batch_cap: number;
  min_balance: number;
  days: number[];
  start_hour_utc: number;
  first_batch: string | null;
}

/**
 * Question variables (enrich_settings.question_variables, migration 139): the
 * switch and its client list, the question writer's own OpenAI dollars a day
 * (UTC), a new variable's max words, the most web searches of one company's
 * research, and the research and question models (null: the pipeline's
 * research and question models, people_claygent and people_question_ai).
 * concurrency (leads written at once) is not on the sheet and kept as stored.
 */
export interface QuestionVariablesSettings {
  enabled: boolean;
  tags: string[];
  max_words: number;
  research_model: string | null;
  question_model: string | null;
  max_searches: number;
  usd_per_day: number;
  concurrency: number;
}

/** The part of question_variables the settings sheet edits. */
export type QuestionVariablesInput = Omit<QuestionVariablesSettings, "concurrency">;

/**
 * The part of promotion (enrich_settings.promotion, migration 126) the
 * settings sheet edits: the switch and its client list. Pipeline emails go
 * into leads only for a client on the list while it is on. auto_push
 * (migration 140): the leads a round adds are pushed into the listed
 * clients' campaigns; a body without it keeps what is stored.
 */
export interface PromotionInput {
  promote_to_leads: boolean;
  tags: string[];
  auto_push: boolean;
}

/**
 * Promotion as the sheet shows it: the switch and its client list, and, read
 * only, whether a contact needs a question and the leads' source label. The
 * rest of the row (batch_max, and min_fit_score, which promotion no longer
 * reads: fit scoring is kept for v2) is kept as stored.
 */
export interface PromotionSettings extends PromotionInput {
  require_question: boolean;
  source_label: string;
}

/**
 * Overlap sharing (enrich_settings.overlap_sharing, migration 134): the switch
 * and its client list (as a source and as a receiver), preview or apply, the
 * sharing pools (a client shares only inside its pool; a type in no pool, or a
 * tag with an isolated ending, is isolated), the clients whose shares are
 * pushed into their campaigns with the push caps, and the paced tag writes.
 * since: the go-live time; set to now when sharing is switched on without one.
 */
export interface OverlapSharingSettings {
  enabled: boolean;
  tags: string[];
  mode: "preview" | "apply";
  pools: Record<string, string[]>;
  isolated_tag_suffixes: string[];
  push_tags: string[];
  push_every_minutes: number;
  push_max_per_job: number;
  push_max_per_day: number;
  held_retry_days: number;
  write_tags: boolean;
  tag_rows_per_day: number;
  since: string | null;
  wait_location_minutes: number;
  recheck_days: number;
}

/** The weekly top-up (enrich_settings.weekly_topup, migration 135): the flag pass, the default minimum, the pulls and their budget. */
export interface WeeklyTopupSettings {
  enabled: boolean;
  client_types: string[];
  default_minimum: number;
  pull_mode: "off" | "prepare" | "auto";
  pull_tags: string[];
  weekly_credits: number;
  client_weekly_credits: number;
  max_pull_size: number;
  pulls_per_day: number;
}

/**
 * The database backfill (enrich_settings.database_backfill, migration 138): the
 * switch and its client list, preview or apply, the shares a firing may write,
 * the minutes it may work, the days before a place is read again, and whether
 * untagged leads are taken (else only leads of other clients of the pool). Its
 * caps a client a firing and a day are overlap sharing's push caps, and a
 * client also needs overlap sharing's push list for its shares to be written.
 */
export interface DatabaseBackfillSettings {
  enabled: boolean;
  tags: string[];
  mode: "preview" | "apply";
  max_per_run: number;
  max_minutes: number;
  recheck_days: number;
  untagged: boolean;
}

/** The part of never_contact_inboxes the settings sheet edits. The filter is written only by the seed. */
export interface NeverContactInboxesInput {
  enabled: boolean;
  rows_per_day: number;
  chunk_rows: number;
}

/** never_contact_inboxes as the sheet shows it: the filter as loaded or not, its source, read time and the first 12 of its sha256. */
export interface NeverContactInboxesView extends NeverContactInboxesInput {
  filter: { loaded: boolean; source: string | null; read_at: string | null; sha12: string | null };
}

/** The settings as stored, and their version (sent back with a save). */
export interface SettingsState {
  value: PipelineSettings;
  version: string;
}

/** One model step as the pull panel prices it. */
export interface PricedStep {
  key: ModelStep;
  model: string | null;
  searches: number;
}

/** What every manager sees of the settings: the switches, and what the estimates are worked out from. */
export interface PipelineView {
  /** Company pulls switched on (for the clients on their list). */
  enabled: boolean;
  /** The client on the screen is on company_pipeline.tags (null when no client is picked). */
  onList: boolean | null;
  /** The largest pull in the settings: the size of one part of a pull. A bigger pull runs in parts of this size. */
  maxPullSize: number;
  /** The most companies one pull may ask for, in parts (COMPANY_SERIES_MAX). */
  seriesMax: number;
  /** company_pipeline.min_balance: pulls stop before AI Ark's balance goes under it (credits). */
  minBalance: number;
  /** The company row's paid web steps: the website search and the two email searches, at their tool-call caps. */
  steps: PricedStep[];
  inboxesPerCompany: number;
  prices: Record<string, ModelPrice | number>;
}

/** The edits the settings sheet sends (PUT /api/companies/settings). */
export interface SettingsInput {
  company_pipeline: {
    enabled: boolean;
    tags: string[];
    max_pull_size: number;
    linkedin_profile_reads: boolean;
    inboxes_per_company: number;
    min_balance: number;
  };
  people_pipeline: PipelineSettings["people_pipeline"];
  personalisation: PipelineSettings["personalisation"];
  spend_caps: {
    reoon_checks_per_day: number;
    openai_usd_per_day: { pipeline: number; fit: number };
    /** Optional: left out, what is stored is kept. (The route also takes them without AnyAPI's, C8, from a sheet opened before it.) */
    vendor_calls_per_day?: VendorCalls;
  };
  models: Record<ModelStep, { model: string; reasoning_effort: Effort | null; max_searches: number | null }>;
  /** Optional: left out, what is stored is kept. */
  linkedin_sources?: PipelineSettings["linkedin_sources"];
  /** Optional: left out, what is stored is kept; written only when it changes. */
  aiark_clay_lists?: PipelineSettings["aiark_clay_lists"];
  /**
   * Optional (C8): left out, what is stored is kept; written only when it changes. Its search may be left out too (a
   * sheet opened before it): the stored one is kept.
   */
  facebook_emails?: Omit<PipelineSettings["facebook_emails"], "search"> & { search?: boolean };
  /** Optional: left out (or a field of it left out), what is stored is kept; written only when it changes. */
  clay_search?: ClaySearchSettings;
  /** Optional: left out, what is stored is kept; the rest of the promotion row is always kept as stored. */
  promotion?: PromotionInput;
  /** Optional: left out, what is stored is kept. */
  overlap_sharing?: OverlapSharingSettings;
  /** Optional: left out, what is stored is kept. */
  weekly_topup?: WeeklyTopupSettings;
  /** Optional: left out, what is stored is kept; the filter keys are always kept as stored. */
  never_contact_inboxes?: NeverContactInboxesInput;
  /** Optional: left out, what is stored is kept. */
  database_backfill?: DatabaseBackfillSettings;
  /** Optional: left out, what is stored is kept; concurrency is always kept as stored. */
  question_variables?: QuestionVariablesInput;
  /** Optional: left out, what is stored is kept; first_batch is always set by the save, never taken from here. */
  new_lead_batches?: NewLeadBatchesSettings;
  /** Optional: left out, what is stored is kept; written only when it changes, the rest of client_runs kept as stored. */
  pulls?: PullsSettings;
}

// ── Runs, worker and counts ─────────────────────────────────────────────────

/** A pull bigger than the largest pull runs as a chain of parts, each its own pull row (progress.series). */
export interface CompanySeries {
  id: string;
  /** This part's place in the chain, from 1. */
  part: number;
  /** Companies the whole pull asked for. */
  total: number;
  /** Pulled by the parts before this one. */
  before: number;
  /** Credits the parts before this one used. */
  spent?: number;
  /** The size of every part but the last, fixed when the pull started. */
  part_size?: number;
}

export interface CompanyRun {
  id: string;
  client_tag: string;
  mode: RunMode;
  /** Where the companies come from: an AI Ark search of the client's rules, or its LinkedIn search (migration 128). */
  source: PullSource;
  status: CompanyRunStatus;
  size_requested: number;
  table_id: string | null;
  match_count: number | null;
  /** New rows in the client's table, bought or copied. */
  pulled: number;
  /** Of those, copied free from companies an earlier pull bought. */
  from_registry: number;
  /** Returned and paid for again although an earlier pull had bought them. */
  bought_before: number;
  credits_used: number;
  credits_before: number | null;
  credits_after: number | null;
  attempts: number;
  next_run_at: string;
  last_error: string | null;
  stop_reason: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  searches: number;
  created_by_name: string | null;
  /** Set when this pull is one part of a bigger pull. */
  series: CompanySeries | null;
}

export interface CompanyWorker {
  online: boolean;
  secondsAgo: number | null;
  /** The worker advertises company_runs in its heartbeat: without it nothing picks up a company pull. */
  companyRuns: boolean;
  /** The worker advertises people_runs: without it nothing works a people run. */
  peopleRuns: boolean;
  /** The worker advertises linkedin_sources: without it nothing works a LinkedIn pull or people run. */
  linkedin: boolean;
  /** The worker advertises company_parts: without it a pull bigger than the largest pull would stop after its first part. */
  companyParts: boolean;
  /** Provider keys the worker holds (names only). */
  keys: Record<string, boolean>;
  /** The last Reoon balance the worker read for the pipeline's checks. */
  reoon: { daily: number | null; instant: number | null; readAt: string | null } | null;
  /**
   * Clay as the worker's heartbeat says it (info.clay, migration 158's searches): whether CLAY_API_KEY is set on
   * it (never the key), the workspace the key belongs to (read once, free), its data credits (read every 15
   * minutes, free) and why the last free read failed. Null from a worker older than the Clay work.
   */
  clay: {
    key: boolean;
    workspace: { id: string; name: string | null } | null;
    credits: number | null;
    creditsReadAt: string | null;
    error: string | null;
  } | null;
}

export interface CompanyCounts {
  /** The client's Companies table on the Clay tab (made on its first pull). */
  tableId: string | null;
  tableRows: number;
  /** The client's General and People tables (pipeline templates), when made. */
  inboxTableId: string | null;
  peopleTableId: string | null;
  /**
   * Shown on the tab: companies with a usable general or person email, by what each shows (disjoint):
   * both a new general and a new person email, a new general email only, new person emails only, or
   * every usable email already in the database (held).
   */
  listed: { total: number; general: number; people: number; both: number; held: number };
  /** The people runs' people: looked at (candidates), held in the database, bought, and the People rows by verdict. */
  people: { looked: number; held: number; bought: number; approved: number; waiting: number; noEmail: number; rows: number };
  /** The General table's rows by verdict. */
  inboxes: { approved: number; waiting: number; rejected: number; rows: number };
  /** Every worked company, by outcome (enrich_companies.outcome). */
  outcomes: Record<string, number>;
  /** The table's rows by status: queued and running ones are still being worked. */
  rows: Partial<Record<RowStatus, number>>;
}

/**
 * The company filters an AI Ark company search uses, in the one list order (P3): a save on the AI Ark tab, else the
 * client's company Clay lists (defaultsFrom "clay", only while it is on the "Clay lists in AI Ark searches" switch),
 * else the standard cleaning lists (defaultsFrom "cleaning"), else none (any size, any industry). version: the save's
 * updated_at as text, "clay:<the lists' version>" with the Clay lists, else null: sent back with a count or a pull.
 */
export interface CompanyFiltersInUse {
  saved: boolean;
  updatedAt: string | null;
  version: string | null;
  defaultsFrom: "cleaning" | "clay" | null;
  value: CompanyFilters;
  /** With the Clay lists: their values not sent to AI Ark, with why, and the industries sent under AI Ark's own name. */
  clay?: { notSent: ClayNotSent[]; renamed: ClayRenamed[] };
}

export interface CompaniesSetup {
  modes: { live: Readiness; demo: Readiness };
  client: { tag: string; name: string | null; client_type: string | null; status: string | null } | null;
  /** version: the rules' updated_at as text, sent back with a count or a pull. */
  targeting: { updatedAt: string; version: string; places: number; excludePlaces: number; excludeTerms: number } | null;
  filters: CompanyFiltersInUse;
  plan: CompanyPlan | null;
  runs: CompanyRun[];
  counts: CompanyCounts | null;
  worker: CompanyWorker | null;
  pipeline: PipelineView;
  credits: Partial<Record<RunMode, { credits: number | null; error: string | null }>>;
  /** Admins only. */
  settings?: SettingsState | null;
  /** The client's LinkedIn company search (null with no client, or when it can't be read). */
  linkedin: LinkedinPlanView | null;
}

export interface CompanyCountResult {
  mode: RunMode;
  total: number;
  perSearch: number[];
  credits: number;
  sample: { name: string; domain: string | null; place: string | null; employees: string | null; industry: string | null }[];
  /** The versions the count searched with: a pull needs a count made for the versions on screen. */
  rulesVersion: string | null;
  filtersVersion: string | null;
  /** A LinkedIn count: its source and the LinkedIn search's version it counted (AI Ark counts leave both out). */
  source?: PullSource;
  linkedinVersion?: string | null;
}

// ── The list (GET /api/companies/list) ──────────────────────────────────────

export type ListSort = "newest" | "name";
/**
 * Where the first general email was found: the database, AI Ark, the first or second email search (search_1/2 are
 * phase 1's), or the company's own Facebook page (C8; migration 167 lets enrich_companies hold it).
 */
export type FoundBy = "database" | "aiark" | "claygent_1" | "claygent_2" | "search_1" | "search_2" | "facebook";
export const FOUND_BY: FoundBy[] = ["database", "aiark", "claygent_1", "claygent_2", "search_1", "search_2", "facebook"];
export const PAGE_SIZES = [50, 100, 200] as const;
/** The list's "has" filter: companies with a usable person email, or with a usable general email. */
export type ListHas = "people" | "general";
/** Phase 3: the home-office filter (the scorer's flag beside the shared fit score). */
export type ListHome = "yes" | "no";

export interface CompanyRow {
  row_id: number;
  table_id: string;
  company: string | null;
  domain: string | null;
  website: string | null;
  linkedin: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  address: string | null;
  phone: string | null;
  industry: string | null;
  employees: string | null;
  general_email: string | null;
  email_status: "valid" | "catch_all" | null;
  held: boolean;
  found_by: FoundBy | null;
  email_kind: "general" | "named" | null;
  source: string;
  found_at: string;
  /** The pull the row came from; copied: taken free from an earlier pull's companies. */
  run: { id: string; created_at: string; mode: RunMode; copied: boolean } | null;
  /** Usable general emails, general emails waiting for Enrichley, usable new person emails, held person emails, all People rows. */
  general_emails: number;
  general_waiting: number;
  people_emails: number;
  people_held: number;
  people_total: number;
  /** Phase 3: the company's shared fit score (1 to 5), the home-office flag and the scorer's reason; null until scored. */
  fit_score: number | null;
  home_office: boolean | null;
  fit_reason: string | null;
  /**
   * C7 (migration 164): when this company's general email was last searched (its search record), or null: never
   * recorded, or the record's table is not there yet.
   */
  general_searched_at: string | null;
  /** Up to 3 general emails and up to 3 people, best first; the rest open in the contacts list. */
  contacts: { general: Contact[]; people: Contact[] };
}

export interface CompaniesPage {
  rows: CompanyRow[];
  /** The cursor for the next page, or null on the last one. */
  next: string | null;
  /** First page only: the states the client's listed companies are in. */
  states?: { state: string; n: number }[];
}

// ── Contacts (enrich_contacts, migration 125) ───────────────────────────────

export type ContactVerdict = "approved" | "enrichley" | "rejected" | "unchecked" | "held" | "never_contact" | "bounced";
export type Track = "operations" | "facility_office" | "ceo";
export const TRACKS: Track[] = ["operations", "facility_office", "ceo"];
export const TRACK_LABELS: Record<Track, string> = { operations: "Operations", facility_office: "Facility and office", ceo: "CEO or owner" };

/** One General row or People row of a company, as the tab lists it. */
export interface Contact {
  row_id: number;
  table_id: string;
  kind: "general" | "person";
  email: string | null;
  verdict: ContactVerdict | null;
  usable: boolean;
  held: boolean;
  full_name: string | null;
  title: string | null;
  linkedin: string | null;
  track: Track | null;
  /** inbox: database, aiark, claygent_1, claygent_2; person: aiark, facilities_1, facilities_2, ceo */
  found_by: string | null;
  stage: "bought" | "no_email" | "copied" | "found" | null;
  outcome: string;
  city: string | null;
  state: string | null;
}

export interface ContactsPage {
  rows: Contact[];
  /** The cursor for the next page, or null on the last one. */
  next: string | null;
  /** First page only: how many of each kind the company has. */
  totals?: { general: number; people: number };
}

// ── People runs (aiark_people_runs, migration 125) ──────────────────────────

export type PeopleRunStatus = "queued" | "running" | "looked" | "done" | "stopped" | "error" | "cancelled";
export const ACTIVE_PEOPLE_RUN_STATUSES: PeopleRunStatus[] = ["queued", "running", "looked"];
export type CandidateVerdict = "candidate" | "held" | "never_contact" | "bounced" | "outside" | "excluded" | "no_track" | "bought_before" | "no_company";
export type CandidatePick = "none" | "picked" | "reserve" | "bought" | "no_email" | "lost";

export interface PeopleRun {
  id: string;
  client_tag: string;
  mode: RunMode;
  source: string;
  status: PeopleRunStatus;
  max_people: number;
  companies: number;
  batches: number;
  /** Preview pages bought. */
  pages: number;
  /** People the Look saw (candidates). */
  looked: number;
  /** People rows copied free from the registry. */
  copied: number;
  picked: number;
  /** Export Single calls made. */
  bought: number;
  with_email: number;
  /** Companies skipped: someone usable already held there. */
  skipped_held: number;
  lost_answers: number;
  credits_used: number;
  credits_before: number | null;
  credits_after: number | null;
  attempts: number;
  next_run_at: string;
  last_error: string | null;
  stop_reason: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  buy_approved_at: string | null;
  created_by_name: string | null;
  buy_approved_by_name: string | null;
  /** The candidates by screen verdict. */
  verdicts: Partial<Record<CandidateVerdict, number>>;
  /** The candidates by track: the people whose titles held each track's phrases. */
  tracks: Partial<Record<Track, number>>;
  /** Batches with more people than a search may look at (pages_per_search): the rest were not looked at. */
  capped_batches: number;
  /** Companies settled so far. */
  settled: number;
  /** Where the run stops itself, in credits. */
  ceiling: number;
  /** More companies were ready than one run takes. */
  more_companies: boolean;
}

export interface PeopleTrackView {
  track: Track;
  label: string;
  phrases: string[];
  /** Where the phrases come from in the originals (C#n). */
  from: string[];
}

export interface PeoplePlan {
  /** People runs switched on, and this client on their list. */
  on: boolean;
  switchOn: boolean;
  onList: boolean;
  autoBuy: boolean;
  aiSearches: boolean;
  /** Null: the tracks are not loaded (the originals' seed writes them), so no run can start. */
  tracks: PeopleTrackView[] | null;
  excludedTitles: { titles: string[]; from: "saved" | "cleaning" | "none" };
  /** The client's pipeline tables, when made. */
  tables: { companies: string | null; inboxes: string | null; people: string | null };
  companies: { passing: number; eligible: number; held: number; notChecked: number; looked: number; noId: number };
  settings: PipelineSettings["people_pipeline"];
  estimate: {
    /** Searches a Look starts with: one per batch of ids (more if a batch is refused as too large). */
    searches: number;
    /** At least this many credits (one page a search), at most lookMax (every search to its page cap). */
    lookMin: number;
    lookMax: number;
    /** At most this many people bought (3 a company, capped by the run's most people), 1 credit each with an email. */
    buyMax: number;
    /** The worst case of the AI searches' OpenAI dollars for these companies, when they are switched on. */
    aiSearchUsd: number;
  };
  /** Why a run can't start, as far as the page can tell (the route checks again). */
  blockers: string[];
}

export interface PeopleSetup {
  plan: PeoplePlan;
  runs: PeopleRun[];
  /** The Clay originals loaded in the database: the default set, and the client's own when it has one. */
  originals: { default: { total: number; complete: boolean }; client: { variant: string; total: number; complete: boolean } | null };
  /** Today's spend against the caps (UTC day). */
  spend: { reoon: { used: number; cap: number }; openaiPipeline: { used: number; cap: number }; openaiFit: { used: number; cap: number } };
  /** Steps that wait for a key we may not hold, and whether the worker holds it (null: the worker does not say). */
  keys: { key: string; vendor: string; holds: string; held: boolean | null; built: boolean }[];
  /** The client's LinkedIn people search (null when it can't be read). */
  linkedin: LinkedinPlanView | null;
}

export interface Candidate {
  person_id: string;
  /** Null for a LinkedIn candidate whose company is not in the client's table yet (brought in when the person is bought). */
  company_row_id: number | null;
  company: string | null;
  first_name: string | null;
  /** Masked by the Preview ("Ba***e"). */
  last_name: string | null;
  title: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  seniority: string | null;
  track: Track | null;
  rank: number | null;
  verdict: CandidateVerdict;
  pick: CandidatePick;
  row_id: number | null;
  /**
   * We hold an email for the person from an earlier pull (aiark_people). With verdict bought_before and no row,
   * it tells "bought before, not chosen" from "bought before with no email" (a LinkedIn run copies nobody until it buys).
   */
  has_email: boolean;
}

export interface CandidatesPage {
  rows: Candidate[];
  next: string | null;
}
