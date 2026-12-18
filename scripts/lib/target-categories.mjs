// The onboarding categories (migration 168, G4): which lead_categories names a
// client's "Target industries" answer (column L of the onboarding sheet) asks
// for, as the targeting sync (scripts/sync-client-targeting-from-sheet.mjs)
// stores them in client_targeting.target_categories and the places feed sends
// them to gmaps-ui. Pure functions: no AI, no database, tested by
// scripts/test-targeting-answers.mjs.
//
// The stored value: NULL until the first include pass, then
//   {"status": "ok" | "no_answer" | "pending", "categories": [names], "text": ..., "exclusion": ..., "at": ..., "model": ...}
//   ok         the list the last successful pass made from "text" (the target
//              answer) with "exclusion" (the exclusion answer at that time, ""
//              for a non-answer); names as lead_categories spelled them then,
//              once each, in code-unit order
//   no_answer  the target cell has never held a real answer
//   pending    the pass failed with nothing stored before (tried again next run;
//              the feed sends not_parsed, as for NULL)
// A value is made again only when its answers change (categoriesPlan): a
// re-parse is not deterministic, so a client whose answers did not move keeps
// its list. A later failed pass keeps an ok list, and so does a target cell that
// becomes a non-answer ("no answer, no change", 2026-11-20).

import { said } from "./targeting-answers.mjs";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The names a client's categories may hold, lower case -> stored spelling, from
 * lead_categories' rows ({name, family}: family is on_category_tab, 168): once
 * the taxonomy sync has marked any row, only the marked ones (the "Category:"
 * tab families the feed sends), so a stored list never holds a name the feed
 * would leave out; before that, every name (the feed sends not_parsed then
 * anyway). Pass B's prompt and the exclusions keep every name.
 *
 * @param {Array<{ name: string, family?: boolean }>} rows
 * @returns {Map<string, string>}
 */
export function familyLookup(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r.name === "string" && r.name) : [];
  const marked = list.filter((r) => r.family === true);
  return new Map((marked.length ? marked : list).map((r) => [r.name.toLowerCase(), r.name]));
}

/**
 * The categories a Pass B reply targets: its include names, each trimmed and
 * mapped case-insensitively to lead_categories' own spelling (catByLower: lower
 * case -> stored name), minus its exclude names mapped the same way (a name on
 * both sides is in neither list, as exclude_industries drops it too), names
 * lead_categories does not hold dropped, each once, in code-unit order.
 * Null when the reply is not one: not an object, or no include list (a failed
 * pass, never an empty list). A missing exclude list subtracts nothing.
 *
 * @param {unknown} reply  one client's {include, exclude}
 * @param {Map<string, string>} catByLower
 * @returns {string[] | null}
 */
export function categoriesFromReply(reply, catByLower) {
  if (!isObject(reply) || !Array.isArray(reply.include)) return null;
  const known = (list) =>
    (Array.isArray(list) ? list : []).map((n) => catByLower.get(String(n ?? "").trim().toLowerCase())).filter(Boolean);
  const excluded = new Set(known(reply.exclude));
  return [...new Set(known(reply.include))].filter((n) => !excluded.has(n)).sort();
}

/**
 * What a client's categories need, from the stored value and the sheet's cells
 * (trimmed, as the sync reads them):
 *   none       the stored list is current (ok, made from this target and
 *              exclusion text); or the target cell is a non-answer and an ok
 *              list or a no_answer is stored (no answer, no change)
 *   no_answer  the target cell is a non-answer and nothing usable is stored
 *              (NULL or pending): stored as no_answer, with no AI call
 *   parse      the target cell is a real answer and the stored value is NULL,
 *              pending, no_answer, or an ok list made from other text
 * recompute (--recompute-categories) parses every real target answer again.
 * why says it in words, for the run's lines and the dry run.
 *
 * @param {unknown} stored  client_targeting.target_categories (null: none)
 * @param {{ target?: string, exclusion?: string }} cell
 * @param {{ recompute?: boolean }} [opts]
 * @returns {{ do: "none" | "no_answer" | "parse", why: string }}
 */
export function categoriesPlan(stored, cell, { recompute = false } = {}) {
  const status = isObject(stored) ? stored.status : null;
  const target = said(cell?.target);
  if (!target) {
    if (status === "ok") return { do: "none", why: "kept: no target answer in the sheet" };
    if (status === "no_answer") return { do: "none", why: "no target answer" };
    return { do: "no_answer", why: "no target answer" };
  }
  if (recompute) return { do: "parse", why: "recompute" };
  if (status === "ok" && stored.text === target && stored.exclusion === said(cell?.exclusion)) return { do: "none", why: "current" };
  const why = status === "ok" ? (stored.text !== target ? "the target answer changed" : "the exclusion answer changed")
    : status === "no_answer" ? "a target answer now"
    : status === "pending" ? "the last pass failed"
    : "not parsed yet";
  return { do: "parse", why };
}

/**
 * The value to store for a client whose plan is not "none", or null when
 * nothing is written:
 *   no_answer  {status: "no_answer", categories: [], text: null, ...}, made
 *              with no AI call
 *   parse      ok from the client's Pass B reply (reply: undefined when the
 *              pass failed or left the client out); when there is no usable
 *              reply, pending if nothing was stored, else null: the stored
 *              value stays and, not being current, is tried again next run
 *
 * @param {"no_answer" | "parse"} plan
 * @param {{ stored?: unknown, cell: { target?: string, exclusion?: string }, reply?: unknown, catByLower: Map<string, string>, at: string, model: string }} args
 */
export function categoriesValue(plan, { stored = null, cell, reply, catByLower, at, model }) {
  const exclusion = said(cell?.exclusion);
  if (plan === "no_answer") return { status: "no_answer", categories: [], text: null, exclusion, at, model: null };
  if (plan !== "parse") return null;
  const categories = reply === undefined ? null : categoriesFromReply(reply, catByLower);
  if (categories) return { status: "ok", categories, text: said(cell?.target), exclusion, at, model };
  return stored === null || stored === undefined ? { status: "pending", categories: [], text: said(cell?.target), exclusion, at, model } : null;
}

/**
 * True when only the target cell moved since the client's last full parse:
 * the stored sheet_raw is {target, exclusion, locations} (no other key; "Follow
 * the sheet again" removes locations, which must re-read the places) with the
 * same exclusion and locations as the sheet and another target. Such a client
 * needs no places or exclusion pass: its categories are parsed on their own and
 * sheet_raw's target is moved on with them.
 *
 * @param {unknown} sheetRaw  client_targeting.sheet_raw
 * @param {{ target: string, exclusion: string, locations: string }} cell
 */
export function targetOnlyChange(sheetRaw, cell) {
  if (!isObject(sheetRaw)) return false;
  const keys = Object.keys(sheetRaw).sort();
  return keys.length === 3 && keys[0] === "exclusion" && keys[1] === "locations" && keys[2] === "target" &&
    sheetRaw.exclusion === cell.exclusion && sheetRaw.locations === cell.locations && sheetRaw.target !== cell.target;
}
