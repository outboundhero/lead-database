// Company pulls (the Companies tab): one aiark_company_runs row per pull,
// worked a slice at a time by the enrichment worker (scripts/enrich-worker.mjs)
// beside the people runs (runs.mjs), into the client's Companies (pipeline)
// table on the Clay tab (enrich_tables.template = 'companies_v2', compiled from
// the original Clay columns: company-template-v2.mjs). The worker's row loop
// then works each company: the office in the area and the client's rules, the
// database checks, the website, the general emails and their inbox rows.
//
// A slice does one thing, in this order across the pull:
//   1. copy  up to 1,000 companies from the registry (aiark_companies): bought
//            before, for any client, with an office in this client's places,
//            passing its company filters, not in its table yet. Free, and they
//            count toward the pull's size.
//   2. lists leave out what is held: AI Ark exclusion lists (company_id, free)
//            of the registry companies in this client's places and of those
//            any of its pulls bought, newest first, at most 10 x 10,000, within
//            the 50 lists a day people runs also spend (listsMadeToday).
//   3. buy   one page of Company Search (up to 100 companies, 0.1 credit each),
//            written in one statement: rows, input cells, registry entries,
//            the pull's counters and cursor.
//
// Paying twice for a company: the registry copy, then the lists, keep a pull
// from buying what any pull bought. Past them (more than 100,000 ids, or no
// list budget) AI Ark may return one again: it is paid again, written once
// (ON CONFLICT), marked in its pulled_before cell (the "Paid for again"
// column) and counted in bought_before.
//
// One search pages through 10,000 records at most. At that point the pull
// makes its lists again, now leaving out what it bought, and starts the search
// over; with no list budget left it moves on to the next search instead and
// records the cap.
//
// Crash and cancel: a slice holds the pull with a claim token and a 10-minute
// lease; cursor writes are fenced on it. A page whose write never committed is
// bought again on resume (at most 10 credits); its companies still go in once.
// A page write that committed but whose answer was lost is not counted twice:
// each page carries an id the run records (progress.last_page). A cancel means
// no new paid call: it is seen before each page.
//
// Spending brake: before each page, at that page's full price, the pull stops
// rather than pass ceil(size x 0.125) + searches + 2 credits. It also stops
// when AI Ark's balance, read free before each page, is under
// company_pipeline.min_balance. A page whose
// answer was lost (a network error or a 5xx) may have been charged: it counts
// against the brake at full price, the pull backs off, and 3 in a row stop it.
//
// LinkedIn pulls (source 'linkedin', migration 128) take the same slices, with
// the places and keywords of the client's LinkedIn settings (the route passes
// the made-up rules linkedinTargeting() builds, and filters.linkedin):
//   - the copy takes registry companies whose head office is in those places
//     (aiark_companies.hq_keys, filled from the record when first read);
//   - every row they write carries hq_only ("true": client_office judges the
//     head office alone) and linkedin_run (client_exclusions also checks the
//     pull's excluded keywords, all of them, sent to AI Ark or not);
//   - one row per company: a LinkedIn pull leaves a company already in the
//     table as it is, while an AI Ark pull that takes a company a LinkedIn
//     pull wrote (its copy matches it, or AI Ark returns it) clears those two
//     inputs and queues the row again, so any office in the area counts.
//
// Every match, in parts: one pull holds at most 10,000 companies (the
// size_requested CHECK, COMPANY_PART_MAX), and the settings' largest pull
// (company_pipeline.max_pull_size) is the size of one part. A pull of more, up
// to COMPANY_SERIES_MAX, starts as part 1 of a chain of ordinary pulls tied by
// progress.series = { id, part, total, before, spent, part_size }: the part
// size is fixed when the pull starts, before and spent are what the earlier
// parts pulled and spent. When a part has pulled its whole size and the chain
// wants more, the finish that ends it queues the next part in the same
// transaction (finishAndQueue), under the client's pull lock, taken first (the
// start route and the cancel take it too, so a cancel lands wholly before or
// after a hand-off and is never missed). The next part has the same table,
// filters and searches, starts from the search and offset the part reached,
// and keeps its exclusion lists while AI Ark still has them (without them the
// search starts again from the top). It does its own free registry copy again:
// copy_after is the last company looked at, not the last one copied. A cancel
// (of any part: the whole chain), a stop, an error, no search left, company
// pulls switched off or the client off their list (for a LinkedIn pull, the
// LinkedIn switch too), AI Ark's balance under the minimum, or another pull of
// the client ends the chain, with the reason on the finished part. A part that
// would search from the top while today's lists can't leave out what is held
// stops rather than pay again for companies already bought.
//
// Client runs (P4, migration 155): a pull a client run starts keeps the run in
// filters.client_run (createCompanyRun's clientRun; its next parts copy it),
// and every row it writes, or queues again when it takes over a LinkedIn
// pull's row, carries the run's id in enrich_rows.client_run_id. A pull with
// no client run writes its rows exactly as before.

import { randomUUID } from "node:crypto";
import { AiArkError, clip, COMPANY_PRICE, LIST_MAX, LISTS_PER_DAY, LISTS_PER_REQUEST, PAGE_MAX, SEARCH_CAP } from "./client.mjs";
import { companyHqKeys, companyMatch, companyPlaceKeys, companySpendCeiling, matchesCompanyFilters } from "./company-filters.mjs";
import { LINKEDIN_LABELS } from "./linkedin-labels.mjs";
import { aiArkFor, LEASE_MIN, LIST_BUDGET, LIST_LIFE_MS, LIST_REFRESH_MS, listsMadeToday } from "./runs.mjs";
import { CLIENT_RUN_FILTER_KEY, clientRunIdOf, clientRunLink } from "../client-runs/link.mjs";
import { geoFor } from "../enrich/client-checks.mjs";
import { COMPANY_SEARCH_KEYS, companyInputs, SOURCE_BOUGHT, SOURCE_COPIED } from "../enrich/company-template.mjs";
import { COMPANY_INPUT_KEYS_V2 } from "../enrich/company-template-v2.mjs";
import { readSettings, settingsFrom } from "../enrich/settings.mjs";
import { ensurePipelineTables } from "../enrich/templates.mjs";

/** Where a company pull's companies come from: AI Ark's Company Search for the client's rules, or its LinkedIn settings. */
export const COMPANY_SOURCES = Object.freeze(["ai_ark", "linkedin"]);
/** The most companies one pull (one part) holds: aiark_company_runs.size_requested takes 1 to 10,000 (migration 124). */
export const COMPANY_PART_MAX = 10_000;
/**
 * The most companies one pull may ask for, in parts. AI Ark's exclusion lists
 * leave out at most 100,000 companies a search (10 lists of 10,000), so past
 * that a pull could pay again for companies it bought itself.
 */
