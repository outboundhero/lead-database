// The one rule for a client's AI Ark people and company filters (D-P4-1), and
// since P3 (2026-12-12) the one list order for both the AI Ark searches and the
// LinkedIn searches:
//
//   1. the lists a manager saved on the AI Ark tab (client_people_filters, its
//      "People filters"), when there is a save;
//   2. else the client's own Clay lists for the search's kind
//      (client_linkedin_settings.clay_filters, migration 147, read through
//      clayFiltersOf in clay-lists.mjs: the people lists for a people search,
//      the company lists for a company search), when the caller passes them;
//   3. else the standard filters (cleaning-filters.mjs), when the scope gives
//      them to this client;
//   4. else none.
//
// LinkedIn searches always pass their Clay lists. AI Ark searches pass them
// only for a client on the "Clay lists in AI Ark searches" switch
// (enrich_settings.aiark_clay_lists, aiArkClayLists in start-run.mjs); with
// none passed, the answer is exactly what it was before P3.
//
// Who gets the standard filters depends on the search:
//
//   scope "ai_ark"    the AI Ark tab, AI Ark company pulls and AI Ark people
//                     runs: a client whose client_tags.client_type is exactly
//                     "Cleaning" (as before migration 128, D-P4-7);
//   scope "linkedin"  the LinkedIn sources: every client, whatever its type.
//
// The same scope decides `cleaning`, which makes a search send the standard
// keywords, the built-in competitors list and the company types whichever
// lists are used (a save, the Clay lists or the standard ones). The client's
// exclusion keywords and the places from its sending rules are not lists of
// this order at all: every search sends them, whichever lists it uses. Every
// reader of the order goes through filtersFor(), so the rule is written once.
//
// Plain JavaScript: the routes, the worker and the tests share it.

import { CLEANING_DEFAULTS, EMPTY_PEOPLE_FILTERS } from "./filters.mjs";

/** @typedef {"ai_ark" | "linkedin"} FilterScope */
/**
 * A client's Clay lists of one kind as clayFiltersOf (clay-lists.mjs) reads them.
 * @typedef {{ value: Record<string, any>, peoplePerCompany: number | null, notSent: Array<{ field: string, value: string, why: string }>,
 *   renamed: Array<{ field: string, from: string, to: string }>, version: string }} ClayLists
 */

export const FILTER_SCOPES = Object.freeze(["ai_ark", "linkedin"]);

/** The scope a run's source searches with: "linkedin" for the LinkedIn sources, "ai_ark" for everything else. */
export const scopeOf = (source) => (source === "linkedin" ? "linkedin" : "ai_ark");

/**
 * Does a client get the standard filters, and the standard keywords,
 * competitors list and company types, in this scope?
 *
 * @param {string | null | undefined} clientType  client_tags.client_type
 * @param {FilterScope} [scope]
 * @returns {boolean}
 */
export function standardFor(clientType, scope = "ai_ark") {
  if (scope === "linkedin") return true;
  return clientType === "Cleaning";
}

/**
 * A client's people filters (which hold its company filters too), in the one
 * list order: its saved row when there is one, else its Clay lists when the
 * caller passes them, else the standard filters when the scope gives them to
 * this client, else none. The saved row is handed back as it is; each reader
 * cleans or picks from it as it always has. The Clay lists' value is already
 * checked (clayFiltersOf).
 *
 * @template {Record<string, unknown>} T
 * @param {T | null | undefined} saved  client_people_filters' row (or its values), or null
 * @param {{ clientType?: string | null, scope?: FilterScope, clay?: ClayLists | null }} [opts]
 *   clay: the client's Clay lists for the search's kind, or null (none stored, or an AI Ark search of a client off the switch)
 * @returns {{ value: T | Record<string, any> | typeof CLEANING_DEFAULTS | typeof EMPTY_PEOPLE_FILTERS,
 *             from: "saved" | "clay" | "cleaning" | "none", cleaning: boolean }}
 *   from: "cleaning" names the standard filters (cleaning-filters.mjs), as the AI Ark tab always has;
 *   cleaning: send the standard keywords, the competitors list and company types
 */
export function filtersFor(saved, { clientType = null, scope = "ai_ark", clay = null } = {}) {
  const cleaning = standardFor(clientType, scope);
  if (saved) return { value: saved, from: "saved", cleaning };
  if (clay) return { value: clay.value, from: "clay", cleaning };
  return { value: cleaning ? CLEANING_DEFAULTS : EMPTY_PEOPLE_FILTERS, from: cleaning ? "cleaning" : "none", cleaning };
}
