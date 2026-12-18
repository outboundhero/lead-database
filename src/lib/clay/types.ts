// What the Clay tab's Clay searches panel reads (GET /api/clay/search/setup and
// GET /api/clay/search/runs, migration 158): "Find Companies from LinkedIn
// (Clay)" and "Find People from LinkedIn (Clay)". Clay counts results, not
// dollars, and has no count before a pull, so the panel shows the size to
// pull, the results left in the workspace's period, the progress and Cancel.
// Find People's two choices (who): people in the client's places (run 1) and
// people at its companies with no good lead yet (run 2, atCompanies), each
// pull listed with its own label and counts (src/lib/clay/sheet.ts). Since
// C10 step 4 (migration 166) the panel also has the count card ("How many
// match?"): a count reads every match into our own list and writes no row
// (ClayCountSetup, ClayCountView); the pulls list holds pulls only. Since
// step 5, Add from the count writes what a count kept as rows, asking Clay
// nothing (ClayAddSetup, ClayAddView).

export type ClayKind = "companies" | "people";
export type ClayMode = "live" | "demo";
export type ClayRunStatus = "queued" | "running" | "done" | "stopped" | "error" | "cancelled";

/** One pull as the panel lists it (clay_runs). */
export interface ClayRunView {
  id: string;
  client_tag: string;
  kind: ClayKind;
  mode: ClayMode;
  status: ClayRunStatus;
  size_requested: number;
  table_id: string | null;
  workspace_id: string | null;
  /** Results Clay returned: each counts against the workspace's period allowance. */
  fetched: number;
  /** New rows in the client's Companies table (people: its People table). */
  written: number;
  /** Already in the client's table, from any source (or this pull). */
  already_held: number;
  /** From an earlier Clay pull of this client. */
  seen_before: number;
  /** People past the room at their company (people a company, less those the client holds there). */
  over_room: number;
  /** Skipped for another reason (no Clay id, the same record twice, a person with no company). */
  skipped: number;
  /** Possibly used by calls that failed with no data. */
  lost_results: number;
  attempts: number;
  next_try_at: string;
  stop_reason: string | null;
  last_error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** The Clay queries the pull holds, and the one it is on (0-based). */
  queries: number;
  query_at: number;
  /** Why the pull waits (Clay paused after a 402), or null. */
  waiting: { why?: string; since?: string } | null;
  /** Results each query read (progress.read), keyed by the query's place in the pull from 0; null before the first page. */
  read: Record<string, number> | null;
  /**
   * The queries whose search ended, keyed the same way, and why (progress.ended): "no_more_results" (Clay had no more),
   * "query_limit" (Clay stopped at the query's own limit) or "search_spent" (the search's own allowance used up); null
   * while none has.
   */
  ended: Record<string, string> | null;
  /** Find People in its places (run 1): each query's job type in order, its role and its words; null for any other pull. */
  query_roles: Array<{ role: string | null; label: string | null }> | null;
  /** "at_companies": run 2, Find People from LinkedIn (Clay): at its companies (people at the client's own companies); null: run 1 or companies. */
  phase: "at_companies" | null;
  /** Run 2's own counts (start.mjs CLAY_RUN_FIELDS), or null for any other pull. */
  at: ClayRunAtView | null;
  created_by_name: string | null;
}

/**
 * A run-2 pull's own counts, as the Find People sheet lists it. Its people found are `fetched` (each one a result) and
 * its people written `written`, as for any pull.
 */
export interface ClayRunAtView {
  /** The companies it asks about (written at its Start), or null when its pull has none. */
  companies: number | null;
  /** Companies someone new was written under (a round's first person). */
  found: number;
  /** Companies settled with every role asked and nobody written. */
  settled: number;
  /** Web addresses Clay refused, each settled with Clay's words. */
  refused: number;
  /** People Clay returned at none of the companies asked about: not written, each still a result. */
  other_company: number;
  /** The client's roles it asks, in order, and the one it is on (its place in that order, from 1), or null before its first page. */
  roles: number;
  role: { key: string; label: string | null; at: number } | null;
}

