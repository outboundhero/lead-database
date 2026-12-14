import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { notReady, runView } from "@/lib/client-runs/server";

// GET /api/client-runs/<id>: one lead run, all of it, for its page: the run
// (who or what started it, preview or live, its status and note in plain
// words, its budget, the credits held and used, its numbers), every step in
// the client's order (what it was asked or planned, its counts, credits, why
// it waits, skipped or stopped, its short log), its needs-attention lines, and
// the engine runs its steps started (AI Ark tab pulls, every part of its
// company pulls, its people runs and its push batches). Counts only: they are
// counted by the worker, never when this is read. Manager and up.

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: Ctx) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not a lead run id" }, { status: 400 });
  try {
    const run = await withTx((c) => runView(c, id), { readOnly: true, timeoutMs: 8_000 });
    if (!run) return NextResponse.json({ error: "No such lead run" }, { status: 404 });
    return NextResponse.json({ run }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) return NextResponse.json({ error: "Lead runs are not set up in this database yet (migration 156)." }, { status: 404 });
    console.error("client-runs/[id] GET:", err);
    return NextResponse.json({ error: "Could not load the lead run" }, { status: 500 });
  }
}
