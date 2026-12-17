import type { PoolClient } from "pg";
import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";
import { CLAY_RUN_FIELDS, clayQuotaView, clayWorkerView, hasPurposeColumn } from "../../../scripts/lib/clay/start.mjs";
import { companyChainBrake, OPEN_STATUSES } from "../../../scripts/lib/client-runs/advance.mjs";
import { planPull, PULL_CAPABILITY, pullReceiveCheck, type pullWorkerNow } from "../../../scripts/lib/client-runs/pull.mjs";
import { CLIENT_RUNS_RANGES, PULL_STAGES, readClientRunSettings, triggerRefusal } from "../../../scripts/lib/client-runs/settings.mjs";
import { clientInfo } from "../../../scripts/lib/aiark/start-run.mjs";
import { geoFor } from "../../../scripts/lib/enrich/client-checks.mjs";
import { settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import { runSummary, runView } from "@/lib/client-runs/server";
import { workerState } from "@/lib/enrich/queries";
import type { ClientRunStepView } from "@/lib/client-runs/types";
import { ENGINE_STATUS_LABEL, fmt, RUN_STATUS_LABEL, STEP_LABELS, stepWords, TRIGGER_LABEL } from "@/lib/client-runs/words";
import { pullHref } from "./href";
import { mapsButton, mapsRowsPage, mapsViews, type MapsConnection } from "./maps";
import type {
  PullAiArkView,
  PullEngineMode,
  PullHistoryAnswer,
  PullHistoryEntry,
  PullHistoryGroup,
  PullModeView,
  PullPlanAnswer,
  PullProgressView,
  PullStage,
  PullStageNow,
  PullStageView,
} from "./types";
import { MAPS_STATUS_LABEL, PULL_STAGE_LABEL } from "./words";

// The one pull, server side (C2 stage 8): what GET /api/pull, POST /api/pull
// and GET /api/pull/history read. The click itself is createClientRun with
// the trigger 'pull' (scripts/lib/client-runs/advance.mjs), its plan
// planPull (scripts/lib/client-runs/pull.mjs): both shared with the worker,
// so the page shows exactly what the click checks. Every read runs inside the
// caller's read-only transaction; nothing here writes and nothing here asks
// AI Ark, Clay or the scraper app (the route reads AI Ark's free balance
// after its transaction, as the AI Ark tab does).

/** AI Ark's credits a company returned (when its X-Credit header is missing): the company pulls' own estimate. */
export const PER_COMPANY = 0.1;
/** History pages hold this many entries. */
export const HISTORY_PAGE = 20;

const n = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? 0 : Number(v));
const nOrNull = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const plural = (k: number, one: string, many = `${one}s`) => `${fmt(k)} ${Math.round(k) === 1 ? one : many}`;
const iso = (v: unknown): string | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
/** A refusal's words before any click: "so nothing was started" goes (nothing was asked). */
const beforeClick = (s: string) => s.replace(/,? so nothing was started(?=[.:])/g, "");

// ── The plan (GET /api/pull) ────────────────────────────────────────────────

/**
 * The worker as a pull reads it (pull.mjs pullWorkerNow's shape: online, its capabilities, its Clay part and its AI
 * Ark part, never a key), from the heartbeat as this app reads it everywhere else (workerState). Null: no heartbeat.
 */
export async function pullWorker(c: PoolClient): Promise<Awaited<ReturnType<typeof pullWorkerNow>>> {
  const w = await workerState(c);
  if (!w) return null;
  const info = obj(w.info);
  const aiark = obj(info.aiark);
  return {
    online: w.online,
    capabilities: info.capabilities,
    clay: info.clay ?? null,
    aiark: info.aiark ? { key: aiark.key === true, demo: aiark.demo === true } : null,
  };
}

/** Whether each engine can run in each mode on the worker now (its heartbeat: AI Ark's key or demo, Clay's key or demo). */
function modesOf(worker: Awaited<ReturnType<typeof pullWorkerNow>>): { live: PullModeView; demo: PullModeView } {
  const view = clayWorkerView(worker);
  const off = !worker?.online ? "the worker is not running." : null;
  const one = (mode: PullEngineMode): PullModeView => {
    const aiark = off
      ? { ready: false, why: off }
      : mode === "live"
        ? worker?.aiark?.key ? { ready: true, why: null } : { ready: false, why: "the worker holds no AI Ark key (AIARK_API_KEY)." }
        : worker?.aiark?.demo ? { ready: true, why: null } : { ready: false, why: "demo AI Ark pulls are off on the worker (AIARK_DEMO=1)." };
    const clay = off
      ? { ready: false, why: off }
      : !view.capable
        ? { ready: false, why: "the worker doesn't do Clay searches yet." }
        : mode === "live"
          ? view.key ? { ready: true, why: null } : { ready: false, why: "the worker holds no Clay key (CLAY_API_KEY)." }
          : view.demo ? { ready: true, why: null } : { ready: false, why: "demo Clay pulls are off on the worker (CLAY_DEMO=1)." };
    return { ready: aiark.ready && clay.ready, aiark, clay };
  };
  return { live: one("live"), demo: one("demo") };
}

/** A stage of planPull's answer as the page reads it. */
function stageView(st: Record<string, unknown>): PullStageView {
  const stage = st.stage as PullStage;
  return {
    stage,
    label: PULL_STAGE_LABEL[stage],
    step: st.step as PullStageView["step"],
    share: n(st.share),
    size: n(st.size),
    will: st.will as PullStageView["will"],
    code: typeof st.code === "string" ? st.code : null,
    reason: typeof st.reason === "string" ? st.reason : null,
    version: typeof st.version === "string" ? st.version : null,
    plan: obj(st.plan),
  };
}

