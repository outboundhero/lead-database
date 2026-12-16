import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { notReady } from "@/lib/client-runs/server";
import { mapsCancel } from "@/lib/pull/maps";

// POST /api/pull/maps/cancel {request_id}: cancels a Maps pull (C5) the
// scraper app is scraping or delivering: it sends no further search of the
// run (apart from at most a few already on the wire) and removes the unsent
// ones; searches already sent were paid for and their places still come,
// with the run's id. Still preparing: 409 run_preparing (cancel again once it
// is scraping, in minutes). Already cancelled: 200 with the run. Done, failed
// or refused: 409. Not connected (GMAPS_UI_URL or MAPS_RUN_KEY missing on
// this web service): 409, nothing called. Who cancelled is sent as the
// scraper app's cancelled_by (this database's user id). Audit line. Manager
// and up.

export const dynamic = "force-dynamic";
export const maxDuration = 90;

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { request_id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || !isUuid(body.request_id)) return NextResponse.json({ error: "request_id must be a Maps pull's request id" }, { status: 400 });
  try {
    const out = await mapsCancel(body.request_id, auth.user.id);
    if (out.audit) await logAudit({ action: "maps_pull_cancel", performedBy: auth.user.id, details: out.audit });
    return NextResponse.json(out.body, { status: out.status, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) return NextResponse.json({ error: "Maps pulls are not set up in this database yet (migration 161)." }, { status: 404 });
    console.error("pull/maps/cancel:", err instanceof Error ? err.message : "failed");
    return NextResponse.json({ error: "Could not cancel the Maps pull" }, { status: 500 });
  }
}
