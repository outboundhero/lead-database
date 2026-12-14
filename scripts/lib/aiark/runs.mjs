// AI Ark runs: one aiark_runs row per pull, worked a slice at a time by the
// enrichment worker (scripts/enrich-worker.mjs) and written into the run's
// own Clay-tab table, where the worker's row loop then works out each
// person's outcome.
//
// Two ways to pull (aiark_runs.strategy):
//   single — page People Preview (1 credit a page of 100), skip anyone already
//            bought, then Export Single each new person (1 credit only when a
//            valid email is found). No webhook needed.
//   export — one Export People with Email job per location group (0.5 credits
//            a person + 0.5 per email). AI Ark requires a public HTTPS webhook
//            (AIARK_WEBHOOK_URL); results are read by polling, the webhook body
//            is never used.
//
// Paying twice for a person: everyone bought (or checked and found without an
// email) is kept in aiark_people the moment the call returns, and each run asks
// AI Ark to leave out the most recent 100,000 of them (AI Ark Lists: 10 lists
// of 10,000 a request, 50 lists a day, 24 hours each). Past those limits a
// single run pays for Preview pages of people it then skips, and an export run
// stops rather than post without its lists. Anyone a job still brings back is
// paid for again and written as "Bought before". An export job's people reach
// aiark_people only when the job is read, so while one is out no other run of
// its mode buys anyone: neither another job's lists nor a single run's check
// could leave them out yet.
//
// Crash and cancel: a slice holds the run with a claim token and a 10-minute
// lease. Cursor writes are fenced on the token; a person already paid for is
// written whoever holds the run. The cursor (progress) is saved after each
// page, so a crash repeats at most one page — and the registry keeps that page
// from buying anyone again. Cancelling sets status 'cancelled', which means no
// new paid calls: a single run stops at its next write, and an export job AI
// Ark has taken is still read to the end, because it is paid for. Credits are
// recorded either way.
//
// A job AI Ark has taken is never dropped over an error: the run backs off and
// tries again until AI Ark has had time to deliver or refund it.
//
// Excluded keywords: a run that keeps them (filters.keywords, a cleaning
// client's pull: the standard keywords, the built-in competitors list and the
// client's own, start-run.mjs) asks AI Ark to leave out those its request can
// hold. A single run checks every one of them, as whole words, on what each
// Preview person's company shows (name, industry, description) before buying
// the person's email, and skips a match (progress.keyword_skipped counts them;
// the person stays unbought). An export job's people are paid for when it
// returns them; the Outcome (client_exclusions) checks the same keywords on
// every row of either strategy.
//
// People the Companies tab's people runs bought (people-runs.mjs) are in the
// same registry, with people_run_id set and no run_id. The tab treats them as
// it would without the pipeline (D43): its exclusion lists leave them out, a
// single run copies such a person free with the registry's email and record,
// an export run pays for them as for anyone it returns, and either way the
// registry row then belongs to the tab run (run_id), as if it had bought them.
//
// Every match, in parts: one run holds at most 10,000 people (one export job,
// PART_MAX), so an export pull of more (start-run.mjs) is a chain of parts,
// each an ordinary run tied to the others by progress.series = { id, part,
// total, before }. Each part is finished, added and handed to the email
// finders as any run is. When a part has bought its whole size and the series
// wants more, the finish that ends it queues the next part in the same
// transaction: the same searches from the location group it reached. Its
// first job starts from the freshest set of exclusion lists any run holds (the
// part before's), so it only pays a list for the people just bought. A
// cancel, a stop, an error, "No more matches" or another
// pull of the client ends the chain; when the last part bought its whole size,
// its stop_reason says why there is no next one.
//
// An export job's page is written with one statement for up to 100 people
// (writePage), with what a person's write guarantees; a value Postgres refuses
// sends that page through writePerson one person at a time. A single run
// still writes each person as it is bought.

import { randomUUID } from "node:crypto";
import {
  AiArkError, clip, createAiArk, EXPORT_MAX, LIST_MAX, LISTS_PER_DAY, LISTS_PER_REQUEST, PAGE_MAX, SEARCH_CAP, personInputs, sizeCheck,
} from "./client.mjs";
import { createDemoTransport, DEMO_TOKEN } from "./demo.mjs";
import { planLists } from "./list-set.mjs";
import { PERSON_SEARCH_KEYS, RUN_COLUMNS, RUN_INPUT_KEYS } from "./columns.mjs";
import { keywordsOfRun, sizeBandsOfRun } from "./filters.mjs";
import { CLIENT_ACTIONS, companyKeywordHit } from "../enrich/client-checks.mjs";
import { isTopupRunFilters } from "../overlap-topup.mjs";
import { clientRunIdOf } from "../client-runs/link.mjs";
import { NEW_LEAD_SETTING_KEY, newLeadBatchesFrom } from "../new-leads/settings.mjs";

export const LEASE_MIN = 10;
const MAX_ATTEMPTS = 6;
const BACKOFF_MAX_MS = 15 * 60_000;
export const LIST_BUDGET = LISTS_PER_DAY - 5; // a few spare for anyone using the key by hand
export const LIST_REFRESH_MS = 23 * 3600_000; // lists younger than this stay in use
export const LIST_LIFE_MS = 24 * 3600_000; // AI Ark drops a list after 24 h
const EXPORT_POLL_MS = 15_000;
const EXPORT_WAIT_MAX_MS = 11 * 3600_000; // AI Ark auto-refunds a job it can't deliver within ~10 h, so by 11 it has delivered or refunded
const PROCESSING_WAIT_MS = 2 * 3600_000; // per page: how long to wait for emails AI Ark is still checking
const PROCESSING_POLL_MS = 30_000;
const OTHER_JOB_WAIT_MS = 30_000;
const ADOPT_WINDOW_MS = 120_000;
const REFUND_LOOKUP_PAGES = 5;
const LOST_ANSWERS_MAX = 5; // Export Single answers lost in a row before the run backs off
const WRITE_RETRIES = 3;
const WRITE_RETRY_MS = 500;
const PLAIN = /^[\x20-\x7e]*$/; // the cells kept when Postgres refuses a person's values
export const DEMO_WEBHOOK = "https://demo.invalid/api/aiark/webhook"; // .invalid never resolves; the demo sends nothing

const num = (v, d) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : d;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n).toLocaleString("en-US");
const backoffMs = (attempts) => Math.min(30_000 * 2 ** (attempts - 1), BACKOFF_MAX_MS);

/**
 * The most a run may spend: a brake on a run that keeps paying without gaining
 * people, not a client's budget. Its size at full price, a quarter on top, and
 * a little room for each search. The weekly top-up reserves this much for each
 * of its runs (scripts/lib/topup/budget.mjs).
 *
 * @param {number} size  people asked for
 * @param {number} searches  request bodies
 * @returns {number} credits
 */
export const brakeFor = (size, searches) => Math.ceil(size * 1.25) + 5 * searches + 10;
const spendCeiling = (run) => brakeFor(run.size_requested, run.requests.length);
const brakeReason = (run, used) =>
  `Stopped by the run's spending brake: ${fmt(used)} credits used against a limit of ${fmt(spendCeiling(run))} for ${fmt(run.size_requested)} people. Going on could pass it, so nothing more was bought.`;

/**
 * The most one part of an export pull takes: one export job's worth, which is
 * also the most one run holds (aiark_runs.size_requested, migration 123).
 */
export const PART_MAX = EXPORT_MAX;

/**
 * A part's size: PART_MAX, or AIARK_PART_MAX when it is a whole number from 1
 * to PART_MAX. The override is for tests, so a chain of parts runs on a few
 * made-up people; nothing sets it in production.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function partMax(env = process.env) {
  const n = Number(env?.AIARK_PART_MAX);
  return Number.isInteger(n) && n >= 1 && n <= PART_MAX ? n : PART_MAX;
}

/**
 * Does the client have a run going? A cancelled run still reading the export
 * it paid for counts. $1 = the tag. startRun (start-run.mjs) asks before it
 * starts a pull and finish() before it queues a pull's next part, both under
 * the client's run lock; it lives here because start-run.mjs imports this
 * file, not the other way round.
 */
export const ACTIVE_RUN_SQL = `SELECT id, status FROM aiark_runs
            WHERE client_tag = $1
              AND (status IN ('queued', 'running')
                   OR (status = 'cancelled' AND finished_at IS NULL AND jsonb_typeof(progress->'job') = 'object'))
            LIMIT 1`;

// ── Clients ─────────────────────────────────────────────────────────────────

let liveClient = null;
let demoTransport = null;

/**
 * The AI Ark client for a mode: { client } or { client: null, why }. The demo
 * transport is kept for the life of the process (its export jobs and lists
 * outlive a slice); its credit balance is re-read from the demo runs' spend.
 * AI Ark's rate limit is per key, so each process gets its own share of it:
 * `rps` is the web app's (see src/lib/aiark/server.ts), AIARK_RPS the worker's.
 *
 * @param {"live" | "demo"} mode
 * @param {{ env?: Record<string, string | undefined>, db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }, rps?: number | null }} opts
 * @returns {Promise<{ client: ReturnType<typeof createAiArk> | null, why?: string }>}
 */
export async function aiArkFor(mode, { env = process.env, db, rps = null }) {
  if (mode === "demo") {
    if (env.AIARK_DEMO !== "1") return { client: null, why: "Demo runs are off (AIARK_DEMO=1 turns them on)" };
    const base = num(env.AIARK_DEMO_CREDITS, 25_000);
    // People runs, company pulls and the Companies tab's people runs spend from the one demo account.
    const { rows } = await db.query(
      `SELECT ((SELECT coalesce(sum(credits_used), 0) FROM aiark_runs WHERE mode = 'demo')
            + (SELECT coalesce(sum(credits_used), 0) FROM aiark_company_runs WHERE mode = 'demo')
            + (SELECT coalesce(sum(credits_used), 0) FROM aiark_people_runs WHERE mode = 'demo'))::float8 AS used`
    );
    if (!demoTransport) demoTransport = createDemoTransport({ latencyMs: num(env.AIARK_DEMO_LATENCY_MS, 120) });
    demoTransport.state.balance = Math.max(0, base - Number(rows[0].used));
    return { client: createAiArk({ token: DEMO_TOKEN, transport: demoTransport, rps: 5 }) };
  }
  const token = String(env.AIARK_API_KEY ?? "").trim();
  if (!token) return { client: null, why: "Needs AIARK_API_KEY" };
  if (/[^\x20-\x7e]/.test(token)) return { client: null, why: "AIARK_API_KEY has a line break or invalid character" };
  const rate = rps ?? num(env.AIARK_RPS, 4);
  if (!liveClient || liveClient.token !== token || liveClient.rate !== rate) {
    liveClient = { token, rate, client: createAiArk({ token, rps: rate }) };
  }
  return { client: liveClient.client };
}

/**
 * The webhook AI Ark needs for export jobs, or why there is none. AI Ark's
 * completion POST carries every exported person and email, so it must be
 * public, HTTPS, this app's route and, when NEXT_PUBLIC_SITE_URL is set, on
 * this app's host. Without that variable the host cannot be checked.
 */
