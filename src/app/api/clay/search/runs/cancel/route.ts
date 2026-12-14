import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { cancelClayRun } from "../../../../../../../scripts/lib/clay/start.mjs";
import { CLAY_LABELS } from "../../../../../../../scripts/lib/clay/labels.mjs";

// POST /api/clay/search/runs/cancel {id}: stops a queued or running Clay pull
// (migration 158). Nothing more is asked of Clay after the page in flight: the
// worker sees the cancel before it asks for each page, and a page Clay already
// answered is still written (Clay counted it). Every company or person
// pulled so far stays in the client's table and is still worked. The pull's delivery gets
// its counts now. 409 when the pull is not queued or running. Manager and up.
// Audit line clay_search_cancel.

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
    if (!r) return NextResponse.json({ error: "That Clay pull is not queued or running" }, { status: 409 });
    await logAudit({
      action: "clay_search_cancel",
      performedBy: auth.user.id,
      details: `${r.client_tag}: ${CLAY_LABELS[r.kind as "companies" | "people"] ?? "Clay"} pull ${r.id} cancelled at ${fmt(r.fetched)} results read, ${fmt(r.written)} new rows`,
    });
    return NextResponse.json({ cancelled: true, id: r.id });
  } catch (err) {
    console.error("clay/search/runs/cancel POST:", err);
    return NextResponse.json({ error: "Could not cancel the Clay pull" }, { status: 500 });
  }
}
