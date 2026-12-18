import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { logAudit } from "@/lib/api/log-audit";
import { getPool } from "@/lib/db/pool";

// POST /api/clients/sync-rules/revert  { jobId }
//
// Puts every client this job touched back to exactly the rules it had before.
//
// WHY THIS EXISTS: re-parsing the onboarding text is not deterministic. Measured
// on client Q with byte-identical sheet text, a re-run moved include_locations
// 8 -> 18 and exclude_industries 2 -> 16, adding whole categories (Manufacturing,
// Shipping & Logistics, Dealerships, Religious...) that were never excluded
// before. That silently changes who a client is contacted about, so a sync has
// to be undoable.
//
// Restores only the fields the sync writes. exclude_locations, require_location,
// allow_inferred_location, commercial_cleaning and notes are never touched by
// the sync, so they are never touched here either.

const FIELDS = [
  "countries",
  "include_locations",
  "include_industries",
  "include_keywords",
  "exclude_industries",
  "exclude_keywords",
  "exclude_terms",
  "include_terms",
  "sheet_raw",
] as const;

// The client's target categories (migration 168: the sync's include pass, what the places feed sends), restored
// only from a snapshot row that holds the key. A snapshot taken before 168 has none, and the client's categories stay
// as they are (writing them from a missing key would wipe every list). A null goes back as SQL NULL (no include pass
// yet), never as JSON null, which 168's check refuses.
const CATEGORIES_FIELD = "target_categories";

interface Snapshot {
  client_tag: string;
  [k: string]: unknown;
}

export async function POST(request: NextRequest) {
  const server = await createClient();
  const { data: { user } } = await server.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const admin = createAdminClient();
  const { data: profile } = await admin
    .from("user_profiles").select("email, role").eq("id", user.id).single();
  if (!profile || !["owner", "admin"].includes(profile.role)) {
    return NextResponse.json(
      { error: "Only owners and admins can revert a rules sync" },
      { status: 403 }
    );
  }

  let body: { jobId?: string };
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  const jobId = (body.jobId ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
    return NextResponse.json({ error: "jobId (uuid) required" }, { status: 400 });
  }

  const { data: job } = await admin
    .from("targeting_sync_jobs")
    .select("id, status, snapshot, reverted_at")
    .eq("id", jobId)
    .maybeSingle();
  if (!job) return NextResponse.json({ error: "Sync not found" }, { status: 404 });
  if (["pending", "running"].includes(job.status)) {
    return NextResponse.json({ error: "That sync is still running — wait for it to finish." }, { status: 409 });
  }
  if (job.reverted_at) {
    return NextResponse.json({ error: "That sync has already been reverted." }, { status: 409 });
  }

  const snapshot = (job.snapshot ?? []) as Snapshot[];
  if (!Array.isArray(snapshot) || snapshot.length === 0) {
    return NextResponse.json(
      { error: "No snapshot was recorded for that sync, so it can't be reverted." },
      { status: 400 }
    );
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    // One transaction: either every client goes back or none does.
    await client.query("begin");
    // A job snapshotted while 168 was applied holds target_categories; once 168 is backed out the column is gone, so the
    // revert leaves the field out rather than failing every client (the other G4 paths tolerate a database without 168).
    const hasCategories =
      ((await client.query(
        `select 1 from information_schema.columns where table_schema = 'public' and table_name = 'client_targeting' and column_name = $1`,
        [CATEGORIES_FIELD]
      )).rowCount ?? 0) > 0;
    let restored = 0;
    for (const row of snapshot) {
      if (!row?.client_tag) continue;
      const fields: string[] = [...FIELDS];
      const values: unknown[] = FIELDS.map((f) => {
        const v = row[f];
        // jsonb columns must go back as JSON text; text[] as JS arrays.
        return f === "include_locations" || f === "sheet_raw" ? JSON.stringify(v ?? null) : (v ?? []);
      });
      if (hasCategories && Object.hasOwn(row, CATEGORIES_FIELD)) {
        const v = row[CATEGORIES_FIELD];
        fields.push(CATEGORIES_FIELD);
        values.push(v === null || v === undefined ? null : JSON.stringify(v));
      }
      const sets = fields.map((f, i) => `${f} = $${i + 2}`).join(", ");
      const { rowCount } = await client.query(
        `update client_targeting set ${sets}, updated_at = now() where client_tag = $1`,
        [row.client_tag, ...values]
      );
      restored += rowCount ?? 0;
    }
    await client.query("commit");

    await admin.from("targeting_sync_jobs").update({ reverted_at: new Date().toISOString() }).eq("id", jobId);
    await logAudit({
      action: "Client Rules Sync Reverted",
      performedBy: profile.email ?? user.id,
      details: `Job ${jobId}: restored ${restored} client(s)`,
    });

    return NextResponse.json({ restored });
  } catch (e) {
    await client.query("rollback").catch(() => {});
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Revert failed" },
      { status: 500 }
    );
  } finally {
    client.release();
  }
}