export function webhookFor(mode, env = process.env) {
  if (mode === "demo") return { url: DEMO_WEBHOOK };
  const raw = String(env.AIARK_WEBHOOK_URL ?? "").trim();
  if (!raw) return { url: null, why: "Needs AIARK_WEBHOOK_URL (this app's /api/aiark/webhook on a public HTTPS address)" };
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { url: null, why: "AIARK_WEBHOOK_URL is not a URL" };
  }
  if (u.protocol !== "https:") return { url: null, why: "AIARK_WEBHOOK_URL must be HTTPS" };
  if (/^(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(u.hostname)) return { url: null, why: "AIARK_WEBHOOK_URL must be public (AI Ark rejects local addresses)" };
  if (!u.pathname.endsWith("/api/aiark/webhook")) return { url: null, why: "AIARK_WEBHOOK_URL must point at this app's /api/aiark/webhook" };
  const site = String(env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  if (site) {
    let host = null;
    try {
      host = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`).hostname;
    } catch {
      /* not an address: nothing to compare with */
    }
    if (host && u.hostname !== host) return { url: null, why: `AIARK_WEBHOOK_URL must be on this app's own host (${host})` };
  }
  return { url: u.href };
}

// ── Creating a run (called by POST /api/aiark/runs inside its transaction) ──

function stamp(d = new Date()) {
  return d.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Creates the run's table (kind 'ai_ark', the shared column set), its source
 * and the aiark_runs row. `db` is a client inside the caller's transaction.
 * `progress` is the run's starting cursor (a part of an export pull carries
 * its series there); `part` puts " · part N" in the table's name.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ tag: string, mode: "live" | "demo", strategy: "single" | "export", size: number, filters: object,
 *           requests: object[], matchCount?: number | string | null, createdBy?: string | null, progress?: object,
 *           part?: number | null }} opts
 */
export async function createRun(db, { tag, mode, strategy, size, filters, requests, matchCount = null, createdBy = null, progress = {}, part = null }) {
  const id = randomUUID();
  const partOf = Number.isInteger(part) && part >= 1 ? ` · part ${part}` : "";
  const name = `AI Ark ${stamp()} · ${size.toLocaleString("en-US")} people${partOf}${mode === "demo" ? " · demo" : ""} · ${id.slice(0, 6)}`;
  const { rows: [table] } = await db.query(
    `INSERT INTO enrich_tables (client_tag, kind, name, source_note) VALUES ($1, 'ai_ark', $2, $3) RETURNING id`,
    [tag, name, `AI Ark run ${id} (${strategy}${mode === "demo" ? ", made-up people" : ""})`]
  );
  await db.query(
    `INSERT INTO enrich_columns (table_id, key, name, position, kind, action, formula, waterfall, inputs, config, run_if,
                                 data_type, description, provider, needs_env, phase, hidden)
     SELECT $1, x.key, x.name, x.position, x.kind, x.action, x.formula, x.waterfall, coalesce(x.inputs, '{}'::jsonb),
            coalesce(x.config, '{}'::jsonb), x.run_if, x.data_type, x.description, x.provider, x.needs_env, x.phase, x.hidden
       FROM jsonb_to_recordset($2::jsonb) AS x(key text, name text, position int, kind text, action text, formula text,
            waterfall jsonb, inputs jsonb, config jsonb, run_if text, data_type text, description text, provider text,
            needs_env text[], phase smallint, hidden boolean)`,
    [table.id, JSON.stringify(RUN_COLUMNS)]
  );
  const { rows: [source] } = await db.query(
    `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'ai_ark', $2, $3, $4) RETURNING id`,
    [table.id, `AI Ark run (${strategy})`, JSON.stringify({ run_id: id, mode, strategy, size }), createdBy]
  );
  const { rows: [run] } = await db.query(
    `INSERT INTO aiark_runs (id, client_tag, mode, strategy, size_requested, table_id, source_id, filters, requests, match_count, created_by, progress)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [id, tag, mode, strategy, size, table.id, source.id, JSON.stringify(filters), JSON.stringify(requests), matchCount, createdBy, JSON.stringify(progress ?? {})]
  );
  return run;
}

// ── Queue ───────────────────────────────────────────────────────────────────

// Runs with work left. A cancelled run stays here while it holds an export job:
// that job is paid for, and the worker sets finished_at once it has been read.
const HAS_WORK = `(q.status IN ('queued', 'running')
                   OR (q.status = 'cancelled' AND q.finished_at IS NULL AND jsonb_typeof(q.progress->'job') = 'object'))`;

async function claimRun(pool) {
  const { rows } = await pool.query(
    `UPDATE aiark_runs r
        SET claim_token = $1, claimed_at = now(), started_at = coalesce(r.started_at, now()),
            status = CASE WHEN r.status = 'cancelled' THEN 'cancelled' ELSE 'running' END
      WHERE r.id = (
        SELECT q.id FROM aiark_runs q
         WHERE ${HAS_WORK} AND q.next_run_at <= now()
           AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $2))
         ORDER BY q.next_run_at, q.created_at
         LIMIT 1
           FOR UPDATE SKIP LOCKED)
      RETURNING r.*`,
    [randomUUID(), LEASE_MIN]
  );
  return rows[0] ?? null;
}

/** Is any run due now? (The worker's drain-and-exit mode asks.) */
export async function runDue(pool) {
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM aiark_runs q WHERE ${HAS_WORK} AND q.next_run_at <= now()
                     AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $1))) AS due`,
    [LEASE_MIN]
  );
  return rows[0].due;
}

class LostClaim extends Error {}
class Cancelled extends Error {}
/** A write failed and the run could not be read back: what its row holds is unknown, so nothing is written over it. */
class Unread extends Error {}

/**
 * Saves the cursor mid-slice (fenced). This is where a cancel stops a slice
 * with no job AI Ark has taken, so nothing is posted after it. A job it has
 * taken is paid for and keeps being read.
 */
async function savePosition(ctx) {
  const { rows } = await ctx.pool.query(
    `UPDATE aiark_runs SET progress = $3, claimed_at = now() WHERE id = $1 AND claim_token = $2 RETURNING status`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress]
  );
  if (!rows[0]) throw new LostClaim();
  if (rows[0].status === "cancelled" && !ctx.progress.job?.track_id) {
    ctx.progress = { ...ctx.progress, job: null };
    throw new Cancelled();
  }
}

async function release(ctx, { inMs = 0, attempts = 0, lastError = null } = {}) {
  await ctx.pool.query(
    `UPDATE aiark_runs SET claim_token = NULL, claimed_at = NULL, progress = $3, attempts = $4, last_error = $5,
            next_run_at = now() + make_interval(secs => $6)
      WHERE id = $1 AND claim_token = $2`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress, attempts, lastError, inMs / 1000]
  );
}

// The write every run ends with, fenced on the claim.
const FINISH_SQL = `UPDATE aiark_runs
        SET status = CASE WHEN status = 'running' OR (status = 'cancelled' AND $3 = 'error') THEN $3 ELSE status END,
            stop_reason = coalesce($4, stop_reason),
            last_error = CASE WHEN $3 IN ('done', 'stopped') THEN $5 ELSE coalesce($5, last_error) END,
            progress = $6, credits_after = coalesce($7, credits_after),
            finished_at = coalesce(finished_at, now()), claim_token = NULL, claimed_at = NULL
      WHERE id = $1 AND claim_token = $2
      RETURNING status, pulled, source_id, stop_reason`;

/**
 * Ends the run. A cancelled run stays cancelled, unless the paid job it was
 * still reading ends in an error: people paid for were not read, so it shows
 * as failed. A run that ends done or stopped drops an error it got past.
 *
 * A part of an export pull that ends done with no stop reason has bought its
 * whole size, so its finish may queue the next part (finishAndQueue). A pool
 * with no connect() (a test's stand-in) can't open a transaction: the finish
 * is then written alone, as before parts.
 */
async function finish(ctx, { status, stopReason = null, lastError = null }) {
  let creditsAfter = null;
  try {
    // A worker that is stopping doesn't wait for it.
    if (!ctx.shouldStop()) creditsAfter = await ctx.client.credits();
  } catch {
    /* the balance is a nicety; never fail a finish over it */
  }
  const params = [ctx.run.id, ctx.run.claim_token, status, stopReason, lastError, ctx.progress, creditsAfter];
  const series = status === "done" && !stopReason ? seriesOf(ctx.run, ctx.progress) : null;
  const { row, next, why } = series && typeof ctx.pool.connect === "function"
    ? await finishAndQueue(ctx, params, series)
    : { row: (await ctx.pool.query(FINISH_SQL, params)).rows[0], next: null, why: null };
  if (row?.source_id) {
    await ctx.pool.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [row.source_id, row.pulled]);
  }
  const reason = stopReason ?? why;
  const s = next?.progress?.series;
  const queued = s ? ` — part ${s.part} queued as run ${next.id.slice(0, 8)} (${fmt(next.size_requested)} people; ${fmt(s.before)} of ${fmt(s.total)} bought so far)` : "";
  ctx.log?.(`AI Ark run ${ctx.run.id.slice(0, 8)}: ${row?.status ?? "?"}${reason ? ` — ${reason}` : ""}${lastError ? ` (${lastError})` : ""}${queued}`);
  return row?.status;
}

/** The series an export run is a part of (progress.series), or null for any other run. */
function seriesOf(run, progress) {
  const s = progress?.series;
  if (run.strategy !== "export" || !s || typeof s !== "object") return null;
  const whole = (n) => Number.isInteger(n) && n >= 0;
  return typeof s.id === "string" && whole(s.part) && s.part >= 1 && whole(s.total) && whole(s.before) ? s : null;
}

/**
 * The next part's starting cursor: its place in the series, the location group
 * the finished part reached, and the lists the finished part used while AI Ark
 * still has them (shown on the page until its first job). That job starts from
 * the finished part's set of lists, the freshest there is, so it only pays a
 * list for the people registered since (the ones just bought).
 */
function nextPartProgress(p, series, done) {
  return {
    series: { id: series.id, part: series.part + 1, total: series.total, before: done },
    chunk: p.chunk ?? 0,
    ...(listsAlive(p) ? { lists: p.lists ?? [], lists_at: p.lists_at, lists_through: p.lists_through ?? null, excluded: p.excluded ?? 0 } : {}),
  };
}

/**
 * The finish of a part of an export pull, and the next part, in one
 * transaction: the next part exists exactly when the finish does, so a crash
 * between the two can neither end the chain nor queue a part twice. The next
 * part is queued only when the finish leaves the run done with no stop reason
 * and the series short of its total, under the client's run lock (the one
 * startRun takes), and only while the client has no other pull going. A next
 * part that can't be made never costs the finish: its savepoint is rolled
 * back, and the finished part's stop_reason says why.
 */
