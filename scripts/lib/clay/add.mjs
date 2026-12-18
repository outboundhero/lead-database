// A Clay add's own numbers and words (C10 step 5; migration 166's clay_runs
// purpose 'add'): Add from the count. A count (count.mjs) read every match into
// our own list and wrote no row; an add writes what it counted as rows, asking
// Clay nothing, so it uses no Clay search result. Its slices are the Clay
// loop's (runs.mjs advanceOneClayRun, which hands an add to its own slice):
//   - each takes the next ADD_SLICE (500) records still in the count's list
//     (clay_client_records outcome 'counted', no row, the count the last to
//     see them: 166's counted index), and sorts them again against the
//     client's tables as they are now, as a pull sorts a page (a record a count
//     only listed is weighed again: already in the tables now, past the room
//     at a company now, else written);
//   - writes them with a pull's one statement and no result read (fetched 0):
//     a company as a row queued in a "Find Companies from LinkedIn (Clay)"
//     delivery; a person as a held People row in a "Find People from LinkedIn
//     (Clay)" delivery, with the company row built free from their job; each
//     record taken leaves the list in the same statement (written with its
//     row, or what it is now);
//   - writes only while the table it writes has fewer than ADD_OPEN_MAX
//     (2,000) rows still to work (held, queued, running or waiting: as held
//     People rows are released), and for people the Companies table too (each
//     person may bring their company's row), else it waits (ADD_LOOK_MS);
//   - pauses at the disk line (the database and its WAL at or over
//     clay_search.count.disk_line_gib, as a count's Start reads them; a size it
//     can't read pauses it too), looking again every ADD_DISK_LOOK_MS;
//   - waits for nothing once its count's list is empty (its last slice took
//     the rest, or a later pull or count took it): it ends done instead.
// It ends when it has taken its size (Add N: N; Add all: what was left in the
// count's list at its Start, as a number: never more, so the records its
// count lists later, by Keep counting or Continue, mostly wait for the next
// Add) or the count's list has no
// more; Stop adding (a cancel) writes nothing more, and what is not added
// stays counted for the next Add. A stopped add is never continued: Add takes
// what is left.
//
// Plain JavaScript: the worker, the routes and the tests share it (the web
// reads addCardOf through src/lib/clay/server.ts, never the engine).

import { RELEASE_OPEN_MAX, RELEASE_PAGE } from "../enrich/upload-people.mjs";
import { clayPurposeOf } from "./count.mjs";

/** The counted records an add takes in one slice: a People release's page (500). */
export const ADD_SLICE = RELEASE_PAGE;
/**
 * An add writes only while the table it writes has fewer rows than this still to work (held, queued, running or
 * waiting): 2,000, the most a People table may have open before its held rows wait (upload-people.mjs).
 */
export const ADD_OPEN_MAX = RELEASE_OPEN_MAX;
/** The run statuses of a row still to work: an add waits while ADD_OPEN_MAX of them are in the table. */
export const ADD_OPEN_STATUSES = Object.freeze(["held", "queued", "running", "waiting"]);
/** The most rows still to work an add counts in a table, for its words (past it: "or more"). */
export const ADD_OPEN_COUNT_MAX = 1_000_000;
/** How long an add waiting for its table to have room looks again. */
export const ADD_LOOK_MS = 60_000;
/** How long an add paused at the disk line (or unable to read the database's size) looks again. */
export const ADD_DISK_LOOK_MS = 5 * 60_000;

const fmt = (n) => Number(n).toLocaleString("en-US");
const whole = (v) => Math.max(0, Math.floor(Number(v) || 0));
/** A GiB, in bytes. */
const GIB = 1024 ** 3;

/** Is the row a Clay add (166's purpose 'add')? */
export const isClayAdd = (row) => clayPurposeOf(row) === "add";

/** A table's rows still to work, in words: "49,782", or "1,000,000 or more" past what is counted. */
const openWords = (n) => (whole(n) >= ADD_OPEN_COUNT_MAX ? `${fmt(ADD_OPEN_COUNT_MAX)} or more` : fmt(whole(n)));

/**
 * The room an add has in the client's tables now, and why it waits when there is none: the table it writes (its
 * Companies table, or for people its People table) must have fewer than ADD_OPEN_MAX rows still to work, and for
 * people the Companies table too (each person may bring their company's row, built free and queued).
 *
 * @param {{ tag: string, kind: "companies" | "people", open: { table: number, companies?: number | null } }} p
 *   open: the rows still to work in the table it writes, and (people) in the Companies table, as counted
 * @returns {{ room: number, why: string | null }}
 */
export function addRoom({ tag, kind, open }) {
  const table = whole(open?.table);
  if (kind === "people") {
    const companies = whole(open?.companies);
    if (table >= ADD_OPEN_MAX) {
      return {
        room: 0,
        why: `Adding waits while ${tag}'s People table has ${fmt(ADD_OPEN_MAX)} or more people still to work (${openWords(table)} now: held, queued or being worked). Nothing is lost.`,
      };
    }
    if (companies >= ADD_OPEN_MAX) {
      return {
        room: 0,
        why: `Adding waits while ${tag}'s Companies table has ${fmt(ADD_OPEN_MAX)} or more rows still to work (${openWords(companies)} now): each person added may bring their company's row. Nothing is lost.`,
      };
    }
    return { room: Math.min(ADD_OPEN_MAX - table, ADD_OPEN_MAX - companies), why: null };
  }
  if (table >= ADD_OPEN_MAX) {
    return { room: 0, why: `Adding waits while ${tag}'s Companies table has ${fmt(ADD_OPEN_MAX)} or more rows still to work (${openWords(table)} now). Nothing is lost.` };
  }
  return { room: ADD_OPEN_MAX - table, why: null };
}