export const COMPANY_SERIES_MAX = 100_000;
const MAX_ATTEMPTS = 6;
const BACKOFF_MAX_MS = 15 * 60_000;
const COPY_BATCH = 1_000; // registry companies looked at per slice
const WRITE_CHUNK = 100; // companies per write statement
const LOST_PAGES_MAX = 3; // lost answers in a row before the pull stops
const LISTS_RETRY_MS = 3600_000; // a list build that fell short is tried again at most hourly
const WRITE_RETRIES = 3;
const WRITE_RETRY_MS = 500;
const PLAIN = /^[\x20-\x7e]*$/; // the cells kept when Postgres refuses a company's values

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n).toLocaleString("en-US");
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const backoffMs = (attempts) => Math.min(30_000 * 2 ** (attempts - 1), BACKOFF_MAX_MS);

/** What a pull has spent, counting pages whose answer was lost at full price. */
const spentOf = (ctx) => round2(ctx.spent + Number(ctx.progress.lost_credits ?? 0));
const ceilingOf = (run) => companySpendCeiling(run.size_requested, run.requests.length);
const brakeReason = (run, used) =>
  `Stopped by the pull's spending brake: ${fmt(used)} credits used (pages whose answer was lost count at full price) against a limit of ${fmt(ceilingOf(run))} for ${fmt(run.size_requested)} companies. The next page could pass it, so nothing more was bought.`;

// ── The client's template table ─────────────────────────────────────────────

/**
 * The client's Companies (pipeline) table, with its General and People
 * tables, made on its first pull and brought up to date on every pull: their
 * columns are compiled from the client's variant of the Clay originals
 * (ensurePipelineTables, templates.mjs). Refuses a client that still has a
 * companies_v1 table (RetiredV1Table, D24) and raises OriginalsMissing while the
 * originals are not loaded; the route answers 409 to both. Rows already worked
 * are not re-run.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db  a client inside the caller's transaction
 * @param {string} tag
 * @param {{ settings?: import("../enrich/settings.mjs").PipelineSettings | null }} [opts]
 * @returns {Promise<{ id: string, created: boolean, tables: { companies: string, inboxes: string, people: string }, variant: string }>}
 */
export async function ensureTemplateTable(db, tag, { settings = null } = {}) {
  const t = await ensurePipelineTables(db, tag, { settings });
  return { id: t.companies, created: t.created.companies, tables: { companies: t.companies, inboxes: t.inboxes, people: t.people }, variant: t.variant };
}

// ── Creating a pull (called by POST /api/companies/runs inside its transaction) ──

/**
 * Brings the client's template table up to date (or makes it), then creates
 * the pull's two sources (bought, and copied free from the registry) and the
 * queued aiark_company_runs row. What the registry copy matches is worked out
 * here from the client's rules and the request's company filters, and kept on
 * the pull as filters.copy, so the copy asks for what AI Ark is asked for.
 *
 * A LinkedIn pull (source "linkedin") passes the made-up rules its requests
 * were built from (`targeting`: linkedinTargeting(effective)) instead: the copy
 * matches those places, by head office (copy.hq); its bought source is kind
 * linkedin; and `filters.linkedin` (linkedinRunFilters(effective), from the
 * route) must hold the keywords' whole union, which every row's exclusion
 * check reads after the pull.
 *
 * `progress` is the pull's starting cursor: part 1 of a pull in parts carries
 * its chain there (seriesStart's progress), and its sources say "part 1".
 *
 * `clientRun` ({ id, step }) is the client run that starts the pull, kept in
 * filters.client_run: the rows the pull writes carry its id. Left out (a
 * manager's pull), nothing about the pull changes.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db  a client inside the caller's transaction
 * @param {{ tag: string, mode: "live" | "demo", size: number, filters: object, requests: object[],
 *           matchCount?: number | null, createdBy?: string | null, source?: "ai_ark" | "linkedin", targeting?: object | null,
 *           progress?: object | null, clientRun?: { id: string, step: string } | null }} opts
 *   filters: what the tab showed (versions, report, notes; for LinkedIn, filters.linkedin); requests: the search bodies
 * @returns {Promise<{ id: string, table_id: string, status: string } & Record<string, unknown>>} the aiark_company_runs row
 */
export async function createCompanyRun(db, {
  tag, mode, size, filters, requests, matchCount = null, createdBy = null, source = "ai_ark", targeting = null, progress = null, clientRun = null,
}) {
  if (!COMPANY_SOURCES.includes(source)) throw new Error(`A company pull's source is ai_ark or linkedin, not "${source}"`);
  const link = clientRunLink(clientRun);
  const linkedin = source === "linkedin";
  if (linkedin && !targeting) throw new Error("A LinkedIn pull needs the rules its search was built from (linkedinTargeting)");
  if (linkedin && !Array.isArray(filters?.linkedin?.keywords?.union)) {
    throw new Error("A LinkedIn pull needs its settings in filters.linkedin (linkedinRunFilters), with the excluded keywords checked after the pull");
  }
  const table = await ensureTemplateTable(db, tag);
  let rules = targeting;
  if (!linkedin) {
    const { rows: [t] } = await db.query(`SELECT include_locations, exclude_locations FROM client_targeting WHERE client_tag = $1`, [tag]);
    rules = t ?? null;
  }
  const { geo } = await geoFor(db);
  const copy = companyMatch({ targeting: rules ?? null, request: requests?.[0], geo });
  if (linkedin) copy.hq = true;
  return insertPull(db, {
    tag, mode, size, tableId: table.id, filters: { ...(filters ?? {}), copy, ...(link ? { [CLIENT_RUN_FILTER_KEY]: link } : {}) },
    requests, matchCount, createdBy, source, progress,
  });
}

/**
 * A pull's two sources (what it buys, and what it copies free from the
 * registry) and its queued aiark_company_runs row, in an existing table. A part
 * of a pull in parts says which part in its sources' labels and meta.
 */
async function insertPull(db, { tag, mode, size, tableId, filters, requests, matchCount, createdBy, source, progress }) {
  const id = randomUUID();
  const linkedin = source === "linkedin";
  const series = seriesOf(progress);
  const part = series ? ` · part ${series.part}` : "";
  const chain = series ? { series: series.id, part: series.part } : {};
  const demo = mode === "demo" ? " (made-up companies)" : "";
  const { rows: [bought] } = await db.query(
    `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [tableId, linkedin ? "linkedin" : "ai_ark", `${linkedin ? LINKEDIN_LABELS.companyPull : "AI Ark company pull"}${part}${demo}`, JSON.stringify({ run_id: id, mode, size, ...chain }), createdBy]
  );
  const { rows: [copied] } = await db.query(
    `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'registry', $2, $3, $4) RETURNING id`,
    [tableId, `Copied from earlier pulls (no charge)${part}`, JSON.stringify({ run_id: id, mode, ...chain }), createdBy]
  );
  const { rows: [run] } = await db.query(
    `INSERT INTO aiark_company_runs (id, client_tag, mode, size_requested, table_id, source_id, registry_source_id, filters, requests,
                                     match_count, created_by, source, progress)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [id, tag, mode, size, tableId, bought.id, copied.id, JSON.stringify(filters ?? {}), JSON.stringify(requests), matchCount, createdBy, source, JSON.stringify(progress ?? {})]
  );
  return run;
}

