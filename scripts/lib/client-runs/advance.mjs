// Client runs (P4, step 2): the run engine. Once a minute the enrichment
// worker's Lead runs step (scripts/enrich-worker.mjs) moves every open client
// run on, one at a time, oldest first, under a lease row (worker_locks
// "client_runs"), so two workers never move the same run. A run does no paid
// work itself: each step starts the engine that already does that work, keeps
// its id, watches it and counts what came out (tally.mjs).
//
// Four lanes, each step in the client's order (the engines allow one run of
// each kind per client at a time, so lanes that don't share an engine go side
// by side):
//   lane 1  people_aiark: raw AI Ark people, one at a time with the database
//           checked before each buy (the AI Ark tab's pull, startRun, never
//           an export job); then push: its new leads into the client's
//           campaigns, asked of the web app (POST /api/client-runs/auto/push)
//           once each add has finished and its leads are placed.
//   lane 2  companies_aiark: a company pull in parts (startCompanyPull, the
//           shared start the AI Ark tab uses); then decision_makers: a people
//           run over the run's own AI Ark companies, once that pull is done
//           and every AI Ark company it brought has had its first pass, one
//           person a company in the client's order (facility or office
//           manager, then operations, then CEO or owner), stopping at the
//           first good email (people-runs.mjs). Decision makers need AI Ark
//           company ids, so they never wait for a Clay pull they can't use.
//   lane 3  people_linkedin, then companies_linkedin: Clay's own search, "Find
//           People from LinkedIn (Clay)" and "Find Companies from LinkedIn
//           (Clay)" (startClayPull, the shared start the Clay tab uses; the
//           worker's Clay loop works them, engine clay_runs). They share
//           Clay's allowance, its pause and the one Clay loop, and spend no AI
//           Ark credits: no AI Ark step waits on them and they wait on none.
//   lane 4  companies_maps: until the scraper app takes requests it only
//           counts the deliveries that arrive during the run and asks a
//           person to start the scrape (a needs-attention line).
// general_emails is watched (each company row finds its own inboxes).
//
// Before an engine step starts, in this order: the client's own switch for
// that engine (off: skipped, its credits pass on), the run's money (AI Ark's
// price per credit still set), the receive rule (fn_client_receive_block), the
// client's campaigns with room under the cap (asked of the web app, POST
// /api/client-runs/auto/campaigns: full or missing campaigns buy nothing and
// add a needs-attention line), then for an AI Ark step AI Ark's balance against
// the new-lead batches' floor (10,000 as seeded), read free, and for a Clay
// step Clay itself (clay_paused: the workspace paused after a 402; clay_quota:
// no room above the Clay reserve, 15% of the period's results). A check that
// fails makes the step wait, with the reason in plain words, and is tried
// again by itself (time_limits and second_chance.recheck_minutes of the
// client_runs setting). A worker that can't run Clay searches, or holds no
// CLAY_API_KEY, makes a Clay step need our team (startClayPull's refusal).
//
// The money is A4's (scripts/lib/new-leads/settings.mjs, through
// settings.mjs): the run's credits at Run now, split over the paid steps
// (stepBudgets: 40/30/30 for people, companies and decision makers, a share
// divided among its steps that are on; a share with no step on passes on),
// and a step's unused credits pass to the next paid step still to start. A
// step's size is what keeps its engine's own brake inside its credits, and
// that brake is held against the run, and against the whole batch day's
// credits (every live run of the same cycle_date) under one lock, before the
// engine starts. No new cap: only A4's fields. The Clay steps hold no credits:
// a Clay step's size is the Clay setting's run_sizes for its kind, cut to the
// room above Clay's reserve when the allowance is known (the pull itself never
// takes the workspace under the reserve); PAID_STEPS stays the money's list,
// and ENGINE_STEPS (the paid steps and the Clay steps) is the list of steps
// that start an engine, which decides a step's start, the preview's plan and
// the run's end.
//
// An engine start is written in the same transaction as its step: the step
// row is locked, re-read and must still be waiting to start; the engine's own
// start (which takes the client's own lock and refuses a second run) runs on
// the same connection; the step's running state, its engine id and the hold
// commit with it, or none of it does. A refusal is rolled back to a savepoint
// and becomes "waiting" (another pull of the client going, the batch's
// credits, the first pass), "needs a person" (no people filters saved, a plan
// blocker, the originals missing, an old worker: with a needs-attention line
// naming who can fix it) or "skipped" (switched off for the client, nothing
// left to look at, no credits left).
//
// A preview plans every step (what would be asked, the sizes, the most
// credits each could spend) and starts nothing; it closes at once.
//
// When every paid step has ended the run is "finishing": it waits for its
// rows and its push, at most time_limits.finishing_days, then closes, its
// numbers frozen. Steps that need a person don't keep it open: they are
// needs-attention lines.
//
// What a run can't do yet (later phases): retry an engine that ended in
// error, re-check a step that needs a person once it is fixed (P7), the 1st
// and 15th and onboarding triggers and waves (P8), start a Maps scrape (P11).
//
// A manager's pull (trigger 'pull', 161; pull.mjs holds its plan and rules) is
// a client run with its own four steps and none of A4's money: createClientRun
// writes only companies_aiark (lane 2), companies_linkedin and people_linkedin
// (lane 3) and general_emails, each sized from the pull's one size and split
// (pullSizes) and cut to the room above Clay's reserve; no client list, price,
// campaigns, receive rule (but a churned client is refused), AI Ark floor,
// batch day or budget lock, no cycle_date, and the lead runs' master switch is
// never read. Each stage still obeys the client's own switches; a Clay stage
// waits while Clay is paused and is skipped with no room above the reserve;
// the AI Ark search's hold is its own brake. The engines run in the pull's own
// mode (settings.engine_mode: live or demo), whatever the worker's. Run 1
// waits for both company searches to end; people_linkedin then holds two Clay
// pulls (links.pull: phase run1, gate, run2): run 1, then, once the pull's
// company rows have had their first pass (or first_pass_hours after run 1
// ended), run 2 (who "companies"), never after run 1 stopped at the reserve,
// on a switch or was cancelled. Clay results a Clay stage leaves unused pass
// on to the next. A pull closes as soon as its engine steps have ended (no
// finishing wait): its numbers freeze; rows still in work carry on.
//
// Plain JavaScript: the worker and the tests share it; the routes use
// createClientRun.

import { aiArkFor, brakeFor, PART_MAX } from "../aiark/runs.mjs";
import { aiArkClayLists, clientInfo, competitorsOf, peopleFor, planFor, savedPeople, startRun, targetingOf } from "../aiark/start-run.mjs";
import { companyPullFilters, companyPullPlan, enrichWorkerNow, startCompanyPull } from "../aiark/start-company-pull.mjs";
import { COMPANY_SERIES_MAX, companyPartSize } from "../aiark/company-runs.mjs";
import { companySpendCeiling } from "../aiark/company-filters.mjs";
import { activePeopleRun, createPeopleRun, eligibleCompanies, PeopleRunRefused, peopleSpendCeiling } from "../aiark/people-runs.mjs";
import { addState } from "../aiark/add.mjs";
import { clayPlan, clayWorkerNow, clayWorkerView, startClayPull, workspaceFor } from "../clay/start.mjs";
import { pauseText, readClayQuota, roomOf, startRoom } from "../clay/quota.mjs";
import { geoFor } from "../enrich/client-checks.mjs";
import { COMPANY_TEMPLATE_V2 } from "../enrich/company-template-v2.mjs";
import { normTag, settingsFrom } from "../enrich/settings.mjs";
import {
  BUDGET_GROUPS, CLAY_STEPS, CLIENT_RUN_STEPS, CLIENT_RUN_TRIGGERS, CLIENT_RUNS_RANGES, clientRunBudget, onBatchList, PULL_STAGES, readClientRunSettings, splitCredits,
  STEP_BUDGET_GROUP, SWITCHED_STEPS, triggerRefusal,
} from "./settings.mjs";
import {
  clayEndCode, firstPassCounts, isPullRun, planPull, PULL_CAPABILITY, PULL_ENGINE_STEPS, PULL_MODES, PULL_STEPS, pullLinks, pullModeOf, pullReceiveCheck, pullSizeOk,
  pullWorkerNow, run2After, STAGE_WORDS,
} from "./pull.mjs";
import { switchedOff } from "./switches.mjs";
import { companyPartsOf, TALLY_EVERY_MS, tallyRun } from "./tally.mjs";

/** The enrich-worker's capability for lead runs (enrich_worker_state.capabilities): Run now refuses without it. */
export const CLIENT_RUNS_CAPABILITY = "client_runs";
/** ... and for a manager's pull (trigger 'pull', pull.mjs): the click refuses without it, so no older worker meets one. */
export { PULL_CAPABILITY };
/** A run still going. */
export const OPEN_STATUSES = Object.freeze(["queued", "running", "waiting", "finishing"]);
/** The paid steps (AI Ark credits), in the client's order: each draws on one share of the budget. Money only. */
export const PAID_STEPS = Object.freeze(Object.keys(STEP_BUDGET_GROUP));
/** The engine the Clay steps start (client_run_steps.engine, 158): a Clay pull, worked by the worker's Clay loop. */
export const CLAY_ENGINE = "clay_runs";
/** Is this one of the Clay steps (Find People and Find Companies from LinkedIn (Clay))? */
export const isClayStep = (step) => Object.hasOwn(CLAY_STEPS, step);
/**
 * The steps that start an engine, in the client's order: the paid steps and the Clay steps. A step outside it never
 * starts an engine; the preview plans these; the run is finishing once each has ended (check issue 5).
 */
export const ENGINE_STEPS = Object.freeze(CLIENT_RUN_STEPS.filter((s) => Object.hasOwn(STEP_BUDGET_GROUP, s) || isClayStep(s)));
/**
 * Each step's lane (general emails are only watched). Lane 2: decision makers after the AI Ark company pull, whose
 * companies alone have the AI Ark ids they need; lane 3: the two Clay pulls (158 keeps the lane check at 1 to 4).
 */
export const STEP_LANES = Object.freeze({
  people_aiark: 1, push: 1, companies_aiark: 2, decision_makers: 2, people_linkedin: 3, companies_linkedin: 3, companies_maps: 4, general_emails: null,
});
/**
 * A step named in a text the run keeps (its note, a step's reason or a log line): the step's key in braces,
 * "{people_linkedin}". The worker writes no step label: the run pages put each step's label in its place
 * (STEP_LABELS and stepWords in src/lib/client-runs/words.ts), so a step's name on screen can change without
 * touching what the worker wrote (D2): the two LinkedIn steps read "Find People from LinkedIn (Clay)" and "Find
 * Companies from LinkedIn (Clay)" since step 4 of the Clay work.
 */
export const stepRef = (step) => `{${step}}`;
/** A step that has ended, for its lane: the next step of the lane may start. */
export const STEP_ENDED = Object.freeze(["done", "skipped", "stopped", "error", "needs_person", "cancelled"]);
const ENDED = new Set(STEP_ENDED);
const WATCHED = new Set(["companies_maps", "general_emails"]);
/** The lease row that keeps one worker at a time moving runs. */
export const LEASE_KEY = "client_runs";
export const LEASE_MINUTES = 5;
/** The most runs one look moves on. */
export const LOOK_RUNS_MAX = 20;
/** The worker asks the web app to push a run's leads at most this often. */
export const PUSH_ASK_EVERY_MS = 2 * 60_000;
/** The routes the worker asks, under api/client-runs/auto (outside the session middleware: the worker's key). */
export const CAMPAIGNS_PATH = "/api/client-runs/auto/campaigns";
export const PUSH_PATH = "/api/client-runs/auto/push";
const AUTO_KEY_MIN = 32;
const BUDGET_LOCK = "client-runs-budget";
const SHORT_WAIT_S = 5 * 60; // another pull of the client going, the first pass, an unexpected error
const START_TRIES = 3; // unexpected errors starting a step before it needs our team
const LOG_MAX = 50;

const fmt = (n) => Math.round(Number(n)).toLocaleString("en-US");
const plural = (n, one, many = `${one}s`) => `${fmt(n)} ${Number(n) === 1 ? one : many}`;
const uuids = (v) => (Array.isArray(v) ? v.map(String) : []);
const stepOf = (steps, key) => steps.find((s) => s.step === key) ?? null;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {Db & { connect: () => Promise<Db & { release: () => void }> }} Pool
 */

// ── Pure helpers ────────────────────────────────────────────────────────────

/**
 * The batch day a moment counts toward: the latest of A4's batch days (UTC)
 * whose start hour is at or before it, as YYYY-MM-DD. Run now counts toward
 * the batch that is current when it is clicked. Pure.
 *
 * @param {Date | string | number} now
 * @param {number[]} [days]
 * @param {number} [hour]
 */
export function cycleDay(now, days = [1, 15], hour = 14) {
  const t = new Date(now).getTime();
  if (Number.isNaN(t)) throw new Error("cycleDay: not a date");
  const list = [...new Set((Array.isArray(days) ? days : []).filter((d) => Number.isInteger(d) && d >= 1 && d <= 28))].sort((a, b) => b - a);
  const h = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 14;
  const at = new Date(t);
  let y = at.getUTCFullYear();
  let m = at.getUTCMonth();
  for (let i = 0; i < 3; i++) {
    for (const day of list.length ? list : [15, 1]) {
      const start = Date.UTC(y, m, day, h);
      if (start <= t) return new Date(start).toISOString().slice(0, 10);
    }
    m -= 1;
    if (m < 0) {
      m = 11;
      y -= 1;
    }
  }
  throw new Error("cycleDay: no batch day found");
}

/**
 * Each paid step's credits: the run's credits split by budget_split
 * (splitCredits), each share divided evenly among its steps that are on (the
 * first takes what the division leaves), and a share with no step on passed
 * to the next share when unused credits pass on (else left unused). Pure.
 *
 * @param {number} credits  the run's whole credits
 * @param {{ people: number, companies: number, decision_makers: number }} split
 * @param {Record<string, boolean>} on  the paid steps switched on
 * @param {boolean} [passUnused]
 * @returns {Record<string, number>}
 */
export function stepBudgets(credits, split, on, passUnused = true) {
  const shares = splitCredits(credits, split);
  /** @type {Record<string, number>} */
  const out = Object.fromEntries(PAID_STEPS.map((s) => [s, 0]));
  let carry = 0;
  for (const g of BUDGET_GROUPS) {
    const steps = PAID_STEPS.filter((s) => STEP_BUDGET_GROUP[s] === g && on[s]);
    const pot = shares[g] + carry;
    carry = 0;
    if (!steps.length) {
      if (passUnused) carry = pot;
      continue;
    }
    const each = Math.floor(pot / steps.length);
    steps.forEach((s, i) => {
      out[s] = each + (i === 0 ? pot - each * steps.length : 0);
    });
  }
  return out;
}

/** The largest one-at-a-time AI Ark tab pull whose brake (brakeFor) fits `budget` credits, at most PART_MAX. Pure. */
export function aiarkPullSize(budget, searches) {
  const left = Math.floor(Number(budget) || 0) - 5 * Math.max(1, Number(searches) || 1) - 10;
  if (!(left > 0)) return 0;
  let n = Math.min(PART_MAX, Math.floor(left / 1.25));
  while (n > 0 && Math.ceil(n * 1.25) > left) n--;
  return n;
}

/** A company pull's brake over all its parts: each part's companySpendCeiling. Pure. */
export function companyChainBrake(size, searches, partSize) {
  const n = Math.max(0, Math.floor(Number(size) || 0));
  if (!n) return 0;
  const p = Math.max(1, Math.floor(Number(partSize) || 1));
  const full = Math.floor(n / p);
  const rem = n - full * p;
  return full * companySpendCeiling(p, searches) + (rem ? companySpendCeiling(rem, searches) : 0);
}

/** The largest company pull whose brake over its parts fits `budget` credits, at most COMPANY_SERIES_MAX. Pure. */
export function companyPullSize(budget, searches, partSize) {
  let lo = 0;
  let hi = COMPANY_SERIES_MAX;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (companyChainBrake(mid, searches, partSize) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** A step's log with one more line (only when it differs from the last), the newest LOG_MAX kept. */
function logWith(log, text) {
  const list = Array.isArray(log) ? log : [];
  if (!text || list.at(-1)?.text === text) return JSON.stringify(list);
  return JSON.stringify([...list, { at: new Date().toISOString(), text: String(text).slice(0, 500) }].slice(-LOG_MAX));
}

// ── The web app (the campaign check and the push are TypeScript) ────────────

/** Where the worker asks the web app: the auto-add address's origin and its key (AIARK_AUTO_ADD_URL, AIARK_AUTO_ADD_KEY), or null. */
export function clientRunsWebConfig(env = process.env) {
  const base = String(env.AIARK_AUTO_ADD_URL ?? "").trim();
  const key = String(env.AIARK_AUTO_ADD_KEY ?? "").trim();
  if (!base || key.length < AUTO_KEY_MIN) return null;
  try {
    return { campaigns: new URL(CAMPAIGNS_PATH, base).toString(), push: new URL(PUSH_PATH, base).toString(), key };
  } catch {
    return null;
  }
}

/** One ask of the web app. Never throws. */
async function postJson(url, key, body, fetchImpl) {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(150_000),
    });
    const json = await res.json().catch(() => null);
    return {
      ok: res.ok,
      status: res.status,
      body: json && typeof json === "object" ? json : null,
      why: res.ok ? null : String(json?.error ?? "no reason given").slice(0, 300),
    };
  } catch (e) {
    return { ok: false, status: null, body: null, why: String(e?.name === "TimeoutError" ? "no answer in time" : e?.cause?.code ?? e?.message ?? e).slice(0, 300) };
  }
}

