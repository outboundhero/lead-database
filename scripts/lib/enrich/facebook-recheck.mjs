// The Facebook re-check (the C8 fix, 2026-12-22): the rows the Facebook steps
// already worked, judged again by rules 2 with NO paid call. The command is
// scripts/recheck-facebook-emails.mjs; this module holds its scan, its plan
// (planRow, pure: what it reads comes in through ctx, so the offline harness
// runs it unchanged), its counts and its --apply.
//
// Why a script, not an engine pass: the pick and the check are free steps the
// engine runs again on every pass (cache: false), so no hash or version bump
// re-judges them; while the clients' switch is off a pass skips all six
// columns; and a pass reruns every free step of the row (the office, the held
// lookups, C6's claim, which writes). So the re-check reads each worked row's
// own stored answers (its search's results in facebook_search, its page read in
// facebook_page_contact), and the shared memory only for a pick that changed,
// and runs the very code the engine runs: FACEBOOK_ACTIONS.facebook_page_pick
// and facebook_email_check, their inputs evaluated from the table's compiled
// columns (formula.mjs, strict as runRow is). It never runs a paid step:
//   - same page as the stored pick: the stored page read;
//   - another page: the stored cell when it has that very hash (cellHash),
//     else the shared memory (facebook_page_contact_v1, the page key, still
//     fresh), planned as the engine writes a reused answer; else the row
//     WAITS: the page read is needs_key with the words spend.mjs gives for
//     AnyAPI's cap now (CAP_NOT_SET while it is 0), the steps after it wait for
//     it, and the row is 'waiting'. The worker's waiting sweep knows those words
//     and queues the row only once AnyAPI has calls left; the switch then
//     decides what that pass does.
// The holders of an accepted address are read live (facebook-actions.mjs
// holdersOf), less the Facebook steps' own outputs for the rows being judged
// again (their contacts and General rows, and the leads promotion made from
// them), plus the addresses this pass accepted earlier: rows are planned in
// row id order, so the first location keeps a shared address, as the engine
// does.
//
// A row no longer eligible (a duplicate since, C#36 wrote an address since,
// the client's rules no longer pass it) is judged by the same rules with no
// cell written; its Facebook address is taken back only when the rules no
// longer accept it (a duplicate's address follows its company's own row under
// C6, and stays when it is still right).
//
// What a row accepted before is read from the General side (the review of
// the C8 fix, H2): the client's Facebook General rows (the Facebook
// write-to's source) by the company row their key names, beside the rows the
// write-to's cell names. An acceptance counts while one of its General rows
// is live (found in facebook); a pass that cleared the row's Facebook cells
// since (switched off, an error, a wait) leaves its General rows where they
// are, so the scan also reads every row holding a live one, whatever its
// check says now, and judges it again from its free link (worked out again,
// free) and the shared memory (the search's 90 days, the page's year), or it
// waits. A check that accepted an address no General row holds (a --no-new
// apply) is an acceptance still to write: a later run without --no-new
// writes it (M2).
//
// Each plan is one of: unchanged (the same verdict, page and address: nothing
// written, which is where a second run lands); retract (an accepted address no
// longer accepted, or accepted at another address: facebook-retract.mjs);
// new (an address accepted now: the write-to writes its General row, unless
// --no-new); wait (a page never read); change (another verdict that writes
// cells only); left (busy, in error, waiting on another step, a promotion
// importing its contact, the holders unreadable).
//
// --apply (scripts/recheck-facebook-emails.mjs refuses it until every worker
// lists facebook_rules_v2, every table in scope has the new inputs, and the
// database is under its bulk write limit) works pages of at most 50 rows,
// each in a transaction of its own (bulk-write.mjs inTransaction): the company
// rows locked FOR UPDATE SKIP LOCKED (a row being worked is left), their six
// Facebook cells read again (one that moved since the scan leaves the row), the
// General rows and contacts a retraction touches locked, then the planned
// cells (each keeping `was`, its old cell, for --undo), the retractions, the
// new General rows and the waits written. After each commit the listings are
// put right, each step tried again on a transient failure; one that still
// fails is reported, and the next --apply puts the listings of every row an
// earlier run re-checked right again (L2).

import { evaluate, isEmpty, makeContext, refs } from "./formula.mjs";
import { cellHash, displayOf, memoryKey, memoryKindOf, recall, stable } from "./engine.mjs";
import { FACEBOOK_ACTIONS, holdersOf, searchableName } from "./facebook-actions.mjs";
import { emailOf, FACEBOOK_FOUND_IN, FACEBOOK_RULES_VERSION } from "./facebook.mjs";
import { COMPANY_COLUMNS_V2, COMPANY_TEMPLATE_V2, FACEBOOK_COLUMN_KEYS, FACEBOOK_MEMORY } from "./company-template-v2.mjs";
import { CAP_NOT_SET, CAP_REACHED } from "./spend.mjs";
import { RECHECK_NOTE } from "./recheck-note.mjs";
import { FACEBOOK_WRITE_SOURCE, relistAfterRetraction, restoreFacebookRows, retractFacebookRows } from "./facebook-retract.mjs";
import { relist, RETRACTED_FOUND_IN, WAITING_OUTCOME } from "./project-contacts.mjs";
import { LIVE_BATCH_SQL } from "./promote.mjs";
import { inTransaction, transient } from "./bulk-write.mjs";
import { INBOX_TEMPLATE } from "./inbox-template.mjs";

/** The inputs rules 2 adds to the two free columns: a table compiled before them reads as stricter (they are empty). */
export const RULES_2_INPUTS = Object.freeze({
  facebook_page: Object.freeze(["phone", "website", "domain"]),
  facebook_email: Object.freeze(["street", "website", "domain", "source", "hq"]),
});
/** The note every cell the re-check writes starts with (recheck-note.mjs, which the worker's waiting sweep reads too). */
export { RECHECK_NOTE };
/** The most rows one --apply transaction works. */
export const APPLY_PAGE = 50;
/** The most rows one scan statement reads. */
export const SCAN_PAGE = 200;

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const msg = (e) => String(/** @type {any} */ (e)?.message ?? e).slice(0, 300);

/**
 * The re-check's guard against any vendor call: fetch replaced by one that throws and counts. The dry run prints its
 * counter ("vendor calls: 0"), and --apply refuses to finish when it is above 0. The database is reached through pg's
 * sockets, never fetch.
 *
 * @param {{ fetch?: any }} [target]
 * @returns {{ calls: number, restore: () => void }}
 */
export function installFetchGuard(target = globalThis) {
  const prev = target.fetch;
  const guard = {
    calls: 0,
    restore: () => {
      target.fetch = prev;
    },
  };
  target.fetch = async (/** @type {any} */ input) => {
    guard.calls++;
    throw new Error(`The Facebook re-check makes no network call (refused: ${String(input?.url ?? input).slice(0, 80)})`);
  };
  return guard;
}

/**
 * Why the re-check refuses to start, or null: AnyAPI's key is in its environment (the key never reaches this script;
 * it only ever reads stored answers).
 *
 * @param {Record<string, string | undefined>} env
 */
export function keyRefusal(env) {
  return text(env?.ANYAPI_API_KEY)
    ? "Refused: ANYAPI_API_KEY is set in this script's environment. The re-check never calls AnyAPI; run it without the key. Nothing read or written."
    : null;
}

/**
 * @typedef {{ status: string, value: any, display?: string | null, note?: string | null, input_hash?: string | null, updated_at?: string | null }} Cell
 * @typedef {{ id: string, row_key: string, run_status: string, found_in: string | null,
 *             contact: { verdict: string | null, usable: boolean, held: boolean, outcome: string | null, promote_state: string | null,
 *                        lead_id: string | null, lead_exists: boolean, auto_push_state: string | null, auto_push_batch_id: string | null,
 *                        company_row_id: string | null, moved_from: string | null, promoting: boolean } | null }} GeneralRow
 * @typedef {{ id: number, tableId: string, clientTag: string, runStatus: string, cells: Map<string, Cell>, general: GeneralRow[],
 *             summary?: { listed: boolean, emails: number } | null }} ScanRow
 * @typedef {{ key: string, name?: string, kind: string, action?: string | null, formula?: string | null, inputs?: Record<string, string> | null,
 *             run_if?: string | null, config?: Record<string, any> | null, phase?: number }} Column
 */

