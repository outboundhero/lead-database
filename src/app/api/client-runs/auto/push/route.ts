import { NextRequest, NextResponse } from "next/server";
import { intakeKeyStatus } from "@/lib/enrich/auth";
import { isUuid } from "@/lib/enrich/db";
import { getPool } from "@/lib/db/pool";
import { pushRunLeads } from "@/lib/client-runs/push";

// POST /api/client-runs/auto/push {run}: the enrichment worker's Lead runs
// step (scripts/lib/client-runs/advance.mjs), while a live client run's push
// step is going, at most once every 2 minutes a run: the new leads its AI Ark
// people search added go into the client's campaigns as one push batch, the
// way promoted leads are pushed. Its path is under api/client-runs/auto,
// outside the session middleware: a Bearer AIARK_AUTO_ADD_KEY is the only
// auth, checked in constant time, and with none set (or one under 32
// characters) this is off and every call is refused.
//
// Answers, always JSON (src/lib/client-runs/push.ts does the work):
//   200 {run, tag, pushed, batch, campaigns, held, held_why, dropped, rounds, waiting, note, left_out}
//       left_out: the client's campaigns the pick left unticked, with why
//       (TASK-5B Step 2, the per-provider buckets: they take no lead), or null
//   404 no such run
//   409 {error}  a preview or closed run, its push step not going, the push
//                off for the client, no Bison keys, or the campaign search
//                reported an error: nothing changed, the leads wait
//   400 a bad body, 401 a wrong key, 503 no key set, 500 the push failed

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const key = intakeKeyStatus(req.headers.get("authorization"), process.env.AIARK_AUTO_ADD_KEY);
  if (key === "not_configured") return NextResponse.json({ error: "Lead runs' pushes are off: no AIARK_AUTO_ADD_KEY is set" }, { status: 503 });
  if (key === "unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  let body: { run?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Body must be an object" }, { status: 400 });
  if (!isUuid(body.run)) return NextResponse.json({ error: "run must be a client run id" }, { status: 400 });
  try {
    const out = await pushRunLeads(getPool(), { runId: body.run });
    return NextResponse.json(out.body, { status: out.status });
  } catch (err) {
    console.error("client-runs/auto/push:", err);
    return NextResponse.json({ error: `The push failed: ${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
  }
}
