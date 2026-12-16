import type { PoolClient } from "pg";
import { workerState } from "@/lib/enrich/queries";
import { CLIENT_RUNS_CAPABILITY, OPEN_STATUSES } from "../../../scripts/lib/client-runs/advance.mjs";
import { clientRunBudget, readClientRunSettings, SWITCHED_STEPS, triggerRefusal } from "../../../scripts/lib/client-runs/settings.mjs";
import { pullLinks } from "../../../scripts/lib/client-runs/pull.mjs";
import type {
  ClientRunBudget,
  ClientRunIssueView,
  ClientRunStepKey,
  ClientRunStepView,
  ClientRunSummary,
  ClientRunView,
  EngineRunView,
  LeadRunsState,
  PullRunLink,
  PullStepLinks,
  RunCheck,
  RunsAnswer,
  StepPlan,
} from "./types";
import { stepLabel, stepWords } from "./words";

// What the lead run routes read (/api/client-runs: the list, one run). The
// tables are server-only (migration 156), so every read goes through the web
// app's own pg pool, inside the caller's transaction. Nothing here writes:
// Run now is createClientRun (scripts/lib/client-runs/advance.mjs), cancel is
// cancelClientRun (scripts/lib/client-runs/cancel.mjs). The worker names steps
// by key in the texts it keeps ("{people_linkedin}"); every such text goes out
// with the steps' labels in their place (stepWords in ./words.ts).

const n = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? 0 : Number(v));
const nOrNull = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

/** ISO text of a timestamp column (pg gives a Date), or null. */
function iso(v: unknown): string | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** History pages hold at most this many runs. */
export const HISTORY_MAX = 100;

/** Whether Run now can start now, in plain words (the refusals createClientRun gives, said ahead of a click). */
export async function leadRunsState(c: PoolClient): Promise<LeadRunsState> {
  const { runs, batches } = await readClientRunSettings(c);
  const money = clientRunBudget(batches, runs);
  const w = await workerState(c);
  const caps = w?.info?.capabilities;
  const look = obj(obj(w?.info).client_runs).last_look;
  const worker = w
    ? {
        online: w.online,
        secondsAgo: w.seconds_ago,
        clientRuns: Array.isArray(caps) && caps.includes(CLIENT_RUNS_CAPABILITY),
        lastLook: typeof look === "string" ? look : null,
      }
    : null;
  const steps = Object.fromEntries(SWITCHED_STEPS.map((s: string) => [s, runs.steps[s] === true])) as Partial<Record<ClientRunStepKey, boolean>>;
  const anyStep = Object.values(steps).some(Boolean);
  const blockers: string[] = [];
  const off = triggerRefusal(runs, "run_now");
  if (off?.code === "runs_off") blockers.push("Lead runs are off: no run can start until they are switched on.");
  else if (off) blockers.push("Run now is off: no run can start from here until it is switched on.");
  if (!anyStep) blockers.push("No step of the lead runs is switched on.");
  if (!worker) blockers.push("No enrichment worker has run yet, so no run can start.");
  else if (!worker.online) blockers.push("The enrichment worker is not running, so no run can start.");
  else if (!worker.clientRuns) blockers.push("The worker running now doesn't do lead runs yet. Deploy the latest worker.");
  return {
    enabled: runs.enabled,
    runNow: runs.triggers.run_now === true,
    steps,
    anyStep,
    price: { usdPerCredit: batches.usd_per_credit, usdPerClient: batches.usd_per_client, credits: money.ok ? money.credits : null },
    worker,
    blockers,
    liveBlocker: money.ok ? null : money.reason,
  };
}

const RUN_FIELDS = `r.id, r.client_tag, r.trigger, r.mode, r.status, r.note, r.reason_code, r.stop_reason, r.last_error, r.cycle_date::text AS cycle_date,
  r.budget, r.budget_credits::float8 AS budget_credits, r.held_credits::float8 AS held_credits, r.used_credits::float8 AS used_credits,
  r.totals, r.open_issues, r.created_at, r.started_at, r.paid_done_at, r.finished_at, r.tallied_at, r.updated_at,
  ct.name AS client_name, coalesce(up.full_name, up.email) AS requested_by_name`;
const RUN_FROM = `client_runs r LEFT JOIN client_tags ct ON ct.tag = r.client_tag LEFT JOIN user_profiles up ON up.id = r.requested_by`;

type RunRow = Record<string, unknown>;
type StepRow = Record<string, unknown>;

