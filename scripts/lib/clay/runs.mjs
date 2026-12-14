// The Clay pulls' engine (migration 158's clay_runs): one slice at a time, by
// the enrichment worker's Clay loop (scripts/enrich-worker.mjs clayLoop), never
// sharing AI Ark's throttle. "Find Companies from LinkedIn (Clay)" is built
// here; "Find People from LinkedIn (Clay)" comes next.
//
// A slice claims one due pull under a 10-minute lease (claim_token; every
// cursor write is fenced on it), then, in this order:
//   1. a page whose answer was asked for while the last slice died (the
//      worker stopped between Clay's answer and our write: progress.inflight)
//      is counted as possibly used (lost_results), never asked again (a search
//      reads forward only);
//   2. the switches (company pulls, the Clay searches, the client on both
//      lists): off, the pull stops;
//   3. the workspace's pause after a 402 (clay_quota): the pull waits, until
//      the reset or a person clears it (looked at again every 15 minutes);
//   4. the size left (results read and possibly used count against it), the
//      query it is on, and the page's size against the reserve (quota.mjs
//      pageAsk: never under 15% of the period's results; 25 while the
//      allowance is unknown or over an hour old);
//   5. the search, made when the query has none (free; a 400 ends the pull
//      with Clay's words);
//   6. one page (Clay's run, clamped to the search's own allowance), written in
//      one statement: the new rows and their input cells in the client's
//      Companies (pipeline) table (key clay:<clay_company_id>, queued for the
//      row loop), the registry (clay_records), which client got which record
//      (clay_client_records), the pull's counters and its cursor. A page id
//      (progress.last_page) makes a page count once when a write is retried.
//
// The dedupe after each page (whatever the query left out): a record this
// client got from an earlier Clay pull (seen_before), a domain already in its
// Companies table from any source (already_held), or the same record twice
// (skipped) is not written; each still counted, as Clay counted it.
//
// What Clay answers (client.mjs) and what the pull does:
//   429 (still limited after the waits) or no answer / 5xx: the pull backs
//     off; a page asked again only because no data came back, and every
//     failed call counted as possibly used; 3 such pages in a row stop it;
//   402: the workspace is paused (quota.mjs pauseAfter402) and the pull waits;
//   404 (the search expired): made again, with this pull's own domains left
//     out first, at most twice a query; then the pull stops;
//   400: the pull ends in error with Clay's words; 401/403: the key.
//
// A cancel is seen before each page is asked for; a page Clay already
// answered is still written. A stopping worker asks nothing new: every wait
// ends (shouldStop), and a page in flight is written before the slice ends.
//
// Client runs (P4, step 4 of the Clay work): a pull a lead run starts keeps
// the run in filters.client_run, and every row it writes carries the run's id
// in enrich_rows.client_run_id; a pull with none writes its rows as before.
//
// Plain JavaScript: the worker and the tests share it.

import { randomUUID } from "node:crypto";
import { clientRunIdOf } from "../client-runs/link.mjs";
import { settingsFrom } from "../enrich/settings.mjs";
import { ClayError, clayFor } from "./client.mjs";
import { DEMO_WORKSPACE } from "./demo.mjs";
import { clayCompanyInputs, clayIdOf, companyKey, companySearchText, linkedinKey, sane } from "./map.mjs";
import { CLAY_LABELS } from "./labels.mjs";
import { withHeld } from "./query.mjs";
import { lostPageStreak, pageAsk, pauseAfter402, pauseText, readClayQuota, recordPeriodQuota } from "./quota.mjs";
import { claySwitchRefusal } from "./refusals.mjs";
import { heldDomains } from "./start.mjs";
import { bareDomain } from "../enrich/domain.mjs";

