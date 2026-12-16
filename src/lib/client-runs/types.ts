// Shapes shared by the lead run routes (/api/client-runs) and their pages
// (/leads/runs, the Run now button on the Clients page and the Companies
// tab). No imports: client components read it.
//
// A lead run is a client run (migration 156): one click (Run now), a batch day
// or a client's first day able to receive leads, for one client. Its steps
// start the engines that already do the work and count what came out
// (scripts/lib/client-runs/advance.mjs and tally.mjs). The two LinkedIn steps
// start Clay's own search (Find People and Find Companies from LinkedIn
// (Clay), engine clay_runs): they spend Clay search results, no AI Ark credits.

/** run_now, scheduled and onboarding are the lead runs'; pull is a manager's one pull from the Clay tab (161: its own four steps, none of A4's money). */
export type ClientRunTrigger = "run_now" | "scheduled" | "onboarding" | "pull";
export const LEAD_RUN_TRIGGER_KEYS: ClientRunTrigger[] = ["run_now", "scheduled", "onboarding"];
export const CLIENT_RUN_TRIGGER_KEYS: ClientRunTrigger[] = [...LEAD_RUN_TRIGGER_KEYS, "pull"];
export type ClientRunMode = "preview" | "live";
export type ClientRunStatus = "queued" | "running" | "waiting" | "finishing" | "done" | "stopped" | "error" | "cancelled" | "skipped";
export const OPEN_RUN_STATUSES: ClientRunStatus[] = ["queued", "running", "waiting", "finishing"];

/** The steps in the client's order (client_run_steps.step). */
export type ClientRunStepKey =
  | "people_aiark"
  | "people_linkedin"
  | "companies_aiark"
  | "companies_linkedin"
  | "companies_maps"
  | "decision_makers"
  | "general_emails"
  | "push";
export type ClientRunStepStatus = "pending" | "waiting" | "running" | "done" | "skipped" | "stopped" | "error" | "needs_person" | "cancelled";
export type IssueOwner = "you" | "our_team" | "vendor";

/** What a run counted, frozen when it closes (tally.mjs runTotals). */
export interface ClientRunTotals {
  /** AI Ark credits its engines spent. */
  credits?: number;
  /** Clay search results its Clay steps used: read, and possibly used by answers that were lost. */
  clay_results?: number;
  /** New People rows from its Find People from LinkedIn (Clay) pulls. */
  clay_people?: number;
  people_pulled?: number;
  leads_added?: number;
  companies?: number;
  people_bought?: number;
  good_emails?: number;
  pushed?: number;
  held?: number;
  already_had?: number;
}

/** One of the checks made before a paid step (a preview records them all). */
export interface RunCheck {
  ok: boolean;
  code?: string;
  reason?: string;
}

/** The money a run started with: A4's dollars at A4's price, split over the paid steps (no price: ok false, with the reason). */
export interface ClientRunBudget {
  ok: boolean;
  usd?: number;
  usdPerCredit?: number;
  credits?: number;
  batchCredits?: number;
  minBalance?: number;
  steps?: Partial<Record<ClientRunStepKey, number>>;
  code?: string;
  reason?: string;
}

/** A run in a list: the Lead runs page, the Companies tab's card, the Clients page's column. */
export interface ClientRunSummary {
  id: string;
  tag: string;
  client_name: string | null;
  trigger: ClientRunTrigger;
  mode: ClientRunMode;
  status: ClientRunStatus;
  open: boolean;
  note: string | null;
  cycle_date: string | null;
  requested_by_name: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  budget_credits: number | null;
  used_credits: number;
  held_credits: number;
  open_issues: number;
  totals: ClientRunTotals;
  steps: Array<{ step: ClientRunStepKey; label: string; status: ClientRunStepStatus; reason: string | null; next_try_at: string | null }>;
}

/** A step of a preview, as previewRun planned it (advance.mjs). */
export interface StepPlan {
  would?: "start" | "skip" | "wait" | "needs_person" | "watch";
  code?: string;
  reason?: string;
  budget?: number | null;
  sizes?: string;
  searches?: number;
  size?: number | null;
  most_credits?: number | null;
  part_size?: number;
  pages_per_search?: number;
  filters_from?: string;
  notes?: string[];
  ledger_skips?: number | null;
  one_per_company?: boolean;
  after?: string;
  order?: string;
  companies?: number;
  /** A Clay step's plan: its Clay queries, the setting's size for a lead run, the room above Clay's reserve (null: not read yet). */
  queries?: number;
  run_size?: number;
  room?: number | null;
  clay_results?: number;
  /** Where a Clay step's lists come from: the client's own Clay lists ("clay"), else the standard lists. */
  lists_from?: string;
  people_per_company?: number;
}