async function finishAndQueue(ctx, params, series) {
  const { run } = ctx;
  const c = await ctx.pool.connect();
  try {
    await c.query("BEGIN");
    const { rows: [row] } = await c.query(FINISH_SQL, params);
    const done = series.before + Number(row?.pulled ?? 0);
    let next = null;
    let why = null;
    if (row?.status === "done" && row.stop_reason == null && done < series.total) {
      if ((ctx.progress.chunk ?? 0) >= run.requests.length) {
        // Every location group is used up, so a next part could only find nobody.
        why = "No more matches";
      } else {
        await c.query("SAVEPOINT aiark_next_part");
        try {
          await c.query(`SELECT pg_advisory_xact_lock(hashtext('aiark-run:' || $1))`, [run.client_tag]);
          const { rows: active } = await c.query(ACTIVE_RUN_SQL, [run.client_tag]);
          if (active.length) {
            why = "The next part wasn't queued: this client already had another pull going.";
          } else {
            next = await createRun(c, {
              tag: run.client_tag,
              mode: run.mode,
              strategy: run.strategy,
              size: Math.min(series.total - done, partMax(ctx.env)),
              filters: run.filters,
              requests: run.requests,
              matchCount: run.match_count,
              createdBy: run.created_by,
              part: series.part + 1,
              progress: nextPartProgress(ctx.progress, series, done),
            });
          }
          await c.query("RELEASE SAVEPOINT aiark_next_part");
        } catch (e) {
          await c.query("ROLLBACK TO SAVEPOINT aiark_next_part");
          next = null;
          why = `The next part could not be queued: ${String(e?.message ?? e).slice(0, 300)}`;
        }
      }
      if (why) await c.query(`UPDATE aiark_runs SET stop_reason = $2 WHERE id = $1`, [run.id, why]);
    }
    await c.query("COMMIT");
    return { row: row && why ? { ...row, stop_reason: why } : row, next, why };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const waitedTooLong = (job) => Date.now() - Date.parse(job.submitted_at ?? job.submitting_at) > EXPORT_WAIT_MAX_MS;

function notRead(job) {
  const hours = EXPORT_WAIT_MAX_MS / 3600_000;
  return job.track_id
    ? `Gave up on AI Ark's export ${job.track_id} after ${hours} hours: its people were not read${job.page ? ` past page ${job.page}` : ""}.`
    : `Gave up after ${hours} hours on an export whose answer never arrived: if AI Ark took it, its people were not read.`;
}

/**
 * An error while holding a job AI Ark may have charged for: back off and try
 * again, up to the limit. A job AI Ark has delivered still gets its tries past
 * the limit, so one short outage can't cost the pages left to read.
 */
async function holdJob(ctx, why) {
  const { run, log, progress: { job } } = ctx;
  const msg = String(why ?? "").slice(0, 300);
  const attempts = run.attempts + 1;
  if (waitedTooLong(job) && (!job.done_at || attempts >= MAX_ATTEMPTS)) {
    await finish(ctx, { status: "error", lastError: `${notRead(job)} Last error: ${msg}` }).catch(() => {});
    return;
  }
  await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: msg }).catch(() => {});
  log?.(`AI Ark run ${run.id.slice(0, 8)}: ${msg} (holding its export, try ${attempts})`);
}

/** Credits AI Ark charged outside a person write (a Preview page). Recorded even on a cancelled run. */
async function addCredits(ctx, n) {
  if (!n) return;
  const { rows } = await ctx.pool.query(
    `UPDATE aiark_runs SET credits_used = credits_used + $2, claimed_at = CASE WHEN claim_token = $3 THEN now() ELSE claimed_at END
      WHERE id = $1 RETURNING status, claim_token = $3 AS held, credits_used::float8 AS used`,
    [ctx.run.id, n, ctx.run.claim_token]
  );
  if (!rows[0]?.held) throw new LostClaim();
  ctx.spent = rows[0].used;
  if (rows[0].status === "cancelled") throw new Cancelled();
}

/**
 * A run write whose answer was lost may still have committed (a dropped
 * connection, the pool's own timeout). Before the error goes on, the run's row
 * is read back, so what is released next is what the database holds, not the
 * copy in memory, and a job's price or refund is never applied twice. A row
 * that can't be read back is left alone until its lease runs out.
 */
async function writeRun(ctx, sql, params) {
  try {
    return (await ctx.pool.query(sql, params)).rows[0];
  } catch (e) {
    let row;
    try {
      ({ rows: [row] } = await ctx.pool.query(
        `SELECT progress, pulled, credits_used::float8 AS used FROM aiark_runs WHERE id = $1 AND claim_token = $2`,
        [ctx.run.id, ctx.run.claim_token]
      ));
    } catch {
      throw new Unread(String(e?.message ?? e));
    }
    if (!row) throw new LostClaim();
    ctx.progress = row.progress ?? {};
    ctx.pulled = row.pulled;
    ctx.spent = row.used;
    throw e;
  }
}

/**
 * A person's cells. `bands`: a pull made with company size N/A on asked AI Ark
 * for any size, so each person is checked against the bands (sizeCheck); one
 * outside them, or with no company, gets size_check and the Outcome leaves them
 * out. Null for any other pull.
 */
function inputsOf(record, bands) {
  const inputs = personInputs(record);
  const outside = bands ? sizeCheck(record, bands) : "";
  return outside ? { ...inputs, size_check: outside } : inputs;
}

/**
 * A person as the run's table holds them: the cells (with plain, only those
 * that are plain text, and the id), the row's search text, and whether the
 * email is usable (AI Ark marked it VALID). Person and page writes share it,
 * so both write the same cells.
 */
function personRow({ inputs, pulledBefore = null, plain = false }) {
  const cells = {};
  for (const k of RUN_INPUT_KEYS) {
    const v = k === "pulled_before" ? pulledBefore : inputs[k];
    if (v && (!plain || k === "aiark_id" || PLAIN.test(String(v)))) cells[k] = clip(String(v).replace(/\u0000/g, ""), 5_000);
  }
  return {
    id: cells.aiark_id ?? null,
    cells,
    search: clip(PERSON_SEARCH_KEYS.map((k) => cells[k]).filter(Boolean).join(" ").toLowerCase(), 2_000),
    usable: cells.email_status === "VALID" && Boolean(cells.email),
  };
}

/**
 * One person into the run's table, the registry and the run's counters — one
 * statement, so a crash never leaves a paid person half-recorded. Everything
 * is written even if the claim was lost, since the person is paid for by then,
 * and ON CONFLICT keeps a repeat harmless; the slice stops right after. A
 * retry adds the person's credits only if their row goes in this time: a row
 * already there means the try before committed and only its answer was lost.
 */
async function writePersonOnce(ctx, { inputs, credits, pulledBefore = null, plain = false }, retry = false) {
  const { id: personId, cells, search, usable } = personRow({ inputs, pulledBefore, plain });
  if (!personId) return { inserted: 0 };
  const { rows: [r] } = await ctx.pool.query(
    `WITH ok AS (
       SELECT id, status FROM aiark_runs WHERE id = $1 AND claim_token = $2 FOR UPDATE
     ), r AS (
       INSERT INTO enrich_rows (table_id, source_id, row_key, search_text)
       SELECT $3::uuid, $4::uuid, $5::text, $6::text
       ON CONFLICT (table_id, row_key) DO NOTHING
       RETURNING id
     ), c AS (
       INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
       SELECT r.id, kv.key, $3::uuid, 'done', to_jsonb(kv.value), left(kv.value, 300)
         FROM r CROSS JOIN LATERAL jsonb_each_text($7::jsonb) AS kv
       RETURNING 1
     ), p AS (
       -- A person only a people run of the Companies tab bought becomes this run's (D43),
       -- with this run's row, so the way back from the pipeline (emailFound) finds them.
       INSERT INTO aiark_people AS a (person_id, demo, run_id, row_id, email, email_status)
       VALUES ($8, $9, $1, (SELECT id FROM r), nullif($10, ''), nullif($11, ''))
       ON CONFLICT (person_id) DO UPDATE SET run_id = EXCLUDED.run_id, row_id = coalesce(EXCLUDED.row_id, a.row_id)
        WHERE a.run_id IS NULL AND a.people_run_id IS NOT NULL
       RETURNING 1
     ), u AS (
       UPDATE aiark_runs
          SET pulled = pulled + (SELECT count(*) FROM r)::int,
              with_email = with_email + CASE WHEN $12::boolean AND EXISTS (SELECT 1 FROM r) THEN 1 ELSE 0 END,
              skipped_held = skipped_held + CASE WHEN $13::boolean AND EXISTS (SELECT 1 FROM r) THEN 1 ELSE 0 END,
              credits_used = credits_used + CASE WHEN NOT $15::boolean OR EXISTS (SELECT 1 FROM r) THEN $14::numeric ELSE 0 END,
              claimed_at = CASE WHEN claim_token = $2 THEN now() ELSE claimed_at END
        WHERE id = $1
       RETURNING pulled, credits_used
     )
     SELECT (SELECT count(*) FROM ok)::int AS held, (SELECT status FROM ok) AS status,
            (SELECT count(*) FROM r)::int AS inserted, (SELECT count(*) FROM p)::int AS registered,
            (SELECT pulled FROM u) AS pulled, (SELECT credits_used::float8 FROM u) AS used`,
    [
      ctx.run.id, ctx.run.claim_token, ctx.run.table_id, ctx.run.source_id, `aiark:${personId}`, search, JSON.stringify(cells),
      personId, ctx.run.mode === "demo", cells.email ?? "", cells.email_status ?? "", usable, Boolean(pulledBefore), credits, retry,
    ]
  );
  if (!r.held) throw new LostClaim();
  ctx.pulled = r.pulled;
  ctx.spent = r.used;
  // An export job is paid for as a whole, so its reading carries on to the end.
  if (r.status === "cancelled" && ctx.run.strategy === "single") throw new Cancelled();
  return r;
}

/**
 * A paid answer lives only in memory until it is written, so a failed write is
 * tried again. A value Postgres refuses (SQLSTATE class 22) is refused every
 * time, so that person goes in with only the cells that are plain text rather
 * than hold up a paid job over one row.
 */
async function writePerson(ctx, person) {
  for (let tries = 0; ; tries++) {
    try {
      return await writePersonOnce(ctx, person, tries > 0);
    } catch (e) {
      if (e instanceof LostClaim || e instanceof Cancelled) throw e;
      if (/^22/.test(String(e?.code ?? "")) && !person.plain) return writePerson(ctx, { ...person, plain: true });
      if (tries >= WRITE_RETRIES) throw e;
      await sleep(WRITE_RETRY_MS * (tries + 1));
    }
  }
}

/**
 * One page of an export job (up to 100 people) into the run's table, the
 * registry and the run's counters, in one statement where writePersonOnce
 * takes one each, and on the same terms: fenced on the run row, everything
 * written even if the claim was lost (the job is paid for) and the slice
 * stopped right after, ON CONFLICT keeping a repeat harmless, the counters
 * moved only for rows that go in now. No credits: the job was paid for as a
 * whole. `rows` are personRow()s, one per person.
 */