// ── Columns ─────────────────────────────────────────────────────────────────

/** The template's own spec of a Facebook column (company-template-v2.mjs): its run condition and inputs as rules 2 compiles them. */
const SPEC = new Map(COMPANY_COLUMNS_V2.filter((c) => FACEBOOK_COLUMN_KEYS.includes(c.key)).map((c) => [c.key, c]));

/**
 * Does a table's compiled column hold rules 2's new inputs? A table compiled before them is recompiled first
 * (recompile-pipeline-tables.mjs --kinds=companies); the dry run meanwhile reads the template's own inputs and says so.
 *
 * @param {Map<string, Column>} columns
 */
export function hasRules2Inputs(columns) {
  return Object.entries(RULES_2_INPUTS).every(([key, names]) => names.every((n) => Object.hasOwn(columns.get(key)?.inputs ?? {}, n)));
}

/**
 * The column as the re-check evaluates it: the table's compiled one; for the two free columns of a table compiled
 * before rules 2, the template's inputs in its place (fromTemplate).
 *
 * @param {Map<string, Column>} columns
 * @param {string} key
 * @returns {{ col: Column | null, fromTemplate: boolean }}
 */
function columnFor(columns, key) {
  const col = columns.get(key) ?? null;
  if (!col || !Object.hasOwn(RULES_2_INPUTS, key)) return { col, fromTemplate: false };
  const names = RULES_2_INPUTS[/** @type {keyof typeof RULES_2_INPUTS} */ (key)];
  if (names.every((n) => Object.hasOwn(col.inputs ?? {}, n))) return { col, fromTemplate: false };
  return { col: { ...col, inputs: { ...(col.inputs ?? {}), ...(SPEC.get(key)?.inputs ?? {}) } }, fromTemplate: true };
}

/** The cell keys a plan reads: every reference of the Facebook columns, the Outcome and the write-to, and their own cells. */
export function keysRead(columns) {
  const keys = new Set([...FACEBOOK_COLUMN_KEYS, "company_outcome", "duplicate_of"]);
  for (const key of [...FACEBOOK_COLUMN_KEYS, "company_outcome"]) {
    const { col } = columnFor(columns, key);
    if (!col) continue;
    for (const t of [col.run_if, col.formula, ...Object.values(col.inputs ?? {})]) for (const k of refs(t)) keys.add(k);
  }
  return [...keys];
}

// ── Strict evaluation, as runRow does it ────────────────────────────────────

/**
 * Evaluates an expression over the row's values as runRow does in a template table: one that reads a cell in error
 * gives an error, one that reads a waiting cell waits ("Waiting for <names>"), a branch that never reaches them keeps
 * its answer.
 *
 * @param {any} fctx  formula.mjs makeContext()
 * @param {string} expr
 * @param {{ values: Record<string, any>, failed: Set<string>, waiting: Set<string>, names: Map<string, string> }} st
 * @returns {{ value?: any, blocked?: { status: "error" | "needs_key", note: string }, error?: string }}
 */
function strictEval(fctx, expr, st) {
  const read = { failed: new Set(), waiting: new Set() };
  const scope = new Proxy(st.values, {
    get: (t, k) => {
      if (typeof k === "string") {
        if (st.failed.has(k)) read.failed.add(k);
        else if (st.waiting.has(k)) read.waiting.add(k);
      }
      return t[/** @type {any} */ (k)];
    },
  });
  let value;
  let error = null;
  try {
    value = evaluate(fctx, expr, scope);
  } catch (e) {
    error = msg(e);
  }
  const named = (/** @type {Set<string>} */ s) => [...s].map((k) => st.names.get(k) ?? k).join(", ");
  if (read.failed.size) return { blocked: { status: "error", note: `Not worked out: ${named(read.failed)} failed` } };
  if (read.waiting.size) return { blocked: { status: "needs_key", note: `Waiting for ${named(read.waiting)}` } };
  return error ? { error } : { value };
}

// ── The plan of one row ─────────────────────────────────────────────────────

/**
 * @typedef {{ status: string, value: any, display: string | null, note: string | null, input_hash: string | null }} PlannedCell
 * @typedef {{ id: number, tableId: string, clientTag: string, action: "unchanged" | "retract" | "new" | "wait" | "change" | "left",
 *             from: string | null, to: string | null, left: string | null, eligible: boolean, why: string, page: string | null,
 *             email: string | null, oldEmail: string | null, cells: Record<string, PlannedCell>, retract: string[], write: boolean,
 *             accept: boolean, wait: boolean, reused: boolean, fromTemplate: boolean, rebuilt: boolean, outcome: string | null,
 *             stamps: Record<string, string | null>, contacts: GeneralRow["contact"][], writeInputs: Record<string, any> | null,
 *             rechecked: boolean, listedByIt: boolean, takenContacts: Array<{ company_row_id: string | null, moved_from: string | null }> }} Plan
 * @typedef {{ status: string, value: any, display?: string | null, client_tag?: string | null, created_at?: any }} Remembered
 * @typedef {{ columns: Map<string, Column>, day: string, capWords: string, scope: Set<number>, kept: Map<string, any[]>,
 *             memory: (key: string, kind?: string) => Promise<Remembered | null>,
 *             holders: (email: string, rowId: number) => Promise<{ own: boolean, holders: any[] }>,
 *             link?: ((inputs: Record<string, any>, rowId: number) => Promise<any>) | null, noNew?: boolean }} PlanCtx
 */

/** The search's and the page read's memory kinds (company-template-v2.mjs FACEBOOK_MEMORY). */
const SEARCH_MEMORY = FACEBOOK_MEMORY.search.memory;
const PAGE_MEMORY = FACEBOOK_MEMORY.page.memory;

/** The address a Facebook General row's key names ("w:<company row>:<address>"), or null. */
export const keyEmail = (/** @type {{ row_key?: string | null }} */ g) => {
  const k = String(g?.row_key ?? "");
  const at = k.startsWith("w:") ? k.indexOf(":", 2) : -1;
  return at > 0 ? emailOf(k.slice(at + 1)) : null;
};

/**
 * A stored Facebook cell a plan can read as the step left it: done, empty, or skipped because its run condition was
 * not met. Any other (skipped "Switched off" by a pass with the client's switch off, skipped for a missing key, in
 * error, waiting, missing) was cleared since: the plan works it out again, with no paid call (the C8 fix's review, H2).
 *
 * @param {Cell | undefined} c
 */
const settled = (c) => Boolean(c) && (c?.status === "done" || c?.status === "empty" || (c?.status === "skipped" && c?.note === "Run condition not met"));

/** A row's values, failed and waiting cells, as runRow reads them at the start of a pass. */
function stateOf(row, columns) {
  /** @type {Record<string, any>} */
  const values = {};
  const failed = new Set();
  const waiting = new Set();
  for (const [k, c] of row.cells) {
    if (c.status === "done" && !isEmpty(c.value)) values[k] = c.value;
    if (c.status === "error" && columns.get(k)?.config?.on_error !== "empty") failed.add(k);
    if (c.status === "needs_key") waiting.add(k);
  }
  const names = new Map([...columns.values()].map((c) => [c.key, c.name ?? c.key]));
  return { values, failed, waiting, names };
}

/**
 * A planned cell: its note starts "Re-checked <day> (the C8 fix)", and every one but the Outcome (whose value stays its
 * plain text, as relist() reads it) keeps the old cell as `was` in its value, for --undo. The Facebook cells' values
 * are objects (or none): `was` sits beside their keys, which no step reads.
 */