/**
 * The web app's two asks for a config (clientRunsWebConfig), or null without one.
 *
 * @param {{ campaigns: string, push: string, key: string } | null} config
 * @param {typeof fetch} [fetchImpl]
 */
export function webAsks(config, fetchImpl = fetch) {
  if (!config) return null;
  return {
    campaigns: (tag) => postJson(config.campaigns, config.key, { tag }, fetchImpl),
    push: (runId) => postJson(config.push, config.key, { run: runId }, fetchImpl),
  };
}

// ── Database helpers ────────────────────────────────────────────────────────

/** fn on a client of its own, inside a transaction. */
async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const readRun = async (db, id) => (await db.query(`SELECT * FROM client_runs WHERE id = $1`, [id])).rows[0] ?? null;
// Each step with whether its wait is over by the database's clock (the one next_try_at is written by).
const readSteps = async (db, id) =>
  (await db.query(`SELECT *, (next_try_at IS NULL OR next_try_at <= now()) AS due FROM client_run_steps WHERE run_id = $1 ORDER BY position`, [id])).rows;

/** The client's open run, or null. */
export async function openRunOf(db, tag) {
  const { rows } = await db.query(`SELECT * FROM client_runs WHERE client_tag = $1 AND status = ANY($2::text[]) ORDER BY created_at LIMIT 1`, [
    normTag(tag),
    [...OPEN_STATUSES],
  ]);
  return rows[0] ?? null;
}

/** Takes the lease (or renews this owner's); false while another worker holds it. */
export async function takeLease(db, owner, minutes = LEASE_MINUTES) {
  const { rows } = await db.query(
    `INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + make_interval(mins => $3))
     ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until
       WHERE worker_locks.locked_until < now() OR worker_locks.owner = EXCLUDED.owner
     RETURNING owner`,
    [LEASE_KEY, owner, minutes]
  );
  return rows.length > 0;
}

/** Gives the lease back (only this owner's). */
export async function releaseLease(db, owner) {
  await db.query(`DELETE FROM worker_locks WHERE key = $1 AND owner = $2`, [LEASE_KEY, owner]);
}

/**
 * A needs-attention line for the run (one per run, step and kind): written
 * again with the latest words and count, and opened again if it was marked
 * fixed. The run's open_issues follows.
 */
export async function raiseIssue(db, run, { step = null, code, owner, severity = "blocking", message, fix = null, fixLink = null, count = 1, samples = [], autoRetry = false }) {
  await db.query(
    `INSERT INTO client_run_issues (run_id, client_tag, step, code, owner, severity, count, samples, message, fix, fix_link, auto_retry)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12)
     ON CONFLICT (run_id, (coalesce(step, '')), code) DO UPDATE
        SET owner = EXCLUDED.owner, severity = EXCLUDED.severity, count = EXCLUDED.count, samples = EXCLUDED.samples,
            message = EXCLUDED.message, fix = EXCLUDED.fix, fix_link = EXCLUDED.fix_link, auto_retry = EXCLUDED.auto_retry,
            last_seen_at = now(),
            state = CASE WHEN client_run_issues.state = 'fixed' THEN 'open' ELSE client_run_issues.state END,
            resolved_at = CASE WHEN client_run_issues.state = 'fixed' THEN NULL ELSE client_run_issues.resolved_at END`,
    [run.id, run.client_tag, step, code, owner, severity, Math.max(0, Math.floor(count)), JSON.stringify(samples.slice(0, 5)), String(message).slice(0, 2_000), fix, fixLink, autoRetry]
  );
  await countIssues(db, run.id);
}

/** Needs-attention lines that no longer apply, marked fixed. */
async function clearIssues(db, run, step, codes) {
  const { rowCount } = await db.query(
    `UPDATE client_run_issues SET state = 'fixed', resolved_at = now()
      WHERE run_id = $1 AND coalesce(step, '') = coalesce($2, '') AND code = ANY($3::text[]) AND state IN ('open', 'retrying')`,
    [run.id, step, codes]
  );
  if (rowCount) await countIssues(db, run.id);
}

async function countIssues(db, runId) {
  await db.query(
    `UPDATE client_runs SET open_issues = (SELECT count(*)::int FROM client_run_issues WHERE run_id = $1 AND state IN ('open', 'retrying')) WHERE id = $1`,
    [runId]
  );
}

// ── Starting a run (Run now) ────────────────────────────────────────────────

/**
 * Makes a client run, or says why not, inside the caller's transaction. A
 * second click while the client has a run open gets that run back (created
 * false): one open run per client (the advisory lock, then the unique index).
 * Refused, with the reason in plain words and nothing written: lead runs or
 * this trigger off, no step on, not a client, left out of the new-lead
 * batches' clients, unable to receive leads, a live run with no price per
 * credit (a preview still works), the worker offline or without lead runs.
 *
 * A manager's pull (trigger 'pull') is made by createPull below: it takes `size` and `engineMode` (and, from the
 * page, `versions` and `blockSeen`) instead of a mode, and makes only the pull's own steps.
 *
 * @param {Db} db
 * @param {{ tag: string, mode?: "preview" | "live", trigger?: string, requestedBy?: string | null, now?: Date | string | number,
 *           worker?: ((db: Db) => Promise<{ online: boolean, capabilities: unknown, clay?: any, aiark?: any } | null>) | null,
 *           size?: number | null, engineMode?: string | null, versions?: Record<string, string | null> | null, geo?: any,
 *           blockSeen?: string | null }} opts
 *   size, engineMode, versions, geo, blockSeen: a pull's (see createPull)
 * @returns {Promise<{ run: Record<string, any>, created: boolean } | { status: number, error: string, code: string, changed?: true, block?: string }>}
 */
export async function createClientRun(db, { tag, mode, trigger = "run_now", requestedBy = null, now = new Date(), worker = null, size = null, engineMode = null,
  versions = null, geo = null, blockSeen = undefined }) {
  const t = normTag(tag);
  if (!t) return { status: 400, error: "tag is not a client tag", code: "tag" };
  if (trigger === "pull") return createPull(db, { tag: t, mode, size, engineMode, versions, requestedBy, worker: worker ?? pullWorkerNow, geo, blockSeen });
  if (mode !== "preview" && mode !== "live") return { status: 400, error: "mode must be preview or live", code: "mode" };
  if (!CLIENT_RUN_TRIGGERS.includes(trigger)) return { status: 400, error: `trigger must be one of ${CLIENT_RUN_TRIGGERS.join(", ")}`, code: "trigger" };
  // Two clicks at once never make two runs: the second waits here, then finds the first.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('client-run:' || $1))`, [t]);
  const open = await openRunOf(db, t);
  if (open) return { run: open, created: false };

  const { runs, batches } = await readClientRunSettings(db);
  const off = triggerRefusal(runs, trigger);
  if (off) return { status: 409, error: off.reason, code: off.code };
  if (!SWITCHED_STEPS.some((s) => runs.steps[s])) {
    return { status: 409, error: "No step of the lead runs is switched on, so nothing was started. An admin switches steps on in the settings.", code: "no_steps" };
  }
  const client = await clientInfo(db, t);
  if (!client) return { status: 404, error: `${t} is not a client`, code: "not_client" };
  if (!onBatchList(batches, t)) {
    return { status: 409, error: `${t} is not among the new-lead batches' clients (left out, or not listed), so nothing was started.`, code: "not_on_list" };
  }
  const { rows: [rb] } = await db.query(`SELECT public.fn_client_receive_block($1) AS block`, [t]);
  if (rb?.block) return { status: 409, error: `${t} can't receive leads (${rb.block}), so nothing was started.`, code: "cannot_receive" };
  const money = clientRunBudget(batches, runs);
  if (mode === "live" && !money.ok) return { status: 409, error: money.reason, code: money.code };
  const w = await (worker ?? enrichWorkerNow)(db);
  if (!w?.online) return { status: 409, error: "Lead runs can't start yet: the service that runs them is off, so nothing was started.", code: "worker_offline" };
  if (!Array.isArray(w.capabilities) || !w.capabilities.includes(CLIENT_RUNS_CAPABILITY)) {
    return {
      status: 409,
      error: "The worker that is running doesn't do lead runs yet, so nothing was started. Deploy the latest worker first.",
      code: "worker_old",
    };
  }

  const budgets = money.ok ? stepBudgets(money.credits, runs.budget_split, runs.steps, runs.pass_unused) : null;
  const budget = money.ok ? { ...money, steps: budgets } : { ok: false, code: money.code, reason: money.reason };
  const settings = { client_runs: runs, new_lead_batches: batches };
  await db.query("SAVEPOINT client_run_new");
  let run;
  try {
    ({ rows: [run] } = await db.query(
      `INSERT INTO client_runs (client_tag, trigger, mode, status, cycle_date, requested_by, note, settings, budget, budget_credits)
       VALUES ($1, $2, $3, 'queued', $4::date, $5, $6, $7, $8, $9) RETURNING *`,
      [
        t, trigger, mode, cycleDay(now, batches.days, batches.start_hour_utc), requestedBy,
        mode === "preview" ? "Queued: the worker plans every step at its next look and starts nothing." : "Queued: the worker starts its first steps at its next look.",
        JSON.stringify(settings), JSON.stringify(budget), money.ok ? money.credits : null,
      ]
    ));
    await db.query("RELEASE SAVEPOINT client_run_new");
  } catch (e) {
    await db.query("ROLLBACK TO SAVEPOINT client_run_new");
    // Another way in made one meanwhile: this click gets that run.
    if (e?.code === "23505") {
      const other = await openRunOf(db, t);
      if (other) return { run: other, created: false };
    }
    throw e;
  }
  const steps = CLIENT_RUN_STEPS.map((step, i) => {
    const on = step === "general_emails" || runs.steps[step] === true;
    return {
      step,
      position: i + 1,
      lane: STEP_LANES[step],
      status: on ? "pending" : "skipped",
      reason_code: on ? null : "setting_off",
      reason: on ? null : "Skipped: this step is switched off in the lead run settings.",
      budget_credits: budgets && step in budgets ? budgets[step] : null,
    };
  });
  await db.query(
    `INSERT INTO client_run_steps (run_id, step, position, lane, status, reason_code, reason, budget_credits, finished_at)
     SELECT $1, x.step, x.position, x.lane, x.status, x.reason_code, x.reason, x.budget_credits, CASE WHEN x.status = 'skipped' THEN now() END
       FROM jsonb_to_recordset($2::jsonb) AS x(step text, position smallint, lane smallint, status text, reason_code text, reason text, budget_credits numeric)`,
    [run.id, JSON.stringify(steps)]
  );
  return { run, created: true };
}

/** What a pull's run keeps in its budget: none (its sizes are its own, each engine keeps its own brakes and floors). */
const PULL_BUDGET = Object.freeze({
  ok: false,
  code: "pull",
  reason: "A pull spends from no budget: its sizes come from its one size and the split, and each engine keeps its own brakes and floors.",
});
/** Words ending in one full stop. */
const sentence = (/** @type {unknown} */ s) => {
  const t = String(s ?? "").trim();
  return !t ? t : /[.!?]$/.test(t) ? t : `${t}.`;
};
/** A stage's reason without its "Skipped: ". */
const bare = (/** @type {string | null | undefined} */ s) => String(s ?? "").replace(/^Skipped: /, "");

/**
 * A manager's pull (trigger 'pull'): one client run with the pull's own steps, or why not, inside the caller's
 * transaction; nothing is written unless the run is made. A second click while the client has a run open (a pull or a
 * lead run) gets that run back (created false). Refused, in this order, each with its reason in plain words: a mode
 * other than live (a pull has no preview), the size (1 to 50,000), the engines' mode (live or demo), the versions'
 * shape; pulls switched off (triggers.pull false; the lead runs' master switch is never read); not a client; a
 * churned client, or one whose churn date is near or past; the worker offline, or without PULL_CAPABILITY; the plan
 * (pull.mjs planPull) moved since the page read it (409 changed, only for the versions sent); every stage skipped
 * ("Nothing would run", each stage's reason). None of A4's checks is made (no client list, receive rule, price,
 * campaigns or balance), cycle_date is NULL, and the steps are only the pull's: companies_aiark, companies_linkedin,
 * people_linkedin (run 1 and run 2, kept in links.pull) and general_emails, each with its size, position and lane,
 * skipped at once with its reason when the plan says so.
 *
 * blockSeen (check issue 6's second confirm; the page's route passes it, left out nothing changes): the receive block
 * the page showed and the manager confirmed (null: none shown). A client that can't receive leads for a reason other
 * than churn (fn_client_receive_block) is refused with 409 receive_block, the block named, until the click names the
 * block as it is now: a pull only fills the database, so it may run, but never without the manager having seen why
 * the client takes no leads.
 *
 * @param {Db} db
 * @param {{ tag: string, mode?: string, size: unknown, engineMode: unknown, versions?: unknown, requestedBy?: string | null,
 *           worker: (db: Db) => Promise<any>, geo?: any, blockSeen?: string | null }} p
 */