async function writePageOnce(ctx, rows) {
  const page = rows.map((r) => ({
    id: r.id, search: r.search, cells: r.cells, email: r.cells.email ?? "", email_status: r.cells.email_status ?? "",
    usable: r.usable, again: Boolean(r.cells.pulled_before),
  }));
  const { rows: [w] } = await ctx.pool.query(
    `WITH ok AS (
       SELECT id, status FROM aiark_runs WHERE id = $1 AND claim_token = $2 FOR UPDATE
     ), x AS (
       SELECT e.n, e.v->>'id' AS person_id, 'aiark:' || (e.v->>'id') AS row_key, e.v->>'search' AS search, e.v->'cells' AS cells,
              e.v->>'email' AS email, e.v->>'email_status' AS email_status,
              (e.v->>'usable')::boolean AS usable, (e.v->>'again')::boolean AS again
         FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS e(v, n)
     ), r AS (
       INSERT INTO enrich_rows (table_id, source_id, row_key, search_text)
       SELECT $3::uuid, $4::uuid, x.row_key, x.search FROM x ORDER BY x.n
       ON CONFLICT (table_id, row_key) DO NOTHING
       RETURNING id, row_key
     ), c AS (
       INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
       SELECT r.id, kv.key, $3::uuid, 'done', to_jsonb(kv.value), left(kv.value, 300)
         FROM r JOIN x ON x.row_key = r.row_key CROSS JOIN LATERAL jsonb_each_text(x.cells) AS kv
       RETURNING 1
     ), p AS (
       -- As writePersonOnce: a person only a people run of the Companies tab bought becomes this run's (D43).
       INSERT INTO aiark_people AS a (person_id, demo, run_id, row_id, email, email_status)
       SELECT x.person_id, $6::boolean, $1::uuid, r.id, nullif(x.email, ''), nullif(x.email_status, '')
         FROM x LEFT JOIN r ON r.row_key = x.row_key
        ORDER BY x.n
       ON CONFLICT (person_id) DO UPDATE SET run_id = EXCLUDED.run_id, row_id = coalesce(EXCLUDED.row_id, a.row_id)
        WHERE a.run_id IS NULL AND a.people_run_id IS NOT NULL
       RETURNING 1
     ), n AS (
       SELECT count(*)::int AS inserted, count(*) FILTER (WHERE x.usable)::int AS usable, count(*) FILTER (WHERE x.again)::int AS again
         FROM r JOIN x ON x.row_key = r.row_key
     ), u AS (
       UPDATE aiark_runs
          SET pulled = pulled + (SELECT inserted FROM n),
              with_email = with_email + (SELECT usable FROM n),
              skipped_held = skipped_held + (SELECT again FROM n),
              claimed_at = CASE WHEN claim_token = $2 THEN now() ELSE claimed_at END
        WHERE id = $1
       RETURNING pulled, credits_used
     )
     SELECT (SELECT count(*) FROM ok)::int AS held, (SELECT status FROM ok) AS status,
            (SELECT inserted FROM n) AS inserted, (SELECT count(*) FROM p)::int AS registered,
            (SELECT pulled FROM u) AS pulled, (SELECT credits_used::float8 FROM u) AS used`,
    [ctx.run.id, ctx.run.claim_token, ctx.run.table_id, ctx.run.source_id, JSON.stringify(page), ctx.run.mode === "demo"]
  );
  if (!w.held) throw new LostClaim();
  ctx.pulled = w.pulled;
  ctx.spent = w.used;
  return w;
}

/**
 * Writes an export job's page. ON CONFLICT DO UPDATE can't touch one row twice
 * in a statement, so a person a page lists twice is written once (the first
 * time, as a write per person would keep). A failed write is tried again, as
 * a person's is. A value Postgres refuses (SQLSTATE class 22) would refuse the
 * whole page every time, so that page then goes through writePerson one
 * person at a time, where only the person holding it loses the cells
 * Postgres can't take.
 */
async function writePage(ctx, people) {
  const seen = new Set();
  const rows = [];
  for (const person of people) {
    const row = personRow(person);
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push({ ...row, person });
  }
  if (!rows.length) return null;
  for (let tries = 0; ; tries++) {
    try {
      return await writePageOnce(ctx, rows);
    } catch (e) {
      if (e instanceof LostClaim) throw e;
      if (/^22/.test(String(e?.code ?? ""))) {
        for (const r of rows) await writePerson(ctx, r.person);
        return null;
      }
      if (tries >= WRITE_RETRIES) throw e;
      await sleep(WRITE_RETRY_MS * (tries + 1));
    }
  }
}

// ── Exclusion lists ─────────────────────────────────────────────────────────
//
// A run's lists are a set of slots (list-set.mjs explains them):
// progress.list_set = { slots: [{ id, made, parts: [{ lo, hi, n }] }], at, hi,
// partial }, a key being [pulled_at as text, person_id]. A set is the same
// people for every client, so a run starts from the freshest whole set any run
// of its mode holds, and a job's new people cost a list or two instead of all
// of them. A set is made from the start only when there is none, or the
// registry changed under it: progress.list_build, one list at a time, newest
// people first, each saved as it is made.
//
// progress.lists, excluded and lists_at are what the requests and the AI Ark
// page read: the lists AI Ark still has, the people they leave out, and when
// the oldest of them was made.

/** Registry rows the tab treats as bought: everyone but the people only a people run of the Companies tab bought (D43). */
const TAB_HELD = `NOT (run_id IS NULL AND people_run_id IS NOT NULL)`;

const listsStale = (p) => !p.lists_at || Date.now() - Date.parse(p.lists_at) > LIST_REFRESH_MS;
const listsAlive = (p) => Boolean(p.lists_at) && Date.now() - Date.parse(p.lists_at) < LIST_LIFE_MS;
const slotAlive = (s) => Date.now() - Date.parse(s.made) < LIST_LIFE_MS;
const peopleIn = (slot) => slot.parts.reduce((t, q) => t + q.n, 0);
const keyOf = (row) => [row.t, row.id];
const partsJson = (parts) =>
  JSON.stringify(parts.map((q, i) => ({ i, lo_t: q.lo?.[0] ?? null, lo_id: q.lo?.[1] ?? null, hi_t: q.hi[0], hi_id: q.hi[1] })));

/**
 * Exclusion lists this mode made in the last 24 hours, by the AI Ark tab's
 * runs, company pulls and (LinkedIn) people runs together: AI Ark allows 50 a
 * day, and its docs don't say the kinds have budgets of their own, so they
 * share one (LIST_BUDGET). Each run logs the lists it makes in
 * progress.lists_log.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {"live" | "demo"} mode
 */
export async function listsMadeToday(db, mode) {
  const { rows: [{ made }] } = await db.query(
    `SELECT count(*)::int AS made
       FROM (SELECT progress FROM aiark_runs WHERE mode = $1
             UNION ALL
             SELECT progress FROM aiark_company_runs WHERE mode = $1
             UNION ALL
             SELECT progress FROM aiark_people_runs WHERE mode = $1) r,
            jsonb_array_elements_text(coalesce(r.progress->'lists_log', '[]'::jsonb)) AS t(at)
      WHERE t.at::timestamptz > now() - interval '24 hours'`,
    [mode]
  );
  return made;
}

// Everyone held and every part of a set counted in one statement, so the counts are of one moment.
const SNAPSHOT_SQL = `
  WITH h AS MATERIALIZED (
    SELECT pulled_at AS t, person_id AS id FROM aiark_people WHERE demo = $1 AND pulled_at < now() AND ${TAB_HELD}
  ), x AS (
    SELECT x.*, row_number() OVER (ORDER BY x.hi_t, x.hi_id) - 1 AS rank
      FROM jsonb_to_recordset($2::jsonb) AS x(i int, lo_t timestamptz, lo_id text, hi_t timestamptz, hi_id text)
  ), top AS (
    SELECT hi_t, hi_id FROM x ORDER BY rank DESC LIMIT 1
  ), bottom AS (
    SELECT lo_t, lo_id FROM x ORDER BY rank LIMIT 1
  )
  SELECT now()::text AS at,
         (SELECT count(*) FROM h)::int AS held,
         (SELECT count(*) FROM h, top WHERE (h.t, h.id) > (top.hi_t, top.hi_id))::int AS fresh,
         (SELECT count(*) FROM h, bottom WHERE bottom.lo_t IS NOT NULL AND (h.t, h.id) <= (bottom.lo_t, bottom.lo_id))::int AS below,
         (SELECT coalesce(jsonb_agg(jsonb_build_object('i', x.i, 'rank', x.rank, 'n',
                   (SELECT count(*) FROM h WHERE (x.lo_t IS NULL OR (h.t, h.id) > (x.lo_t, x.lo_id)) AND (h.t, h.id) <= (x.hi_t, x.hi_id)))), '[]'::jsonb)
            FROM x) AS parts`;

// The key of the n-th oldest person after a key (OFFSET n - 1): where the people that come off end.
const DROP_KEY_SQL = `
  SELECT pulled_at::text AS t, person_id AS id FROM aiark_people
   WHERE demo = $1 AND pulled_at < $2::timestamptz AND ${TAB_HELD}
     AND ($3::timestamptz IS NULL OR (pulled_at, person_id) > ($3::timestamptz, $4::text))
   ORDER BY pulled_at, person_id OFFSET $5 LIMIT 1`;

// The keys at given places among the people after a key, oldest first: where each piece of the new people ends.
const PIECE_KEYS_SQL = `
  SELECT rn::int AS rn, t, id FROM (
    SELECT row_number() OVER (ORDER BY pulled_at, person_id) AS rn, pulled_at::text AS t, person_id AS id
      FROM aiark_people
     WHERE demo = $1 AND pulled_at < $2::timestamptz AND ${TAB_HELD} AND (pulled_at, person_id) > ($3::timestamptz, $4::text)
  ) q WHERE rn = ANY($5::int[])`;

// The people of a slot's parts, with the part each is in.
const SLOT_PEOPLE_SQL = `
  SELECT x.i, a.person_id AS id
    FROM aiark_people a
    JOIN jsonb_to_recordset($3::jsonb) AS x(i int, lo_t timestamptz, lo_id text, hi_t timestamptz, hi_id text)
      ON (x.lo_t IS NULL OR (a.pulled_at, a.person_id) > (x.lo_t, x.lo_id)) AND (a.pulled_at, a.person_id) <= (x.hi_t, x.hi_id)
   WHERE a.demo = $1 AND a.pulled_at < $2::timestamptz AND NOT (a.run_id IS NULL AND a.people_run_id IS NOT NULL)`;

// The next list of a set made from the start: up to $5 people at or before a key ($3, $4), newest first.
const CHUNK_SQL = `
  SELECT person_id AS id, pulled_at::text AS t FROM aiark_people
   WHERE demo = $1 AND pulled_at < $2::timestamptz AND ${TAB_HELD}
     AND ($3::timestamptz IS NULL OR (pulled_at, person_id) <= ($3::timestamptz, $4::text))
   ORDER BY pulled_at DESC, person_id DESC LIMIT $5`;

// The whole set holding the newest people among the other runs of a mode, newer than this run's own ($4, $5).
const BEST_SET_SQL = `
  SELECT id, set FROM (
    SELECT id, progress->'list_set' AS set,
           CASE WHEN jsonb_typeof(progress#>'{list_set,hi}') = 'array' THEN (progress#>>'{list_set,hi,0}')::timestamptz END AS hi_t,
           progress#>>'{list_set,hi,1}' AS hi_id
      FROM aiark_runs
     WHERE mode = $1 AND id <> $2 AND jsonb_typeof(progress->'list_set') = 'object'
  ) r
   WHERE hi_t IS NOT NULL AND coalesce(set->>'partial', 'false') <> 'true'
     AND CASE WHEN jsonb_typeof(set->'slots') = 'array'
              THEN EXISTS (SELECT 1 FROM jsonb_array_elements(set->'slots') s
                            WHERE (s->>'made')::timestamptz > now() - make_interval(secs => $3))
              ELSE false END
     AND ($4::timestamptz IS NULL OR (hi_t, hi_id) > ($4::timestamptz, $5::text))
   ORDER BY hi_t DESC, hi_id DESC
   LIMIT 1`;