/** The workspace's search results as last read (shared with every key and the Clay CLI), the reserve and the pause. */
export interface ClayQuotaView {
  workspace: string | null;
  name: string | null;
  /** False until a pull's first page has read it (that page asks for 25 at most). */
  known: boolean;
  limit: number | null;
  used: number | null;
  remaining: number | null;
  resetsAt: string | null;
  readAt: string | null;
  message: string | null;
  /** The share of the period's limit a pull never goes under (clay_search.reserve_pct). */
  reservePct: number;
  /** The largest pull now (null: not known). */
  largest: number | null;
  /** The most results one call may ask for, once Clay said (50 on Free and Trial). */
  requestMax: number | null;
  /** Clay paused after a 402: until a reset, or until a person clears it. */
  pause: { until: string | null; needsPerson: boolean; kind: string | null; message: string | null; since: string | null } | null;
}

/** One Clay query of a pull, as it will be sent. */
export interface ClayQueryView {
  text: string;
  chars: number;
  places: string[];
  /** Excluded keywords in it (the rest are checked after the pull). */
  keywords: number;
  /** Domains (people: LinkedIn addresses) the client holds, left out in it. */
  held: number;
  /** People: the role its titles are (facility_office, operations, ceo, other, or all), and how many titles it holds. */
  role?: string;
  titles?: number;
}

/** What a Find People from LinkedIn (Clay) pull asks beyond a companies pull: the titles by role, and the person's own side. */
export interface ClayPeoplePlanView {
  /** SMART (Clay's meaning match), WORD (whole words) or STRICT (exact titles). */
  titleMode: "SMART" | "WORD" | "STRICT";
  roles: Array<{ role: string; label: string; titles: string[] }>;
  excludeTitles: string[];
  seniority: string[];
  /** The most people a company: each query's limit, and across the queries less those the client holds there. */
  perCompany: number;
}

/** What Clay will be asked for a client, and why anything is not. */
export interface ClayPlanView {
  /** The Clay lists in use: the client's own (its Clay search's lists), else the standard lists. */
  listsFrom: "clay" | "standard";
  /** The places and keywords: the client's own LinkedIn settings, or its rules and the starter list. */
  placesFrom: "row" | "rules_and_starter";
  version: string;
  queries: ClayQueryView[];
  sent: {
    industries: string[];
    excludeIndustries: string[];
    sizes: { buckets: string[]; ranges: Array<{ start: number; end: number | null }> };
    sizeUnknown: boolean;
    typesOut: string[];
    keywordsToFind: string[];
    places: string[];
    placesOut: string[];
  };
  keywords: { union: number; inEveryQuery: string[]; cut: string[]; cannot: string[] };
  notSent: Array<{ field: string; value: string; why: string }>;
  notSearched: Array<{ place: string; why: string }>;
  blockers: string[];
  notes: string[];
  queryChars: number;
  excludeMax: number;
  heldOffered: number;
  /** Find People from LinkedIn (Clay) only. */
  people: ClayPeoplePlanView | null;
}

/** Why a mode can or can't start: live needs CLAY_API_KEY on the worker, demo needs CLAY_DEMO=1 there. */
export interface ClayModeView {
  ready: boolean;
  why: string | null;
}

/** Which people a Find People from LinkedIn (Clay) pull looks for: in the client's places (run 1) or at its own companies (run 2). */
export type ClayWho = "places" | "companies";

/** The client's companies that pass its rules (companies.mjs): each left out under the first reason that applies, or ready. */
export interface ClayAtCompaniesCounts {
  passing: number;
  /** Still in their first pass (queued, running, held or waiting, or the database check has not answered). */
  firstPass: number;
  noDomain: number;
  /** A good person lead already (a lead held there, a usable or Enrichley person, or one approved at its domain). */
  goodLead: number;
  /** Someone under it still being worked. */
  inWork: number;
  /** In another open run (a lead run, an AI Ark people run, or a Clay pull asking about it). */
  overlap: number;
  /** Settled within the days before a company is asked again, or every role of its round asked. */
  recent: number;
  /** A web address Clay can't be asked about, or one of the client's excluded keywords. */
  blocked: number;
  /** Its domain held by another of the client's companies. */
  shared: number;
  ready: number;
  /** Of the ready: those carrying on a round (asked again at their next role). */
  resuming: number;
}