function planned(key, next, old, day) {
  const obj = next.value && typeof next.value === "object" && !Array.isArray(next.value) ? next.value : null;
  return {
    status: next.status,
    value: key === "company_outcome" ? next.value ?? null : { ...(obj ?? {}), was: old ?? null },
    display: next.display !== undefined ? next.display ?? null : displayOf(next.value),
    note: `${RECHECK_NOTE(day)}${next.note ? `: ${String(next.note)}` : ""}`.slice(0, 1000),
    input_hash: next.input_hash ?? null,
  };
}

/** The old cell as `was` keeps it. */
const oldCell = (/** @type {Cell | undefined} */ c) =>
  c ? { status: c.status, value: c.value ?? null, display: c.display ?? null, note: c.note ?? null, input_hash: c.input_hash ?? null } : null;

/**
 * The plan of one row (see the top of this file). Pure: the memory, the holders and the free link come in through
 * ctx, and nothing is written. ctx.kept (address -> holders accepted earlier in this pass) is added to when this row
 * is accepted.
 *
 * What the row accepted before is read from its Facebook General rows as the General side holds them (row.general:
 * the scan finds them by the Facebook write-to's source and by the write-to's cell), never from the write-to's cell
 * alone, which a pass that does not end with the write-to done overwrites (the C8 fix's review, H2): an acceptance
 * counts while one of its General rows is live (found in facebook). A check that accepted an address no General row
 * holds yet (a --no-new apply, a write-to in error) is an acceptance still to write ("email_unwritten"), planned new
 * again (M2). A row whose Facebook cells a later pass cleared (switched off, an error, a wait) while it holds a live
 * General row is judged again from its free link (worked out again, free) and the shared memory (the search's 90
 * days, the page read's year), or waits at AnyAPI's cap: never a paid call.
 *
 * @param {ScanRow} row
 * @param {PlanCtx} ctx
 * @returns {Promise<Plan>}
 */
