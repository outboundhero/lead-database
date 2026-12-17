// A Clay count's own numbers and words (C10 step 3; migration 166's clay_runs
// purpose 'count'): what a clay_runs row is for, the numbers a count keeps from
// its Start (filters.count), whether its check-in is still ahead, how many
// records it read, and its stop words. Pure: the engine (runs.mjs), the Start,
// Keep counting, Stop here and Continue (start.mjs) and, from step 4, the web's
// count card read it, so the web never imports the engine or the Clay client.
//
// A count reads every match of today's plan of searches into our own list
// (clay_records, and clay_client_records with outcome 'counted'; another
// record of a company or person it counted is kept as 'duplicate') and writes
// no row, cell or delivery. Its size (clay_runs.size_requested) is its check-in
// at its Start (clay_search.count.check_in, 25,000 unless set): once it has
// used that many results it reads on to the end of the search it is on (at
// most search_max, what one pull reads, inside one search, and never past its
// ceiling), then stops to ask (stop code check_in). Keep counting raises its
// size to its ceiling (clay_search.count.ceiling, 200,000 unless set), after
// which it stops only at the ceiling, at Clay's end, or as a pull stops. A
// count whose check-in is its ceiling never asks.
//
// Plain JavaScript: the worker, the routes and the tests share it.

import { clayCountFrom } from "../enrich/settings.mjs";
import { reserveStopText } from "./quota.mjs";

/** What a clay_runs row is for (166's clay_runs.purpose): a pull reads Clay and writes rows, a count reads into our own list, an add writes counted records. */
export const CLAY_PURPOSE_KINDS = Object.freeze(["pull", "count", "add"]);
/**
 * The most a count reads inside one search before it stops at its check-in: what one pull reads (start.mjs CLAY_SIZE_MAX;
 * a test keeps the two equal). Kept on the count at its Start (filters.count.search_max).
 */
export const COUNT_SEARCH_MAX = 50_000;
/**
 * A count's tries of a failing slice (no answer, a 5xx, a rate limit given up, the database) before it ends in error:
 * 12, about 1.8 hours of backoff (30 s, doubling to 15 minutes), where a pull keeps 6 (15.5 minutes).
 */
export const COUNT_ATTEMPTS = 12;

const fmt = (n) => Number(n).toLocaleString("en-US");
const whole = (v) => Math.max(0, Math.floor(Number(v) || 0));

/** What a clay_runs row is for: its purpose (166), and a row before 166 (none) is a pull. */
export const clayPurposeOf = (row) => (row?.purpose === "count" || row?.purpose === "add" ? row.purpose : "pull");

/** Is the row a Clay count (166's purpose 'count')? */
export const isClayCount = (row) => clayPurposeOf(row) === "count";

/**
 * A count's own numbers, as its Start kept them (filters.count) and Keep counting raised them, each read in bounds as
 * the setting is (clayCountFrom: a number missing or out of range reads as the setting's default, a check-in over the
 * ceiling as the ceiling), with search_max: the most it reads inside one search before it asks (at least its check-in,
 * at most COUNT_SEARCH_MAX).
 *
 * @param {{ filters?: any } | null | undefined} row
 * @returns {{ check_in: number, ceiling: number, remake_max: number, search_max: number }}
 */
export function countNumbersOf(row) {
  const stored = row?.filters?.count && typeof row.filters.count === "object" && !Array.isArray(row.filters.count) ? row.filters.count : {};
  const c = clayCountFrom(stored);
  const s = Number(stored.search_max);
  const searchMax = Number.isInteger(s) && s >= 1 ? Math.min(s, COUNT_SEARCH_MAX) : COUNT_SEARCH_MAX;
  return { check_in: c.check_in, ceiling: c.ceiling, remake_max: c.remake_max, search_max: Math.max(c.check_in, searchMax) };
}

/** Is the count's check-in still ahead (its size under its ceiling: Keep counting not pressed)? */
export const countAhead = (row) => isClayCount(row) && whole(row?.size_requested) < countNumbersOf(row).ceiling;

/** The most a count may read in all now: its ceiling while its check-in is ahead, else its size. */
export const countMost = (row) => (countAhead(row) ? countNumbersOf(row).ceiling : whole(row?.size_requested));

/**
 * The records a count read, each once: the results Clay returned less the same record seen again (twice on a page,
 * or again later in the count: under a second job type, or read again after Clay dropped a search).
 *
 * @param {{ fetched?: number, progress?: any }} row
 */
export function countMatchesOf(row) {
  const twice = whole(row?.progress?.skipped_why?.twice);
  const again = whole(row?.progress?.dupes?.record);
  return Math.max(0, whole(row?.fetched) - twice - again);
}

