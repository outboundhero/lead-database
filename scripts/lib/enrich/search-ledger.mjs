// C7 (migration 164): the 3-month general email rule. Every paid general
// email search of a Companies (pipeline) row (C#31 email_extraction_claygent,
// C#32 email_extraction_claygent_2) is recorded against the company
// (enrich_search_ledger, kind 'general_email'), keyed by the shared company
// key inside the client (company-key.mjs ledgerKeyOf: the C6 key, else the
// row's own r1 key). For company_pipeline.general_search_days (90; 0 turns
// the skip off) the company's general email is not searched again, even when
// nothing was found: a row takes the recorded answer instead.
//
// What is recorded (always, whatever the days or the duplicates switch):
//   - only a real provider answer: ai_web done, with a model (an "N/A"
//     included). "Empty prompt", errors, cap waits (needs_key) and skips are
//     not recorded;
//   - a shared-memory hit on C#31 or C#32 (enrich_memory), dated at the
//     memory row's created_at: the payer's paid search. A payer of the same
//     client is named (its search); another client's row never is: the answer
//     names this row, with memory: true;
//   - per column, one answer: { status, value, display, at, found, emails,
//     row_id, memory?, nothing_since? }. found: C#34's regex (emailsIn) finds
//     an address in its company_emails_found; emails: how many;
//   - the per-column merge (one statement, the same SQL for the live path
//     and the seed): a newer answer replaces an older one; dates never move
//     backwards; within the days, a nothing-found answer never replaces a
//     found one: the found answer stays and nothing_since notes the newer
//     search (the column's last search is then that date). searched_at is the
//     newest search of either column.
//
// The rule, in the engine (engine.mjs), after the run condition, C6's gate,
// the inputs and the hash, before the cell cache, shared memory and every
// spend gate (generalSearchPass below); in-memory rows (id 0) never read or
// write the record:
//   - A search asked for on purpose (run_force names the column: Re-run this
//     cell, Re-run this column) on a done or empty cell, or on a first search
//     that stepped aside, searches, and the date moves ("Searched again on
//     request."). Re-run row ('*') and a retry of an error, waiting or running
//     cell read the record like any pass. C6's gate comes first: no force
//     gets a duplicate here.
//   - The row's own saved answer with the same hash keeps counting, inside the
//     days and after them (should-fix b): Run all, a free column's re-run,
//     Re-run row ('*'), a C6 takeover and the backfill's --undo never turn it
//     into a paid search because the days passed. Its record is not even read.
//   - Otherwise the record is read (once a pass for both columns):
//       C#31 takes the recorded C#31 answer; with none it steps aside when C#32
//       has one ("Not searched: ... by the second email search"), read as
//       empty, and C#32 then takes it;
//       C#32 takes the recorded C#32 answer, else a C#31 answer that found an
//       address; it searches when the recorded C#31 found nothing and no C#32
//       answer is inside the days (a search whose second half never answered).
//     A row takes another row's answer only while the duplicate check
//     (company_duplicates) is on for its client (should-fix c): before the
//     owner reviewed the company key, nothing is copied between rows, though
//     every search is still recorded. It never takes the answer of a row a
//     reviewer took out of the company (enrich_company_splits, fix d): that is
//     another company's. Under C6's street rule (option B) the key here is
//     unchanged, so one record holds the answers of every street of a name,
//     city and state: another row's answer is taken only when both rows have
//     the same C6 own row (the row itself when it holds a company record, else
//     the row its mark names; one statement, OWN_ROWS_SQL, read once a pass,
//     only when the record holds another row's answer): the rows of a company
//     whose streets a website joins (C6's website refinement) have one own
//     row, which holds all its streets' records, so they share its answers. A
//     row always takes its own. What that costs, plainly:
//       - the record keeps one answer per search (column), so in a base with
//         two or more companies the companies' answers take each other's
//         place: a company whose answer was replaced searches again (and
//         pays) inside the days, at its next own row after a takeover or a
//         re-work with changed inputs (a re-work with unchanged inputs keeps
//         its own saved answer);
//       - a deleted row has no own row. When a C6 claim takes its company
//         record over by compare-and-set, its answers are given to the new
//         holder in the same transaction (row_id the new holder, searched_by
//         the deleted row: company-records.mjs), so the company's next own row
//         takes them as its own, as 12-17 did. Such an answer is then that
//         row's own: kept with the duplicate check switched off and after the
//         backfill's --undo, and it leaves the record with that row if a
//         reviewer takes that row out of the company. They go with the
//         record of the company it searched for (a street record it held,
//         else K: the re-review's NF2); when its street records are dropped
//         rather than taken (no row of that company passes then, or the
//         decision drops them beside K going to the company with no street),
//         they stay with the deleted row and that company's next own row
//         searches again (NF3);
//       - a row that stopped passing (it gave its company up and holds no
//         record and no mark) or moved to another street keeps its answers
//         under its own name: its former company's next own row does not take
//         them and searches again inside the days (at most once per such
//         change: that search is then its own).
//   - A taken answer keeps its status, value and display; its value gains
//     reused_search { on, again_from, row, found, from, at, key, input_hash,
//     memory? }, it is saved with runs 0 and input_hash NULL, and its note
//     gives the date, the row that answered and "It can be searched again
//     from <date>". A first search that steps aside is skipped with the same
//     kind of marker on its value ({ aside: true, row, from, at, key,
//     input_hash }). Every later pass reads the record again; once the days
//     are over, or with 0 days, a taken answer or a step-aside whose inputs
//     are unchanged (its input_hash) counts as the row's own (should-fix b),
//     while it is still the row's to keep: its own answer always, another
//     row's only while the duplicate check is on, under the same key (a whole
//     company split by a reviewer, or a moved office, gives the row another),
//     with the same C6 own row, and not from a row a reviewer took out of the
//     company. Otherwise it is
//     dropped and the column goes on as if the cell were empty: it takes what
//     the record still gives, or searches. The record's reuses rises once each
//     time a taken answer changes, not once a pass.
//   - Past the days, with no saved answer of its own, the row searches
//     ("Searched again: the last search was on ..., more than 90 days ago.").
//
// Failures: a record that can't be read makes the cell an error (retried),
// unless the row's saved answer stands (nit 7). A failed write leaves the
// answer standing and adds "(not recorded for the 3-month rule: ...)". A
// 42P01 naming enrich_search_ledger turns the rule off: logged once an
// outage, tried again every 5 minutes, back with no restart; any other
// missing relation is a cell error.
//
// The Outcome's line "Searched before, nothing found" reads reused_search
// (company-template-v2.mjs). pruneAnswers (the worker's daily step) drops the
// answers of companies not searched for twice the days (at least 180) and
// keeps the date. The seed (scripts/seed-search-ledger.mjs) folds past
// searches with mergeAnswer and writes them with the same statement.