// ── Pulls in parts ──────────────────────────────────────────────────────────

/**
 * The size of one part of a pull: the settings' largest pull
 * (company_pipeline.max_pull_size), at most COMPANY_PART_MAX.
 *
 * @param {number} maxPullSize
 * @returns {number}
 */
export function companyPartSize(maxPullSize) {
  const n = Math.floor(Number(maxPullSize));
  return Number.isFinite(n) && n >= 1 ? Math.min(COMPANY_PART_MAX, n) : 1;
}

/**
 * How a pull of `size` companies starts: in one part when `partSize` holds it,
 * else as part 1 of a chain, with the progress that ties the parts together
 * (createCompanyRun's `progress`). The part size is kept in the chain, so a
 * change to the settings' largest pull never changes a pull already going.
 *
 * @param {number} size  companies asked for, 1 to COMPANY_SERIES_MAX
 * @param {number} partSize  companyPartSize() of the settings' largest pull
 * @returns {{ size: number, progress: { series: { id: string, part: number, total: number, before: number, spent: number, part_size: number } } | null }}
 */
export function seriesStart(size, partSize) {
  if (size <= partSize) return { size, progress: null };
  return { size: partSize, progress: { series: { id: randomUUID(), part: 1, total: size, before: 0, spent: 0, part_size: partSize } } };
}

/** The chain a pull is a part of (progress.series), or null for a pull in one part. */
function seriesOf(progress) {
  const s = progress?.series;
  if (!s || typeof s !== "object") return null;
  const whole = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
  return typeof s.id === "string" && s.id !== "" && whole(s.part, 1, COMPANY_SERIES_MAX) && whole(s.total, 1, COMPANY_SERIES_MAX) &&
    whole(s.before, 0, COMPANY_SERIES_MAX) && whole(s.part_size, 1, COMPANY_PART_MAX) && Number.isFinite(Number(s.spent ?? 0))
    ? s
    : null;
}

// ── Queue ───────────────────────────────────────────────────────────────────

const HAS_WORK = `q.status IN ('queued', 'running')`;

async function claimRun(pool) {
  const { rows } = await pool.query(
    `UPDATE aiark_company_runs r
        SET claim_token = $1, claimed_at = now(), started_at = coalesce(r.started_at, now()), status = 'running'
      WHERE r.id = (
        SELECT q.id FROM aiark_company_runs q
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

/** Is any company pull due now? (The worker's drain-and-exit mode asks.) */
export async function companyRunDue(pool) {
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM aiark_company_runs q WHERE ${HAS_WORK} AND q.next_run_at <= now()
                     AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $1))) AS due`,
    [LEASE_MIN]
  );
  return rows[0].due;
}

class LostClaim extends Error {}
class Cancelled extends Error {}
/** A write failed and the pull could not be read back: what its row holds is unknown, so nothing is written over it. */
class Unread extends Error {}

/** Saves the cursor (fenced). A cancel stops the slice here, before anything more is bought. */
async function savePosition(ctx) {
  const { rows } = await ctx.pool.query(
    `UPDATE aiark_company_runs SET progress = $3, claimed_at = now() WHERE id = $1 AND claim_token = $2 RETURNING status`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress]
  );
  if (!rows[0]) throw new LostClaim();
  if (rows[0].status === "cancelled") throw new Cancelled();
}

async function release(ctx, { inMs = 0, attempts = 0, lastError = null } = {}) {
  await ctx.pool.query(
    `UPDATE aiark_company_runs SET claim_token = NULL, claimed_at = NULL, progress = $3, attempts = $4, last_error = $5,
            next_run_at = now() + make_interval(secs => $6)
      WHERE id = $1 AND claim_token = $2`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress, attempts, lastError, inMs / 1000]
  );
}

// The write every pull ends with, fenced on the claim. A cancelled pull stays cancelled.
const FINISH_SQL = `UPDATE aiark_company_runs
        SET status = CASE WHEN status = 'running' THEN $3 ELSE status END,
            stop_reason = coalesce($4, stop_reason),
            last_error = CASE WHEN $3 IN ('done', 'stopped') THEN $5 ELSE coalesce($5, last_error) END,
            progress = $6, credits_after = coalesce($7, credits_after),
            finished_at = coalesce(finished_at, now()), claim_token = NULL, claimed_at = NULL
      WHERE id = $1 AND claim_token = $2
      RETURNING status, pulled, from_registry, source_id, registry_source_id, stop_reason, credits_used::float8 AS credits_used`;

/**
 * Ends the pull. A cancelled pull stays cancelled. Its sources get their counts.
 *
 * A part of a pull in parts that ends done with no stop reason has pulled its
 * whole size, so its finish may queue the next part (finishAndQueue). A pool
 * with no connect() (a test's stand-in) can't open a transaction: the finish
 * is then written alone, and no next part is queued.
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
  const series = status === "done" && !stopReason ? seriesOf(ctx.progress) : null;
  const { row: r, next, why } = series && typeof ctx.pool.connect === "function"
    ? await finishAndQueue(ctx, params, series, creditsAfter)
    : { row: (await ctx.pool.query(FINISH_SQL, params)).rows[0], next: null, why: null };
  if (r?.source_id) {
    await ctx.pool.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, Number(ctx.progress.bought ?? 0), r.pulled - r.from_registry]);
  }
  if (r?.registry_source_id) {
    await ctx.pool.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [r.registry_source_id, r.from_registry]);
  }
  const reason = stopReason ?? why;
  const s = next?.progress?.series;
  const queued = s
    ? `; part ${s.part} queued as pull ${next.id.slice(0, 8)} (${fmt(next.size_requested)} companies; ${fmt(s.before)} of ${fmt(s.total)} pulled so far)`
    : "";
  ctx.log?.(`${pullName(ctx.run)} ${ctx.run.id.slice(0, 8)}: ${r?.status ?? "?"}${reason ? `: ${reason}` : ""}${lastError ? ` (${lastError})` : ""}${queued}`);
  return r?.status;
}

/**
 * The finish of a part of a pull in parts, and the next part, in one
 * transaction: the next part exists exactly when the finish does, so a crash
 * between the two can neither end the chain nor queue a part twice. The
 * client's pull lock comes first, before the finish (the start route and the
 * cancel take it too): a cancel then lands wholly before this hand-off, and
 * the finish leaves the part cancelled, or wholly after it, and cancels the
 * part just queued. The next part is queued only when the finish leaves the
 * part done with no stop reason (still held, never cancelled) and the chain
 * short of its total, and only when nextPartRefused() finds nothing against
 * it. A next part that can't be made never costs the finish: its savepoint is
 * rolled back, and the finished part's stop_reason says why.
 */