export async function planRow(row, ctx) {
  const { columns, day } = ctx;
  const fctx = makeContext();
  const st = stateOf(row, columns);
  const stored = (/** @type {string} */ k) => row.cells.get(k);
  const checkCell = stored("facebook_email");
  const oldCheck = checkCell?.status === "done" ? checkCell.value ?? null : null;
  const liveRows = row.general.filter((g) => g.found_in === FACEBOOK_FOUND_IN);
  const takenRows = row.general.filter((g) => g.found_in === RETRACTED_FOUND_IN);
  const checkEmail = oldCheck?.verdict === "email" ? emailOf(oldCheck?.email) : null;
  // The old acceptance counts only while one of its General rows is live (not taken back).
  const oldAccepted = liveRows.length > 0;
  const oldEmail = oldAccepted ? (liveRows.some((g) => keyEmail(g) === checkEmail) ? checkEmail : keyEmail(liveRows[0])) : null;
  const waitingBefore = checkCell?.status === "needs_key";
  const cleared = !oldCheck && !waitingBefore;
  const from = oldAccepted
    ? "email"
    : oldCheck?.verdict === "email"
      ? takenRows.length ? "taken_back" : "email_unwritten"
      : waitingBefore ? "waits" : oldCheck?.verdict ?? (checkCell ? "cleared" : null);
  const stamps = Object.fromEntries(FACEBOOK_COLUMN_KEYS.map((k) => [k, stored(k)?.updated_at ?? null]));
  const rechecked = FACEBOOK_COLUMN_KEYS.some((k) => /^Re-checked /.test(String(stored(k)?.note ?? "")));
  /** @type {Plan} */
  const plan = {
    id: row.id, tableId: row.tableId, clientTag: row.clientTag, action: "unchanged", from, to: from, left: null, eligible: true, why: "",
    page: text(oldCheck?.page_url) || null, email: oldEmail, oldEmail, cells: {}, retract: [], write: false, accept: false, wait: false, reused: false,
    fromTemplate: false, rebuilt: false, outcome: null, stamps, contacts: row.general.map((g) => g.contact), writeInputs: null, rechecked,
    listedByIt: false, takenContacts: takenRows.map((g) => g.contact).filter(Boolean).map((k) => ({ company_row_id: k?.company_row_id ?? null, moved_from: k?.moved_from ?? null })),
  };
  const leave = (/** @type {string} */ why) => Object.assign(plan, { action: /** @type {const} */ ("left"), left: why, to: from });
  if (row.runStatus === "running") return leave("busy: being worked");
  if (row.general.some((g) => g.run_status === "running")) return leave("busy: its General row is being worked");
  if (row.general.some((g) => g.contact?.promoting)) return leave("a promotion is importing its contact; run again later");

  // 1. Eligibility (the compiled run condition of facebook_link: FACEBOOK_ELIGIBLE).
  const linkCol = columns.get("facebook_link");
  if (!linkCol) return leave("the table has no Facebook columns");
  const elig = linkCol.run_if ? strictEval(fctx, linkCol.run_if, st) : { value: true };
  if (elig.blocked) return leave(elig.blocked.status === "error" ? "in error" : "waiting on another step");
  if (elig.error) return leave(`its run condition could not be evaluated: ${elig.error}`);
  plan.eligible = Boolean(elig.value);

  const pickSpec = columnFor(columns, "facebook_page");
  const checkSpec = columnFor(columns, "facebook_email");
  plan.fromTemplate = pickSpec.fromTemplate || checkSpec.fromTemplate;
  const pickCol = /** @type {Column} */ (pickSpec.col);
  const checkCol = /** @type {Column} */ (checkSpec.col);
  const searchCol = columns.get("facebook_search");
  const contactCol = columns.get("facebook_page_contact");
  const writeCol = columns.get("facebook_email_write_to");
  const outcomeCol = columns.get("company_outcome");
  if (!pickCol || !checkCol || !contactCol || !writeCol || !searchCol) return leave("the table lacks a Facebook column");
  /** @type {Record<string, any>} */
  const next = {};
  const runIf = (/** @type {Column} */ col) => (plan.eligible && col.run_if ? strictEval(fctx, col.run_if, st) : { value: true });
  const inputsOf = (/** @type {Column} */ col) => {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [name, expr] of Object.entries(col.inputs ?? {})) {
      const r = strictEval(fctx, expr, st);
      if (r.blocked) return { blocked: r.blocked };
      if (r.error) return { error: `${name}: ${r.error}` };
      out[name] = r.value;
    }
    return { inputs: out };
  };
  const put = (/** @type {string} */ key, /** @type {any} */ cell) => {
    next[key] = cell;
    st.values[key] = cell.status === "done" && !isEmpty(cell.value) ? cell.value : undefined;
    st.waiting.delete(key);
    st.failed.delete(key);
    if (cell.status === "needs_key") st.waiting.add(key);
    if (cell.status === "error") st.failed.add(key);
  };

  /** One free column worked as the engine works it (its run condition, its inputs), with its action's own run. */
  const free = async (/** @type {Column} */ col, /** @type {(inputs: any) => Promise<any>} */ run) => {
    const cond = runIf(col);
    if (cond.blocked) return put(col.key, { ...cond.blocked, value: null });
    if (cond.error) return put(col.key, { status: "skipped", value: null, note: `Run condition could not be evaluated: ${cond.error}` });
    if (!cond.value) return put(col.key, { status: "skipped", value: null, note: "Run condition not met" });
    const inp = inputsOf(col);
    if (inp.blocked) return put(col.key, { ...inp.blocked, value: null });
    if (inp.error) return put(col.key, { status: "error", value: null, note: `Input error — ${inp.error}` });
    const res = await run(inp.inputs);
    return put(col.key, { ...res, input_hash: res.status === "error" || res.status === "needs_key" ? null : cellHash(col, inp.inputs), inputs: inp.inputs });
  };

  /**
   * A paid step's answer with no paid call: the stored cell when it has these very inputs (or, for the page read, the
   * same page), else the shared memory (still fresh), planned as the engine writes a reused answer; else the row
   * waits at AnyAPI's cap (needs_key, the cap's words). A row no longer eligible never waits: null, it is left.
   */
  const paid = async (/** @type {Column} */ col, /** @type {boolean} */ cond, /** @type {boolean} */ samePage = false) => {
    if (!cond) return put(col.key, { status: "skipped", value: null, note: "Run condition not met" });
    const inp = inputsOf(col);
    if (!inp.inputs) return put(col.key, { status: "error", value: null, note: "Inputs not worked out" });
    const hash = cellHash(col, inp.inputs);
    const old = stored(col.key);
    if (old && (old.status === "done" || old.status === "empty") && (old.input_hash === hash || samePage)) {
      return put(col.key, { status: old.status, value: old.value, display: old.display ?? null, note: old.note ?? null, input_hash: old.input_hash ?? hash, kept: true });
    }
    if (col.key === "facebook_search" && !searchableName(inp.inputs.company)) {
      return put(col.key, { status: "empty", value: null, note: "No usable company name to search with, so nothing was sent: no result could name it", input_hash: hash });
    }
    const kind = memoryKindOf(col) || (col.key === "facebook_search" ? SEARCH_MEMORY : PAGE_MEMORY);
    const hit = text(inp.inputs.memory_key) ? await ctx.memory(text(inp.inputs.memory_key), kind) : null;
    if (hit) {
      const on = hit.created_at instanceof Date ? hit.created_at.toISOString().slice(0, 10) : String(hit.created_at ?? "").slice(0, 10);
      plan.reused = true;
      return put(col.key, {
        status: hit.status, value: hit.value ?? null, display: hit.display ?? null, input_hash: hash,
        note: `Reused: ${hit.status === "done" ? "found" : "nothing found"} for ${hit.client_tag ?? "another client"} on ${on}`,
      });
    }
    if (!plan.eligible) return null;
    plan.wait = true;
    return put(col.key, { status: "needs_key", value: null, note: ctx.capWords, input_hash: null });
  };
  const notRead = () => Object.assign(plan, { action: /** @type {const} */ ("unchanged"), why: "no longer eligible, and an answer it needs was never read: left as it is" });

  // 2. The free link: the stored one (its rules did not change); one cleared since is worked out again (free: it reads
  // the run records and the site lists), and so is the search from the memory. A row no longer eligible had its cells
  // skipped by its last pass ("Run condition not met", their answers gone): they are worked out again the same way.
  const answered = (/** @type {Cell | undefined} */ c) => (plan.eligible ? settled(c) : c?.status === "done" || c?.status === "empty");
  if (!answered(stored("facebook_link"))) {
    if (!ctx.link) return leave("its Facebook cells were cleared since, and its free link can't be worked out here");
    plan.rebuilt = true;
    const link = /** @type {(inputs: any) => Promise<any>} */ (ctx.link);
    await free(linkCol, (inputs) => link(inputs, row.id));
  }
  if (!answered(stored("facebook_search"))) {
    plan.rebuilt = true;
    const cond = plan.eligible ? runIf(searchCol) : { value: !st.values.facebook_link?.url && Boolean(text(st.values.company)) };
    if (cond.blocked) put(searchCol.key, { ...cond.blocked, value: null });
    else if (await paid(searchCol, Boolean(cond.value)) === null) return notRead();
  }

  // 3. The pick.
  await free(pickCol, (inputs) => FACEBOOK_ACTIONS.facebook_page_pick.run({ inputs }));
  const newPick = next.facebook_page?.status === "done" ? next.facebook_page.value : null;
  const oldPick = stored("facebook_page")?.status === "done" ? stored("facebook_page")?.value : null;

  // 4. The page read: never paid. (A row no longer eligible reads only its run condition's own part: a page to read.)
  {
    const cond = plan.eligible ? runIf(contactCol) : { value: Boolean(newPick?.url) };
    const samePage = Boolean(newPick?.page_key && oldPick?.page_key === newPick.page_key);
    if (cond.blocked) put(contactCol.key, { ...cond.blocked, value: null });
    else if (await paid(contactCol, Boolean(cond.value), samePage) === null) return notRead();
  }

  // 5. The check, judged again (holders: the live ones, less the Facebook steps' own outputs in scope, plus this pass's).
  await free(checkCol, (inputs) =>
    FACEBOOK_ACTIONS.facebook_email_check.run({
      inputs, row: { id: row.id }, db: null, rejudge: { scope: ctx.scope, kept: ctx.kept }, holders: (email) => ctx.holders(email, row.id),
    })
  );
  const check = next.facebook_email;
  if (check?.status === "error") return leave(`the check failed: ${text(check.note)}`);
  const verdict = check?.status === "done" ? check.value?.verdict ?? null : check?.status === "needs_key" ? "waits" : null;
  const email = verdict === "email" ? emailOf(check.value?.email) : null;
  plan.to = verdict ?? from;
  plan.why = verdict === "waits" ? `an answer never read (${text(newPick?.url) || "the search"}): waits at AnyAPI's cap` : text(check?.value?.why ?? check?.note);
  plan.page = text(newPick?.url) || null;
  plan.email = email;
  if (verdict === "email" && email) {
    const k = ctx.kept.get(email) ?? [];
    k.push({ kind: "rejudged", id: String(row.id), company: st.values.company ?? null, city: st.values.use_city ?? null, state: st.values.use_state ?? null,
      street: check.inputs?.street ?? null });
    ctx.kept.set(email, k);
  }

  // The General rows: every live one of another address than the one accepted now is taken back; an address accepted
  // now that no live General row holds is a new acceptance.
  const retract = liveRows.filter((g) => !email || keyEmail(g) !== email).map((g) => g.id);
  const holdsIt = Boolean(email) && liveRows.some((g) => keyEmail(g) === email);
  const newAcceptance = verdict === "email" && Boolean(email) && !holdsIt;
  const usableHere = row.general.filter((g) => retract.includes(g.id) && g.contact?.usable && String(g.contact.company_row_id ?? row.id) === String(row.id)).length;
  plan.listedByIt = Boolean(row.summary?.listed) && usableHere > 0 && usableHere >= Number(row.summary?.emails ?? 0);
  if (retract.length) plan.contacts = row.general.filter((g) => retract.includes(g.id)).map((g) => g.contact);

  // A row no longer eligible: no cell is written; an address the rules no longer accept is taken back.
  if (!plan.eligible) {
    if (retract.length) return Object.assign(plan, { action: "retract", retract, cells: {}, why: `no longer eligible, and ${plan.why}` });
    return Object.assign(plan, { action: "unchanged", why: `no longer eligible: ${plan.why}` });
  }
  // A row whose Facebook cells were cleared since, its live address accepted again: nothing to take back or write.
  if (cleared && !retract.length && !newAcceptance && !plan.wait) {
    return Object.assign(plan, { action: "unchanged", why: `its Facebook cells were cleared since; rules 2 accept its address again: ${plan.why}` });
  }

  // 6. The write-to: an accepted address goes to General (the very write the engine makes, at --apply); one no longer
  // accepted is taken back.
  const oldPage = text(oldCheck?.page_url) || text(oldPick?.url) || null;
  const samePlace = !retract.length && !newAcceptance && verdict === (oldCheck?.verdict ?? null) && plan.page === oldPage && email === checkEmail;
  if (samePlace && !plan.wait) return Object.assign(plan, { action: "unchanged" });
  if (retract.length) {
    plan.retract = retract;
    put("facebook_email_write_to", {
      status: "done", value: { written: 0, rows: [], capped: 0, retracted: retract.map(Number) }, display: "Taken back",
      note: `the address ${oldEmail ?? ""} is taken back: ${plan.why}`.slice(0, 600), input_hash: null,
    });
  }
  if (newAcceptance) {
    plan.accept = true;
    const inp = inputsOf(writeCol);
    if (ctx.noNew) {
      if (!retract.length) delete next.facebook_email_write_to;
    } else if (inp.inputs) {
      plan.write = true;
      plan.writeInputs = inp.inputs;
      put("facebook_email_write_to", { status: "done", value: { written: 1, rows: [], capped: 0 }, display: "1 inbox row", note: "to be written at --apply", input_hash: cellHash(writeCol, inp.inputs) });
    }
  } else if (!retract.length) {
    // The write-to as the engine would leave it: its run condition worked out over the new values.
    const cond = runIf(writeCol);
    const old = stored("facebook_email_write_to");
    if (cond.blocked) put("facebook_email_write_to", { ...cond.blocked, value: null });
    else if (!cond.value && !(old?.status === "skipped" && old?.note === "Run condition not met")) put("facebook_email_write_to", { status: "skipped", value: null, note: "Run condition not met" });
  }

  // 7. The Outcome, over the new values.
  if (outcomeCol?.formula) {
    const r = strictEval(fctx, outcomeCol.formula, st);
    const cell = r.blocked ? { ...r.blocked, value: null } : r.error ? { status: "error", value: null, note: `Formula error: ${r.error}` } : { status: isEmpty(r.value) ? "empty" : "done", value: r.value };
    plan.outcome = cell.status === "done" ? String(cell.value) : cell.status === "needs_key" ? WAITING_OUTCOME : null;
    put("company_outcome", cell);
  }

  plan.action = plan.wait ? "wait" : plan.retract.length ? "retract" : plan.write ? "new" : "change";
  for (const [key, cell] of Object.entries(next)) {
    if (cell.kept) continue;
    const { inputs: _i, kept: _k, ...clean } = cell;
    void _i;
    void _k;
    const old = stored(key);
    const same = old && old.status === clean.status && stable(withoutWas(old.value)) === stable(clean.value ?? null) && (old.input_hash ?? null) === (clean.input_hash ?? null);
    if (same) continue;
    // `was` is the cell as it was before any re-check: a cell this re-check wrote before keeps its own `was`.
    plan.cells[key] = planned(key, clean, wasOf(old), day);
  }
  // Nothing left to write (a second run over a waiting row, say): unchanged.
  if (!Object.keys(plan.cells).length && !plan.retract.length && !plan.write && !(plan.wait && row.runStatus !== "waiting")) plan.action = "unchanged";
  return plan;
}