import { companyKeyOf, isSplit, ledgerKeyOf } from "./company-key.mjs";
import { keyLists } from "./company-key-lists.mjs";
import { savedRowId } from "./company-records.mjs";
import { COMPANY_TEMPLATE_V2 } from "./company-template-v2.mjs";
import { jsonbSafe } from "./jsonb.mjs";
import { emailsIn } from "./pipeline-actions.mjs";
import { flagOn, normTag } from "./settings.mjs";
import {
  asideNote, FIRST_SEARCH, firstFoundNote, GENERAL_SEARCH_KIND, isoDay, lastSearchedMs, LEDGER_BACK_LOG, LEDGER_MISSING_LOG, notRecordedNote,
  OWN_ROWS_SQL, readErrorNote, SEARCHED_ON_REQUEST, searchedAgainNote, searchedNote, SECOND_SEARCH, takenNote, timeMs,
} from "./search-ledger-words.mjs";

/**
 * The record's kind for the general email searches (enrich_search_ledger.kind), and the two email searches of the
 * Companies (pipeline) template by column key: named in search-ledger-words.mjs, which company-records.mjs reads too.
 */
export { FIRST_SEARCH, GENERAL_SEARCH_KIND, SECOND_SEARCH };
/** What the worker's heartbeat lists once it runs the rule: the recompile, the backfill and the seed wait for it. */
export const GENERAL_SEARCH_CAPABILITY = "general_search";
export const GENERAL_SEARCH_COLUMNS = Object.freeze([FIRST_SEARCH, SECOND_SEARCH]);
/** How long the rule stays off after enrich_search_ledger was found missing, before it is tried again. */
export const LEDGER_RETRY_MS = 5 * 60_000;
/** pruneAnswers keeps answers for twice the days, and never fewer days than this. */
export const PRUNE_MIN_DAYS = 180;

const DAY_MS = 86_400_000;
const msg = (/** @type {any} */ e) => String(e?.message ?? e).slice(0, 300);

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {{ status: "done", value: any, display: string | null, at: string, found: boolean, emails: number,
 *             row_id: number, memory?: boolean, nothing_since?: string }} Answer
 * @typedef {{ searched_at: string, answers: Record<string, Answer>, reuses: number }} LedgerEntry
 */

// ── Answers and their merge (pure) ──────────────────────────────────────────

/**
 * How many addresses an email search's answer holds (C#34's regex on its
 * company_emails_found).
 *
 * @param {unknown} value
 */
export function addressesIn(value) {
  const v = value && typeof value === "object" ? /** @type {any} */ (value).company_emails_found : null;
  return emailsIn(v).length;
}

