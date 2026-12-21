// The search record's seed (C7, migration 164, build stage 9): past general
// email searches of every Companies (pipeline) row filled into
// enrich_search_ledger, so the 3-month rule and its tracking (the Clay cell
// panel, the Companies tab) cover searches made before the worker recorded
// them. The command is scripts/seed-search-ledger.mjs.
//
// What it reads, in read-only transactions (SET LOCAL only):
//   - each companies_v2 table's C#31 and C#32 cells that are done and paid
//     (runs > 0), paged by row id (enrich_cells_filter_idx); a cell taken from
//     the record (reused_search) is not the row's own search and is left out;
//   - the started_at of each such cell's newest answered run (status done,
//     enrich_cell_runs_cell_idx): the date of the search;
//   - each row's key inputs (company, use_city, use_state, the input domain,
//     row_key), keyed with ledgerKeyOf as the engine keys them.
// One entry per key: each column's answers across all of the key's rows,
// folded oldest first with the live path's merge (mergeAnswer: the newest
// wins; within the days a found answer is kept over a later nothing-found
// one, which is noted as nothing_since). It is written with the live path's
// own statement (LEDGER_UPSERT), so an entry the worker wrote since keeps its
// newer answers, and an entry already as new is not written at all: a second
// run writes nothing.

import { readOnly, inTransaction } from "./bulk-write.mjs";
import { ledgerKeyOf } from "./company-key.mjs";
import { jsonbSafe } from "./jsonb.mjs";
import { answerFrom, FIRST_SEARCH, GENERAL_SEARCH_COLUMNS, GENERAL_SEARCH_KIND, LEDGER_UPSERT, markerOf, mergeAnswer, SECOND_SEARCH } from "./search-ledger.mjs";
import { lastSearchedMs, timeMs } from "./search-ledger-words.mjs";

/** Cells read a page at a time, and entries written a statement at a time. */
export const SEED_PAGE = 5_000;
export const SEED_BATCH = 500;

/**
 * @typedef {{ connect: () => Promise<any>, query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Pool
 * @typedef {import("./company-key.mjs").KeyLists} KeyLists
 * @typedef {import("./search-ledger.mjs").Answer} Answer
 * @typedef {{ tag: string, rowId: string, column: string, value: any, display: string | null, at: string,
 *             company: string | null, city: string | null, state: string | null, domain: string | null, rowKey: string | null }} Searched
 *   one past search: a paid C#31 or C#32 cell, its date, and its row's key inputs
 * @typedef {{ client_tag: string, key: string, rule: string, searched_at: string, answers: Record<string, Answer> }} SeedEntry
 */

const TABLES_SQL = `
  SELECT id::text AS id, client_tag FROM enrich_tables
   WHERE template = 'companies_v2' AND ($1::text[] IS NULL OR client_tag = ANY($1::text[]))
   ORDER BY client_tag, id`;

// The ORDER BY and DISTINCT ON name the table's column: an unqualified "row_id" would be the text output column,
// whose order ("10" < "9") makes the keyset paging skip most rows.
const CELLS_SQL = `
  SELECT row_id::text AS row_id, value, display FROM enrich_cells
   WHERE table_id = $1::uuid AND column_key = $2 AND status = 'done' AND runs > 0 AND row_id > $3::bigint
   ORDER BY enrich_cells.row_id LIMIT $4`;

const RUNS_SQL = `
  SELECT DISTINCT ON (enrich_cell_runs.row_id) row_id::text AS row_id, started_at FROM enrich_cell_runs
   WHERE row_id = ANY($1::bigint[]) AND column_key = $2 AND status = 'done'
   ORDER BY enrich_cell_runs.row_id, id DESC`;

const INPUT = (/** @type {string} */ k) => `(SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = '${k}' AND c.status = 'done')`;
const ROWS_SQL = `
  SELECT r.id::text AS row_id, r.row_key, ${INPUT("company")} AS company, ${INPUT("use_city")} AS city, ${INPUT("use_state")} AS state,
         ${INPUT("domain")} AS domain
    FROM enrich_rows r WHERE r.id = ANY($1::bigint[])`;

/**
 * Every past search in scope (clients: all when tags is null).
 *
 * @param {Pool} pool
 * @param {{ tags?: string[] | null, pageRows?: number, onPage?: (n: number) => void }} [opts]
 * @returns {Promise<{ searched: Searched[], tables: number, skipped: { taken: number, noRun: number } }>}
 */
export async function scanSearches(pool, { tags = null, pageRows = SEED_PAGE, onPage } = {}) {
  const tables = await readOnly(pool, (c) => c.query(TABLES_SQL, [tags?.length ? tags : null]).then((r) => r.rows));
  /** @type {Searched[]} */
  const searched = [];
  const skipped = { taken: 0, noRun: 0 };
  for (const t of tables) {
    for (const column of GENERAL_SEARCH_COLUMNS) {
      let after = "0";
      for (;;) {
        const page = await readOnly(pool, async (c) => {
          const cells = (await c.query(CELLS_SQL, [t.id, column, after, pageRows])).rows;
          if (!cells.length) return { cells, runs: new Map(), rows: new Map() };
          const ids = cells.map((x) => x.row_id);
          const runs = new Map((await c.query(RUNS_SQL, [ids, column])).rows.map((x) => [x.row_id, x.started_at]));
          const rows = new Map((await c.query(ROWS_SQL, [ids])).rows.map((x) => [x.row_id, x]));
          return { cells, runs, rows };
        });
        for (const cell of page.cells) {
          if (markerOf({ status: "done", value: cell.value })) {
            skipped.taken++;
            continue;
          }
          const at = timeMs(page.runs.get(cell.row_id));
          if (at === null) {
            skipped.noRun++;
            continue;
          }
          const r = page.rows.get(cell.row_id) ?? {};
          searched.push({
            tag: String(t.client_tag), rowId: cell.row_id, column, value: cell.value ?? null, display: cell.display ?? null,
            at: new Date(at).toISOString(), company: r.company ?? null, city: r.city ?? null, state: r.state ?? null, domain: r.domain ?? null,
            rowKey: r.row_key ?? null,
          });
        }
        onPage?.(searched.length);
        if (page.cells.length < pageRows) break;
        after = page.cells[page.cells.length - 1].row_id;
      }
    }
  }
  return { searched, tables: tables.length, skipped };
}