/** A value without the re-check's `was` (the cell's answer as a step reads it). */
function withoutWas(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || !("was" in v)) return v ?? null;
  const { was: _w, ...rest } = v;
  void _w;
  return Object.keys(rest).length ? rest : null;
}

/** The old cell to keep as `was`: the one before the first re-check when this one was written by an earlier run. */
function wasOf(old) {
  if (old?.value && typeof old.value === "object" && !Array.isArray(old.value) && "was" in old.value && /^Re-checked /.test(String(old.note ?? ""))) return old.value.was ?? null;
  return oldCell(old);
}

// ── The scan (read-only) ────────────────────────────────────────────────────

/**
 * The Companies (pipeline) tables in scope, with their compiled columns.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} c
 * @param {{ clients?: string[] | null }} [opts]
 * @returns {Promise<Array<{ id: string, clientTag: string, paused: boolean, columns: Map<string, Column> }>>}
 */
export async function facebookTables(c, { clients = null } = {}) {
  const tags = clients?.length ? clients.map((t) => t.trim().toUpperCase()) : null;
  const { rows: tables } = await c.query(
    `SELECT t.id::text AS id, t.client_tag, t.is_paused FROM enrich_tables t
      WHERE t.template = $1 AND t.kind = 'companies' AND ($2::text[] IS NULL OR t.client_tag = ANY($2::text[]))
        AND EXISTS (SELECT 1 FROM enrich_columns x WHERE x.table_id = t.id AND x.key = 'facebook_email')
      ORDER BY t.client_tag`,
    [COMPANY_TEMPLATE_V2, tags]
  );
  const out = [];
  for (const t of tables) {
    const { rows: cols } = await c.query(
      `SELECT key, name, kind, action, formula, inputs, run_if, config, phase FROM enrich_columns WHERE table_id = $1 ORDER BY position`,
      [t.id]
    );
    out.push({ id: t.id, clientTag: t.client_tag, paused: t.is_paused === true, columns: new Map(cols.map((x) => [x.key, x])) });
  }
  return out;
}

/** A General row and its contact as a plan reads them (the scan's two reads share it). */
const GENERAL_ROW_SQL = `
  g.id::text AS id, g.row_key, g.run_status, f.value #>> '{}' AS found_in, k.row_id IS NOT NULL AS has_contact,
  k.verdict, k.usable, k.held, k.outcome, k.promote_state, k.lead_id::text AS lead_id, k.auto_push_state,
  k.auto_push_batch_id::text AS auto_push_batch_id, k.company_row_id::text AS company_row_id, k.moved_from::text AS moved_from,
  (k.lead_id IS NOT NULL AND EXISTS (SELECT 1 FROM leads l WHERE l.id = k.lead_id)) AS lead_exists,
  EXISTS (SELECT 1 FROM upload_batches b WHERE b.id = k.batch_id AND k.promote_state = 'running' AND ${LIVE_BATCH_SQL}) AS promoting`;

/** A General row as a plan reads it. */
const generalRow = (/** @type {any} */ g) => ({
  id: String(g.id), row_key: g.row_key, run_status: g.run_status, found_in: g.found_in ?? null,
  contact: g.has_contact
    ? {
      verdict: g.verdict ?? null, usable: g.usable === true, held: g.held === true, outcome: g.outcome ?? null, promote_state: g.promote_state ?? null,
      lead_id: g.lead_id ?? null, lead_exists: g.lead_exists === true, auto_push_state: g.auto_push_state ?? null,
      auto_push_batch_id: g.auto_push_batch_id ?? null, company_row_id: g.company_row_id ?? null, moved_from: g.moved_from ?? null,
      promoting: g.promoting === true,
    }
    : null,
});

/**
 * A client's Facebook General rows, by the company row their key names ("w:<company row>:<address>"): every row the
 * Facebook write-to wrote into the client's General table (its source "write_to:facebook_email_write_to", through
 * enrich_rows_source_status_idx), taken back or not, with its contact. This is how the re-check knows what a row
 * accepted before, whatever its write-to's cell says now (the C8 fix's review, H2).
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} c
 * @param {string} clientTag
 * @returns {Promise<Map<number, GeneralRow[]>>}
 */
export async function facebookGeneralRows(c, clientTag) {
  const { rows } = await c.query(
    `SELECT ${GENERAL_ROW_SQL}
       FROM enrich_tables t
       JOIN enrich_sources s ON s.table_id = t.id AND s.kind = 'write_to' AND s.external_id = $2
       JOIN enrich_rows g ON g.source_id = s.id
       LEFT JOIN enrich_cells f ON f.row_id = g.id AND f.column_key = 'found_in'
       LEFT JOIN enrich_contacts k ON k.row_id = g.id
      WHERE t.client_tag = $1 AND t.kind = 'inboxes' AND t.template = $3`,
    [clientTag, FACEBOOK_WRITE_SOURCE, INBOX_TEMPLATE]
  );
  /** @type {Map<number, GeneralRow[]>} */
  const out = new Map();
  for (const g of rows) {
    const m = /^w:(\d{1,18}):/.exec(String(g.row_key ?? ""));
    if (!m) continue;
    const id = Number(m[1]);
    const list = out.get(id) ?? [];
    list.push(generalRow(g));
    out.set(id, list);
  }
  return out;
}

/**
 * The ids of the rows a table's plan reads, in row id order: its rows whose Facebook check is done
 * (enrich_cells_filter_idx, ids only), and its rows that hold a live Facebook General row (fbRows: facebookGeneralRows)
 * whatever their check says now (a switched-off pass, an error or a wait cleared it: the C8 fix's review, H2).
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} c
 * @param {{ table: { id: string }, fbRows: Map<number, GeneralRow[]>, rowIds?: number[] | null }} opts
 * @returns {Promise<number[]>}
 */
export async function facebookRowIds(c, { table, fbRows, rowIds = null }) {
  const { rows: done } = await c.query(
    `SELECT row_id FROM enrich_cells WHERE table_id = $1 AND column_key = 'facebook_email' AND status = 'done' ORDER BY row_id`,
    [table.id]
  );
  const live = [...fbRows].filter(([, gs]) => gs.some((g) => g.found_in === FACEBOOK_FOUND_IN)).map(([id]) => id);
  const { rows: ours } = live.length
    ? await c.query(`SELECT id FROM enrich_rows WHERE id = ANY($1::bigint[]) AND table_id = $2`, [live, table.id])
    : { rows: [] };
  const want = rowIds ? new Set(rowIds.map(Number)) : null;
  return [...new Set([...done.map((r) => Number(r.row_id)), ...ours.map((r) => Number(r.id))])].filter((id) => !want || want.has(id)).sort((a, b) => a - b);
}

