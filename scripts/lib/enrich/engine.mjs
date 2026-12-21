// One row of a Clay-tab table, evaluated the way Clay does it: every column in
// dependency order — formulas and waterfalls straight from the client's Clay
// table, actions behind their run conditions.
//
// The engine writes no cells itself. It reports through hooks:
//   changed(key, cell)  a cell's new state (the worker batches these)
//   running(key, prev)  an external call is about to start (the grid shows a spinner)
//   ran(run)            an external call finished (kept in enrich_cell_runs)
//   flush()             the cells reported so far are wanted in the database now: before the
//                       "Duplicate of" claim (C6, below); false when the row is no longer this
//                       worker's (the claim is then not made)
// Its writes are the shared memory of paid answers (enrich_memory, below) and,
// for the two email searches of a Companies (pipeline) row, the company's
// search record (enrich_search_ledger, C7: see the end of these notes).
// Each cell, run record and remembered answer has its text made safe for jsonb
// first (jsonb.mjs: no NUL, no lone half of a surrogate pair, in its strings,
// arrays and plain objects, a formula's too; 2026-12-11), so whatever saves
// them, or the row's values, is not refused for it.
//
// Shared memory: an action column with config.memory (a kind such as
// email_search_first_v1) and an input memory_key reuses a paid answer any row,
// table or client already got for that key: the cell takes it, noted "Reused",
// and no provider is called. A done or empty answer is remembered for the
// days enrich_settings gives (company_pipeline.memory_days). A forced re-run
// pays again, as it does past the cell's own cache.
//
// Template tables (enrich_tables.template, the Companies pipeline) are strict:
// a formula, waterfall step, run condition or action input that reads a cell
// in error makes its own cell an error, and one that reads a cell waiting on a
// key makes its own cell wait, so a paid step never runs on a guess (with the
// Reoon key missing, the second email search must not read "nothing usable"
// and pay). Other tables keep their rule: only formulas react, to errors.
// A column with config.on_error "empty" (G#19) is the exception, as in Clay:
// its cell still shows the error, the steps after it read it as empty, and it
// is not counted as a failed cell (a failure that may pass still has the row
// tried again).
//
// Switches (pipeline templates): a column with config.flag (a list of
// switches, settings.mjs FLAGS) runs only while every one of them is on for
// the table's client (flagOn). Otherwise it is skipped, noted "Switched off:
// <switch>", and read as empty. The personalisation switch reads the variant
// whose text the column runs (config.text_variant, compile-original.mjs) when
// the column has one, else the table's variant.
//
// Keyed steps (pipeline templates): a column with config.key_env runs only
// while that key is on the worker. Without it the cell is skipped, noted
// "Needs <KEY> (not held)", read as empty, with no call and no run record, and
// the row never waits for it (unlike needs_env, which makes the cell wait).
// With it, the step's vendor cap decides (email-vendors.mjs, migration 129).
//
// Memory keys: a compiled AI column remembers by its rendered prompt, so for
// an ai_web column the model in force is put in front of the key (a swapped
// model asks again), and a key over 200 characters is stored as its sha256
// (enrich_memory's primary key is kind and key). A column's config.memory_days
// is a number of days, or the name of one of company_pipeline.memory_days.
//
// Waiting: only keys we hold (needs_env: OpenAI, Reoon) and the day's caps
// make a cell wait. The caps are the actions' own answers (ai_web,
// reoon_verify and the keyed steps answer needs_key with spend.mjs's
// CAP_REACHED words, or CAP_NOT_SET while a vendor has no cap); the hourly
// sweep resumes the row once the reason has cleared.
//
// Phases: a column of a later phase is shown and never run. Every pipeline
// column that may run is phase 1, its switches and keys deciding (the fit
// hooks too, as fit_lookup); add_to_database stays a later phase: only
// promotion writes it.
//
// Duplicates (C6, migration 164): in a Companies (pipeline) table that has the
// "Duplicate of" column (company-records.mjs; compiled right after the
// client's rules, so it runs before every paid step), that column's cell as
// this pass put it gates every action that is not free (impl.cache !== false:
// the AI steps, the website check, Reoon, the write-tos), after its run
// condition and before its inputs, the cell cache, shared memory, the key
// checks and every spend gate. On a duplicate, a saved done or empty answer is
// kept exactly as it is (the steps after it read it) and anything else is
// skipped, "Not run: this row is a duplicate of row N". Forcing never gets
// past it (a re-run of the cell, column or row, a retry of errors). It fails
// closed: when the check errored, waits or has not run this pass, a step with
// no saved answer is an error and the row is tried again. The free checks
// still run. A table without the column has no gate; the switch off, the
// column is skipped and gates nothing. The actions also get the cell as it
// was saved (prev), which the "Duplicate of" step reads. Before its claim runs
// the cells this pass worked out so far are written (hooks.flush): other rows'
// claims read this row's office cell beside its mark (a row with no city or
// state is no row of a base, company-records.mjs BASE_ROW_MARK), so the mark is
// never written beside an office cell of an earlier pass, or none (the C6
// review's NF1). A row the worker no longer holds is not claimed: its cell is
// an error, so no paid step runs on it either.
//
// A run condition no longer met: an action may answer instead of the skip
// (impl.unmet, given the cell as saved, prev, and this pass's values). Only the
// Facebook write-to does (the C8 fix, pipeline-actions.mjs): when the Facebook
// check of a row still eligible no longer accepts an address it wrote to the
// General table, it takes that General row back (facebook-retract.mjs) and its
// cell reads "Taken back". A switched-off column never gets this far.
//
// A step a setting holds back: an action may name a setting that keeps it from
// running for the table's client (impl.heldBack, given the settings and the
// table: the words for the cell, or null). Only the Facebook page search does
// (facebook_emails.search off: free links first, facebook-actions.mjs). It is
// asked once the run condition is met, before C6's gate, the cell cache, the
// shared memory, the keys and every spend gate, so a held-back step reads no
// saved or remembered answer either (the steps after it see none) and calls
// nothing: the cell is skipped, with the action's words, and read as empty, and
// the row never waits for it. A holdback that can't be worked out holds the
// step back (fails closed).
//
// The 3-month general email rule (C7, migration 164, search-ledger.mjs): on a
// Companies (pipeline) row the two email searches (C#31, C#32) are recorded
// against the company (enrich_search_ledger) whenever a provider answers
// (done, with a model) or shared memory does (dated at the memory row's
// created_at). After C6's
// gate, the inputs and the hash, and before the cell cache: the row's own
// saved answer with the same hash keeps counting (after the days too); a
// search asked for on purpose (run_force naming the column, on a done or
// empty cell) searches; otherwise, inside company_pipeline.general_search_days,
// the search takes the recorded answer (another row's only while the duplicate
// check is on for the client, and never one of a row a reviewer took out of
// the company), or C#31 steps aside for C#32's, with no call.
// A record that can't be read makes the cell an error unless a saved answer
// stands; a missing enrich_search_ledger turns the rule off for 5 minutes. In-
// memory rows (id 0) never read or write the record.

