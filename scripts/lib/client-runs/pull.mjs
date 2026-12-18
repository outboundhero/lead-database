// A manager's pull (trigger 'pull', migration 161): the one button. One click
// makes one client run with this trigger, worked by the lead-run engine
// (advance.mjs) under its lease, one look a minute. This module holds what the
// click and the page share, read only: the pull's steps, its plan (planPull:
// each stage's size, whether it would run, wait or be skipped, and why), the
// worker as its heartbeat says, the first-pass wait's counts and the rule for
// run 2 after run 1. The engine's part (createClientRun's pull, the stages'
// starts, the people step's two pulls) is advance.mjs's.
//
// One size N (Clay search results plus AI Ark companies, 1 to 50,000) is split
// over four stages by client_runs.pull.split (pullSizes, settings.mjs: 20/20/
// 30/30 as shipped, each share rounded down, the rest on the largest Clay
// share):
//   aiark_companies  AI Ark's company search (step companies_aiark, lane 2: a
//                    company pull in parts, startCompanyPull)
//   clay_companies   Clay's Find Companies (step companies_linkedin, lane 3)
//   run1             Clay's Find People by the client's titles in its places
//                    (step people_linkedin's first pull, lane 3)
//   run2             Clay's Find People at the client's companies with no good
//                    lead yet (the same step's second pull, who "companies")
// The two company stages run side by side; run 1 starts once both have
// ended; run 2 once run 1 has ended (or would not run) and the rows the pull's
// company searches wrote have had their first pass, waiting at most
// client_runs.pull.first_pass_hours (6) after run 1 ended. Clay results one
// Clay stage leaves unused pass on to the next (they are one currency, and the
// total never grows); AI Ark's share never passes on. A stage that can't run
// is skipped with its reason, and its share moves nowhere.
//
// A pull skips A4's money rules (the new-lead batches' client list, the price
// per credit, the campaigns, AI Ark's 10,000-credit floor, the batch day's
// credits, the push and the preview) and the lead runs' master switch; it
// still obeys the client's own engine switches (switches.mjs, the Clay
// searches' refusals.mjs), Clay's 15% reserve and its pause, and each engine's
// own brakes and floors. A churned client, or one whose churn date is near or
// past, is refused at the click (fn_client_receive_block's churn reasons); any
// other reason it can't receive leads is in the plan, for the page to show.
//
// Plain JavaScript: the worker, the routes and the tests share it. Every query
// runs on the caller's client, inside the caller's transaction; planPull
// writes nothing.

import { companyPartSize } from "../aiark/company-runs.mjs";
import { companyPullFilters, companyPullPlan } from "../aiark/start-company-pull.mjs";
import { aiArkClayLists, clientInfo, competitorsOf, savedPeople, targetingOf, WORKER_ONLINE_WITHIN_S } from "../aiark/start-run.mjs";
import { atCompaniesPlan, clayPlan, clayWorkerView, modeRefusal, workspaceFor } from "../clay/start.mjs";
import { atCompaniesWorkerRefusal } from "../clay/refusals.mjs";
import { pauseText, readClayQuota, roomOf, startRoom } from "../clay/quota.mjs";
import { geoFor } from "../enrich/client-checks.mjs";
import { originalsSummary } from "../enrich/compile-original.mjs";
import { normTag, settingsFrom } from "../enrich/settings.mjs";
import { hasRetiredV1, variantFor } from "../enrich/templates.mjs";
import { CLIENT_RUNS_RANGES, PULL_CLAY_STAGES, PULL_STAGES, pullSizes, readClientRunSettings } from "./settings.mjs";
import { switchedOff } from "./switches.mjs";

/** The enrich-worker's capability for a manager's pull (its heartbeat lists it): the click is refused without it. */
export const PULL_CAPABILITY = "client_runs_pull";
/** A pull's engines run live or on their stand-ins (demo), chosen per pull and kept on the run (settings.engine_mode). */
export const PULL_MODES = Object.freeze(["live", "demo"]);

/**
 * A pull's steps (client_run_steps), in the order they run: its position is its place here (from 1), its lane, and
 * the stages each holds. general_emails is only watched (each company row finds its own inboxes).
 */