/**
 * The rows of these ids (at most SCAN_PAGE), with the cells a plan reads, the row's run status, its listing (listed,
 * and its usable emails), and its Facebook General rows with their contacts (whether each contact's lead still
 * exists: a primary-key read of leads): those the General side holds (fbRows), and those its write-to's cell names.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} c  a client in a read-only transaction
 * @param {{ table: { id: string, clientTag: string, columns: Map<string, Column> }, ids: number[], fbRows?: Map<number, GeneralRow[]> }} opts
 * @returns {Promise<ScanRow[]>}
 */
export async function scanFacebookRows(c, { table, ids, fbRows = new Map() }) {
  if (!ids.length) return [];
  const { rows: runs } = await c.query(`SELECT id, run_status FROM enrich_rows WHERE id = ANY($1::bigint[])`, [ids]);
  const { rows: cells } = await c.query(
    `SELECT row_id, column_key, status, value, display, note, input_hash, updated_at FROM enrich_cells WHERE row_id = ANY($1::bigint[]) AND column_key = ANY($2::text[])`,
    [ids, keysRead(table.columns)]
  );
  const { rows: sums } = await c.query(
    `SELECT row_id, listed, coalesce(general_emails, 0) + coalesce(people_emails, 0) + coalesce(people_held, 0) AS emails
       FROM enrich_companies WHERE row_id = ANY($1::bigint[])`,
    [ids]
  );
  /** @type {Map<number, ScanRow>} */
  const byId = new Map(ids.map((id) => [id, { id, tableId: table.id, clientTag: table.clientTag, runStatus: "done", cells: new Map(), general: [], summary: null }]));
  for (const r of runs) {
    const row = byId.get(Number(r.id));
    if (row) row.runStatus = r.run_status;
  }
  for (const x of sums) {
    const row = byId.get(Number(x.row_id));
    if (row) row.summary = { listed: x.listed === true, emails: Number(x.emails ?? 0) };
  }
  for (const x of cells) {
    byId.get(Number(x.row_id))?.cells.set(x.column_key, {
      status: x.status, value: x.value, display: x.display, note: x.note, input_hash: x.input_hash,
      updated_at: x.updated_at instanceof Date ? x.updated_at.toISOString() : x.updated_at,
    });
  }
  // The General side first; then any row the write-to's cell names that it does not hold (a source lost, a fixture).
  const named = [];
  for (const row of byId.values()) {
    row.general.push(...(fbRows.get(row.id) ?? []));
    const w = row.cells.get("facebook_email_write_to");
    const ids2 = [...(Array.isArray(w?.value?.rows) ? w.value.rows : []), ...(Array.isArray(w?.value?.retracted) ? w.value.retracted : [])].map(String);
    for (const g of ids2) if (!row.general.some((x) => x.id === g)) named.push({ row, g });
  }
  if (named.length) {
    const { rows: gs } = await c.query(
      `SELECT ${GENERAL_ROW_SQL}
         FROM enrich_rows g
         LEFT JOIN enrich_cells f ON f.row_id = g.id AND f.column_key = 'found_in'
         LEFT JOIN enrich_contacts k ON k.row_id = g.id
        WHERE g.id = ANY($1::bigint[])`,
      [[...new Set(named.map((x) => Number(x.g)))]]
    );
    const gById = new Map(gs.map((g) => [String(g.id), g]));
    for (const { row, g } of named) {
      const x = gById.get(g);
      if (x && !row.general.some((y) => y.id === g)) row.general.push(generalRow(x));
    }
  }
  return [...byId.values()];
}

/**
 * The words a waiting page read carries: AnyAPI's cap as it is now (spend.mjs), so the worker's waiting sweep knows it.
 *
 * @param {any} settings  readSettings()'s value
 */
export function capWordsOf(settings) {
  const cap = Number(settings?.spend_caps?.vendor_calls_per_day?.anyapi ?? 0);
  return cap > 0 ? CAP_REACHED.anyapi_calls : CAP_NOT_SET.anyapi_calls;
}

/**
 * Plans every row of the tables in scope, in row id order per table (a row accepted earlier is a holder for the
 * next), reading inside read-only transactions: the client's Facebook General rows (facebookGeneralRows), the rows to
 * read (facebookRowIds), then pages of SCAN_PAGE rows; the memory, the holders and a cleared row's free link live,
 * through the client given.
 *
 * @param {{ connect: () => Promise<any> }} pool
 * @param {{ tables: Awaited<ReturnType<typeof facebookTables>>, settings: any, day: string, noNew?: boolean, rowIds?: number[] | null,
 *           readOnly: (pool: any, fn: (c: any) => Promise<any>) => Promise<any>, onPlan?: (p: Plan) => void }} opts
 * @returns {Promise<Plan[]>}
 */
export async function planAll(pool, { tables, settings, day, noNew = false, rowIds = null, readOnly, onPlan = () => {} }) {
  const capWords = capWordsOf(settings);
  /** @type {Plan[]} */
  const plans = [];
  const scope = new Set();
  /** @type {ScanRow[][]} */
  const pages = [];
  /** @type {Map<string, Map<number, GeneralRow[]>>} */
  const byClient = new Map();
  for (const table of tables) {
    let fbRows = byClient.get(table.clientTag);
    if (!fbRows) {
      fbRows = /** @type {Map<number, GeneralRow[]>} */ (await readOnly(pool, (c) => facebookGeneralRows(c, table.clientTag)));
      byClient.set(table.clientTag, fbRows);
    }
    const rowsOf = fbRows;
    const ids = /** @type {number[]} */ (await readOnly(pool, (c) => facebookRowIds(c, { table, fbRows: rowsOf, rowIds })));
    for (let i = 0; i < ids.length; i += SCAN_PAGE) {
      const rows = await readOnly(pool, (c) => scanFacebookRows(c, { table, ids: ids.slice(i, i + SCAN_PAGE), fbRows: rowsOf }));
      for (const r of rows) scope.add(r.id);
      if (rows.length) pages.push(rows);
    }
  }
  const kept = new Map();
  for (const rows of pages) {
    const table = tables.find((t) => t.id === rows[0].tableId);
    if (!table) continue;
    await readOnly(pool, async (c) => {
      for (const row of rows) {
        const plan = await planRow(row, {
          columns: table.columns, day, capWords, scope, kept, noNew,
          memory: (key, kind = PAGE_MEMORY) => recall(c, kind, memoryKey(key)),
          holders: (email, rowId) => holdersOf(c, email, rowId),
          link: (inputs, rowId) => FACEBOOK_ACTIONS.facebook_link.run({ inputs, row: { id: rowId }, db: c }),
        });
        plans.push(plan);
        onPlan(plan);
      }
    });
  }
  return plans;
}

// ── Counts ──────────────────────────────────────────────────────────────────

/**
 * The dry run's counts, by client (and by class with classes: row id -> class): rows, each transition, what the
 * retractions touch (the companies listed now only through the address taken back among them), new acceptances
 * (written to General at --apply, or with --no-new their cells only), waits, rows left and why, memory reuses.
 *
 * @param {Plan[]} plans
 * @param {{ classOf?: ((p: Plan) => string) | null }} [opts]
 */