/**
 * Everything the Pull card shows for a client before a click, read only (15 s): the split and each stage (planPull:
 * the client's switches, the worker, the engines' plans and their blockers, Clay's pause and the room above its
 * reserve), Clay's allowance in the pull's mode, AI Ark's brake (the credits are read by the route), the client's
 * receive block, the worker, why the button can't start now, the client's open run and, for an open pull, its
 * stages as they stand, the Maps pull's state and the count's seam. `aiark.creditsLeft` is null here.
 */
export async function pullPlanView(
  c: PoolClient,
  { tag, size, mode, maps }: { tag: string; size: number | null; mode: PullEngineMode; maps: MapsConnection }
): Promise<PullPlanAnswer> {
  const { runs } = await readClientRunSettings(c);
  const { rows: settingRows } = await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM enrich_settings`);
  const s = settingsFrom(settingRows);
  const pull = runs.pull;
  const n1 = size ?? pull.size;
  const client = await clientInfo(c, tag);
  const worker = await pullWorker(c);
  const receive = await pullReceiveCheck(c, { tag, status: client?.status ?? null });
  const geo = (await geoFor(c)).geo;

  // planPull in a savepoint of its own: a statement that fails there (run 2's count timing out, say) leaves the rest.
  let plan: PullPlanAnswer["plan"] = null;
  let planError: string | null = null;
  let raw: Awaited<ReturnType<typeof planPull>> | null = null;
  await c.query("SAVEPOINT pull_plan");
  try {
    raw = await planPull(c, { tag, size: n1, mode, worker, geo, runs, settings: s, client });
    await c.query("RELEASE SAVEPOINT pull_plan");
    const stages = Object.fromEntries(PULL_STAGES.map((k: string) => [k, stageView(obj((raw!.stages as Record<string, unknown>)[k]))])) as Record<PullStage, PullStageView>;
    plan = {
      shares: raw.shares as Record<PullStage, number>,
      stages,
      order: [...PULL_STAGES] as PullStage[],
      versions: raw.versions as Record<PullStage, string | null>,
      nothing: raw.nothing,
      nothingText: raw.nothingText ? beforeClick(raw.nothingText) : null,
    };
  } catch (e) {
    await c.query("ROLLBACK TO SAVEPOINT pull_plan").catch(() => {});
    planError = e instanceof Error ? e.message.slice(0, 300) : "The plan could not be read";
  }

  const allowance = raw?.allowance?.workspaceId
    ? ((await clayQuotaView(c, { workspaceId: raw.allowance.workspaceId, demo: mode === "demo", pct: s.clay_search.reserve_pct })) as PullPlanAnswer["allowance"])
    : null;
  const ai = plan?.stages.aiark_companies;
  const aiark: PullAiArkView = {
    perCompany: PER_COMPANY,
    brake: ai && ai.will !== "skip" ? companyChainBrake(ai.size, n(ai.plan.searches) || 1, n(ai.plan.part_size) || ai.size) : 0,
    creditsLeft: null,
    creditsError: null,
    minBalance: s.company_pipeline.min_balance,
    lowBalance: null,
  };

  const { rows: [openRow] } = await c.query<{ id: string }>(
    `SELECT id::text AS id FROM client_runs WHERE client_tag = $1 AND status = ANY($2::text[]) ORDER BY created_at DESC LIMIT 1`,
    [tag, [...OPEN_STATUSES]]
  );
  const open = openRow ? await runSummary(c, openRow.id) : null;
  const progress = open?.trigger === "pull" ? await pullProgress(c, openRow.id) : null;

  const caps = Array.isArray(worker?.capabilities) ? (worker?.capabilities as string[]) : [];
  const view = clayWorkerView(worker);
  const blockers: string[] = [];
  const off = triggerRefusal(runs, "pull");
  if (off) blockers.push(beforeClick(off.reason));
  if (!client) blockers.push(`${tag} is not a client.`);
  if (receive.refusal) blockers.push(beforeClick(receive.refusal.error));
  if (!worker) blockers.push("No enrichment worker has run yet, so no pull can start.");
  else if (!worker.online) blockers.push("The enrichment worker is not running, so no pull can start.");
  else if (!caps.includes(PULL_CAPABILITY)) blockers.push("The worker running now doesn't do pulls yet. Deploy the latest worker.");
  if (open) {
    blockers.push(
      open.trigger === "pull"
        ? `A pull of ${tag}'s is going: one at a time. The next one can start once it has ended.`
        : `${tag} has a lead run going (${TRIGGER_LABEL[open.trigger]}): a pull can start once it has ended.`
    );
  }
  if (plan?.nothing && plan.nothingText) blockers.push(plan.nothingText);
  if (planError) blockers.push("The plan could not be read just now, so the button waits: reload in a moment.");

  return {
    ready: true,
    tag,
    client: client ? { tag: client.tag, name: client.name ?? null, status: client.status ?? null, client_type: client.client_type ?? null } : null,
    size: n1,
    mode,
    settings: {
      size: pull.size,
      presets: [...pull.presets],
      split: { ...pull.split } as Record<PullStage, number>,
      firstPassHours: pull.first_pass_hours,
      min: CLIENT_RUNS_RANGES.pull_size.min,
      max: CLIENT_RUNS_RANGES.pull_size.max,
      on: !off,
    },
    modes: modesOf(worker),
    plan,
    planError,
    allowance,
    aiark,
    receive: { block: receive.block, refusal: receive.refusal ? { code: receive.refusal.code, error: receive.refusal.error } : null },
    worker: worker
      ? {
          online: worker.online,
          pulls: caps.includes(PULL_CAPABILITY),
          atCompanies: view.atCompanies,
          aiark: worker.aiark ? { key: worker.aiark.key === true, demo: worker.aiark.demo === true } : null,
          clay: { key: view.key, demo: view.demo },
        }
      : null,
    blockers,
    open,
    progress,
    maps: await mapsButton(c, tag, maps),
    count: {
      aiark: {
        route: "/api/companies/count",
        note: "AI Ark's Count matches stays on the AI Ark tab (POST /api/companies/count). The Clay counts come with C10's S7.",
      },
      clay: null,
      run2Ready: plan ? nOrNull(plan.stages.run2.plan.ready) : null,
    },
  };
}