import { createHash } from "node:crypto";
import { emptyAsText, evaluate, isEmpty, makeContext, refs } from "./formula.mjs";
import { ACTIONS, capped } from "./actions.mjs";
import { absentKeyNote } from "./pipeline-actions.mjs";
import { flagOn, SETTINGS_DEFAULTS, settingsFrom } from "./settings.mjs";
import { PAGE_READ_MEMORY, readsPages, startUrl } from "./page-read.mjs";
import { jsonbSafe } from "./jsonb.mjs";
import { DUPLICATE_COLUMN, duplicateGate } from "./company-records.mjs";
import { COMPANY_TEMPLATE_V2 } from "./company-template-v2.mjs";
import { generalSearchPass } from "./search-ledger.mjs";

const DISPLAY_MAX = 300;
/** An AI answer of "N/A" (kept as the answer, as in Clay): remembered for the nothing-found days only. */
const isNaAnswer = (col, res) => col.config?.keep_na === true && res.status === "done" && /^n\/?a\.?$/i.test(text(res.display));
/** The note suffix of a failed on_error "empty" cell (G#19): the steps after it read it as empty, as in Clay. */
export const READ_AS_EMPTY = " (read as empty, as in Clay: the steps after it go on)";
/** The "Duplicate of" cell of a row the worker no longer holds (its cells could not be written first): never claimed. */
export const ROW_LOST_NOTE = "Not checked: another worker has this row now (its cells could not be written before the check)";
const msg = (e) => String(e?.message ?? e).slice(0, 300);
const text = (v) => (v == null ? "" : String(v).trim());

