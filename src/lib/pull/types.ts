// Shapes shared by the one pull's routes and the one section on the Clay tab
// (C2 stage 8; the section itself is stage 9):
//   GET  /api/pull?tag=&size=&mode=   the plan for one click (PullPlanAnswer)
//   POST /api/pull                    the click: one client run, trigger 'pull'
//   GET  /api/pull/history?tag=&kind=&before=   every pull kind, newest first
//   GET  /api/pull/maps?tag=          the Maps pull's state, polled every 60 s
//   POST /api/pull/maps               the Maps pull's preview (dry_run) or start
//   POST /api/pull/maps/cancel        the Maps pull's cancel
// The Maps pull asks the scraper app (gmaps-ui) to scrape one client in full,
// as the C5 contract (v1, 2026-12-15) has it. No imports but types: client
// components read it.

import type { ClientRunSummary, ClientRunView } from "@/lib/client-runs/types";
import type { ClayQuotaView } from "@/lib/clay/types";

/** A pull's four stages, in the order they run (scripts/lib/client-runs/settings.mjs PULL_STAGES). */
export type PullStage = "aiark_companies" | "clay_companies" | "run1" | "run2";
/** The engines' mode a pull runs in: live, or the stand-ins (demo). Kept on the run (settings.engine_mode). */
export type PullEngineMode = "live" | "demo";

/** One stage of the plan (pull.mjs planPull): its share of the one size, what it would use, and whether it would run. */
export interface PullStageView {
  stage: PullStage;
  /** The stage in plain words ("Clay's Find Companies"). */
  label: string;
  /** The client run step it runs on. */
  step: "companies_aiark" | "companies_linkedin" | "people_linkedin";
  /** Its part of the one size (the split, rounded down, the rest on the largest Clay share). */
  share: number;
  /** What it would use: its share, a Clay stage's cut to the room above Clay's reserve. 0 when skipped. */
  size: number;
  /** run; wait (it starts once what `reason` names clears); skip (with why: its share moves nowhere). */
  will: "run" | "wait" | "skip";
  code: string | null;
  /** "Skipped: ..." or "Waits: ..." in plain words; null when it runs as planned. */
  reason: string | null;
  /** Its plan's version, sent back with the click (409 `changed` when it moved). */
  version: string | null;
  /**
   * What it asks: AI Ark searches and part size; a Clay stage's queries and where its lists come from; run 2's
   * companies ready now (informative: the pull's own new companies join after their first pass), its counts, its
   * roles in order. cut_to_room: true when the room above Clay's reserve cut it.
   */
  plan: Record<string, unknown>;
}

/** Whether each engines' mode can run on the worker now (the From picker shows only when both engines' demo is ready). */
export interface PullModeView {
  ready: boolean;
  /** Each engine's own: AI Ark's company search and Clay's searches. */
  aiark: { ready: boolean; why: string | null };
  clay: { ready: boolean; why: string | null };
}

/** AI Ark's side of the plan, in credits (AI Ark's price per credit is not set, so no dollars). */
export interface PullAiArkView {
  /** About 0.1 credit a company AI Ark returns. */
  perCompany: number;
  /** The most the AI Ark stage can spend: its brake over every part (companyChainBrake). */
  brake: number;
  /** Credits left on the account for the pull's mode (a free read), or null with why. */
  creditsLeft: number | null;
  creditsError: string | null;
  /** Company pulls stop before the balance goes under this (company_pipeline.min_balance). */
  minBalance: number;
  /** A warning when the balance may stop the stage early, else null. */
  lowBalance: string | null;
}

/**
 * The seam for C10's S7 (Count matches in the one section, later): AI Ark's count stays POST /api/companies/count
 * (kept); the Clay counts come with S7 and are null until then; run 2's companies ready now cost nothing to count.
 */
export interface PullCountSeam {
  aiark: { route: "/api/companies/count"; note: string };
  clay: null;
  run2Ready: number | null;
}

/** One stage of an open pull as it stands, in words: its step's state, what it did so far, and why it waits. */
export interface PullStageNow {
  stage: PullStage;
  label: string;
  /** The step's status, or run 2's own: waiting for the first pass (first_pass), going, ended, skipped. */
  state: "not_started" | "going" | "first_pass" | "waiting" | "done" | "skipped" | "stopped" | "failed" | "cancelled";
  /** One line: "40 of 100 companies so far", "waits for the new companies' first pass: 140 of 220 still in work ...". */
  text: string;
  /** The Clay pull it runs on now, when one: its id, for the Clay tab's pull list. */
  pullId: string | null;
}