/** AI Ark's balance for the pull's mode, with the low-balance warning (the route reads the balance after its transaction). */
export function withCredits(a: PullAiArkView, left: { credits: number | null; error: string | null }, stageSize: number): PullAiArkView {
  const credits = left.credits;
  const low =
    credits !== null && stageSize > 0 && credits - a.minBalance < stageSize * a.perCompany
      ? `AI Ark's account has ${fmt(credits)} credits and company pulls stop at ${fmt(a.minBalance)}, so AI Ark's company search may stop early.`
      : null;
  return { ...a, creditsLeft: credits, creditsError: left.error, lowBalance: low };
}

// ── An open pull, as it stands ──────────────────────────────────────────────

type ClayPullRow = Record<string, unknown> & { id: string; status: string; fetched: number; written: number; size_requested: number; phase: string | null; at: Record<string, unknown> | null };

const LIVE_TTL_MS = 60_000;
const goodEmailCache = new Map<string, { at: number; n: number }>();
/** Forgets the good emails counted in the last minute (the tests, to read a count again at once). */
export function forgetLiveGoodEmails(): void {
  goodEmailCache.clear();
}

/**
 * Good emails so far at what each pull wrote, counted now (not the frozen totals: a pull closes when its engines end,
 * while its people are still worked): the usable people of its Clay Find People pulls, and the usable general inboxes
 * of the company rows it wrote. Each pull's count is kept for a minute.
 */
export async function liveGoodEmails(c: PoolClient, tag: string, runIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const now = Date.now();
  const due = runIds.filter((id) => {
    const hit = goodEmailCache.get(id);
    if (hit && now - hit.at < LIVE_TTL_MS) {
      out.set(id, hit.n);
      return false;
    }
    return true;
  });
  if (!due.length) return out;
  const { rows: people } = await c.query<{ run_id: string; n: number }>(
    `SELECT q.filters -> 'client_run' ->> 'id' AS run_id, count(*) FILTER (WHERE k.usable)::int AS n
       FROM clay_runs q JOIN enrich_rows r ON r.source_id = q.source_id LEFT JOIN enrich_contacts k ON k.row_id = r.id
      WHERE q.client_tag = $1 AND q.kind = 'people' AND q.source_id IS NOT NULL AND q.filters -> 'client_run' ->> 'id' = ANY($2::text[])
      GROUP BY 1`,
    [tag, due]
  );
  // General inboxes by the row each was found under (C6 build stage 10: moved_from while it is listed under its company's
  // own row), as the run's tally counts them (scripts/lib/client-runs/tally.mjs general_emails), so a row marked a
  // duplicate later takes nothing from the pull that found it.
  const { rows: general } = await c.query<{ run_id: string; n: number }>(
    `SELECT r.client_run_id::text AS run_id, count(*) FILTER (WHERE k.usable)::int AS n
       FROM enrich_rows r
       CROSS JOIN LATERAL (
         SELECT g.usable FROM enrich_contacts g WHERE g.company_row_id = r.id AND g.kind = 'general' AND g.moved_from IS NULL
         UNION ALL
         SELECT g.usable FROM enrich_contacts g WHERE g.moved_from IS NOT NULL AND g.moved_from = r.id AND g.kind = 'general'
       ) k
      WHERE r.client_run_id = ANY($1::uuid[])
      GROUP BY 1`,
    [due]
  );
  for (const id of due) {
    const k = n(people.find((x) => x.run_id === id)?.n) + n(general.find((x) => x.run_id === id)?.n);
    goodEmailCache.set(id, { at: now, n: k });
    out.set(id, k);
  }
  if (goodEmailCache.size > 2_000) {
    for (const [id, hit] of goodEmailCache) if (now - hit.at >= LIVE_TTL_MS) goodEmailCache.delete(id);
  }
  return out;
}

const STEP_STATE: Record<string, PullStageNow["state"]> = {
  pending: "not_started",
  waiting: "waiting",
  running: "going",
  done: "done",
  skipped: "skipped",
  stopped: "stopped",
  error: "failed",
  needs_person: "failed",
  cancelled: "cancelled",
};
const PULL_STATE: Record<string, PullStageNow["state"]> = { queued: "going", running: "going", done: "done", stopped: "stopped", error: "failed", cancelled: "cancelled" };

