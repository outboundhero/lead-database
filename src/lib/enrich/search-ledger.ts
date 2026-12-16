import type { PoolClient } from "pg";
import { ledgerKeyOf } from "../../../scripts/lib/enrich/company-key.mjs";
import { keyLists } from "../../../scripts/lib/enrich/company-key-lists.mjs";
import { settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import { generalSearchLine, generalSearchSummary } from "../../../scripts/lib/enrich/search-ledger-words.mjs";
import type { GeneralSearch } from "@/lib/enrich/types";

// What the screens read of C7's search record (enrich_search_ledger, migration
// 162): when a company's general email was last searched, for the Clay cell
// panel (the two email searches and the Outcome of a Companies (pipeline)
// row) and the Companies tab (each listed company). A row is keyed as the
// worker keys it (scripts/lib/enrich/search-ledger.mjs ledgerKeyForRow): its
// company key from its own cells (company, use_city, use_state, the input
// domain) with the worker's lists (the shared websites, a reviewer's splits),
// else its own r1 key. Every read here is a plain SELECT, fine in a read-only
// transaction. Before 162 is applied the table is missing: a cached
// to_regclass check (kept once true; looked at again a minute after a no)
// makes the screens show no date, never an error.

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

const INPUT = (k: string) => `(SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = r.id AND c.column_key = '${k}' AND c.status = 'done')`;

/** The rows' record keys (row id -> key), keyed as the worker keys them. */
async function keysOf(c: PoolClient, tag: string, rowIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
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
    if (k) out.set(Number(r.row_id), k.key);
  }
  return out;
}

/** company_pipeline.general_search_days as the worker reads it. */
async function searchDays(c: PoolClient): Promise<number> {
  const { rows } = await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM enrich_settings WHERE key = 'company_pipeline'`);
  return settingsFrom(rows).company_pipeline.general_search_days;
}

/**
 * The cell panel's record line for one Companies (pipeline) row: null when the
 * table is not there yet or the row has no key at all.
 */
export async function generalSearchFor(c: PoolClient, { tag, rowId }: { tag: string; rowId: number }): Promise<GeneralSearch | null> {
  if (!(await hasSearchLedger(c))) return null;
  const key = (await keysOf(c, tag, [rowId])).get(rowId);
  if (!key) return null;
  const { rows: [e] } = await c.query<{ searched_at: Date | string; answers: Record<string, { at?: string; row_id?: number; found?: boolean }> }>(
    `SELECT searched_at, answers FROM enrich_search_ledger WHERE kind = $1 AND client_tag = $2 AND key = $3`,
    [KIND, tag, key]
  );
  const summary = generalSearchSummary(e ?? null, { days: await searchDays(c) });
  return { ...summary, line: generalSearchLine(summary) };
}

/**
 * When each listed company's general email was last searched (row id -> ISO
 * time), for one page of the Companies tab: one read of the rows' key inputs
 * and one of the record. Companies never searched are left out.
 */
export async function generalSearchedAt(c: PoolClient, { tag, rowIds }: { tag: string; rowIds: number[] }): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!rowIds.length || !(await hasSearchLedger(c))) return out;
  const keys = await keysOf(c, tag, rowIds);
  if (!keys.size) return out;
  const { rows } = await c.query<{ key: string; searched_at: Date | string }>(
    `SELECT key, searched_at FROM enrich_search_ledger WHERE kind = $1 AND client_tag = $2 AND key = ANY($3::text[])`,
    [KIND, tag, [...new Set(keys.values())]]
  );
  const at = new Map(rows.map((r) => [r.key, new Date(r.searched_at).toISOString()]));
  for (const [rowId, key] of keys) {
    const t = at.get(key);
    if (t) out.set(rowId, t);
  }
  return out;
}