/** An open pull, as the button row shows it while it goes. */
export interface PullProgressView {
  run: ClientRunView;
  stages: PullStageNow[];
  /** Live, not frozen: good emails found so far at the people and companies the pull wrote (cached for a minute). */
  goodEmailsSoFar: number | null;
  links: { run: string; companies: string | null; people: string | null };
}

/** GET /api/pull?tag=TAG&size=N&mode=live|demo: everything the Pull card shows before a click. */
export interface PullPlanAnswer {
  /** Migration 161 is applied here (client runs take the trigger 'pull'). */
  ready: boolean;
  tag: string;
  client: { tag: string; name: string | null; status: string | null; client_type: string | null } | null;
  size: number;
  mode: PullEngineMode;
  /** The pull block of the client_runs setting: the default size, the sizes offered, the split and run 2's wait. */
  settings: { size: number; presets: number[]; split: Record<PullStage, number>; firstPassHours: number; min: number; max: number; on: boolean };
  modes: { live: PullModeView; demo: PullModeView };
  /** planPull's answer, shaped: the split's shares, each stage, the versions to send back, and whether nothing would run. */
  plan: {
    shares: Record<PullStage, number>;
    stages: Record<PullStage, PullStageView>;
    order: PullStage[];
    versions: Record<PullStage, string | null>;
    nothing: boolean;
    nothingText: string | null;
  } | null;
  /** Why the plan could not be read (a statement timed out, say), or null. */
  planError: string | null;
  /** Clay's allowance in the pull's mode: results left, the reserve, when it resets, the largest pull now, the pause. */
  allowance: ClayQuotaView | null;
  aiark: PullAiArkView | null;
  /**
   * fn_client_receive_block for the client. A churned or churning client is refused (refusal); any other block is
   * shown beside the button and must be named again with the click (receive_block in the POST body): a pull only
   * fills the database, nothing goes to campaigns.
   */
  receive: { block: string | null; refusal: { code: string; error: string } | null };
  worker: { online: boolean; pulls: boolean; atCompanies: boolean; aiark: { key: boolean; demo: boolean } | null; clay: { key: boolean; demo: boolean } } | null;
  /** Why the button can't start a pull now, in plain words, the first one first; empty: it can. */
  blockers: string[];
  /** The client's open client run (a pull or a lead run): one per client at a time. */
  open: ClientRunSummary | null;
  /** The open run, when it is a pull: its stages as they stand now. */
  progress: PullProgressView | null;
  maps: MapsButtonState;
  count: PullCountSeam;
}

/** POST /api/pull {tag, size, mode, versions, receive_block}: 201 {run, created: true}; 409 already_open with the run going; refusals with code. */
export interface PullStartAnswer {
  run?: ClientRunSummary;
  created?: boolean;
  error?: string;
  code?: string;
  /** 409 changed: the plan moved since the page read it. */
  changed?: boolean;
  /** 409 receive_block: the block to name with the next click. */
  block?: string;
}

// ── History ─────────────────────────────────────────────────────────────────

/** The history's chips (All is every group). */
export type PullHistoryGroup = "pulls" | "companies" | "people" | "maps" | "topups";
export const PULL_HISTORY_GROUPS: readonly PullHistoryGroup[] = ["pulls", "companies", "people", "maps", "topups"];
export type PullHistoryKind = "client_run" | "aiark_run" | "company_pull" | "people_run" | "clay_pull" | "maps_run" | "maps_places";

/** An action a history entry offers: the route to POST and its body (the tab's own cancel or Buy). */
export interface PullHistoryAction {
  route: string;
  body: Record<string, string>;
  label: string;
}

/** One entry of the history: a pull or a lead run (its stages inside), or an engine run no client run started. */
export interface PullHistoryEntry {
  /** kind:id, unique in the list. */
  key: string;
  kind: PullHistoryKind;
  group: PullHistoryGroup;
  id: string;
  tag: string;
  title: string;
  status: string;
  statusLabel: string;
  open: boolean;
  mode: "live" | "demo" | "preview" | null;
  /** When it was made (ISO); the list's order. */
  at: string;
  finished_at: string | null;
  /** Who started it ("the weekly top-up", "a lead run"), or null. */
  by: string | null;
  /** What it was asked for, in words, or null. */
  size: string | null;
  used: { credits: number | null; clayResults: number | null };
  brought: { companies: number | null; people: number | null; goodEmails: number | null; places: number | null };
  /** What it brought and why it ended, as lines. */
  lines: string[];
  note: string | null;
  links: { table: string | null; run: string | null; section: string | null };
  cancel: PullHistoryAction | null;
  /** An AI Ark people run waiting for its Buy click (looked): Buy, beside Cancel. */
  buy: PullHistoryAction | null;
  /** A pull's or a lead run's steps, in order. */
  steps?: Array<{ step: string; label: string; status: string; reason: string | null }>;
  /** A company pull's parts (one entry per pull, every part counted in it). */
  parts?: number;
}