async function createPull(db, { tag: t, mode, size, engineMode, versions = null, requestedBy = null, worker, geo = null, blockSeen = undefined }) {
  if (mode !== undefined && mode !== null && mode !== "live") {
    return { status: 400, error: "A pull has no preview (its plan is read before the click), so its run is live: leave mode out.", code: "mode" };
  }
  if (!pullSizeOk(size)) {
    return { status: 400, error: `size must be a whole number from ${fmt(CLIENT_RUNS_RANGES.pull_size.min)} to ${fmt(CLIENT_RUNS_RANGES.pull_size.max)}`, code: "size" };
  }
  if (!PULL_MODES.includes(/** @type {any} */ (engineMode))) return { status: 400, error: "the engines' mode must be live or demo", code: "mode" };
  if (versions !== null && (typeof versions !== "object" || Array.isArray(versions) || Object.entries(versions).some(([k, v]) => !PULL_STAGES.includes(k) || (v !== null && typeof v !== "string")))) {
    return { status: 400, error: `versions must name the plan's stages (${PULL_STAGES.join(", ")}), each a version or null`, code: "versions" };
  }
  const n = /** @type {number} */ (size);
  const em = /** @type {"live" | "demo"} */ (engineMode);
  // Two clicks at once never make two runs: the second waits here, then finds the first (a pull or a lead run alike).
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('client-run:' || $1))`, [t]);
  const open = await openRunOf(db, t);
  if (open) return { run: open, created: false };

  const { runs } = await readClientRunSettings(db);
  const off = triggerRefusal(runs, "pull");
  if (off) return { status: 409, error: off.reason, code: off.code };
  const client = await clientInfo(db, t);
  if (!client) return { status: 404, error: `${t} is not a client`, code: "not_client" };
  const receive = await pullReceiveCheck(db, { tag: t, status: client.status });
  if (receive.refusal) return receive.refusal;
  if (blockSeen !== undefined && receive.block && blockSeen !== receive.block) {
    return {
      status: 409,
      error: `${t} can't receive leads now (${receive.block}), so nothing was started: a pull only fills the database (nothing goes into campaigns), and it starts once the click confirms this.`,
      code: "receive_block",
      block: receive.block,
    };
  }
  const w = await worker(db);
  if (!w?.online) return { status: 409, error: "Pulls can't start yet: the service that runs them is off, so nothing was started.", code: "worker_offline" };
  if (!Array.isArray(w.capabilities) || !w.capabilities.includes(PULL_CAPABILITY)) {
    return { status: 409, error: "The worker that is running doesn't do pulls yet, so nothing was started. Deploy the latest worker first.", code: "worker_old" };
  }

  const plan = await planPull(db, { tag: t, size: n, mode: em, worker: w, geo, runs, client });
  if (versions) {
    const moved = PULL_STAGES.filter((k) => Object.hasOwn(versions, k) && (/** @type {any} */ (versions)[k] ?? null) !== (plan.versions[k] ?? null));
    if (moved.length) {
      return {
        status: 409,
        error: `${t}'s pull changed since this page planned it (${moved.map((k) => STAGE_WORDS[/** @type {keyof typeof STAGE_WORDS} */ (k)]).join("; ")}: its lists, places, keywords, rules, switches or the query settings), so nothing was started. Read the plan again.`,
        changed: /** @type {true} */ (true),
        code: "changed",
      };
    }
  }
  if (plan.nothing) return { status: 409, error: String(plan.nothingText), code: "nothing_to_run" };

  const st = plan.stages;
  const settings = {
    engine_mode: em,
    pull: {
      size: n, split: plan.split, shares: plan.shares, sizes: Object.fromEntries(PULL_STAGES.map((k) => [k, st[/** @type {keyof typeof st} */ (k)].size])),
      first_pass_hours: plan.firstPassHours, room: plan.allowance.room, reserve_pct: plan.allowance.reservePct, versions: plan.versions, receive_block: receive.block,
    },
  };
  await db.query("SAVEPOINT client_run_new");
  let run;
  try {
    ({ rows: [run] } = await db.query(
      `INSERT INTO client_runs (client_tag, trigger, mode, status, cycle_date, requested_by, note, settings, budget, budget_credits)
       VALUES ($1, 'pull', 'live', 'queued', NULL, $2, $3, $4, $5, NULL) RETURNING *`,
      [t, requestedBy, "Queued: the worker starts the pull's first stages at its next look.", JSON.stringify(settings), JSON.stringify(PULL_BUDGET)]
    ));
    await db.query("RELEASE SAVEPOINT client_run_new");
  } catch (e) {
    await db.query("ROLLBACK TO SAVEPOINT client_run_new");
    if (/** @type {any} */ (e)?.code === "23505") {
      const other = await openRunOf(db, t);
      if (other) return { run: other, created: false };
    }
    throw e;
  }
  const skippedOf = (/** @type {any} */ s) => (s.will === "skip" ? { code: s.code, reason: s.reason } : null);
  const people = st.run1.will === "skip" && st.run2.will === "skip";
  const steps = PULL_STEPS.map(({ step, lane }, i) => {
    const row = { step, position: i + 1, lane, status: "pending", reason_code: null, reason: null, size_requested: null, plan: null, links: {} };
    if (step === "general_emails") return row;
    if (step === "people_linkedin") {
      return {
        ...row,
        status: people ? "skipped" : "pending",
        reason_code: people ? "nothing_to_run" : null,
        reason: people ? `Skipped: neither run would run. Run 1: ${bare(st.run1.reason)} Run 2: ${bare(st.run2.reason)}` : null,
        size_requested: st.run1.size + st.run2.size,
        plan: { run1: st.run1, run2: st.run2 },
        links: {
          pull: {
            phase: "run1",
            run1: { size: st.run1.size, passed: 0, skipped: skippedOf(st.run1) },
            run2: { size: st.run2.size, passed: 0, skipped: skippedOf(st.run2) },
          },
        },
      };
    }
    const s = step === "companies_aiark" ? st.aiark_companies : st.clay_companies;
    return { ...row, status: s.will === "skip" ? "skipped" : "pending", reason_code: s.will === "skip" ? s.code : null, reason: s.will === "skip" ? s.reason : null, size_requested: s.size, plan: s };
  });
  await db.query(
    `INSERT INTO client_run_steps (run_id, step, position, lane, status, reason_code, reason, size_requested, plan, links, finished_at)
     SELECT $1, x.step, x.position, x.lane, x.status, x.reason_code, x.reason, x.size_requested, x.plan, x.links, CASE WHEN x.status = 'skipped' THEN now() END
       FROM jsonb_to_recordset($2::jsonb)
            AS x(step text, position smallint, lane smallint, status text, reason_code text, reason text, size_requested integer, plan jsonb, links jsonb)`,
    [run.id, JSON.stringify(steps)]
  );
  return { run, created: true };
}

// ── The worker's look ───────────────────────────────────────────────────────

/**
 * What a look reads once for every run it moves: the client_runs and
 * new-lead batches settings, the pipeline switches, and how the engines, AI
 * Ark, Clay's state on the worker and the web app are reached.
 */
export async function lookContext(pool, opts) {
  const { runs, batches } = await readClientRunSettings(pool);
  const { rows } = await pool.query(`SELECT key, value FROM enrich_settings`);
  const engineMode = opts.engineMode ?? "live";
  /** AI Ark as the worker reaches it in a mode (a pull's own mode may differ from the worker's: runCtx). */
  const aiarkFor = opts.clientFor ? (/** @type {string} */ mode) => opts.clientFor(mode) : (/** @type {string} */ mode) => aiArkFor(mode, { env: opts.env ?? process.env, db: pool });
  return {
    runs,
    batches,
    pipeline: settingsFrom(rows),
    engineMode,
    capabilities: Array.isArray(opts.capabilities) ? opts.capabilities : [],
    web: opts.web === undefined ? webAsks(clientRunsWebConfig(opts.env ?? process.env)) : opts.web,
    aiarkFor,
    aiark: () => aiarkFor(engineMode),
    // The worker's Clay part, as its heartbeat carries it (info.clay: CLAY_API_KEY held or not, never the key; demo; the
    // key's workspace): the worker passes its own, else the latest heartbeat is read.
    clayInfo: opts.clayInfo ?? (async () => (await clayWorkerNow(pool))?.clay ?? null),
    geo: opts.geo ?? (async () => (await geoFor(pool)).geo),
    recheckS: Math.max(60, Number(opts.recheckS ?? 0) || 0) || null,
    // Tests only: run 2's companies read's own time limit (left out: atCompaniesRead's 5 s).
    atCompaniesTimeoutMs: Number.isInteger(opts.atCompaniesTimeoutMs) && opts.atCompaniesTimeoutMs >= 1 ? opts.atCompaniesTimeoutMs : null,
    log: opts.log ?? (() => {}),
    shouldStop: opts.shouldStop ?? (() => false),
  };
}

/**
 * One look: when an open run is due, takes the lease (or keeps this owner's),
 * then moves on the open runs that are due, oldest first, at most `maxRuns`.
 * With nothing due it writes nothing (leased: null). A run that fails is
 * logged, keeps its last error and is looked at again in 5 minutes.
 *
 * @param {Pool} pool
 * @param {{ owner: string, env?: Record<string, string | undefined>, log?: (m: string) => void, shouldStop?: () => boolean,
 *           capabilities?: string[], engineMode?: "live" | "demo", clientFor?: (mode: string) => Promise<{ client: any, why?: string }>,
 *           clayInfo?: () => Promise<{ key?: boolean, demo?: boolean, workspace?: { id?: string, name?: string | null } | null } | null>,
 *           web?: { campaigns: (tag: string) => Promise<any>, push: (runId: string) => Promise<any> } | null, geo?: () => Promise<any>,
 *           maxRuns?: number, recheckS?: number, atCompaniesTimeoutMs?: number }} opts
 *   engineMode: the engines' mode (live; demo in the tests); clientFor: how AI Ark is reached (tests); clayInfo: the worker's
 *   Clay part of its heartbeat (left out: the latest heartbeat's); web: the web app's asks (left out: from
 *   AIARK_AUTO_ADD_URL and AIARK_AUTO_ADD_KEY); recheckS: tests only, the wait before a check is made again;
 *   atCompaniesTimeoutMs: tests only, run 2's companies read's own time limit (left out: 5 s)
 * @returns {Promise<{ leased: boolean | null, due: number, moved: number, failed: number }>}
 */
export async function advanceClientRuns(pool, opts) {
  const { owner, maxRuns = LOOK_RUNS_MAX } = opts;
  const { rows: [any] } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM client_runs WHERE status = ANY($1::text[]) AND next_check_at <= now()) AS due`,
    [[...OPEN_STATUSES]]
  );
  if (!any.due) return { leased: null, due: 0, moved: 0, failed: 0 };
  if (!(await takeLease(pool, owner))) return { leased: false, due: 0, moved: 0, failed: 0 };
  const { rows } = await pool.query(
    `SELECT id FROM client_runs WHERE status = ANY($1::text[]) AND next_check_at <= now() ORDER BY next_check_at, created_at LIMIT $2`,
    [[...OPEN_STATUSES], Math.max(1, maxRuns)]
  );
  if (!rows.length) return { leased: true, due: 0, moved: 0, failed: 0 };
  const ctx = await lookContext(pool, opts);
  let moved = 0;
  let failed = 0;
  for (const r of rows) {
    if (ctx.shouldStop()) break;
    try {
      await advanceClientRun(pool, r.id, ctx);
      moved++;
    } catch (e) {
      failed++;
      const msg = String(e?.message ?? e).slice(0, 500);
      ctx.log(`lead run ${String(r.id).slice(0, 8)}: ${msg}`);
      await pool
        .query(`UPDATE client_runs SET last_error = $2, next_check_at = now() + interval '5 minutes' WHERE id = $1 AND status = ANY($3::text[])`, [
          r.id,
          msg,
          [...OPEN_STATUSES],
        ])
        .catch(() => {});
    }
  }
  return { leased: true, due: rows.length, moved, failed };
}

/**
 * Moves one run on: a preview is planned and closed; a live run's running
 * steps are watched and ended when their engines are, then the next step of
 * each lane is started when it can be, then the run's status, numbers and
 * next look are written.
 *
 * @param {Pool} pool
 * @param {string} runId
 * @param {Awaited<ReturnType<typeof lookContext>>} ctx
 */
export async function advanceClientRun(pool, runId, lookCtx) {
  const run = await readRun(pool, runId);
  if (!run || !OPEN_STATUSES.includes(run.status)) return null;
  const ctx = runCtx(lookCtx, run);
  const checks = runChecks(pool, run, ctx);
  if (run.mode === "preview") return previewRun(pool, run, ctx, checks);

  const off = triggerRefusal(ctx.runs, run.trigger);
  for (const step of (await readSteps(pool, run.id)).filter((s) => s.status === "running")) {
    await watchStep(pool, run, step, ctx, { off, checks });
  }
  let steps = await readSteps(pool, run.id);
  if (off) {
    const why = off.code === "runs_off" ? "lead runs were switched off" : isPullRun(run) ? "pulls were switched off" : "this run's trigger was switched off";
    for (const s of steps.filter((x) => x.status === "pending" || x.status === "waiting")) {
      await endUnstarted(pool, run, s, { status: "skipped", code: off.code, reason: `Skipped: ${why} before this step started.` });
    }
  } else {
    for (const lane of [1, 2, 3, 4]) {
      if (ctx.shouldStop()) break;
      const next = steps.find((s) => s.lane === lane && !ENDED.has(s.status));
      if (!next || next.status === "running" || !next.due) continue;
      await startStep(pool, run, next, steps, ctx, checks);
      steps = await readSteps(pool, run.id);
    }
    const ge = stepOf(steps, "general_emails");
    if (ge?.status === "pending") await startGeneralEmails(pool, run, ge, steps);
  }
  return settleRun(pool, run.id, ctx, { off });
}

/**
 * The look's context as one run sees it: a pull's engines run in the pull's own mode (settings.engine_mode), so its
 * engines start, Clay's workspace, allowance and pause, and AI Ark are those of that mode, whatever the worker's; a
 * lead run keeps the look's.
 *
 * @param {Awaited<ReturnType<typeof lookContext>>} ctx
 * @param {Record<string, any>} run
 */
function runCtx(ctx, run) {
  if (!isPullRun(run)) return ctx;
  const mode = pullModeOf(run);
  return { ...ctx, engineMode: mode, aiark: () => ctx.aiarkFor(mode) };
}

// ── The run's checks before a paid step (each read once a look) ─────────────

/**
 * Clay as a lead run's Clay step sees it: the workspace the pull would use (the worker's key's, once the worker read
 * it, or the demo one), its allowance and pause as last kept (clay_quota), and the room above the reserve (null while
 * the allowance is not known: the pull's first page asks for 25 to learn it). Reads only.
 *
 * @param {Db} db
 * @param {Awaited<ReturnType<typeof lookContext>>} ctx
 */
async function clayStateFor(db, ctx) {
  const view = clayWorkerView({ online: true, capabilities: ctx.capabilities, clay: await ctx.clayInfo() });
  const workspaceId = workspaceFor(ctx.engineMode, view);
  const q = workspaceId ? await readClayQuota(db, { workspaceId, demo: ctx.engineMode === "demo" }) : null;
  const quota = q?.quota ?? null;
  return { workspaceId, quota, pause: q?.pause ?? null, room: roomOf(quota, ctx.pipeline.clay_search.reserve_pct) };
}

/**
 * The run-level checks, each made at most once a look and only when an engine
 * step is about to start: the price per credit, the receive rule, the
 * campaigns, AI Ark's balance (AI Ark steps), Clay's pause and its reserve
 * (Clay steps). Each answers null (passes) or why not: { code, reason, owner,
 * fix }.
 */
function runChecks(pool, run, ctx) {
  const memo = new Map();
  const once = (key, fn) => {
    if (!memo.has(key)) memo.set(key, fn());
    return memo.get(key);
  };
  const tag = run.client_tag;
  return {
    price: () =>
      once("price", async () => {
        const m = clientRunBudget(ctx.batches, ctx.runs);
        return m.ok ? null : { code: "no_price", reason: m.reason, owner: "you", fix: "Set AI Ark's price per credit under New-lead batches on the settings sheet." };
      }),
    receive: () =>
      once("receive", async () => {
        const { rows: [rb] } = await pool.query(`SELECT public.fn_client_receive_block($1) AS block`, [tag]);
        return rb?.block
          ? { code: "cannot_receive", reason: `${tag} can't receive leads now (${rb.block}), so nothing is bought until it can.`, owner: "you", fix: "Fix it on the Clients page.", link: "/clients" }
          : null;
      }),
    campaigns: () =>
      once("campaigns", async () => {
        if (!ctx.web) {
          return {
            code: "campaign_check",
            reason: "The worker can't ask the web app about the client's campaigns (AIARK_AUTO_ADD_URL and AIARK_AUTO_ADD_KEY are not set on it), so nothing is bought.",
            owner: "our_team",
          };
        }
        const a = await ctx.web.campaigns(tag);
        const b = a.body;
        if (!a.ok || !b || typeof b.ok !== "boolean") {
          return { code: "campaign_check", reason: `The campaign check didn't answer (${a.status ?? "no answer"}: ${a.why ?? "no reason given"}), so nothing is bought yet. It is asked again.`, owner: "our_team" };
        }
        if (b.ok) return null;
        if (b.code === "full") return { code: "campaigns_full", reason: b.reason, owner: "you", fix: `Add a campaign named "${tag}: …" or make room; the run carries on by itself.` };
        if (b.code === "no_campaign") return { code: "no_campaign", reason: b.reason, owner: "you", fix: `Name a campaign "${tag}: …" in Email Bison, or remove a duplicate; the run carries on by itself.` };
        return { code: "campaign_check", reason: b.reason ?? "The campaigns couldn't be checked.", owner: "our_team" };
      }),
    balance: () =>
      once("balance", async () => {
        const got = await ctx.aiark();
        if (!got?.client) return { code: "aiark_unready", reason: `AI Ark can't be reached from the worker (${got?.why ?? "no client"}), so nothing is bought.`, owner: "our_team" };
        const value = await got.client.credits().catch(() => null);
        if (value == null) return { code: "balance_unread", reason: "AI Ark's balance couldn't be read, so nothing is bought yet. It is read again shortly.", owner: "vendor" };
        const floor = ctx.batches.min_balance;
        if (Number(value) < floor) {
          return {
            code: "balance_low",
            reason: `AI Ark's balance (${fmt(value)} credits) is under the lead runs' minimum of ${fmt(floor)}, so nothing is bought until it is topped up.`,
            owner: "you",
            fix: "Top up AI Ark; the run carries on by itself.",
            value: Number(value),
          };
        }
        return null;
      }),
    // Clay's own state, for a Clay step (Find People or Find Companies from LinkedIn (Clay)): paused after a 402, or no
    // room above the reserve. A worker that can't run Clay searches or holds no key is the start's refusal instead
    // (startClayPull: worker_clay, clay_key, needing our team).
    clay: () =>
      once("clay", async () => {
        const s = await clayStateFor(pool, ctx);
        if (s.pause?.paused) {
          return s.pause.needsPerson
            ? {
                code: "clay_paused",
                reason: `${pauseText(s.pause)} Nothing is pulled from Clay until the pause is cleared.`,
                owner: "you",
                fix: "Read Clay's words and sort what it names, then an admin clears the pause in the Clay tab's search panel; the run carries on by itself.",
                link: "/leads/clay",
              }
            : {
                code: "clay_paused",
                reason: `${pauseText(s.pause)} Nothing is pulled from Clay until then.`,
                owner: "vendor",
                fix: "Nothing to do: the pause ends at Clay's reset, and the run carries on by itself.",
              };
        }
        if (s.room === 0) {
          const pct = ctx.pipeline.clay_search.reserve_pct;
          return {
            code: "clay_quota",
            reason: `${startRoom({ size: 1, quota: s.quota, pct }).reason} Nothing is pulled from Clay until there is room.`,
            owner: "you",
            fix: `It starts by itself once Clay's period resets, or once the reserve (Clay searches, on the settings sheet: ${pct}% kept back) leaves room.`,
          };
        }
        return null;
      }),
  };
}