export const PULL_STEPS = Object.freeze([
  Object.freeze({ step: "companies_aiark", lane: 2, stages: Object.freeze(["aiark_companies"]) }),
  Object.freeze({ step: "companies_linkedin", lane: 3, stages: Object.freeze(["clay_companies"]) }),
  Object.freeze({ step: "people_linkedin", lane: 3, stages: Object.freeze(["run1", "run2"]) }),
  Object.freeze({ step: "general_emails", lane: null, stages: Object.freeze([]) }),
]);
/** The steps of a pull that start an engine. */
export const PULL_ENGINE_STEPS = Object.freeze(["companies_aiark", "companies_linkedin", "people_linkedin"]);
/** The step each stage runs on. */
export const STAGE_STEP = Object.freeze({ aiark_companies: "companies_aiark", clay_companies: "companies_linkedin", run1: "people_linkedin", run2: "people_linkedin" });
/** Each stage in plain words, for a reason, a log line and the click's refusal. */
export const STAGE_WORDS = Object.freeze({
  aiark_companies: "AI Ark's company search",
  clay_companies: "Clay's Find Companies",
  run1: "Run 1 (people in the client's places)",
  run2: "Run 2 (people at its companies with no good lead yet)",
});

/** The People rows' run_status while they are still being worked (as companies.mjs's inWork reads them). */
const PEOPLE_IN_WORK = Object.freeze(["held", "queued", "running", "waiting"]);
/** A company row's run_status while its own first pass is not done (as companies.mjs's firstPass reads it). */
const ROWS_IN_WORK = Object.freeze(["queued", "running", "waiting", "held"]);

const fmt = (/** @type {number} */ n) => Math.round(Number(n)).toLocaleString("en-US");

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {{ online: boolean, capabilities: unknown, clay?: any, aiark?: { key?: boolean, demo?: boolean } | null }} PullWorker
 * @typedef {"aiark_companies" | "clay_companies" | "run1" | "run2"} PullStage
 * @typedef {{ stage: PullStage, step: string, share: number, size: number, will: "run" | "wait" | "skip", code: string | null,
 *             reason: string | null, version: string | null, plan: Record<string, any> }} StagePlan
 *   share: its part of the one size; size: what it would use (its share cut to the room above Clay's reserve, for a
 *   Clay stage); will: run, wait (it starts once what it names clears) or skip (with why, its share moving nowhere)
 */

/** Is this client run a manager's pull? */
export const isPullRun = (/** @type {{ trigger?: unknown } | null | undefined} */ run) => run?.trigger === "pull";
/** The engines' mode a pull keeps (settings.engine_mode): demo, else live. */
export const pullModeOf = (/** @type {{ settings?: any } | null | undefined} */ run) => (run?.settings?.engine_mode === "demo" ? "demo" : "live");

/**
 * The enrichment worker as its latest heartbeat says (online within 45 s and not stopping), with its Clay part
 * (info.clay: CLAY_API_KEY held or not, never the key; demo; the key's workspace) and its AI Ark part (info.aiark: key
 * held, demo on). Null with no heartbeat.
 *
 * @param {Db} db
 * @returns {Promise<PullWorker | null>}
 */
export async function pullWorkerNow(db) {
  const { rows } = await db.query(
    `SELECT extract(epoch FROM now() - last_seen)::int AS seconds_ago, info FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1`
  );
  const w = rows[0];
  if (!w) return null;
  return {
    online: w.seconds_ago <= WORKER_ONLINE_WITHIN_S && !w.info?.stopped,
    capabilities: w.info?.capabilities,
    clay: w.info?.clay ?? null,
    aiark: w.info?.aiark ? { key: w.info.aiark.key === true, demo: w.info.aiark.demo === true } : null,
  };
}

/**
 * Why the worker can't run AI Ark's company search in this mode, or null: live needs its AI Ark key (AIARK_API_KEY),
 * demo its demo switch (AIARK_DEMO=1); either needs company pulls and the pipeline's originals, and pulls in parts for
 * a pull bigger than one part.
 *
 * @param {"live" | "demo"} mode
 * @param {PullWorker | null} worker
 * @param {{ size: number, partSize: number }} p
 * @returns {{ code: string, error: string } | null}
 */
