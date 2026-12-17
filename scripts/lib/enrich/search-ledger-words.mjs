// What C7 (the 3-month general email rule, migration 162) says on the
// screens: the notes the engine puts on the two email searches (C#31, C#32),
// the Clay cell panel's line, the Companies tab's date and the worker's log.
// The rule itself is in search-ledger.mjs.
//
// Dates: a cell note gives the day as 2026-12-16 (UTC); the cell panel and the
// Companies tab as "Dec 16, 2026" (UTC).
//
// Plain JavaScript with no imports: the worker, the routes, the cell panel and
// the tests share it. It also names the record's kind and the two searches'
// columns: search-ledger.mjs re-exports them, and company-records.mjs (which
// search-ledger.mjs imports, so it can't import that module back) reads them
// here.

const DAY_MS = 86_400_000;

/** The record's kind for the general email searches (enrich_search_ledger.kind). */
export const GENERAL_SEARCH_KIND = "general_email";
/** The two email searches of the Companies (pipeline) template, by column key (C#31, C#32). */
export const FIRST_SEARCH = "email_extraction_claygent";
export const SECOND_SEARCH = "email_extraction_claygent_2";

/** A time (ms, an ISO text or a Date) as ms, or null. */
export function timeMs(/** @type {unknown} */ v) {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || !v.trim()) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** "2026-12-16" (UTC). */
export const isoDay = (/** @type {number} */ ms) => new Date(ms).toISOString().slice(0, 10);

/** "Dec 16, 2026" (UTC). */
export const shortDay = (/** @type {number} */ ms) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** "1 day", "90 days". */
export const daysText = (/** @type {number} */ n) => `${n.toLocaleString("en-US")} ${n === 1 ? "day" : "days"}`;

/** "2 addresses found", "1 address found", "nothing found". */
export const foundText = (/** @type {unknown} */ emails) => {
  const n = typeof emails === "number" && Number.isInteger(emails) && emails > 0 ? emails : 0;
  return n ? `${n.toLocaleString("en-US")} address${n === 1 ? "" : "es"} found` : "nothing found";
};

/** The row an answer names: "this row", or "row 48211". */
const whoText = (/** @type {unknown} */ answerRow, /** @type {unknown} */ rowId) =>
  String(answerRow ?? "") !== "" && String(answerRow) === String(rowId ?? "") ? "this row" : `row ${String(answerRow ?? "?")}`;

/**
 * Added to the note of a paid email search (or one answered from the shared
 * answers): "General email searched for this company on 2026-12-16. Not
 * searched again before 2027-03-16." With 0 days, or past the days, only the
 * first sentence.
 *
 * @param {{ at: number, days: number, now: number }} p
 */
export function searchedNote({ at, days, now }) {
  const again = days > 0 ? at + days * DAY_MS : null;
  return `General email searched for this company on ${isoDay(at)}.${again !== null && again > now ? ` Not searched again before ${isoDay(again)}.` : ""}`;
}

/** Put before a search made past the days: "Searched again: the last search was on 2026-09-01, more than 90 days ago." */
export const searchedAgainNote = (/** @type {{ last: number, days: number }} */ { last, days }) =>
  `Searched again: the last search was on ${isoDay(last)}, more than ${daysText(days)} ago.`;

/** Put before a search asked for on purpose (Re-run this cell, Re-run this column on an email search). */
export const SEARCHED_ON_REQUEST = "Searched again on request.";

/**
 * @typedef {{ at?: string, nothing_since?: string, row_id?: number | string, found?: boolean, emails?: number,
 *             memory?: boolean }} AnswerWords
 *   a recorded answer, as much of it as the words read
 */

/** An answer's last search: its own date, or a later search that found nothing new. */
export function lastSearchedMs(/** @type {AnswerWords | null | undefined} */ a) {
  const at = timeMs(a?.at);
  const since = timeMs(a?.nothing_since);
  if (at === null) return since;
  return since !== null && since > at ? since : at;
}

/**
 * The note of an email search that took the recorded answer of its own
 * column: "Not searched again: this company's general email was searched on
 * 2026-12-01 (row 48211, nothing found). It can be searched again from
 * 2027-03-01." ("this row"; "answered from the shared answers"; a found
 * answer kept after a later search found nothing says both dates.)
 *
 * @param {{ answer: AnswerWords, rowId: unknown, days: number }} p
 */
export function takenNote({ answer, rowId, days }) {
  const last = /** @type {number} */ (lastSearchedMs(answer));
  const at = timeMs(answer.at) ?? last;
  const who = whoText(answer.row_id, rowId);
  const shared = answer.memory ? ", answered from the shared answers" : "";
  const again = `It can be searched again from ${isoDay(last + days * DAY_MS)}.`;
  if (answer.found && timeMs(answer.nothing_since) !== null && last > at) {
    return `Not searched again: this company's general email was found on ${isoDay(at)} (${who}${shared}, ${foundText(answer.emails)}); ` +
      `a search on ${isoDay(last)} found nothing new. ${again}`;
  }
  return `Not searched again: this company's general email was searched on ${isoDay(last)} (${who}${shared}, ${foundText(answer.emails)}). ${again}`;
}

/**
 * The note of the second email search taking the address the first one
 * found: "Not searched again: the first email search found this company's
 * general email on 2026-12-01 (row 48211). It can be searched again from
 * 2027-03-01."
 *
 * @param {{ answer: AnswerWords, rowId: unknown, days: number }} p
 */
export function firstFoundNote({ answer, rowId, days }) {
  const last = /** @type {number} */ (lastSearchedMs(answer));
  const at = timeMs(answer.at) ?? last;
  return `Not searched again: the first email search found this company's general email on ${isoDay(at)} (${whoText(answer.row_id, rowId)}, ` +
    `${foundText(answer.emails)}). It can be searched again from ${isoDay(last + days * DAY_MS)}.`;
}