/**
 * The answer to record for a real provider answer (or a shared-memory hit).
 *
 * @param {{ value: unknown, display?: unknown, at: unknown, rowId: unknown, memory?: boolean }} p
 * @returns {Answer}
 */
export function answerFrom({ value, display = null, at, rowId, memory = false }) {
  const ms = timeMs(at);
  if (ms === null) throw new TypeError("answerFrom needs the time of the search");
  const emails = addressesIn(value);
  const v = value && typeof value === "object" && /** @type {any} */ (value).reused_search !== undefined
    ? Object.fromEntries(Object.entries(/** @type {any} */ (value)).filter(([k]) => k !== "reused_search"))
    : value ?? null;
  return {
    status: "done",
    value: v,
    display: display == null ? null : String(display).slice(0, 300),
    at: new Date(ms).toISOString(),
    found: emails > 0,
    emails,
    row_id: Number(rowId),
    ...(memory ? { memory: true } : {}),
  };
}

/** A recorded answer this code can use: done, with a date. */
function usable(/** @type {any} */ a) {
  return a && typeof a === "object" && a.status === "done" && timeMs(a.at) !== null ? /** @type {Answer} */ (a) : null;
}

/** Is a recorded answer inside the days (from its last search)? */
export function isFresh(/** @type {Answer | null | undefined} */ a, /** @type {number} */ days, /** @type {number} */ now) {
  const last = lastSearchedMs(a);
  return days > 0 && last !== null && now - last < days * DAY_MS;
}

/**
 * The per-column merge, in JS (the statement's own rule, recordAnswers): the
 * seed folds each key's answers with it, oldest first.
 *   - no answer kept: the new one;
 *   - the new one not newer than the kept one's last search: the kept one
 *     (dates never move backwards);
 *   - the new one found an address: the new one;
 *   - the kept one found an address and is still inside the days at the new
 *     one's time: the kept one, nothing_since the new one's date;
 *   - otherwise the new one.
 *
 * @param {Answer | null | undefined} kept
 * @param {Answer} next
 * @param {number} days
 * @returns {Answer}
 */
export function mergeAnswer(kept, next, days) {
  const old = usable(kept);
  const tNew = /** @type {number} */ (timeMs(next.at));
  if (!old) return next;
  if (tNew <= /** @type {number} */ (lastSearchedMs(old))) return old;
  if (next.found) return next;
  if (old.found && days > 0 && tNew < /** @type {number} */ (timeMs(old.at)) + days * DAY_MS) return { ...old, nothing_since: next.at };
  return next;
}

/**
 * What a row's email search does with the record (pure), when the row has no
 * saved answer of its own with the same hash and the search is not asked for
 * on purpose: take an answer, step aside (C#31 only), or search ("none").
 * crossRow: the duplicate check is on for the client, so another row's answer
 * may be taken; a row always takes its own. splitOut: whether a reviewer took
 * a row out of this row's company (enrich_company_splits): that row's answer
 * is another company's, never taken by either search (fix d), even with the
 * check on. last (with "none"): the column's last search when it is past the
 * days, for the note of the search.
 *
 * @param {{ column: string, record: LedgerEntry | null | undefined, rowId: unknown, crossRow: boolean, days: number, now: number,
 *           splitOut?: ((rowId: unknown) => boolean) | null }} p
 * @returns {{ kind: "take", answer: Answer, from: string } | { kind: "aside", answer: Answer } | { kind: "none", last: number | null }}
 */
export function decide({ column, record, rowId, crossRow, days, now, splitOut = null }) {
  const answers = record?.answers && typeof record.answers === "object" ? record.answers : {};
  const first = usable(answers[FIRST_SEARCH]);
  const second = usable(answers[SECOND_SEARCH]);
  const ok = (/** @type {Answer | null} */ a) =>
    Boolean(a) && isFresh(a, days, now) && (String(a?.row_id) === String(rowId) || (crossRow && !splitOut?.(a?.row_id)));
  if (column === FIRST_SEARCH) {
    if (ok(first)) return { kind: "take", answer: /** @type {Answer} */ (first), from: FIRST_SEARCH };
    if (ok(second)) return { kind: "aside", answer: /** @type {Answer} */ (second) };
  } else if (column === SECOND_SEARCH) {
    if (ok(second)) return { kind: "take", answer: /** @type {Answer} */ (second), from: SECOND_SEARCH };
    if (ok(first) && first?.found) return { kind: "take", answer: /** @type {Answer} */ (first), from: FIRST_SEARCH };
  }
  const own = column === FIRST_SEARCH ? first : second;
  const last = lastSearchedMs(own) ?? timeMs(record?.searched_at);
  return { kind: "none", last: last !== null && days > 0 && now - last >= days * DAY_MS ? last : null };
}