export function countPlans(plans, { classOf = null } = {}) {
  /** @type {Record<string, any>} */
  const out = {};
  const bump = (/** @type {Record<string, number>} */ o, /** @type {string} */ k, n = 1) => (o[k] = (o[k] ?? 0) + n);
  for (const p of plans) {
    for (const group of [p.clientTag, "All", ...(classOf ? [`class:${classOf(p)}`] : [])]) {
      const g = (out[group] ??= { rows: 0, unchanged: 0, transitions: {}, actions: {}, left: {}, retract: { rows: 0, usable: 0, listed_by_it: 0, promoted_lead_exists: 0, promoted_lead_gone: 0, pushed: 0, queued_or_held: 0 }, new: 0, written_new: 0, waits: 0, reused: 0, accepted_before: 0, accepted_after: 0, from_template: 0 });
      g.rows++;
      bump(g.actions, p.action);
      if (p.action === "unchanged") g.unchanged++;
      if (p.action === "left") bump(g.left, p.left ?? "?");
      if (p.from !== p.to || p.action !== "unchanged") bump(g.transitions, `${p.from ?? "none"} -> ${p.to ?? "none"}`);
      if (p.from === "email") g.accepted_before++;
      if ((p.action === "left" ? p.from : p.to) === "email") g.accepted_after++;
      if (p.retract.length) {
        g.retract.rows++;
        if (p.listedByIt) g.retract.listed_by_it++;
        for (const k of p.contacts) {
          if (!k) continue;
          if (k.usable) g.retract.usable++;
          if (k.promote_state === "added" && k.lead_exists) g.retract.promoted_lead_exists++;
          if (k.promote_state === "added" && k.lead_id && !k.lead_exists) g.retract.promoted_lead_gone++;
          if (k.auto_push_state === "pushed") g.retract.pushed++;
          if (k.auto_push_state === "queued" || k.auto_push_state === "held") g.retract.queued_or_held++;
        }
      }
      // A new acceptance: written to General at --apply, or (--no-new) its cells only, written by a later --apply.
      if (p.accept) g.new++;
      if (p.write) g.written_new++;
      if (p.wait) g.waits++;
      if (p.reused) g.reused++;
      if (p.fromTemplate) g.from_template++;
    }
  }
  return out;
}

// ── --apply ─────────────────────────────────────────────────────────────────

/** A step tried again on a transient failure (a lock wait, a deadlock, a dropped connection), as the C6 backfill does. */
export async function again(fn, retryMs = 5_000) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!transient(e) || attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, retryMs * attempt));
    }
  }
}

/** The planned cells, one statement: upserted as promote.mjs writeCells does. */
async function writeCells(c, tableId, rowId, cells) {
  const list = Object.entries(cells).map(([key, x]) => ({
    row_id: rowId, column_key: key, status: x.status, value: x.value == null ? null : x.value, display: x.display, note: x.note, input_hash: x.input_hash,
  }));
  if (!list.length) return 0;
  const { rowCount } = await c.query(
    `INSERT INTO enrich_cells AS c (row_id, column_key, table_id, status, value, display, note, input_hash, updated_at)
     SELECT x.row_id, x.column_key, $2::uuid, x.status, x.value, x.display, x.note, x.input_hash, now()
       FROM jsonb_to_recordset($1::jsonb) AS x(row_id bigint, column_key text, status text, value jsonb, display text, note text, input_hash text)
     ON CONFLICT (row_id, column_key) DO UPDATE
        SET status = EXCLUDED.status, value = EXCLUDED.value, display = EXCLUDED.display, note = EXCLUDED.note,
            input_hash = EXCLUDED.input_hash, updated_at = now()`,
    [JSON.stringify(list), tableId]
  );
  return rowCount ?? 0;
}

/**
 * Writes the plans that change something (see the top of this file). Never sends a vendor call: the new General rows
 * are written by the write-to's own code (ACTIONS.write_to_table, passed in as writeTo), which writes rows only.
 *
 * @param {{ connect: () => Promise<any>, query: (sql: string, params?: unknown[]) => Promise<any> }} pool
 * @param {Plan[]} plans
 * @param {{ tables: Awaited<ReturnType<typeof facebookTables>>, settings: any, day: string,
 *           writeTo: (ctx: any) => Promise<any>, log?: (line: string) => void, retryMs?: number }} opts
 */
export async function applyPlans(pool, plans, { tables, settings, day, writeTo, log = () => {}, retryMs = 5_000 }) {
  const work = plans.filter((p) => p.action !== "unchanged" && p.action !== "left");
  const result = {
    written: 0, retracted: 0, newRows: 0, waits: 0, changed: 0, relisted: 0, left: /** @type {Array<{ id: number, why: string }>} */ ([]),
    contacts: /** @type {any[]} */ ([]), relistFailed: /** @type {Array<{ id: number, why: string }>} */ ([]),
  };
  for (let i = 0; i < work.length; i += APPLY_PAGE) {
    const page = work.slice(i, i + APPLY_PAGE);
    /** @type {Array<{ plan: Plan, contacts: any[] }>} */
    const done = [];
    // This page's counts, kept apart until its commit (a transaction tried again starts them again).
    const tally = { written: 0, newRows: 0, waits: 0, left: /** @type {Array<{ id: number, why: string }>} */ ([]) };
    await inTransaction(pool, async (c) => {
      done.length = 0;
      Object.assign(tally, { written: 0, newRows: 0, waits: 0, left: [] });
      const ids = page.map((p) => p.id);
      const { rows: locked } = await c.query(
        `SELECT id::text AS id FROM enrich_rows WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting', 'error') FOR UPDATE SKIP LOCKED`,
        [ids]
      );
      const lockedIds = new Set(locked.map((r) => Number(r.id)));
      const { rows: stamps } = await c.query(
        `SELECT row_id::text AS id, column_key, updated_at FROM enrich_cells WHERE row_id = ANY($1::bigint[]) AND column_key = ANY($2::text[])`,
        [[...lockedIds], FACEBOOK_COLUMN_KEYS]
      );
      const now = new Map();
      for (const s of stamps) now.set(`${s.id}|${s.column_key}`, s.updated_at instanceof Date ? s.updated_at.toISOString() : s.updated_at);
      const wrapped = { query: (/** @type {string} */ sql, /** @type {unknown[]} */ params) => c.query(sql, params) };
      for (const plan of page) {
        if (!lockedIds.has(plan.id)) {
          tally.left.push({ id: plan.id, why: "busy: being worked, or no longer done/waiting/error" });
          continue;
        }
        const moved = FACEBOOK_COLUMN_KEYS.some((k) => {
          const a = plan.stamps[k] ?? null;
          const b = now.get(`${plan.id}|${k}`) ?? null;
          return (a ? Date.parse(a) : null) !== (b ? Date.parse(b) : null);
        });
        if (moved) {
          tally.left.push({ id: plan.id, why: "its Facebook cells changed since the scan" });
          continue;
        }
        const table = tables.find((t) => t.id === plan.tableId);
        const writeCol = table?.columns.get("facebook_email_write_to");
        const cells = { ...plan.cells };
        await c.query("SAVEPOINT recheck_row");
        try {
          /** @type {any[]} */
          let contacts = [];
          if (plan.retract.length) {
            const why = `the Facebook check of rules 2 no longer accepts it (${plan.to}): ${plan.why}`.slice(0, 600);
            const r = await retractFacebookRows(c, { generalRowIds: plan.retract, why, day });
            const blocking = r.left.filter((x) => !/^not a Facebook General row/.test(x.why));
            if (blocking.length) throw Object.assign(new Error(`left: ${blocking.map((x) => `row ${x.id} ${x.why}`).join("; ")}`), { left: true });
            contacts = r.contacts;
          }
          if (plan.write && writeCol && plan.writeInputs) {
            const res = await writeTo({
              inputs: plan.writeInputs, config: writeCol.config ?? {}, row: { id: plan.id }, table: { id: plan.tableId, client_tag: plan.clientTag },
              column: writeCol, db: wrapped, settings,
            });
            if (res.status !== "done") throw new Error(`the write-to answered ${res.status}: ${text(res.note)}`);
            const old = cells.facebook_email_write_to?.value?.was ?? null;
            // Taken back and written new at once (another address accepted now): the cell names both, so --undo can
            // restore the one and take back the other (the C8 fix's review, L3).
            const value = plan.retract.length ? { ...res.value, retracted: plan.retract.map(Number) } : res.value;
            cells.facebook_email_write_to = planned("facebook_email_write_to", { ...res, value, input_hash: cellHash(writeCol, plan.writeInputs) }, old, day);
            tally.newRows += Number(res.value?.written ?? 0);
          }
          tally.written += await writeCells(c, plan.tableId, plan.id, cells);
          if (plan.wait) {
            await c.query(`UPDATE enrich_rows SET run_status = 'waiting', updated_at = now() WHERE id = $1 AND run_status = 'done'`, [plan.id]);
            tally.waits++;
          }
          await c.query("RELEASE SAVEPOINT recheck_row");
          done.push({ plan, contacts });
        } catch (e) {
          await c.query("ROLLBACK TO SAVEPOINT recheck_row");
          if (!(/** @type {any} */ (e)?.left) && transient(e)) throw e;
          tally.left.push({ id: plan.id, why: msg(e) });
        }
      }
    }, { retryMs });
    result.written += tally.written;
    result.newRows += tally.newRows;
    result.waits += tally.waits;
    result.left.push(...tally.left);
    // After the commit: the listings. One that fails after its tries is reported, never stops the run, and is put
    // right by the next --apply (below: a row re-checked before is relisted again, the C8 fix's review, L2).
    for (const { plan, contacts } of done) {
      if (plan.retract.length) {
        result.retracted++;
        result.contacts.push(...contacts.map((k) => ({ ...k, company_row: plan.id, client: plan.clientTag })));
      }
      try {
        if (plan.retract.length) {
          await relistAfterRetraction(pool, { companyRowId: plan.id, contacts, base: plan.wait ? WAITING_OUTCOME : plan.outcome, again: (fn) => again(fn, retryMs) });
        } else {
          await again(() => relist(pool, plan.id, { base: plan.wait ? WAITING_OUTCOME : plan.outcome }), retryMs);
        }
      } catch (e) {
        result.relistFailed.push({ id: plan.id, why: msg(e) });
      }
      result.changed++;
      log(`row ${plan.id} (${plan.clientTag}): ${plan.action}, ${plan.from} -> ${plan.to}`);
    }
  }
  // The rows an earlier run re-checked that need no new write: their listings put right again (idempotent: the same
  // answer when they are right), so a relist that failed after an earlier commit is mended here.
  for (const plan of plans.filter((p) => p.action === "unchanged" && p.rechecked)) {
    try {
      await relistAfterRetraction(pool, { companyRowId: plan.id, contacts: plan.takenContacts, base: null, again: (fn) => again(fn, retryMs) });
      result.relisted++;
    } catch (e) {
      result.relistFailed.push({ id: plan.id, why: msg(e) });
    }
  }
  return result;
}