export function aiarkWorkerRefusal(mode, worker, { size, partSize }) {
  if (!worker?.online) return { code: "worker_offline", error: "the service that runs it is off." };
  const can = (/** @type {string} */ c) => Array.isArray(worker.capabilities) && worker.capabilities.includes(c);
  if (!can("company_runs") || !can("pipeline_v2")) return { code: "worker_old", error: "the worker that is running doesn't do company pulls yet. Deploy the latest worker first." };
  if (size > partSize && !can("company_parts")) {
    return { code: "worker_old", error: `the worker that is running can't pull in parts yet, and this search is bigger than one part (${fmt(partSize)}). Deploy the latest worker first.` };
  }
  if (mode === "demo" && worker.aiark?.demo !== true) return { code: "demo_off", error: "demo AI Ark pulls are off on the worker (AIARK_DEMO=1 turns them on)." };
  if (mode === "live" && worker.aiark?.key !== true) return { code: "aiark_key", error: "the worker holds no AI Ark key (AIARK_API_KEY on the enrich-worker)." };
  return null;
}

/** A stage that is skipped, with its code and reason. */
const skip = (/** @type {Omit<StagePlan, "will" | "code" | "reason">} */ base, /** @type {string} */ code, /** @type {string} */ reason) =>
  /** @type {StagePlan} */ ({ ...base, size: 0, will: "skip", code, reason: /^Skipped/.test(reason) ? reason : `Skipped: ${reason}` });

/** A refusal's words as a stage's reason: "so nothing was started" dropped (a plan starts nothing anyway), one full stop. */
const asReason = (/** @type {string} */ s) => String(s ?? "").replace(/,? so nothing was started\.?/, ".").replace(/\.\.$/, ".").trim();

/**
 * What a manager's pull of `size` for a client would do now, read only (the click checks it, the page shows it):
 * the split, each stage's share and size (a Clay stage cut, in order, to the room above Clay's reserve when the
 * allowance is known), whether it would run, wait (another pull of its kind going, Clay paused) or be skipped (a
 * share of 0, the client's switches, the worker, the engines' plans' blockers, no room above the reserve) and why,
 * its version (409 `changed` at the click when one moved), run 2's companies ready now, and whether nothing would run.
 *
 * @param {Db} db
 * @param {{ tag: string, size: number, mode: "live" | "demo", worker?: PullWorker | null, geo?: any, runs?: any, settings?: any,
 *           clientRunId?: string | null, client?: any }} opts
 *   worker: the heartbeat (pullWorkerNow); runs: the client_runs setting as read (read here when left out); settings:
 *   settingsFrom()'s value (read here when left out); clientRunId: the pull asking (its own company rows are never
 *   another run's in run 2's read); client: clientInfo()'s row when the caller has it
 */
