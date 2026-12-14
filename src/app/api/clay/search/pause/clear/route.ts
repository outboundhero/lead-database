import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { clayWorker } from "@/lib/clay/server";
import { clayWorkerView, workspaceFor } from "../../../../../../../scripts/lib/clay/start.mjs";
import { clearClayPause } from "../../../../../../../scripts/lib/clay/quota.mjs";

// POST /api/clay/search/pause/clear {mode}: ends the pause Clay's searches are
// under after a 402 (migration 158's clay_quota), for the workspace the mode
// uses (live: the key's, as the worker's heartbeat names it; demo: the demo
// workspace). A 402 that named the period's limit ends by itself at the reset;
// any other (per search, credits or a usage limit, words it can't read) waits
// for a person: read Clay's message first, and clear the pause once whatever
// it named is sorted, or the next page gets the same 402 and pauses again.
// Clay's message and what it named are kept for the record. The Clay pulls
// that were waiting on it are looked at again at once. Admin only. Audit line
// clay_search_pause_clear.

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const auth = await requireRole("admin");
  if ("error" in auth) return auth.error;
  let body: { mode?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  const mode = body.mode === "live" || body.mode === "demo" ? body.mode : null;
  if (!mode) return NextResponse.json({ error: "mode must be live or demo" }, { status: 400 });
  try {
    const out = await withTx(async (c) => {
      const workspaceId = workspaceFor(mode, clayWorkerView(await clayWorker(c)));
      if (!workspaceId) return { error: "The worker hasn't read its Clay workspace yet, so there is no pause to clear." } as const;
      const cleared = await clearClayPause(c, { workspaceId, demo: mode === "demo", by: auth.user.id });
      if (!cleared) return { error: "Clay pulls are not paused." } as const;
      // The pulls waiting on the pause are looked at again now, not at their next 15-minute look.
      const { rowCount } = await c.query(
        `UPDATE clay_runs SET next_try_at = now()
          WHERE status IN ('queued', 'running') AND claim_token IS NULL AND mode = $1 AND progress ? 'waiting'
            AND (workspace_id = $2 OR workspace_id IS NULL)`,
        [mode, workspaceId]
      );
      return { workspaceId, woken: rowCount ?? 0 };
    });
    if ("error" in out) return NextResponse.json({ error: out.error }, { status: 409 });
    await logAudit({
      action: "clay_search_pause_clear",
      performedBy: auth.user.id,
      details: `Clay pause cleared (${mode}, workspace ${out.workspaceId}); ${out.woken} waiting pull(s) looked at again`,
    });
    return NextResponse.json({ cleared: true, woken: out.woken });
  } catch (err) {
    console.error("clay/search/pause/clear POST:", err);
    return NextResponse.json({ error: "Could not clear the Clay pause" }, { status: 500 });
  }
}