/** A company stage now: its step's state, and what its search did so far. */
function companyStageNow(stage: PullStage, s: ClientRunStepView | undefined, clay: ClayPullRow[]): PullStageNow {
  const label = PULL_STAGE_LABEL[stage];
  if (!s) return { stage, label, state: "skipped", text: "Not part of this pull.", pullId: null };
  const state = STEP_STATE[s.status] ?? "waiting";
  const c = s.counts ?? {};
  let text: string;
  if (stage === "aiark_companies") {
    const done = `${plural(n(c.pulled), "company", "companies")} so far${s.size_requested != null ? ` of up to ${fmt(s.size_requested)}` : ""}, ${fmt(Math.round(n(c.credits) * 10) / 10)} credits`;
    text = s.status === "pending" ? "Starts at the worker's next look (about once a minute)." : s.status === "running" ? `Going: ${done}.` : s.reason ?? `${done}.`;
  } else {
    const pullRow = clay[clay.length - 1];
    const done = pullRow
      ? `${plural(n(pullRow.fetched), "result")} read of up to ${fmt(n(pullRow.size_requested))}, ${plural(n(pullRow.written), "new company", "new companies")}`
      : null;
    text = s.status === "pending" ? "Starts at the worker's next look (about once a minute)." : s.status === "running" && done ? `Going: ${done}.` : s.reason ?? (done ? `${done}.` : "");
  }
  return { stage, label, state, text: stepWords(text), pullId: stage === "clay_companies" ? clay[clay.length - 1]?.id ?? null : null };
}

/** Run 1 or run 2 now, from the people step's record of its two pulls and the pulls themselves. */
function peopleStageNow(stage: "run1" | "run2", s: ClientRunStepView | undefined, clay: ClayPullRow[], firstPassHours: number): PullStageNow {
  const label = PULL_STAGE_LABEL[stage];
  if (!s) return { stage, label, state: "skipped", text: "Not part of this pull.", pullId: null };
  const L = s.pull;
  const mine = L?.[stage];
  if (s.status === "skipped" || mine?.skipped) {
    return { stage, label, state: "skipped", text: stepWords(mine?.skipped?.reason ?? s.reason ?? "Skipped."), pullId: null };
  }
  const pullRow = mine?.id ? clay.find((p) => p.id === mine.id) ?? null : null;
  if (mine?.end) {
    return { stage, label, state: PULL_STATE[mine.end.status] ?? "done", text: mine.end.words || `It ended: ${mine.end.status}.`, pullId: mine.id };
  }
  if (pullRow) {
    const at = obj(pullRow.at);
    const role = obj(at.role);
    const text =
      stage === "run2"
        ? [
            n(at.roles) && n(role.at) ? `role ${fmt(n(role.at))} of ${fmt(n(at.roles))}` : null,
            `${plural(n(pullRow.fetched), "result")} read${at.companies != null ? ` about ${plural(n(at.companies), "company", "companies")}` : ""}`,
            `${fmt(n(pullRow.written))} new`,
            n(at.other_company) ? `${fmt(n(at.other_company))} at another company (not written)` : null,
          ].filter(Boolean).join(" · ")
        : `${plural(n(pullRow.fetched), "result")} read of up to ${fmt(n(pullRow.size_requested))}, ${plural(n(pullRow.written), "new person", "new people")}`;
    if (["queued", "running"].includes(pullRow.status)) return { stage, label, state: "going", text: `Going: ${text}.`, pullId: pullRow.id };
    // Its pull has ended and the step has not looked yet (about once a minute): the pull's own end, until it does.
    const ended = RUN_STATUS_LABEL[pullRow.status as keyof typeof RUN_STATUS_LABEL] ?? pullRow.status;
    return { stage, label, state: PULL_STATE[pullRow.status] ?? "done", text: `${ended}: ${text}. The pull moves on at the worker's next look.`, pullId: pullRow.id };
  }
  if (!["pending", "running", "waiting"].includes(s.status)) {
    // The step ended before this run was reached (a cancel, or run 1 ending the step).
    return { stage, label, state: STEP_STATE[s.status] ?? "done", text: stepWords(s.reason ?? "It ended."), pullId: null };
  }
  if (stage === "run1") {
    if (!L || L.phase === "run1") {
      return s.status === "pending" || !mine?.id
        ? { stage, label, state: "not_started", text: "Starts once both company searches have ended.", pullId: null }
        : { stage, label, state: "going", text: "Going.", pullId: mine.id };
    }
    return { stage, label, state: "done", text: "It ended.", pullId: mine?.id ?? null };
  }
  if (!L || L.phase === "run1") {
    return {
      stage, label, state: "not_started",
      text: `Starts after run 1, once the new companies have had their first pass (at most ${plural(firstPassHours, "hour")} after run 1 ends).`, pullId: null,
    };
  }
  if (L.phase === "gate") {
    // Waiting for the first pass, or for something that clears by itself (Clay's pause, another pull going, the
    // companies not counted in time: advance.mjs run2Waits, each until its deadline).
    const firstPass = !s.reason_code || s.reason_code === "first_pass";
    return { stage, label, state: firstPass ? "first_pass" : "waiting", text: stepWords(s.reason ?? "Waits for the new companies' first pass."), pullId: null };
  }
  return { stage, label, state: "going", text: stepWords(s.reason ?? "Going."), pullId: mine?.id ?? null };
}

