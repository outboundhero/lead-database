import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { claySetup, isClayKind } from "@/lib/clay/server";

// GET /api/clay/search/setup?tag=ABC&kind=companies|people: what the Clay
// tab's Clay searches panel shows for a client (migration 158): why a pull
// can't start (the switches, the worker, Clay paused, the reserve), what Clay
// will be asked (the lists in use, the places searched and left out, for
// people the titles by role, the titles left out, seniority and people a
// company, the industries, sizes and types, the keywords in the query and
// those checked after, what is not sent and why, the held domains or LinkedIn
// addresses left out, and each query's exact text),
// the workspace's search results left and when they reset, the sizes, and the
// 10 newest pulls. Clay has no count before a pull: a count reads every
// match (the count card, below).
// For people it also carries run 2 (atCompanies), the Find People sheet's
// other choice, "People at its companies with no good lead yet": its version
// (what its Start sends back), the client's companies that qualify now and
// why the others are left out (each reason with how many, in the words a
// Start's refusal uses), the size offered, what a pull of it asks and the
// most one pull could ask, the roles in order, the companies a query, where
// the people may live and the state guard, its first query, and why it can't
// start; read in a savepoint of its own, so run 1's panel never depends on it.
// And the count card (C10 step 4, migration 166; `count`, in a savepoint of
// its own too): the count settings now, why a count can't start before a
// click (the switches and the counts' own switch and client list, each mode's
// worker and its clay_count, the disk line: pg_database_size and the WAL
// where the role may read it, read only for a client the switches allow a
// count for), and the newest count of the kind with a few of
// the records it counted and, for people, the companies they work at, read
// free from its own list once it has stopped (no Clay call).
// Read-only; nothing is asked of Clay (the worker holds the only key). Manager
// and up, as the pulls themselves.

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const tag = cleanTag(req.nextUrl.searchParams.get("tag"));
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const kind = req.nextUrl.searchParams.get("kind") ?? "companies";
  if (!isClayKind(kind)) return NextResponse.json({ error: "kind must be companies or people" }, { status: 400 });
  try {
    const out = await withTx((c) => claySetup(c, { tag, kind, role: auth.role }), { readOnly: true, timeoutMs: 15_000 });
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("clay/search/setup GET:", err);
    return NextResponse.json({ error: "Could not load the Clay search" }, { status: 500 });
  }
}