/** A taken answer's marker (reused_search), or null. */
export function markerOf(/** @type {{ status?: string, value?: any } | null | undefined} */ cell) {
  const m = cell?.status === "done" && cell.value && typeof cell.value === "object" ? cell.value.reused_search : null;
  return m && typeof m === "object" ? m : null;
}

/** A first search's step-aside marker (reused_search on its skipped cell's value), or null. */
export function asideOf(/** @type {{ status?: string, value?: any } | null | undefined} */ cell) {
  const m = cell?.status === "skipped" && cell.value && typeof cell.value === "object" ? cell.value.reused_search : null;
  return m && typeof m === "object" && m.aside === true ? m : null;
}

/** Which recorded answer a marker names: a change of it is one more reuse. */
const identity = (/** @type {any} */ m) => (m ? `${m.from}|${m.at}|${m.row}` : null);

/**
 * The cell of an email search that takes a recorded answer: its status,
 * value and display, the value marked reused_search, runs 0, input_hash NULL.
 * key: the record key the answer was taken under (the engine always gives
 * it): a row whose key changes no longer keeps another row's answer.
 *
 * @param {{ column: string, answer: Answer, from: string, rowId: unknown, days: number, hash: string, key?: string | null }} p
 */
export function takenCell({ column, answer, from, rowId, days, hash, key = null }) {
  const last = /** @type {number} */ (lastSearchedMs(answer));
  const marker = {
    on: isoDay(last),
    again_from: isoDay(last + days * DAY_MS),
    row: Number(answer.row_id),
    found: answer.found === true,
    from,
    at: answer.at,
    ...(key ? { key } : {}),
    input_hash: hash,
    ...(answer.memory ? { memory: true } : {}),
  };
  const base = answer.value && typeof answer.value === "object" && !Array.isArray(answer.value) ? answer.value : { answer: answer.value ?? null };
  return {
    status: "done",
    value: { ...base, reused_search: marker },
    display: answer.display ?? null,
    note: from === column ? takenNote({ answer, rowId, days }) : firstFoundNote({ answer, rowId, days }),
    input_hash: null,
    runs: 0,
  };
}

/**
 * The cell of the first email search stepping aside for the second's
 * recorded answer: skipped (read as empty), its value only the marker
 * (reused_search { aside: true, row, from, at, key, input_hash }), so past the
 * days a re-work with the same inputs keeps it, as it keeps a taken answer
 * (should-fix b), rather than searching.
 *
 * @param {{ answer: Answer, rowId: unknown, days: number, hash?: string | null, key?: string | null }} p
 */
export function asideCell({ answer, rowId, days, hash = null, key = null }) {
  const marker = {
    aside: true,
    row: Number(answer.row_id),
    from: SECOND_SEARCH,
    at: answer.at,
    ...(key ? { key } : {}),
    ...(hash ? { input_hash: hash } : {}),
  };
  return { status: "skipped", value: { reused_search: marker }, display: null, note: asideNote({ answer, rowId, days }) };
}

// ── The record in the database ──────────────────────────────────────────────

/**
 * One column's merge in SQL (mergeAnswer's rule): O the kept answer
 * (l.answers), N the new one (EXCLUDED.answers), $3 the days.
 *
 * @param {string} col  a column key (one of GENERAL_SEARCH_COLUMNS: never from input)
 */
function mergeSql(col) {
  const O = `(l.answers -> '${col}')`;
  const N = `(EXCLUDED.answers -> '${col}')`;
  const tN = `(${N} ->> 'at')::timestamptz`;
  const lastO = `greatest((${O} ->> 'at')::timestamptz, (${O} ->> 'nothing_since')::timestamptz)`;
  return `CASE
      WHEN jsonb_typeof(${O}) IS DISTINCT FROM 'object' OR (${O} ->> 'status') IS DISTINCT FROM 'done' OR (${O} ->> 'at') IS NULL THEN ${N}
      WHEN ${tN} <= ${lastO} THEN ${O}
      WHEN coalesce((${N} ->> 'found')::boolean, false) THEN ${N}
      WHEN coalesce((${O} ->> 'found')::boolean, false) AND $3::int > 0
           AND ${tN} < (${O} ->> 'at')::timestamptz + make_interval(days => $3::int)
        THEN ${O} || jsonb_build_object('nothing_since', ${N} -> 'at')
      ELSE ${N}
    END`;
}

const MERGED_ANSWERS = `l.answers${GENERAL_SEARCH_COLUMNS.map(
  (c) => `\n    || CASE WHEN EXCLUDED.answers ? '${c}' THEN jsonb_build_object('${c}', ${mergeSql(c)}) ELSE '{}'::jsonb END`
).join("")}`;