/** "At least N match", as a count's short words begin. */
const atLeast = (n) => (n === 1 ? "At least one matches" : `At least ${fmt(n)} match`);

/** What a count reads, in words. */
const whatOf = (row) => (row?.kind === "people" ? "people" : "companies");

/** A count's query in words: run 1's job type ("the "Owner or CEO" search"), else "the search". */
export function countSearchName(row, qi) {
  const role = row?.queries?.[qi]?.role;
  const roles = Array.isArray(row?.filters?.sent?.roles) ? row.filters.sent.roles : [];
  const label = roles.find((r) => r?.role === role)?.label;
  return typeof label === "string" && label.trim() ? `the "${label.trim()}" search` : "the search";
}

/**
 * Whether a finished count read every match exactly: every search read to its end with Clay having no more
 * (progress.ended, each "no_more_results") and no page lost on the way (progress.missing: pages Clay may have served
 * that never reached us; a page asked again after a lost answer is served again, so it is only possibly charged twice,
 * never missing).
 *
 * @param {{ queries?: any[] | number, progress?: any }} row
 */
export function countExact(row) {
  const n = Array.isArray(row?.queries) ? row.queries.length : whole(row?.queries);
  const ended = row?.progress?.ended ?? {};
  if (!n) return false;
  for (let i = 0; i < n; i++) if (ended[i] !== "no_more_results") return false;
  return whole(row?.progress?.missing) === 0;
}

/**
 * A count's stop words (clay_runs.stop_reason), by how it ended (its stop code):
 *   done      every search ended: exact ("All N matches counted"), or at least N (a search ended at a limit Clay stopped
 *             it at, or pages Clay may have served never reached us)
 *   check_in  at its check-in: at least N so far, Clay has more, keep counting or stop here
 *   ceiling   at its ceiling
 *   reserve   at the reserve (`quota`, `pct`)
 *   lost      answers lost in a row (`streak`)
 *   expired   Clay dropped its search too often (`remade`)
 *   remake    Clay dropped a search that had read more than remake_max (`query`, `read`): not read again unless a
 *             person continues
 *   by_you    a person stopped it at its check-in ("Stop here")
 *
 * @param {any} row  the count as it ends (fetched, queries, filters, progress, kind, size_requested)
 * @param {string} code
 * @param {{ quota?: any, pct?: number, streak?: number, remade?: number, query?: number, read?: number }} [extra]
 */
export function countStopWords(row, code, extra = {}) {
  const n = countMatchesOf(row);
  const what = whatOf(row);
  const used = whole(row?.fetched) + whole(row?.lost_results);
  const nums = countNumbersOf(row);
  const queries = Array.isArray(row?.queries) ? row.queries.length : whole(row?.queries);
  const these = queries > 1 ? "these searches" : "this search";
  switch (code) {
    case "done": {
      if (countExact(row)) {
        if (n === 0) return `Nothing matches: Clay had no ${what} for ${these}.`;
        return n === 1 ? `The one match counted: Clay had no more ${what} for ${these}.` : `All ${fmt(n)} matches counted: Clay had no more ${what} for ${these}.`;
      }
      const missing = whole(row?.progress?.missing);
      if (missing > 0) {
        return `${atLeast(n)}: every search was read to its end, but ${fmt(missing)} ${missing === 1 ? "result" : "results"} Clay may have served never reached us, so up to that many may be missing.`;
      }
      return `${atLeast(n)}: Clay stopped ${queries > 1 ? "a search" : "the search"} at its own limit, so it may have more.`;
    }
    case "check_in":
      return `${atLeast(n)} so far, and Clay has more. Counting stopped after ${fmt(used)} of Clay's search results to ask: keep counting (one count reads at most ${fmt(nums.ceiling)} in all) or stop here.`;
    case "ceiling":
      return `${atLeast(n)}: one count reads at most ${fmt(countMost(row))} of Clay's search results (a setting).`;
    case "reserve":
      return `${atLeast(n)}. ${reserveStopText(extra.quota ?? null, extra.pct, "count")}`;
    case "lost":
      return `${atLeast(n)}. Stopped: Clay's answer was lost ${fmt(whole(extra.streak))} times in a row, so nothing more was asked.`;
    case "expired":
      return `${atLeast(n)}. Stopped: Clay dropped the search ${fmt(whole(extra.remade))} times (404), so nothing more was asked.`;
    case "remake": {
      const read = whole(extra.read);
      return `${atLeast(n)}. Clay dropped ${countSearchName(row, whole(extra.query))} after ${fmt(read)} ${what}. Reading it again from the top would use about ${fmt(read)} of Clay's search results again, so counting stopped here; Continue counting reads it again.`;
    }
    case "by_you":
      return `${atLeast(n)}. You stopped counting here.`;
    default:
      return `${atLeast(n)}.`;
  }
}
