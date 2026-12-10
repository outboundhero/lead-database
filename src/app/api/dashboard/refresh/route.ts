import { NextResponse } from "next/server";
import { getPool } from "@/lib/db/pool";
import { requireRole } from "@/lib/enrich/auth";

// fn_dashboard_stats aggregates across all leads and upserts today's snapshot
// (including the `stats` JSONB) itself. We call it via the direct pg pool to
// bypass the Supabase HTTP gateway's ~60s timeout; the function's own 300s
// statement_timeout is the actual ceiling.
export const maxDuration = 300;

// Managers and above: the same people who can see the Dashboard page. The
// check has to be here, not in the middleware: the middleware only reads the
// session cookie, which a hand-made cookie passes (until 2026-12-10 anyone
// could start this whole-table aggregate that way).
export async function POST() {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;

  try {
    const pool = getPool();
    await pool.query("SELECT fn_dashboard_stats()");
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Dashboard refresh failed:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}