/** The run-level checks an AI Ark step makes before it starts, in order, with the needs-attention codes each may raise. */
const AIARK_GATE = Object.freeze([
  ["price", ["no_price"]],
  ["receive", ["cannot_receive"]],
  ["campaigns", ["campaigns_full", "no_campaign", "campaign_check"]],
  ["balance", ["aiark_unready", "balance_unread", "balance_low"]],
]);
/** A Clay step's: the run's own checks, then Clay instead of AI Ark's balance (it spends Clay results, no AI Ark credits). */
const CLAY_GATE = Object.freeze([...AIARK_GATE.slice(0, 3), ["clay", ["clay_paused", "clay_quota"]]]);
/** Every run-level check, in the order a preview records them. */
const CHECK_NAMES = Object.freeze(["price", "receive", "campaigns", "balance", "clay"]);
/** The checks a step makes before it starts: a Clay step's, else an AI Ark step's. */
const gateOf = (step) => (isClayStep(step) ? CLAY_GATE : AIARK_GATE);

/** The run-level checks of a step's gate in order; the first that fails, or null. Its needs-attention line is raised, the ones that pass cleared. */
async function gateFor(pool, run, checks, order = AIARK_GATE) {
  for (const [name, codes] of order) {
    const why = await checks[name]();
    if (why) {
      await clearIssues(pool, run, null, codes.filter((c) => c !== why.code));
      await raiseIssue(pool, run, {
        code: why.code, owner: why.owner, severity: "blocking", message: why.reason, fix: why.fix ?? null, fixLink: why.link ?? null, autoRetry: true,
      });
      return why;
    }
    await clearIssues(pool, run, null, codes);
  }
  return null;
}

// switchedOff (why the client's own switch keeps a step from starting) lives in ./switches.mjs, shared with a pull's plan.

// ── Step transitions ────────────────────────────────────────────────────────

/** A step that waits for something that clears by itself; tried again after `retryS`. */
async function stepWaiting(pool, run, step, { code, reason, retryS }) {
  await pool.query(
    `UPDATE client_run_steps SET status = 'waiting', reason_code = $2, reason = $3, next_try_at = now() + make_interval(secs => $4), log = $5::jsonb
      WHERE id = $1 AND status IN ('pending', 'waiting')`,
    [step.id, code, reason, Math.max(30, retryS), logWith(step.log, `Waiting: ${reason}`)]
  );
}

/**
 * A step that ends before its engine started (skipped, needs a person): its
 * credits pass on, and a needs-attention line is raised when given.
 */
async function endUnstarted(pool, run, step, { status, code, reason, issue = null }) {
  await tx(pool, async (c) => {
    const { rows: [s] } = await c.query(`SELECT * FROM client_run_steps WHERE id = $1 FOR UPDATE`, [step.id]);
    if (!s || ENDED.has(s.status) || s.status === "running") return;
    await c.query(
      `UPDATE client_run_steps SET status = $2, reason_code = $3, reason = $4, next_try_at = NULL, finished_at = now(), log = $5::jsonb WHERE id = $1`,
      [s.id, status, code, reason, logWith(s.log, reason)]
    );
    await passOn(c, run, s, Number(s.budget_credits ?? 0));
  });
  if (issue) await raiseIssue(pool, run, { step: step.step, code, severity: status === "needs_person" ? "blocking" : "info", message: reason, ...issue });
}

/** A paid step's unused credits, to the next paid step that has not started yet (when the run passes them on). */
async function passOn(c, run, step, unused) {
  const left = Math.max(0, Math.floor(Number(unused) || 0));
  if (!left || !PAID_STEPS.includes(step.step) || run.budget?.passUnused !== true) return;
  const { rows: [next] } = await c.query(
    `SELECT id, step, log FROM client_run_steps
      WHERE run_id = $1 AND position > $2 AND step = ANY($3::text[]) AND status IN ('pending', 'waiting')
      ORDER BY position LIMIT 1 FOR UPDATE`,
    [run.id, step.position, [...PAID_STEPS]]
  );
  if (!next) return;
  await c.query(`UPDATE client_run_steps SET budget_credits = coalesce(budget_credits, 0) + $2, log = $3::jsonb WHERE id = $1`, [
    next.id,
    left,
    logWith(next.log, `Took ${plural(left, "credit")} the ${stepRef(step.step)} left unused.`),
  ]);
}

// ── Starting a step ─────────────────────────────────────────────────────────

async function startStep(pool, run, step, steps, ctx, checks) {
  if (isPullRun(run)) return startPullStep(pool, run, step, steps, ctx, checks);
  if (step.step === "push") return startPush(pool, run, step, steps, ctx);
  if (step.step === "companies_maps") return startMaps(pool, run, step, ctx);
  if (!ENGINE_STEPS.includes(step.step)) return null;
  const off = switchedOff(ctx.pipeline, step.step, run.client_tag);
  if (off) return endUnstarted(pool, run, step, { status: "skipped", code: "switched_off", reason: off });
  if (step.step === "decision_makers") {
    const gate = await decisionMakersGate(pool, run, steps, ctx);
    if (gate?.status === "waiting") return stepWaiting(pool, run, step, gate);
    if (gate) return endUnstarted(pool, run, step, gate);
  }
  // A Clay step holds no AI Ark credits: no share of the budget to check, and its size comes from the Clay setting.
  const clay = isClayStep(step.step);
  const budget = clay ? 0 : Math.floor(Number(step.budget_credits ?? 0));
  if (!clay && budget <= 0) {
    return endUnstarted(pool, run, step, { status: "skipped", code: "no_budget", reason: "Skipped: its share of the run's budget is 0 credits." });
  }
  const gate = await gateFor(pool, run, checks, gateOf(step.step));
  if (gate) return stepWaiting(pool, run, step, { code: gate.code, reason: gate.reason, retryS: ctx.recheckS ?? ctx.runs.second_chance.recheck_minutes * 60 });
  return startEngine(pool, run, step, ctx, budget);
}

/**
 * Why decision makers can't start yet (waiting), or never will for this run (skipped, needs a person); null to start.
 * They look for people at the run's AI Ark companies only (an AI Ark people run needs AI Ark company ids), so they wait
 * for the AI Ark company pull and its rows' first pass, never for a Clay pull (check issue 5).
 */
async function decisionMakersGate(pool, run, steps, ctx) {
  const pull = stepOf(steps, "companies_aiark");
  if (pull && !ENDED.has(pull.status)) {
    return { status: "waiting", code: "after_companies", reason: "It starts once the run's AI Ark company search has finished.", retryS: 60 };
  }
  // The run's AI Ark company rows (keyed aiark:<id>, bought or copied free): Clay's rows have no AI Ark id.
  const { rows: [r] } = await pool.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE r.run_status IN ('queued', 'running'))::int AS working
       FROM enrich_rows r JOIN enrich_tables t ON t.id = r.table_id
      WHERE r.client_run_id = $1 AND t.template = $2 AND r.row_key LIKE 'aiark:%'`,
    [run.id, COMPANY_TEMPLATE_V2]
  );
  if (!r.total) {
    return { status: "skipped", code: "no_companies", reason: "Skipped: no companies came from this run's AI Ark company search, so there was nobody to look for." };
  }
  if (r.working) {
    return {
      status: "waiting",
      code: "first_pass",
      reason: `It starts once the run's AI Ark companies have had their first pass (their place, the client's rules, who is held already): ${fmt(r.working)} of ${fmt(r.total)} still in work.`,
      retryS: SHORT_WAIT_S,
    };
  }
  const pp = ctx.pipeline.people_pipeline;
  if (!ctx.pipeline.people_tracks) {
    return {
      status: "needs_person",
      code: "no_tracks",
      reason: "The people tracks are not loaded (they come from the Clay originals' seed), so decision makers can't be looked for.",
      issue: { owner: "our_team" },
    };
  }
  if (await activePeopleRun(pool, run.client_tag)) {
    return { status: "waiting", code: "run_active", reason: `${run.client_tag} already has a people run going; this step starts when it ends.`, retryS: SHORT_WAIT_S };
  }
  const ready = await eligibleCompanies(pool, {
    tag: run.client_tag, source: "ai_ark", recheckDays: pp.recheck_days, skipHeld: pp.skip_company_when_held, limit: 1, runId: run.id,
  });
  if (!ready.length) {
    return {
      status: "skipped",
      code: "no_companies",
      reason: `Skipped: none of the run's ${plural(r.total, "company", "companies")} is ready for decision makers (passing the client's rules, with an AI Ark id and no usable contact already, apart from those searched in the last ${pp.recheck_days} days).`,
    };
  }
  return null;
}

// ── A manager's pull: its stages ────────────────────────────────────────────

/**
 * Starts a pull's step (see the note at the top): the client's own switch (skipped), then for people_linkedin run 1's
 * turn (once the AI Ark company search has ended too; straight to run 2's wait when run 1 would not run), then for a
 * Clay step Clay itself in the pull's mode (paused: it waits; no room above the reserve: skipped), then the engine,
 * with no budget, no batch day and no A4 check (its hold is its own brake).
 */
async function startPullStep(pool, run, step, steps, ctx, checks) {
  if (!PULL_ENGINE_STEPS.includes(step.step)) return null; // general emails are watched (startGeneralEmails)
  const off = switchedOff(ctx.pipeline, step.step, run.client_tag);
  if (off) return endUnstarted(pool, run, step, { status: "skipped", code: "switched_off", reason: off });
  if (step.step === "people_linkedin") {
    // Run 1 after both company searches: the lane put Clay's Find Companies first; AI Ark's runs beside it in lane 2.
    const ai = stepOf(steps, "companies_aiark");
    if (ai && !ENDED.has(ai.status)) {
      return stepWaiting(pool, run, step, { code: "after_companies", reason: "Run 1 starts once the pull's AI Ark company search has finished.", retryS: 60 });
    }
    const L = pullLinks(step);
    if (L.run1.skipped || L.run1.size + L.run1.passed < 1) return toGate(pool, run, step, { why: L.run1.skipped ? bare(L.run1.skipped.reason) : "its share of the pull is 0." });
  }
  if (isClayStep(step.step)) {
    const why = await pullClayGate(pool, run, checks);
    if (why?.code === "clay_paused") return stepWaiting(pool, run, step, { code: why.code, reason: why.reason, retryS: ctx.recheckS ?? ctx.runs.second_chance.recheck_minutes * 60 });
    // No room above the reserve: skipped (for the people step, run 2 too: it would stop the same way).
    if (why) return endUnstarted(pool, run, step, { status: "skipped", code: why.code, reason: `Skipped: ${why.reason}` });
  }
  return startEngine(pool, run, step, ctx, Infinity);
}

/**
 * Clay's state for a pull's Clay stage, in the pull's own mode: paused (the stage waits, a line saying who clears it),
 * or no room above the reserve (the stage is skipped, a line for you: it would not clear until Clay's period resets);
 * null when a pull may start. The line of the other kind is marked fixed.
 */
async function pullClayGate(pool, run, checks) {
  const why = await checks.clay();
  const codes = ["clay_paused", "clay_quota"];
  if (!why) {
    await clearIssues(pool, run, null, codes);
    return null;
  }
  const quota = why.code === "clay_quota";
  const reason = quota ? why.reason.replace(/ Nothing is pulled from Clay until there is room\.$/, "") : why.reason;
  await clearIssues(pool, run, null, codes.filter((c) => c !== why.code));
  await raiseIssue(pool, run, {
    code: why.code, owner: why.owner, severity: quota ? "partial" : "blocking", message: reason, autoRetry: !quota,
    fix: quota ? "A new pull can start once Clay's period resets, or once the reserve (Clay searches, on the settings sheet) leaves room." : why.fix ?? null,
    fixLink: why.link ?? null,
  });
  return { ...why, reason };
}

/** The people step re-read under its lock and changed by `fn` (on the transaction's client), or nothing when it is gone. */
async function withPeopleStep(pool, stepId, fn) {
  return tx(pool, async (c) => {
    const { rows: [s] } = await c.query(`SELECT * FROM client_run_steps WHERE id = $1 FOR UPDATE`, [stepId]);
    return s ? fn(c, s, pullLinks(s)) : null;
  });
}

/** The people step's two pulls written back (links.pull), with the columns given. */
const PEOPLE_SET_SQL = (sets) => `UPDATE client_run_steps SET links = jsonb_set(links, '{pull}', $2::jsonb)${sets} WHERE id = $1`;

/**
 * Run 1 won't run (its share 0, its plan blocked): the people step goes straight to run 2's wait, its clock from now;
 * or, when run 2 was skipped at the click too, the step is skipped, saying why for each.
 */
async function toGate(pool, run, step, { why }) {
  await withPeopleStep(pool, step.id, async (c, s, L) => {
    if (!["pending", "waiting"].includes(s.status)) return;
    const run1 = { ...L.run1, skipped: L.run1.skipped ?? { code: "not_run", reason: `Skipped: ${why}` } };
    if (L.run2.skipped) {
      const reason = `Skipped: neither run would run. Run 1: ${sentence(why)} Run 2: ${sentence(bare(L.run2.skipped.reason))}`;
      await c.query(
        PEOPLE_SET_SQL(`, status = 'skipped', reason_code = 'nothing_to_run', reason = $3, next_try_at = NULL, finished_at = now(), log = $4::jsonb`),
        [s.id, JSON.stringify({ ...L, run1 }), reason, logWith(s.log, reason)]
      );
      return;
    }
    const reason = `Run 1 does not run: ${sentence(why)} Run 2 waits for the new companies' first pass.`;
    const links = { ...L, phase: "gate", run1, gate: { since: new Date().toISOString() } };
    await c.query(
      PEOPLE_SET_SQL(`, status = 'running', engine = $3, started_at = coalesce(started_at, now()), reason_code = 'first_pass', reason = $4, next_try_at = NULL, log = $5::jsonb`),
      [s.id, JSON.stringify(links), CLAY_ENGINE, reason, logWith(s.log, reason)]
    );
  });
}

/** How run 1 went, as the people step's later reasons begin: its end's words, or why it did not run. */
const run1Head = (L) => (L.run1.end ? `Run 1: ${L.run1.end.words}` : `Run 1 did not run: ${sentence(bare(L.run1.skipped?.reason ?? "it was not started"))}`);

/**
 * A pull's refusal at a step's start, where it differs from a lead run's: run 1's plan blocked (no places, nothing to
 * ask) sends the people step to run 2's wait; any stage's own plan blocked, a share of 0, or no room above the reserve
 * skips it with its reason. Answers true when handled; the rest are the lead runs' (REFUSALS).
 */
async function pullRefused(pool, run, step, { code, reason }) {
  if (step.step === "people_linkedin" && code === "blocked") {
    await toGate(pool, run, step, { why: reason });
    return true;
  }
  if (["blocked", "share_zero", "clay_quota"].includes(code)) {
    await endUnstarted(pool, run, step, { status: "skipped", code, reason: /^Skipped/.test(reason) ? reason : `Skipped: ${reason}` });
    return true;
  }
  return false;
}

/** A Clay pull as the people step reads it. */
async function clayPullRow(db, id) {
  if (!id) return null;
  const { rows: [r] } = await db.query(
    `SELECT id, status, finished_at, stop_reason, last_error, size_requested, fetched, lost_results, progress FROM clay_runs WHERE id = $1`,
    [id]
  );
  return r ?? null;
}

/** How a Clay pull ended, in the words a step's reason keeps (as engineEnd words a step's engines). */
function clayEndWords(p) {
  if (p.status === "error") return `It ended in an error: ${p.last_error ?? "no details"}`;
  if (p.status === "stopped") return `It stopped: ${p.stop_reason ?? "no reason given"}`;
  if (p.status === "cancelled") return "It was cancelled on its own tab.";
  return p.stop_reason ? `Done: ${p.stop_reason}` : "Done.";
}

/** A step's status after its engine's end (a Clay pull's statuses are the step's). */
const statusAfter = (/** @type {string} */ s) => (["done", "stopped", "error", "cancelled"].includes(s) ? s : "done");

/** The needs-attention line a Clay pull's end raises, as watchStep raises it for a lead run's Clay step. */
async function clayEndIssue(pool, run, step, pull, words) {
  if (pull.status === "error") {
    await raiseIssue(pool, run, { step: step.step, code: "engine_error", owner: "our_team", severity: "partial", message: words });
  } else if (pull.status === "stopped") {
    const code = clayEndCode(pull);
    const quota = code === "reserve";
    const switches = code === "switch";
    await raiseIssue(pool, run, {
      step: step.step, code: "engine_stopped", owner: quota || switches ? "you" : "our_team", severity: quota ? "partial" : switches ? "info" : "partial", message: words,
    });
  }
}