/**
 * The database and its WAL, in GiB, as a count's disk line reads them (refusals.mjs countDiskRefusal), or null when
 * its size could not be read (a WAL that could not be read counts as none).
 *
 * @param {{ bytes: number | null, walBytes?: number | null } | null | undefined} size  start.mjs databaseSize's
 */
export function diskGibOf(size) {
  const bytes = typeof size?.bytes === "number" && Number.isFinite(size.bytes) && size.bytes >= 0 ? size.bytes : null;
  if (bytes === null) return null;
  const wal = typeof size?.walBytes === "number" && Number.isFinite(size.walBytes) && size.walBytes >= 0 ? size.walBytes : 0;
  return (bytes + wal) / GIB;
}

/**
 * Why an add pauses for the disk, in words, or null: the database and its WAL at or over the disk line
 * (clay_search.count.disk_line_gib); its size unread, it pauses too (adding never goes on blind to the disk).
 *
 * @param {{ bytes: number | null, walBytes?: number | null } | null | undefined} size
 * @param {number} lineGib
 * @returns {string | null}
 */
export function addDiskWait(size, lineGib) {
  const gib = diskGibOf(size);
  if (gib === null) {
    return `Adding waits: the database's size could not be read, and adding never goes on blind to the disk. It looks again in ${fmt(ADD_DISK_LOOK_MS / 60_000)} minutes. Nothing is lost.`;
  }
  if (gib < lineGib) return null;
  return `Adding is paused because the database is nearly full (${gib.toFixed(1)} GiB with its WAL, at or over the ${fmt(lineGib)} GiB line). It carries on once room is made. Nothing is lost.`;
}

/**
 * @typedef {{
 *   size: number, taken: number, written: number, held: number, over_room: number, skipped: number, companies_made: number,
 *   stop_code: string | null, count_id: string | null
 * }} AddCard
 */

/**
 * An add's numbers (C10 step 5), pure, from its clay_runs row or as the web lists it (start.mjs CLAY_ADD_FIELDS): its
 * size (the most records it takes), the records taken from the count's list so far, those written as rows, those
 * already in the client's tables now (they reached them after the count: already held, or from a pull since),
 * people past the room at their company now, those skipped (no record kept), the company rows a people add built,
 * how it ended (its stop code) and the count it takes from.
 *
 * @param {any} row
 * @returns {AddCard}
 */
export function addCardOf(row) {
  const p = row?.progress && typeof row.progress === "object" ? row.progress : {};
  const countId = row?.count_id ?? row?.filters?.add?.count_id;
  return {
    size: whole(row?.size_requested),
    taken: whole(row?.taken ?? p.taken),
    written: whole(row?.written),
    held: whole(row?.already_held) + whole(row?.seen_before),
    over_room: whole(row?.over_room),
    skipped: whole(row?.skipped),
    companies_made: whole(row?.companies_made ?? p.companies_made),
    stop_code: typeof (row?.stop_code ?? p.stop_code) === "string" ? (row?.stop_code ?? p.stop_code) : null,
    count_id: typeof countId === "string" ? countId : null,
  };
}

/** What an add left out of the rows, in words, after its head: those in the client's tables now, past the room, skipped. */
function leftOutParts(c) {
  return [
    c.held ? `${fmt(c.held)} already in the client's tables now (they reached them after the count)` : "",
    c.over_room ? `${fmt(c.over_room)} past the people a company holds now` : "",
    c.skipped ? `${fmt(c.skipped)} skipped (no record kept)` : "",
  ].filter(Boolean);
}

/**
 * An add's stop words (clay_runs.stop_reason), by how it ended:
 *   done   the count's list had no more: every record left in it was taken
 *   size   it took its size and the list holds more: Add N's N, the rest staying counted for the next Add; or Add all's
 *          size, what was left when it started, the records its count listed since (Keep counting, Continue) waiting
 *          for the next Add
 *
 * @param {any} row  the add as it ends (its counters, progress and filters.add)
 * @param {"done" | "size"} code
 */
export function addStopWords(row, code) {
  const c = addCardOf(row);
  const rest = leftOutParts(c);
  const tail = rest.length ? `, ${rest.join(", ")}` : "";
  const made = c.companies_made ? ` ${fmt(c.companies_made)} company ${c.companies_made === 1 ? "row was" : "rows were"} built for them.` : "";
  if (code === "size") {
    return row?.filters?.add?.all === true
      ? `${fmt(c.taken)} taken from the count's list, as many as were left when adding started: ${fmt(c.written)} added${tail}. The count has listed more since: they stay counted, and Add takes them later.${made}`
      : `${fmt(c.taken)} taken from the count's list, as asked: ${fmt(c.written)} added${tail}. The rest stays counted, and Add takes it later.${made}`;
  }
  return c.taken === 0
    ? "Nothing was left in the count's list to add."
    : `Every record left in the count's list was taken (${fmt(c.taken)}): ${fmt(c.written)} added${tail}.${made}`;
}