/** A slice holds its pull this long; a pull claimed longer ago is taken again. */
export const CLAY_LEASE_MIN = 10;
/** Tries of a failing slice (no answer, a 5xx, a rate limit given up) before the pull ends in error. */
const MAX_ATTEMPTS = 6;
const BACKOFF_MAX_MS = 15 * 60_000;
/** How long a paused pull waits before it looks at the pause again (a pause a person clears has no end time). */
export const PAUSE_LOOK_MS = 15 * 60_000;
/** A query's search is made again at most this often after it expired (404). */
export const REMAKES_MAX = 2;
const WRITE_RETRIES = 3;
const WRITE_RETRY_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n).toLocaleString("en-US");
const backoffMs = (attempts) => Math.min(30_000 * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
const text = (v) => (v == null ? "" : String(v).trim());
const HAS_WORK = `q.status IN ('queued', 'running')`;

class LostClaim extends Error {}
class Cancelled extends Error {}

/** Is any Clay pull due now? (The worker's drain-and-exit mode asks.) False before migration 158. */
export async function clayRunDue(pool) {
  try {
    const { rows } = await pool.query(
      `SELECT EXISTS (SELECT 1 FROM clay_runs q WHERE ${HAS_WORK} AND q.next_try_at <= now()
                       AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $1))) AS due`,
      [CLAY_LEASE_MIN]
    );
    return rows[0].due === true;
  } catch (e) {
    if (e?.code === "42P01") return false;
    throw e;
  }
}

async function claimRun(pool) {
  const { rows } = await pool.query(
    `UPDATE clay_runs r
        SET claim_token = $1, claimed_at = now(), started_at = coalesce(r.started_at, now()), status = 'running'
      WHERE r.id = (
        SELECT q.id FROM clay_runs q
         WHERE ${HAS_WORK} AND q.next_try_at <= now()
           AND (q.claim_token IS NULL OR q.claimed_at < now() - make_interval(mins => $2))
         ORDER BY q.next_try_at, q.created_at
         LIMIT 1
           FOR UPDATE SKIP LOCKED)
      RETURNING r.*`,
    [randomUUID(), CLAY_LEASE_MIN]
  );
  return rows[0] ?? null;
}

/** Saves the cursor (fenced on the claim), the queries too when given. A cancel stops the slice here, before anything is asked. */
async function savePosition(ctx, { queries = null, lost = 0, workspace = null } = {}) {
  const { rows } = await ctx.pool.query(
    `UPDATE clay_runs SET progress = $3, queries = coalesce($4::jsonb, queries), lost_results = lost_results + $5,
            workspace_id = coalesce($6, workspace_id), claimed_at = now()
      WHERE id = $1 AND claim_token = $2 RETURNING status`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress, queries === null ? null : JSON.stringify(queries), lost, workspace]
  );
  if (!rows[0]) throw new LostClaim();
  if (lost) ctx.lost += lost;
  if (queries) ctx.queries = queries;
  if (rows[0].status === "cancelled") throw new Cancelled();
}

/** Lets go of the pull until `inMs` from now. */
async function release(ctx, { inMs = 0, attempts = 0, lastError = null } = {}) {
  await ctx.pool.query(
    `UPDATE clay_runs SET claim_token = NULL, claimed_at = NULL, progress = $3, attempts = $4, last_error = $5,
            next_try_at = now() + make_interval(secs => $6)
      WHERE id = $1 AND claim_token = $2`,
    [ctx.run.id, ctx.run.claim_token, ctx.progress, attempts, lastError, Math.max(0, inMs) / 1000]
  );
}

/** Ends the pull (a cancelled pull stays cancelled), and gives its delivery its counts. */
async function finish(ctx, { status, stopReason = null, lastError = null }) {
  const { rows: [r] } = await ctx.pool.query(
    `UPDATE clay_runs
        SET status = CASE WHEN status = 'running' THEN $3 ELSE status END,
            stop_reason = coalesce($4, stop_reason),
            last_error = CASE WHEN $3 IN ('done', 'stopped') THEN $5 ELSE coalesce($5, last_error) END,
            progress = $6, finished_at = coalesce(finished_at, now()), claim_token = NULL, claimed_at = NULL
      WHERE id = $1 AND claim_token = $2
      RETURNING status, fetched, written, source_id`,
    [ctx.run.id, ctx.run.claim_token, status, stopReason, lastError, ctx.progress]
  );
  if (r?.source_id) await ctx.pool.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, r.fetched, r.written]);
  ctx.log?.(`${CLAY_LABELS[ctx.run.kind] ?? "Clay"} pull ${ctx.run.id.slice(0, 8)} (${ctx.run.client_tag}): ${r?.status ?? "?"}${stopReason ? `: ${stopReason}` : ""}${lastError ? ` (${lastError})` : ""}`);
  return r?.status;
}