/** The key a remembered answer is kept under: the model in front for an AI column, a sha256 when over 200 characters. */
export function memoryKey(raw, { model = null } = {}) {
  const key = model ? `${model}\n${raw}` : raw;
  return key.length > 200 ? `sha256:${createHash("sha256").update(key).digest("hex")}` : key;
}

/**
 * An action cell's input hash, as runRow computes it: a column that reads the company's pages (page-read.mjs) hashes
 * the page reading's version too, so an answer given before the pages were read is asked again; every other column's
 * hash is its action, config and inputs. Exported for the Facebook re-check (facebook-recheck.mjs), which plans the
 * very hash the engine would write.
 *
 * @param {{ action?: string | null, config?: Record<string, any> | null }} col
 * @param {Record<string, unknown>} inputs
 */
export function cellHash(col, inputs) {
  return createHash("sha1")
    .update(stable(readsPages(col) ? [col.action, col.config ?? {}, inputs, PAGE_READ_MEMORY] : [col.action, col.config ?? {}, inputs]))
    .digest("hex")
    .slice(0, 24);
}

/**
 * The shared memory kind an action column remembers under (its config.memory; a page-reading column's own kind), or
 * "" for none. Exported for the Facebook re-check, which reads the page reads remembered under it.
 *
 * @param {{ action?: string | null, config?: Record<string, any> | null }} col
 */
export function memoryKindOf(col) {
  return text(col.config?.memory) && readsPages(col) ? `${text(col.config?.memory)}_${PAGE_READ_MEMORY}` : text(col.config?.memory);
}

/** A remembered answer, if one is still fresh (with the client and row that paid for it). */
export async function recall(db, kind, key) {
  const { rows } = await db.query(
    `SELECT status, value, display, client_tag, row_id, created_at FROM enrich_memory
      WHERE kind = $1 AND key = $2 AND expires_at > now()`,
    [kind, key]
  );
  return rows[0] ?? null;
}

/** Keeps a paid answer for every row, table and client; the newest answer replaces an older one. */
async function remember(db, { kind, key, res, provider, table, row, days }) {
  await db.query(
    `INSERT INTO enrich_memory (kind, key, status, value, display, provider, model, client_tag, table_id, row_id, expires_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, now() + make_interval(days => $11))
     ON CONFLICT (kind, key) DO UPDATE
       SET status = EXCLUDED.status, value = EXCLUDED.value, display = EXCLUDED.display, provider = EXCLUDED.provider,
           model = EXCLUDED.model, client_tag = EXCLUDED.client_tag, table_id = EXCLUDED.table_id, row_id = EXCLUDED.row_id,
           created_at = now(), expires_at = EXCLUDED.expires_at`,
    [
      kind, key, res.status, res.status === "done" && !isEmpty(res.value) ? JSON.stringify(jsonbSafe(res.value)) : null,
      res.status === "done" ? (res.display == null ? null : jsonbSafe(String(res.display).slice(0, DISPLAY_MAX))) : null,
      provider ?? null, res.model ?? null, table?.client_tag ?? null, table?.id ?? null, row?.id ?? null, days,
    ]
  );
}

/**
 * For a list filter (`["janitorial", …].some(…)`), the list terms that occur
 * in the text the formula reads — so a cell can say WHY it is true or false.
 * An explanation only: the formula's own result is what counts.
 */