/**
 * The note of the first email search stepping aside for the second's
 * recorded answer: "Not searched: this company's general email was searched
 * on 2026-12-01 by the second email search (row 48211). It can be searched
 * again from 2027-03-01."
 *
 * @param {{ answer: AnswerWords, rowId: unknown, days: number }} p
 */
export function asideNote({ answer, rowId, days }) {
  const last = /** @type {number} */ (lastSearchedMs(answer));
  return `Not searched: this company's general email was searched on ${isoDay(last)} by the second email search (${whoText(answer.row_id, rowId)}). ` +
    `It can be searched again from ${isoDay(last + days * DAY_MS)}.`;
}

/** The cell when the record can't be read and a search would follow (the row is tried again). */
export const readErrorNote = (/** @type {string} */ why) => `The search record could not be read: ${why}`;

/** Added to a note when the answer stands but could not be recorded. */
export const notRecordedNote = (/** @type {string} */ why) => `(not recorded for the 3-month rule: ${why})`;

/** The worker's log line when enrich_search_ledger is missing, and when it is back. */
export const LEDGER_MISSING_LOG =
  "the 3-month general email rule is off for now: enrich_search_ledger is missing (migration 162); trying again in 5 minutes";
export const LEDGER_BACK_LOG = "the 3-month general email rule is on again: enrich_search_ledger is there";

/**
 * @typedef {{ searched_at: string | null, again_from: string | null, by_row: number | null, found: number | null,
 *             answered_at: string | null, from_memory: boolean, days: number, kept: boolean }} GeneralSearchSummary
 *   searched_at: the company's newest search of either column (null: none recorded); again_from: searched_at plus
 *   the days (null at 0); by_row, found, answered_at, from_memory: the newest answer's row, its addresses (0: nothing
 *   found), when that answer was given (earlier than searched_at for a found answer a later search did not better)
 *   and whether it came from the shared answers; kept: whether any answer is still kept (pruned past twice the days)
 */

/**
 * What the cell panel and the Companies tab say of a company's record: its
 * newest answer (a found one first, among answers of the same day).
 *
 * @param {{ searched_at?: unknown, answers?: Record<string, AnswerWords> | null } | null | undefined} entry
 * @param {{ days: number }} opts
 * @returns {GeneralSearchSummary}
 */
export function generalSearchSummary(entry, { days }) {
  const d = Number.isInteger(days) && days >= 0 ? days : 0;
  const searched = timeMs(entry?.searched_at);
  if (searched === null) {
    return { searched_at: null, again_from: null, by_row: null, found: null, answered_at: null, from_memory: false, days: d, kept: false };
  }
  const answers = Object.values(entry?.answers && typeof entry.answers === "object" ? entry.answers : {})
    .filter((a) => a && typeof a === "object" && lastSearchedMs(a) !== null)
    .sort((a, b) => /** @type {number} */ (lastSearchedMs(b)) - /** @type {number} */ (lastSearchedMs(a)) || Number(b.found === true) - Number(a.found === true));
  const best = answers[0] ?? null;
  const row = best ? Number(best.row_id) : NaN;
  const answered = best ? timeMs(best.at) : null;
  return {
    searched_at: new Date(searched).toISOString(),
    again_from: d > 0 ? new Date(searched + d * DAY_MS).toISOString() : null,
    by_row: Number.isSafeInteger(row) && row > 0 ? row : null,
    found: best ? (best.found === true ? Math.max(1, Number(best.emails) || 0) : 0) : null,
    answered_at: answered === null ? null : new Date(answered).toISOString(),
    from_memory: best?.memory === true,
    days: d,
    kept: Boolean(best),
  };
}

/**
 * The cell panel's line (C#31, C#32 and the Outcome of a Companies (pipeline)
 * row): "General email last searched on Dec 1, 2026 by row 48211: nothing
 * found. Not searched again before Mar 1, 2027." With no record: "No general
 * email search recorded for this company yet."
 *
 * @param {GeneralSearchSummary | null | undefined} s
 * @param {{ now?: number }} [opts]
 */
export function generalSearchLine(s, { now = Date.now() } = {}) {
  const searched = timeMs(s?.searched_at);
  if (!s || searched === null) return "No general email search recorded for this company yet.";
  const by = s.by_row ? ` by row ${s.by_row}` : "";
  const shared = s.from_memory ? " (answered from the shared answers)" : "";
  const answered = timeMs(s.answered_at);
  const what = !s.kept
    ? `General email last searched on ${shortDay(searched)}: its answer is no longer kept.`
    : (s.found ?? 0) > 0 && answered !== null && isoDay(answered) !== isoDay(searched)
      ? `General email last searched on ${shortDay(searched)}: ${foundText(s.found)}${by} on ${shortDay(answered)}${shared}, nothing new since.`
      : `General email last searched on ${shortDay(searched)}${by}${shared}: ${foundText(s.found)}.`;
  if (s.days === 0) return `${what} Searched whenever its row needs it: the 3-month rule is off (0 days).`;
  const again = timeMs(s.again_from);
  if (again !== null && again > now) return `${what} Not searched again before ${shortDay(again)}.`;
  return `${what} More than ${daysText(s.days)} ago: a re-run of its email search on purpose searches again.`;
}

/** The Companies tab's line under a listed company: "General email searched Dec 1, 2026". */
export const generalSearchedText = (/** @type {unknown} */ searchedAt) => {
  const ms = timeMs(searchedAt);
  return ms === null ? null : `General email searched ${shortDay(ms)}`;
};