/** The progress without the page in flight. */
const settled = (p) => {
  const { inflight, ...rest } = p ?? {};
  void inflight;
  return rest;
};

/** Why every query ended, in plain words. */
function endReason(p, count) {
  const ended = Object.values(p.ended ?? {});
  if (ended.length && ended.every((e) => e === "query_limit")) return `Reached the query's limit: Clay stopped this search at its own limit.`;
  if (ended.some((e) => e === "search_spent")) return "Clay's allowance for one search was used up, so the pull ended there. A new pull makes a new search.";
  return count > 1 ? "All matches pulled: Clay had no more companies for these searches." : "All matches pulled: Clay had no more companies for this search.";
}

// ── The page write ──────────────────────────────────────────────────────────

// One statement: rows and input cells (new records), the registry, which
// client got which record, the counters and the cursor. Stamped (a pull a
// lead run started) it writes the run's id on the rows it inserts.
const writeSql = (stamp) => `
  WITH st AS (
    SELECT status, claim_token = $2 AS held, (progress->>'last_page') IS NOT DISTINCT FROM $7::text AS repeat
      FROM clay_runs WHERE id = $1 FOR UPDATE
  ), x AS (
    SELECT * FROM jsonb_to_recordset($5::jsonb)
           AS x(clay_id text, row_key text, search text, cells jsonb, record jsonb, name text, domain text, linkedin_key text,
                company_key text, outcome text)
  ), r AS (
    INSERT INTO enrich_rows (table_id, source_id, row_key, search_text${stamp ? ", client_run_id" : ""})
    SELECT $3::uuid, $4::uuid, x.row_key, x.search${stamp ? ", $16::uuid" : ""} FROM x WHERE x.outcome = 'written'
    ON CONFLICT (table_id, row_key) DO NOTHING
    RETURNING id, row_key
  ), c AS (
    INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
    SELECT r.id, kv.key, $3::uuid, 'done', to_jsonb(kv.value), left(kv.value, 300)
      FROM r JOIN x ON x.row_key = r.row_key CROSS JOIN LATERAL jsonb_each_text(x.cells) AS kv
    RETURNING 1
  ), g AS (
    INSERT INTO clay_records (kind, clay_id, demo, name, domain, linkedin_key, record, first_run_id)
    SELECT $13, x.clay_id, $6::boolean, x.name, x.domain, x.linkedin_key, x.record, $1::uuid FROM x
     WHERE NOT (SELECT repeat FROM st)
    ON CONFLICT (kind, clay_id, demo) DO UPDATE
      SET seen_count = clay_records.seen_count + 1, last_seen_at = now(), record = EXCLUDED.record,
          name = coalesce(EXCLUDED.name, clay_records.name), domain = coalesce(EXCLUDED.domain, clay_records.domain),
          linkedin_key = coalesce(EXCLUDED.linkedin_key, clay_records.linkedin_key)
    RETURNING 1
  ), k AS (
    INSERT INTO clay_client_records (client_tag, kind, clay_id, demo, first_run_id, last_run_id, row_id, outcome, domain, linkedin_key, company_key)
    SELECT $14, $13, x.clay_id, $6::boolean, $1::uuid, $1::uuid, r.id,
           CASE WHEN r.id IS NOT NULL THEN 'written' WHEN x.outcome = 'written' THEN 'already_held' ELSE x.outcome END,
           x.domain, x.linkedin_key, x.company_key
      FROM x LEFT JOIN r ON r.row_key = x.row_key
     WHERE NOT (SELECT repeat FROM st)
    ON CONFLICT (client_tag, kind, clay_id, demo) DO UPDATE
      SET last_run_id = EXCLUDED.last_run_id, seen_count = clay_client_records.seen_count + 1, last_seen_at = now(),
          row_id = coalesce(clay_client_records.row_id, EXCLUDED.row_id),
          domain = coalesce(clay_client_records.domain, EXCLUDED.domain),
          linkedin_key = coalesce(clay_client_records.linkedin_key, EXCLUDED.linkedin_key),
          company_key = coalesce(clay_client_records.company_key, EXCLUDED.company_key)
    RETURNING 1
  ), u AS (
    UPDATE clay_runs q
       SET fetched = q.fetched + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $8::int END,
           written = q.written + (SELECT count(*) FROM r)::int,
           already_held = q.already_held + CASE WHEN (SELECT repeat FROM st) THEN 0
                            ELSE $9::int + ((SELECT count(*) FROM x WHERE x.outcome = 'written') - (SELECT count(*) FROM r))::int END,
           seen_before = q.seen_before + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $10::int END,
           skipped = q.skipped + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $11::int END,
           lost_results = q.lost_results + CASE WHEN (SELECT repeat FROM st) THEN 0 ELSE $12::int END,
           progress = CASE WHEN (SELECT held FROM st) THEN $15::jsonb ELSE q.progress END,
           claimed_at = CASE WHEN q.claim_token = $2 THEN now() ELSE q.claimed_at END
     WHERE q.id = $1
    RETURNING q.fetched, q.written, q.lost_results
  )
  SELECT (SELECT held FROM st) AS held, (SELECT status FROM st) AS status, (SELECT repeat FROM st) AS repeat,
         (SELECT count(*) FROM r)::int AS inserted, (SELECT count(*) FROM g)::int AS registered,
         (SELECT fetched FROM u) AS fetched, (SELECT written FROM u) AS written, (SELECT lost_results FROM u) AS lost`;