/**
 * Run 2, "Find People from LinkedIn (Clay): at its companies" (who "companies" on the Find People sheet): people at
 * the client's own companies that pass its rules, sit inside its area and have no good person lead yet, one person a
 * company, the client's roles in order (the next role only where nobody was found). Find People only.
 */
export interface ClayAtCompaniesView {
  label: string;
  /** Run 2's version: sent back with a Start (who "companies"). A title change moves it; a new company never does. */
  version: string;
  /** Null: not counted in time (never read as none). */
  counts: ClayAtCompaniesCounts | null;
  /** Why the others that pass its rules are left out, in companies.mjs's order: each reason that leaves any out, with how many and its words. */
  leftOut: Array<{ reason: string; count: number; words: string }>;
  /** The size offered (clay_search.at_companies.run_size, else the people pulls' own) and the most a pull may be. */
  sizes: { default: number; max: number };
  /** At the default size: the companies a pull would ask, those left for a later pull, its first queries and those every role needs. */
  asked: number;
  waiting: number;
  firstQueries: number;
  queriesNeeded: number;
  /** The most companies one pull can ask about now, whatever its size (the 100 queries it holds, with room for every role still to ask). */
  askedMost: number;
  roles: Array<{ role: string; label: string; titles: string[] }>;
  titleMode: "SMART" | "WORD" | "STRICT";
  excludeTitles: string[];
  seniority: string[];
  typesOut: string[];
  /** The most employees a company may have (the top of the client's sizes), or null for any size. */
  sizeTop: number | null;
  /** Where the people may live, in words ("Illinois (United States)"). */
  places: string[];
  /** The state guard: each country kept to the client's own states (unless its places hold the whole country); off, every state of them. */
  stateGuard: boolean;
  countriesFrom: "targeting" | "places" | null;
  recheckDays: number;
  batchIds: number;
  queryChars: number;
  /** The first query as it would be sent (the first role a company is asked, its first batch). */
  sample: { text: string; chars: number; role: string; companies: number; held: number; keywords: number } | null;
  notSent: Array<{ field: string; value: string; why: string }>;
  /** Why a Start would be refused now, in the words a Start answers, less its "so nothing was started" (nothing was asked yet). */
  blockers: string[];
  notes: string[];
  /** Whether the worker runs run 2 (its heartbeat lists clay_at_companies). */
  worker: ClayModeView;
}

/**
 * A count's numbers as the count card shows them (scripts/lib/clay/count.mjs countCardOf). Every record the count read
 * lands in one of counted, in_tables, web, person, seen_before, over_room, no_company and no_id, so `matches` is their
 * sum; same_record and twice are results that were not new records (Clay counted them all the same).
 */
export interface ClayCountCard {
  /** The records it read, each once. */
  matches: number;
  /** New to the client: no row in its tables, from any source, and not the same company or person as another match. */
  counted: number;
  /** Already in the client's tables (its Companies table by web address; its People table by LinkedIn address or name at the company). */
  in_tables: number;
  /** The same record again (under a second job type, or read again after Clay dropped a search): counted once here. */
  same_record: number;
  /** Another company with a web address it counted already. */
  web: number;
  /** Another record of a person it counted already (their LinkedIn address, or their name at the same company). */
  person: number;
  /** From an earlier Clay pull, which made its row. */
  seen_before: number;
  /** People past the room at their company. */
  over_room: number;
  no_company: number;
  no_id: number;
  /** The same record twice on one page. */
  twice: number;
  fetched: number;
  /** Possibly used by answers that were lost. */
  lost: number;
  /** Clay search results it used: read, and possibly lost. */
  used: number;
  /** Every search read to its end with Clay having no more and nothing missing. */
  exact: boolean;
  /** How it stopped: done, check_in, ceiling, reserve, lost, expired, remake or by_you (null while it goes). */
  stop_code: string | null;
  missing: number;
  /** Searches Clay dropped, and what each had read then. */
  dropped: Array<{ query: number; read: number }>;
  continued: number;
  check_in: number;
  ceiling: number;
  search_max: number;
  /** Its check-in still ahead (Keep counting not pressed). */
  ahead: boolean;
  /** The most it reads now. */
  most: number;
  /** The most people a company a people count keeps (its room), or null. */
  per_company: number | null;
  /** Its failed tries so far, and the most it gets before it ends in error. */
  tries: { failed: number; most: number };
}

