// Shapes shared by the Clay tab's routes and its page.

export type CellStatus = "done" | "empty" | "skipped" | "error" | "needs_key" | "running";
/**
 * held (migration 129): a row stored and never worked until the worker
 * releases it. In a Companies (pipeline) table, a Google Maps place from the
 * client's inbound URL, released while the client is on the company_pipeline
 * switch; in a People (pipeline) table, a no-email row of an upload (130),
 * released while the client is on the people_pipeline switch.
 */
export type RowStatus = "queued" | "running" | "done" | "waiting" | "error" | "held";
export const ROW_STATUSES: RowStatus[] = ["queued", "running", "done", "waiting", "error", "held"];

export interface EnrichColumn {
  key: string;
  name: string;
  position: number;
  kind: "input" | "formula" | "waterfall" | "action";
  action: string | null;
  formula: string | null;
  waterfall: string[] | null;
  inputs: Record<string, string>;
  config: Record<string, unknown>;
  run_if: string | null;
  data_type: "text" | "boolean" | "url" | "json" | "number";
  description: string | null;
  provider: string | null;
  needs_env: string[];
  phase: number;
  hidden: boolean;
  clay_field_id: string | null;
}

export interface EnrichTableSummary {
  id: string;
  client_tag: string;
  client_name: string | null;
  /** ai_ark: one table per AI Ark run (the AI Ark tab), several per client. */
  kind: "companies" | "people" | "inboxes" | "ai_ark";
  /**
   * Set on a table made from a template (migration 124): companies_v1 is a
   * client's Companies table filled by pulls on the AI Ark tab. Null on a
   * hand-seeded table.
   */
  template?: string | null;
  name: string;
  row_count: number;
  is_paused: boolean;
  updated_at: string;
  created_at?: string;
  /** AI Ark tables only: the run that fills the table. */
  run?: {
    id: string;
    status: string;
    mode: "live" | "demo";
    strategy: "single" | "export";
    pulled: number;
    size: number;
    created_at: string;
    finished_at: string | null;
    /** Cancelled, but still reading the export it had already paid for. */
    finishing: boolean;
    stop_reason: string | null;
    last_error: string | null;
  } | null;
}

export interface WorkerState {
  id: string;
  last_seen: string;
  started_at: string | null;
  seconds_ago: number;
  online: boolean;
  info: {
    concurrency?: number;
    in_flight?: number;
    processed?: number;
    calls?: number;
    failed?: number;
    keys?: Record<string, boolean>;
    stopped?: boolean;
    /**
     * What this worker can work: company pulls need "company_runs" (migration 124);
     * held Maps places are released by a worker with "held_release" (129); an
     * upload's no-email rows are copied and released by one with "upload_people" (130).
     */
    capabilities?: string[];
    /** Upload no-email rows (130): whether it asks the web app to add found emails by itself (AIARK_AUTO_ADD_URL and _KEY set). */
    upload_people?: { found_auto?: boolean } | null;
    /** The last Reoon balance the worker read for the company pipeline's checks. */
    reoon?: { daily?: number | null; instant?: number | null; read_at?: string | null } | null;
    /**
     * Clay's free reads (scripts/lib/clay/health.mjs, migration 158's searches): CLAY_API_KEY set or not (never its
     * value), the key's workspace, the data credits and why the last read failed. Never an email.
     */
    clay?: {
      key?: boolean;
      demo?: boolean;
      workspace?: { id?: string; name?: string | null } | null;
      credits?: { balance?: number | null; read_at?: string | null } | null;
      error?: string | null;
    } | null;
  };
}

export interface SourceSummary {
  id: string;
  kind: string;
  label: string | null;
  received: number;
  created: number;
  duplicates: number;
  skipped: number;
  created_at: string;
}

/** Per column: cell counts by status, plus "true" / "false" for boolean cells. */
export type ColumnCounts = Partial<Record<CellStatus | "true" | "false", number>>;

export interface TableDetail {
  table: EnrichTableSummary & { source_note: string | null };
  columns: EnrichColumn[];
  counts: Record<string, ColumnCounts>;
  statuses: Partial<Record<RowStatus, number>>;
  sources: SourceSummary[];
  keyCounts: Record<string, number>;
  worker: WorkerState | null;
}

export interface GridCell {
  s: CellStatus;
  d: string | null;
  n: string | null;
  v?: string | number | boolean | null;
}

export interface GridRow {
  id: number;
  row_key: string;
  run_status: RowStatus;
  last_error: string | null;
  created_at: string;
  reference: Record<string, string> | null;
  cells: Record<string, GridCell>;
}

export interface RowsPage {
  rows: GridRow[];
  total: number;
  page: number;
  size: number;
}

export interface CellRun {
  id: number;
  status: string;
  provider: string | null;
  request: unknown;
  response: unknown;
  error: string | null;
  http_status: number | null;
  duration_ms: number | null;
  started_at: string;
  finished_at: string;
}

export interface CellDetail {
  column: EnrichColumn;
  cell: {
    status: CellStatus;
    value: unknown;
    display: string | null;
    note: string | null;
    runs: number;
    updated_at: string;
  } | null;
  row: {
    id: number;
    /** An AI Ark person's "Name · Company", a company row's name, or the row's key. */
    title: string;
    run_status: RowStatus;
    last_error: string | null;
    created_at: string;
    source_label: string | null;
    reference: string | null;
    /** The row's table's template (companies_v2, people_v1, ...), or null for a hand-seeded or AI Ark table. */
    template: string | null;
  };
  /** The current values of the cells this column reads. */
  reads: { key: string; name: string; display: string | null; status: CellStatus | null }[];
  runs: CellRun[];
  columnNames: Record<string, string>;
  /**
   * C7 (migration 164): the company's general email search record, for the two email searches and the Outcome of a
   * Companies (pipeline) row; null when it can't be read (no record table yet, or a row with no key at all).
   */
  general_search?: GeneralSearch | null;
}

/** What the search record says of a company (scripts/lib/enrich/search-ledger-words.mjs generalSearchSummary). */
export interface GeneralSearch {
  /** The company's newest general email search (either search), or null: none recorded yet. */
  searched_at: string | null;
  /** searched_at plus the days (company_pipeline.general_search_days); null at 0 days. */
  again_from: string | null;
  /** The row whose search answered last. */
  by_row: number | null;
  /** by_row was deleted since, and the row that took its company over holds its answer (C6's claim gave it to it). */
  by_deleted: boolean;
  /** The addresses its answer found (0: nothing found), or null with no answer kept. */
  found: number | null;
  /** When that answer was given: before searched_at for a found answer a later search did not better. */
  answered_at: string | null;
  /** The answer came from the shared answers (enrich_memory). */
  from_memory: boolean;
  days: number;
  /** An answer is still kept (they are dropped after twice the days, the date kept). */
  kept: boolean;
  /** The panel's line: "General email last searched on Dec 1, 2026 by row 48211: nothing found. ..." */
  line: string;
}

/** A formula with its {{key}} references shown as Clay's {{Column Name}}. */
export function withNames(text: string | null | undefined, names: Record<string, string>): string {
  return String(text ?? "").replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g, (_, k: string) => `{{${names[k] ?? k}}}`);
}
