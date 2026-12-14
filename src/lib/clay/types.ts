// What the Clay tab's Clay searches panel reads (GET /api/clay/search/setup and
// GET /api/clay/search/runs, migration 158): "Find Companies from LinkedIn
// (Clay)" now, "Find People from LinkedIn (Clay)" next. Clay counts results,
// not dollars, and has no count before a pull, so the panel shows the size to
// pull, the results left in the workspace's period, the progress and Cancel.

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
  /** New rows in the client's Companies table. */
  written: number;
  /** Already in the client's Companies table, from any source (or this pull). */
  already_held: number;
  /** From an earlier Clay pull of this client. */
  seen_before: number;
  over_room: number;
  /** Skipped for another reason (no Clay id, the same record twice). */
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
  created_by_name: string | null;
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
  /** Domains the client holds, left out in it. */
  held: number;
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
}

/** Why a mode can or can't start: live needs CLAY_API_KEY on the worker, demo needs CLAY_DEMO=1 there. */
export interface ClayModeView {
  ready: boolean;
  why: string | null;
}

/** GET /api/clay/search/setup: everything the panel shows for a client and kind. */
export interface ClaySearchSetup {
  tag: string;
  kind: ClayKind;
  /** Only Find Companies from LinkedIn (Clay) is built yet. */
  built: boolean;
  label: string;
  /** Why the switches keep a pull from starting (company pulls, the Clay searches, the client on both), or null. */
  blocked: { code: string; error: string } | null;
  worker: { online: boolean; pipeline: boolean; capable: boolean; key: boolean; demo: boolean; workspace: { id: string; name: string | null } | null };
  modes: { live: ClayModeView; demo: ClayModeView };
  quota: { live: ClayQuotaView | null; demo: ClayQuotaView | null };
  sizes: { default: number; presets: number[]; max: number };
  plan: ClayPlanView | null;
  planError: string | null;
  runs: ClayRunView[];
  /** The client's Companies (pipeline) table, once it has one. */
  table: string | null;
  /** Whether this person may clear a pause (admin). */
  canClearPause: boolean;
}

/** GET /api/clay/search/runs: what the panel polls. */
export interface ClayRunsPoll {
  runs: ClayRunView[];
  quota: { live: ClayQuotaView | null; demo: ClayQuotaView | null };
}