/**
 * The write of the live path and the seed: entries ($2, a JSON list of
 * { client_tag, key, searched_at, answers }, one per key) inserted, or merged
 * per column into the kept entry. An entry the merge leaves as it was is not
 * written (a second run of the seed writes nothing). $1 the kind, $3 the days.
 */
export const LEDGER_UPSERT = `
  INSERT INTO enrich_search_ledger AS l (kind, client_tag, key, searched_at, answers)
  SELECT $1::text, x.client_tag, x.key, x.searched_at, x.answers
    FROM jsonb_to_recordset($2::jsonb) AS x(client_tag text, key text, searched_at timestamptz, answers jsonb)
  ON CONFLICT (kind, client_tag, key) DO UPDATE
     SET answers = ${MERGED_ANSWERS},
         searched_at = greatest(l.searched_at, EXCLUDED.searched_at)
   WHERE (${MERGED_ANSWERS}) IS DISTINCT FROM l.answers OR greatest(l.searched_at, EXCLUDED.searched_at) IS DISTINCT FROM l.searched_at
  RETURNING client_tag, key, searched_at, answers, reuses, (xmax::text = '0') AS inserted`;

/** A record as read back: searched_at as an ISO text. */
function entryOf(/** @type {any} */ r) {
  if (!r) return null;
  return {
    searched_at: new Date(/** @type {number} */ (timeMs(r.searched_at))).toISOString(),
    answers: r.answers && typeof r.answers === "object" ? r.answers : {},
    reuses: Number(r.reuses) || 0,
  };
}

/**
 * A company's record, or null.
 *
 * @param {Db} db
 * @param {{ tag: string, key: string }} p
 * @returns {Promise<LedgerEntry | null>}
 */
export async function readLedger(db, { tag, key }) {
  const { rows: [r] } = await db.query(
    `SELECT searched_at, answers, reuses FROM enrich_search_ledger WHERE kind = $1 AND client_tag = $2 AND key = $3`,
    [GENERAL_SEARCH_KIND, tag, key]
  );
  return entryOf(r);
}

/**
 * Records answers of one company (column key -> answer), merged per column
 * into what is kept. Returns the record as it now is, or null when the merge
 * left it as it was (nothing written).
 *
 * @param {Db} db
 * @param {{ tag: string, key: string, answers: Record<string, Answer>, days: number }} p
 * @returns {Promise<(LedgerEntry & { inserted: boolean }) | null>}
 */
export async function recordAnswers(db, { tag, key, answers, days }) {
  const cols = Object.keys(answers).filter((c) => GENERAL_SEARCH_COLUMNS.includes(c));
  if (!cols.length) throw new TypeError("recordAnswers needs an answer of an email search");
  const searchedAt = Math.max(...cols.map((c) => /** @type {number} */ (timeMs(answers[c].at))));
  // Text made safe for jsonb first (no NUL, no lone half of a surrogate pair), as the engine does for cells and memory.
  const entry = { client_tag: tag, key, searched_at: new Date(searchedAt).toISOString(), answers: jsonbSafe(Object.fromEntries(cols.map((c) => [c, answers[c]]))) };
  const { rows: [r] } = await db.query(LEDGER_UPSERT, [GENERAL_SEARCH_KIND, JSON.stringify([entry]), Math.max(0, Math.floor(days) || 0)]);
  return r ? { .../** @type {LedgerEntry} */ (entryOf(r)), inserted: r.inserted === true } : null;
}

/**
 * One more row took the company's recorded answer.
 *
 * @param {Db} db
 * @param {{ tag: string, key: string }} p
 */
export async function countReuse(db, { tag, key }) {
  await db.query(`UPDATE enrich_search_ledger SET reuses = reuses + 1 WHERE kind = $1 AND client_tag = $2 AND key = $3`, [GENERAL_SEARCH_KIND, tag, key]);
}

/**
 * The worker's daily step: the answers of companies not searched for twice
 * the days (at least PRUNE_MIN_DAYS) are dropped, and their date is kept (the
 * cell panel still says when). In batches, oldest first.
 *
 * @param {Db} db
 * @param {{ days: number, batch?: number, maxBatches?: number }} p
 * @returns {Promise<{ entries: number, keepDays: number }>}
 */