function totalsOf(v: unknown): ClientRunSummary["totals"] {
  const t = obj(v);
  const out: ClientRunSummary["totals"] = {};
  for (const k of ["credits", "clay_results", "people_pulled", "leads_added", "companies", "people_bought", "clay_people", "good_emails", "pushed", "held", "already_had"] as const) {
    if (t[k] !== undefined) out[k] = n(t[k]);
  }
  return out;
}

function summaryOf(r: RunRow, steps: StepRow[]): ClientRunSummary {
  const status = String(r.status) as ClientRunSummary["status"];
  return {
    id: String(r.id),
    tag: String(r.client_tag),
    client_name: (r.client_name as string | null) ?? null,
    trigger: r.trigger as ClientRunSummary["trigger"],
    mode: r.mode as ClientRunSummary["mode"],
    status,
    open: (OPEN_STATUSES as readonly string[]).includes(status),
    note: stepWords((r.note as string | null) ?? null),
    cycle_date: (r.cycle_date as string | null) ?? null,
    requested_by_name: (r.requested_by_name as string | null) ?? null,
    created_at: iso(r.created_at) ?? "",
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    budget_credits: nOrNull(r.budget_credits),
    used_credits: n(r.used_credits),
    held_credits: n(r.held_credits),
    open_issues: n(r.open_issues),
    totals: totalsOf(r.totals),
    steps: steps.map((s) => ({
      step: s.step as ClientRunStepKey,
      label: stepLabel(String(s.step)),
      status: s.status as ClientRunStepView["status"],
      reason: stepWords((s.reason as string | null) ?? null),
      next_try_at: iso(s.next_try_at),
    })),
  };
}

async function stepsFor(c: PoolClient, ids: string[]): Promise<Map<string, StepRow[]>> {
  const out = new Map<string, StepRow[]>();
  if (!ids.length) return out;
  const { rows } = await c.query(
    `SELECT run_id::text AS run_id, step, status, reason, next_try_at FROM client_run_steps WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, position`,
    [ids]
  );
  for (const s of rows) {
    const list = out.get(s.run_id) ?? [];
    list.push(s);
    out.set(s.run_id, list);
  }
  return out;
}

/**
 * The runs going now (one per client at most), then the closed ones, newest
 * first: every client's, or one client's. `before` pages the history by its
 * created_at; a limit of 0 reads the open runs only.
 */
export async function runsList(
  c: PoolClient,
  { tag = null, limit = 30, before = null, trigger = null }: { tag?: string | null; limit?: number; before?: string | null; trigger?: string | null } = {}
): Promise<Omit<RunsAnswer, "ready" | "state">> {
  const open = [...OPEN_STATUSES];
  const { rows: openRows } = await c.query(
    `SELECT ${RUN_FIELDS} FROM ${RUN_FROM} WHERE r.status = ANY($1::text[]) AND ($2::text IS NULL OR r.client_tag = $2) AND ($3::text IS NULL OR r.trigger = $3)
      ORDER BY r.created_at DESC`,
    [open, tag, trigger]
  );
  let historyRows: RunRow[] = [];
  let next: string | null = null;
  const take = Math.max(0, Math.min(HISTORY_MAX, Math.floor(limit)));
  if (take > 0) {
    // The cursor is created_at to the microsecond (a Date would cut it to the millisecond and could skip a run).
    const { rows } = await c.query(
      `SELECT ${RUN_FIELDS}, to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor FROM ${RUN_FROM}
        WHERE r.status <> ALL($1::text[]) AND ($2::text IS NULL OR r.client_tag = $2) AND ($3::timestamptz IS NULL OR r.created_at < $3::timestamptz)
          AND ($5::text IS NULL OR r.trigger = $5)
        ORDER BY r.created_at DESC LIMIT $4`,
      [open, tag, before, take + 1, trigger]
    );
    historyRows = rows.slice(0, take);
    next = rows.length > take ? String(historyRows.at(-1)?.cursor ?? "") || null : null;
  }
  const steps = await stepsFor(c, [...openRows, ...historyRows].map((r) => String(r.id)));
  return {
    open: openRows.map((r) => summaryOf(r, steps.get(String(r.id)) ?? [])),
    history: historyRows.map((r) => summaryOf(r, steps.get(String(r.id)) ?? [])),
    next,
  };
}

