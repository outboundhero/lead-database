import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { logAudit } from "@/lib/api/log-audit";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { notReady } from "@/lib/client-runs/server";
import { mapsPreview, mapsStart, mapsState } from "@/lib/pull/maps";

// The Maps pull (C5, the contract v1 of 2026-12-15), beside the one pull's
// button on the Clay tab: this database asks the scraper app (gmaps-ui) to
// scrape ONE client in full (every category, keyword and town it holds for
// the client, less the keywords this database's exclusion list rules out);
// nothing is picked here. The scraper app is reached server to server with
// GMAPS_UI_URL and MAPS_RUN_KEY, which live on this web service only: without
// them the button says "Not connected yet" and nothing is called. Each click
// is a maps_runs row (migration 161) keyed by the request_id made here,
// written before the start is sent (src/lib/pull/maps.ts).
//
// GET  /api/pull/maps?tag=TAG: the button's state (not connected, blocked
//      with why, open, ready), this database's checks, the open run and the
//      client's Maps pulls, each with the places received here with its run's
//      id. The panel polls it every 60 s while a run is open; the open run is
//      read again from the scraper app first, at most every 30 s, and a start
//      still waiting for its answer is sent again (the same request: it can
//      never make a second run) for 15 minutes after the click; after that it
//      is never sent again, but settled from the scraper app's list of the
//      client's runs (its run followed, or the row closed: nothing was made).
// POST /api/pull/maps {tag, dry_run: true}: what the confirm shows: the dry
//      run's searches, whether its towns come from onboarding, the card's
//      active URLs, and the client's newest run from the scraper app's list.
//      Nothing is made.
// POST /api/pull/maps {tag}: the start, always a new request (a click never
//      sends a waiting start again), after this database's checks (not
//      churned or churning, not on the scraper cards job's Held clients, its
//      scraper card ok or changed) and the dry run's active_urls = 1. 201:
//      the scraper app made the run; 200: it had it already (the same
//      request); 202: no answer yet (sent again by the next poll); 409 with
//      the run when the client has one open (it is followed), a start still
//      waiting inside its 15 minutes included; 503 when one past them can't
//      be settled yet; every refusal in plain words with the scraper app's
//      code, nothing made. Audit line.
// Manager and up: a run spends money.

export const dynamic = "force-dynamic";
export const maxDuration = 150;

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const tag = cleanTag(req.nextUrl.searchParams.get("tag"));
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  try {
    const state = await mapsState(tag);
    return NextResponse.json({ ready: true, ...state }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) return NextResponse.json({ ready: false, error: "Maps pulls are not set up in this database yet (migration 161)." }, { headers: { "Cache-Control": "no-store" } });
    console.error("pull/maps GET:", err instanceof Error ? err.message : "failed");
    return NextResponse.json({ error: "Could not load the Maps pull" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { tag?: unknown; dry_run?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Body must be an object" }, { status: 400 });
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") return NextResponse.json({ error: "dry_run must be true or false" }, { status: 400 });
  try {
    const out = body.dry_run === true ? await mapsPreview(tag, auth.user.id) : await mapsStart(tag, auth.user.id);
    if (out.audit) await logAudit({ action: "maps_pull", performedBy: auth.user.id, details: out.audit });
    return NextResponse.json(out.body, { status: out.status, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) return NextResponse.json({ error: "Maps pulls are not set up in this database yet (migration 161), so nothing was asked." }, { status: 409 });
    console.error("pull/maps POST:", err instanceof Error ? err.message : "failed");
    return NextResponse.json({ error: "Could not ask for the Maps pull" }, { status: 500 });
  }
}