export async function planPull(db, { tag, size, mode, worker = null, geo = null, runs = null, settings = null, clientRunId = null, client = null }) {
  const t = normTag(tag);
  if (!PULL_MODES.includes(mode)) throw new Error("planPull: mode must be live or demo");
  const cr = runs ?? (await readClientRunSettings(db)).runs;
  const s = settings ?? settingsFrom((await db.query(`SELECT key, value FROM enrich_settings`)).rows);
  const who = client ?? (await clientInfo(db, t));
  const g = geo == null ? (await geoFor(db)).geo : typeof geo === "function" ? await geo() : geo;
  const split = { ...cr.pull.split };
  const shares = pullSizes(size, split);
  const demo = mode === "demo";
  const view = clayWorkerView(worker);

  // Clay's allowance for this pull's mode (the demo workspace's, or the worker's key's), and its pause.
  const workspaceId = workspaceFor(mode, view);
  const q = workspaceId ? await readClayQuota(db, { workspaceId, demo }) : null;
  const quota = q?.quota ?? null;
  const pct = s.clay_search.reserve_pct;
  const room = roomOf(quota, pct);
  const pause = q?.pause?.paused ? q.pause : null;

  // What stops both engines alike: not a client, a phase 1 table, the Clay originals not loaded.
  let common = null;
  if (!who) common = { code: "not_client", reason: `${t} is not a client.` };
  else if (await hasRetiredV1(db, t)) {
    common = { code: "retired_v1", reason: `${t} still has a phase 1 (companies_v1) table: its pulls wait until the owner decides what happens to it.` };
  } else {
    const variant = await variantFor(db, t);
    const loaded = await originalsSummary(db, variant === "default" ? null : variant);
    if (!(variant === "default" ? loaded.default.complete : loaded.client?.complete)) {
      common = { code: "originals_missing", reason: "the Clay originals are not loaded (scripts/enrich-seed-originals.mjs loads them)." };
    }
  }

  /** @type {Record<PullStage, StagePlan>} */
  const stages = /** @type {any} */ ({});
  const base = (/** @type {PullStage} */ stage) => ({ stage, step: STAGE_STEP[stage], share: shares[stage], size: shares[stage], version: null, plan: {} });

  // ── AI Ark's company search ──
  {
    const b = base("aiark_companies");
    const partSize = companyPartSize(s.company_pipeline.max_pull_size);
    let st = null;
    if (b.share < 1) st = skip(b, "share_zero", "its share of the pull is 0.");
    else if (common) st = skip(b, common.code, common.reason);
    else {
      const off = switchedOff(s, "companies_aiark", t);
      const w = off ? null : aiarkWorkerRefusal(mode, worker, { size: b.share, partSize });
      if (off) st = skip(b, "switched_off", off);
      else if (w) st = skip(b, w.code, w.error);
      else {
        // The one list order (P3), as startCompanyPull reads it: a save, else its company Clay lists while it is on the
        // switch, else the standard lists.
        const type = who.client_type ?? null;
        const targeting = await targetingOf(db, t);
        const filters = companyPullFilters(await savedPeople(db, t), type, { clay: await aiArkClayLists(db, t, "companies", { settings: s }) });
        const p = companyPullPlan(targeting, filters.value, g, type, await competitorsOf(db, type));
        const version = `rules:${targeting?.version ?? "none"}|filters:${filters.version ?? "none"}`;
        const blocked = [...p.blockers, ...p.pullBlockers];
        const plan = { searches: Math.max(1, p.requests.length), part_size: partSize, filters_from: filters.defaultsFrom ?? (filters.saved ? "saved" : null), notes: p.notes };
        if (blocked.length) st = { ...skip({ ...b, plan }, "blocked", blocked.join(" ")), version };
        else {
          const { rows: active } = await db.query(`SELECT 1 FROM aiark_company_runs WHERE client_tag = $1 AND status IN ('queued', 'running') LIMIT 1`, [t]);
          st = active.length
            ? { ...b, will: /** @type {const} */ ("wait"), code: "pull_active", reason: `Waits: ${t} already has a company pull going; this stage starts when it ends.`, version, plan }
            : { ...b, will: /** @type {const} */ ("run"), code: null, reason: null, version, plan };
        }
      }
    }
    stages.aiark_companies = st;
  }

  // ── The Clay stages: the switches, the worker, the plans ──
  const clayGate = (/** @type {StagePlan & { will: string }} */ b, /** @type {"companies" | "people"} */ kind) => {
    if (b.share < 1) return skip(b, "share_zero", "its share of the pull is 0.");
    if (common) return skip(b, common.code, common.reason);
    const off = switchedOff(s, kind === "people" ? "people_linkedin" : "companies_linkedin", t);
    if (off) return skip(b, "switched_off", off);
    const m = modeRefusal(mode, view);
    if (m) return skip(b, m.code, asReason(m.error));
    return null;
  };
  /**
   * Another Clay pull of the kind going for the client (one a client and kind at a time: run 1 and run 2 alike), or a
   * count (C10: they share the slot). An add (C10 step 5) has its own slot and asks Clay nothing, so it holds no pull
   * back. 166's purpose is read through to_jsonb, so before 166 every row is a pull.
   */
  const clayOpen = async (/** @type {"companies" | "people"} */ kind) =>
    (await db.query(
      `SELECT 1 FROM clay_runs q WHERE q.client_tag = $1 AND q.kind = $2 AND q.status IN ('queued', 'running')
          AND coalesce(to_jsonb(q) ->> 'purpose', 'pull') IN ('pull', 'count') LIMIT 1`,
      [t, kind]
    )).rows.length > 0;
  const waitOn = async (/** @type {StagePlan} */ st, /** @type {"companies" | "people"} */ kind) => {
    if (st.will !== "run") return st;
    if (pause) return { ...st, will: /** @type {const} */ ("wait"), code: "clay_paused", reason: `Waits: ${pauseText(pause)} This stage starts once the pause is over.` };
    if (await clayOpen(kind)) {
      return { ...st, will: /** @type {const} */ ("wait"), code: "pull_active", reason: `Waits: ${t} already has a Clay ${kind === "people" ? "Find People" : "Find Companies"} pull going; this stage starts when it ends.` };
    }
    return st;
  };

  {
    const b = /** @type {any} */ (base("clay_companies"));
    let st = clayGate(b, "companies");
    if (!st) {
      const { plan, version } = await clayPlan(db, { tag: t, kind: "companies", settings: s, demo, geo: g });
      const blocked = [...plan.blockers, ...(plan.queries.length ? [] : ["There is nothing to ask Clay."])];
      const p = { queries: plan.queries.length, lists_from: plan.lists.from, notes: plan.notes };
      st = blocked.length ? { ...skip({ ...b, plan: p }, "blocked", blocked.join(" ")), version } : { ...b, will: "run", code: null, reason: null, version, plan: p };
    }
    stages.clay_companies = await waitOn(st, "companies");
  }

  // Run 1 and run 2 read the same people plan (run 2's parts are built from it; run 1's blockers are not run 2's).
  let people = null;
  const peoplePlan = async () => (people ??= await clayPlan(db, { tag: t, kind: "people", settings: s, demo, geo: g }));
  {
    const b = /** @type {any} */ (base("run1"));
    let st = clayGate(b, "people");
    if (!st) {
      const { plan, version } = await peoplePlan();
      const blocked = [...plan.blockers, ...(plan.queries.length ? [] : ["There is nothing to ask Clay."])];
      const p = { queries: plan.queries.length, lists_from: plan.lists.from, people_per_company: plan.perCompany, notes: plan.notes };
      st = blocked.length ? { ...skip({ ...b, plan: p }, "blocked", blocked.join(" ")), version } : { ...b, will: "run", code: null, reason: null, version, plan: p };
    }
    stages.run1 = await waitOn(st, "people");
  }
  {
    const b = /** @type {any} */ (base("run2"));
    let st = clayGate(b, "people");
    if (!st) {
      const w = atCompaniesWorkerRefusal(view.atCompanies);
      if (w) st = skip(b, w.code, asReason(w.error));
    }
    if (!st) {
      const at = await atCompaniesPlan(db, { tag: t, settings: s, people: await peoplePlan(), demo, geo: g, size: b.share, held: "none", clientRunId });
      const p = {
        ready: at.counts?.ready ?? null, counts: at.counts, asked_now: at.asked.length, roles: at.parts.roles.map((r) => ({ role: r.role, label: r.label })),
        recheck_days: at.recheckDays, notes: at.notes,
      };
      if (at.refusal?.code === "blocked") st = { ...skip({ ...b, plan: p }, "blocked", at.refusal.error), version: at.version };
      else if (at.refusal) {
        // No company ready now, or not counted in time: the pull's own new companies join once their first pass is done.
        st = { ...b, will: "run", code: at.refusal.code, reason: `No company of ${t}'s is ready for run 2 now; the pull's new companies join once their first pass is done.`, version: at.version, plan: p };
      } else st = { ...b, will: "run", code: null, reason: null, version: at.version, plan: p };
    }
    stages.run2 = await waitOn(st, "people");
  }

  // The Clay stages cut, in order, to the room above the reserve (when it is known): what one would take is no longer
  // there for the next. Each is cut again when it starts, and every page stops at the reserve.
  let left = room;
  for (const k of PULL_CLAY_STAGES) {
    const st = stages[/** @type {PullStage} */ (k)];
    if (st.will === "skip" || left === null) continue;
    if (left < 1) {
      const why = room === 0
        ? startRoom({ size: 1, quota, pct }).reason ?? "No Clay pull can start above Clay's reserve."
        : `The room above Clay's reserve (${fmt(room)} results now) is taken by the Clay stages before it.`;
      stages[/** @type {PullStage} */ (k)] = skip(st, "clay_quota", why);
      continue;
    }
    const cut = Math.min(st.share, left);
    stages[/** @type {PullStage} */ (k)] = { ...st, size: cut, plan: { ...st.plan, ...(cut < st.share ? { cut_to_room: true } : {}) } };
    left -= cut;
  }

  const order = /** @type {PullStage[]} */ ([...PULL_STAGES]);
  const nothing = order.every((k) => stages[k].will === "skip");
  return {
    tag: t,
    size,
    mode,
    split,
    shares,
    firstPassHours: cr.pull.first_pass_hours,
    allowance: { workspaceId, known: quota !== null, room, reservePct: pct, remaining: quota?.remaining ?? null, limit: quota?.limit ?? null, resetsAt: quota?.resetsAt ?? null, pause },
    stages,
    versions: Object.fromEntries(order.map((k) => [k, stages[k].version])),
    nothing,
    nothingText: nothing ? `Nothing would run, so nothing was started: ${order.map((k) => `${STAGE_WORDS[k]}: ${String(stages[k].reason ?? "").replace(/^Skipped: /, "")}`).join(" ")}` : null,
  };
}

