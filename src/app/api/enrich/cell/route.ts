import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { generalSearchFor } from "@/lib/enrich/search-ledger";
import type { CellDetail, EnrichColumn, GeneralSearch } from "@/lib/enrich/types";

// GET /api/enrich/cell?row=<id>&col=<key> — everything the cell panel shows:
// the column's Clay formula / run condition, the cell's full value and note,
// the values of the cells it reads, the client's own Clay value (CSV import)
// and every provider call made for it. The row comes with its table's
// template, so a held row's note can say what it waits for (a Maps place in a
// Companies table, an upload's no-email row in a People table, migration 130).
// For the two email searches and the Outcome of a Companies (pipeline) row it
// adds the company's search record (C7, migration 162, general_search), read
// at display time: when its general email was last searched, by which row and
// with what, for every row, unlisted ones and past searches included. A
// record that can't be read leaves it out; the rest of the panel still loads.

export const dynamic = "force-dynamic";

const REF = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;
/** The cells whose panel shows the search record line (C#31, C#32, the Outcome). */
const SEARCH_RECORD_COLUMNS = new Set(["email_extraction_claygent", "email_extraction_claygent_2", "company_outcome"]);

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const rowId = Number(req.nextUrl.searchParams.get("row"));
  const col = req.nextUrl.searchParams.get("col") ?? "";
  if (!Number.isSafeInteger(rowId) || rowId <= 0 || !/^[a-z][a-z0-9_]*$/.test(col)) {
    return NextResponse.json({ error: "row and col are required" }, { status: 400 });
  }
  try {
    const detail = await withTx<CellDetail | null>(
      async (c) => {
        const { rows: [row] } = await c.query(
          `SELECT r.id, r.table_id, r.run_status, r.last_error, r.created_at, r.reference ->> $2 AS reference, s.label AS source_label,
                  t.template, t.client_tag,
                  coalesce(
                    -- An AI Ark person: "Name · Company"; a company row: its name.
                    (SELECT n.display || coalesce(' · ' || co.display, '')
                       FROM enrich_cells n
                       LEFT JOIN enrich_cells co ON co.row_id = n.row_id AND co.column_key = 'company'
                      WHERE n.row_id = r.id AND n.column_key = 'full_name'),
                    (SELECT e.display FROM enrich_cells e WHERE e.row_id = r.id AND e.column_key = 'company'),
                    -- A People row not worked yet (a held upload row): the name and company it was given.
                    (SELECT n.display || coalesce(' · ' || co.display, '')
                       FROM enrich_cells n
                       LEFT JOIN enrich_cells co ON co.row_id = n.row_id AND co.column_key = 'written_company'
                      WHERE n.row_id = r.id AND n.column_key = 'written_full_name'),
                    r.row_key) AS title
             FROM enrich_rows r
             LEFT JOIN enrich_sources s ON s.id = r.source_id
             LEFT JOIN enrich_tables t ON t.id = r.table_id
            WHERE r.id = $1`,
          [rowId, col]
        );
        if (!row) return null;
        const { rows: columns } = await c.query<EnrichColumn>(
          `SELECT key, name, position, kind, action, formula, waterfall, inputs, config, run_if, data_type,
                  description, provider, needs_env, phase, hidden, clay_field_id
             FROM enrich_columns WHERE table_id = $1 ORDER BY position`,
          [row.table_id]
        );
        const column = columns.find((x) => x.key === col);
        if (!column) return null;
        const columnNames = Object.fromEntries(columns.map((x) => [x.key, x.name]));
        const texts = [column.formula, column.run_if, ...(column.waterfall ?? []), ...Object.values(column.inputs ?? {})];
        const readKeys = [...new Set(texts.flatMap((t) => [...String(t ?? "").matchAll(REF)].map((m) => m[1])))].filter(
          (k) => k in columnNames && k !== col
        );
        const [cell, reads, runs] = await Promise.all([
          c.query(`SELECT status, value, display, note, runs, updated_at FROM enrich_cells WHERE row_id = $1 AND column_key = $2`, [rowId, col]),
          c.query(`SELECT column_key, status, display FROM enrich_cells WHERE row_id = $1 AND column_key = ANY ($2::text[])`, [rowId, readKeys]),
          c.query(
            `SELECT id, status, provider, request, response, error, http_status, duration_ms, started_at, finished_at
               FROM enrich_cell_runs WHERE row_id = $1 AND column_key = $2 ORDER BY id DESC LIMIT 20`,
            [rowId, col]
          ),
        ]);
        const byKey = new Map(reads.rows.map((r) => [r.column_key, r]));
        // C7: the company's search record, under a savepoint so a failed read leaves the panel as it was.
        let generalSearch: GeneralSearch | null | undefined;
        if (row.template === "companies_v2" && SEARCH_RECORD_COLUMNS.has(col) && row.client_tag) {
          await c.query("SAVEPOINT general_search");
          try {
            generalSearch = await generalSearchFor(c, { tag: String(row.client_tag), rowId });
            await c.query("RELEASE SAVEPOINT general_search");
          } catch (e) {
            await c.query("ROLLBACK TO SAVEPOINT general_search");
            console.error("enrich/cell: the search record:", e);
            generalSearch = null;
          }
        }
        return {
          column,
          cell: cell.rows[0] ?? null,
          row: {
            id: Number(row.id),
            title: row.title,
            run_status: row.run_status,
            last_error: row.last_error,
            created_at: row.created_at,
            source_label: row.source_label,
            reference: row.reference,
            template: row.template ?? null,
          },
          reads: readKeys
            .map((k) => ({ key: k, name: columnNames[k], display: byKey.get(k)?.display ?? null, status: byKey.get(k)?.status ?? null }))
            .sort((a, b) => columns.findIndex((x) => x.key === a.key) - columns.findIndex((x) => x.key === b.key)),
          runs: runs.rows.map((r) => ({ ...r, id: Number(r.id) })),
          columnNames,
          ...(generalSearch !== undefined ? { general_search: generalSearch } : {}),
        };
      },
      { readOnly: true, timeoutMs: 8_000 }
    );
    if (!detail) return NextResponse.json({ error: "No such cell" }, { status: 404 });
    return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("enrich/cell:", err);
    return NextResponse.json({ error: "Could not load the cell" }, { status: 500 });
  }
}