export async function pruneAnswers(db, { days, batch = 5_000, maxBatches = 200 }) {
  const keepDays = Math.max(PRUNE_MIN_DAYS, 2 * (Number.isInteger(days) && days > 0 ? days : 0));
  let entries = 0;
  for (let i = 0; i < maxBatches; i++) {
    const r = await db.query(
      `WITH p AS (
         SELECT kind, client_tag, key FROM enrich_search_ledger
          WHERE searched_at < now() - make_interval(days => $1::int) AND answers <> '{}'::jsonb
          ORDER BY searched_at LIMIT $2
       )
       UPDATE enrich_search_ledger l SET answers = '{}'::jsonb
         FROM p WHERE l.kind = p.kind AND l.client_tag = p.client_tag AND l.key = p.key`,
      [keepDays, batch]
    );
    entries += r.rowCount ?? 0;
    if ((r.rowCount ?? 0) < batch) break;
  }
  return { entries, keepDays };
}

// ── enrich_search_ledger missing (42P01) ────────────────────────────────────

let logLine = (/** @type {string} */ m) => console.log(`${new Date().toISOString()} ${m}`);
/** @type {{ retryAt: number } | null} */
let outage = null;

/** The worker hands its log here (one line an outage, one when it is back). */
export function setLedgerLog(/** @type {(m: string) => void} */ fn) {
  if (typeof fn === "function") logLine = fn;
}

/** Is this the missing enrich_search_ledger (and no other relation)? */
export function ledgerMissing(/** @type {any} */ e) {
  return e?.code === "42P01" && /enrich_search_ledger/.test(String(e?.message ?? ""));
}

/** Is the rule off for now (the table was missing less than LEDGER_RETRY_MS ago)? */
export function ledgerOff(now = Date.now()) {
  return outage !== null && now < outage.retryAt;
}

function noteMissing(now = Date.now()) {
  if (!outage) logLine(LEDGER_MISSING_LOG);
  outage = { retryAt: now + LEDGER_RETRY_MS };
}

function noteThere() {
  if (!outage) return;
  outage = null;
  logLine(LEDGER_BACK_LOG);
}

/**
 * For tests: the rule's outage state; the 5 minutes ended now (the outage still known, so its end is logged); and a
 * reset (no outage, nothing logged).
 */
export function searchLedgerState() {
  return { off: ledgerOff(), retryAt: outage?.retryAt ?? null };
}
export function retryLedgerNow() {
  if (outage) outage = { retryAt: 0 };
}
export function resetSearchLedgerState() {
  outage = null;
}

// ── The engine's pass ───────────────────────────────────────────────────────

/**
 * A row's record key (enrich_search_ledger.key): its company key, keyed with
 * the worker's lists (the shared sites and a reviewer's splits), else its own
 * r1 key (its row_key, read only then). The values are the row's, as the
 * "Duplicate of" step reads them: company, use_city, use_state, domain.
 * splitOut tells whether a reviewer took a row out of this row's company
 * (the whole company split, or that row; enrich_company_splits, read with
 * the same lists): its answers are another company's. An r1 key holds one
 * row's searches only, so no row is ever split out of it.
 *
 * @param {Db} db
 * @param {{ rowId: string, tag: string, values: Record<string, any>, rowKey?: string | null }} p
 * @returns {Promise<{ key: string, rule: string, splitOut: (rowId: unknown) => boolean } | null>}
 */
export async function ledgerKeyForRow(db, { rowId, tag, values, rowKey = null }) {
  const lists = await keyLists(db);
  const input = { company: values.company, city: values.use_city, state: values.use_state, domain: values.domain, clientTag: tag, rowId };
  const company = companyKeyOf(input, lists);
  if (company) return { key: company.key, rule: company.rule, splitOut: (/** @type {unknown} */ other) => isSplit(lists, tag, company.base, other) };
  let rk = rowKey;
  if (rk == null) {
    const { rows: [r] } = await db.query(`SELECT row_key FROM enrich_rows WHERE id = $1::bigint`, [rowId]);
    rk = r?.row_key ?? null;
  }
  const k = ledgerKeyOf({ ...input, rowKey: rk }, lists);
  return k ? { key: k.key, rule: k.rule, splitOut: () => false } : null;
}

// Each row's C6 own row (the street rule): the row itself when it holds a company record, else the row its mark names,
// else none (no record and no mark: free, no key, or deleted). $1 the rows. The screens read it the same way
// (search-ledger-words.mjs OWN_ROWS_SQL).
const OWN_ROWS = OWN_ROWS_SQL;

/**
 * The rule for one pass of one row (engine.mjs runRow), or null when it does
 * not apply: not a Companies (pipeline) table, or a row in memory (id 0).
 * The key and the record are read at most once a pass, the first time an
 * email search needs them; the rows' C6 own rows (OWN_ROWS) at most once a
 * pass for each row, only with the duplicate check on and another row's
 * answer to weigh.
 *
 * @param {{ db: Db | null, row: { id?: unknown, run_force?: string[] | null } | null, table: { template?: string, client_tag?: string } | null,
 *           values: Record<string, any>, settings: any, now?: number }} p
 */