/** A counted company as the count card shows it (read free from the count's own list). */
export interface ClayCountCompanyExample {
  name: string;
  website: string;
  office: string;
  employees: string;
  industry: string;
}

/** A counted person as the count card shows it (read free from the count's own list). */
export interface ClayCountPersonExample {
  name: string;
  title: string;
  company: string;
  place: string;
}

/** One Clay count as the count card shows it (clay_runs purpose 'count', migration 166; C10 step 4). */
export interface ClayCountView {
  id: string;
  client_tag: string;
  kind: ClayKind;
  mode: ClayMode;
  status: ClayRunStatus;
  /** Its check-in while that is ahead, then its ceiling (Keep counting). */
  size_requested: number;
  attempts: number;
  next_try_at: string;
  stop_reason: string | null;
  last_error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** The searches it holds, and the one it is on (0-based). */
  queries: number;
  query_at: number;
  /** Why it waits (Clay paused after a 402), or null. */
  waiting: { why?: string; since?: string } | null;
  /** Results each search read, and why each ended, keyed by the search's place from 0 (as a pull's). */
  read: Record<string, number> | null;
  ended: Record<string, string> | null;
  /** Find People: each search's job type in order, its role and its words; null for Find Companies. */
  query_roles: Array<{ role: string | null; label: string | null }> | null;
  created_by_name: string | null;
  card: ClayCountCard;
  /** A few of the records it counted, read free from its list; null when not read in this answer (while it goes, and in the poll). */
  examples: Array<ClayCountCompanyExample | ClayCountPersonExample> | null;
  /**
   * Find People: the companies its people work at, and those the client has no row for yet; null for Find Companies,
   * while it goes, in the poll, or when they could not be counted in time.
   */
  companies: { companies: number; new: number } | null;
}

/**
 * An add's numbers as the count card shows them (scripts/lib/clay/add.mjs addCardOf; C10 step 5): the most it takes
 * (its size: Add N, at most N; Add all, what was left in its count's list at its Start), the records taken from the
 * list so far, those written as rows, those already in the client's tables now (they reached them after the count),
 * people past the room at their company now, those skipped (no record kept), the company rows a people add built, how
 * it ended and the count it takes from.
 */
export interface ClayAddCard {
  size: number;
  taken: number;
  written: number;
  held: number;
  over_room: number;
  skipped: number;
  companies_made: number;
  /** done (the count's list had no more), size (it took its size), switch, cancelled or error; null while it goes. */
  stop_code: string | null;
  count_id: string | null;
}

