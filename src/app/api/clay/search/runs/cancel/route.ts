import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { cancelClayRun } from "../../../../../../../scripts/lib/clay/start.mjs";
import { CLAY_LABELS } from "../../../../../../../scripts/lib/clay/labels.mjs";

// POST /api/clay/search/runs/cancel {id}: stops a queued or running Clay pull
// (migration 158), a Clay count (C10 step 4, 166), or a Clay add (step 5: Stop
// adding). Nothing more is asked of Clay after the page in flight: the worker
// sees the cancel before it asks for each page, and a page Clay already
// answered is still written (Clay counted it). Every company or person pulled
// so far stays in the client's table and is still worked, and the pull's
// delivery gets its counts now; what a count counted so far stays in its
// list, and Continue (/api/clay/search/runs/continue) reads on. An add writes
// nothing more (a slice that has not written yet writes nothing): what it
// added stays and is worked, and the rest stays counted for the next Add. 409
// when it is not queued or running. Manager and up. Audit line
// clay_search_cancel.

export const dynamic = "force-dynamic";

const fmt = (n: number) => Number(n).toLocaleString("en-US");

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!isUuid(body.id)) return NextResponse.json({ error: "id must be a Clay pull id" }, { status: 400 });
  const id = body.id;
  try {
    const r = await withTx((c) => cancelClayRun(c, { id }));
    if (!r) return NextResponse.json({ error: "That Clay pull, count or add is not queued or running" }, { status: 409 });
    const label = CLAY_LABELS[r.kind as "companies" | "people"] ?? "Clay";
    await logAudit({
      action: "clay_search_cancel",
      performedBy: auth.user.id,
      details:
        r.purpose === "count"
          ? `${r.client_tag}: ${label} count ${r.id} cancelled at ${fmt(r.fetched)} results read, ${fmt(r.counted)} new counted (no row written)`
          : r.purpose === "add"
            ? `${r.client_tag}: ${label} add ${r.id} stopped at ${fmt(r.taken)} taken from its count's list, ${fmt(r.written)} added (the rest stays counted)`
            : `${r.client_tag}: ${label} pull ${r.id} cancelled at ${fmt(r.fetched)} results read, ${fmt(r.written)} new rows`,
    });
    return NextResponse.json({ cancelled: true, id: r.id });
  } catch (err) {
    console.error("clay/search/runs/cancel POST:", err);
    return NextResponse.json({ error: "Could not cancel the Clay pull" }, { status: 500 });
  }
}