const WRITE_SQL = writeSql(false);
const WRITE_SQL_STAMPED = writeSql(true);

/**
 * A page's companies sorted before the write: a record with no Clay id is
 * skipped; the same record twice on a page once; a record this client got
 * from an earlier Clay pull is seen_before (from this pull: already_held);
 * a domain already in the client's Companies table, from any source, or
 * earlier on the page, is already_held; the rest are written.
 */
async function sortCompanies(ctx, data) {
  const { run, pool } = ctx;
  const demo = run.mode === "demo";
  const out = [];
  const why = { no_id: 0, twice: 0 };
  const seenIds = new Set();
  for (const rec of data) {
    const id = clayIdOf(rec?.clay_company_id);
    if (!id) {
      why.no_id++;
      continue;
    }
    if (seenIds.has(id)) {
      why.twice++;
      continue;
    }
    seenIds.add(id);
    out.push({ id, rec, domain: bareDomain(rec.domain) ?? null });
  }
  const ids = out.map((x) => x.id);
  const { rows: prior } = ids.length
    ? await pool.query(
        `SELECT clay_id, first_run_id FROM clay_client_records WHERE client_tag = $1 AND kind = 'companies' AND demo = $2 AND clay_id = ANY($3::text[])`,
        [run.client_tag, demo, ids]
      )
    : { rows: [] };
  const before = new Map(prior.map((p) => [p.clay_id, p.first_run_id]));
  const domains = [...new Set(out.map((x) => x.domain).filter(Boolean))];
  const { rows: inTable } = domains.length
    ? await pool.query(
        `SELECT DISTINCT value #>> '{}' AS domain FROM enrich_cells
          WHERE table_id = $1 AND column_key = 'domain' AND status = 'done' AND value #>> '{}' = ANY($2::text[])`,
        [run.table_id, domains]
      )
    : { rows: [] };
  const held = new Set(inTable.map((r) => r.domain));
  const rows = [];
  const counts = { written: 0, already_held: 0, seen_before: 0 };
  for (const x of out) {
    let outcome = "written";
    if (before.has(x.id)) outcome = before.get(x.id) === run.id ? "already_held" : "seen_before";
    else if (x.domain && held.has(x.domain)) outcome = "already_held";
    if (outcome === "written" && x.domain) held.add(x.domain); // a second company with the same domain on this page is held
    counts[outcome]++;
    const cells = outcome === "written" ? clayCompanyInputs(x.rec, { runId: run.id, clientTag: run.client_tag }) : {};
    rows.push({
      clay_id: x.id,
      row_key: `clay:${x.id}`,
      search: outcome === "written" ? companySearchText(cells) : "",
      cells,
      record: sane(x.rec),
      name: text(x.rec.name) ? String(x.rec.name).slice(0, 300) : null,
      domain: x.domain,
      linkedin_key: linkedinKey(x.rec.linkedin_url),
      company_key: companyKey(x.domain, x.rec.name),
      outcome,
    });
  }
  return { rows, counts, skipped: why.no_id + why.twice, why };
}

