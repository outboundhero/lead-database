import { NextRequest, NextResponse } from "next/server";
import { intakeKeyStatus } from "@/lib/enrich/auth";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { getPool } from "@/lib/db/pool";
import { campaignRoom } from "@/lib/client-runs/push";

// POST /api/client-runs/auto/campaigns {tag}: the enrichment worker's Lead
// runs step (scripts/lib/client-runs/advance.mjs), before a client run buys
// anything: does the client have campaigns a push would pick, with room under
// the campaign cap? Only the picked campaigns are measured (TASK-5B Step 2,
// the per-provider buckets): a campaign the pick leaves out takes no new lead.
// Its path is under api/client-runs/auto, outside the session middleware, as
// the promotion round's is: a Bearer AIARK_AUTO_ADD_KEY is the only auth,
// checked in constant time, and with none set (or one under 32 characters)
// this is off and every call is refused. It only reads.
//
// Answers, always JSON (src/lib/client-runs/push.ts does the work):
//   200 {tag, ok, code, reason, limit, cap_on, campaigns, room, left_out}
//       code ok, or no_campaign / full (a person must act), search_error,
//       no_size, no_bison_keys (tried again), not_client; left_out the
//       campaigns the pick left out, with why, or null
//   400 a bad body, 401 a wrong key, 503 no key set, 500 the read failed

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const key = intakeKeyStatus(req.headers.get("authorization"), process.env.AIARK_AUTO_ADD_KEY);
  if (key === "not_configured") return NextResponse.json({ error: "Lead runs' campaign checks are off: no AIARK_AUTO_ADD_KEY is set" }, { status: 503 });
  if (key === "unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  let body: { tag?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Body must be an object" }, { status: 400 });
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  try {
    return NextResponse.json(await campaignRoom(getPool(), { tag }), { status: 200 });
  } catch (err) {
    console.error("client-runs/auto/campaigns:", err);
    return NextResponse.json({ error: `The campaign check failed: ${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
  }
}