/** One Clay add as the count card shows it (clay_runs purpose 'add', migration 166; C10 step 5: Add from the count). */
export interface ClayAddView {
  id: string;
  client_tag: string;
  kind: ClayKind;
  mode: ClayMode;
  status: ClayRunStatus;
  size_requested: number;
  attempts: number;
  next_try_at: string;
  stop_reason: string | null;
  last_error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Add all (what was left in its count's list at its Start; what the count lists later waits for the next Add), else Add N. */
  all: boolean;
  /** The records left in its count's list when it started. */
  left: number;
  /** Why it waits (its tables have no room yet: rows; the database at its disk line: disk), or null. */
  waiting: { why?: string; code?: string; since?: string } | null;
  /** Its rows through their first steps (done, waiting or error), or null when not read. */
  worked: number | null;
  created_by_name: string | null;
  card: ClayAddCard;
}

/** Add from the count on the count card (C10 step 5). */
export interface ClayAddSetup {
  /** Why an add can't start before a click (the worker, and its heartbeat listing clay_add), or null. The switches are the count's. */
  why: string | null;
  /** The database and its WAL at or over the disk line (or its size unread), in an add's words; null under it, or not read (the switches keep counts off). */
  disk: string | null;
  /** The records still in the newest count's list (what Add all takes now); null while it goes, with none, or not read in time. */
  left: number | null;
  /** The newest add of this kind, or null. */
  latest: ClayAddView | null;
  /** The Add N offered beside Add all on Find Companies. */
  some: number;
}

/** What the count card needs beside the count itself (GET /api/clay/search/setup; C10 step 4). */
export interface ClayCountSetup {
  /** Migration 166 applied (a count needs it). */
  migrated: boolean;
  /** The count settings now: what a new count reads before it asks, the most one count reads, its page and the most inside one search. */
  numbers: { check_in: number; ceiling: number; page_size: number; search_max: number };
  /** Why the switches keep a count from starting (a pull's, then the counts' own switch and client list), in words before a click; or null. */
  blocked: { code: string; error: string } | null;
  /** Why a count of each mode can't start (the worker, its key or demo, and its heartbeat listing clay_count), or ready. */
  modes: { live: ClayModeView; demo: ClayModeView };
  /** The database and its WAL against the disk line (GiB): `why` refuses a count, in words. Read only when the switches allow a count (else gib null). */
  disk: { gib: number | null; line: number; why: string | null };
  /** The newest count of this kind, with its examples (and a people count's companies) once it has stopped. */
  latest: ClayCountView | null;
  /** Add from the count (C10 step 5): why not, what is left in the newest count's list, the newest add. */
  add: ClayAddSetup;
}

/** GET /api/clay/search/setup: everything the panel shows for a client and kind. */
export interface ClaySearchSetup {
  tag: string;
  kind: ClayKind;
  /** Whether this kind of pull is built (both are). */
  built: boolean;
  label: string;
  /** Why the switches keep a pull from starting (company pulls, the Clay searches, the client on both), or null. */
  blocked: { code: string; error: string } | null;
  worker: {
    online: boolean;
    pipeline: boolean;
    capable: boolean;
    /** It runs run 2 (Find People from LinkedIn (Clay): at its companies). */
    atCompanies: boolean;
    /** It counts (its heartbeat lists clay_count, C10 step 3). */
    count: boolean;
    /** It adds counted records as rows (its heartbeat lists clay_add, C10 step 5). */
    add: boolean;
    key: boolean;
    demo: boolean;
    workspace: { id: string; name: string | null } | null;
  };
  modes: { live: ClayModeView; demo: ClayModeView };
  quota: { live: ClayQuotaView | null; demo: ClayQuotaView | null };
  sizes: { default: number; presets: number[]; max: number };
  plan: ClayPlanView | null;
  planError: string | null;
  /** Find People only: run 2 (who "companies"), or null (companies, or it could not be read: atCompaniesError). */
  atCompanies: ClayAtCompaniesView | null;
  atCompaniesError: string | null;
  runs: ClayRunView[];
  /** The count card (C10 step 4), or null (not built, or it could not be read: countError). */
  count: ClayCountSetup | null;
  countError: string | null;
  /** The client's table this kind writes into (Companies, or People for people), once it has one. */
  table: string | null;
  /** Whether this person may clear a pause (admin). */
  canClearPause: boolean;
}

/** GET /api/clay/search/runs: what the panel polls. */
export interface ClayRunsPoll {
  runs: ClayRunView[];
  quota: { live: ClayQuotaView | null; demo: ClayQuotaView | null };
  /** The newest count of this kind (C10 step 4), without its examples; null when there is none. */
  count: ClayCountView | null;
  /** The newest add of this kind (C10 step 5); null when there is none. */
  add: ClayAddView | null;
}