/** The people step ends (from running, under its lock): its two pulls kept as they are, nothing held. */
async function endPullPeople(pool, run, step, { status, code, reason, links = null }) {
  await withPeopleStep(pool, step.id, async (c, s, L) => {
    if (s.status !== "running") return;
    await c.query(
      PEOPLE_SET_SQL(`, status = $3, reason_code = $4, reason = $5, credits_held = 0, next_try_at = NULL, finished_at = now(), log = $6::jsonb`),
      [s.id, JSON.stringify(links ?? L), status, code, reason, logWith(s.log, reason)]
    );
  });
}

/**
 * A pull's people step while it runs: run 1's pull watched (once it has ended, run 2's wait begins with run 1's unused
 * results passed on, unless run 1 stopped at the reserve, on a switch or was cancelled, or run 2 would not run: then
 * the step ends with run 1), the wait for the first pass (gateStep), then run 2's pull watched (the step ends with it).
 */
async function watchPullPeople(pool, run, step, ctx, { off = null, checks = null } = {}) {
  const L = pullLinks(step);
  if (L.phase === "gate") return gateStep(pool, run, step, ctx, { off, checks });
  const which = L.phase === "run2" ? "run2" : "run1";
  const pull = await clayPullRow(pool, L[which].id);
  if (!pull) {
    const reason = `Its ${which === "run1" ? "run 1" : "run 2"} Clay pull is gone.`;
    await endPullPeople(pool, run, step, { status: "error", code: "engine_error", reason });
    await raiseIssue(pool, run, { step: step.step, code: "engine_error", owner: "our_team", severity: "partial", message: reason });
    return null;
  }
  if (["queued", "running"].includes(pull.status) || (pull.status === "cancelled" && !pull.finished_at)) return null;
  const words = clayEndWords(pull);
  const code = clayEndCode(pull);
  const used = Number(pull.fetched ?? 0) + Number(pull.lost_results ?? 0);
  if (which === "run2") {
    const links = { ...L, run2: { ...L.run2, end: { status: pull.status, code, used, words, at: new Date().toISOString() } } };
    await endPullPeople(pool, run, step, { status: statusAfter(pull.status), code: `engine_${pull.status}`, reason: `${run1Head(L)} Run 2: ${words}`, links });
    await clayEndIssue(pool, run, step, pull, words);
    return null;
  }
  const end = { status: pull.status, code, used, words, at: new Date().toISOString() };
  const notRun2 = L.run2.skipped
    ? bare(L.run2.skipped.reason)
    : off
      ? "Pulls were switched off."
      : !run2After(code)
        ? code === "cancelled"
          ? "Run 1 was cancelled."
          : `Run 1 stopped ${code === "reserve" ? "at Clay's reserve" : "on a switch"}, and run 2 would stop the same way.`
        : null;
  if (notRun2) {
    const reason = `Run 1: ${words} Run 2 was not started: ${sentence(notRun2)}`;
    await endPullPeople(pool, run, step, { status: statusAfter(pull.status), code: `engine_${pull.status}`, reason, links: { ...L, run1: { ...L.run1, end } } });
    await clayEndIssue(pool, run, step, pull, words);
    return null;
  }
  // Run 1 has ended: what it left unused passes on to run 2, and run 2's wait for the first pass begins now.
  const unused = Math.max(0, Number(pull.size_requested ?? 0) - used);
  const reason = `Run 1: ${words} Run 2 waits for the new companies' first pass.`;
  await withPeopleStep(pool, step.id, async (c, s, L2) => {
    if (s.status !== "running" || L2.phase !== "run1") return;
    const links = { ...L2, phase: "gate", run1: { ...L2.run1, end }, run2: { ...L2.run2, passed: L2.run2.passed + unused }, gate: { since: new Date().toISOString() } };
    const text = unused ? `${reason} Run 1 left ${plural(unused, "Clay result")} unused, passed on to run 2.` : reason;
    await c.query(PEOPLE_SET_SQL(`, reason_code = 'first_pass', reason = $3, log = $4::jsonb`), [s.id, JSON.stringify(links), reason, logWith(s.log, text)]);
  });
  await clayEndIssue(pool, run, step, pull, words);
  return null;
}

/** A moment as the step's words give it: its UTC day and minute. */
const utcAt = (/** @type {number} */ ms) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * Run 2's wait (check issue 4: atCompaniesFor's own rule): while any row the pull's company searches wrote is still
 * in its first pass, or has someone under it still being worked, run 2 waits, at most first_pass_hours after run 1
 * ended (or, when run 1 did not run, after the company searches ended); then it starts (startRun2), the rows still in
 * work left for a later pull. A start refused by something that clears by itself is tried again only when its next
 * try is due (run2Waits), and never past its deadline.
 */
async function gateStep(pool, run, step, ctx, { off = null, checks = null } = {}) {
  const L = pullLinks(step);
  const head = run1Head(L);
  const statusNo2 = L.run1.end ? statusAfter(L.run1.end.status) : "skipped";
  if (off) return endPullPeople(pool, run, step, { status: statusNo2, code: off.code, reason: `${head} Run 2 was not started: Pulls were switched off.` });
  const hours = Number(run.settings?.pull?.first_pass_hours) || ctx.runs.pull.first_pass_hours;
  const since = Date.parse(L.gate?.since ?? "") || Date.now();
  const until = since + hours * 3_600_000;
  // Run 2's start was refused by something that clears by itself: nothing is read or asked until its next try.
  if (Date.parse(L.gate?.retry?.next_at ?? "") > Date.now()) return null;
  const counts = await firstPassCounts(pool, run);
  const left = counts.inWork + counts.peopleInWork;
  if (left > 0 && Date.now() < until) {
    const reason = `Run 2 waits for the new companies' first pass: ${fmt(counts.inWork)} of ${fmt(counts.rows)} still in work${
      counts.peopleInWork ? `, and ${fmt(counts.peopleInWork)} with someone at them still being worked` : ""}; it starts by ${utcAt(until)} at the latest.`;
    if (reason !== step.reason || JSON.stringify(L.gate?.counts ?? null) !== JSON.stringify(counts)) {
      await withPeopleStep(pool, step.id, async (c, s, L2) => {
        if (s.status !== "running" || L2.phase !== "gate") return;
        const links = { ...L2, gate: { ...(L2.gate ?? {}), counts, until: new Date(until).toISOString() } };
        await c.query(PEOPLE_SET_SQL(`, reason_code = 'first_pass', reason = $3, log = $4::jsonb`), [s.id, JSON.stringify(links), reason, logWith(s.log, `Waiting: ${reason}`)]);
      });
    }
    return null;
  }
  return startRun2(pool, run, step, ctx, checks, { head, statusNo2, counts, late: left > 0, hours, until });
}

/**
 * Refusals of run 2's start that clear by themselves: run 2 stays in its wait and is tried again (run2Waits), each
 * with its needs-attention line (who can clear it, and what to do); Clay's pause has its own line (pullClayGate).
 */
const RUN2_RETRY = Object.freeze({
  pull_active: {
    owner: "you",
    severity: "blocking",
    fix: "Run 2 starts by itself once the client's other Find People pull ends: cancel that pull on the Clay tab to let it start sooner.",
  },
  worker_offline: { owner: "our_team", severity: "blocking", fix: "Check that the enrich-worker is running: run 2 starts by itself once it is back." },
  not_counted: {
    owner: "our_team",
    severity: "blocking",
    fix: "The client's companies took longer to count than the 5 s the read is given (atCompaniesRead). Run 2 is tried again by itself; if it lasts, that read needs a look.",
  },
  companies_changed: { owner: "our_team", severity: "info", fix: "Nothing to do: the companies changed while run 2 was starting, and it is tried again by itself." },
  clay_paused: null,
});
const RUN2_RETRY_CODES = Object.freeze(Object.keys(RUN2_RETRY));
/** How long a refused run-2 start waits for its next try (a not_counted try is one more 5 s read of the companies). */
const RUN2_RETRY_EVERY_S = SHORT_WAIT_S;
/**
 * How long such refusals may last, from the later of the first-pass wait's end and the first refusal: then the step ends
 * without run 2 (the pull closes, and the client's one open run with it).
 */
const RUN2_RETRY_GRACE_MS = 60 * 60_000;
/** ... and those that need our team (a worker or the pipeline): the step ends with a line saying what to do. */
const RUN2_TEAM = new Set(["worker_at_companies", "worker_old", "worker_clay", "clay_key", "demo_off", "retired_v1", "originals_missing", "not_client"]);

/**
 * Starts run 2 (who "companies") as the people step's second engine id, in one transaction: the step, then the run,
 * locked (as cancel takes them) and still running in run 2's wait, Clay's room read again, startClayPull's every check
 * (the switches, one Find People pull a client at a time, the worker and clay_at_companies, the companies, Clay's
 * pause and reserve). Its size: run 2's share and what the earlier Clay stages left unused, cut to the room. Refused:
 * paused, another pull going, the companies not counted in time or moved: it waits (run2Waits: tried again, with a
 * line, until its deadline); anything else ends the step with run 1's end and why run 2 was not started (a line for
 * our team for a worker or the pipeline). Started: the waiting lines are marked fixed.
 */
async function startRun2(pool, run, step, ctx, checks, { head, statusNo2, counts, late, hours, until }) {
  const why = await pullClayGate(pool, run, checks);
  if (why?.code === "clay_paused") return run2Waits(pool, run, step, { code: why.code, reason: why.reason, head, statusNo2, until });
  if (why) return endPullPeople(pool, run, step, { status: statusNo2, code: why.code, reason: `${head} Run 2 was not started: ${sentence(why.reason)}` });
  const link = { id: String(run.id), step: step.step };
  let out;
  try {
    out = await tx(pool, async (c) => {
      const { rows: [s] } = await c.query(`SELECT * FROM client_run_steps WHERE id = $1 FOR UPDATE`, [step.id]);
      const { rows: [r] } = await c.query(`SELECT * FROM client_runs WHERE id = $1 FOR UPDATE`, [run.id]);
      // A cancel that landed first, or a second look, leaves nothing to start.
      if (!s || s.status !== "running" || pullLinks(s).phase !== "gate" || !r || !OPEN_STATUSES.includes(r.status)) return { gone: true };
      const L = pullLinks(s);
      const want = L.run2.size + L.run2.passed;
      const state = await clayStateFor(c, ctx);
      const size = state.room === null ? want : Math.min(want, state.room);
      if (size < 1) {
        return {
          refusal: want < 1
            ? { code: "share_zero", reason: "its share of the pull is 0." }
            : { code: "clay_quota", reason: String(startRoom({ size: want, quota: state.quota, pct: ctx.pipeline.clay_search.reserve_pct }).reason) },
        };
      }
      await c.query("SAVEPOINT client_run_engine");
      const res = await startClayPull(c, {
        tag: run.client_tag, kind: "people", who: "companies", mode: ctx.engineMode, size, version: null, createdBy: run.requested_by ?? null, clientRun: link,
        geo: await ctx.geo(), worker: async () => ({ online: true, capabilities: ctx.capabilities, clay: await ctx.clayInfo() }),
        ...(ctx.atCompaniesTimeoutMs ? { atCompaniesTimeoutMs: ctx.atCompaniesTimeoutMs } : {}),
      });
      if (!("run" in res)) {
        await c.query("ROLLBACK TO SAVEPOINT client_run_engine");
        return { refusal: { code: res.code, reason: res.error } };
      }
      const id = String(res.run.id);
      const asked = Number(res.run.filters?.companies?.asked ?? 0);
      const queries = Array.isArray(res.run.queries) ? res.run.queries.length : 0;
      const text = `${head} Started run 2: a Clay pull of up to ${plural(size, "result")} about ${plural(asked, "company", "companies")} of the client's with no good lead yet, ${plural(queries, "query", "queries")} to begin with (pull ${id.slice(0, 8)})${
        late ? `; after ${plural(hours, "hour")}, ${plural(counts.inWork + counts.peopleInWork, "company", "companies")} still in work wait for a later pull` : ""}. It uses Clay's search results, no AI Ark credits.`;
      const links = { ...L, phase: "run2", run2: { ...L.run2, id, started: size }, gate: { ...(L.gate ?? {}), counts, opened: new Date().toISOString(), late } };
      await c.query(
        PEOPLE_SET_SQL(`, engine_ids = engine_ids || $3::jsonb, size_requested = $4, reason_code = NULL, reason = $5, last_error = NULL, attempts = attempts + 1, log = $6::jsonb`),
        [s.id, JSON.stringify(links), JSON.stringify([id]), L.run1.started + size, text, logWith(s.log, text)]
      );
      return { started: true };
    });
  } catch (e) {
    // Unexpected (the database, a bug): tried again at the next look, at most START_TRIES times, then our team's.
    const msg = String(e?.message ?? e).slice(0, 300);
    const L = pullLinks(step);
    const tries = Math.max(0, Math.floor(Number(L.gate?.tries) || 0)) + 1;
    ctx.log(`lead run ${String(run.id).slice(0, 8)}: run 2 could not be started (try ${tries} of ${START_TRIES}): ${msg}`);
    if (tries >= START_TRIES) {
      const reason = `${head} Run 2 could not be started after ${tries} tries: ${msg}`;
      await endPullPeople(pool, run, step, { status: "needs_person", code: "start_failed", reason });
      await raiseIssue(pool, run, { step: step.step, code: "start_failed", owner: "our_team", severity: "blocking", message: reason });
      return null;
    }
    await withPeopleStep(pool, step.id, async (c, s, L2) => {
      if (s.status !== "running" || L2.phase !== "gate") return;
      await c.query(PEOPLE_SET_SQL(`, last_error = $3`), [s.id, JSON.stringify({ ...L2, gate: { ...(L2.gate ?? {}), tries } }), msg]);
    });
    return null;
  }
  if (out.started) await clearIssues(pool, run, step.step, RUN2_RETRY_CODES);
  if (out.gone || out.started) return null;
  const { code, reason } = out.refusal;
  if (Object.hasOwn(RUN2_RETRY, code)) return run2Waits(pool, run, step, { code, reason, head, statusNo2, until });
  // The start's own refusal words, less their "so nothing was started" (the step says run 2 was not started).
  const text = `${head} Run 2 was not started: ${sentence(String(reason).replace(/,? so nothing was started(?=[.:])/, ""))}`;
  await endPullPeople(pool, run, step, { status: statusNo2, code, reason: text });
  if (RUN2_TEAM.has(code)) {
    await raiseIssue(pool, run, { step: step.step, code, owner: "our_team", severity: "blocking", message: text, fix: REFUSALS[code]?.fix ?? "Deploy the latest enrichment worker." });
  }
  return null;
}

/**
 * Run 2's start refused by something that clears by itself (RUN2_RETRY): run 2 stays in its wait, tried again in
 * RUN2_RETRY_EVERY_S (gateStep reads and asks nothing before then), with a needs-attention line saying who can clear
 * it (Clay's pause has its own), until RUN2_RETRY_GRACE_MS after the later of the first-pass wait's end (`until`) and
 * the first such refusal. Then the step ends with run 1's end and why run 2 was not started, the line kept: run 2
 * never waits without an end, so the pull closes, and the client's one open run with it.
 */
async function run2Waits(pool, run, step, { code, reason, head, statusNo2, until }) {
  const L = pullLinks(step);
  const now = Date.now();
  const first = Date.parse(L.gate?.retry?.since ?? "") || now;
  const deadline = Math.max(Number(until) || now, first) + RUN2_RETRY_GRACE_MS;
  // The start's own refusal words, less "so nothing was started" and a "Try again" meant for a click (the step says when).
  const words = sentence(String(reason).replace(/,? so nothing was started(?=[.:])/, "").replace(/\s*Try again[^.]*\.\s*$/, ""));
  const line = RUN2_RETRY[code] ?? null;
  if (now >= deadline) {
    const text = `${head} Run 2 was not started: ${words} It was tried again from ${utcAt(first)} to ${utcAt(now)}, and it did not clear.`;
    await endPullPeople(pool, run, step, { status: statusNo2, code, reason: text });
    if (line) await raiseIssue(pool, run, { step: step.step, code, owner: line.owner, severity: "partial", message: text, fix: line.fix });
    return null;
  }
  const text = `Run 2 waits: ${words} It is tried again every ${fmt(RUN2_RETRY_EVERY_S / 60)} minutes until ${utcAt(deadline)}; if it has not cleared by then, run 2 is not started.`;
  await withPeopleStep(pool, step.id, async (c, s, L2) => {
    if (s.status !== "running" || L2.phase !== "gate") return;
    const tries = Math.max(0, Math.floor(Number(L2.gate?.retry?.tries) || 0)) + 1;
    const retry = { code, since: new Date(first).toISOString(), tries, next_at: new Date(now + RUN2_RETRY_EVERY_S * 1000).toISOString(), until: new Date(deadline).toISOString() };
    const links = { ...L2, gate: { ...(L2.gate ?? {}), retry } };
    await c.query(PEOPLE_SET_SQL(`, reason_code = $3, reason = $4, log = $5::jsonb`), [s.id, JSON.stringify(links), code, text, logWith(s.log, text)]);
  });
  if (line) await raiseIssue(pool, run, { step: step.step, code, owner: line.owner, severity: line.severity, message: `Run 2 waits: ${words}`, fix: line.fix, autoRetry: true });
  return null;
}