/** One run as the lists show it, or null. */
export async function runSummary(c: PoolClient, id: string): Promise<ClientRunSummary | null> {
  const { rows: [r] } = await c.query(`SELECT ${RUN_FIELDS} FROM ${RUN_FROM} WHERE r.id = $1`, [id]);
  if (!r) return null;
  const steps = await stepsFor(c, [String(r.id)]);
  return summaryOf(r, steps.get(String(r.id)) ?? []);
}

function budgetOf(v: unknown): ClientRunBudget | null {
  const b = obj(v);
  if (!Object.keys(b).length) return null;
  const steps = obj(b.steps);
  return {
    ok: b.ok === true,
    usd: nOrNull(b.usd) ?? undefined,
    usdPerCredit: nOrNull(b.usdPerCredit) ?? undefined,
    credits: nOrNull(b.credits) ?? undefined,
    batchCredits: nOrNull(b.batchCredits) ?? undefined,
    minBalance: nOrNull(b.minBalance) ?? undefined,
    steps: Object.fromEntries(Object.entries(steps).map(([k, x]) => [k, n(x)])) as ClientRunBudget["steps"],
    code: typeof b.code === "string" ? b.code : undefined,
    reason: typeof b.reason === "string" ? b.reason : undefined,
  };
}

function checksOf(totals: unknown): Record<string, RunCheck> | null {
  const checks = obj(obj(obj(totals).preview).checks);
  if (!Object.keys(checks).length) return null;
  return Object.fromEntries(
    Object.entries(checks).map(([k, v]) => {
      const x = obj(v);
      return [k, { ok: x.ok === true, code: typeof x.code === "string" ? x.code : undefined, reason: typeof x.reason === "string" ? x.reason : undefined }];
    })
  );
}

/** A pull's people step's two runs (links.pull, read with pullLinks' defaults), or null for any other step. */
function pullStepOf(s: StepRow): PullStepLinks | null {
  if (s.step !== "people_linkedin" || !obj(obj(s.links).pull) || !Object.keys(obj(obj(s.links).pull)).length) return null;
  const L = pullLinks(s);
  const run = (r: ReturnType<typeof pullLinks>["run1"]): PullRunLink => {
    const end = obj(r.end);
    const skipped = obj(r.skipped);
    return {
      size: r.size,
      passed: r.passed,
      id: r.id,
      started: r.started,
      end: r.end
        ? { status: String(end.status ?? ""), code: typeof end.code === "string" ? end.code : null, used: n(end.used), words: String(end.words ?? ""), at: String(end.at ?? "") }
        : null,
      skipped: r.skipped ? { code: typeof skipped.code === "string" ? skipped.code : null, reason: typeof skipped.reason === "string" ? skipped.reason : null } : null,
    };
  };
  const g = obj(L.gate);
  const counts = obj(g.counts);
  return {
    phase: L.phase as PullStepLinks["phase"],
    run1: run(L.run1),
    run2: run(L.run2),
    gate: L.gate
      ? {
          ...(typeof g.since === "string" ? { since: g.since } : {}),
          ...(typeof g.until === "string" ? { until: g.until } : {}),
          ...(typeof g.opened === "string" ? { opened: g.opened } : {}),
          ...(typeof g.late === "boolean" ? { late: g.late } : {}),
          ...(Object.keys(counts).length ? { counts: { rows: n(counts.rows), inWork: n(counts.inWork), peopleInWork: n(counts.peopleInWork) } } : {}),
        }
      : null,
  };
}

/** A step's preview plan, its reason (a step's own reason, or a check's) with the steps it names labelled. */
const planOf = (p: StepPlan): StepPlan => (typeof p.reason === "string" ? { ...p, reason: stepWords(p.reason) } : p);

function stepView(s: StepRow): ClientRunStepView {
  const log = Array.isArray(s.log) ? (s.log as Array<Record<string, unknown>>) : [];
  return {
    id: n(s.id),
    step: s.step as ClientRunStepKey,
    label: stepLabel(String(s.step)),
    position: n(s.position),
    lane: nOrNull(s.lane),
    status: s.status as ClientRunStepView["status"],
    engine: (s.engine as string | null) ?? null,
    engine_ids: strings(s.engine_ids),
    plan: s.plan && typeof s.plan === "object" ? planOf(s.plan as StepPlan) : null,
    size_requested: nOrNull(s.size_requested),
    budget_credits: nOrNull(s.budget_credits),
    credits_held: n(s.credits_held),
    credits_used: n(s.credits_used),
    counts: obj(s.counts),
    attempts: n(s.attempts),
    next_try_at: iso(s.next_try_at),
    reason_code: (s.reason_code as string | null) ?? null,
    reason: stepWords((s.reason as string | null) ?? null),
    last_error: (s.last_error as string | null) ?? null,
    log: log.map((l) => ({ at: String(l.at ?? ""), text: stepWords(String(l.text ?? "")) })),
    started_at: iso(s.started_at),
    finished_at: iso(s.finished_at),
    pull: pullStepOf(s),
  };
}

