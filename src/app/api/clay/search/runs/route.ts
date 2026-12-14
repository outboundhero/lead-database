import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { clayPoll, clayWorker, isClayKind } from "@/lib/clay/server";
import { CLAY_RUN_FIELDS, CLAY_SIZE_MAX, startClayPull } from "../../../../../../scripts/lib/clay/start.mjs";
import { CLAY_LABELS } from "../../../../../../scripts/lib/clay/labels.mjs";

// GET  /api/clay/search/runs?tag=ABC&kind=companies: the client's 10 newest
//      Clay pulls of the kind and the workspace's search results left. The
//      panel polls this.
// POST /api/clay/search/runs {tag, kind, mode, size, version}: queues a Clay
//      pull (migration 158): "Find Companies from LinkedIn (Clay)" (kind
//      companies) or "Find People from LinkedIn (Clay)" (kind people). The
//      checks and the start are startClayPull (scripts/lib/clay/start.mjs),
//      which a lead run's Clay step will call too: the switches (company pulls
//      and the Clay searches on, the client on both lists; people runs too for
//      people), one open pull per client and kind, the worker (online, the Clay searches, CLAY_API_KEY
//      for a live pull, CLAY_DEMO=1 for a demo one), the originals, Clay
//      paused after a 402, the reserve (a pull never takes the workspace under
//      15% of the period's results: refused with the largest size allowed,
//      `largest`), the plan's blockers, and the version the page loaded (409
//      `changed`). The size is the results the pull may read (1 to 50,000):
//      every result Clay returns counts against the workspace's allowance,
//      the ones skipped as already held too. In one transaction it makes the
//      client's three pipeline tables (or brings their columns up to date),
//      the pull's delivery (a people pull's second one for the company rows it
//      builds from its people's jobs) and its clay_runs row; the enrichment
//      worker's Clay loop does the asking. A people pull's rows wait, held,
//      until the client is on people runs; each new person then goes through
//      the database check and the paid email finders. Manager and up: a live
//      pull spends Clay results. Audit line clay_search_run.

export const dynamic = "force-dynamic";

const fmt = (n: number) => n.toLocaleString("en-US");

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const tag = cleanTag(req.nextUrl.searchParams.get("tag"));
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const kind = req.nextUrl.searchParams.get("kind") ?? "companies";
  if (!isClayKind(kind)) return NextResponse.json({ error: "kind must be companies or people" }, { status: 400 });
  try {
    const out = await withTx((c) => clayPoll(c, tag, kind), { readOnly: true, timeoutMs: 8_000 });
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("clay/search/runs GET:", err);
    return NextResponse.json({ error: "Could not load the Clay pulls" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { tag?: unknown; kind?: unknown; mode?: unknown; size?: unknown; version?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const kind = body.kind === undefined ? "companies" : body.kind;
  if (!isClayKind(kind)) return NextResponse.json({ error: "kind must be companies or people" }, { status: 400 });
  const mode = body.mode === "live" || body.mode === "demo" ? body.mode : null;
  if (!mode) return NextResponse.json({ error: "mode must be live or demo" }, { status: 400 });
  const size = Number(body.size);
  if (!Number.isInteger(size) || size < 1 || size > CLAY_SIZE_MAX) {
    return NextResponse.json({ error: `size must be a whole number from 1 to ${fmt(CLAY_SIZE_MAX)}` }, { status: 400 });
  }
  if (typeof body.version !== "string" || !body.version) {
    return NextResponse.json({ error: "Load the Clay search first: a pull starts only for the plan the page showed (version)." }, { status: 400 });
  }
  const version = body.version;
  try {
    const out = await withTx(
      async (c) => {
        const started = await startClayPull(c, { tag, kind, mode, size, version, createdBy: auth.user.id, worker: () => clayWorker(c) });
        if ("error" in started) return started;
        const { rows } = await c.query(`SELECT ${CLAY_RUN_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by WHERE r.id = $1`, [
          started.run.id,
        ]);
        return { run: rows[0], queries: Array.isArray(started.run.queries) ? started.run.queries.length : 0 };
      },
      { timeoutMs: 20_000 }
    );
    if ("error" in out) {
      return NextResponse.json(
        { error: out.error, code: out.code, changed: "changed" in out && out.changed === true, ...("largest" in out ? { largest: out.largest } : {}) },
        { status: out.status }
      );
    }
    await logAudit({
      action: "clay_search_run",
      performedBy: auth.user.id,
      details: `${tag}: ${mode} ${CLAY_LABELS[kind]} pull of up to ${fmt(size)} results queued, ${fmt(out.queries)} ${out.queries === 1 ? "query" : "queries"} (run ${out.run.id})`,
    });
    return NextResponse.json({ run: out.run }, { status: 201 });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "RetiredV1Table" || name === "OriginalsMissing") {
      return NextResponse.json(
        { error: name === "OriginalsMissing" ? "The Clay originals are not loaded, so nothing was started." : (err as Error).message },
        { status: 409 }
      );
    }
    console.error("clay/search/runs POST:", err);
    return NextResponse.json({ error: "Could not start the Clay pull" }, { status: 500 });
  }
}