function listMatches(expr, values) {
  const m = /\[\s*(['"][^\]]*)\]/s.exec(expr);
  if (!m) return null;
  const terms = [...m[1].matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((t) => t[2].toLowerCase());
  if (terms.length < 10) return null;
  const hay = [...refs(expr)]
    .map((k) => values[k])
    .filter((v) => !isEmpty(v) && typeof v !== "boolean")
    .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
    .join(" ")
    .toLowerCase();
  const hits = [...new Set(terms.filter((t) => t && hay.includes(t)))];
  return hits.length ? `Matched: ${hits.slice(0, 6).map((t) => `"${t}"`).join(", ")}${hits.length > 6 ? ` +${hits.length - 6}` : ""}` : null;
}

/** JSON with sorted keys: jsonb reorders object keys, so plain JSON.stringify would see every stored object as changed. */
export function stable(v) {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
}

export function displayOf(v) {
  if (isEmpty(v)) return null;
  if (typeof v === "boolean") return v ? "true" : "false";
  const s = typeof v === "string" ? v : typeof v === "number" ? String(v) : JSON.stringify(v);
  return s.length > DISPLAY_MAX ? `${s.slice(0, DISPLAY_MAX - 1)}…` : s;
}

/**
 * @param row      { id, created_at, run_force, next_run_at }
 * @param table    { id, client_tag, keyCounts, template, variant? }  variant: the originals variant (templates.mjs)
 * @param columns  the table's columns in dependency order (formula.order)
 * @param cells    Map column key -> stored cell { status, value, display, note, input_hash }
 * @param settings readSettings()'s value (settings.mjs); the defaults when not given
 * @returns        { values, errors, needsKey, retryable, calls }
 */
export async function runRow({ row, table, columns, cells, env, db, hooks = {}, settings = null }) {
  const force = new Set(row.run_force ?? []);
  const forced = (key) => force.has("*") || force.has(key);
  const strict = Boolean(table?.template);
  const config = settings ?? settingsFrom([]);
  /** The first switch on a column that is off for this client, or null. An unknown switch counts as off. */
  const switchedOff = (col) => {
    const flags = Array.isArray(col.config?.flag) ? col.config.flag : [];
    // A personalisation step runs the text of the variant it was compiled from (an overlay's kind on the default's
    // text reads "default"); a column compiled before text_variant existed reads the table's variant, as before.
    const variant = flags.includes("personalisation") && typeof col.config?.text_variant === "string" ? col.config.text_variant : table?.variant;
    for (const f of flags) {
      let on = false;
      try {
        on = flagOn(config, f, table?.client_tag, { variant });
      } catch {
        on = false;
      }
      if (!on) return f;
    }
    return null;
  };
  const ctx = makeContext();
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
  const values = { created_at: created };
  const summary = { errors: 0, needsKey: 0, retryable: null, calls: 0 };
  const failed = new Set(); // the columns that ended this pass in error
  const waiting = new Set(); // the columns that ended this pass waiting on a key
  // C6: the "Duplicate of" column of a Companies (pipeline) table, and its cell as this pass put it (undefined: not yet).
  const dupKey =
    table?.template === COMPANY_TEMPLATE_V2 && columns.some((c) => c.key === DUPLICATE_COLUMN && c.kind === "action") ? DUPLICATE_COLUMN : null;
  /** @type {{ status: string, value: any } | undefined} */
  let dupCell;
  // C7: the 3-month general email rule on the two email searches of a saved Companies (pipeline) row, else null.
  const searches = generalSearchPass({ db, row, table, values, settings: config });

  /**
   * The row's values, noting which failed (and, in a template table, which
   * waiting) cells an evaluation actually reads: a branch that returns before
   * reaching one keeps its answer.
   */
  const watch = (base, { waitingToo }) => {
    const read = { failed: new Set(), waiting: new Set() };
    if (!failed.size && !(waitingToo && waiting.size)) return { scope: base, read };
    const scope = new Proxy(base, {
      get: (t, k) => {
        if (failed.has(k)) read.failed.add(k);
        else if (waitingToo && waiting.has(k)) read.waiting.add(k);
        return t[k];
      },
    });
    return { scope, read };
  };
  const names = (keys) => columns.filter((c) => keys.has(c.key)).map((c) => c.name ?? c.key).join(", ");
  /** The cell for an evaluation that read a failed or waiting cell, or null when it read neither. */
  const blocked = (read, what) =>
    read.failed.size
      ? { status: "error", note: `${what}: ${names(read.failed)} failed` }
      : read.waiting.size
        ? { status: "needs_key", note: `Waiting for ${names(read.waiting)}` }
        : null;

  const put = (col, next) => {
    // As in Clay, a failure of an on_error "empty" column (G#19) is read as empty by the steps after it.
    const readAsEmpty = next.status === "error" && col.config?.on_error === "empty";
    const note = next.note ? String(next.note) : null;
    // Made safe after the cuts (a cut can split a surrogate pair): the value the later steps read is the one saved.
    const cell = jsonbSafe({
      status: next.status,
      value: isEmpty(next.value) ? null : next.value,
      display: next.display !== undefined ? (next.display == null ? null : String(next.display).slice(0, DISPLAY_MAX)) : displayOf(next.value),
      note: readAsEmpty ? `${(note ?? "Failed").slice(0, 1000 - READ_AS_EMPTY.length)}${READ_AS_EMPTY}` : note ? note.slice(0, 1000) : null,
      input_hash: next.input_hash ?? null,
      runs: next.runs ?? 0,
    });
    // Downstream formulas see a value only when the cell has one.
    values[col.key] = cell.status === "done" && !isEmpty(cell.value) ? cell.value : undefined;
    if (dupKey && col.key === dupKey) dupCell = cell;
    if (cell.status === "error" && !readAsEmpty) {
      summary.errors++;
      failed.add(col.key);
    }
    if (cell.status === "needs_key") {
      summary.needsKey++;
      waiting.add(col.key);
    }
    const prev = cells.get(col.key);
    const changed =
      !prev ||
      cell.runs > 0 ||
      prev.status !== cell.status ||
      stable(prev.value) !== stable(cell.value) ||
      (prev.display ?? null) !== cell.display ||
      (prev.note ?? null) !== cell.note ||
      (prev.input_hash ?? null) !== cell.input_hash;
    if (changed) hooks.changed?.(col.key, cell);
  };

  for (const col of columns) {
    if (col.kind === "input") {
      const cell = cells.get(col.key);
      if (cell && !isEmpty(cell.value)) values[col.key] = cell.value;
    }
  }

  for (const col of columns) {
    if (col.kind === "input" || col.phase > 1) continue;

    const off = switchedOff(col);
    if (off) {
      put(col, { status: "skipped", note: `Switched off: ${off}` });
      continue;
    }

    if (col.kind === "formula") {
      // A failed cell reads as empty, and an empty check reads as "nothing
      // found", so a formula that reads one would give a confident wrong
      // answer. What counts is what the evaluation actually reads: a branch
      // that returns before reaching a failed check keeps its answer.
      const { scope, read } = watch(values, { waitingToo: strict });
      let v;
      let err = null;
      try {
        v = evaluate(ctx, col.formula, scope);
      } catch (e) {
        err = e;
      }
      const stop = blocked(read, "Not worked out");
      if (stop) {
        put(col, stop);
      } else if (err) {
        put(col, { status: "error", note: `Formula error: ${msg(err)}` });
      } else {
        put(col, { status: isEmpty(v) ? "empty" : "done", value: v, note: typeof v === "boolean" ? listMatches(col.formula, values) : null });
      }
      continue;
    }

    if (col.kind === "waterfall") {
      const steps = Array.isArray(col.waterfall) ? col.waterfall : [];
      const errs = [];
      let won = 0;
      let v;
      let stop = null;
      for (let i = 0; i < steps.length && !won; i++) {
        // In a template table a step over a failed or waiting cell can't say
        // whether it would have won, so the waterfall stops there.
        const { scope, read } = strict ? watch(values, { waitingToo: true }) : { scope: values, read: null };
        let r;
        let err = null;
        try {
          r = evaluate(ctx, steps[i], scope);
        } catch (e) {
          err = e;
        }
        stop = read && blocked(read, `Step ${i + 1} not worked out`);
        if (stop) break;
        if (err) errs.push(`step ${i + 1}: ${msg(err)}`);
        else if (col.data_type === "url" && typeof r === "string" && text(r) && !startUrl(r)) {
          // A website column never takes an answer that is not a website (the website AI's "N/A"): the next step is tried.
          errs.push(`step ${i + 1}: "${text(r).slice(0, 40)}" is not a website`);
        } else if (!isEmpty(r) && r !== false) {
          won = i + 1;
          v = r;
        }
      }
      if (stop) {
        put(col, stop);
        continue;
      }
      const note = (won ? `Step ${won} of ${steps.length}` : `All ${steps.length} steps were empty`) +
        (errs.length ? ` (${errs.join("; ")})` : "");
      put(col, { status: won ? "done" : "empty", value: v, note });
      continue;
    }

    // ── action ──
    const impl = ACTIONS[col.action];
    if (!impl) {
      put(col, { status: "error", note: `Unknown action "${col.action}"` });
      continue;
    }
    if (col.run_if) {
      const { scope, read } = strict ? watch(values, { waitingToo: true }) : { scope: values, read: null };
      let ok = false;
      let err = null;
      try {
        ok = Boolean(evaluate(ctx, col.run_if, scope));
      } catch (e) {
        err = msg(e);
      }
      const stop = read && blocked(read, "Run condition not worked out");
      if (stop) {
        put(col, stop);
        continue;
      }
      if (!ok) {
        // An action may answer for a run condition no longer met instead of the skip (impl.unmet: the Facebook write-to
        // takes back the General row it wrote when the check no longer accepts its address, pipeline-actions.mjs).
        let alt = null;
        if (!err && typeof impl.unmet === "function") {
          try {
            alt = await impl.unmet({ inputs: {}, config: col.config ?? {}, row, table, column: col, db, env, settings: config, prev: cells.get(col.key) ?? null, values });
          } catch (e) {
            alt = { status: "error", note: msg(e), retryable: true };
          }
        }
        if (alt) {
          put(col, { ...alt, input_hash: null, runs: 0 });
          if (alt.status === "error" && alt.retryable && !summary.retryable) summary.retryable = `${col.name ?? col.key}: ${alt.note}`;
          continue;
        }
        put(col, { status: "skipped", note: err ? `Run condition could not be evaluated: ${err}` : "Run condition not met" });
        continue;
      }
    }
    // A setting may hold the step back for this client (impl.heldBack, see the top of this file): before the gate, the
    // cell cache and the shared memory, so nothing saved or remembered is read for it either.
    if (typeof impl.heldBack === "function") {
      let held = null;
      try {
        held = impl.heldBack({ settings: config, table, column: col });
      } catch (e) {
        held = `Held back: its setting could not be read (${msg(e)})`;
      }
      if (held) {
        put(col, { status: "skipped", note: String(held) });
        continue;
      }
    }
    // C6: a duplicate makes no paid step, and nothing paid runs before the duplicate check has (see the top of this file).
    if (dupKey && col.key !== dupKey && impl.cache !== false) {
      const gate = duplicateGate(dupCell);
      if (gate) {
        const kept = cells.get(col.key);
        if (kept && (kept.status === "done" || kept.status === "empty")) {
          // Kept exactly as it is, whatever its hash: the steps after it read it.
          values[col.key] = kept.status === "done" && !isEmpty(kept.value) ? kept.value : undefined;
          continue;
        }
        if ("unfinished" in gate) {
          put(col, { status: "error", note: gate.unfinished });
          if (!summary.retryable) summary.retryable = `${col.name ?? col.key}: ${gate.unfinished}`;
        } else {
          put(col, { status: "skipped", note: gate.note });
        }
        continue;
      }
    }
    const base = impl.emptyAs === "" ? emptyAsText(values) : values;
    const { scope, read } = strict ? watch(base, { waitingToo: true }) : { scope: base, read: null };
    const inputs = {};
    let inputErr = null;
    for (const [name, expr] of Object.entries(col.inputs ?? {})) {
      try {
        inputs[name] = evaluate(ctx, expr, scope);
      } catch (e) {
        inputErr = `${name}: ${msg(e)}`;
        break;
      }
    }
    const inputStop = read && blocked(read, "Inputs not worked out");
    if (inputStop) {
      put(col, inputStop);
      continue;
    }
    if (inputErr) {
      put(col, { status: "error", note: `Input error — ${inputErr}` });
      continue;
    }
    // A column that reads the company's pages (page-read.mjs) hashes the page reading's version too, so an answer
    // given before the pages were read is asked again; every other column's hash is what it always was (cellHash).
    const hash = cellHash(col, inputs);
    const prev = cells.get(col.key);
    // C7: before the cell cache, the email searches keep their saved answer, take the recorded one (or step aside), or
    // search; `searchWhy` is put before the note of a search made on purpose or past the days (search-ledger.mjs).
    let searchWhy = null;
    if (searches?.applies(col)) {
      const step = await searches.before({ col, prev, hash });
      if (step.kind === "keep") {
        values[col.key] = prev?.status === "done" && !isEmpty(prev.value) ? prev.value : undefined;
        continue;
      }
      if (step.kind === "put") {
        put(col, step.cell);
        if (step.retryable && !summary.retryable) summary.retryable = step.retryable;
        continue;
      }
      searchWhy = step.why;
    }
    if (impl.cache && !forced(col.key) && prev && (prev.status === "done" || prev.status === "empty") && prev.input_hash === hash) {
      // Same inputs as the last run: reuse the answer, never pay for it twice.
      values[col.key] = prev.status === "done" && !isEmpty(prev.value) ? prev.value : undefined;
      continue;
    }
    // Another row, table or client paid for this answer already: reuse it. A page-reading column remembers under
    // its own kind, so an answer remembered before the pages were read is never reused (memoryKindOf).
    const kind = memoryKindOf(col);
    const rawKey = kind ? text(inputs.memory_key) : "";
    const model = col.action === "ai_web" && col.config?.model_setting ? config.models?.[col.config.model_setting]?.model ?? "" : null;
    const memKey = rawKey ? memoryKey(rawKey, { model }) : "";
    if (memKey && !forced(col.key)) {
      let hit = null;
      try {
        hit = await recall(db, kind, memKey);
      } catch (e) {
        put(col, { status: "error", note: `The shared answers could not be read: ${msg(e)}` });
        if (!summary.retryable) summary.retryable = `${col.name}: the shared answers could not be read`;
        continue;
      }
      if (hit) {
        const on = hit.created_at instanceof Date ? hit.created_at.toISOString().slice(0, 10) : String(hit.created_at ?? "").slice(0, 10);
        // C7: an email search answered from the shared answers records the company, dated at the payer's search.
        const recorded = searches?.applies(col) ? await searches.recordHit(col, hit) : "";
        put(col, {
          status: hit.status,
          value: hit.value,
          display: hit.display ?? undefined,
          note: `Reused: ${hit.status === "done" ? "found" : "nothing found"} for ${hit.client_tag ?? "another client"} on ${on}` +
            (recorded ? `${recorded.startsWith("(") ? " " : ". "}${recorded}` : ""),
          input_hash: hash,
          runs: 0,
        });
        continue;
      }
    }
    const missing = (col.needs_env ?? []).filter((k) => !env[k]);
    if (missing.length) {
      put(col, { status: "needs_key", note: `Needs ${missing.join(" and ")} on the worker` });
      continue;
    }
    const keyEnv = text(col.config?.key_env);
    if (keyEnv && !text(env?.[keyEnv])) {
      put(col, { status: "skipped", note: absentKeyNote(keyEnv) });
      continue;
    }

    // C6: the "Duplicate of" claim runs with this pass's cells written (the office cell its mark is read by: see the top).
    if (dupKey && col.key === dupKey && hooks.flush && (await hooks.flush()) === false) {
      put(col, { status: "error", note: ROW_LOST_NOTE });
      continue;
    }
    const local = impl.cache === false; // free lookups: no spinner, no run history
    if (!local) await hooks.running?.(col.key, prev);
    const started = new Date();
    let res;
    try {
      res = await impl.run({ inputs, config: col.config ?? {}, row, table, column: col, db, env, settings: config, prev: prev ?? null });
    } catch (e) {
      res = { status: "error", note: msg(e), retryable: true, run: { error: msg(e) } };
    }
    let rememberNote = "";
    if (memKey && (res.status === "done" || res.status === "empty")) {
      const days = config.company_pipeline?.memory_days ?? SETTINGS_DEFAULTS.company_pipeline.memory_days;
      const fixed = col.config?.memory_days;
      const span =
        res.status !== "done" || isNaAnswer(col, res)
          ? days.nothing_found
          : typeof fixed === "number" && Number.isInteger(fixed) && fixed > 0
            ? fixed
            : days[fixed] ?? days.email;
      try {
        await remember(db, { kind, key: memKey, res, provider: col.provider ?? col.action, table, row, days: span });
      } catch (e) {
        rememberNote = ` (not kept for other rows: ${msg(e)})`;
      }
    }
    // C7: an email search a provider answered is recorded against the company; its note gives the date.
    const recorded = searches?.applies(col) ? await searches.recordPaid(col, res, started) : "";
    const answered = res.status === "done" || res.status === "empty";
    const extra = [answered ? searchWhy : null, recorded].filter(Boolean).join(" ");
    const baseNote = res.note ? `${res.note}${rememberNote}` : rememberNote.trim();
    put(col, {
      status: res.status,
      value: res.value,
      display: res.display,
      note: [baseNote, extra].filter(Boolean).join(" ") || null,
      input_hash: res.status === "error" || res.status === "needs_key" ? null : hash,
      runs: local ? 0 : 1,
    });
    if (res.status === "error" && res.retryable && !summary.retryable) summary.retryable = `${col.name}: ${res.note}`;
    if (!local) {
      summary.calls++;
      await hooks.ran?.(jsonbSafe({
        column_key: col.key,
        status: res.status,
        provider: col.provider ?? col.action,
        request: capped(res.run?.request ?? inputs),
        response: capped(res.run?.response ?? null),
        error: res.run?.error ?? (res.status === "error" ? res.note : null),
        http_status: res.run?.http_status ?? null,
        duration_ms: Date.now() - started.getTime(),
        started_at: started.toISOString(),
      }));
    }
  }

  return { values, ...summary };
}
