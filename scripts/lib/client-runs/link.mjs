// How an engine run says which client run started it (P4): its stored filters
// carry client_run = { id, step }, the way a top-up pull's carry topup
// (scripts/lib/overlap-topup.mjs), so the engine tables need no new column. A
// company pull's next parts copy their filters, so every part carries it.
//
// The engines read it back where they write rows (company-runs.mjs,
// people-runs.mjs, linkedin-people.mjs) and stamp enrich_rows.client_run_id
// (migration 156), so a run's companies and people are counted exactly. An
// engine run with no link writes its rows exactly as before.
//
// Plain JavaScript with no database access: the engines, the routes and the
// tests share it.

import { CLIENT_RUN_STEPS } from "./settings.mjs";

/** The filters key an engine run keeps its client run under. */
export const CLIENT_RUN_FILTER_KEY = "client_run";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A client run's id: a uuid, as client_runs.id holds it. */
export const isClientRunId = (v) => typeof v === "string" && UUID.test(v);

/**
 * The link an engine run keeps (filters.client_run), checked: null for none,
 * else { id, step } with the id lower case. Anything else throws, so a caller
 * that passes a bad link has its transaction rolled back and starts nothing.
 *
 * @param {unknown} link  { id, step } or null / undefined
 * @returns {{ id: string, step: string } | null}
 */
export function clientRunLink(link) {
  if (link == null) return null;
  const l = /** @type {Record<string, unknown>} */ (link);
  if (typeof link !== "object" || Array.isArray(link) || !isClientRunId(l.id)) {
    throw new Error("A client run link is { id, step }: the id of a client run and one of its steps");
  }
  if (typeof l.step !== "string" || !CLIENT_RUN_STEPS.includes(l.step)) {
    throw new Error(`A client run link's step is one of ${CLIENT_RUN_STEPS.join(", ")}, not "${String(l.step).slice(0, 40)}"`);
  }
  return { id: /** @type {string} */ (l.id).toLowerCase(), step: l.step };
}

/**
 * The client run an engine run (a row of aiark_company_runs or
 * aiark_people_runs, with its filters) belongs to, or null.
 *
 * @param {{ filters?: unknown } | null | undefined} run
 * @returns {string | null}
 */
export function clientRunIdOf(run) {
  const f = run?.filters;
  const id = f && typeof f === "object" ? /** @type {Record<string, any>} */ (f)[CLIENT_RUN_FILTER_KEY]?.id : null;
  return isClientRunId(id) ? id.toLowerCase() : null;
}
