import { NextRequest, NextResponse } from "next/server";
import { intakeKeyStatus } from "@/lib/enrich/auth";
import { getPool } from "@/lib/db/pool";
import { readPlacesFeed } from "@/lib/targeting/places-feed";

// GET /api/targeting/places
//   Authorization: Bearer <PLACES_FEED_KEY>
//
// Every client's places for the GMaps scraper app (gmaps-ui), which matches
// them to its own search towns: the lead database's one parse of the
// onboarding sheet, read by both apps. With them each client's exclusion and
// inclusion terms, which gmaps-ui checks scraped places against with the
// database's own rule, and terms_rule, the name of that rule: "contains"
// (every term anywhere in the text) until the flip setting (the enrich_settings
// row places_feed, {"terms_rule": "short-whole-word-5"}) names the client term
// rule of migration 163 (a term of 5 characters or fewer as a whole word, a
// longer one anywhere). And each client's categories: its onboarding target
// answer as the taxonomy's families (lead_categories rows marked as on a
// "Category:" tab, migration 168), with its status ("ok", "no_answer" or
// "not_parsed") and the answer they were made from. Read only: four SELECTs
// (that setting, client_targeting, lead_categories, the geo lookup) in one
// READ ONLY transaction (src/lib/targeting/places-feed.ts, where the payload,
// its ref_id, the rules, the categories and the three versions are
// described). Outside the session middleware: the Bearer key is the only
// auth, checked in constant time (intakeKeyStatus), and with none set, or one
// under 32 characters, the feed is off and every call is refused.
//
// Answers, always JSON and Cache-Control: no-store:
//   200 {generated_at, clients: [{tag, updated_at, sheet_synced_at, locked,
//       version, countries, places, exclude_places, terms_version, terms_rule,
//       exclude_terms, include_terms, categories_version, categories_status,
//       categories, categories_text}]}, every client_targeting row, a client
//       with no places, no terms or no categories too
//   401 a wrong or missing key, 503 no key set, 500 the read failed

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  const key = intakeKeyStatus(req.headers.get("authorization"), process.env.PLACES_FEED_KEY);
  if (key === "not_configured") {
    return NextResponse.json({ error: "The places feed is not set up (PLACES_FEED_KEY)." }, { status: 503, headers: NO_STORE });
  }
  if (key === "unauthorized") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { ...NO_STORE, "WWW-Authenticate": "Bearer" } });
  }
  try {
    return NextResponse.json(await readPlacesFeed(getPool()), { status: 200, headers: NO_STORE });
  } catch (err) {
    console.error("targeting/places:", err);
    return NextResponse.json({ error: "The places feed could not be read." }, { status: 500, headers: NO_STORE });
  }
}