/** Writes a page (retried; a page id makes a retry of a write that committed count once). */
async function writePage(ctx, args) {
  const params = [
    ctx.run.id, ctx.run.claim_token, ctx.run.table_id, ctx.run.source_id, JSON.stringify(args.rows), ctx.run.mode === "demo", args.pageId,
    args.fetched, args.held, args.seenBefore, args.skipped, args.lost, ctx.run.kind, ctx.run.client_tag, JSON.stringify(args.progress),
  ];
  for (let tries = 0; ; tries++) {
    try {
      const { rows: [r] } = ctx.clientRunId ? await ctx.pool.query(WRITE_SQL_STAMPED, [...params, ctx.clientRunId]) : await ctx.pool.query(WRITE_SQL, params);
      ctx.fetched = Number(r.fetched);
      ctx.lost = Number(r.lost);
      if (r.held) ctx.progress = args.progress;
      if (!r.held) throw new LostClaim();
      return r;
    } catch (e) {
      if (e instanceof LostClaim) throw e;
      if (tries < WRITE_RETRIES) {
        await sleep(WRITE_RETRY_MS * (tries + 1));
        continue;
      }
      // A write whose answer was lost may have committed: the pull's own row says (its last page is this page).
      const back = await ctx.pool
        .query(`SELECT status, progress, fetched, written, lost_results FROM clay_runs WHERE id = $1 AND claim_token = $2`, [ctx.run.id, ctx.run.claim_token])
        .then((x) => x.rows[0] ?? null)
        .catch(() => null);
      if (back?.progress?.last_page === args.pageId) {
        ctx.progress = back.progress;
        ctx.fetched = Number(back.fetched);
        ctx.lost = Number(back.lost_results);
        return { held: true, status: back.status, repeat: true, fetched: back.fetched, written: back.written, lost: back.lost_results };
      }
      throw e;
    }
  }
}

// ── One slice ───────────────────────────────────────────────────────────────

/**
 * Claims one due Clay pull, works one slice of it and lets go. Answers the
 * pull's id when one was worked, null when none was due (or before 158).
 *
 * `clientFor(mode)` replaces clayFor (the tests hand in a client on the
 * stand-in). `shouldStop()` turning true stops every wait and asks nothing new.
 *
 * @param {{ pool: any, env?: Record<string, string | undefined>, log?: (m: string) => void,
 *           clientFor?: ((mode: string) => Promise<{ client: any, why?: string }> | { client: any, why?: string }) | null,
 *           shouldStop?: () => boolean, now?: () => number }} p
 */