/**
 * What a run's requests use now: its set's lists AI Ark still has, or lists
 * from before sets while AI Ark has them. An empty set (nobody held) counts as
 * made when it was set up, so a single run doesn't look for lists every page.
 */
function inUse(p) {
  const set = p.list_set;
  if (set && Array.isArray(set.slots)) {
    const alive = set.slots.filter(slotAlive);
    const oldest = alive.map((s) => s.made).sort()[0] ?? (set.slots.length ? null : set.made_at ?? null);
    return { lists: alive.map((s) => s.id), excluded: alive.reduce((t, s) => t + peopleIn(s), 0), lists_at: oldest };
  }
  return listsAlive(p) ? { lists: p.lists ?? [], excluded: p.excluded ?? 0, lists_at: p.lists_at } : { lists: [], excluded: 0, lists_at: null };
}

/**
 * Who a run's lists leave out, as far as its progress tells: the stretches its
 * live lists hold, or the ids of lists from before sets. A list made again
 * with the same people leaves this unchanged.
 */
function leftOut(p) {
  const set = p.list_set;
  if (set && Array.isArray(set.slots)) {
    return JSON.stringify(set.slots.filter(slotAlive).flatMap((s) => s.parts.map((q) => JSON.stringify([q.lo, q.hi, q.n]))).sort());
  }
  return JSON.stringify(listsAlive(p) ? p.lists ?? [] : []);
}

/**
 * The set a run works from: its own, or a whole one holding newer people that
 * another run of its mode made (copied into this run's progress, so its lists
 * are this run's from now on). A set still being made from the start
 * ("partial") is not handed between runs, nor one AI Ark no longer has.
 */
async function bestSet(ctx) {
  const own = ctx.progress.list_set;
  const usable = Boolean(own) && !own.partial && Array.isArray(own.slots) && own.slots.some(slotAlive) && Array.isArray(own.hi);
  const { rows: [other] } = await ctx.pool.query(BEST_SET_SQL, [
    ctx.run.mode, ctx.run.id, LIST_LIFE_MS / 1000, usable ? own.hi[0] : null, usable ? own.hi[1] : null,
  ]);
  if (other) {
    ctx.progress = { ...ctx.progress, list_set: other.set };
    ctx.log?.(`AI Ark run ${ctx.run.id.slice(0, 8)}: starts from the exclusion lists of run ${String(other.id).slice(0, 8)}`);
    return other.set;
  }
  return usable ? own : null;
}

/** A list of these people, or why AI Ark refused it. An error worth retrying is rethrown: the lists saved so far stand. */
async function newList(ctx, ids) {
  try {
    return { id: await ctx.client.createList(ids) };
  } catch (e) {
    if (!(e instanceof AiArkError) || e.retryable || e.kind === "key" || e.kind === "credits") throw e;
    return { refused: e.message };
  }
}

const logList = (ctx) => ({ lists_log: [...(ctx.progress.lists_log ?? []), new Date().toISOString()] });

/**
 * Brings a set up to the registry (list-set.mjs plans it): people past the
 * newest 100,000 come off its oldest parts, the people registered since go
 * where there is room, and only slots whose people changed are made again,
 * plus any due a refresh while the budget allows. An export run makes them
 * all or none: short of the budget, nothing is made and it does not post. A
 * single run makes what the budget allows. Each list is saved as it is made,
 * in an order that keeps every saved set an unbroken stretch: slots that only
 * lose people first, then the new people oldest first.
 *
 * Returns { scratch } when the set must be made from the start instead.
 */
async function roll(ctx, set, budget) {
  const { pool, run } = ctx;
  const demo = run.mode === "demo";
  const flat = [];
  set.slots.forEach((s, k) => s.parts.forEach((q) => flat.push({ slot: k, ...q })));
  if (!flat.length) return { scratch: "no lists yet" };
  const { rows: [snap] } = await pool.query(SNAPSHOT_SQL, [demo, partsJson(flat)]);
  const counted = new Map((snap.parts ?? []).map((x) => [Number(x.i), x]));
  const held = snap.held;
  const want = Math.min(held, LISTS_PER_REQUEST * LIST_MAX);
  const plan = planLists({
    slots: set.slots.map((s) => ({ made: Date.parse(s.made) })),
    parts: flat.map((q, i) => ({ slot: q.slot, n: q.n, now: Number(counted.get(i)?.n ?? 0), rank: Number(counted.get(i)?.rank ?? i) })),
    fresh: snap.fresh,
    below: snap.below,
    held,
    want,
    cap: LIST_MAX,
    maxSlots: LISTS_PER_REQUEST,
    now: Date.now(),
    refreshMs: LIST_REFRESH_MS,
    lifeMs: LIST_LIFE_MS,
  });
  if (plan.scratch) return { scratch: plan.scratch };
  if (plan.make > budget && run.strategy !== "single") return { done: false, need: plan.make, budget, held, want };

  // Where the people that come off end, and where each piece of the new people ends.
  const byRank = flat.map((q, i) => ({ q, rank: Number(counted.get(i)?.rank ?? i) })).sort((a, b) => a.rank - b.rank);
  const top = byRank[byRank.length - 1].q.hi;
  const bottom = byRank[0].q.lo;
  let dropKey = null;
  if (plan.trimmed !== null) {
    const { rows: [k] } = await pool.query(DROP_KEY_SQL, [demo, snap.at, bottom?.[0] ?? null, bottom?.[1] ?? null, plan.drop - 1]);
    if (!k) return { scratch: "the oldest people moved" };
    dropKey = keyOf(k);
  }
  const bounds = [];
  if (plan.pieces.length) {
    const ranks = [];
    let c = 0;
    for (const piece of plan.pieces) ranks.push((c += piece.size));
    const { rows } = await pool.query(PIECE_KEYS_SQL, [demo, snap.at, top[0], top[1], ranks]);
    const found = new Map(rows.map((r) => [Number(r.rn), keyOf(r)]));
    for (const r of ranks) {
      if (!found.has(r)) return { scratch: "the new people moved" };
      bounds.push(found.get(r));
    }
  }
  /** A slot's parts after the plan: the kept ones (the trimmed one from the drop key, the newest one taking the first piece), then its pieces. */
  const specsOf = (a) => {
    const specs = a.parts.map((i) => ({
      lo: i === plan.trimmed ? dropKey : flat[i].lo,
      hi: plan.merge && i === plan.newest ? bounds[0] : flat[i].hi,
      n: flat[i].n,
    }));
    for (const j of a.pieces) if (!(plan.merge && j === 0)) specs.push({ lo: j === 0 ? top : bounds[j - 1], hi: bounds[j], n: 0 });
    return specs;
  };

  // The set as saved: removed slots go at once (nobody in them is wanted any more), kept slots drop parts that ran out.
  const slots = set.slots.map((s, k) => {
    const a = plan.slots.find((x) => x.slot === k);
    if (a.action === "remove") return null;
    if (a.action === "make") return s; // keeps its old people until its new list is made
    return { ...s, parts: specsOf(a) };
  });
  let hi = top;
  let left = budget;
  let refused = null;
  let made = 0;
  const save = async () => {
    ctx.progress = { ...ctx.progress, list_set: { ...set, slots: slots.filter(Boolean), hi, partial: false } };
    await savePosition(ctx);
  };
  const make = async (a) => {
    const specs = specsOf(a);
    const { rows } = await pool.query(SLOT_PEOPLE_SQL, [demo, snap.at, partsJson(specs)]);
    if (!rows.length) {
      // Nobody left in it (gone from the registry since it was counted): no list to make.
      if (a.slot !== null) slots[a.slot] = null;
      await save();
      return true;
    }
    if (rows.length > LIST_MAX) {
      refused = `a list would hold ${fmt(rows.length)} people`;
      return false;
    }
    const got = await newList(ctx, rows.map((r) => r.id));
    if (got.refused) {
      refused = got.refused;
      return false;
    }
    const n = specs.map(() => 0);
    for (const r of rows) n[Number(r.i)]++;
    const slot = { id: got.id, made: new Date().toISOString(), parts: specs.map((q, i) => ({ lo: q.lo, hi: q.hi, n: n[i] })) };
    if (a.slot === null) slots.push(slot);
    else slots[a.slot] = slot;
    if (a.pieces.length) hi = bounds[Math.max(...a.pieces)];
    left--;
    made++;
    ctx.progress = { ...ctx.progress, ...logList(ctx) };
    await save();
    return true;
  };

  await save();
  const first = (a) => (a.pieces.length ? 1 + Math.min(...a.pieces) : 0);
  const hard = plan.slots.filter((a) => a.action === "make").sort((a, b) => first(a) - first(b));
  let done = true;
  for (const a of hard) {
    if (left <= 0 || !(await make(a))) {
      done = false;
      break;
    }
  }
  if (done) {
    // Lists due a refresh, oldest first, while the budget allows: they still work until they are 24 hours old.
    const due = plan.slots.filter((a) => a.action === "refresh").sort((a, b) => Date.parse(set.slots[a.slot].made) - Date.parse(set.slots[b.slot].made));
    for (const a of due) if (left <= 0 || !(await make(a))) break;
    ctx.progress = { ...ctx.progress, list_set: { ...ctx.progress.list_set, at: snap.at } };
  }
  return { done, made, held, want, refused, need: done ? 0 : plan.make - made, budget };
}

/**
 * Makes a set from the start: the newest people first, a list at a time, each
 * saved as it is made (progress.list_build), so a retry carries on. The run
 * keeps the lists it has until the new ones leave out as many (it never trades
 * them for fewer); a run with none uses each new list at once. With too few
 * lists left today an export run makes none; a single run makes what the
 * budget allows when that leaves out more people than it does now.
 */