export interface ClientRunStepView {
  id: number;
  step: ClientRunStepKey;
  label: string;
  position: number;
  lane: number | null;
  status: ClientRunStepStatus;
  engine: string | null;
  engine_ids: string[];
  plan: StepPlan | null;
  size_requested: number | null;
  budget_credits: number | null;
  credits_held: number;
  credits_used: number;
  counts: Record<string, unknown>;
  attempts: number;
  next_try_at: string | null;
  reason_code: string | null;
  reason: string | null;
  last_error: string | null;
  log: Array<{ at: string; text: string }>;
  started_at: string | null;
  finished_at: string | null;
  /**
   * A pull's people step (trigger pull): its two Clay pulls (links.pull, scripts/lib/client-runs/pull.mjs pullLinks):
   * the phase (run 1's turn, run 2's wait for the first pass, run 2), each run's planned size, the Clay results passed
   * on to it, its pull's id, how it ended and why it is skipped; the wait's counts and its latest start. Null otherwise.
   */
  pull: PullStepLinks | null;
}

/** One of a pull's two runs on its people step. */
export interface PullRunLink {
  size: number;
  passed: number;
  id: string | null;
  started: number;
  end: { status: string; code: string | null; used: number; words: string; at: string } | null;
  skipped: { code: string | null; reason: string | null } | null;
}

/** A pull's people step's record of its two Clay pulls (client_run_steps.links.pull). */
export interface PullStepLinks {
  phase: "run1" | "gate" | "run2";
  run1: PullRunLink;
  run2: PullRunLink;
  gate: { since?: string; until?: string; opened?: string; late?: boolean; counts?: { rows: number; inWork: number; peopleInWork: number } } | null;
}

export interface ClientRunIssueView {
  id: number;
  step: ClientRunStepKey | null;
  code: string;
  owner: IssueOwner;
  severity: "blocking" | "partial" | "info";
  count: number;
  samples: string[];
  message: string;
  fix: string | null;
  fix_link: string | null;
  auto_retry: boolean;
  next_retry_at: string | null;
  state: "open" | "retrying" | "fixed" | "ignored";
  first_seen_at: string;
  last_seen_at: string;
}

/** An engine run a step started: an AI Ark tab pull, a part of a company pull, a people run, a Clay pull, or a push batch. */
export interface EngineRunView {
  id: string;
  step: ClientRunStepKey;
  kind: "aiark_runs" | "aiark_company_runs" | "aiark_people_runs" | "clay_runs" | "push_batches";
  status: string;
  /** Pulled (a pull), bought (a people run), results read (a Clay pull), leads (a push batch). */
  done: number;
  /** A Clay pull's new rows in the client's table. */
  written?: number;
  /** A Clay Find People pull: run 2 (at_companies: people at the client's companies), else run 1 (null). */
  phase?: "at_companies" | null;
  /** What it was asked for: the size of a pull, the most people of a people run. */
  size: number | null;
  credits: number | null;
  part: number | null;
  table_id: string | null;
  stop_reason: string | null;
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
}

/** One run, all of it: the run page. */
export interface ClientRunView extends ClientRunSummary {
  reason_code: string | null;
  stop_reason: string | null;
  last_error: string | null;
  paid_done_at: string | null;
  tallied_at: string | null;
  updated_at: string;
  budget: ClientRunBudget | null;
  /** A preview's checks (price, receive, campaigns, balance); null for a live run. */
  checks: Record<string, RunCheck> | null;
  stepViews: ClientRunStepView[];
  issues: ClientRunIssueView[];
  engines: EngineRunView[];
}

/** Whether Run now can start now, in plain words. */
export interface LeadRunsState {
  enabled: boolean;
  runNow: boolean;
  steps: Partial<Record<ClientRunStepKey, boolean>>;
  anyStep: boolean;
  /** A4's money: dollars per client per batch, AI Ark's price per credit (null: not set) and the credits a run gets. */
  price: { usdPerCredit: number | null; usdPerClient: number; credits: number | null };
  worker: { online: boolean; secondsAgo: number; clientRuns: boolean; lastLook: string | null } | null;
  /** Why no run can start now (empty: a preview can). */
  blockers: string[];
  /** Why a live run can't start while a preview can (AI Ark's price per credit), or null. */
  liveBlocker: string | null;
}

/** GET /api/client-runs. */
export interface RunsAnswer {
  /** Migration 156 is applied here. */
  ready: boolean;
  state: LeadRunsState | null;
  /** The runs going now, one per client at most, newest first. */
  open: ClientRunSummary[];
  /** Closed runs, newest first. */
  history: ClientRunSummary[];
  /** The `before` of the next page of history, or null. */
  next: string | null;
}

/** POST /api/client-runs: 201 { run, created: true }; 409 with code already_open answers the run already going. */
export interface RunNowAnswer {
  run?: ClientRunSummary;
  created?: boolean;
  error?: string;
  code?: string;
}