async function finishAndQueue(ctx, params, series, balance) {
  const { run } = ctx;
  const c = await ctx.pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('aiark-company-run:' || $1))`, [run.client_tag]);
    const { rows: [row] } = await c.query(FINISH_SQL, params);
    const done = series.before + Number(row?.pulled ?? 0);
    let next = null;
    let why = null;
    if (row?.status === "done" && row.stop_reason == null && done < series.total) {
      if ((ctx.progress.search ?? 0) >= run.requests.length) {
        // Every search is used up, so a next part could only find nothing.
        why = endReason(ctx.progress, run.requests.length);
      } else {
        await c.query("SAVEPOINT company_next_part");
        try {
          why = await nextPartRefused(c, run, balance);
          if (!why) {
            const spent = round2(Number(series.spent ?? 0) + Number(row.credits_used ?? 0));
            next = await insertPull(c, {
              tag: run.client_tag,
              mode: run.mode,
              size: Math.min(series.total - done, series.part_size),
              tableId: run.table_id,
              filters: run.filters,
              requests: run.requests,
              matchCount: run.match_count,
              createdBy: run.created_by,
              source: run.source ?? "ai_ark",
              progress: nextPartProgress(ctx.progress, series, done, spent),
            });
          }
          await c.query("RELEASE SAVEPOINT company_next_part");
        } catch (e) {
          await c.query("ROLLBACK TO SAVEPOINT company_next_part");
          next = null;
          why = `The next part could not be queued: ${String(e?.message ?? e).slice(0, 300)}`;
        }
      }
      if (why) await c.query(`UPDATE aiark_company_runs SET stop_reason = $2 WHERE id = $1`, [run.id, why]);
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

/**
 * Why the next part of a pull in parts may not be queued now, or null, read
 * inside the hand-off's transaction: company pulls switched off or the client
 * off their list (a LinkedIn pull also needs the LinkedIn switch and its
 * list), AI Ark's balance under the pipeline's minimum, or another pull of the
 * client going. A balance the finish could not read (or did not, as the
 * worker stops) stops nothing here: the next part reads it again, free,
 * before each page it buys.
 */
async function nextPartRefused(c, run, balance) {
  const tag = run.client_tag;
  const { rows } = await c.query(`SELECT key, value FROM enrich_settings`);
  const s = settingsFrom(rows);
  if (!s.company_pipeline.enabled) return "The next part wasn't queued: company pulls are switched off.";
  if (!s.flagOn("company_pipeline", tag)) return `The next part wasn't queued: ${tag} is not on the company pulls' client list.`;
  if (run.source === "linkedin") {
    if (!s.linkedin_sources?.enabled) return "The next part wasn't queued: LinkedIn searches are switched off.";
    if (!s.flagOn("linkedin_sources", tag)) return `The next part wasn't queued: ${tag} is not on the LinkedIn searches' client list.`;
  }
  const floor = s.company_pipeline.min_balance;
  if (floor > 0 && balance != null && Number(balance) < floor) {
    return `The next part wasn't queued: AI Ark's balance (${fmt(balance)} credits) is under the pipeline's minimum of ${fmt(floor)}.`;
  }
  const { rows: active } = await c.query(
    `SELECT 1 FROM aiark_company_runs WHERE client_tag = $1 AND id <> $2 AND status IN ('queued', 'running') LIMIT 1`,
    [tag, run.id]
  );
  if (active.length) return "The next part wasn't queued: this client already had another pull going.";
  return null;
}

/**
 * The next part's starting cursor: its place in the chain, where the search
 * got to (the search, its offset, the matches, the searches capped and
 * started over), and the exclusion lists while AI Ark still has them. Lists
 * AI Ark has dropped are not handed on, and the search then starts again from
 * the top: new lists change what it returns. Never the list log
 * (listsMadeToday() would count it twice), the free copy's cursor (the next
 * part copies again: copy_after is the last company looked at, not the last
 * one copied, so carrying it could skip companies the lists also leave out),
 * the page counters, lost pages or the last page's id.
 */
function nextPartProgress(p, series, done, spent) {
  const alive = listsAlive(p);
  return {
    series: { id: series.id, part: series.part + 1, total: series.total, before: done, spent, part_size: series.part_size },
    search: p.search ?? 0,
    offset: alive ? (p.offset ?? 0) : 0,
    ...(p.matches ? { matches: p.matches } : {}),
    ...(p.capped ? { capped: p.capped } : {}),
    ...(p.restarts ? { restarts: p.restarts } : {}),
    ...(alive
      ? { lists: p.lists ?? [], lists_at: p.lists_at, excluded: Number(p.excluded ?? 0), lists_note: p.lists_note ?? null, lists_short: Boolean(p.lists_short) }
      : {}),
  };
}

// ── Writing companies ───────────────────────────────────────────────────────

/** Text with no lone half of a surrogate pair and no NUL, which Postgres refuses inside jsonb. */
function sane(v) {
  if (typeof v === "string") return v.toWellFormed().replace(/\u0000/g, "");
  if (Array.isArray(v)) return v.map(sane);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sane(x)]));
  return v;
}

/** The record the registry keeps: everything but technologies, funding and the logo. */
export function trimRecord(record) {
  const { technologies, financial, ...rest } = record ?? {};
  void technologies;
  const out = { ...rest };
  if (out.summary && typeof out.summary === "object") {
    const { logo, ...summary } = out.summary;
    void logo;
    out.summary = summary;
  }
  if (financial && typeof financial === "object") {
    const { funding, ...fin } = financial;
    void funding;
    if (Object.keys(fin).length) out.financial = fin;
  }
  return sane(out);
}

