import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { notReady, personName, runSummary } from "@/lib/client-runs/server";
import { cancelClientRun } from "../../../../../scripts/lib/client-runs/cancel.mjs";
import { tallyRun } from "../../../../../scripts/lib/client-runs/tally.mjs";

// POST /api/client-runs/cancel {id}: cancels a lead run that is going. Cancel
// means no new paid call, exactly as each engine's own Cancel on its tab means
// it: the AI Ark tab pulls, every part of the company pulls, the people runs
// and the Clay pulls (Find People and Find Companies from LinkedIn (Clay)) the
// run started are stopped with those routes' own statements (the worker sees
// it before its next paid call or Clay page; a call already on its way is
// still written, as it is paid for or counted). Everything bought so far stays in the client's
// tables and is still worked. The run closes at once as cancelled, its steps
// not started are cancelled, nothing stays held, and its note says who
// cancelled it (scripts/lib/client-runs/cancel.mjs). Then its numbers are
// counted once more (a failure there keeps the last count). Leads added after
// this are not pushed by the run. 409 when the run is not going, 404 when
// there is no such run. Manager and up.

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || !isUuid(body.id)) return NextResponse.json({ error: "id must be a lead run id" }, { status: 400 });
  const id = body.id;
  try {
    const out = await withTx(async (c) => cancelClientRun(c, { runId: id, byName: await personName(c, auth.user.id) }), { timeoutMs: 20_000 });
    if ("error" in out) return NextResponse.json({ error: out.error }, { status: out.status });
    // The worker no longer looks at a closed run: its numbers are counted once more here.
    await withTx((c) => tallyRun(c, id), { timeoutMs: 30_000 }).catch((e) => console.error("client-runs/cancel tally:", e));
    const n = out.stopped.pulls.length + out.stopped.companyPulls.length + out.stopped.peopleRuns.length + out.stopped.clayPulls.length;
    await logAudit({
      action: "client_run_cancel",
      performedBy: auth.user.id,
      details: `${out.run.client_tag}: ${out.run.mode === "preview" ? "preview of a lead run" : "lead run"} ${id} cancelled (${n} search${n === 1 ? "" : "es"} told to stop)`,
    });
    const run = await withTx((c) => runSummary(c, id), { readOnly: true, timeoutMs: 8_000 }).catch(() => null);
    return NextResponse.json({ cancelled: true, run, stopped: out.stopped, notes: out.notes });
  } catch (err) {
    if (notReady(err)) return NextResponse.json({ error: "Lead runs are not set up in this database yet (migration 156)." }, { status: 404 });
    console.error("client-runs/cancel:", err);
    return NextResponse.json({ error: "Could not cancel the lead run" }, { status: 500 });
  }
}