/** Is `size` a pull's one size: a whole number from 1 to 50,000? */
export const pullSizeOk = (/** @type {unknown} */ size) =>
  Number.isInteger(size) && /** @type {number} */ (size) >= CLIENT_RUNS_RANGES.pull_size.min && /** @type {number} */ (size) <= CLIENT_RUNS_RANGES.pull_size.max;

/**
 * Why a client takes no pull at all now (the click's refusal), or null: churned (its status holds "churn"), or its
 * churn date within 15 days or past (fn_client_receive_block's "churn date"). Any other reason it can't receive leads
 * (status, group, the Groups tab, its places) is returned as `block`, for the page to show beside the button: a pull
 * only fills the database (no push), so those don't stop it.
 *
 * @param {Db} db
 * @param {{ tag: string, status?: string | null }} p
 * @returns {Promise<{ refusal: { status: number, error: string, code: string } | null, block: string | null }>}
 */
export async function pullReceiveCheck(db, { tag, status = null }) {
  const t = normTag(tag);
  const { rows: [rb] } = await db.query(`SELECT public.fn_client_receive_block($1) AS block`, [t]);
  const block = rb?.block ? String(rb.block) : null;
  const what = "a pull would spend Clay's results and AI Ark's credits on a client that takes no leads.";
  if (/churn/i.test(String(status ?? ""))) {
    return { refusal: { status: 409, error: `${t} has churned (its status is ${String(status).trim()}), so nothing was started: ${what}`, code: "churned" }, block };
  }
  if (block && /^churn date/.test(block)) {
    return { refusal: { status: 409, error: `${t}'s ${block} is past or within 15 days, so nothing was started: ${what}`, code: "churning" }, block };
  }
  return { refusal: null, block };
}

