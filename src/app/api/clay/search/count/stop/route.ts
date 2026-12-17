import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { countViewFull } from "@/lib/clay/server";
import { clayCountById, stopCountHere } from "../../../../../../../scripts/lib/clay/start.mjs";
import { CLAY_LABELS } from "../../../../../../../scripts/lib/clay/labels.mjs";

// POST /api/clay/search/count/stop {id}: "Stop here" on the count card (C10
// step 4): a Clay count waiting at its check-in becomes stopped by the person
// (stopCountHere, scripts/lib/clay/start.mjs: its stop code by_you, its words
// "At least N match. You stopped counting here."). Nothing is asked of Clay
// and nothing is written but the count's own words: what it counted stays in
// the list, and Continue (/api/clay/search/runs/continue) still reads on to
// its ceiling. Refused (409 not_at_check_in) for a count not waiting at its
// check-in, 404 for one that isn't there. Manager and up. Audit line
// clay_search_count_stop. Answers the count as the card shows it.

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
  if (!isUuid(body.id)) return NextResponse.json({ error: "id must be a Clay count id" }, { status: 400 });
  const id = body.id;
  try {
    const out = await withTx(async (c) => {
      const stopped = await stopCountHere(c, { id });
      if ("error" in stopped) return stopped;
      const row = await clayCountById(c, id);
      if (!row) throw new Error("The count just stopped could not be read back");
      return { count: await countViewFull(c, row) };
    });
    if ("error" in out) return NextResponse.json({ error: out.error, code: out.code }, { status: out.status });
    await logAudit({
      action: "clay_search_count_stop",
      performedBy: auth.user.id,
      details: `${out.count.client_tag}: ${CLAY_LABELS[out.count.kind]} count ${out.count.id} stopped here at its check-in, at least ${fmt(out.count.card.matches)} matching (${fmt(out.count.card.counted)} new), ${fmt(out.count.card.used)} of Clay's search results used`,
    });
    return NextResponse.json({ count: out.count });
  } catch (err) {
    console.error("clay/search/count/stop POST:", err);
    return NextResponse.json({ error: "Could not stop the Clay count here" }, { status: 500 });
  }
}