/** The engine runs a run's steps started: its AI Ark tab pulls, every part of its company pulls, its people runs, its Clay pulls and its push batches. */
async function enginesOf(c: PoolClient, run: RunRow, steps: ClientRunStepView[]): Promise<EngineRunView[]> {
  const out: EngineRunView[] = [];
  const idsOf = (engine: string) => steps.filter((s) => s.engine === engine).flatMap((s) => s.engine_ids.map((id) => ({ id, step: s.step })));
  const stepById = (list: Array<{ id: string; step: ClientRunStepKey }>) => new Map(list.map((x) => [x.id, x.step]));

  const pulls = idsOf("aiark_runs");
  if (pulls.length) {
    const at = stepById(pulls);
    const { rows } = await c.query(
      `SELECT id::text AS id, status, size_requested, pulled, credits_used::float8 AS credits, table_id::text AS table_id, stop_reason, last_error, created_at, finished_at
         FROM aiark_runs WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
      [pulls.map((x) => x.id)]
    );
    for (const r of rows) {
      out.push({
        id: r.id, step: at.get(r.id) ?? "people_aiark", kind: "aiark_runs", status: r.status, done: n(r.pulled), size: nOrNull(r.size_requested),
        credits: nOrNull(r.credits), part: null, table_id: r.table_id ?? null, stop_reason: r.stop_reason ?? null, last_error: r.last_error ?? null,
        created_at: iso(r.created_at) ?? "", finished_at: iso(r.finished_at),
      });
    }
  }
  // Every part of a company pull keeps the run in its filters (a part the worker queued after the first one included).
  if (steps.some((s) => s.engine === "aiark_company_runs")) {
    const { rows } = await c.query(
      `SELECT id::text AS id, status, size_requested, pulled, credits_used::float8 AS credits, table_id::text AS table_id, stop_reason, last_error,
              created_at, finished_at, filters->'client_run'->>'step' AS step, (progress #>> '{series,part}')::int AS part
         FROM aiark_company_runs
        WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2
        ORDER BY created_at`,
      [run.client_tag, String(run.id)]
    );
    for (const r of rows) {
      out.push({
        id: r.id, step: r.step as ClientRunStepKey, kind: "aiark_company_runs", status: r.status, done: n(r.pulled), size: nOrNull(r.size_requested),
        credits: nOrNull(r.credits), part: nOrNull(r.part), table_id: r.table_id ?? null, stop_reason: r.stop_reason ?? null, last_error: r.last_error ?? null,
        created_at: iso(r.created_at) ?? "", finished_at: iso(r.finished_at),
      });
    }
  }
  const people = idsOf("aiark_people_runs");
  if (people.length) {
    const at = stepById(people);
    const { rows } = await c.query(
      `SELECT id::text AS id, status, max_people, bought, credits_used::float8 AS credits, people_table_id::text AS table_id, stop_reason, last_error, created_at, finished_at
         FROM aiark_people_runs WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
      [people.map((x) => x.id)]
    );
    for (const r of rows) {
      out.push({
        id: r.id, step: at.get(r.id) ?? "decision_makers", kind: "aiark_people_runs", status: r.status, done: n(r.bought), size: nOrNull(r.max_people),
        credits: nOrNull(r.credits), part: null, table_id: r.table_id ?? null, stop_reason: r.stop_reason ?? null, last_error: r.last_error ?? null,
        created_at: iso(r.created_at) ?? "", finished_at: iso(r.finished_at),
      });
    }
  }
  // Its Clay pulls (Find People and Find Companies from LinkedIn (Clay)): each keeps the run in its filters, as a
  // company pull's parts do. Clay results read, not AI Ark credits.
  if (steps.some((s) => s.engine === "clay_runs")) {
    const { rows } = await c.query(
      `SELECT id::text AS id, status, size_requested, fetched, written, table_id::text AS table_id, stop_reason, last_error, created_at, finished_at,
              filters->'client_run'->>'step' AS step, CASE WHEN filters->>'phase' = 'at_companies' THEN 'at_companies' END AS phase
         FROM clay_runs
        WHERE client_tag = $1 AND filters->'client_run'->>'id' = $2
        ORDER BY created_at`,
      [run.client_tag, String(run.id)]
    );
    for (const r of rows) {
      out.push({
        id: r.id, step: r.step as ClientRunStepKey, kind: "clay_runs", status: r.status, done: n(r.fetched), written: n(r.written), phase: r.phase ?? null, size: nOrNull(r.size_requested),
        credits: null, part: null, table_id: r.table_id ?? null, stop_reason: r.stop_reason ?? null, last_error: r.last_error ?? null,
        created_at: iso(r.created_at) ?? "", finished_at: iso(r.finished_at),
      });
    }
  }
  return out;
}

/** The push batches a run's push step queued (links.push.batches), as engine runs. */
async function pushBatchesOf(c: PoolClient, rawSteps: StepRow[]): Promise<EngineRunView[]> {
  const push = rawSteps.find((s) => s.step === "push");
  const ids = strings(obj(obj(push?.links).push).batches).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  if (!ids.length) return [];
  const { rows } = await c.query(
    `SELECT id::text AS id, status, total, sent, error, created_at, completed_at FROM push_batches WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
    [ids]
  );
  return rows.map((r) => ({
    id: r.id, step: "push" as const, kind: "push_batches" as const, status: r.status, done: n(r.sent), size: nOrNull(r.total), credits: null, part: null,
    table_id: null, stop_reason: null, last_error: r.error ?? null, created_at: iso(r.created_at) ?? "", finished_at: iso(r.completed_at),
  }));
}

/** One run, all of it: its steps in the client's order, its needs-attention lines and the engine runs it started. Null: no such run. */
export async function runView(c: PoolClient, id: string): Promise<ClientRunView | null> {
  const { rows: [r] } = await c.query(`SELECT ${RUN_FIELDS} FROM ${RUN_FROM} WHERE r.id = $1`, [id]);
  if (!r) return null;
  const { rows: rawSteps } = await c.query(`SELECT * FROM client_run_steps WHERE run_id = $1 ORDER BY position`, [id]);
  const { rows: issues } = await c.query(
    `SELECT id, step, code, owner, severity, count, samples, message, fix, fix_link, auto_retry, next_retry_at, state, first_seen_at, last_seen_at
       FROM client_run_issues WHERE run_id = $1
      ORDER BY (state IN ('open', 'retrying')) DESC, CASE severity WHEN 'blocking' THEN 0 WHEN 'partial' THEN 1 ELSE 2 END, last_seen_at DESC`,
    [id]
  );
  const stepViews = rawSteps.map(stepView);
  const engines = [...(await enginesOf(c, r, stepViews)), ...(await pushBatchesOf(c, rawSteps))];
  return {
    ...summaryOf(r, rawSteps),
    reason_code: (r.reason_code as string | null) ?? null,
    stop_reason: (r.stop_reason as string | null) ?? null,
    last_error: (r.last_error as string | null) ?? null,
    paid_done_at: iso(r.paid_done_at),
    tallied_at: iso(r.tallied_at),
    updated_at: iso(r.updated_at) ?? "",
    budget: budgetOf(r.budget),
    checks: checksOf(r.totals),
    stepViews,
    issues: issues.map(
      (i): ClientRunIssueView => ({
        id: n(i.id),
        step: (i.step as ClientRunStepKey | null) ?? null,
        code: String(i.code),
        owner: i.owner,
        severity: i.severity,
        count: n(i.count),
        samples: strings(i.samples).slice(0, 5),
        message: stepWords(String(i.message)),
        fix: i.fix ?? null,
        fix_link: i.fix_link ?? null,
        auto_retry: i.auto_retry === true,
        next_retry_at: iso(i.next_retry_at),
        state: i.state,
        first_seen_at: iso(i.first_seen_at) ?? "",
        last_seen_at: iso(i.last_seen_at) ?? "",
      })
    ),
    engines,
  };
}

/** Who a person is, for a run's note ("Cancelled by …"): their name, else their email, else null. */
export async function personName(c: PoolClient, userId: string): Promise<string | null> {
  const { rows } = await c.query(`SELECT coalesce(nullif(btrim(full_name), ''), email) AS name FROM user_profiles WHERE id = $1`, [userId]);
  return rows[0]?.name ?? null;
}

/** A missing table or column: migration 156 is not applied here yet. */
export function notReady(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703";
}