export function generalSearchPass({ db, row, table, values, settings, now = Date.now() }) {
  if (!db || table?.template !== COMPANY_TEMPLATE_V2) return null;
  const rowId = savedRowId(row?.id);
  const tag = normTag(table?.client_tag);
  if (!rowId || !tag) return null;
  const raw = settings?.company_pipeline?.general_search_days;
  const days = Number.isInteger(raw) && raw >= 0 ? raw : 90;
  let crossRow = false;
  try {
    crossRow = flagOn(settings, "company_duplicates", tag);
  } catch {
    crossRow = false; // settings made before 164: off
  }
  /** @type {Promise<{ key: string, rule: string, splitOut: (rowId: unknown) => boolean } | null> | null} */
  let keyP = null;
  /** @type {Promise<LedgerEntry | null> | null} */
  let recordP = null;
  const keyOf = () => (keyP ??= ledgerKeyForRow(db, { rowId, tag, values }));
  const record = () =>
    (recordP ??= keyOf().then(async (k) => {
      if (!k) return null;
      const r = await readLedger(db, { tag, key: k.key });
      noteThere();
      return r;
    }));
  /**
   * The rows' C6 own rows read so far this pass (row id -> own row id, or null for none).
   * @type {Map<string, string | null>}
   */
  const owns = new Map();
  /**
   * Reads the C6 own rows of this row and of these rows (OWN_ROWS, one statement), those not read yet this pass.
   *
   * @param {unknown[]} ids
   */
  const readOwns = async (ids) => {
    const want = [...new Set([rowId, ...ids.map((x) => savedRowId(x)).filter((x) => x !== null)])].filter((x) => !owns.has(x));
    if (!want.length) return;
    const { rows } = await db.query(OWN_ROWS, [want]);
    for (const x of want) owns.set(x, null);
    for (const r of rows) owns.set(String(r.id), r.own == null ? null : String(r.own));
  };
  /** Is another row's answer this row's company's (C6's street rule): both rows have one own row, the same (read first)? */
  const sameCompany = (/** @type {unknown} */ other) => {
    const mine = owns.get(rowId) ?? null;
    const theirs = owns.get(String(savedRowId(other) ?? "")) ?? null;
    return mine !== null && theirs !== null && mine === theirs;
  };
  /**
   * Is a kept marker (a taken answer, or a first search that stepped aside)
   * still this row's to keep? Its own answer always. Another row's only while
   * the duplicate check is on for the client (should-fix c), under the key it
   * was taken under (a reviewer's whole-company split, or a moved office,
   * gives this row another key), with the same C6 own row as this row (the
   * street rule: one record holds every street's answers), and never one of a
   * row a reviewer took out of the company (fix d): with the check switched
   * off (the backfill's --undo too) or after such a verdict, a copied answer
   * is dropped.
   *
   * @param {any} m
   */
  const stillOurs = async (m) => {
    if (String(m?.row ?? "") === rowId) return true;
    if (!crossRow || typeof m?.key !== "string" || !m.key) return false;
    const k = await keyOf();
    if (!k || k.key !== m.key || k.splitOut(m.row)) return false;
    await readOwns([m.row]);
    return sameCompany(m.row);
  };

  /**
   * One answer recorded (a paid one, or a memory hit), and the words added to
   * the cell's note: the dated sentence, or why it was not recorded. Nothing
   * while the table is missing.
   *
   * @param {string} column
   * @param {Answer} answer
   */
  const write = async (column, answer) => {
    if (ledgerOff()) return "";
    try {
      const k = await keyOf();
      if (!k) return "";
      const r = await recordAnswers(db, { tag, key: k.key, answers: { [column]: answer }, days });
      if (r) recordP = Promise.resolve({ searched_at: r.searched_at, answers: r.answers, reuses: r.reuses });
      noteThere();
      return searchedNote({ at: /** @type {number} */ (timeMs(answer.at)), days, now });
    } catch (e) {
      if (ledgerMissing(e)) {
        noteMissing();
        return "";
      }
      return notRecordedNote(msg(e));
    }
  };

  return {
    days,
    crossRow,
    /** Is this one of the two email searches? */
    applies: (/** @type {{ key: string }} */ col) => GENERAL_SEARCH_COLUMNS.includes(col.key),
    /**
     * Before the cell cache: keep the saved cell, put a cell (taken, stepping
     * aside, or an error), or search (why: the words put before the note).
     *
     * @param {{ col: { key: string, name?: string }, prev: any, hash: string }} p
     * @returns {Promise<{ kind: "keep" } | { kind: "put", cell: Record<string, any>, retryable?: string } | { kind: "search", why: string | null }>}
     */
    async before({ col, prev, hash }) {
      const force = new Set(row?.run_force ?? []);
      const saved = prev && (prev.status === "done" || prev.status === "empty");
      // Asked for on purpose: Re-run this cell or this column (run_force names it), on a done or empty cell, or on a
      // skipped one (a first search that stepped aside, or one whose run condition failed before). A retry of an error,
      // waiting or running cell, and Re-run row ('*'), read the record like any pass.
      if (force.has(col.key) && (saved || prev?.status === "skipped")) return { kind: "search", why: SEARCHED_ON_REQUEST };
      const marker = markerOf(prev);
      // The row's own saved answer with the same hash: kept, inside the days and after (should-fix b).
      if (saved && !marker && prev.input_hash === hash) return { kind: "keep" };
      // A taken answer, or a first search that stepped aside, with the same inputs: when the record gives nothing (past
      // the days, at 0 days, the rule off), kept as the row's own (should-fix b) while it is still the row's to keep.
      const kept = marker ?? asideOf(prev);
      const keepSame = async () => {
        if (!kept || kept.input_hash !== hash) return false;
        try {
          return await stillOurs(kept);
        } catch {
          return true; // its key can't be read now: kept as it is, and looked at again on the next pass
        }
      };
      if (days === 0 || ledgerOff()) return (await keepSame()) ? { kind: "keep" } : { kind: "search", why: null };
      let rec;
      try {
        rec = await record();
      } catch (e) {
        if (ledgerMissing(e)) {
          noteMissing();
          return (await keepSame()) ? { kind: "keep" } : { kind: "search", why: null };
        }
        if (await keepSame()) return { kind: "keep" };
        return { kind: "put", cell: { status: "error", note: readErrorNote(msg(e)) }, retryable: `${col.name ?? col.key}: the search record could not be read` };
      }
      // Resolved: the record was read under it.
      const k = await keyOf();
      let splitOut = k?.splitOut ?? null;
      // C6's street rule: another row's answer only from a row of this row's company (the same own row). Read only with
      // the check on and another row's answer in the record; a failed read is an error, retried, unless the saved
      // answer stands (as a record that can't be read).
      const others = crossRow && rec?.answers ? Object.values(rec.answers).map((a) => a?.row_id).filter((x) => x != null && String(x) !== rowId) : [];
      if (others.length) {
        try {
          await readOwns(others);
        } catch (e) {
          if (await keepSame()) return { kind: "keep" };
          return { kind: "put", cell: { status: "error", note: readErrorNote(msg(e)) }, retryable: `${col.name ?? col.key}: the search record could not be read` };
        }
        const split = splitOut;
        splitOut = (/** @type {unknown} */ o) => Boolean(split?.(o)) || !sameCompany(o);
      }
      const d = decide({ column: col.key, record: rec, rowId, crossRow, days, now, splitOut });
      if (d.kind === "take") {
        const cell = takenCell({ column: col.key, answer: d.answer, from: d.from, rowId, days, hash, key: k?.key ?? null });
        if (k && identity(marker) !== identity(cell.value.reused_search)) {
          await countReuse(db, { tag, key: k.key }).catch(() => {}); // a counter: the answer stands either way
        }
        return { kind: "put", cell };
      }
      if (d.kind === "aside") return { kind: "put", cell: asideCell({ answer: d.answer, rowId, days, hash, key: k?.key ?? null }) };
      if (await keepSame()) return { kind: "keep" };
      return { kind: "search", why: d.last !== null ? searchedAgainNote({ last: d.last, days }) : null };
    },
    /**
     * A paid answer: recorded when it is a real provider answer (done, with a
     * model). Returns the words for the cell's note.
     *
     * @param {{ key: string }} col
     * @param {{ status: string, value?: any, display?: any, model?: string | null }} res
     * @param {Date} started
     */
    async recordPaid(col, res, started) {
      if (res?.status !== "done" || !res.model) return "";
      return write(col.key, answerFrom({ value: res.value, display: res.display, at: started, rowId }));
    },
    /**
     * A shared-memory hit: recorded, dated at the memory row's created_at (the
     * payer's search). A payer of this client is named (the answer is its
     * search; a hit on its own remembered answer never takes the record from
     * it); another client's row never is: the answer then names this row,
     * memory: true.
     *
     * @param {{ key: string }} col
     * @param {{ status: string, value?: any, display?: any, created_at?: unknown, client_tag?: unknown, row_id?: unknown }} hit
     */
    async recordHit(col, hit) {
      if (hit?.status !== "done" || timeMs(hit.created_at) === null) return "";
      const payer = normTag(hit.client_tag) === tag ? savedRowId(hit.row_id) : null;
      return write(col.key, answerFrom({ value: hit.value, display: hit.display, at: hit.created_at, rowId: payer ?? rowId, memory: !payer }));
    },
  };
}