// ── The people step's two pulls ─────────────────────────────────────────────

/**
 * How a Clay pull ended, as its progress keeps it (runs.mjs finish: progress.stop_code), else read from its status and
 * words (a pull a worker before the code ended): size (it used its size), all (every query read), reserve (stopped at
 * Clay's reserve), switch (a switch turned off), lost (answers lost in a row), expired (its search expired too often),
 * stopped (another stop), error, cancelled; null while it is going.
 *
 * @param {{ status: string, stop_reason?: string | null, progress?: any } | null | undefined} pull
 * @returns {string | null}
 */
export function clayEndCode(pull) {
  if (!pull || ["queued", "running"].includes(pull.status)) return null;
  const code = pull.progress?.stop_code;
  if (typeof code === "string" && /^[a-z_]{1,20}$/.test(code)) return code;
  if (pull.status === "cancelled") return "cancelled";
  if (pull.status === "error") return "error";
  if (pull.status === "done") return "done";
  const why = String(pull.stop_reason ?? "");
  if (/search results for this period/i.test(why)) return "reserve";
  if (/are off|is not on the/i.test(why)) return "switch";
  return "stopped";
}

/**
 * Whether run 2 may follow run 1, from how run 1 ended: not after it stopped at Clay's reserve or on a switch (run 2
 * would stop the same way), nor after it was cancelled (a person stopped it; the step ends); after anything else
 * (its size used, every query read, an error, answers lost, a search expired), yes. A pause never ends a pull: it
 * waits.
 *
 * @param {string | null} code  clayEndCode's
 */