async function rebuild(ctx, budget, build) {
  const { pool, run } = ctx;
  const demo = run.mode === "demo";
  const before = inUse(ctx.progress);
  let plan = build;
  if (!plan) {
    const { rows: [h] } = await pool.query(
      `SELECT count(*)::int AS held, now()::text AS at FROM aiark_people WHERE demo = $1 AND pulled_at < now() AND ${TAB_HELD}`,
      [demo]
    );
    const want = Math.min(h.held, LISTS_PER_REQUEST * LIST_MAX);
    let target = null;
    if (Math.ceil(want / LIST_MAX) <= budget) target = want;
    else if (run.strategy === "single" && Math.min(budget * LIST_MAX, want) > before.excluded) target = budget * LIST_MAX;
    if (target === null) return { done: false, held: h.held, want };
    plan = { at: h.at, started: new Date().toISOString(), held: h.held, whole: want, want: target, count: 0, cursor: null, end: false, slots: [] };
  }
  const install = () => {
    const finished = plan.count >= plan.want || plan.end;
    if (finished || !before.lists.length || plan.count >= before.excluded) {
      const set = { slots: plan.slots, at: plan.at, hi: plan.slots[0]?.parts[0]?.hi ?? null, partial: !(finished && plan.want >= plan.whole), made_at: plan.started };
      ctx.progress = { ...ctx.progress, list_set: set };
    }
  };
  let refused = null;
  for (let left = budget; plan.count < plan.want && !plan.end && left > 0; left--) {
    const take = Math.min(LIST_MAX, plan.want - plan.count);
    const { rows } = await pool.query(CHUNK_SQL, [demo, plan.at, plan.cursor?.[0] ?? null, plan.cursor?.[1] ?? null, take + 1]);
    if (!rows.length) {
      plan = { ...plan, end: true };
      break;
    }
    const people = rows.slice(0, take);
    const more = rows.length > take;
    const got = await newList(ctx, people.map((r) => r.id));
    if (got.refused) {
      refused = got.refused;
      break;
    }
    const lo = more ? keyOf(rows[take]) : null;
    const slot = { id: got.id, made: new Date().toISOString(), parts: [{ lo, hi: keyOf(people[0]), n: people.length }] };
    plan = { ...plan, slots: [...plan.slots, slot], count: plan.count + people.length, cursor: lo, end: !more };
    ctx.progress = { ...ctx.progress, list_build: plan, ...logList(ctx) };
    install();
    await savePosition(ctx);
  }
  const finished = plan.count >= plan.want || plan.end;
  ctx.progress = { ...ctx.progress, list_build: finished ? undefined : plan };
  install();
  return { done: finished && plan.want >= plan.whole, held: plan.held, want: plan.whole, refused, resumed: Boolean(build) && finished };
}

/**
 * Asks AI Ark to leave out the people already bought: the most recent up to
 * 10 × 10,000, as far as today's list budget allows. The run's set is brought
 * up to date (roll), or made from the start when there is none (rebuild).
 *
 * progress.lists_short says the lists fall short of what they should leave
 * out. A single run carries on with a note, because it checks the registry
 * before buying. An export run does not post, because those people would be
 * bought again.
 */
async function buildLists(ctx) {
  const { pool, run } = ctx;
  const before = leftOut(ctx.progress);
  const logged = (ctx.progress.lists_log ?? []).length;
  const budget = Math.max(0, LIST_BUDGET - (await listsMadeToday(pool, run.mode)));
  const build = ctx.progress.list_build;
  let out;
  if (build && Date.now() - Date.parse(build.started) < LIST_REFRESH_MS) {
    out = await rebuild(ctx, budget, build);
  } else {
    // A start too old to finish: its lists are near their end.
    if (build) ctx.progress = { ...ctx.progress, list_build: undefined };
    const set = await bestSet(ctx);
    out = set ? await roll(ctx, set, budget) : { scratch: "no lists yet" };
    if (out.scratch) {
      if (set) ctx.log?.(`AI Ark run ${run.id.slice(0, 8)}: exclusion lists made from the start (${out.scratch})`);
      out = await rebuild(ctx, budget, null);
    }
  }
  const use = inUse(ctx.progress);
  const short = !out.done;
  const note = out.refused
    ? `AI Ark refused an exclusion list (${out.refused}); the rest are left out.`
    : short
      ? out.need
        ? `Not enough exclusion lists left today (AI Ark allows ${LISTS_PER_DAY} a day): ${fmt(out.need)} more are needed to leave out everyone already bought and ${fmt(out.budget)} are left, so people bought before may come back.`
        : `Not enough exclusion lists left today (AI Ark allows ${LISTS_PER_DAY} a day): they cover ${fmt(use.excluded)} of the ${fmt(out.want)} people they should, so people bought before may come back.`
      : use.excluded < out.held
        ? `Left out the ${fmt(use.excluded)} most recently bought of ${fmt(out.held)} people (AI Ark takes 100,000 a search).`
        : null;
  // Lists leaving out other people change what a search returns, so a single run's page number
  // means nothing any more. A list made again with the same people changes nothing.
  const changed = leftOut(ctx.progress) !== before;
  ctx.progress = {
    ...ctx.progress,
    lists: use.lists,
    lists_at: use.lists_at,
    lists_through: ctx.progress.list_set?.at ?? null,
    excluded: use.excluded,
    lists_new: undefined,
    lists_short: short,
    lists_note: note,
    ...(changed && run.strategy === "single" ? { page: 0 } : {}),
  };
  await savePosition(ctx);
  const n = (ctx.progress.lists_log ?? []).length - logged;
  if (n) ctx.log?.(`AI Ark run ${run.id.slice(0, 8)}: ${n} exclusion list${n === 1 ? "" : "s"} made, ${fmt(use.excluded)} people left out`);
  // People registered while a start that was cut short waited still need their list.
  if (out.resumed) await buildLists(ctx);
}

// ── single: Preview pages + Export Single per new person ────────────────────

const endReason = (p) =>
  p.capped?.length ? "Reached AI Ark's limit of 10,000 matches per search" : "No more matches";

/**
 * Whether another run of this mode holds an export job, and this run's spend.
 * That job's people reach the registry only when it is read, so until then
 * neither a new job's lists nor a single run's registry check can leave them
 * out, and whatever two runs share would be paid for twice.
 */
async function otherJob(ctx) {
  const { rows: [r] } = await ctx.pool.query(
    `SELECT r.credits_used::float8 AS used,
            EXISTS (SELECT 1 FROM aiark_runs q
                     WHERE q.id <> r.id AND q.mode = r.mode AND ${HAS_WORK} AND jsonb_typeof(q.progress->'job') = 'object') AS busy
       FROM aiark_runs r WHERE r.id = $1`,
    [ctx.run.id]
  );
  return r;
}

/** What a Preview person's company shows, as the keyword check reads it. */
function previewCompany(item) {
  const f = personInputs(item);
  return { company: f.company ?? "", industry: f.company_industry ?? "", description: f.company_description ?? "" };
}

/** Database checks run at once over a Preview page (each ~0.1 s, never cached). */
const DB_CHECK_THREADS = 4;

/** Runs fn over items, `threads` at a time. */
async function mapLimit(items, threads, fn) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(threads, items.length) }, lane));
}

/**
 * Whether the database already holds someone a Preview shows, before anything is
 * bought for them: the People runs' own check (client-checks.mjs lead_lookup) by
 * first name, masked last name and company. A Preview has no email and no
 * domain, so it is the name-and-company match. Someone held, bounced or on the
 * never-contact list is not bought (user decision 2026-12-11): about a third
 * of a Preview page was found in an earlier sample. Returns null when nobody
 * matches.
 */
async function heldInDatabase(pool, item) {
  const f = personInputs(item);
  const look = await CLIENT_ACTIONS.lead_lookup.run({
    inputs: { email: "", verdict: "Not found", first_name: f.first_name ?? "", last_name: f.last_name ?? "", full_name: "", company: f.company ?? "", domain: "" },
    db: pool,
  });
  if (look.status === "error") throw new Error(`The database check failed: ${look.note ?? "no details"}`);
  const v = look.status === "done" ? look.value : null;
  if (!v) return null;
  if (v.never_contact) return "never_contact";
  if (v.bounced) return "bounced";
  return v.lead_id || v.in_bison ? "held" : null;
}

async function sliceSingle(ctx) {
  const { run } = ctx;
  if ((ctx.progress.chunk ?? 0) >= run.requests.length) return { done: endReason(ctx.progress) };
  // Waits, with no attempt counted, while another run's export job is unread.
  // The worker works one slice at a time, so a job posted between two of this
  // run's slices is seen here before the next page is bought.
  if ((await otherJob(ctx)).busy) return { wait: OTHER_JOB_WAIT_MS, hold: true };
  if (listsStale(ctx.progress)) await buildLists(ctx);
  const p = ctx.progress;
  const chunk = p.chunk ?? 0;
  const page = p.page ?? 0;
  if ((page + 1) * PAGE_MAX > SEARCH_CAP) {
    // AI Ark pages through 10,000 matches per search at most. Going deeper would
    // take excluding everyone seen and starting over; a run stops at the cap
    // instead, short of its size if it must, and its stop reason says so.
    ctx.progress = { ...p, chunk: chunk + 1, page: 0, capped: [...(p.capped ?? []), chunk] };
    await savePosition(ctx);
    return { more: true };
  }
  // The spending brake holds inside a page too: no call is made that could take
  // the run past it (a Preview page or a found email costs 1 credit).
  const ceiling = spendCeiling(run);
  if (ctx.spent + 1 > ceiling) return { stop: brakeReason(run, ctx.spent) };

  const res = await ctx.client.preview(run.requests[chunk], { page, size: PAGE_MAX, lists: p.lists });
  await addCredits(ctx, 1);
  const matches = { ...(p.matches ?? {}), [chunk]: res.totalElements };

  const ids = res.content.map((x) => x?.id).filter(Boolean);
  const { rows } = ids.length
    ? await ctx.pool.query(
        `SELECT person_id, run_id, people_run_id, email, email_status, record FROM aiark_people WHERE person_id = ANY($1::text[])`,
        [ids]
      )
    : { rows: [] };
  // Already in this run's table (a page repeated after a crash) / bought by an earlier run /
  // bought only by a people run of the Companies tab, which this run copies free (D43).
  const pipelineOnly = new Map(rows.filter((x) => x.run_id == null && x.people_run_id != null).map((x) => [x.person_id, x]));
  const mine = new Set(rows.filter((x) => x.run_id === run.id).map((x) => x.person_id));
  const held = new Set(rows.filter((x) => x.run_id !== run.id && !pipelineOnly.has(x.person_id)).map((x) => x.person_id));
  let skipped = 0;
  let lostInARow = 0;
  let stopping = false;
  let braked = false;
  const keywords = keywordsOfRun(run);
  let keywordSkipped = 0;
  const sizeBands = sizeBandsOfRun(run);
  let sizeSkipped = 0;
  // The database check, free, before the loop: everyone on the page who could
  // still be bought (not this run's, not bought before, not a free copy, and
  // past the size and keyword checks), DB_CHECK_THREADS at a time. A failed
  // check throws before anything is bought; the run backs off and tries again.
  const inDatabase = new Map();
  await mapLimit(
    res.content.filter((it) => it?.id && !mine.has(it.id) && !held.has(it.id) && !pipelineOnly.has(it.id) &&
      !(sizeBands && sizeCheck(it, sizeBands)) && !(keywords.length && companyKeywordHit(previewCompany(it), keywords))),
    DB_CHECK_THREADS,
    async (it) => {
      const why = await heldInDatabase(ctx.pool, it);
      if (why) inDatabase.set(it.id, why);
    }
  );
  let dbSkipped = 0;
  for (const item of res.content) {
    if (ctx.pulled >= run.size_requested) break;
    if (!item?.id || mine.has(item.id)) continue;
    if (held.has(item.id)) {
      skipped++;
      continue;
    }
    if (ctx.shouldStop()) {
      stopping = true;
      break;
    }
    // Company size N/A: the search asked for any size, so someone at a company of a
    // known size outside the bands, or with no company, is passed over as a search
    // with the bands would have: not copied, not bought (the Preview shows the size).
    if (sizeBands && sizeCheck(item, sizeBands)) {
      sizeSkipped++;
      continue;
    }
    const bought = pipelineOnly.get(item.id);
    if (bought) {
      // Free: the registry's record and email, written as this run's own (the registry row becomes this run's).
      const inputs = {
        ...inputsOf(bought.record ?? item, sizeBands),
        ...(bought.email ? { email: String(bought.email).toLowerCase() } : {}),
        ...(bought.email_status ? { email_status: String(bought.email_status) } : {}),
      };
      await writePerson(ctx, { inputs, credits: 0 });
      mine.add(item.id);
      continue;
    }
    // Every keyword the run keeps, sent to AI Ark or not, before anything is bought for the person.
    if (keywords.length && companyKeywordHit(previewCompany(item), keywords)) {
      keywordSkipped++;
      continue;
    }
    // Already in the database (held, bounced or never contact): not bought, not
    // registered, so a later page or run meets them again and checks again.
    if (inDatabase.has(item.id)) {
      dbSkipped++;
      continue;
    }
    if (ctx.spent + 1 > ceiling) {
      braked = true;
      break;
    }
    let got;
    try {
      got = await ctx.client.exportSingle(item.id);
      lostInARow = 0;
    } catch (e) {
      if (!(e instanceof AiArkError) || (e.kind !== "network" && e.kind !== "server")) throw e;
      // The answer is gone and AI Ark may have charged for it. The person stays
      // unregistered, so a later run can buy them; an outage is rethrown so the
      // run backs off instead of walking the page.
      ctx.progress = { ...ctx.progress, lost_answers: (ctx.progress.lost_answers ?? 0) + 1 };
      if (++lostInARow >= LOST_ANSWERS_MAX) throw e;
      continue;
    }
    // No email: AI Ark sends nothing (and charges nothing), so the row keeps
    // what Preview showed — the last name stays masked.
    await writePerson(ctx, { inputs: got.found ? inputsOf(got.person, sizeBands) : inputsOf(item, sizeBands), credits: got.credits });
    held.add(item.id);
  }
  if (skipped) {
    await ctx.pool.query(`UPDATE aiark_runs SET skipped_held = skipped_held + $2 WHERE id = $1`, [run.id, skipped]);
  }
  // Counted once the page is behind the run (a page repeated after a stop counts its skips then).
  const kw = {
    ...(keywordSkipped ? { keyword_skipped: Number(ctx.progress.keyword_skipped ?? 0) + keywordSkipped } : {}),
    ...(sizeSkipped ? { size_skipped: Number(ctx.progress.size_skipped ?? 0) + sizeSkipped } : {}),
    ...(dbSkipped ? { db_skipped: Number(ctx.progress.db_skipped ?? 0) + dbSkipped } : {}),
  };
  if (braked) {
    ctx.progress = { ...ctx.progress, matches, ...kw };
    return { stop: brakeReason(run, ctx.spent) };
  }
  if (stopping) {
    // The page repeats on resume; the registry skips everyone it already bought.
    ctx.progress = { ...ctx.progress, matches };
    return { wait: 0 };
  }

  const lastPage = res.content.length < PAGE_MAX || (page + 1) * PAGE_MAX >= res.totalElements;
  ctx.progress = { ...ctx.progress, matches, ...kw, ...(lastPage ? { chunk: chunk + 1, page: 0 } : { page: page + 1 }) };
  await savePosition(ctx);
  if (ctx.pulled >= run.size_requested) return { done: null };
  if (lastPage && chunk + 1 >= run.requests.length) return { done: endReason(ctx.progress) };
  return { more: true };
}

