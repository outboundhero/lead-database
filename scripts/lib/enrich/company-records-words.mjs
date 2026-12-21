// What the settings sheet says, read-only, of migration 164's three settings
// on company_pipeline (scripts/lib/enrich/settings.mjs reads them): the
// duplicate check (C6), the days a company's general email is not searched
// again (C7), and the bulk write limit of the C6 and C7 scripts. None is
// edited on the sheet; its saves keep them as stored.
//
// Plain JavaScript with no imports: the settings sheet (a client component),
// the routes and the tests share it.

/** "1 day", "90 days". */
const days = (/** @type {number} */ n) => `${n.toLocaleString("en-US")} ${n === 1 ? "day" : "days"}`;
/** "118", or "118.50" for a limit that is not whole. */
const gibText = (/** @type {number} */ n) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toFixed(2));

/**
 * @typedef {{ duplicates?: { enabled?: unknown, tags?: unknown } | null, general_search_days?: unknown,
 *             bulk_write_limit_gib?: unknown }} CompanyRecordSettings
 *   company_pipeline as settingsFrom reads it (only these keys are read here)
 */

/**
 * The duplicate check (company_pipeline.duplicates): what it does, and for
 * whom it is on now. Null when the setting is not there to read.
 *
 * @param {CompanyRecordSettings | null | undefined} cp
 * @returns {string | null}
 */
export function duplicatesSentence(cp) {
  const d = cp?.duplicates;
  if (!d || typeof d !== "object") return null;
  const tags = Array.isArray(d.tags) ? d.tags.filter((t) => typeof t === "string" && t) : [];
  // The street rule (option B, 2026-12-18) with its website refinement (2026-12-18/19): rows at different streets are
  // different companies unless rows at them share a website of their own; a street is live while a row at it passes; the
  // rows with no street join the name's one company, else they are a company of their own (the owner's default 1),
  // worked too.
  const what =
    "Duplicate rows: a later row with the same name, city and state at the same street as an earlier row of the same client, or at a street " +
    "whose rows share a website of their own with the earlier row's (rows at streets with different websites, or none, are different " +
    "companies; a row with no street joins while the name is one company there, its streets each with a row that passes the client's rules; " +
    'with no such company, or two or more, the rows with no street are a company of their own, whose own row is worked too) is marked "Duplicate of row N" ' +
    "and makes no paid step; nothing on it is deleted.";
  if (d.enabled !== true) return `${what} Now: off: rows are not checked for duplicates.`;
  if (!tags.length) return `${what} Now: on, but for no client yet: rows are not checked for duplicates.`;
  return `${what} Now: on for ${tags.length === 1 ? "1 client" : `${tags.length.toLocaleString("en-US")} clients`}: ${tags.join(", ")}.`;
}

/**
 * The 3-month rule (company_pipeline.general_search_days, C7). After the
 * days, a row's saved answer still counts: only a search asked for on
 * purpose, or a row with no answer yet, searches again (should-fix b).
 * Another row takes a recorded answer only when it is the same company (the
 * street rule: the same own row, so the same street, or streets joined by the
 * same website) and its client is on the duplicate check (should-fix c). The
 * record is kept per name, city and state (C7's key, unchanged by the street
 * rule), one answer per search: the companies at a name's different streets
 * share it, so one's answer can take another's place, and that company
 * searches again. Null when the setting is not there to read.
 *
 * @param {CompanyRecordSettings | null | undefined} cp
 * @returns {string | null}
 */
export function generalSearchSentence(cp) {
  const n = cp?.general_search_days;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return null;
  if (n === 0) return "A company's general email is searched whenever its row needs it; searches are still recorded.";
  return (
    `A company's general email is not searched again for ${days(n)} after a search, even when nothing was found: ` +
    "kept per name, city and state inside each client, one answer per search (the companies at a name's different streets share it, " +
    "so one's answer can take another's place, and that company is searched again). After that, a row's own saved answer still counts: " +
    "the company is searched again when its email search is re-run on purpose, or for a row with no answer yet. " +
    "Another row takes the recorded answer only when it is the same company (the same street, or streets joined by the same website) and the client is on the duplicate check."
  );
}

/**
 * The bulk write limit (company_pipeline.bulk_write_limit_gib). Null when the
 * setting is not there to read.
 *
 * @param {CompanyRecordSettings | null | undefined} cp
 * @returns {string | null}
 */
export function bulkWriteSentence(cp) {
  const n = cp?.bulk_write_limit_gib;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  return (
    "The scripts that write in bulk (marking today's duplicates, filling in past email searches, recompiling the " +
    `Companies tables) don't start while the database and its WAL take ${gibText(n)} GiB or more. Their dry runs always work.`
  );
}

/**
 * The sheet's sentences, in order, leaving out any it can't read.
 *
 * @param {CompanyRecordSettings | null | undefined} cp
 * @returns {string[]}
 */
export function companyRecordSentences(cp) {
  return [duplicatesSentence(cp), generalSearchSentence(cp), bulkWriteSentence(cp)].filter((s) => typeof s === "string");
}
