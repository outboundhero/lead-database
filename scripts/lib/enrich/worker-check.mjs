// Is the enrichment worker that is running now one that knows a step? The
// bulk scripts of C6 and C7 (scripts/recompile-pipeline-tables.mjs and
// scripts/mark-duplicate-companies.mjs, migration 162) refuse their --apply
// until it does: a recompile adds the "Duplicate of" column, which a worker
// without company_records would never run, and the backfill's marks rely on
// that worker's gate and sweep.
//
// It reads enrich_worker_state (the 10-second heartbeat, info.capabilities):
// every worker seen in the last 2 minutes that is not stopping must list the
// capability (a worker beats every 10 seconds; one stopping says so). None
// seen counts as no: a worker that can't be seen can't be checked. Old
// heartbeats (a worker stopped long ago, a test's) are left out by their age.
//
// One plain SELECT (no SET): fine on a pool, or on a client in a transaction.

/** How recent a heartbeat must be to count, in seconds. */
export const WORKER_SEEN_WITHIN_S = 120;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} Db
 * @typedef {{ ok: boolean, text: string, workers: Array<{ id: string, seconds_ago: number, has: boolean }> }} WorkerCheck
 *   ok: every worker seen lately lists the capability (and at least one was seen); text: the line a script prints
 */

/**
 * Do the workers seen lately all list `capability`?
 *
 * @param {Db} db
 * @param {string} capability  e.g. company_records (company-records.mjs COMPANY_RECORDS_CAPABILITY)
 * @param {{ withinS?: number, what?: string }} [opts]  what: the step it names, in words
 * @returns {Promise<WorkerCheck>}
 */
export async function workerHasCapability(db, capability, { withinS = WORKER_SEEN_WITHIN_S, what = capability } = {}) {
  const within = Number.isFinite(withinS) && withinS > 0 ? Math.floor(withinS) : WORKER_SEEN_WITHIN_S;
  const { rows } = await db.query(
    `SELECT id, extract(epoch FROM now() - last_seen)::int AS seconds_ago, info
       FROM enrich_worker_state
      WHERE last_seen > now() - make_interval(secs => $1::int)
      ORDER BY last_seen DESC`,
    [within]
  );
  const live = rows.filter((r) => r.info?.stopped !== true);
  const workers = live.map((r) => ({
    id: String(r.id),
    seconds_ago: Number(r.seconds_ago),
    has: Array.isArray(r.info?.capabilities) && r.info.capabilities.includes(capability),
  }));
  const minutes = within % 60 === 0 ? `${within / 60} minute${within === 60 ? "" : "s"}` : `${within} seconds`;
  if (!workers.length) {
    return {
      ok: false, workers,
      text: `Stopped: no enrichment worker has been seen in the last ${minutes}, so it can't be checked that it runs ${what} (${capability}). Upload the worker first. Nothing written.`,
    };
  }
  const without = workers.filter((w) => !w.has);
  if (without.length) {
    return {
      ok: false, workers,
      text: `Stopped: the enrichment worker running now (${without.map((w) => w.id).join(", ")}) does not list ${capability}, so it would not run ${what}. Upload the new worker first. Nothing written.`,
    };
  }
  return { ok: true, workers, text: `The enrichment worker running now lists ${capability} (${workers.length === 1 ? "1 worker" : `${workers.length} workers`} seen).` };
}
