import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";

// POST /api/companies/runs/cancel {id}: stops a queued or running company
// pull. Cancel means no new paid call: the worker sees it on its next write,
// a page AI Ark already answered is still written (it is paid for), and every
// company pulled so far stays in the client's table and is still enriched.
// The pull's sources get its counts now, as the worker would at its finish.
// A pull in parts is cancelled whole: every part of its chain still queued or
// running, whichever part's id is sent (a part that just finished, too), so no
// part after it starts. It takes the client's pull lock, which the worker's
// hand-off from one part to the next takes too, so a cancel never lands
// between a part's finish and the next part being queued. Answers the ids
// cancelled; 409 when no part of the pull is queued or running. Manager and up.

export const dynamic = "force-dynamic";

type Cancelled = {
  id: string;
  client_tag: string;
  pulled: number;
  from_registry: number;
  source_id: string | null;
  registry_source_id: string | null;
  returned: number;
};

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!isUuid(body.id)) return NextResponse.json({ error: "id must be a pull id" }, { status: 400 });
  try {
    const out = await withTx(async (c) => {
      const { rows: [pull] } = await c.query<{ client_tag: string; series: string | null }>(
        `SELECT client_tag, progress #>> '{series,id}' AS series FROM aiark_company_runs WHERE id = $1`,
        [body.id]
      );
      if (!pull) return [];
      // The lock the start route and the worker's hand-off between parts take.
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('aiark-company-run:' || $1))`, [pull.client_tag]);
      const { rows } = await c.query<Cancelled>(
        `UPDATE aiark_company_runs
            SET status = 'cancelled', finished_at = coalesce(finished_at, now())
          WHERE client_tag = $2 AND status IN ('queued', 'running')
            AND (id = $1 OR ($3::text IS NOT NULL AND progress #>> '{series,id}' = $3::text))
          RETURNING id, client_tag, pulled, from_registry, source_id, registry_source_id,
                    coalesce((progress->>'bought')::int, 0) AS returned`,
        [body.id, pull.client_tag, pull.series]
      );
      for (const r of rows) {
        // Bought rows are the pull's own source (received: the companies AI Ark returned; created: the
        // new rows), as the worker records them when a pull finishes; copies are the registry source.
        const bought = Math.max(0, Number(r.pulled) - Number(r.from_registry));
        if (r.source_id) {
          await c.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, Number(r.returned), bought]);
        }
        if (r.registry_source_id) {
          await c.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [r.registry_source_id, Number(r.from_registry)]);
        }
      }
      return rows;
    });
    if (!out.length) return NextResponse.json({ error: "That pull is not queued or running" }, { status: 409 });
    const ids = out.map((r) => r.id);
    const pulled = out.reduce((t, r) => t + Number(r.pulled), 0);
    await logAudit({
      action: "companies_run_cancel",
      performedBy: auth.user.id,
      details: `${out[0].client_tag}: pull ${body.id} cancelled at ${pulled} pulled${ids.length > 1 || ids[0] !== body.id ? ` (parts cancelled: ${ids.join(", ")})` : ""}`,
    });
    return NextResponse.json({ cancelled: true, ids });
  } catch (err) {
    console.error("companies/runs/cancel:", err);
    return NextResponse.json({ error: "Could not cancel the pull" }, { status: 500 });
  }
}