export async function advanceOneClayRun({ pool, env = process.env, log = () => {}, clientFor = null, shouldStop = () => false, now = Date.now }) {
  let run;
  try {
    run = await claimRun(pool);
  } catch (e) {
    if (e?.code === "42P01") return null; // before 158
    throw e;
  }
  if (!run) return null;
  const ctx = {
    pool, log, run, shouldStop, now, progress: run.progress ?? {}, queries: Array.isArray(run.queries) ? run.queries : [],
    fetched: Number(run.fetched), lost: Number(run.lost_results), clientRunId: clientRunIdOf(run), client: null,
  };
  const demo = run.mode === "demo";

  // A page asked for while the last slice died: Clay may have served and counted it, and it can't be asked again.
  if (ctx.progress.inflight) {
    const ask = Math.max(0, Math.floor(Number(ctx.progress.inflight.ask) || 0));
    const streak = lostPageStreak(ctx.progress.lost_in_row, { failed: true });
    ctx.progress = { ...settled(ctx.progress), lost_in_row: streak.streak, lost_pages: Number(ctx.progress.lost_pages ?? 0) + 1 };
    try {
      await savePosition(ctx, { lost: ask });
    } catch (e) {
      if (e instanceof Cancelled) {
        await finish(ctx, { status: "cancelled" });
        return run.id;
      }
      if (e instanceof LostClaim) return run.id;
      throw e;
    }
    log(`${CLAY_LABELS.companies} pull ${run.id.slice(0, 8)}: a page asked for before the worker stopped was never written; ${fmt(ask)} results counted as possibly used`);
    if (streak.stop) {
      await finish(ctx, { status: "stopped", stopReason: lostStopText(streak.streak) });
      return run.id;
    }
  }

  if (run.kind !== "companies") {
    await finish(ctx, { status: "error", lastError: "This worker can't do Find People from LinkedIn (Clay) yet." });
    return run.id;
  }
  if (!run.table_id) {
    await finish(ctx, { status: "error", lastError: "The client's Companies table was deleted, so the pull has nowhere to write." });
    return run.id;
  }
  const got = clientFor ? await clientFor(run.mode) : clayFor(run.mode, { env, shouldStop });
  if (!got?.client) {
    await finish(ctx, { status: "error", lastError: got?.why ?? "No Clay client" });
    return run.id;
  }
  ctx.client = got.client;

  try {
    const { rows: settingRows } = await pool.query(`SELECT key, value FROM enrich_settings`);
    const settings = settingsFrom(settingRows);
    const cs = settings.clay_search;
    const sw = claySwitchRefusal(settings, run.client_tag, run.kind, "asked of Clay after that");
    if (sw) {
      await finish(ctx, { status: "stopped", stopReason: `Stopped: ${sw.error}` });
      return run.id;
    }

    // The workspace whose allowance the pull uses: the demo's, or the key's (read once, free).
    let workspaceId = run.workspace_id ?? null;
    if (!workspaceId) {
      workspaceId = demo ? DEMO_WORKSPACE.id : (await ctx.client.me({ stop: shouldStop })).workspaceId;
      run.workspace_id = workspaceId;
      await savePosition(ctx, { workspace: workspaceId });
    }
    const q = await readClayQuota(pool, { workspaceId, demo, now: now() });
    if (q?.pause?.paused) {
      const until = q.pause.until ? Math.max(0, Date.parse(q.pause.until) - now()) : PAUSE_LOOK_MS;
      ctx.progress = { ...settled(ctx.progress), waiting: { why: pauseText(q.pause), since: ctx.progress.waiting?.since ?? new Date(now()).toISOString() } };
      await release(ctx, { inMs: Math.min(until, PAUSE_LOOK_MS) || PAUSE_LOOK_MS, attempts: run.attempts });
      return run.id;
    }

    const want = run.size_requested - ctx.fetched - ctx.lost;
    if (want <= 0) {
      await finish(ctx, { status: "done" });
      return run.id;
    }
    const qi = Math.max(0, Math.floor(Number(ctx.progress.query) || 0));
    if (qi >= ctx.queries.length) {
      await finish(ctx, { status: "done", stopReason: endReason(ctx.progress, ctx.queries.length) });
      return run.id;
    }
    const searchLeft = ctx.progress.search_left?.[qi];
    const plan = pageAsk({
      want, pageSize: cs.page_size, quota: q?.quota ?? null, readAt: q?.readAt ?? null, pct: cs.reserve_pct, requestMax: q?.request_max ?? null,
      searchRemaining: typeof searchLeft === "number" ? searchLeft : null, now: now(),
    });
    if (plan.stop?.code === "clay_reserve") {
      await finish(ctx, { status: "stopped", stopReason: plan.stop.reason });
      return run.id;
    }
    if (plan.stop?.code === "clay_search_spent") {
      ctx.progress = { ...settled(ctx.progress), query: qi + 1, ended: { ...(ctx.progress.ended ?? {}), [qi]: "search_spent" } };
      await savePosition(ctx);
      await release(ctx, { attempts: 0 });
      return run.id;
    }
    if (plan.stop) {
      await finish(ctx, { status: "done" });
      return run.id;
    }
    if (shouldStop()) {
      await release(ctx, { attempts: run.attempts });
      return run.id;
    }

    // The search, made when the query has none (free).
    let query = ctx.queries[qi];
    if (!query?.search_id) {
      const made = await ctx.client.create(query.text, { stop: shouldStop });
      const queries = ctx.queries.map((x, i) => (i === qi ? { ...x, search_id: made.searchId } : x));
      await savePosition(ctx, { queries });
      query = queries[qi];
    }

    // The page: in flight from here, so a worker that dies before the write still counts it.
    const pageId = randomUUID();
    ctx.progress = { ...settled(ctx.progress), inflight: { query: qi, ask: plan.ask, at: new Date(now()).toISOString() } };
    delete ctx.progress.waiting;
    await savePosition(ctx); // a cancel is seen here, before anything is asked
    let page;
    try {
      page = await ctx.client.run(query.search_id, { limit: plan.ask, clamp: true, stop: shouldStop });
    } catch (e) {
      return await afterFailedPage(ctx, e, { qi, workspaceId, demo, attempts: run.attempts });
    }

    const sorted = await sortCompanies(ctx, page.data);
    const streak = lostPageStreak(ctx.progress.lost_in_row, { possiblyCharged: page.possiblyCharged });
    const ended = !page.hasMore;
    const next = {
      ...settled(ctx.progress),
      query: ended ? qi + 1 : qi,
      pages: Number(ctx.progress.pages ?? 0) + 1,
      lost_in_row: streak.streak,
      ...(page.possiblyCharged ? { lost_pages: Number(ctx.progress.lost_pages ?? 0) + 1 } : {}),
      read: { ...(ctx.progress.read ?? {}), [qi]: Number(ctx.progress.read?.[qi] ?? 0) + page.data.length },
      ...(page.searchQuota ? { search_left: { ...(ctx.progress.search_left ?? {}), [qi]: page.searchQuota.remaining } } : {}),
      ...(ended ? { ended: { ...(ctx.progress.ended ?? {}), [qi]: page.exhaustionReason ?? "no_more_results" } } : {}),
      skipped_why: {
        no_id: Number(ctx.progress.skipped_why?.no_id ?? 0) + sorted.why.no_id,
        twice: Number(ctx.progress.skipped_why?.twice ?? 0) + sorted.why.twice,
      },
      last_page: pageId,
    };
    const w = await writePage(ctx, {
      rows: sorted.rows, pageId, fetched: page.data.length, held: sorted.counts.already_held, seenBefore: sorted.counts.seen_before,
      skipped: sorted.skipped, lost: page.possiblyCharged, progress: next,
    });
    // The allowance Clay said is left (kept as it was when the answer has none). Best effort: the page is written.
    try {
      await recordPeriodQuota(pool, { workspaceId, demo, quota: page.periodQuota, requestMax: page.requestMax });
    } catch (e) {
      log(`${CLAY_LABELS.companies} pull ${run.id.slice(0, 8)}: the allowance could not be kept (${String(e?.message ?? e).slice(0, 200)})`);
    }
    if (w.status === "cancelled") throw new Cancelled();
    if (streak.stop) {
      await finish(ctx, { status: "stopped", stopReason: lostStopText(streak.streak) });
    } else if (ctx.fetched + ctx.lost >= run.size_requested) {
      await finish(ctx, { status: "done" });
    } else if (ended && qi + 1 >= ctx.queries.length) {
      await finish(ctx, { status: "done", stopReason: endReason(ctx.progress, ctx.queries.length) });
    } else {
      await release(ctx, { attempts: 0 });
    }
  } catch (e) {
    if (e instanceof LostClaim) {
      log(`${CLAY_LABELS.companies} pull ${run.id.slice(0, 8)}: claim lost mid-slice (reclaimed elsewhere), stopped`);
    } else if (e instanceof Cancelled) {
      ctx.progress = settled(ctx.progress);
      await finish(ctx, { status: "cancelled" });
    } else if (e instanceof ClayError && e.kind === "stopped") {
      ctx.progress = settled(ctx.progress);
      await release(ctx, { attempts: run.attempts }).catch(() => {});
    } else if (e instanceof ClayError && (e.kind === "key" || e.kind === "bad_request")) {
      ctx.progress = settled(ctx.progress);
      await finish(ctx, { status: "error", lastError: e.message });
    } else {
      // Anything else (no answer to a create, a rate limit given up, the database): backed off. A page in flight stays
      // marked, so the next slice counts it.
      const attempts = run.attempts + 1;
      const msg = String(e?.message ?? e).slice(0, 300);
      if (attempts >= MAX_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${attempts} tries: ${msg}` }).catch(() => {});
      else await release(ctx, { inMs: backoffMs(attempts), attempts, lastError: msg }).catch(() => {});
      log(`${CLAY_LABELS.companies} pull ${run.id.slice(0, 8)}: ${msg} (try ${attempts} of ${MAX_ATTEMPTS})`);
    }
  }
  return run.id;
}

const lostStopText = (n) =>
  `Stopped: Clay's answer was lost ${n} times in a row. Each of those pages may have counted against the allowance, so nothing more was asked.`;

/** A page that came back with no data: what it may have used is counted, and the pull waits, stops or makes its search again. */
async function afterFailedPage(ctx, e, { qi, workspaceId, demo, attempts }) {
  const { run, pool } = ctx;
  if (!(e instanceof ClayError)) {
    // Refused before anything was sent (a page size out of bounds): nothing was asked.
    ctx.progress = settled(ctx.progress);
    await finish(ctx, { status: "error", lastError: String(e?.message ?? e).slice(0, 300) });
    return run.id;
  }
  const lost = Math.max(0, Math.floor(Number(e.possiblyCharged) || 0));
  if (e.kind === "expired") {
    const remade = Number(ctx.progress.remade?.[qi] ?? 0) + 1;
    ctx.progress = { ...settled(ctx.progress), remade: { ...(ctx.progress.remade ?? {}), [qi]: remade } };
    if (remade > REMAKES_MAX) {
      await savePosition(ctx, { lost });
      await finish(ctx, { status: "stopped", stopReason: `Stopped: Clay's search expired ${remade} times (404), so nothing more was asked. A new pull starts it afresh.` });
      return run.id;
    }
    // Made again from the top: this pull's own domains are left out first, as far as they fit; the rest are skipped
    // after each page (and count as results).
    const cs = settingsFrom((await pool.query(`SELECT key, value FROM enrich_settings`)).rows).clay_search;
    const query = ctx.queries[qi];
    const held = await heldDomains(pool, { tag: run.client_tag, tableId: run.table_id, demo, limit: cs.exclude_max, runId: run.id });
    const again = withHeld(query.base ?? query.text, held, { limit: cs.query_chars, max: cs.exclude_max });
    const queries = ctx.queries.map((x, i) => (i === qi ? { ...x, text: again.text, held: again.held, search_id: null, remade } : x));
    await savePosition(ctx, { queries, lost });
    await release(ctx, { attempts });
    return run.id;
  }
  if (e.kind === "quota") {
    ctx.progress = settled(ctx.progress);
    await savePosition(ctx, { lost });
    const pause = await pauseAfter402(pool, ctx.client, { workspaceId, demo, message: e.clayMessage, stop: ctx.shouldStop, now: ctx.now() });
    const wait = pause.until ? Math.max(0, Date.parse(pause.until) - ctx.now()) : PAUSE_LOOK_MS;
    ctx.progress = { ...ctx.progress, waiting: { why: e.message, since: new Date(ctx.now()).toISOString() } };
    await release(ctx, { inMs: Math.min(wait, PAUSE_LOOK_MS) || PAUSE_LOOK_MS, attempts, lastError: e.message });
    ctx.log?.(`${CLAY_LABELS.companies} pull ${run.id.slice(0, 8)}: ${e.message} Clay pulls are paused (${pause.kind}).`);
    return run.id;
  }
  if (e.kind === "stopped") {
    ctx.progress = settled(ctx.progress);
    if (lost) await savePosition(ctx, { lost });
    await release(ctx, { attempts });
    return run.id;
  }
  if (e.kind === "network" || e.kind === "server") {
    const streak = lostPageStreak(ctx.progress.lost_in_row, { failed: true, possiblyCharged: lost });
    ctx.progress = { ...settled(ctx.progress), lost_in_row: streak.streak, lost_pages: Number(ctx.progress.lost_pages ?? 0) + (lost ? 1 : 0) };
    await savePosition(ctx, { lost });
    if (streak.stop) {
      await finish(ctx, { status: "stopped", stopReason: lostStopText(streak.streak), lastError: e.message });
      return run.id;
    }
    const next = attempts + 1;
    if (next >= MAX_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${next} tries: ${e.message}` });
    else await release(ctx, { inMs: backoffMs(next), attempts: next, lastError: e.message });
    return run.id;
  }
  // 400, 401, 403, a rate limit given up: nothing came back, and only a failed call above may have been charged.
  ctx.progress = settled(ctx.progress);
  await savePosition(ctx, { lost });
  if (e.kind === "rate") {
    const next = attempts + 1;
    if (next >= MAX_ATTEMPTS) await finish(ctx, { status: "error", lastError: `Gave up after ${next} tries: ${e.message}` });
    else await release(ctx, { inMs: backoffMs(next), attempts: next, lastError: e.message });
    return run.id;
  }
  await finish(ctx, { status: "error", lastError: e.message });
  return run.id;
}
