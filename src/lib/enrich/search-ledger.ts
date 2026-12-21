import type { PoolClient } from "pg";
import { isSplit, ledgerKeyOf } from "../../../scripts/lib/enrich/company-key.mjs";
import { keyLists } from "../../../scripts/lib/enrich/company-key-lists.mjs";
import { flagOn, settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import {
  answersForRow, generalSearchLine, generalSearchSummary, OWN_ROWS_SQL, timeMs,
} from "../../../scripts/lib/enrich/search-ledger-words.mjs";
import type { GeneralSearch } from "@/lib/enrich/types";

// What the screens read of C7's search record (enrich_search_ledger, migration
// 164): when a company's general email was last searched, for the Clay cell
// panel (the two email searches and the Outcome of a Companies (pipeline)
// row) and the Companies tab (each listed company). A row is keyed as the
// worker keys it (scripts/lib/enrich/search-ledger.mjs ledgerKeyForRow): its
// company key from its own cells (company, use_city, use_state, the input
// domain) with the worker's lists (the shared websites, a reviewer's splits),
// else its own r1 key. Every read here is a plain SELECT, fine in a read-only
// transaction. Before 164 is applied the table is missing: a cached
// to_regclass check (kept once true; looked at again a minute after a no)
// makes the screens show no date, never an error.
//
// C6's street rule (option B): one record holds the answers of every street of
// a name, city and state, so for a client on the duplicate check a row's line
// and date read only its own company's answers, as the worker's rule takes
// them (search-ledger-words.mjs answersForRow): its own, and those of rows with
// the same C6 own row (OWN_ROWS_SQL), not taken out of the company by a
// reviewer. Another street's company's search is not this company's (unless a
// website joins the two streets into one company, whose rows have one own row):
// the row would search again. With the check off a record is read whole, as
// before.

const KIND = "general_email";
const RECHECK_MS = 60_000;
let ledgerCheck: { ok: boolean; at: number } | null = null;

/** Is enrich_search_ledger there? Cached: once there, for good; a no is looked at again a minute later. */
export async function hasSearchLedger(c: PoolClient): Promise<boolean> {
  if (ledgerCheck && (ledgerCheck.ok || Date.now() - ledgerCheck.at < RECHECK_MS)) return ledgerCheck.ok;
  const { rows: [r] } = await c.query<{ ok: boolean }>(`SELECT to_regclass('public.enrich_search_ledger') IS NOT NULL AS ok`);
  ledgerCheck = { ok: r?.ok === true, at: Date.now() };
  return ledgerCheck.ok;
}

/** For tests: the next hasSearchLedger looks again. */
export function resetSearchLedgerCheck(): void {
  ledgerCheck = null;
}

type KeyRow = { row_id: string; row_key: string | null; company: string | null; city: string | null; state: string | null; domain: string | null };
/** A row's record key, and its company's base (null for an r1 key: one row's searches only). */
type RowKey = { key: string; base: string | null };
type Answer = { at?: string; nothing_since?: string; row_id?: number | string; found?: boolean; emails?: number; memory?: boolean; searched_by?: number | string };
type Entry = { searched_at: Date | string | null; answers: Record<string, Answer> | null };

const INPUT = (k: string) => `(SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = '${k}' AND c.status = 'done')`;
const SAVED_ROW = /^[1-9][0-9]{0,18}$/;

/** The rows' record keys (row id -> key and base), keyed as the worker keys them. */
async function keysOf(c: PoolClient, tag: string, rowIds: number[]): Promise<Map<number, RowKey>> {
  const out = new Map<number, RowKey>();
  if (!rowIds.length) return out;
  const { rows } = await c.query<KeyRow>(
    `SELECT r.id::text AS row_id, r.row_key, ${INPUT("company")} AS company, ${INPUT("use_city")} AS city, ${INPUT("use_state")} AS state,
            ${INPUT("domain")} AS domain
       FROM enrich_rows r WHERE r.id = ANY($1::bigint[])`,
    [rowIds]
  );
  const lists = await keyLists(c);
  for (const r of rows) {
    const k = ledgerKeyOf(
      { company: r.company, city: r.city, state: r.state, domain: r.domain, clientTag: tag, rowId: r.row_id, rowKey: r.row_key },
      lists
    );
    if (k) out.set(Number(r.row_id), { key: k.key, base: k.company?.base ?? null });
  }
  return out;
}

/** company_pipeline as the worker reads it: the days, and whether the client is on the duplicate check. */
async function pipelineOf(c: PoolClient, tag: string): Promise<{ days: number; crossRow: boolean }> {
  const { rows } = await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM enrich_settings WHERE key = 'company_pipeline'`);
  const settings = settingsFrom(rows);
  let crossRow = false;
  try {
    crossRow = flagOn(settings, "company_duplicates", tag);
  } catch {
    crossRow = false; // settings made before 164: off
  }
  return { days: settings.company_pipeline.general_search_days, crossRow };
}

/** The saved rows an entry's answers name (their row_id). */
const answerRows = (e: Entry | null | undefined): string[] =>
  Object.values(e?.answers && typeof e.answers === "object" ? e.answers : {})
    .map((a) => String(a?.row_id ?? ""))
    .filter((x) => SAVED_ROW.test(x));

/** The rows' C6 own rows (OWN_ROWS_SQL, one statement): row id -> own row id, or null for none. */
async function ownRowsOf(c: PoolClient, ids: string[]): Promise<Map<string, string | null>> {
  const want = [...new Set(ids)].filter((x) => SAVED_ROW.test(x));
  const out = new Map<string, string | null>(want.map((x) => [x, null]));
  if (!want.length) return out;
  const { rows } = await c.query<{ id: string; own: string | null }>(OWN_ROWS_SQL, [want]);
  for (const r of rows) out.set(String(r.id), r.own == null ? null : String(r.own));
  return out;
}

/**
 * The cell panel's record line for one Companies (pipeline) row: null when the
 * table is not there yet or the row has no key at all. For a client on the
 * duplicate check, only the answers of the row's own company (answersForRow).
 */
export async function generalSearchFor(c: PoolClient, { tag, rowId }: { tag: string; rowId: number }): Promise<GeneralSearch | null> {
  if (!(await hasSearchLedger(c))) return null;
  const k = (await keysOf(c, tag, [rowId])).get(rowId);
  if (!k) return null;
  const { rows: [e] } = await c.query<Entry>(
    `SELECT searched_at, answers FROM enrich_search_ledger WHERE kind = $1 AND client_tag = $2 AND key = $3`,
    [KIND, tag, k.key]
  );
  const { days, crossRow } = await pipelineOf(c, tag);
  let entry: Entry | null = e ?? null;
  if (crossRow && entry && answerRows(entry).some((x) => x !== String(rowId))) {
    const owns = await ownRowsOf(c, [String(rowId), ...answerRows(entry)]);
    const lists = await keyLists(c);
    const base = k.base;
    entry = answersForRow(entry, { rowId, crossRow, owns, splitOut: (o: unknown) => base !== null && isSplit(lists, tag, base, o) }) as Entry | null;
  }
  const summary = generalSearchSummary(entry, { days });
  return { ...summary, line: generalSearchLine(summary) };
}

/**
 * When each listed company's general email was last searched (row id -> ISO
 * time), for one page of the Companies tab: one read of the rows' key inputs,
 * one of the records and, for a client on the duplicate check whose records
 * hold other rows' answers, one of the C6 own rows (only a company's own
 * answers count). Companies never searched are left out.
 */
export async function generalSearchedAt(c: PoolClient, { tag, rowIds }: { tag: string; rowIds: number[] }): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!rowIds.length || !(await hasSearchLedger(c))) return out;
  const keys = await keysOf(c, tag, rowIds);
  if (!keys.size) return out;
  const { rows } = await c.query<Entry & { key: string }>(
    `SELECT key, searched_at, answers FROM enrich_search_ledger WHERE kind = $1 AND client_tag = $2 AND key = ANY($3::text[])`,
    [KIND, tag, [...new Set([...keys.values()].map((k) => k.key))]]
  );
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const { crossRow } = await pipelineOf(c, tag);
  let owns = new Map<string, string | null>();
  let lists: Awaited<ReturnType<typeof keyLists>> | null = null;
  if (crossRow) {
    const ids: string[] = [];
    for (const [rowId, k] of keys) {
      const e = byKey.get(k.key);
      if (e && answerRows(e).some((x) => x !== String(rowId))) ids.push(String(rowId), ...answerRows(e));
    }
    if (ids.length) {
      owns = await ownRowsOf(c, ids);
      lists = await keyLists(c);
    }
  }
  for (const [rowId, k] of keys) {
    const e = byKey.get(k.key);
    if (!e) continue;
    const l = lists;
    const base = k.base;
    const entry = crossRow && l
      ? (answersForRow(e, { rowId, crossRow, owns, splitOut: (o: unknown) => base !== null && isSplit(l, tag, base, o) }) as Entry | null)
      : e;
    const t = timeMs(entry?.searched_at ?? null);
    if (t !== null) out.set(rowId, new Date(t).toISOString());
  }
  return out;
}