// ── export: async jobs, read by polling ─────────────────────────────────────

/**
 * When AI Ark may have taken a submission whose answer never arrived: from
 * when it was sent until its answer was lost (the POST may first have waited
 * out several 429s), with two minutes either side for the clocks. A crash
 * mid-POST leaves no lost_at, so then the window is around the send alone.
 */
const adoptFrom = (job) => Date.parse(job.submitting_at) - ADOPT_WINDOW_MS;
const adoptUntil = (job) => Date.parse(job.lost_at ?? job.submitting_at) + ADOPT_WINDOW_MS;

/**
 * The submissions that could be this job's: made within its window, the same
 * size, not refunded, and not any run's already.
 */
async function adoptionCandidates(ctx, job) {
  const subs = await ctx.client.exportSubmissions({ size: 100 });
  const near = subs.filter((s) => {
    const at = Date.parse(s.created);
    return s.trackId && !s.fullyRefunded && Number(s.requestSize) === job.size && at >= adoptFrom(job) && at <= adoptUntil(job);
  });
  if (!near.length) return [];
  const { rows } = await ctx.pool.query(
    `SELECT t.id FROM unnest($1::text[]) AS t(id)
      WHERE NOT EXISTS (SELECT 1 FROM aiark_runs r WHERE r.progress->'track_ids' ? t.id OR r.progress #>> '{job,track_id}' = t.id)`,
    [near.map((s) => s.trackId)]
  );
  return rows.map((r) => r.id);
}

/**
 * Does AI Ark list this job as refunded? Newest first, so older ones can be
 * ruled out. The row's own flag decides, not the filter: a yes here buys again.
 */
async function refundedAtAiArk(ctx, job) {
  const since = Date.parse(job.submitted_at ?? job.submitting_at) - 3600_000;
  for (let page = 0; page < REFUND_LOOKUP_PAGES; page++) {
    const subs = await ctx.client.exportSubmissions({ page, size: 100, fullyRefunded: true });
    if (subs.some((s) => s.trackId === job.track_id && s.fullyRefunded === true)) return true;
    if (subs.length < 100 || subs.some((s) => Date.parse(s.created) < since)) return false;
  }
  return false;
}

/** AI Ark answered 403 or 404 for a held job. A 404 never buys anything by itself: only a refund does. */
async function lostJob(ctx, e) {
  const { job } = ctx.progress;
  if (e.kind === "refunded" || (await refundedAtAiArk(ctx, job))) return resubmit(ctx, e);
  const read = ctx.pulled - (job.pulled_at_submit ?? ctx.pulled);
  return {
    fail: `AI Ark no longer has export ${job.track_id} and does not show it as refunded. ${fmt(read)}${job.total == null ? "" : ` of its ${fmt(job.total)}`} people were read before it went, and it was not bought again.`,
  };
}

/** A refunded job: its price comes off, and what is still owed goes out again, leaving out everyone already written. */
async function resubmit(ctx, e) {
  const { run } = ctx;
  const { job } = ctx.progress;
  const resubmits = (ctx.progress.resubmits ?? 0) + 1;
  const next = { ...ctx.progress, job: null, resubmits, last_refund: e.message };
  const w = await writeRun(
    ctx,
    `UPDATE aiark_runs SET credits_used = credits_used - $3, progress = $4, claimed_at = now()
      WHERE id = $1 AND claim_token = $2 RETURNING status`,
    [run.id, run.claim_token, job.charged ? job.price ?? 0 : 0, next]
  );
  if (!w) throw new LostClaim();
  ctx.progress = next;
  if (w.status === "cancelled") throw new Cancelled();
  if (resubmits > 3) return { fail: `AI Ark refunded this run's export ${resubmits} times in a row (${e.message})` };
  ctx.log?.(`AI Ark run ${run.id.slice(0, 8)}: ${e.message} — submitting again`);
  return { wait: 5_000 };
}

async function sliceExport(ctx) {
  const { run } = ctx;
  let p = ctx.progress;
  const chunk = p.chunk ?? 0;
  let job = p.job ?? null;
  if (!job && chunk >= run.requests.length) return { done: "No more matches" };

  // A submission whose answer never arrived: adopt it if AI Ark has it.
  if (job && !job.track_id) {
    const found = await adoptionCandidates(ctx, job);
    if (found.length > 1) {
      return { stop: `The answer to this run's export never arrived, and AI Ark shows ${found.length} exports that could be it: ${found.join(", ")}. Nothing more was sent; an operator needs to check which is ours.` };
    }
    if (found.length) {
      job = { ...job, track_id: found[0], submitted_at: job.submitting_at, adopted: true };
    } else if (Date.now() < adoptUntil(job)) {
      return { wait: EXPORT_POLL_MS, hold: true };
    } else {
      job = null; // never reached AI Ark: submit again
    }
    ctx.progress = p = { ...p, job, ...(job ? { track_ids: [...(p.track_ids ?? []), job.track_id] } : {}) };
    await savePosition(ctx);
    if (!job && run.attempts >= MAX_ATTEMPTS) return { fail: `Gave up after ${run.attempts} tries: ${run.last_error ?? "AI Ark did not take the export"}` };
  }

  if (!job) {
    const remaining = run.size_requested - ctx.pulled;
    if (remaining <= 0) return { done: null };
    const hook = webhookFor(run.mode, ctx.env);
    if (!hook.url) return { fail: hook.why };
    // One unread export job per mode: two jobs out at once can't leave out each
    // other's people, so whatever they share is paid for twice. This comes
    // before the lists, which must include the people the other job brings in.
    const { used, busy } = await otherJob(ctx);
    if (busy) return { wait: OTHER_JOB_WAIT_MS, hold: true };
    const size = Math.min(remaining, EXPORT_MAX);
    if (used + size > spendCeiling(run)) return { stop: brakeReason(run, used) };
    await buildLists(ctx);
    p = ctx.progress;
    if (p.lists_short) {
      return { stop: `The day's exclusion list budget ran out, so this run stopped rather than pay again for people already bought. A later run can carry on. ${p.lists_note ?? ""}`.trim() };
    }
    job = { submitting_at: new Date().toISOString(), size, chunk, pulled_at_submit: ctx.pulled };
    ctx.progress = p = { ...p, job };
    await savePosition(ctx);
    let started;
    try {
      started = await ctx.client.exportStart(run.requests[chunk], { size: job.size, lists: p.lists, webhook: hook.url });
    } catch (e) {
      // Refused outright (400/402/401): nothing was bought. Lost answer: AI Ark
      // may have taken it at any moment until now (lost_at, saved by the
      // release), and the next slice looks for it before sending anything again.
      if (e instanceof AiArkError && (e.kind === "network" || e.kind === "server")) {
        ctx.progress = { ...p, job: { ...job, lost_at: new Date().toISOString() } };
        return { wait: EXPORT_POLL_MS, error: e };
      }
      ctx.progress = { ...p, job: null };
      await savePosition(ctx);
      throw e;
    }
    if (started.empty) {
      // Taken as no matches here (see exportStart): on to the next location group.
      ctx.progress = { ...p, job: null, chunk: chunk + 1 };
      await savePosition(ctx);
      return chunk + 1 >= run.requests.length ? { done: "No more matches" } : { more: true };
    }
    job = { ...job, track_id: started.trackId, submitted_at: new Date().toISOString() };
    ctx.progress = p = { ...p, job, track_ids: [...(p.track_ids ?? []), started.trackId] };
    await savePosition(ctx);
    return { wait: Math.min(EXPORT_POLL_MS, 5_000) };
  }

  if (!job.done_at) {
    let st;
    try {
      st = await ctx.client.exportStatus(job.track_id);
    } catch (e) {
      if (e instanceof AiArkError && (e.kind === "refunded" || e.kind === "expired")) return lostJob(ctx, e);
      throw e;
    }
    if (st.state !== "DONE") {
      if (waitedTooLong(job)) return { fail: notRead(job) };
      ctx.progress = { ...p, job: { ...job, state: st.state, total: st.total, found: st.found } };
      await savePosition(ctx);
      return { wait: EXPORT_POLL_MS };
    }
    // The job's price, from AI Ark's own count: 0.5 for everyone exported and
    // 0.5 for each email found. Recorded once, with the cursor, in one write,
    // and kept on the job so a refund can take it off again.
    const price = job.charged ? job.price : 0.5 * st.total + 0.5 * st.found;
    const priced = { ...job, state: "DONE", total: st.total, found: st.found, done_at: new Date().toISOString(), page: job.page ?? 0, charged: true, price };
    const next = { ...p, job: priced };
    const w = await writeRun(
      ctx,
      `UPDATE aiark_runs SET credits_used = credits_used + $3, progress = $4, claimed_at = now()
        WHERE id = $1 AND claim_token = $2 RETURNING status`,
      [run.id, run.claim_token, job.charged ? 0 : price, next]
    );
    if (!w) throw new LostClaim();
    ctx.progress = p = next;
    job = priced;
  }

  let res;
  try {
    res = await ctx.client.exportResults(job.track_id, { page: job.page ?? 0, size: PAGE_MAX });
  } catch (e) {
    if (e instanceof AiArkError && (e.kind === "refunded" || e.kind === "expired")) return lostJob(ctx, e);
    if (e instanceof AiArkError && e.kind === "not_ready") {
      if (waitedTooLong(job)) return { fail: notRead(job) };
      ctx.progress = { ...p, job: { ...job, done_at: null } };
      await savePosition(ctx);
      return { wait: EXPORT_POLL_MS };
    }
    throw e;
  }
  // Emails AI Ark is still checking: this page waits a while, then is written
  // with what it has. Past the job's limit no page waits at all, so the wait
  // can't cost the pages after it.
  if (res.content.some((x) => String(x?.email?.state ?? "").toUpperCase() === "PROCESSING")) {
    const since = job.page_wait_since ?? new Date().toISOString();
    if (Date.now() - Date.parse(since) < PROCESSING_WAIT_MS && !waitedTooLong(job)) {
      if (!job.page_wait_since) {
        ctx.progress = p = { ...p, job: { ...job, page_wait_since: since } };
        await savePosition(ctx);
      }
      return { wait: PROCESSING_POLL_MS };
    }
  }

  const ids = res.content.map((x) => x?.id).filter(Boolean);
  const { rows } = ids.length
    ? await ctx.pool.query(
        `SELECT person_id, pulled_at, run_id FROM aiark_people WHERE person_id = ANY($1::text[]) AND run_id IS DISTINCT FROM $2 AND ${TAB_HELD}`,
        [ids, run.id]
      )
    : { rows: [] };
  const before = new Map(rows.map((x) => [x.person_id, x]));
  const sizeBands = sizeBandsOfRun(run);
  const people = [];
  for (const item of res.content) {
    if (!item?.id) continue;
    const prev = before.get(item.id);
    const pulledBefore = prev ? `Bought ${new Date(prev.pulled_at).toISOString().slice(0, 10)}${prev.run_id ? ` (run ${String(prev.run_id).slice(0, 6)})` : ""}` : null;
    // Paid for with the job (above), not per person.
    people.push({ inputs: inputsOf(item, sizeBands), credits: 0, pulledBefore });
  }
  if (people.length) {
    if (ctx.shouldStop()) return { wait: 0 }; // the page is read again on resume
    await writePage(ctx, people);
  }

  const lastPage = res.last || !res.content.length;
  if (!lastPage) {
    ctx.progress = { ...p, job: { ...job, page: (job.page ?? 0) + 1, page_wait_since: null } };
    await savePosition(ctx);
    return { more: true };
  }
  // The job is read. Fewer people than asked, or nobody this run didn't already
  // have, means this location group is used up: asking again would only pay again.
  const added = ctx.pulled - (job.pulled_at_submit ?? ctx.pulled);
  const usedUp = (job.total ?? 0) < job.size || added === 0;
  const nextChunk = usedUp ? chunk + 1 : chunk;
  ctx.progress = { ...p, job: null, chunk: nextChunk, jobs_done: (p.jobs_done ?? 0) + 1, resubmits: 0 };
  await savePosition(ctx);
  if (ctx.pulled >= run.size_requested) return { done: null };
  if (nextChunk >= run.requests.length) return { done: "No more matches" };
  return { more: true };
}