/**
 * Clay results a pull's Clay stage left unused (its pulls' size less what they read or may have used), passed on to
 * the next Clay stage still to start: run 1, else run 2 (never to a stage skipped at the click). In the caller's
 * transaction, the people step locked after the step that ended (the order cancel takes them in).
 */
async function passClayOn(c, run, from) {
  const ids = uuids(from.engine_ids);
  if (!ids.length) return;
  const { rows: [u] } = await c.query(
    `SELECT coalesce(sum(greatest(0, size_requested - fetched - lost_results)), 0)::int AS n FROM clay_runs WHERE id = ANY($1::uuid[])`,
    [ids]
  );
  const n = Number(u?.n ?? 0);
  if (!n) return;
  const { rows: [p] } = await c.query(`SELECT * FROM client_run_steps WHERE run_id = $1 AND step = 'people_linkedin' FOR UPDATE`, [run.id]);
  if (!p || ENDED.has(p.status)) return;
  const L = pullLinks(p);
  const open = (/** @type {"run1" | "run2"} */ k) => !L[k].id && !L[k].skipped && L[k].size > 0;
  const to = L.phase === "run1" && open("run1") ? "run1" : open("run2") ? "run2" : null;
  if (!to) return;
  const links = { ...L, [to]: { ...L[to], passed: L[to].passed + n } };
  const text = `Took ${plural(n, "Clay result")} the ${stepRef(from.step)} left unused, for ${to === "run1" ? "run 1" : "run 2"}.`;
  await c.query(PEOPLE_SET_SQL(`, size_requested = coalesce(size_requested, 0) + $3, log = $4::jsonb`), [p.id, JSON.stringify(links), n, logWith(p.log, text)]);
}

/** A refusal code, as the step's next state: waiting (tried again), skipped, or needs a person (with who fixes it). */
const REFUSALS = Object.freeze({
  // Every engine.
  run_active: { status: "waiting", retryS: SHORT_WAIT_S },
  pull_active: { status: "waiting", retryS: SHORT_WAIT_S },
  worker_offline: { status: "waiting", retryS: SHORT_WAIT_S },
  changed: { status: "waiting", retryS: 60 },
  batch_budget: { status: "waiting" },
  no_price: { status: "waiting" },
  blocked: { status: "needs_person", owner: "you", fix: "Fix what the reason names (the client's places, rules or filters); the next run starts it." },
  not_client: { status: "needs_person", owner: "our_team" },
  // The AI Ark tab pull.
  no_people_filters: { status: "needs_person", owner: "you", fix: "Save the client's people filters on the AI Ark tab; the next run starts it.", link: "/leads/ai-ark" },
  worker_size_check: { status: "needs_person", owner: "our_team", fix: "Deploy the latest enrichment worker." },
  // The company pulls.
  pulls_off: { status: "skipped" },
  not_listed: { status: "skipped" },
  linkedin_off: { status: "skipped" },
  linkedin_not_listed: { status: "skipped" },
  worker_old: { status: "needs_person", owner: "our_team", fix: "Deploy the latest enrichment worker." },
  retired_v1: { status: "needs_person", owner: "our_team" },
  originals_missing: { status: "needs_person", owner: "our_team", fix: "Load the Clay originals (scripts/enrich-seed-originals.mjs)." },
  // The people runs.
  people_off: { status: "skipped" },
  people_not_listed: { status: "skipped" },
  no_tracks: { status: "needs_person", owner: "our_team" },
  no_companies: { status: "skipped" },
  budget: { status: "skipped" },
  no_budget: { status: "skipped" },
  // The Clay pulls (startClayPull, refusals.mjs): the switches skip; a worker that can't run them, or has no key, needs our
  // team (phase 1's rule); Clay paused or no room above its reserve waits (they clear by themselves or by an admin).
  clay_off: { status: "skipped" },
  clay_not_listed: { status: "skipped" },
  worker_clay: { status: "needs_person", owner: "our_team", fix: "Deploy the latest enrichment worker." },
  clay_key: {
    status: "needs_person",
    owner: "our_team",
    fix: "Set CLAY_API_KEY on the enrich-worker in the Railway dashboard (never with a command-line flag); the next run starts it.",
  },
  demo_off: { status: "needs_person", owner: "our_team", fix: "Demo Clay pulls need CLAY_DEMO=1 on the worker." },
  clay_paused: { status: "waiting" },
  clay_quota: { status: "waiting" },
});

/**
 * Starts a paid step's engine, in one transaction with the step's write (see
 * the note at the top). A refusal is rolled back to its savepoint and becomes
 * the step's next state; an unexpected error is tried again a few times, then
 * needs our team.
 */
async function startEngine(pool, run, step, ctx, budget) {
  const link = { id: String(run.id), step: step.step };
  let out;
  try {
    out = await tx(pool, async (c) => {
      const { rows: [s] } = await c.query(`SELECT * FROM client_run_steps WHERE id = $1 FOR UPDATE`, [step.id]);
      const { rows: [r] } = await c.query(`SELECT * FROM client_runs WHERE id = $1 FOR UPDATE`, [run.id]);
      // A second look, or a retry after a crash, never starts the same step twice.
      if (!s || !["pending", "waiting"].includes(s.status) || !r || !OPEN_STATUSES.includes(r.status)) return { gone: true };
      // The batch day's credits: every live run of this batch, each step's worst case held, under one lock. A Clay step
      // holds no AI Ark credits, so it takes nothing of the batch's (its gate checked the price already). A pull counts
      // toward no batch (cycle_date NULL) and holds no budget: its AI Ark search's hold is its own brake.
      if (!isClayStep(s.step) && !isPullRun(r)) {
        await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [BUDGET_LOCK]);
        const money = clientRunBudget(ctx.batches, ctx.runs);
        if (!money.ok) return { refusal: { code: "no_price", reason: money.reason } };
        const { rows: [b] } = await c.query(
          `SELECT coalesce(sum(used_credits + held_credits), 0)::float8 AS n FROM client_runs
            WHERE mode = 'live' AND cycle_date = (SELECT cycle_date FROM client_runs WHERE id = $1)`,
          [run.id]
        );
        if (Number(b.n) + budget > money.batchCredits) {
          return {
            refusal: {
              code: "batch_budget",
              reason: `The batch's credits are used up or held (${fmt(b.n)} of ${fmt(money.batchCredits)}, the new-lead batches' most a batch), and this step may spend up to ${fmt(budget)}. It waits for room.`,
            },
          };
        }
      }
      await c.query("SAVEPOINT client_run_engine");
      let started;
      try {
        started = await engineStart(c, r, s, ctx, budget, link);
      } catch (e) {
        if (!(e instanceof PeopleRunRefused) && !["RetiredV1Table", "OriginalsMissing"].includes(e?.name)) throw e;
        await c.query("ROLLBACK TO SAVEPOINT client_run_engine");
        const code = e instanceof PeopleRunRefused ? e.code ?? "refused" : e.name === "RetiredV1Table" ? "retired_v1" : "originals_missing";
        return { refusal: { code, reason: e.message } };
      }
      if (started.refusal) {
        await c.query("ROLLBACK TO SAVEPOINT client_run_engine");
        return { refusal: started.refusal };
      }
      if (!(started.hold <= budget)) throw new Error(`the engine's brake (${started.hold} credits) is over the step's budget (${budget})`);
      const text = started.text;
      // A pull's people step keeps its two pulls in links.pull, and its size is both runs' (run 1 started, run 2 to come).
      await c.query(
        `UPDATE client_run_steps
            SET status = 'running', engine = $2, engine_ids = engine_ids || $3::jsonb, size_requested = $4, credits_held = $5, plan = $6::jsonb,
                started_at = coalesce(started_at, now()), attempts = attempts + 1, reason_code = NULL, reason = $7, next_try_at = NULL,
                last_error = NULL, log = $8::jsonb, links = CASE WHEN $9::jsonb IS NULL THEN links ELSE jsonb_set(links, '{pull}', $9::jsonb) END
          WHERE id = $1`,
        [s.id, started.engine, JSON.stringify([started.id]), started.stepSize ?? started.size, started.hold, JSON.stringify(started.plan ?? {}), text, logWith(s.log, text),
          started.pullLinks ? JSON.stringify(started.pullLinks) : null]
      );
      await c.query(
        `UPDATE client_runs SET held_credits = held_credits + $2, status = 'running', started_at = coalesce(started_at, now()) WHERE id = $1`,
        [run.id, started.hold]
      );
      return { started };
    });
  } catch (e) {
    const tries = Number(step.attempts ?? 0) + 1;
    const msg = String(e?.message ?? e).slice(0, 300);
    ctx.log(`lead run ${String(run.id).slice(0, 8)}: step ${step.step} could not be started (try ${tries} of ${START_TRIES}): ${msg}`);
    if (tries >= START_TRIES) {
      return endUnstarted(pool, run, step, {
        status: "needs_person",
        code: "start_failed",
        reason: `It could not be started after ${tries} tries: ${msg}`,
        issue: { owner: "our_team" },
      });
    }
    await pool.query(
      `UPDATE client_run_steps SET status = 'waiting', attempts = attempts + 1, last_error = $2, reason_code = 'start_error',
              reason = 'Starting it failed; it is tried again in a few minutes.', next_try_at = now() + make_interval(secs => $3)
        WHERE id = $1 AND status IN ('pending', 'waiting')`,
      [step.id, msg, SHORT_WAIT_S]
    );
    return null;
  }
  if (out.gone || out.started) return out;
  const { code, reason } = out.refusal;
  if (isPullRun(run) && (await pullRefused(pool, run, step, { code, reason }))) return null;
  const map = REFUSALS[code] ?? { status: "needs_person", owner: "our_team" };
  if (map.status === "waiting") {
    return stepWaiting(pool, run, step, { code, reason, retryS: map.retryS ?? ctx.recheckS ?? ctx.runs.second_chance.recheck_minutes * 60 });
  }
  return endUnstarted(pool, run, step, {
    status: map.status,
    code,
    reason: map.status === "skipped" && !/^Skipped/.test(reason) ? `Skipped: ${reason}` : reason,
    issue: map.status === "needs_person" ? { owner: map.owner ?? "our_team", fix: map.fix ?? null, fixLink: map.link ?? null } : null,
  });
}

/**
 * Sizes a paid step inside its budget and starts its engine on `c` (the
 * caller's transaction). Answers { engine, id, size, hold, plan, text } or
 * { refusal: { code, reason } }; a people run's refusal is thrown
 * (PeopleRunRefused), as createPeopleRun throws it.
 */
async function engineStart(c, run, step, ctx, budget, link) {
  const tag = run.client_tag;
  const createdBy = run.requested_by ?? null;
  const p = await engineInputs(c, run, step, ctx, budget);
  if (p.refusal) return p;
  switch (step.step) {
    case "people_aiark": {
      const res = await startRun(c, {
        tag, mode: ctx.engineMode, strategy: "single", size: p.size, versions: null, createdBy, geo: ctx.geo,
        workerOnline: async () => true, workerChecksSize: async () => true, clientRun: link,
      });
      if (!("run" in res)) return { refusal: { code: res.code, reason: res.error } };
      const hold = brakeFor(res.run.size_requested, res.run.requests.length);
      return {
        engine: "aiark_runs", id: res.run.id, size: res.run.size_requested, hold, plan: p.plan,
        text: `Started an AI Ark pull of ${plural(res.run.size_requested, "person", "people")}, one at a time with the database checked before each buy (pull ${String(res.run.id).slice(0, 8)}; at most ${fmt(hold)} credits).`,
      };
    }
    case "companies_aiark": {
      const res = await startCompanyPull(c, {
        tag, mode: ctx.engineMode, size: p.size, source: "ai_ark", versions: null, createdBy, clientRun: link, geo: ctx.geo,
        worker: async () => ({ online: true, capabilities: ctx.capabilities }),
      });
      if (!("run" in res)) return { refusal: { code: res.code, reason: res.error } };
      const total = Number(res.run.progress?.series?.total ?? res.run.size_requested);
      const hold = companyChainBrake(total, res.run.requests.length, res.partSize);
      return {
        engine: "aiark_company_runs", id: res.run.id, size: total, hold, plan: p.plan,
        text: `Started the ${stepRef(step.step)}: a company pull of up to ${plural(total, "company", "companies")}${total > res.partSize ? ` in parts of ${fmt(res.partSize)}` : ""} (pull ${String(res.run.id).slice(0, 8)}; at most ${fmt(hold)} credits).`,
      };
    }
    case "people_linkedin":
    case "companies_linkedin": {
      // Clay's own search, started as the Clay tab starts it (every check of a manager's Start, no version: the worker reads
      // the current lists), kept on the run (filters.client_run), so every row it writes carries the run's id.
      const kind = CLAY_STEPS[step.step];
      const res = await startClayPull(c, {
        tag, kind, mode: ctx.engineMode, size: p.size, version: null, createdBy, clientRun: link, geo: await ctx.geo(),
        worker: async () => ({ online: true, capabilities: ctx.capabilities, clay: await ctx.clayInfo() }),
      });
      if (!("run" in res)) return { refusal: { code: res.code, reason: res.error } };
      const queries = Array.isArray(res.run.queries) ? res.run.queries.length : 0;
      const n = Number(res.run.size_requested);
      if (isPullRun(run) && step.step === "people_linkedin") {
        // A pull's run 1: its pull kept in links.pull; the step's size is run 1's and run 2's to come.
        const L = pullLinks(step);
        return {
          engine: CLAY_ENGINE, id: res.run.id, size: n, stepSize: n + L.run2.size + L.run2.passed, hold: 0, plan: p.plan,
          pullLinks: { ...L, phase: "run1", run1: { ...L.run1, id: String(res.run.id), started: n } },
          text: `Started run 1 of the ${stepRef(step.step)}: a Clay pull of up to ${plural(n, "result")} from ${plural(queries, "query", "queries")} (pull ${String(res.run.id).slice(0, 8)}): people in the client's places, by title. Run 2 follows once run 1 has ended and the new companies have had their first pass. It uses Clay's search results, no AI Ark credits.`,
        };
      }
      return {
        engine: CLAY_ENGINE, id: res.run.id, size: n, hold: 0, plan: p.plan,
        text: `Started the ${stepRef(step.step)}: a Clay pull of up to ${plural(n, "result")} from ${plural(queries, "query", "queries")} (pull ${String(res.run.id).slice(0, 8)}). It uses Clay's search results, no AI Ark credits.`,
      };
    }
    case "decision_makers": {
      const res = await createPeopleRun(c, {
        tag, mode: ctx.engineMode, source: "ai_ark", createdBy, settings: ctx.pipeline, clientRun: link, budgetCredits: budget, buyWithoutClick: true,
        onlyRunCompanies: true, onePerCompany: true,
      });
      const hold = peopleSpendCeiling(res);
      return {
        engine: "aiark_people_runs", id: res.id, size: Number(res.max_people), hold, plan: { ...p.plan, companies: Number(res.companies), searches: Number(res.batches) },
        text: `Started looking for decision makers at ${plural(Number(res.companies), "company", "companies")} of this run, one person a company (facility or office manager, then operations, then CEO or owner), at most ${plural(Number(res.max_people), "person", "people")} (people run ${String(res.id).slice(0, 8)}; at most ${fmt(hold)} credits).`,
      };
    }
    default:
      throw new Error(`${step.step} has no engine`);
  }
}

/**
 * What a paid step would ask, read on `c` and never written: its searches,
 * the size its budget pays for and the most it could spend, or why it can't
 * start. The live start and the preview share it.
 */