/** GET /api/pull/history?tag=TAG&kind=all|pulls|companies|people|maps|topups&before=CURSOR. */
export interface PullHistoryAnswer {
  ready: boolean;
  tag: string;
  kind: "all" | PullHistoryGroup;
  entries: PullHistoryEntry[];
  /** The `before` of the next page, or null. */
  next: string | null;
  /** Something listed is still going: poll every 5 s, else every 20 s. */
  anyOpen: boolean;
}

// ── The Maps pull (C5) ──────────────────────────────────────────────────────

/** A Maps pull's state as maps_runs keeps it: starting and refused are ours; the rest are the scraper app's. */
export type MapsRunStatus = "starting" | "refused" | "preparing" | "scraping" | "delivering" | "done" | "failed" | "cancelled";

/** The scraper app's counts for a run (the same in the preview, the start's answer and every read). */
export interface MapsCounts {
  categories: number;
  keywords: number;
  keywords_excluded: number;
  locations: number;
  locations_skipped: number;
  locations_merged: number;
  searches: number;
}

/** One Maps pull (a maps_runs row), as the button and the history show it. */
export interface MapsRunView {
  requestId: string;
  /** The scraper app's run id, once it answered; its deliveries carry it (extra.run_id). */
  runId: string | null;
  tag: string;
  status: MapsRunStatus;
  statusLabel: string;
  open: boolean;
  /** One sentence: what is happening now, or how it ended. */
  words: string;
  counts: MapsCounts | null;
  searches: { total: number; waiting: number; sent: number; failed: number } | null;
  delivery: { chunks_buffered: number; active_urls: number; sending_paused: boolean } | null;
  townsFromOnboarding: boolean | null;
  /** A failed run's error, or a refusal's code, in words. */
  error: { code: string; words: string } | null;
  /** Places this database received with the run's id, counted here (the scraper app counts none). */
  places: { deliveries: number; places: number; newRows: number };
  requestedBy: string | null;
  cancelledBy: string | null;
  createdAt: string;
  /** When this database last heard from the scraper app about it. */
  answeredAt: string | null;
  /** The scraper app's own times. */
  checkedAt: string | null;
  finishedAt: string | null;
  /** Cancel is offered while it is scraping or delivering (preparing: once it is scraping). */
  canCancel: boolean;
  cancelNote: string | null;
}

/** One of this database's checks before a Maps pull starts (C5 contract section 12). */
export interface MapsCheck {
  code: string;
  words: string;
}

/** The Maps pull button: its state, why it can't start, the open run and the newest that ended. */
export interface MapsButtonState {
  /** GMAPS_UI_URL and MAPS_RUN_KEY are set on this web service (never their values). */
  connected: boolean;
  /** not_connected: nothing is called; blocked: a check fails; open: a run is going; ready: a click shows the preview. */
  state: "not_connected" | "blocked" | "open" | "ready";
  label: string;
  /** Why it can't start (the first check that fails, or what is missing), or null. */
  why: string | null;
  /** Every check that fails now, shown even while not connected. */
  blockers: MapsCheck[];
  /** Worth knowing, not a refusal: the client off company pulls (its places are kept, held). */
  notes: string[];
  open: MapsRunView | null;
  last: MapsRunView | null;
  /** Newest first, at most 10. */
  runs: MapsRunView[];
  /** How often the panel polls GET /api/pull/maps while a run is open (never more often than every 30 s). */
  pollSeconds: number;
}

/** POST /api/pull/maps {tag, dry_run: true}: what the confirm shows. Nothing is made. */
export interface MapsPreviewAnswer {
  preview: {
    counts: MapsCounts | null;
    townsFromOnboarding: boolean | null;
    activeUrls: number | null;
    sendingPaused: boolean | null;
    termsVersion: string | null;
  };
  /** The client's newest run from the scraper app's own list (any caller), or null. */
  newest: MapsRunView | null;
  /** Whether a start may follow (every check passed and the card has exactly one active URL). */
  canStart: boolean;
  why: string | null;
}

/** POST /api/pull/maps {tag}: 201 a run made; 200 the same request answered again; 202 still starting; else an error with code. */
export interface MapsStartAnswer {
  run?: MapsRunView;
  created?: boolean;
  /** No answer yet: the same request is sent again by the next poll (it can never make a second run). */
  retrying?: boolean;
  error?: string;
  code?: string;
}