/** An open pull as the button row shows it while it goes: the run, each stage now, the good emails so far and the links. */
export async function pullProgress(c: PoolClient, runId: string): Promise<PullProgressView | null> {
  const run = await runView(c, runId);
  if (!run || run.trigger !== "pull") return null;
  const { rows: clay } = await c.query<ClayPullRow>(
    `SELECT ${CLAY_RUN_FIELDS}, r.filters -> 'client_run' ->> 'step' AS step
       FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND r.filters -> 'client_run' ->> 'id' = $2
      ORDER BY r.created_at`,
    [run.tag, runId]
  );
  const { rows: [settings] } = await c.query<{ hours: number | null }>(`SELECT (settings #>> '{pull,first_pass_hours}')::int AS hours FROM client_runs WHERE id = $1`, [runId]);
  const step = (k: string) => run.stepViews.find((s) => s.step === k);
  const companies = clay.filter((p) => p.step === "companies_linkedin");
  const people = clay.filter((p) => p.step === "people_linkedin");
  const hours = n(settings?.hours) || 6;
  const stages: PullStageNow[] = [
    companyStageNow("aiark_companies", step("companies_aiark"), []),
    companyStageNow("clay_companies", step("companies_linkedin"), companies),
    peopleStageNow("run1", step("people_linkedin"), people, hours),
    peopleStageNow("run2", step("people_linkedin"), people, hours),
  ];
  const good = await liveGoodEmails(c, run.tag, [runId]);
  const { rows: tables } = await c.query<{ kind: string; id: string }>(
    `SELECT kind, id::text AS id FROM enrich_tables WHERE client_tag = $1 AND template IN ('companies_v2', 'people_v1')`,
    [run.tag]
  );
  const table = (kind: string) => tables.find((t) => t.kind === kind)?.id ?? null;
  return {
    run,
    stages,
    goodEmailsSoFar: good.get(runId) ?? null,
    links: {
      run: `/leads/runs/${runId}`,
      companies: table("companies") ? `/leads/clay?t=${table("companies")}` : null,
      people: table("people") ? `/leads/clay?t=${table("people")}` : null,
    },
  };
}

// ── The history (GET /api/pull/history) ─────────────────────────────────────

