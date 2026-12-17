import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { clayWorker, countViewFull, isClayKind } from "@/lib/clay/server";
import { clayCountById, startClayCount } from "../../../../../../scripts/lib/clay/start.mjs";
import { CLAY_LABELS } from "../../../../../../scripts/lib/clay/labels.mjs";

// POST /api/clay/search/count {tag, kind, mode, version}: queues a Clay count
// (C10 step 4; migration 166's clay_runs purpose 'count'): "Find Companies
// from LinkedIn (Clay)" (kind companies) or "Find People from LinkedIn (Clay)"
// in the client's places (kind people; run 2's companies are counted from our
// own tables, free, so who must be places). A count reads every match of
// today's plan of searches into our own list (clay_records and
// clay_client_records, outcome counted) and writes no row, cell or delivery,
// so no enrichment, finder call or disk growth starts; adding what was
// counted is step 5's. Each result Clay returns is one of the workspace's
// search results, as a pull's are. The worker's Clay loop does the reading:
// once a count has used its check-in (clay_search.count.check_in, 25,000) it
// stops at the end of the search it is on (at most 50,000 inside one search)
// to ask Keep counting (to the ceiling, 200,000) or Stop here
// (/api/clay/search/runs/continue {keep}, /api/clay/search/count/stop).
//
// The checks and the start are startClayCount (scripts/lib/clay/start.mjs):
// a pull's Start in a count's words (the switches; one open pull or count of
// the client and kind; the worker online, with the Clay searches and the key,
// or CLAY_DEMO=1 for a demo count; the originals; the client; Clay not
// paused; its check-in within the room above the reserve; the plan's
// blockers; the version the page loaded, 409 `changed`), and its own: the
// counts' own switch and client list (clay_search.count.enabled and .tags,
// shipped off with no client: 409 count_off or count_not_listed), migration
// 166 (409 not_migrated), the worker's heartbeat listing clay_count (409
// worker_count: refused until the worker that counts is deployed), and the
// disk line (the database and its WAL under clay_search.count.disk_line_gib:
// 409 disk_line, or disk_unknown when its size can't be read). Each refusal
// is in plain words, with nothing written. Manager and up: a live count
// spends Clay search results. Audit line clay_search_count. Answers the
// count as the count card shows it (201).

export const dynamic = "force-dynamic";

const fmt = (n: number) => n.toLocaleString("en-US");

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { tag?: unknown; kind?: unknown; mode?: unknown; version?: unknown; who?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const kind = body.kind === undefined ? "companies" : body.kind;
  if (!isClayKind(kind)) return NextResponse.json({ error: "kind must be companies or people" }, { status: 400 });
  const who = body.who === undefined || body.who === null ? "places" : body.who;
  if (typeof who !== "string") return NextResponse.json({ error: "who must be places" }, { status: 400 });
  const mode = body.mode === "live" || body.mode === "demo" ? body.mode : null;
  if (!mode) return NextResponse.json({ error: "mode must be live or demo" }, { status: 400 });
  if (typeof body.version !== "string" || !body.version) {
    return NextResponse.json({ error: "Load the Clay search first: a count starts only for the plan the page showed (version)." }, { status: 400 });
  }
  const version = body.version;
  try {
    const out = await withTx(
      async (c) => {
        const started = await startClayCount(c, { tag, kind, mode, version, who, createdBy: auth.user.id, worker: () => clayWorker(c) });
        if ("error" in started) return started;
        const row = await clayCountById(c, started.run.id);
        if (!row) throw new Error("The count just queued could not be read back");
        return { count: await countViewFull(c, row), queries: Array.isArray(started.run.queries) ? started.run.queries.length : 0 };
      },
      { timeoutMs: 20_000 }
    );
    if ("error" in out) {
      return NextResponse.json(
        { error: out.error, code: out.code, changed: "changed" in out && out.changed === true, ...("largest" in out ? { largest: out.largest } : {}) },
        { status: out.status }
      );
    }
    const card = out.count.card;
    await logAudit({
      action: "clay_search_count",
      performedBy: auth.user.id,
      details:
        `${tag}: ${mode} ${CLAY_LABELS[kind]} count queued: it reads up to ${fmt(card.check_in)} of Clay's search results before it asks to go on ` +
        `(at most ${fmt(card.ceiling)}), ${fmt(out.queries)} ${out.queries === 1 ? "search" : "searches"}, no row written (count ${out.count.id})`,
    });
    return NextResponse.json({ count: out.count }, { status: 201 });
  } catch (err) {
    console.error("clay/search/count POST:", err);
    return NextResponse.json({ error: "Could not start the Clay count" }, { status: 500 });
  }
}