/**
 * --undo (emergencies only): the cells this re-check wrote (their note starts "Re-checked", their value keeps `was`)
 * are put back as they were; the General rows it took back are restored, and those it wrote new taken back; the
 * Outcome is worked out again by the caller's next pass. Read and written in pages, in the same locks as --apply.
 *
 * @param {{ connect: () => Promise<any>, query: (sql: string, params?: unknown[]) => Promise<any> }} pool
 * @param {{ tables: Awaited<ReturnType<typeof facebookTables>>, day: string, dryRun?: boolean, retryMs?: number }} opts
 */
export async function undoRecheck(pool, { tables, day, dryRun = false, retryMs = 5_000 }) {
  const out = { rows: 0, cells: 0, restored: 0, takenBack: 0, left: /** @type {Array<{ id: number, why: string }>} */ ([]) };
  for (const table of tables) {
    let after = 0;
    for (;;) {
      const { rows } = await pool.query(
        `SELECT DISTINCT row_id FROM enrich_cells
          WHERE table_id = $1 AND column_key = ANY($2::text[]) AND note LIKE 'Re-checked % (the C8 fix)%' AND row_id > $3
          ORDER BY row_id LIMIT $4`,
        [table.id, FACEBOOK_COLUMN_KEYS, after, APPLY_PAGE]
      );
      if (!rows.length) break;
      after = Number(rows.at(-1).row_id);
      const ids = rows.map((r) => Number(r.row_id));
      out.rows += ids.length;
      if (dryRun) continue;
      /** @type {Array<{ id: number, contacts: any[], base: string | null }>} */
      const relists = [];
      await inTransaction(pool, async (c) => {
        relists.length = 0;
        const { rows: locked } = await c.query(
          `SELECT id FROM enrich_rows WHERE id = ANY($1::bigint[]) AND run_status IN ('done', 'waiting', 'error') FOR UPDATE SKIP LOCKED`,
          [ids]
        );
        const lockedIds = locked.map((r) => Number(r.id));
        for (const id of ids) if (!lockedIds.includes(id)) out.left.push({ id, why: "busy" });
        const { rows: cells } = await c.query(
          `SELECT row_id, column_key, value FROM enrich_cells WHERE row_id = ANY($1::bigint[]) AND column_key = ANY($2::text[]) AND note LIKE 'Re-checked % (the C8 fix)%'`,
          [lockedIds, FACEBOOK_COLUMN_KEYS]
        );
        for (const id of lockedIds) {
          const mine = cells.filter((x) => Number(x.row_id) === id);
          const w = mine.find((x) => x.column_key === "facebook_email_write_to")?.value;
          const contacts = [];
          if (Array.isArray(w?.retracted) && w.retracted.length) out.restored += (await restoreFacebookRows(c, { generalRowIds: w.retracted, day, why: "the re-check undone" })).restored.length;
          // The rows it wrote new: those its cell names that the cell before it did not (a row taken back and another
          // written in one plan names both: the C8 fix's review, L3).
          const before = new Set((Array.isArray(w?.was?.value?.rows) ? w.was.value.rows : []).map(String));
          const fresh = (Array.isArray(w?.rows) ? w.rows : []).map(String).filter((g) => !before.has(g));
          if (fresh.length) {
            const r = await retractFacebookRows(c, { generalRowIds: fresh, why: "the re-check undone", day });
            out.takenBack += r.retracted.length;
            contacts.push(...r.contacts);
          }
          for (const x of mine) {
            const was = x.value?.was;
            if (was) {
              await c.query(
                `UPDATE enrich_cells SET status = $3, value = $4::jsonb, display = $5, note = $6, input_hash = $7, updated_at = now() WHERE row_id = $1 AND column_key = $2`,
                [id, x.column_key, was.status, was.value == null ? null : JSON.stringify(was.value), was.display ?? null, was.note ?? null, was.input_hash ?? null]
              );
            } else {
              await c.query(`DELETE FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [id, x.column_key]);
            }
            out.cells++;
          }
          await c.query(`UPDATE enrich_rows SET run_status = 'done', updated_at = now() WHERE id = $1 AND run_status = 'waiting'`, [id]);
          // The Outcome worked out again over the cells put back (its cell keeps no `was`: relist() reads its plain text).
          const outcomeCol = table.columns.get("company_outcome");
          let base = null;
          if (outcomeCol?.formula) {
            const { rows: back } = await c.query(
              `SELECT column_key, status, value FROM enrich_cells WHERE row_id = $1 AND column_key = ANY($2::text[])`, [id, keysRead(table.columns)]
            );
            const st = stateOf({ cells: new Map(back.map((x) => [x.column_key, { status: x.status, value: x.value }])) }, table.columns);
            const r = strictEval(makeContext(), outcomeCol.formula, st);
            if (!r.blocked && !r.error && !isEmpty(r.value)) {
              base = String(r.value);
              await c.query(
                `UPDATE enrich_cells SET status = 'done', value = to_jsonb($2::text), display = left($2, 300), note = NULL, updated_at = now() WHERE row_id = $1 AND column_key = 'company_outcome'`,
                [id, base]
              );
            }
          }
          relists.push({ id, contacts, base });
        }
      }, { retryMs });
      for (const r of relists) await relistAfterRetraction(pool, { companyRowId: r.id, contacts: r.contacts, base: r.base, again: (fn) => again(fn, retryMs) });
    }
  }
  return out;
}

export { FACEBOOK_RULES_VERSION };
