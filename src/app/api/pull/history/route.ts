import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { notReady } from "@/lib/client-runs/server";
import { HISTORY_PAGE, pullHistory } from "@/lib/pull/server";
import { PULL_HISTORY_GROUPS, type PullHistoryAnswer, type PullHistoryGroup } from "@/lib/pull/types";

// GET /api/pull/history?tag=TAG&kind=all|pulls|companies|people|maps|topups&before=CURSOR:
// every pull kind of one client, newest first, 20 a page (the Pull card's
// history, C2 stage 8): each pull and lead run as one entry with its steps
// inside (a pull's good emails counted now, not frozen at its close: a pull
// closes when its engines end, while its people are still worked; each count
// kept for a minute), then the engine runs no client run started: the AI Ark
// tab's pulls and the weekly top-ups' pulls, its company pulls (one entry a
// pull, its parts in it), its people runs (Buy and Cancel while one waits at
// its look), the Clay tab's Clay pulls, the Maps pulls asked of the scraper
// app (with the places received with each run's id), and the Maps places that
// came on their own (one entry a day). Each entry says its status, when and by
// whom, its size, what it used (AI Ark credits, Clay results) and brought,
// its table, its run page, and the route that cancels it (each tab's own
// cancel). kind keeps one group; before is the `next` of the page before.
// anyOpen: poll every 5 s, else every 20 s. Read only. Manager and up.

export const dynamic = "force-dynamic";

const CURSOR_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/;

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const sp = req.nextUrl.searchParams;
  const tag = cleanTag(sp.get("tag"));
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const kind = sp.get("kind") || "all";
  if (kind !== "all" && !(PULL_HISTORY_GROUPS as readonly string[]).includes(kind)) {
    return NextResponse.json({ error: `kind must be all or one of ${PULL_HISTORY_GROUPS.join(", ")}` }, { status: 400 });
  }
  const before = sp.get("before") || null;
  if (before !== null && (!CURSOR_RE.test(before) || !Number.isFinite(Date.parse(before)))) {
    return NextResponse.json({ error: "before must be the `next` of the page before" }, { status: 400 });
  }
  try {
    const out = await withTx((c) => pullHistory(c, { tag, kind: kind as "all" | PullHistoryGroup, before, limit: HISTORY_PAGE }), {
      readOnly: true,
      timeoutMs: 10_000,
    });
    const answer: PullHistoryAnswer = { ready: true, ...out };
    return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) {
      const answer: PullHistoryAnswer = { ready: false, tag, kind: kind as "all" | PullHistoryGroup, entries: [], next: null, anyOpen: false };
      return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
    }
    console.error("pull/history GET:", err);
    return NextResponse.json({ error: "Could not load the pulls" }, { status: 500 });
  }
}
