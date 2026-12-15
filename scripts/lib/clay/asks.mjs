// Run 2's companies settled ("Find People from LinkedIn (Clay): at its
// companies"; clay_company_asks, 161): the sweep the enrichment worker's Clay
// loop makes at most every 5 minutes (scripts/enrich-worker.mjs clayLoop), so
// the days before a company is asked again (clay_search.at_companies.
// recheck_days, which companies.mjs reads) count from when its round really
// ended.
//
// What the rest keeps. A run-2 Start writes an asks row for each company it
// asks (start.mjs: asking, the pull the last to ask, a settled round begun
// again, a round in progress carried on). The engine (runs.mjs), in each
// page's own statement, marks the role asked (roles_done), keeps the round's
// first person written there (found_row_id), settles "all_roles" when the last
// role is asked with nobody written in the round, and settles "refused" when
// Clay refuses the company's web address. It never settles a company whose
// round wrote someone: whether that person is usable is known only once the
// person has been worked, which is this sweep's to read. The next Start asks
// a company still "asking" its next role (companies.mjs gives it,
// start.mjs atCompaniesFirst asks it), so a round goes on role by role across
// pulls.
//
// A company still "asking" is settled here only when its last pull
// (last_run_id) is no longer open (an open pull's companies are its engine's,
// marked in its page statement) and no People row under it (its company_row
// input) is held, queued, running or waiting (anyone still being worked may
// yet be usable). Then, the first that applies:
//   found      someone under it has a usable email or waits for Enrichley
//              (enrich_contacts, as companies.mjs's good lead and
//              people_at_company's found read it), from run 2 or any other
//              source; found_row_id names that person (the round's own when
//              it is one);
//   all_roles  every role of its round has been asked (roles_done holds
//              roles_total of them, the rule companies.mjs keeps such a
//              company out by until it settles) and nobody there is usable;
//              found_row_id keeps the round's person, if any.
// Any other company still asking (a role left, nobody usable) is left as it
// is, for the next pull to carry on. A settled company comes back once its
// days have passed (companies.mjs), and its next Start begins a new round.
//
// At most `limit` (500) companies a sweep, lowest row first, and only the ones
// that settle count towards it, so a company still in work never holds the
// rest back. One transaction: the companies to settle are locked first (FOR
// UPDATE SKIP LOCKED, in row order, as a Start and a page lock them, so the
// sweep never waits on either: a row one of them holds is left for the next
// sweep), then judged again and settled by a statement of its own, which sees
// everything committed before it (a person written meanwhile, a Start that
// took the company for a new pull). Nothing but asks rows is written.
//
// Not here, kept for the one-button build: queueing an AI Ark company row
// again when its ask settles. The AI Ark rows' own AI decision-maker searches
// (C#41, C#56) still wait for the AI Ark people source alone
// (people_at_company, pipeline-actions.mjs PEOPLE_SOURCES), exactly as before
// run 2, so a settled ask changes nothing for them and a queue again would
// change nothing either.
//
// Plain JavaScript: the worker and the tests share it.

import { normTag } from "../enrich/settings.mjs";

/** How often the worker's Clay loop sweeps, at most. */
export const CLAY_ASKS_SETTLE_MS = 5 * 60_000;
/** The most companies one sweep settles. */
export const CLAY_ASKS_SETTLE_LIMIT = 500;
/** A sweep's own time limit, each statement: past it nothing is settled, and the next sweep tries again. */
export const CLAY_ASKS_SETTLE_TIMEOUT_MS = 30_000;
/** The People rows' run_status while they are still being worked (as companies.mjs's inWork reads it). */
export const PEOPLE_IN_WORK = Object.freeze(["held", "queued", "running", "waiting"]);

const IN_WORK_SQL = PEOPLE_IN_WORK.map((s) => `'${s}'`).join(", ");

/** A pg Pool (it hands out clients), as against a client. */
const isPool = (/** @type {any} */ db) =>
  typeof db?.connect === "function" && typeof db?.release !== "function" && typeof db?.totalCount === "number";

/**
 * The asking companies that settle now, and how, as CTEs ending in `d` (each with usable_row: the person that makes it
 * found, else null; roles_done and roles_total). keyed: only the companies named in $1 ([{ row_id, demo }]); else every
 * one, of the clients in $2 (null: every client). Each company's usable person is read once (u: enrich_contacts'
 * (company_row_id, kind) index), and the People rows still in work only for the clients with a company that would
 * settle (pe, in_work: one People table at a time through enrich_rows' (table_id, run_status) index, then each row's
 * company_row cell by the primary key, as companies.mjs reads them), so a client whose companies all have a role left
 * costs no more than that one read each.
 *
 * @param {boolean} keyed
 */
