// recheck-note.mjs: the words the Facebook re-check (the C8 fix, scripts/recheck-facebook-emails.mjs) puts before a
// step's own note on every cell it writes, and the reading of a step's own words back from such a note. A leaf module
// (no imports), so the worker's waiting sweep (company-actions.mjs) and the re-check (facebook-recheck.mjs) share them
// without an import cycle (facebook-recheck -> engine -> actions -> company-actions).
//
// Why the sweep needs it: a waiting row is queued again only when each of its waiting cells' reasons has cleared, and
// the sweep knows a reason by its words, exactly or at the start of the note (AnyAPI's cap words, "Waiting for ...",
// Reoon's notes). The re-check writes a wait as "Re-checked <day> (the C8 fix): No daily cap is set for AnyAPI yet
// (Companies settings)". Read whole, that is a reason the sweep doesn't know, which it clears once both paid keys are
// set and Reoon may be spent: on 2026-12-23 the pilot's 3 waits were queued again 28 seconds after the re-check's
// --apply, AnyAPI's cap still 0.

/** The note every cell the re-check writes starts with ("Re-checked 2026-12-23 (the C8 fix)"); a step's own words follow after ": ". */
export const RECHECK_NOTE = (/** @type {string} */ day) => `Re-checked ${day} (the C8 fix)`;

/** RECHECK_NOTE at the start of a note, with the ": " before the step's own words (a day is one word; repeated, all of it). */
const RECHECK_PREFIX = /^(?:Re-checked \S+ \(the C8 fix\)(?::\s*|$))+/;

/**
 * A cell note's own words: the step's note without the re-check's RECHECK_NOTE prefix ("" for a note that is only the
 * prefix). Any other note, and any value that is not a string, is returned as it is.
 *
 * @template T
 * @param {T} note
 * @returns {T | string}
 */
export function stepWords(note) {
  return typeof note === "string" ? note.replace(RECHECK_PREFIX, "") : note;
}

/** The worker's capability: its waiting sweep reads the re-check's waits by their own words (stepWords). */
export const RECHECK_NOTE_WAITS_CAPABILITY = "recheck_note_waits";