async function engineInputs(c, run, step, ctx, budget) {
  if (isPullRun(run)) return pullEngineInputs(c, run, step, ctx);
  const tag = run.client_tag;
  const client = await clientInfo(c, tag);
  if (!client) return { refusal: { code: "not_client", reason: `${tag} is not a client` } };
  const type = client.client_type ?? null;
  const geo = await ctx.geo();
  const known = Number.isFinite(budget) && budget > 0;
  switch (step.step) {
    case "people_aiark": {
      // The one list order (P3), read as startRun reads it: a save, else its Clay people lists while it is on the
      // "Clay lists in AI Ark searches" switch, else the standard lists. So the plan is sized on the pull's own lists.
      const people = peopleFor(await savedPeople(c, tag), type, { clay: await aiArkClayLists(c, tag, "people") });
      const p = planFor(await targetingOf(c, tag), people.value, geo, type, await competitorsOf(c, type));
      const blocked = [...p.blockers, ...p.pullBlockers];
      if (blocked.length) return { refusal: { code: people.from === "none" && p.pullBlockers.length ? "no_people_filters" : "blocked", reason: blocked.join(" ") } };
      const searches = Math.max(1, p.requests.length);
      const size = known ? aiarkPullSize(budget, searches) : null;
      if (known && size < 1) return { refusal: { code: "no_budget", reason: `Its share of the budget (${fmt(budget)} credits) is too small for an AI Ark pull of ${plural(searches, "search", "searches")}.` } };
      return { size, plan: { searches, size, most_credits: size == null ? null : brakeFor(size, searches), filters_from: people.from, notes: p.notes } };
    }
    case "companies_aiark": {
      const partSize = companyPartSize(ctx.pipeline.company_pipeline.max_pull_size);
      // The one list order (P3), read as startCompanyPull reads it: a save, else its company Clay lists while it is on
      // the switch, else the standard lists.
      const filters = companyPullFilters(await savedPeople(c, tag), type, { clay: await aiArkClayLists(c, tag, "companies") });
      const p = companyPullPlan(await targetingOf(c, tag), filters.value, geo, type, await competitorsOf(c, type));
      const blocked = [...p.blockers, ...p.pullBlockers];
      if (blocked.length) return { refusal: { code: "blocked", reason: blocked.join(" ") } };
      const searches = Math.max(1, p.requests.length);
      const size = known ? companyPullSize(budget, searches, partSize) : null;
      if (known && size < 1) return { refusal: { code: "no_budget", reason: `Its share of the budget (${fmt(budget)} credits) is too small for a company pull of ${plural(searches, "search", "searches")}.` } };
      return {
        size,
        plan: {
          searches, size, part_size: partSize, most_credits: size == null ? null : companyChainBrake(size, searches, partSize), notes: p.notes,
          // The "don't pay twice" ledger (P2) is not built yet: a preview can't say which companies it would skip.
          ledger_skips: null,
        },
      };
    }
    case "people_linkedin":
    case "companies_linkedin": {
      // Clay's own search, planned as the Clay tab plans it (start.mjs clayPlan: the client's Clay lists, else the standard
      // lists, never the AI Ark tab's saved filters; its places and keywords from the one resolver). Its size is the Clay
      // setting's run_sizes for the kind, cut to the room above Clay's reserve when the allowance is known; no AI Ark
      // credits, so the budget plays no part.
      const kind = CLAY_STEPS[step.step];
      const cs = ctx.pipeline.clay_search;
      const { plan } = await clayPlan(c, { tag, kind, settings: ctx.pipeline, demo: ctx.engineMode === "demo", geo });
      const blocked = [...plan.blockers, ...(plan.queries.length ? [] : ["There is nothing to ask Clay."])];
      if (blocked.length) return { refusal: { code: "blocked", reason: blocked.join(" ") } };
      const state = await clayStateFor(c, ctx);
      const want = cs.run_sizes[kind];
      const size = state.room === null ? want : Math.min(want, state.room);
      if (size < 1) {
        return { refusal: { code: "clay_quota", reason: `${startRoom({ size: want, quota: state.quota, pct: cs.reserve_pct }).reason} Nothing is pulled from Clay until there is room.` } };
      }
      return {
        size,
        plan: {
          queries: plan.queries.length, size, clay_results: size, run_size: want, room: state.room, lists_from: plan.lists.from, notes: plan.notes,
          ...(kind === "people" ? { people_per_company: plan.perCompany } : {}),
        },
      };
    }
    case "decision_makers":
      return { plan: { one_per_company: true, most_credits: known ? budget : null } };
    default:
      return { plan: {} };
  }
}

/**
 * A pull's stage sized from the pull, read on `c` and never written (engineInputs' pull half): AI Ark's company
 * search at its share, with the most it could spend (its brake over its parts); a Clay stage at its share (run 1:
 * with what Clay's Find Companies left unused) cut to the room above the reserve, the room read in the pull's mode.
 * Refused: not a client, a share of 0, the plan's blockers, no room above the reserve.
 */
async function pullEngineInputs(c, run, step, ctx) {
  const tag = run.client_tag;
  const client = await clientInfo(c, tag);
  if (!client) return { refusal: { code: "not_client", reason: `${tag} is not a client` } };
  const type = client.client_type ?? null;
  const geo = await ctx.geo();
  switch (step.step) {
    case "companies_aiark": {
      const size = Math.max(0, Math.floor(Number(step.size_requested) || 0));
      if (size < 1) return { refusal: { code: "share_zero", reason: "Its share of the pull is 0." } };
      const partSize = companyPartSize(ctx.pipeline.company_pipeline.max_pull_size);
      const filters = companyPullFilters(await savedPeople(c, tag), type, { clay: await aiArkClayLists(c, tag, "companies") });
      const p = companyPullPlan(await targetingOf(c, tag), filters.value, geo, type, await competitorsOf(c, type));
      const blocked = [...p.blockers, ...p.pullBlockers];
      if (blocked.length) return { refusal: { code: "blocked", reason: blocked.join(" ") } };
      const searches = Math.max(1, p.requests.length);
      return { size, plan: { searches, size, share: size, part_size: partSize, most_credits: companyChainBrake(size, searches, partSize), notes: p.notes, ledger_skips: null } };
    }
    case "companies_linkedin":
    case "people_linkedin": {
      const kind = CLAY_STEPS[step.step];
      const L = kind === "people" ? pullLinks(step) : null;
      const want = L ? L.run1.size + L.run1.passed : Math.max(0, Math.floor(Number(step.size_requested) || 0));
      if (want < 1) return { refusal: { code: "share_zero", reason: "Its share of the pull is 0." } };
      const { plan } = await clayPlan(c, { tag, kind, settings: ctx.pipeline, demo: ctx.engineMode === "demo", geo });
      const blocked = [...plan.blockers, ...(plan.queries.length ? [] : ["There is nothing to ask Clay."])];
      if (blocked.length) return { refusal: { code: "blocked", reason: blocked.join(" ") } };
      const state = await clayStateFor(c, ctx);
      const size = state.room === null ? want : Math.min(want, state.room);
      if (size < 1) {
        return { refusal: { code: "clay_quota", reason: String(startRoom({ size: want, quota: state.quota, pct: ctx.pipeline.clay_search.reserve_pct }).reason) } };
      }
      return {
        size,
        plan: {
          queries: plan.queries.length, size, clay_results: size, share: want, room: state.room, lists_from: plan.lists.from, notes: plan.notes,
          ...(L ? { run: 1, passed: L.run1.passed, people_per_company: plan.perCompany } : {}),
        },
      };
    }
    default:
      return { plan: {} };
  }
}

// ── The push, Maps and general emails ───────────────────────────────────────

/** The push of the AI Ark people search's leads starts (as a watch) once that search has ended. */
async function startPush(pool, run, step, steps, ctx) {
  const pa = stepOf(steps, "people_aiark");
  if (pa && !ENDED.has(pa.status)) return null; // its lane: after the AI Ark people search
  if (!pa || !uuids(pa.engine_ids).length) {
    return endUnstarted(pool, run, step, { status: "skipped", code: "nothing_to_push", reason: "Skipped: the AI Ark people search didn't run, so there is nothing to push." });
  }
  const off = switchedOff(ctx.pipeline, "push", run.client_tag);
  if (off) return endUnstarted(pool, run, step, { status: "skipped", code: "switched_off", reason: off });
  const text = "Pushing the AI Ark people search's new leads into the client's campaigns as each add finishes and its leads are placed.";
  await pool.query(
    `UPDATE client_run_steps SET status = 'running', started_at = coalesce(started_at, now()), reason_code = NULL, reason = $2, next_try_at = NULL,
            engine = 'push_batches', log = $3::jsonb
      WHERE id = $1 AND status IN ('pending', 'waiting')`,
    [step.id, text, logWith(step.log, text)]
  );
  return null;
}

/** Maps can't be started from here yet: the step watches the deliveries during the run and asks a person to start the scrape. */
async function startMaps(pool, run, step, ctx) {
  if (!ctx.pipeline.flagOn("company_pipeline", run.client_tag)) {
    return endUnstarted(pool, run, step, {
      status: "skipped",
      code: "switched_off",
      reason: `Skipped: ${run.client_tag} is not on company pulls, so its Maps places wait, held.`,
    });
  }
  const text = "Not connected yet: start the scrape in the scraper app. Places that arrive during this run are counted here.";
  await pool.query(
    `UPDATE client_run_steps SET status = 'running', started_at = coalesce(started_at, now()), reason_code = 'not_connected', reason = $2,
            next_try_at = NULL, engine = 'enrich_sources', log = $3::jsonb
      WHERE id = $1 AND status IN ('pending', 'waiting')`,
    [step.id, text, logWith(step.log, text)]
  );
  await raiseIssue(pool, run, {
    step: "companies_maps", code: "maps_not_connected", owner: "you", severity: "info",
    message: `This run can't start a Google Maps scrape yet. Start ${run.client_tag}'s scrape in the scraper app if it needs new places; deliveries during the run are counted.`,
    fix: "Start the scrape in the scraper app.",
  });
  return null;
}

/**
 * General emails are watched while the run brings companies; skipped when no company source runs. A Clay people pull
 * brings companies too: the company row each new person gets, built from their job.
 */
async function startGeneralEmails(pool, run, step, steps) {
  const sources = ["companies_aiark", "companies_linkedin", "companies_maps", "people_linkedin"].map((k) => stepOf(steps, k));
  if (sources.every((s) => !s || s.status === "skipped")) {
    return endUnstarted(pool, run, step, { status: "skipped", code: "no_companies", reason: "Skipped: no company search runs in this run." });
  }
  if (!sources.some((s) => s && (s.status === "running" || s.status === "done" || s.status === "stopped"))) return null;
  const text = "Each company row looks for its general emails; the run counts them.";
  await pool.query(
    `UPDATE client_run_steps SET status = 'running', started_at = coalesce(started_at, now()), reason = $2, log = $3::jsonb WHERE id = $1 AND status = 'pending'`,
    [step.id, text, logWith(step.log, text)]
  );
  return null;
}

// ── Watching a running step ─────────────────────────────────────────────────

/** The engines of a paid step: going (null), or ended with a status, a reason and the credits they spent. */
async function engineEnd(pool, run, step) {
  const ids = uuids(step.engine_ids);
  let rows;
  if (step.engine === "aiark_company_runs") rows = await companyPartsOf(pool, run, step.step);
  else if (step.engine === "aiark_runs") {
    ({ rows } = await pool.query(
      `SELECT id, status, finished_at, credits_used::float8 AS credits_used, stop_reason, last_error FROM aiark_runs WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
      [ids]
    ));
  } else if (step.engine === "aiark_people_runs") {
    ({ rows } = await pool.query(
      `SELECT id, status, finished_at, credits_used::float8 AS credits_used, stop_reason, last_error FROM aiark_people_runs WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
      [ids]
    ));
  } else if (step.engine === CLAY_ENGINE) {
    // A Clay pull spends Clay search results, never AI Ark credits.
    ({ rows } = await pool.query(
      `SELECT id, status, finished_at, 0::float8 AS credits_used, stop_reason, last_error FROM clay_runs WHERE id = ANY($1::uuid[]) ORDER BY created_at`,
      [ids]
    ));
  } else return null;
  if (!rows.length) return { status: "error", reason: "Its engine run is gone.", used: 0 };
  const going = rows.some((x) => ["queued", "running", "looked"].includes(x.status) || (x.status === "cancelled" && !x.finished_at));
  if (going) return { going: true, looked: rows.some((x) => x.status === "looked") };
  const used = Math.round(rows.reduce((n, x) => n + Number(x.credits_used ?? 0), 0) * 100) / 100;
  const last = rows.at(-1);
  const pick = (status) => rows.find((x) => x.status === status);
  if (pick("error")) return { status: "error", reason: `It ended in an error: ${pick("error").last_error ?? "no details"}`, used, lastError: pick("error").last_error };
  if (pick("stopped")) return { status: "stopped", reason: `It stopped: ${pick("stopped").stop_reason ?? "no reason given"}`, used };
  if (pick("cancelled")) return { status: "cancelled", reason: "It was cancelled on its own tab.", used };
  return { status: "done", reason: last.stop_reason ? `Done: ${last.stop_reason}` : "Done.", used };
}

async function watchStep(pool, run, step, ctx, { off = null, checks = null } = {}) {
  if (step.step === "push") return watchPush(pool, run, step, ctx);
  if (WATCHED.has(step.step)) return null; // counted by the tally, ended when the run closes
  // A pull's people step holds two Clay pulls, one after the other, with run 2's wait between them.
  if (isPullRun(run) && step.step === "people_linkedin") return watchPullPeople(pool, run, step, ctx, { off, checks });
  const end = await engineEnd(pool, run, step);
  if (!end) return null;
  if (end.going) {
    if (end.looked) {
      await raiseIssue(pool, run, {
        step: step.step, code: "waiting_for_buy", owner: "you", severity: "blocking",
        message: "Its people run stopped at its look and waits for a Buy click on the Companies tab.", fixLink: "/leads/companies",
      });
    }
    return null;
  }
  await tx(pool, async (c) => {
    const { rows: [s] } = await c.query(`SELECT * FROM client_run_steps WHERE id = $1 FOR UPDATE`, [step.id]);
    if (!s || s.status !== "running") return;
    await c.query(
      `UPDATE client_run_steps SET status = $2, reason_code = $3, reason = $4, credits_used = $5, credits_held = 0, finished_at = now(),
              last_error = $6, log = $7::jsonb
        WHERE id = $1`,
      [s.id, end.status, `engine_${end.status}`, end.reason, end.used, end.lastError ?? null, logWith(s.log, end.reason)]
    );
    // A pull: the Clay results its Find Companies left unused pass on to run 1 (else run 2), unless a person cancelled it
    // (the people step locked before the run, as cancel takes them).
    if (isPullRun(run) && s.step === "companies_linkedin" && end.status !== "cancelled") await passClayOn(c, run, s);
    await c.query(`UPDATE client_runs SET held_credits = greatest(0, held_credits - $2), used_credits = used_credits + $3 WHERE id = $1`, [
      run.id,
      Number(s.credits_held ?? 0),
      end.used,
    ]);
    await passOn(c, run, s, Number(s.budget_credits ?? 0) - end.used);
  });
  if (end.status === "error") {
    await raiseIssue(pool, run, { step: step.step, code: "engine_error", owner: "our_team", severity: "partial", message: end.reason });
  } else if (end.status === "stopped" && step.engine === CLAY_ENGINE) {
    // A Clay pull stopped at the reserve (Clay's period results) is yours to weigh; lost answers or an expired search ours;
    // switches turned off, for information.
    const quota = /search results for this period/i.test(end.reason);
    const switches = /are off|is not on the/i.test(end.reason);
    await raiseIssue(pool, run, {
      step: step.step, code: "engine_stopped", owner: quota || switches ? "you" : "our_team", severity: quota ? "partial" : switches ? "info" : "partial", message: end.reason,
    });
  } else if (end.status === "stopped") {
    const money = /balance|credits|brake/i.test(end.reason);
    await raiseIssue(pool, run, { step: step.step, code: "engine_stopped", owner: /balance|ran out of credits/i.test(end.reason) ? "you" : "our_team", severity: money ? "partial" : "info", message: end.reason });
  }
  return null;
}

/**
 * The push step while it runs: asks the web app to push each add of the AI
 * Ark people search once it has finished (at most every PUSH_ASK_EVERY_MS),
 * lists the leads it held as needing attention, and ends once the search's
 * pulls have finished, everyone ready has been added and every add has been
 * handled. A demo pull's people are never added, so there is nothing to push.
 */