const settling = (keyed) => `
  WITH a0 AS MATERIALIZED (
    SELECT x.company_row_id, x.demo, x.client_tag, x.roles_done, x.roles_total, x.found_row_id
      FROM clay_company_asks x
     WHERE x.state = 'asking'${keyed
       ? `
       AND (x.company_row_id, x.demo) IN (SELECT k.row_id, k.demo FROM jsonb_to_recordset($1::jsonb) AS k(row_id bigint, demo boolean))`
       : `
       AND ($2::text[] IS NULL OR x.client_tag = ANY ($2::text[]))`}
       AND NOT EXISTS (SELECT 1 FROM clay_runs q WHERE q.id = x.last_run_id AND q.status IN ('queued', 'running'))
  ), u AS MATERIALIZED (
    SELECT a0.*,
           (SELECT c.row_id FROM enrich_contacts c
             WHERE c.company_row_id = a0.company_row_id AND c.kind = 'person' AND (c.usable OR c.verdict = 'enrichley')
             ORDER BY c.row_id = a0.found_row_id DESC NULLS LAST, c.row_id
             LIMIT 1) AS usable_row
      FROM a0
  ), cand AS MATERIALIZED (
    SELECT u.* FROM u WHERE u.usable_row IS NOT NULL OR cardinality(u.roles_done) >= u.roles_total
  ), pe AS MATERIALIZED (
    SELECT t.client_tag,
           (SELECT e.id FROM enrich_tables e
             WHERE e.client_tag = t.client_tag AND e.kind = 'people' AND e.template = 'people_v1' ORDER BY e.created_at LIMIT 1) AS id
      FROM (SELECT DISTINCT cand.client_tag FROM cand) t
  ), in_work AS MATERIALIZED (
    -- One People table at a time (LATERAL, OFFSET 0: never a join the planner may turn into a scan of every row).
    SELECT DISTINCT pe.client_tag, w.company_row
      FROM pe
      CROSS JOIN LATERAL (
        SELECT (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = p.id AND c.column_key = 'company_row' AND c.status = 'done') AS company_row
          FROM enrich_rows p
         WHERE p.table_id = pe.id AND p.run_status IN (${IN_WORK_SQL})
        OFFSET 0
      ) w
  ), d AS (
    SELECT cand.* FROM cand
     WHERE NOT EXISTS (SELECT 1 FROM in_work w WHERE w.client_tag = cand.client_tag AND w.company_row = cand.company_row_id::text)
  )`;

/**
 * The companies that would settle (of the clients in $2, null: every client), locked in row order (the lowest first, at
 * most $1), any a Start or a page holds left. Exported for the plan check (test-clay part P11).
 */
export const CLAY_ASKS_LOCK_SQL = `${settling(false)}
  SELECT a.company_row_id, a.demo
    FROM clay_company_asks a
    JOIN d ON d.company_row_id = a.company_row_id AND d.demo = a.demo
   WHERE a.state = 'asking'
   ORDER BY a.company_row_id, a.demo
   LIMIT $1
     FOR UPDATE OF a SKIP LOCKED`;

/** The locked companies ($1), judged again as they are now, settled. Exported for the plan check (test-clay part P11). */
export const CLAY_ASKS_SETTLE_SQL = `${settling(true)}
  UPDATE clay_company_asks a
     SET state = 'settled',
         settled_why = CASE WHEN d.usable_row IS NOT NULL THEN 'found' ELSE 'all_roles' END,
         settled_at = now(),
         found_row_id = coalesce(d.usable_row, a.found_row_id)
    FROM d
   WHERE a.company_row_id = d.company_row_id AND a.demo = d.demo AND a.state = 'asking'
  RETURNING a.company_row_id, a.demo, a.client_tag, a.settled_why, a.found_row_id`;

/**
 * @typedef {{ row_id: number, demo: boolean, client_tag: string, why: "found" | "all_roles", found_row_id: number | null }} SettledAsk
 * @typedef {{ ready: boolean, settled: number, found: number, all_roles: number, companies: SettledAsk[] }} SettleResult
 *   ready: false before migration 161 (nothing to settle); companies: those settled, lowest row first
 */