/**
 * One entry per key (pure): each search keyed as the engine keys its row, and
 * each column's answers folded oldest first with the live path's merge.
 *
 * @param {Searched[]} searched
 * @param {{ lists: KeyLists | null, days: number }} opts
 * @returns {{ entries: SeedEntry[], noKey: number, oldest: string | null, rows: number }}
 */
export function planSeed(searched, { lists, days }) {
  /** @type {Map<string, { tag: string, key: string, rule: string, byColumn: Map<string, Answer[]> }>} */
  const groups = new Map();
  let noKey = 0;
  let oldest = null;
  const rows = new Set();
  for (const s of searched) {
    const k = ledgerKeyOf({ company: s.company, city: s.city, state: s.state, domain: s.domain, clientTag: s.tag, rowId: s.rowId, rowKey: s.rowKey }, lists);
    if (!k) {
      noKey++;
      continue;
    }
    rows.add(s.rowId);
    if (oldest === null || s.at < oldest) oldest = s.at;
    const id = `${s.tag}\u0000${k.key}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { tag: s.tag, key: k.key, rule: k.rule, byColumn: new Map() }));
    const list = g.byColumn.get(s.column);
    const answer = answerFrom({ value: s.value, display: s.display, at: s.at, rowId: s.rowId });
    if (list) list.push(answer);
    else g.byColumn.set(s.column, [answer]);
  }
  /** @type {SeedEntry[]} */
  const entries = [];
  for (const g of groups.values()) {
    /** @type {Record<string, Answer>} */
    const answers = {};
    for (const [column, list] of g.byColumn) {
      list.sort((a, b) => /** @type {number} */ (timeMs(a.at)) - /** @type {number} */ (timeMs(b.at)) || a.row_id - b.row_id);
      /** @type {Answer | null} */
      let kept = null;
      for (const a of list) kept = mergeAnswer(kept, a, days);
      if (kept) answers[column] = kept;
    }
    const last = Math.max(...Object.values(answers).map((a) => /** @type {number} */ (lastSearchedMs(a))));
    entries.push({ client_tag: g.tag, key: g.key, rule: g.rule, searched_at: new Date(last).toISOString(), answers });
  }
  return { entries, noKey, oldest, rows: rows.size };
}

/**
 * The seed's counts for the dry run and the log: entries, those whose newest
 * answer of either column found an address, by key form, and by column.
 *
 * @param {SeedEntry[]} entries
 */
export function seedCounts(entries) {
  const out = { entries: entries.length, found: 0, r1: 0, first: 0, second: 0, both: 0 };
  for (const e of entries) {
    if (Object.values(e.answers).some((a) => a.found)) out.found++;
    if (e.rule === "r1") out.r1++;
    const f = Boolean(e.answers[FIRST_SEARCH]);
    const s = Boolean(e.answers[SECOND_SEARCH]);
    if (f) out.first++;
    if (s) out.second++;
    if (f && s) out.both++;
  }
  return out;
}

/**
 * Writes the entries, SEED_BATCH a statement, each in a transaction of its
 * own (tried again on a transient failure). checkRoom is asked before each
 * batch; when it says no, the seed stops there (stopped: true).
 *
 * @param {Pool} pool
 * @param {SeedEntry[]} entries
 * @param {{ days: number, batch?: number, checkRoom?: () => Promise<boolean>, onBatch?: (done: number) => void }} opts
 * @returns {Promise<{ inserted: number, merged: number, unchanged: number, stopped: boolean }>}
 */
export async function writeSeed(pool, entries, { days, batch = SEED_BATCH, checkRoom, onBatch }) {
  const out = { inserted: 0, merged: 0, unchanged: 0, stopped: false };
  for (let i = 0; i < entries.length; i += batch) {
    if (checkRoom && !(await checkRoom())) {
      out.stopped = true;
      break;
    }
    const part = entries.slice(i, i + batch).map(({ client_tag, key, searched_at, answers }) => ({ client_tag, key, searched_at, answers: jsonbSafe(answers) }));
    const rows = await inTransaction(pool, (c) => c.query(LEDGER_UPSERT, [GENERAL_SEARCH_KIND, JSON.stringify(part), Math.max(0, days)]).then((r) => r.rows));
    const inserted = rows.filter((r) => r.inserted === true).length;
    out.inserted += inserted;
    out.merged += rows.length - inserted;
    out.unchanged += part.length - rows.length;
    onBatch?.(Math.min(entries.length, i + batch));
  }
  return out;
}