// ── One slice ───────────────────────────────────────────────────────────────

/**
 * Claims one due run, works one slice of it and lets go. Returns the run's id
 * when one was worked, null when nothing was due.
 *
 * `clientFor(mode)` replaces aiArkFor (tests use it to inject faults).
 * `shouldStop()` is checked between people: when it turns true the slice lets
 * go of the run at once (a run that ends then skips its closing balance), so
 * a restart need not wait out the lease.
 */
export async function advanceOneRun({ pool, env = process.env, log = () => {}, clientFor = null, maxPagesPerSlice = 1, shouldStop = () => false }) {
  const run = await claimRun(pool);
  if (!run) return null;
  const got = clientFor ? await clientFor(run.mode) : await aiArkFor(run.mode, { env, db: pool });
  // spent: the run's credits_used as the slice's own writes return it, for the spending brake.
  const ctx = { pool, env, log, run, client: got.client, progress: run.progress ?? {}, pulled: run.pulled, spent: Number(run.credits_used), shouldStop };

  if (!got.client) {
    if (ctx.progress.job) {
      await holdJob(ctx, got.why);
      return run.id;
    }
    await pool.query(
      `UPDATE aiark_runs SET status = CASE WHEN status = 'running' THEN 'error' ELSE status END, last_error = $3,
              finished_at = coalesce(finished_at, now()), claim_token = NULL, claimed_at = NULL
        WHERE id = $1 AND claim_token = $2`,
      [run.id, run.claim_token, got.why]
    );
    log(`AI Ark run ${run.id.slice(0, 8)}: ${got.why}`);
    return run.id;
  }

  try {
    // A weekly top-up run (filters.topup) is cancelled before any paid call once
    // its client can no longer receive: a churn date within 15 days, a status
    // other than Active, off the Groups tab, no group, no usable places
    // (fn_client_receive_block, migration 132). A run someone started by hand
    // is never stopped here. A job AI Ark has taken is paid for and still read.
    if (run.status === "running" && isTopupRunFilters(run.filters)) {
      const { rows: [r] } = await pool.query(`SELECT public.fn_client_receive_block($1) AS block`, [run.client_tag]);
      if (r?.block) {
        const why = `Cancelled: ${run.client_tag} can no longer get top-up leads (${r.block}).`;
        if (!ctx.progress.job) {
          await finish(ctx, { status: "cancelled", stopReason: why });
          return run.id;
        }
        await pool.query(
          `UPDATE aiark_runs SET status = 'cancelled', stop_reason = $3 WHERE id = $1 AND claim_token = $2 AND status = 'running'`,
          [run.id, run.claim_token, why]
        );
        log(`AI Ark run ${run.id.slice(0, 8)}: ${why} Its export is paid for, so it is still read.`);
      }
    }
    if (run.credits_before == null) {
      // The balance is for the record only: a run never waits on it (a bad key fails the first real call).
      const before = await ctx.client.credits().catch(() => null);
      if (before != null) {
        await pool.query(`UPDATE aiark_runs SET credits_before = $3 WHERE id = $1 AND claim_token = $2`, [run.id, run.claim_token, before]);
      }
    }
    // A job in hand is read whatever the count or the spend: reading is free and the job is paid for.
    if (!ctx.progress.job) {
      if (ctx.pulled >= run.size_requested) {
        await finish(ctx, { status: "done" });
        return run.id;
      }
      if (Number(run.credits_used) >= spendCeiling(run)) {
        await finish(ctx, { status: "stopped", stopReason: brakeReason(run, Number(run.credits_used)) });
        return run.id;
      }
      // A pull a client run started (filters.client_run, P4) stops under the new-lead batches' lowest AI Ark
      // balance (min_balance, 10,000 as seeded), read free before each slice. A pull started by hand has no floor.
      if (clientRunIdOf(run)) {
        const { rows: [nl] } = await pool.query(`SELECT value FROM enrich_settings WHERE key = $1`, [NEW_LEAD_SETTING_KEY]);
        const floor = newLeadBatchesFrom(nl?.value ?? null).min_balance;
        const balance = floor > 0 ? await ctx.client.credits().catch(() => null) : null;
        // A failed read buys one more slice at most (the next slice reads again, and AI Ark's own out-of-credits
        // answer still stops the pull), but say so, so reads that keep failing are seen.
        if (floor > 0 && balance == null) log(`run ${run.id}: AI Ark balance not read, the lead runs' floor of ${fmt(floor)} not checked this slice`);
        if (balance != null && Number(balance) < floor) {
          await finish(ctx, { status: "stopped", stopReason: `AI Ark's balance (${fmt(balance)} credits) is under the lead runs' minimum of ${fmt(floor)}, so nothing more was bought.` });
          return run.id;
        }
      }
    }

    let out = { more: true };
    for (let i = 0; i < maxPagesPerSlice && out.more && !shouldStop(); i++) {
      out = run.strategy === "export" ? await sliceExport(ctx) : await sliceSingle(ctx);
    }
    if (out.fail) {
      await finish(ctx, { status: "error", lastError: out.fail });
    } else if (out.stop) {
      await finish(ctx, { status: "stopped", stopReason: out.stop });
    } else if (out.done !== undefined) {
      await finish(ctx, { status: "done", stopReason: out.done });
    } else if (out.error) {
      // A lost export answer: the next slice looks for the job first, and the
      // tries run out there, once it is clear AI Ark has nothing of ours.
      const attempts = run.attempts + 1;
      await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: out.error.message });
    } else if (out.hold) {
      await release(ctx, { inMs: out.wait, attempts: run.attempts, lastError: run.last_error });
    } else {
      await release(ctx, { inMs: out.wait ?? 0, attempts: 0 });
    }
  } catch (e) {
    if (e instanceof LostClaim) {
      log(`AI Ark run ${run.id.slice(0, 8)}: claim lost mid-slice (reclaimed elsewhere) — stopped`);
    } else if (e instanceof Unread) {
      log(`AI Ark run ${run.id.slice(0, 8)}: ${e.message}, and the run could not be read back — left as it is until its lease runs out`);
    } else if (e instanceof Cancelled) {
      await finish(ctx, { status: "cancelled" });
    } else if (ctx.progress.job) {
      await holdJob(ctx, e?.message ?? e);
    } else if (e instanceof AiArkError && e.kind === "credits") {
      await finish(ctx, { status: "stopped", stopReason: "The AI Ark account ran out of credits" });
    } else if (e instanceof AiArkError && e.kind === "key") {
      await finish(ctx, { status: "error", lastError: e.message });
    } else if (e instanceof AiArkError && !e.retryable && e.kind !== "pending_cap") {
      await finish(ctx, { status: "error", lastError: e.message });
    } else {
      const attempts = run.attempts + 1;
      const msg = String(e?.message ?? e).slice(0, 300);
      if (attempts >= MAX_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${attempts} tries: ${msg}` }).catch(() => {});
      else await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: msg }).catch(() => {});
      log(`AI Ark run ${run.id.slice(0, 8)}: ${msg} (try ${attempts} of ${MAX_ATTEMPTS})`);
    }
  }
  return run.id;
}