/**
 * Settles the run-2 companies whose round has ended (see the head of this file): found, or all_roles, at most `limit`
 * of them, in one transaction of its own on a client of `pool`. Answers what it settled; nothing (ready false) before
 * migration 161. A statement past its time limit throws, with nothing settled.
 *
 * @param {any} pool  a pg Pool: the sweep runs its own transaction
 * @param {{ limit?: number, timeoutMs?: number, tags?: string[] | null,
 *           onLocked?: ((companies: Array<{ row_id: number, demo: boolean }>) => Promise<void> | void) | null }} [opts]
 *   tags: only these clients' companies (the tests' made-up clients); null, as the worker sweeps: every client's;
 *   onLocked: the tests' only, as start.mjs's onCompaniesRead: called with the companies locked, before they are judged
 *   again and settled (what another session commits then is what the second statement sees)
 * @returns {Promise<SettleResult>}
 */
export async function settleClayAsks(pool, { limit = CLAY_ASKS_SETTLE_LIMIT, timeoutMs = CLAY_ASKS_SETTLE_TIMEOUT_MS, tags = null, onLocked = null } = {}) {
  if (!isPool(pool)) throw new Error("settleClayAsks needs a pool: it runs a transaction of its own");
  if (tags !== null && !(Array.isArray(tags) && tags.every((x) => typeof x === "string"))) throw new Error("tags must be a list of client tags, or null");
  if (onLocked !== null && typeof onLocked !== "function") throw new Error("onLocked must be a function, or null");
  const only = tags === null ? null : [...new Set(tags.map((x) => normTag(x)).filter(Boolean))];
  const n = Number(limit);
  const most = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : CLAY_ASKS_SETTLE_LIMIT;
  const t = Number(timeoutMs);
  const within = Number.isFinite(t) && t >= 1 ? Math.floor(t) : CLAY_ASKS_SETTLE_TIMEOUT_MS;
  /** @type {SettleResult} */
  const out = { ready: true, settled: 0, found: 0, all_roles: 0, companies: [] };
  if (!most) return out;
  const c = await pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      await c.query(`SET LOCAL statement_timeout = ${within}`);
      /** @type {{ rows: Array<{ company_row_id: string | number, demo: boolean }> }} */
      const { rows: locked } = await c.query(CLAY_ASKS_LOCK_SQL, [most, only]);
      if (locked.length) {
        const keys = locked.map((r) => ({ row_id: Number(r.company_row_id), demo: r.demo === true }));
        if (onLocked) await onLocked(keys.map((k) => ({ ...k })));
        /** @type {{ rows: Array<{ company_row_id: string | number, demo: boolean, client_tag: string, settled_why: string, found_row_id: string | number | null }> }} */
        const { rows } = await c.query(CLAY_ASKS_SETTLE_SQL, [JSON.stringify(keys)]);
        out.companies = rows
          .map((r) => ({
            row_id: Number(r.company_row_id), demo: r.demo === true, client_tag: String(r.client_tag),
            why: /** @type {"found" | "all_roles"} */ (r.settled_why), found_row_id: r.found_row_id == null ? null : Number(r.found_row_id),
          }))
          .sort((a, b) => a.row_id - b.row_id || Number(a.demo) - Number(b.demo));
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      // 42P01: no clay_company_asks (or clay_runs) yet: migration 161 is not applied, so nothing has been asked.
      if (/** @type {any} */ (e)?.code === "42P01") return { ...out, ready: false };
      throw e;
    }
  } finally {
    c.release();
  }
  out.settled = out.companies.length;
  out.found = out.companies.filter((x) => x.why === "found").length;
  out.all_roles = out.settled - out.found;
  return out;
}

/**
 * A sweep that settled something, in a log line ("Find People from LinkedIn (Clay): at its companies: 3 companies
 * settled, 1 found, 2 asked every role (CLIENT 2, OTHER 1)"); null when it settled nothing.
 *
 * @param {SettleResult} r
 * @param {string} label  run 2's label (labels.mjs CLAY_LABELS.peopleAtCompanies)
 */
export function settleLogLine(r, label) {
  if (!r?.settled) return null;
  const by = new Map();
  for (const x of r.companies) by.set(x.client_tag, (by.get(x.client_tag) ?? 0) + 1);
  const tags = [...by].map(([tag, k]) => `${tag} ${k}`).join(", ");
  return `${label}: ${r.settled} ${r.settled === 1 ? "company" : "companies"} settled, ${r.found} found, ${r.all_roles} asked every role (${tags})`;
}