export const run2After = (code) => code !== null && !["reserve", "switch", "cancelled"].includes(code);

/**
 * The first-pass wait's counts: the rows the pull's company searches wrote (the sources of its AI Ark company parts
 * and of its Clay Find Companies pull), how many are still in their own first pass (queued, running, waiting or
 * held), and how many more have a People row under them still being worked (held, queued, running or waiting: run
 * 2 leaves those out, as companies.mjs's inWork does). Read by indexes: the rows by their source, the client's People
 * rows in work by enrich_rows' (table_id, run_status) index, each one's company_row cell by the primary key.
 *
 * @param {Db} db
 * @param {{ id: string, client_tag: string }} run
 * @returns {Promise<{ rows: number, inWork: number, peopleInWork: number }>}
 */
export async function firstPassCounts(db, run) {
  const { rows: [r] } = await db.query(
    `WITH src AS (
       SELECT unnest(ARRAY[c.source_id, c.registry_source_id]) AS id FROM aiark_company_runs c
        WHERE c.client_tag = $2 AND c.filters -> 'client_run' ->> 'id' = $1
       UNION
       SELECT q.source_id FROM clay_runs q WHERE q.client_tag = $2 AND q.kind = 'companies' AND q.filters -> 'client_run' ->> 'id' = $1
     ), co AS MATERIALIZED (
       SELECT r.id, r.run_status FROM enrich_rows r WHERE r.source_id IN (SELECT id FROM src WHERE id IS NOT NULL)
     ), pe AS (
       SELECT (SELECT t.id FROM enrich_tables t WHERE t.client_tag = $2 AND t.kind = 'people' AND t.template = 'people_v1' ORDER BY t.created_at LIMIT 1) AS id
     ), pw AS MATERIALIZED (
       SELECT DISTINCT (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = p.id AND c.column_key = 'company_row' AND c.status = 'done') AS company_row
         FROM enrich_rows p
        WHERE p.table_id = (SELECT id FROM pe) AND p.run_status = ANY($3::text[])
          AND EXISTS (SELECT 1 FROM co WHERE co.run_status <> ALL($4::text[]))
     )
     SELECT count(*)::int AS rows,
            count(*) FILTER (WHERE co.run_status = ANY($4::text[]))::int AS in_work,
            count(*) FILTER (WHERE co.run_status <> ALL($4::text[]) AND co.id::text IN (SELECT company_row FROM pw WHERE company_row IS NOT NULL))::int AS people_in_work
       FROM co`,
    [String(run.id), run.client_tag, [...PEOPLE_IN_WORK], [...ROWS_IN_WORK]]
  );
  return { rows: Number(r?.rows ?? 0), inWork: Number(r?.in_work ?? 0), peopleInWork: Number(r?.people_in_work ?? 0) };
}

/**
 * The people step's record of its two pulls (client_run_steps.links.pull), read with its defaults: phase run1 (run
 * 1's turn), gate (run 1 ended, or would not run: run 2 waits for the first pass) or run2; each run's planned size,
 * the Clay results passed on to it, its pull's id, how it ended, and why it is skipped (null: it runs).
 *
 * @param {any} step  a client_run_steps row
 */
export function pullLinks(step) {
  const p = step?.links?.pull && typeof step.links.pull === "object" ? step.links.pull : {};
  const run = (/** @type {any} */ r) => ({
    size: Math.max(0, Math.floor(Number(r?.size) || 0)),
    passed: Math.max(0, Math.floor(Number(r?.passed) || 0)),
    id: typeof r?.id === "string" ? r.id : null,
    started: Math.max(0, Math.floor(Number(r?.started) || 0)),
    end: r?.end && typeof r.end === "object" ? r.end : null,
    skipped: r?.skipped && typeof r.skipped === "object" ? r.skipped : null,
  });
  return {
    phase: ["run1", "gate", "run2"].includes(p.phase) ? p.phase : "run1",
    run1: run(p.run1),
    run2: run(p.run2),
    gate: p.gate && typeof p.gate === "object" ? p.gate : null,
  };
}