async function watchPush(pool, run, step, ctx) {
  const pa = (await pool.query(`SELECT * FROM client_run_steps WHERE run_id = $1 AND step = 'people_aiark'`, [run.id])).rows[0];
  const { rows: pulls } = await pool.query(
    `SELECT id, mode, status, finished_at, table_id FROM aiark_runs WHERE id = ANY($1::uuid[])`,
    [uuids(pa?.engine_ids)]
  );
  const live = pulls.filter((p) => p.mode === "live");
  if (!live.length) {
    return endRunning(pool, step, { status: "skipped", code: "nothing_to_push", reason: "Skipped: the AI Ark people search's pulls were demo pulls, whose made-up people are never added." });
  }
  const links = step.links?.push ?? {};
  const handled = new Set(uuids(links.rounds));
  const { rows: rounds } = await pool.query(
    `SELECT id::text AS id, completed_at IS NOT NULL AND status IN ('complete', 'error') AS finished FROM upload_batches WHERE aiark_run_id = ANY($1::uuid[])`,
    [live.map((p) => p.id)]
  );
  const waiting = rounds.filter((r) => r.finished && !handled.has(r.id));
  const askedAt = Date.parse(step.links?.push_asked_at ?? "") || 0;
  if (waiting.length && Date.now() - askedAt >= PUSH_ASK_EVERY_MS) {
    await pool.query(`UPDATE client_run_steps SET links = jsonb_set(coalesce(links, '{}'::jsonb), '{push_asked_at}', to_jsonb($2::text), true) WHERE id = $1`, [
      step.id,
      new Date().toISOString(),
    ]);
    if (!ctx.web) {
      await raiseIssue(pool, run, {
        step: "push", code: "push_refused", owner: "our_team", severity: "blocking",
        message: "The worker can't ask the web app to push (AIARK_AUTO_ADD_URL and AIARK_AUTO_ADD_KEY are not set on it), so the leads wait.",
      });
    } else {
      const a = await ctx.web.push(run.id);
      if (a.ok) await clearIssues(pool, run, "push", ["push_refused"]);
      else {
        await raiseIssue(pool, run, {
          step: "push", code: "push_refused", owner: a.status === 409 && /off for/.test(a.why ?? "") ? "you" : "our_team", severity: "blocking",
          message: `The push of the new leads wasn't made (${a.status ?? "no answer"}: ${a.why ?? "no reason given"}). The leads wait; it is asked again.`,
          autoRetry: true,
        });
      }
      ctx.log(`lead run ${String(run.id).slice(0, 8)}: push ${a.ok ? `${a.body?.pushed ?? 0} lead(s)${a.body?.batch ? ` in push batch ${a.body.batch}` : ""}${a.body?.held ? `, ${a.body.held} held` : ""}` : `not made, ${a.status ?? "no answer"}: ${a.why}`}`);
    }
  }
  const fresh = (await pool.query(`SELECT * FROM client_run_steps WHERE id = $1`, [step.id])).rows[0];
  const p = fresh?.links?.push ?? {};
  const held = Object.entries(p.held ?? {});
  if (held.length) {
    const n = held.reduce((t, [, x]) => t + Number(x || 0), 0);
    await raiseIssue(pool, run, {
      step: "push", code: "push_held", owner: "you", severity: "partial", count: n,
      message: `${plural(n, "new lead")} of this run ${n === 1 ? "was" : "were"} held back from the campaigns: ${held.map(([why, x]) => `${why} (${fmt(x)})`).join("; ")}.`,
      fix: "Push them from Leads, Export once the reason is fixed.",
      samples: [...new Set(Object.values(p.samples ?? {}).flat().map(String))].slice(0, 5),
    });
  }
  // Ended once the search's pulls have finished and their rows have been worked, nobody is waiting to be added
  // (a cancelled pull's people are added only with the button, so they are not waited for), and every add has
  // been handled.
  if (!pa || !ENDED.has(pa.status) || live.some((x) => !x.finished_at)) return null;
  const tables = live.map((x) => x.table_id).filter(Boolean);
  const { rows: [work] } = await pool.query(
    `SELECT count(*)::int AS n FROM enrich_rows WHERE table_id = ANY($1::uuid[]) AND run_status IN ('queued', 'running')`,
    [tables]
  );
  if (work.n) return null;
  let untried = 0;
  let adding = 0;
  for (const x of live) {
    if (!x.table_id) continue;
    const s = await addState(pool, x.table_id);
    if (x.status !== "cancelled") untried += Math.max(0, Number(s.ready) - Number(s.failed));
    adding += Number(s.adding);
  }
  const handledNow = new Set(uuids(p.rounds));
  const unhandled = rounds.filter((r) => !handledNow.has(r.id)).length;
  if (untried || adding || unhandled) return null;
  return endRunning(pool, fresh, {
    status: "done",
    code: null,
    reason: `Done: ${plural(Number(p.pushed ?? 0), "new lead")} handed to the push${Array.isArray(p.batches) && p.batches.length ? ` in ${plural(p.batches.length, "push batch", "push batches")}` : ""}.`,
  });
}

/** A running step that holds no engine credits (the push, Maps, general emails) ends. */
async function endRunning(pool, step, { status, code, reason }) {
  await pool.query(
    `UPDATE client_run_steps SET status = $2, reason_code = $3, reason = $4, finished_at = now(), log = $5::jsonb WHERE id = $1 AND status = 'running'`,
    [step.id, status, code, reason, logWith(step.log, reason)]
  );
}

// ── The run's status, numbers and close ─────────────────────────────────────

/** Plain words for an open run, its steps named by key (stepRef: the run pages show their labels). */
function openNote(status, steps) {
  const going = steps.filter((s) => s.status === "running").map((s) => stepRef(s.step));
  const waiting = steps.filter((s) => s.status === "waiting");
  if (status === "finishing") return `Finishing: the paid steps are done${going.length ? `; still going: ${going.join(", ")}` : ""}.`;
  if (status === "waiting" && waiting.length) return `Waiting: ${stepRef(waiting[0].step)}: ${waiting[0].reason ?? "waiting"}`;
  return `Running: ${going.length ? going.join(", ") : "starting its steps"}${waiting.length ? `; waiting: ${waiting.map((s) => stepRef(s.step)).join(", ")}` : ""}.`;
}

/**
 * Writes the run's status after a look: running, waiting (nothing going, a
 * step waiting), finishing (every paid step ended: its rows and push are
 * waited for, at most finishing_days), or closed. Counts it again when due.
 */
async function settleRun(pool, runId, ctx, { off = null } = {}) {
  // The times are compared by the database's clock, the one that wrote them.
  const { rows: [run] } = await pool.query(
    `SELECT *, (tallied_at IS NULL OR tallied_at <= now() - make_interval(secs => $2)
                OR EXISTS (SELECT 1 FROM client_run_steps s WHERE s.run_id = r.id AND s.finished_at > r.tallied_at)) AS tally_due,
            (paid_done_at IS NOT NULL AND paid_done_at <= now() - make_interval(days => $3)) AS time_up
       FROM client_runs r WHERE id = $1`,
    [runId, TALLY_EVERY_MS / 1000, ctx.runs.time_limits.finishing_days]
  );
  if (!run || !OPEN_STATUSES.includes(run.status)) return run ?? null;
  const steps = await readSteps(pool, runId);
  // Every step that starts an engine (the paid steps and the Clay steps) has ended.
  const paidDone = steps.filter((s) => ENGINE_STEPS.includes(s.step)).every((s) => ENDED.has(s.status));
  if (run.tally_due) await tallyRun(pool, runId, { run, steps });

  // A pull closes as soon as its engine steps have ended: no push, and no finishing wait for its rows (they carry on,
  // and the note says how many).
  if (paidDone && isPullRun(run)) {
    const { rows: [w] } = await pool.query(
      `SELECT count(*)::int AS n FROM enrich_rows WHERE client_run_id = $1 AND run_status IN ('queued', 'running', 'held')`,
      [runId]
    );
    return closeRun(pool, run, ctx, { off, timeUp: w.n > 0, inWork: w.n });
  }
  if (paidDone) {
    const push = stepOf(steps, "push");
    const pushDone = !push || ENDED.has(push.status);
    // Its rows still to be worked: queued or running, and a Clay people pull's held People rows, which the people
    // release queues while the client is on people runs.
    const { rows: [w] } = await pool.query(
      `SELECT count(*)::int AS n FROM enrich_rows WHERE client_run_id = $1 AND run_status IN ('queued', 'running', 'held')`,
      [runId]
    );
    if ((pushDone && !w.n) || run.time_up) return closeRun(pool, run, ctx, { off, timeUp: !(pushDone && !w.n), inWork: w.n });
    await pool.query(
      `UPDATE client_runs SET status = 'finishing', paid_done_at = coalesce(paid_done_at, now()), note = $2, next_check_at = now() + interval '1 minute'
        WHERE id = $1 AND status = ANY($3::text[])`,
      [runId, openNote("finishing", steps), [...OPEN_STATUSES]]
    );
    return readRun(pool, runId);
  }
  const going = steps.some((s) => s.status === "running" && !WATCHED.has(s.step));
  const waiting = steps.filter((s) => s.status === "waiting");
  const status = going || !waiting.length ? "running" : "waiting";
  // Waiting only: looked at again when the first wait is over, never sooner than a minute. A run cancelled
  // while this look was under way (POST /api/client-runs/cancel) stays closed: only an open run is written.
  await pool.query(
    `UPDATE client_runs SET status = $2, note = $3, last_error = NULL, started_at = coalesce(started_at, now()),
            next_check_at = greatest(now() + interval '1 minute',
                                     CASE WHEN $4 THEN coalesce((SELECT min(next_try_at) FROM client_run_steps WHERE run_id = $1 AND status = 'waiting'), now()) ELSE now() END)
      WHERE id = $1 AND status = ANY($5::text[])`,
    [runId, status, openNote(status, steps), status === "waiting", [...OPEN_STATUSES]]
  );
  return readRun(pool, runId);
}

/** Closes a run: the watched steps end with their counts, its numbers freeze, and the note says how it went. */
async function closeRun(pool, run, ctx, { off = null, timeUp = false, inWork = 0 } = {}) {
  const steps = await readSteps(pool, run.id);
  for (const s of steps.filter((x) => x.status === "running")) {
    if (s.step === "push") {
      await endRunning(pool, s, { status: "stopped", code: "time_limit", reason: `Stopped: the run's ${ctx.runs.time_limits.finishing_days} days to finish ran out; leads added after this are not pushed by the run.` });
    } else if (s.step === "companies_maps") {
      await endRunning(pool, s, { status: "done", code: null, reason: "Done: the deliveries that arrived during the run are counted; later ones are still worked." });
    } else if (s.step === "general_emails") {
      await endRunning(pool, s, { status: "done", code: null, reason: "Done: the general emails found while the run was open are counted." });
    }
  }
  for (const s of steps.filter((x) => x.status === "pending" || x.status === "waiting")) {
    await endUnstarted(pool, run, s, { status: "skipped", code: "run_closed", reason: "Skipped: the run closed before this step could start." });
  }
  const totals = await tallyRun(pool, run.id);
  const { rows: issues } = await pool.query(
    `SELECT owner, count(*)::int AS n FROM client_run_issues WHERE run_id = $1 AND state IN ('open', 'retrying') AND severity <> 'info' GROUP BY owner`,
    [run.id]
  );
  const yours = issues.find((i) => i.owner === "you")?.n ?? 0;
  const ours = issues.filter((i) => i.owner !== "you").reduce((n, i) => n + i.n, 0);
  const status = off ? "stopped" : "done";
  const parts = [];
  if (yours) parts.push(`${plural(yours, "thing")} ${yours === 1 ? "needs" : "need"} you`);
  if (ours) parts.push(`${plural(ours, "thing")} with our team`);
  if (timeUp && inWork) parts.push(`${plural(inWork, "row")} still in work carry on in the background`);
  const head = off
    ? `Stopped: ${off.code === "runs_off" ? "lead runs were switched off" : isPullRun(run) ? "pulls were switched off" : "its trigger was switched off"}`
    : "Done";
  // Clay's search results, when a Clay step pulled any: they count against the Clay workspace's period, not AI Ark's credits.
  const clay = Number(totals.clay_results ?? 0) > 0 ? ` ${plural(totals.clay_results, "Clay search result")} used.` : "";
  const note = `${head}${parts.length ? `: ${parts.join("; ")}` : ""}.${clay} ${fmt(totals.credits ?? 0)} AI Ark credits spent.`;
  await pool.query(
    `UPDATE client_runs SET status = $2, note = $3, finished_at = coalesce(finished_at, now()), paid_done_at = coalesce(paid_done_at, now()),
            held_credits = 0, next_check_at = now() WHERE id = $1 AND status = ANY($4::text[])`,
    [run.id, status, note, [...OPEN_STATUSES]]
  );
  ctx.log(`lead run ${String(run.id).slice(0, 8)} (${run.client_tag}): ${note}`);
  return readRun(pool, run.id);
}

// ── Preview ─────────────────────────────────────────────────────────────────

/**
 * A preview: every step planned (what would be asked, the sizes its share of
 * the budget pays for, the most credits it could spend, or why it would not
 * start), the run-level checks recorded, nothing started; the run closes.
 */
async function previewRun(pool, run, ctx, checks) {
  const steps = await readSteps(pool, run.id);
  // The run-level checks a live run makes before its steps start: Clay's only when a Clay step is on in this run.
  const clayOn = steps.some((s) => isClayStep(s.step) && s.status !== "skipped");
  const gate = {};
  for (const name of CHECK_NAMES.filter((n) => n !== "clay" || clayOn)) {
    const why = await checks[name]().catch((e) => ({ code: "check_failed", reason: String(e?.message ?? e).slice(0, 300) }));
    gate[name] = why ? { ok: false, code: why.code, reason: why.reason } : { ok: true };
  }
  // A step waits for the first check of its own gate that fails (an AI Ark step for AI Ark's balance, a Clay step for Clay).
  const blockingOf = (step) => gateOf(step).map(([name]) => gate[name]).find((g) => g && !g.ok) ?? null;
  let firstBlock = null;
  const budgetKnown = run.budget?.ok === true;
  let wouldStart = 0;
  for (const s of steps) {
    let plan;
    if (s.status === "skipped") plan = { would: "skip", reason: s.reason };
    else if (ENGINE_STEPS.includes(s.step) || s.step === "push" || s.step === "companies_maps") {
      const off = switchedOff(ctx.pipeline, s.step, run.client_tag);
      if (off) plan = { would: "skip", reason: off };
      else if (s.step === "push") plan = { would: "start", reason: "After the AI Ark people search: its new leads go into the client's campaigns as each add finishes." };
      else if (s.step === "companies_maps") plan = { would: "watch", reason: "Not connected yet: start the scrape in the scraper app. Deliveries during the run are counted." };
      else {
        const clay = isClayStep(s.step);
        const budget = budgetKnown ? Math.floor(Number(s.budget_credits ?? 0)) : NaN;
        const p = await tx(pool, async (c) => {
          await c.query("SET TRANSACTION READ ONLY");
          return engineInputs(c, run, s, ctx, budget);
        }).catch((e) => ({ refusal: { code: "plan_failed", reason: String(e?.message ?? e).slice(0, 300) } }));
        if (p.refusal) {
          const map = REFUSALS[p.refusal.code] ?? { status: "needs_person" };
          plan = { would: map.status === "skipped" ? "skip" : map.status === "waiting" ? "wait" : "needs_person", code: p.refusal.code, reason: p.refusal.reason };
        } else {
          const blocking = blockingOf(s.step);
          if (blocking && !firstBlock) firstBlock = blocking;
          plan = {
            would: blocking ? "wait" : "start",
            ...(blocking ? { reason: blocking.reason } : {}),
            ...(s.step === "decision_makers" ? { after: "the AI Ark company search and its first pass", order: "facility or office manager, then operations, then CEO or owner" } : {}),
            // A Clay step's size is the Clay setting's, not a share of the budget: it needs no price per credit.
            ...(clay ? {} : { budget: budgetKnown ? Math.floor(Number(s.budget_credits ?? 0)) : null }),
            ...(budgetKnown || clay ? {} : { sizes: "Sizes need AI Ark's price per credit (New-lead batches, on the settings sheet)." }),
            ...p.plan,
          };
        }
      }
    } else plan = { would: "watch", reason: "Each company row looks for its general emails; the run counts them." };
    if (plan.would === "start") wouldStart++;
    const reason = s.status === "skipped" ? s.reason : "Preview only: planned, nothing started.";
    await pool.query(
      `UPDATE client_run_steps SET plan = $2::jsonb, status = 'skipped', reason_code = coalesce(reason_code, 'preview'), reason = $3, finished_at = coalesce(finished_at, now()),
              log = $4::jsonb WHERE id = $1`,
      [s.id, JSON.stringify(plan), reason, logWith(s.log, s.status === "skipped" ? null : "Planned for the preview.")]
    );
  }
  const note = `Preview: nothing was started. ${plural(wouldStart, "step")} would start${firstBlock ? `, once this clears: ${firstBlock.reason}` : ""}.`;
  await pool.query(
    `UPDATE client_runs SET status = 'done', note = $2, totals = coalesce(totals, '{}'::jsonb) || jsonb_build_object('preview', $3::jsonb),
            started_at = coalesce(started_at, now()), finished_at = now(), tallied_at = now() WHERE id = $1 AND status = ANY($4::text[])`,
    [run.id, note, JSON.stringify({ checks: gate, budget: run.budget ?? null }), [...OPEN_STATUSES]]
  );
  ctx.log(`lead run ${String(run.id).slice(0, 8)} (${run.client_tag}): ${note}`);
  return readRun(pool, run.id);
}