type Row = Record<string, unknown> & { cursor: string };
const CURSOR = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor`;
const tableLink = (id: unknown) => (typeof id === "string" && id ? `/leads/clay?t=${id}` : null);
const engineStatus = (s: string) => ENGINE_STATUS_LABEL[s] ? ENGINE_STATUS_LABEL[s][0].toUpperCase() + ENGINE_STATUS_LABEL[s].slice(1) : s;
const base = (e: Omit<PullHistoryEntry, "key" | "used" | "brought" | "lines" | "note" | "links" | "cancel" | "buy"> & Partial<PullHistoryEntry>): PullHistoryEntry => ({
  key: `${e.kind}:${e.id}`,
  used: { credits: null, clayResults: null },
  brought: { companies: null, people: null, goodEmails: null, places: null },
  lines: [],
  note: null,
  links: { table: null, run: null, section: null },
  cancel: null,
  buy: null,
  ...e,
});

/** The client runs (pulls and lead runs), each with its steps; a pull's good emails counted now. */
async function clientRunEntries(c: PoolClient, tag: string, before: string | null, take: number): Promise<Array<PullHistoryEntry & { cursor: string }>> {
  const { rows } = await c.query<Row>(
    `SELECT r.id::text AS id, r.trigger, r.mode, r.status, r.note, r.settings, r.totals, r.used_credits::float8 AS used_credits, r.created_at, r.finished_at,
            coalesce(nullif(btrim(up.full_name), ''), up.email) AS by_name, ${CURSOR("r.created_at")}
       FROM client_runs r LEFT JOIN user_profiles up ON up.id = r.requested_by
      WHERE r.client_tag = $1 AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
      ORDER BY r.created_at DESC LIMIT $3`,
    [tag, before, take]
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => String(r.id));
  const { rows: steps } = await c.query<{ run_id: string; step: string; status: string; reason: string | null }>(
    `SELECT run_id::text AS run_id, step, status, reason FROM client_run_steps WHERE run_id = ANY($1::uuid[]) ORDER BY run_id, position`,
    [ids]
  );
  const pulls = rows.filter((r) => r.trigger === "pull").map((r) => String(r.id));
  const good = pulls.length ? await liveGoodEmails(c, tag, pulls) : new Map<string, number>();
  return rows.map((r) => {
    const id = String(r.id);
    const trigger = String(r.trigger) as keyof typeof TRIGGER_LABEL;
    const isPull = trigger === "pull";
    const st = obj(r.settings);
    const p = obj(st.pull);
    const sizes = obj(p.sizes);
    const totals = obj(r.totals);
    const status = String(r.status);
    const open = (OPEN_STATUSES as readonly string[]).includes(status);
    const goodEmails = isPull ? good.get(id) ?? null : nOrNull(totals.good_emails);
    const companies = nOrNull(totals.companies);
    const people = n(totals.clay_people) + n(totals.people_bought) + n(totals.people_pulled);
    const lines = [
      companies ? `${plural(companies, "new company", "new companies")}` : null,
      people ? `${plural(people, "new person", "new people")}` : null,
      goodEmails ? `${plural(goodEmails, "good email")}${isPull ? " so far" : ""}` : null,
    ].filter(Boolean) as string[];
    return {
      ...base({
        kind: "client_run",
        group: "pulls",
        id,
        tag,
        title: isPull
          ? `Pull of up to ${fmt(n(p.size))}`
          : `${r.mode === "preview" ? "Preview of a lead run" : "Lead run"} (${TRIGGER_LABEL[trigger] ?? trigger})`,
        status,
        statusLabel: RUN_STATUS_LABEL[status as keyof typeof RUN_STATUS_LABEL] ?? status,
        open,
        mode: isPull ? (st.engine_mode === "demo" ? "demo" : "live") : r.mode === "preview" ? "preview" : "live",
        at: iso(r.created_at) ?? "",
        finished_at: iso(r.finished_at),
        by: (r.by_name as string | null) ?? (trigger === "scheduled" ? "the 1st/15th batch" : trigger === "onboarding" ? "onboarding" : null),
        size: isPull
          ? `up to ${fmt(n(p.size))}: AI Ark ${fmt(n(sizes.aiark_companies))} companies, Clay ${fmt(n(sizes.clay_companies))} companies, run 1 ${fmt(n(sizes.run1))}, run 2 ${fmt(n(sizes.run2))} results`
          : null,
      }),
      used: { credits: n(r.used_credits), clayResults: nOrNull(totals.clay_results) },
      brought: { companies, people: people || null, goodEmails, places: null },
      lines,
      note: stepWords((r.note as string | null) ?? null),
      links: { table: null, run: `/leads/runs/${id}`, section: isPull ? pullHref(tag) : null },
      cancel: open ? { route: "/api/client-runs/cancel", body: { id }, label: isPull ? "Cancel the pull" : "Cancel the run" } : null,
      steps: steps
        .filter((s) => s.run_id === id)
        .map((s) => ({ step: s.step, label: (STEP_LABELS as Record<string, string>)[s.step] ?? s.step, status: s.status, reason: stepWords(s.reason) })),
      cursor: r.cursor,
    };
  });
}

/** AI Ark tab pulls and the weekly top-ups' pulls no client run started. */
async function aiarkEntries(c: PoolClient, tag: string, before: string | null, take: number, topups: boolean | null) {
  const { rows } = await c.query<Row>(
    `SELECT r.id::text AS id, r.mode, r.status, r.size_requested, r.pulled, r.with_email, r.credits_used::float8 AS credits_used, r.table_id::text AS table_id,
            r.stop_reason, r.last_error, r.created_at, r.finished_at, r.filters ? 'topup' AS topup,
            coalesce(nullif(btrim(up.full_name), ''), up.email) AS by_name, ${CURSOR("r.created_at")}
       FROM aiark_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND NOT (r.filters ? 'client_run') AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
        AND ($4::boolean IS NULL OR (r.filters ? 'topup') = $4)
      ORDER BY r.created_at DESC LIMIT $3`,
    [tag, before, take, topups]
  );
  return rows.map((r) => {
    const status = String(r.status);
    const open = status === "queued" || status === "running";
    const id = String(r.id);
    return {
      ...base({
        kind: "aiark_run",
        group: r.topup ? "topups" : "people",
        id,
        tag,
        title: r.topup ? "Weekly top-up: AI Ark people" : "AI Ark people pull",
        status,
        statusLabel: engineStatus(status),
        open,
        mode: r.mode === "demo" ? "demo" : "live",
        at: iso(r.created_at) ?? "",
        finished_at: iso(r.finished_at),
        by: r.topup ? "the weekly top-up" : (r.by_name as string | null) ?? null,
        size: `up to ${plural(n(r.size_requested), "person", "people")}`,
      }),
      used: { credits: n(r.credits_used), clayResults: null },
      brought: { companies: null, people: n(r.pulled), goodEmails: nOrNull(r.with_email), places: null },
      lines: [`${plural(n(r.pulled), "person", "people")} pulled, ${fmt(n(r.with_email))} with an email. Add them to the database from their table.`],
      note: (r.stop_reason as string | null) ?? (r.last_error as string | null) ?? null,
      links: { table: tableLink(r.table_id), run: null, section: null },
      cancel: open ? { route: "/api/aiark/runs/cancel", body: { id }, label: "Cancel" } : null,
      cursor: r.cursor,
    };
  });
}

/** AI Ark company pulls no client run started, one entry a pull: its parts counted in it (progress.series). */
async function companyPullEntries(c: PoolClient, tag: string, before: string | null, take: number) {
  const { rows: heads } = await c.query<Row>(
    `SELECT r.id::text AS id, r.mode, r.source, r.created_at, coalesce(r.progress #>> '{series,id}', r.id::text) AS series,
            (r.progress #>> '{series,total}')::int AS total, r.size_requested, coalesce(nullif(btrim(up.full_name), ''), up.email) AS by_name,
            ${CURSOR("r.created_at")}
       FROM aiark_company_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND NOT (r.filters ? 'client_run') AND coalesce((r.progress #>> '{series,part}')::int, 1) = 1
        AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
      ORDER BY r.created_at DESC LIMIT $3`,
    [tag, before, take]
  );
  if (!heads.length) return [];
  const { rows: parts } = await c.query<Row>(
    `SELECT r.id::text AS id, coalesce(r.progress #>> '{series,id}', r.id::text) AS series, r.status, r.pulled, r.credits_used::float8 AS credits_used,
            r.table_id::text AS table_id, r.stop_reason, r.last_error, r.finished_at, r.created_at
       FROM aiark_company_runs r
      WHERE r.client_tag = $1 AND NOT (r.filters ? 'client_run') AND coalesce(r.progress #>> '{series,id}', r.id::text) = ANY($2::text[])
      ORDER BY r.created_at`,
    [tag, heads.map((h) => String(h.series))]
  );
  return heads.map((h) => {
    const mine = parts.filter((p) => p.series === h.series);
    const lastPart = mine[mine.length - 1] ?? h;
    const going = mine.find((p) => p.status === "queued" || p.status === "running");
    const status = String(going?.status ?? lastPart.status ?? "done");
    const pulled = mine.reduce((k, p) => k + n(p.pulled), 0);
    const id = String(h.id);
    return {
      ...base({
        kind: "company_pull",
        group: "companies",
        id,
        tag,
        title: h.source === "linkedin" ? "LinkedIn company pull (AI Ark data)" : "AI Ark company pull",
        status,
        statusLabel: engineStatus(status),
        open: Boolean(going),
        mode: h.mode === "demo" ? "demo" : "live",
        at: iso(h.created_at) ?? "",
        finished_at: going ? null : iso(lastPart.finished_at),
        by: (h.by_name as string | null) ?? null,
        size: `up to ${plural(n(h.total) || n(h.size_requested), "company", "companies")}`,
      }),
      used: { credits: Math.round(mine.reduce((k, p) => k + n(p.credits_used), 0) * 100) / 100, clayResults: null },
      brought: { companies: pulled, people: null, goodEmails: null, places: null },
      lines: [`${plural(pulled, "company", "companies")} into the client's Companies table${mine.length > 1 ? ` in ${fmt(mine.length)} parts` : ""}.`],
      note: (lastPart.stop_reason as string | null) ?? (lastPart.last_error as string | null) ?? null,
      links: { table: tableLink(lastPart.table_id), run: null, section: null },
      cancel: going ? { route: "/api/companies/runs/cancel", body: { id: String(going.id) }, label: "Cancel" } : null,
      parts: mine.length,
      cursor: h.cursor,
    };
  });
}

/** AI Ark people runs (at the client's companies) no client run started; Buy and Cancel while one waits at its look. */
async function peopleRunEntries(c: PoolClient, tag: string, before: string | null, take: number) {
  const { rows } = await c.query<Row>(
    `SELECT r.id::text AS id, r.mode, r.status, r.max_people, r.companies, r.bought, r.with_email, r.credits_used::float8 AS credits_used,
            r.people_table_id::text AS table_id, r.stop_reason, r.last_error, r.created_at, r.finished_at,
            coalesce(nullif(btrim(up.full_name), ''), up.email) AS by_name, ${CURSOR("r.created_at")}
       FROM aiark_people_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND NOT (r.filters ? 'client_run') AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
      ORDER BY r.created_at DESC LIMIT $3`,
    [tag, before, take]
  );
  return rows.map((r) => {
    const status = String(r.status);
    const open = ["queued", "running", "looked"].includes(status);
    const id = String(r.id);
    return {
      ...base({
        kind: "people_run",
        group: "people",
        id,
        tag,
        title: "AI Ark people run at the client's companies",
        status,
        statusLabel: engineStatus(status),
        open,
        mode: r.mode === "demo" ? "demo" : "live",
        at: iso(r.created_at) ?? "",
        finished_at: iso(r.finished_at),
        by: (r.by_name as string | null) ?? null,
        size: `at most ${plural(n(r.max_people), "person", "people")} at ${plural(n(r.companies), "company", "companies")}`,
      }),
      used: { credits: n(r.credits_used), clayResults: null },
      brought: { companies: null, people: n(r.bought), goodEmails: nOrNull(r.with_email), places: null },
      lines: [`${plural(n(r.bought), "person", "people")} bought, ${fmt(n(r.with_email))} with an email.`],
      note: (r.stop_reason as string | null) ?? (r.last_error as string | null) ?? null,
      links: { table: tableLink(r.table_id), run: null, section: null },
      cancel: open ? { route: "/api/companies/people/runs/cancel", body: { id }, label: "Cancel" } : null,
      buy: status === "looked" ? { route: "/api/companies/people/runs/buy", body: { id }, label: "Buy" } : null,
      cursor: r.cursor,
    };
  });
}

/**
 * Clay pulls (Find Companies and Find People from LinkedIn (Clay)) no client run started. Pulls only: a Clay count (C10
 * step 4, migration 166's purpose 'count') writes no row and lives on its Find sheet's count card, not in this history.
 */
async function clayEntries(c: PoolClient, tag: string, before: string | null, take: number, kind: "companies" | "people" | null) {
  const pullsOnly = (await hasPurposeColumn(c)) ? `AND r.purpose = 'pull'` : "";
  const { rows } = await c.query<Row>(
    `SELECT r.id::text AS id, r.kind, r.mode, r.status, r.size_requested, r.fetched, r.written, r.lost_results, r.table_id::text AS table_id,
            r.stop_reason, r.last_error, r.created_at, r.finished_at, r.filters ->> 'phase' AS phase,
            coalesce(nullif(btrim(up.full_name), ''), up.email) AS by_name, ${CURSOR("r.created_at")}
       FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND NOT (r.filters ? 'client_run') AND ($2::timestamptz IS NULL OR r.created_at < $2::timestamptz)
        AND ($4::text IS NULL OR r.kind = $4) ${pullsOnly}
      ORDER BY r.created_at DESC LIMIT $3`,
    [tag, before, take, kind]
  );
  return rows.map((r) => {
    const status = String(r.status);
    const open = status === "queued" || status === "running";
    const id = String(r.id);
    const people = r.kind === "people";
    const written = n(r.written);
    return {
      ...base({
        kind: "clay_pull",
        group: people ? "people" : "companies",
        id,
        tag,
        title: people ? (r.phase === "at_companies" ? CLAY_LABELS.peopleAtCompanies : CLAY_LABELS.people) : CLAY_LABELS.companies,
        status,
        statusLabel: engineStatus(status),
        open,
        mode: r.mode === "demo" ? "demo" : "live",
        at: iso(r.created_at) ?? "",
        finished_at: iso(r.finished_at),
        by: (r.by_name as string | null) ?? null,
        size: `up to ${plural(n(r.size_requested), "Clay result")}`,
      }),
      used: { credits: null, clayResults: n(r.fetched) + n(r.lost_results) },
      brought: { companies: people ? null : written, people: people ? written : null, goodEmails: null, places: null },
      lines: [`${plural(n(r.fetched), "result")} read from Clay's search, ${plural(written, people ? "new person" : "new company", people ? "new people" : "new companies")}.`],
      note: (r.stop_reason as string | null) ?? (r.last_error as string | null) ?? null,
      links: { table: tableLink(r.table_id), run: null, section: null },
      cancel: open ? { route: "/api/clay/search/runs/cancel", body: { id }, label: "Cancel" } : null,
      cursor: r.cursor,
    };
  });
}

/** The Maps pulls this database asked the scraper app for, each with the places received with its run's id. */
async function mapsRunEntries(c: PoolClient, tag: string, before: string | null, take: number) {
  const rows = await mapsRowsPage(c, tag, before, take);
  if (!rows.length) return [];
  const views = await mapsViews(c, tag, rows);
  return views.map((v) => ({
    ...base({
      kind: "maps_run",
      group: "maps",
      id: v.requestId,
      tag,
      title: "Maps pull (the scraper app, every category and town)",
      status: v.status,
      statusLabel: MAPS_STATUS_LABEL[v.status],
      open: v.open,
      mode: "live",
      at: v.createdAt,
      finished_at: v.finishedAt,
      by: v.requestedBy,
      size: v.counts ? `${plural(v.counts.searches, "search", "searches")}: ${fmt(v.counts.keywords)} keywords in ${fmt(v.counts.locations)} towns` : null,
    }),
    brought: { companies: v.places.newRows, people: null, goodEmails: null, places: v.places.places },
    lines: [v.words],
    note: v.error?.words ?? null,
    links: { table: null, run: null, section: pullHref(tag) },
    cancel: v.canCancel ? { route: "/api/pull/maps/cancel", body: { request_id: v.requestId }, label: "Cancel" } : null,
    cursor: rows.find((x) => x.request_id === v.requestId)?.cursor ?? v.createdAt,
  }));
}

/**
 * Maps places that came with no Maps pull of this database's (the scraper app's own form, or before C5): one entry a
 * day (UTC), its newest delivery its place in the list; a day the page boundary cuts shows its rest on the next page.
 */
async function mapsPlacesEntries(c: PoolClient, tag: string, before: string | null, take: number) {
  const { rows } = await c.query<Row>(
    `SELECT (s.created_at AT TIME ZONE 'UTC')::date::text AS day, count(*)::int AS deliveries, coalesce(sum(s.received), 0)::int AS places,
            coalesce(sum(s.created), 0)::int AS new_rows, coalesce(sum(s.duplicates), 0)::int AS already, max(s.created_at) AS last_at,
            ${CURSOR("max(s.created_at)")}
       FROM enrich_sources s
      WHERE s.table_id IN (SELECT t.id FROM enrich_tables t WHERE t.client_tag = $1 AND t.kind = 'companies')
        AND s.kind = 'maps' AND ($2::timestamptz IS NULL OR s.created_at < $2::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM maps_runs m WHERE m.client_tag = $1 AND m.run_id = s.meta ->> 'run_id')
      GROUP BY 1 ORDER BY 1 DESC LIMIT $3`,
    [tag, before, take]
  );
  return rows.map((r) => ({
    ...base({
      kind: "maps_places",
      group: "maps",
      id: String(r.day),
      tag,
      title: `Google Maps places delivered ${String(r.day)}`,
      status: "done",
      statusLabel: "Delivered",
      open: false,
      mode: null,
      at: iso(r.last_at) ?? "",
      finished_at: iso(r.last_at),
      by: "the scraper app",
      size: null,
    }),
    brought: { companies: n(r.new_rows), people: null, goodEmails: null, places: n(r.places) },
    lines: [`${plural(n(r.places), "place")} in ${plural(n(r.deliveries), "delivery", "deliveries")}: ${fmt(n(r.new_rows))} new, ${fmt(n(r.already))} already in the table.`],
    cursor: r.cursor,
  }));
}

/**
 * Every pull kind of a client, newest first, `limit` a page: pulls and lead runs (one entry each, its steps inside),
 * then the engine runs no client run started (the AI Ark tab's pulls and the weekly top-ups' pulls, its company
 * pulls one entry a pull, its people runs, the Clay tab's Clay pulls), the Maps pulls and the Maps places that came
 * on their own. `kind` keeps one group. `before` is the `next` of the page before (a time to the microsecond).
 */
export async function pullHistory(
  c: PoolClient,
  { tag, kind = "all", before = null, limit = HISTORY_PAGE }: { tag: string; kind?: "all" | PullHistoryGroup; before?: string | null; limit?: number }
): Promise<Omit<PullHistoryAnswer, "ready">> {
  const take = Math.max(1, Math.min(100, Math.floor(limit))) + 1;
  const want = (g: PullHistoryGroup) => kind === "all" || kind === g;
  const lists: Array<Array<PullHistoryEntry & { cursor: string }>> = [];
  if (want("pulls")) lists.push(await clientRunEntries(c, tag, before, take));
  if (want("people") || want("topups")) lists.push(await aiarkEntries(c, tag, before, take, kind === "all" ? null : kind === "topups"));
  if (want("companies")) lists.push(await companyPullEntries(c, tag, before, take));
  if (want("people")) lists.push(await peopleRunEntries(c, tag, before, take));
  if (want("companies") || want("people")) lists.push(await clayEntries(c, tag, before, take, kind === "all" ? null : kind === "people" ? "people" : "companies"));
  if (want("maps")) {
    lists.push(await mapsRunEntries(c, tag, before, take));
    lists.push(await mapsPlacesEntries(c, tag, before, take));
  }
  const merged = lists.flat().sort((a, b) => (a.cursor < b.cursor ? 1 : a.cursor > b.cursor ? -1 : a.key < b.key ? -1 : 1));
  const page = merged.slice(0, take - 1);
  const next = merged.length > page.length ? page[page.length - 1]?.cursor ?? null : null;
  const entries = page.map(({ cursor: _cursor, ...e }) => {
    void _cursor;
    return e;
  });
  return { tag, kind, entries, next, anyOpen: entries.some((e) => e.open) };
}