/** AI Ark's last_updated as a date, or null when it isn't one. */
function dateOf(v) {
  const s = String(v ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}

/** How a pull is named in the worker's log. */
const pullName = (run) => (run?.source === "linkedin" ? "LinkedIn company pull" : "AI Ark company pull");

/**
 * One company as the write statement takes it, with the table's own tag as its
 * client_tag input (C#9); a LinkedIn pull's row also hq_only and linkedin_run.
 */
function companyRow(record, { source, pulledBefore = null, geo = null, clientTag, linkedinRun = null }, plain = false) {
  const inputs = {
    ...companyInputs(record, { source, pulledBefore }),
    client_tag: String(clientTag ?? ""),
    ...(linkedinRun ? { hq_only: "true", linkedin_run: String(linkedinRun) } : {}),
  };
  const cells = {};
  for (const k of COMPANY_INPUT_KEYS_V2) {
    const v = inputs[k];
    if (v && (!plain || k === "aiark_id" || PLAIN.test(String(v)))) cells[k] = clip(String(v).replace(/\u0000/g, ""), 5_000);
  }
  const trimmed = trimRecord(record);
  return {
    company_id: String(record.id),
    row_key: `aiark:${record.id}`,
    search: clip(COMPANY_SEARCH_KEYS.map((k) => cells[k]).filter(Boolean).join(" ").toLowerCase(), 2_000),
    cells,
    record: plain ? JSON.parse(JSON.stringify(trimmed).replace(/[^\x20-\x7e]/g, "?")) : trimmed,
    name: cells.company ?? null,
    domain: cells.domain ?? null,
    place_keys: geo ? companyPlaceKeys(record, geo) : [],
    hq_keys: geo ? companyHqKeys(record, geo) : null,
    updated: dateOf(record.last_updated),
  };
}

/**
 * Rows a LinkedIn pull wrote that an AI Ark pull now takes too: their hq_only
 * and linkedin_run inputs cleared (any office counts, the client's own terms
 * only) and the rows queued again, preempting a pass already under way (its
 * paid answers are remembered, so the new pass reuses them).
 */
async function clearLinkedin(db, rowIds, clientRunId = null) {
  if (!rowIds.length) return 0;
  const { rows } = await db.query(
    `WITH d AS (DELETE FROM enrich_cells WHERE row_id = ANY($1::bigint[]) AND column_key IN ('hq_only', 'linkedin_run') RETURNING 1)
     UPDATE enrich_rows
        SET run_status = 'queued', next_run_at = now(), attempts = 0, claim_token = NULL, claimed_at = NULL, last_error = NULL, updated_at = now()${
          clientRunId ? ", client_run_id = $2::uuid" : ""}
      WHERE id = ANY($1::bigint[])
     RETURNING id`,
    clientRunId ? [rowIds, clientRunId] : [rowIds]
  );
  return rows.length;
}

// The pull's write. Stamped (a pull a client run started) it also writes the
// run's id ($13) on the rows it inserts or takes over; unstamped it is the
// statement every pull has always written.
const writeSql = (stamp) => `
  WITH st AS (
    SELECT status, claim_token = $2 AS held, (progress->>'last_page') IS NOT DISTINCT FROM $8::text AS repeat
      FROM aiark_company_runs WHERE id = $1 FOR UPDATE
  ), x AS (
    SELECT * FROM jsonb_to_recordset($5::jsonb)
           AS x(company_id text, row_key text, search text, cells jsonb, record jsonb, name text, domain text,
                place_keys text[], hq_keys text[], updated date)
  ), r AS (
    INSERT INTO enrich_rows (table_id, source_id, row_key, search_text${stamp ? ", client_run_id" : ""})
    SELECT $3::uuid, $4::uuid, x.row_key, x.search${stamp ? ", $13::uuid" : ""} FROM x
    ON CONFLICT (table_id, row_key) DO NOTHING
    RETURNING id, row_key
  ), c AS (
    INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
    SELECT r.id, kv.key, $3::uuid, 'done', to_jsonb(kv.value), left(kv.value, 300)
      FROM r JOIN x ON x.row_key = r.row_key CROSS JOIN LATERAL jsonb_each_text(x.cells) AS kv
    RETURNING 1
  ), g AS (
    INSERT INTO aiark_companies (company_id, demo, run_id, name, domain, place_keys, hq_keys, record, aiark_updated)
    SELECT x.company_id, $6::boolean, $1::uuid, x.name, x.domain, coalesce(x.place_keys, '{}'::text[]), x.hq_keys, x.record, x.updated
      FROM x WHERE $7::boolean
    ON CONFLICT (company_id) DO NOTHING
    RETURNING 1
  ), lk AS (
    SELECT e.id FROM x JOIN enrich_rows e ON e.table_id = $3::uuid AND e.row_key = x.row_key
     WHERE $12::boolean AND EXISTS (SELECT 1 FROM enrich_cells h WHERE h.row_id = e.id AND h.column_key = 'hq_only')
  ), dl AS (
    DELETE FROM enrich_cells d WHERE d.row_id IN (SELECT id FROM lk) AND d.column_key IN ('hq_only', 'linkedin_run')
    RETURNING 1
  ), rq AS (
    UPDATE enrich_rows q
       SET run_status = 'queued', next_run_at = now(), attempts = 0, claim_token = NULL, claimed_at = NULL, last_error = NULL, updated_at = now()${
         stamp ? ", client_run_id = $13::uuid" : ""}
     WHERE q.id IN (SELECT id FROM lk)
    RETURNING q.id
  ), u AS (
    UPDATE aiark_company_runs q
       SET pulled = q.pulled + (SELECT count(*) FROM r)::int,
           from_registry = q.from_registry + CASE WHEN $7::boolean THEN 0 ELSE (SELECT count(*) FROM r)::int END,
           bought_before = q.bought_before + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $9::int END,
           credits_used = q.credits_used + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $10::numeric END,
           progress = CASE WHEN (SELECT held FROM st) AND $11::jsonb IS NOT NULL THEN $11::jsonb ELSE q.progress END,
           claimed_at = CASE WHEN q.claim_token = $2 THEN now() ELSE q.claimed_at END
     WHERE q.id = $1
    RETURNING q.pulled, q.credits_used
  )
  SELECT (SELECT held FROM st) AS held, (SELECT status FROM st) AS status, (SELECT count(*) FROM r)::int AS inserted,
         (SELECT count(*) FROM g)::int AS registered, (SELECT pulled FROM u) AS pulled, (SELECT credits_used::float8 FROM u) AS used,
         (SELECT count(*) FROM rq)::int AS taken_over`;
const WRITE_SQL = writeSql(false);
const WRITE_SQL_STAMPED = writeSql(true);

/**
 * Companies into the client's table (and, for a bought page, the registry),
 * with the pull's counters and cursor, in one statement. Everything is written
 * even if the claim was lost, since a bought page is paid for by then, and ON
 * CONFLICT keeps a repeat harmless; the cursor moves only while the claim is
 * held. pageId makes a page count once: a retry of a write that committed adds
 * no credits and no "bought before" again.
 */
async function writeOnce(ctx, { companies, sourceId, register, credits = 0, boughtBefore = 0, pageId = null, progress = null }) {
  // An AI Ark pull's bought page takes over the rows a LinkedIn pull wrote for the same companies.
  const takeOver = register && ctx.run.source !== "linkedin";
  const params = [
    ctx.run.id, ctx.run.claim_token, ctx.run.table_id, sourceId, JSON.stringify(companies), ctx.run.mode === "demo", register,
    pageId, boughtBefore, credits, progress === null ? null : JSON.stringify(progress), takeOver,
  ];
  const { rows: [r] } = ctx.clientRunId
    ? await ctx.pool.query(WRITE_SQL_STAMPED, [...params, ctx.clientRunId])
    : await ctx.pool.query(WRITE_SQL, params);
  ctx.pulled = r.pulled;
  ctx.spent = r.used;
  if (r.held && progress) ctx.progress = progress;
  if (!r.held) throw new LostClaim();
  return r;
}

/**
 * A bought page lives only in memory until it is written, so a failed write is
 * tried again. A value Postgres refuses (SQLSTATE class 22) is refused every
 * time: the companies then go in with only their plain-text cells. If the
 * write can't be made, the pull's row is read back, so what is released is
 * what the database holds, not the copy in memory.
 */
async function writeCompanies(ctx, args, build) {
  let plain = false;
  for (let tries = 0; ; tries++) {
    try {
      return await writeOnce(ctx, { ...args, companies: build(plain) });
    } catch (e) {
      if (e instanceof LostClaim || e instanceof Cancelled) throw e;
      if (/^22/.test(String(e?.code ?? "")) && !plain) {
        plain = true;
        continue;
      }
      if (tries < WRITE_RETRIES) {
        await sleep(WRITE_RETRY_MS * (tries + 1));
        continue;
      }
      let row;
      try {
        ({ rows: [row] } = await ctx.pool.query(
          `SELECT progress, pulled, credits_used::float8 AS used FROM aiark_company_runs WHERE id = $1 AND claim_token = $2`,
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
}

// ── 1. The registry copy ────────────────────────────────────────────────────

/**
 * An AI Ark pull's copy also takes over the rows a LinkedIn pull wrote in this
 * table for companies it would copy (an office in its places, its company
 * filters): their head-office-only judgement and LinkedIn keywords are
 * cleared and they are queued again. Nothing happens in a table with no
 * LinkedIn rows. Free; idempotent.
 */
async function takeOverLinkedinRows(ctx, copy, geo) {
  const { run, pool } = ctx;
  const { rows } = await pool.query(
    `SELECT h.row_id::bigint AS row_id, c.record
       FROM enrich_cells h
       JOIN enrich_rows e ON e.id = h.row_id
       JOIN aiark_companies c ON c.company_id = substr(e.row_key, 7) AND c.demo = $3
      WHERE h.table_id = $1 AND h.column_key = 'hq_only' AND e.row_key LIKE 'aiark:%' AND c.place_keys && $2::text[]`,
    [run.table_id, copy.include, run.mode === "demo"]
  );
  const ids = rows.filter((r) => matchesCompanyFilters(r.record, copy, geo)).map((r) => Number(r.row_id));
  const n = await clearLinkedin(pool, ids, ctx.clientRunId);
  if (n) ctx.progress = { ...ctx.progress, taken_over: Number(ctx.progress.taken_over ?? 0) + n };
}

async function sliceCopy(ctx) {
  const { run, pool } = ctx;
  const copy = run.filters?.copy;
  const p = ctx.progress;
  if (!copy?.include?.length) {
    ctx.progress = { ...p, copy_done: true };
    await savePosition(ctx);
    return { more: true };
  }
  const linkedin = run.source === "linkedin";
  const { geo } = await geoFor(pool);
  if (!linkedin) await takeOverLinkedinRows(ctx, copy, geo);
  // A LinkedIn pull copies companies headquartered in its places: hq_keys, filled here for rows bought before 128.
  const { rows } = await pool.query(
    linkedin
      ? `SELECT c.company_id, c.record, c.hq_keys
           FROM aiark_companies c
          WHERE c.demo = $1 AND (c.hq_keys && $2::text[] OR (c.hq_keys IS NULL AND c.place_keys && $2::text[])) AND c.company_id > $3
            AND NOT EXISTS (SELECT 1 FROM enrich_rows r WHERE r.table_id = $4 AND r.row_key = 'aiark:' || c.company_id)
          ORDER BY c.company_id
          LIMIT $5`
      : `SELECT c.company_id, c.record
           FROM aiark_companies c
          WHERE c.demo = $1 AND c.place_keys && $2::text[] AND c.company_id > $3
            AND NOT EXISTS (SELECT 1 FROM enrich_rows r WHERE r.table_id = $4 AND r.row_key = 'aiark:' || c.company_id)
          ORDER BY c.company_id
          LIMIT $5`,
    [run.mode === "demo", copy.include, ctx.progress.copy_after ?? "", run.table_id, ctx.copyBatch]
  );
  let looked = rows;
  if (linkedin) {
    const fill = rows.filter((r) => r.hq_keys == null).map((r) => ({ id: r.company_id, k: companyHqKeys(r.record, geo) }));
    if (fill.length) {
      await pool.query(
        `UPDATE aiark_companies c SET hq_keys = x.k FROM jsonb_to_recordset($1::jsonb) AS x(id text, k text[]) WHERE c.company_id = x.id AND c.hq_keys IS NULL`,
        [JSON.stringify(fill)]
      );
    }
    const filled = new Map(fill.map((f) => [f.id, f.k]));
    const include = new Set(copy.include);
    looked = rows.filter((r) => (r.hq_keys ?? filled.get(r.company_id) ?? []).some((k) => include.has(k)));
  }
  const room = Math.max(0, run.size_requested - ctx.pulled);
  const picked = looked.filter((r) => matchesCompanyFilters(r.record, copy, geo)).slice(0, room);
  for (let i = 0; i < picked.length; i += WRITE_CHUNK) {
    const chunk = picked.slice(i, i + WRITE_CHUNK);
    await writeCompanies(ctx, { sourceId: run.registry_source_id, register: false }, (plain) =>
      chunk.map((r) =>
        companyRow(
          { ...r.record, id: r.company_id },
          { source: linkedin ? LINKEDIN_LABELS.companyRowsCopied : SOURCE_COPIED, clientTag: run.client_tag, linkedinRun: linkedin ? run.id : null },
          plain
        )
      )
    );
  }
  const done = rows.length < ctx.copyBatch || ctx.pulled >= run.size_requested;
  ctx.progress = {
    ...ctx.progress,
    copy_after: rows.at(-1)?.company_id ?? p.copy_after ?? null,
    copy_done: done,
    copy_checked: (p.copy_checked ?? 0) + rows.length,
  };
  await savePosition(ctx);
  if (ctx.pulled >= run.size_requested) return { done: null };
  return { more: true };
}

// ── 2. Exclusion lists ──────────────────────────────────────────────────────

const listsAlive = (p) => Boolean(p.lists_at) && Date.now() - Date.parse(p.lists_at) < LIST_LIFE_MS;

/** Does the next slice make lists? At the start, when they are a day old, and when a search reached the cap. */
function listsDue(p) {
  if (p.cap_hit != null) return true;
  if (!p.lists_at) return true;
  const stale = Date.now() - Date.parse(p.lists_at) > LIST_REFRESH_MS;
  return stale && (!p.lists_tried || Date.now() - Date.parse(p.lists_tried) > LISTS_RETRY_MS);
}

/**
 * Asks AI Ark to leave out the companies already held for this client: the
 * registry companies with an office in its places and those any of its pulls
 * bought, newest first, up to 10 lists of 10,000, as far as today's budget
 * allows. Lists are made one at a time and saved as they are made, so a retry
 * carries on instead of spending the budget again. A list AI Ark refuses ends
 * the build with what was made; an error worth retrying is rethrown.
 */
async function sliceLists(ctx) {
  const { pool, client, run } = ctx;
  const p = ctx.progress;
  const demo = run.mode === "demo";
  const include = run.filters?.copy?.include ?? [];
  const made = await listsMadeToday(pool, run.mode);
  const budget = Math.max(0, LIST_BUDGET - made);
  const held = `demo = $1 AND pulled_at < $2::timestamptz
                AND (place_keys && $3::text[] OR run_id IN (SELECT id FROM aiark_company_runs WHERE client_tag = $4))`;

  let plan = p.lists_new && Date.now() - Date.parse(p.lists_new.started) < LIST_REFRESH_MS ? p.lists_new : null;
  if (!plan) {
    const { rows: [{ at }] } = await pool.query(`SELECT now()::text AS at`);
    const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM aiark_companies WHERE ${held}`, [demo, at, include, run.client_tag]);
    const want = Math.min(n, LISTS_PER_REQUEST * LIST_MAX);
    plan = { at, started: new Date().toISOString(), held: n, want, room: Math.min(want, budget * LIST_MAX), ids: [], count: 0 };
  }

  let refused = null;
  for (let left = budget; plan.count < plan.room && left > 0; left--) {
    const { rows } = await pool.query(
      `SELECT company_id FROM aiark_companies WHERE ${held} ORDER BY pulled_at DESC, company_id OFFSET $5 LIMIT $6`,
      [demo, plan.at, include, run.client_tag, plan.count, Math.min(LIST_MAX, plan.room - plan.count)]
    );
    if (!rows.length) break;
    let id;
    try {
      id = await client.createList(rows.map((x) => x.company_id), "company_id");
    } catch (e) {
      if (!(e instanceof AiArkError) || e.retryable || e.kind === "key" || e.kind === "credits") throw e;
      refused = e.message;
      break;
    }
    plan = { ...plan, ids: [...plan.ids, id], count: plan.count + rows.length };
    ctx.progress = { ...ctx.progress, lists_new: plan, lists_log: [...(ctx.progress.lists_log ?? []), new Date().toISOString()] };
    await savePosition(ctx);
  }

  const short = plan.count < plan.want;
  // A build cut short never replaces lists that still leave out more.
  const keepOld = listsAlive(p) && Number(p.excluded ?? 0) > plan.count;
  const lists = keepOld ? p.lists ?? [] : plan.ids;
  const excluded = keepOld ? Number(p.excluded) : plan.count;
  const note = refused
    ? `AI Ark refused an exclusion list (${refused}), so some companies bought before may be bought again.`
    : short
      ? `Not enough exclusion lists left today (AI Ark allows ${LISTS_PER_DAY} a day, shared with people pulls): they leave out ${fmt(excluded)} of the ${fmt(plan.want)} companies held, so some may be bought again.`
      : plan.want < plan.held
        ? `Left out the ${fmt(excluded)} most recently bought of ${fmt(plan.held)} companies held (AI Ark takes 100,000 a search).`
        : null;
  let next = {
    ...ctx.progress,
    lists,
    lists_at: keepOld ? p.lists_at : plan.started,
    lists_tried: new Date().toISOString(),
    lists_new: null,
    excluded,
    lists_short: short || Boolean(refused),
    lists_note: note,
  };
  if (p.cap_hit != null) {
    // The search went as deep as AI Ark allows. Start it over if the new lists
    // leave out everything held, this pull's own companies included; else move on.
    const s = p.cap_hit;
    const whole = !refused && !keepOld && plan.count >= plan.held;
    next = whole
      ? { ...next, cap_hit: null, search: s, offset: 0, restarts: { ...(p.restarts ?? {}), [s]: Number(p.restarts?.[s] ?? 0) + 1 } }
      : { ...next, cap_hit: null, search: s + 1, offset: 0, capped: [...(p.capped ?? []), s] };
  } else if (lists.join() !== (p.lists ?? []).join() && p.lists_at) {
    // New lists change what a search returns, so the current search starts over.
    next = { ...next, offset: 0 };
  }
  ctx.progress = next;
  await savePosition(ctx);
  // A part of a pull in parts searches from the top here, without the lists it
  // had (they are gone, or leave out less): with too few lists today to leave
  // out what is held, it stops rather than pay again for what was bought, as
  // the AI Ark tab's export pulls do (runs.mjs).
  if (next.lists_short && !keepOld && seriesOf(next)) {
    return {
      stop: `Not enough exclusion lists were left today to leave out the companies already bought (${fmt(excluded)} of ${fmt(plan.want)} left out), so this part stopped rather than pay for them again. A new pull can carry on tomorrow.`,
    };
  }
  return { more: true };
}

// ── 3. Buying a page ────────────────────────────────────────────────────────

/**
 * The page size at an offset: AI Ark pages by page x size, so a smaller last
 * page must divide the offset to start where the last one ended.
 */
export function pageSizeAt(offset, max) {
  if (max <= 1) return 1;
  if (offset === 0) return max;
  for (let s = max; s > 1; s--) if (offset % s === 0) return s;
  return 1;
}

const endReason = (p, searches) => {
  const n = p.capped?.length ?? 0;
  if (!n) return "No more matches";
  const which = searches === 1 ? "the search" : n === 1 ? "1 of the searches" : `${n} of the ${searches} searches`;
  return `Reached AI Ark's limit of 10,000 records in ${which}, with no exclusion lists left today to go deeper.${n < searches ? " The other searches ran out of matches." : ""}`;
};

async function sliceBuy(ctx) {
  const { run, pool } = ctx;
  const p = ctx.progress;
  const search = p.search ?? 0;
  if (search >= run.requests.length) return { done: endReason(p, run.requests.length) };
  const remaining = run.size_requested - ctx.pulled;
  if (remaining <= 0) return { done: null };
  const offset = p.offset ?? 0;
  if (offset >= ctx.searchCap) {
    ctx.progress = { ...p, cap_hit: search };
    await savePosition(ctx);
    return { more: true };
  }
  const size = pageSizeAt(offset, Math.min(PAGE_MAX, remaining, ctx.searchCap - offset));
  const price = round2(size * COMPANY_PRICE);
  const spent = spentOf(ctx);
  if (spent + price > ceilingOf(run) + 1e-9) return { stop: brakeReason(run, spent) };
  if (ctx.shouldStop()) return { wait: 0 };
  const floor = (await readSettings(pool)).company_pipeline.min_balance;
  if (floor > 0) {
    // Read free. A balance that can't be read stops nothing: a bad key fails the page itself.
    const balance = await ctx.client.credits().catch(() => null);
    if (balance != null && Number(balance) < floor) {
      return { stop: `AI Ark's balance (${fmt(balance)} credits) is under the pipeline's minimum of ${fmt(floor)}, so nothing more was bought.` };
    }
  }
  await savePosition(ctx); // a cancel is seen here, before anything is bought

  let res;
  try {
    res = await ctx.client.companySearch(run.requests[search], { page: offset / size, size, lists: p.lists ?? [] });
  } catch (e) {
    if (e instanceof AiArkError && (e.kind === "network" || e.kind === "server")) {
      // The answer is gone and AI Ark may have charged for the page.
      const lost = Number(p.lost_in_row ?? 0) + 1;
      ctx.progress = { ...p, lost_in_row: lost, lost_pages: Number(p.lost_pages ?? 0) + 1, lost_credits: round2(Number(p.lost_credits ?? 0) + price) };
      if (lost >= LOST_PAGES_MAX) {
        return { stop: `AI Ark's answer was lost ${lost} times in a row (${e.message}). Each of those pages may have been charged, so the pull stopped.` };
      }
      return { error: e };
    }
    throw e;
  }

  const content = res.content.filter((c) => c && typeof c === "object" && c.id);
  const ids = [...new Set(content.map((c) => String(c.id)))];
  const { rows: prior } = ids.length
    ? await pool.query(`SELECT company_id, pulled_at, run_id FROM aiark_companies WHERE company_id = ANY($1::text[])`, [ids])
    : { rows: [] };
  const before = new Map(prior.map((x) => [x.company_id, x]));
  const { geo } = await geoFor(pool);
  const linkedin = run.source === "linkedin";
  const seen = new Set();
  const unique = content.filter((c) => !seen.has(String(c.id)) && seen.add(String(c.id)));
  const lastPage = res.content.length < size || offset + size >= res.totalElements;
  const next = {
    ...p,
    matches: { ...(p.matches ?? {}), [search]: res.totalElements },
    bought: Number(p.bought ?? 0) + res.content.length,
    pages: Number(p.pages ?? 0) + 1,
    lost_in_row: 0,
    ...(lastPage ? { search: search + 1, offset: 0 } : { offset: offset + size }),
  };
  const pageId = randomUUID();
  const w = await writeCompanies(
    ctx,
    { sourceId: run.source_id, register: true, credits: res.credits, boughtBefore: unique.filter((c) => before.has(String(c.id))).length, pageId, progress: { ...next, last_page: pageId } },
    (plain) =>
      unique.map((c) => {
        const prev = before.get(String(c.id));
        const pulledBefore = prev
          ? `Bought ${new Date(prev.pulled_at).toISOString().slice(0, 10)}${prev.run_id ? ` (pull ${String(prev.run_id).slice(0, 6)})` : ""}`
          : null;
        return linkedin
          ? companyRow(c, { source: LINKEDIN_LABELS.companyRows, pulledBefore, geo, clientTag: run.client_tag, linkedinRun: run.id }, plain)
          : companyRow(c, { source: SOURCE_BOUGHT, pulledBefore, geo, clientTag: run.client_tag }, plain);
      })
  );
  if (w.status === "cancelled") throw new Cancelled();
  if (ctx.pulled >= run.size_requested) return { done: null };
  if (lastPage && search + 1 >= run.requests.length) return { done: endReason(ctx.progress, run.requests.length) };
  return { more: true };
}

// ── One slice ───────────────────────────────────────────────────────────────

/**
 * Claims one due company pull, works one slice of it and lets go. Returns the
 * pull's id when one was worked, null when nothing was due.
 *
 * `clientFor(mode)` replaces aiArkFor (tests use it to inject faults);
 * `searchCap` lowers the 10,000-record cap for tests (with the demo's own
 * searchCap); `copyBatch` the registry companies looked at per slice.
 * `shouldStop()` turning true lets go of the pull before its next paid call.
 */
export async function advanceOneCompanyRun({
  pool, env = process.env, log = () => {}, clientFor = null, shouldStop = () => false, searchCap = SEARCH_CAP, copyBatch = COPY_BATCH,
}) {
  const run = await claimRun(pool);
  if (!run) return null;
  const got = clientFor ? await clientFor(run.mode) : await aiArkFor(run.mode, { env, db: pool });
  // spent: the pull's credits_used as its own writes return it, for the spending brake.
  // clientRunId: the client run that started the pull (filters.client_run), stamped on the rows it writes; null for a manager's pull.
  const ctx = {
    pool, env, log, run, client: got.client, progress: run.progress ?? {}, pulled: run.pulled, spent: Number(run.credits_used),
    shouldStop, searchCap, copyBatch, clientRunId: clientRunIdOf(run),
  };

  const why = !got.client ? got.why : !run.table_id ? "The client's Companies table was deleted, so the pull has nowhere to write" : null;
  if (why) {
    await pool.query(
      `UPDATE aiark_company_runs SET status = CASE WHEN status = 'running' THEN 'error' ELSE status END, last_error = $3,
              finished_at = coalesce(finished_at, now()), claim_token = NULL, claimed_at = NULL
        WHERE id = $1 AND claim_token = $2`,
      [run.id, run.claim_token, why]
    );
    log(`${pullName(run)} ${run.id.slice(0, 8)}: ${why}`);
    return run.id;
  }

  try {
    if (run.credits_before == null) {
      // The balance is for the record only: a pull never waits on it (a bad key fails the first real call).
      const before = await ctx.client.credits().catch(() => null);
      if (before != null) {
        await pool.query(`UPDATE aiark_company_runs SET credits_before = $3 WHERE id = $1 AND claim_token = $2`, [run.id, run.claim_token, before]);
      }
    }
    if (ctx.pulled >= run.size_requested) {
      await finish(ctx, { status: "done" });
      return run.id;
    }
    if (spentOf(ctx) >= ceilingOf(run)) {
      await finish(ctx, { status: "stopped", stopReason: brakeReason(run, spentOf(ctx)) });
      return run.id;
    }

    const out = !ctx.progress.copy_done ? await sliceCopy(ctx) : listsDue(ctx.progress) ? await sliceLists(ctx) : await sliceBuy(ctx);
    if (out.fail) {
      await finish(ctx, { status: "error", lastError: out.fail });
    } else if (out.stop) {
      await finish(ctx, { status: "stopped", stopReason: out.stop });
    } else if (out.done !== undefined) {
      await finish(ctx, { status: "done", stopReason: out.done });
    } else if (out.error) {
      const attempts = run.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${attempts} tries: ${out.error.message}` });
      else await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: out.error.message });
    } else {
      await release(ctx, { inMs: out.wait ?? 0, attempts: 0 });
    }
  } catch (e) {
    if (e instanceof LostClaim) {
      log(`${pullName(run)} ${run.id.slice(0, 8)}: claim lost mid-slice (reclaimed elsewhere), stopped`);
    } else if (e instanceof Unread) {
      log(`${pullName(run)} ${run.id.slice(0, 8)}: ${e.message}, and the pull could not be read back; left as it is until its lease runs out`);
    } else if (e instanceof Cancelled) {
      await finish(ctx, { status: "cancelled" });
    } else if (e instanceof AiArkError && e.kind === "credits") {
      await finish(ctx, { status: "stopped", stopReason: "The AI Ark account ran out of credits" });
    } else if (e instanceof AiArkError && (e.kind === "key" || !e.retryable)) {
      // 401/403: the key. 400: AI Ark refused the request, and charged nothing for it.
      await finish(ctx, { status: "error", lastError: e.message });
    } else {
      const attempts = run.attempts + 1;
      const msg = String(e?.message ?? e).slice(0, 300);
      if (attempts >= MAX_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${attempts} tries: ${msg}` }).catch(() => {});
      else await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: msg }).catch(() => {});
      log(`${pullName(run)} ${run.id.slice(0, 8)}: ${msg} (try ${attempts} of ${MAX_ATTEMPTS})`);
    }
  }
  return run.id;
}
