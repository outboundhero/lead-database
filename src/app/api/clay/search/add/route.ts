import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { addView, clayWorker } from "@/lib/clay/server";
import { CLAY_ADD_SIZE_MAX, clayAddById, startClayAdd } from "../../../../../../scripts/lib/clay/start.mjs";
import { CLAY_LABELS } from "../../../../../../scripts/lib/clay/labels.mjs";

// POST /api/clay/search/add {id, size}: Add from the count (C10 step 5;
// migration 166's clay_runs purpose 'add'). A count read every match into our
// own list and wrote no row; an add writes the records still in that list
// (counted, no row yet) as rows in the client's Companies or People table,
// asking Clay nothing, so it uses no Clay search result. `size` "all" (or
// left out) is Add all, as many as are left in the count's list now (what
// the count lists later, by Keep counting or Continue, mostly waits for the next
// Add); a whole number is Add N (at most that many; the rest stays counted
// for the next Add). The worker's Clay loop does the writing
// (scripts/lib/clay/runs.mjs advanceAdd): 500 records a slice, each sorted
// again against the client's tables as they are now (one that reached them
// after the count is left out), written as a pull writes them (companies
// queued; people held, with the company row built free from their job), only
// while the table it writes (and for people the Companies table) has fewer
// than 2,000 rows still to work, and paused at the disk line. From then each
// row goes through the usual steps, which cost OpenAI and paid finder calls.
// Stop adding is a cancel (/api/clay/search/runs/cancel); switching the
// pipelines or the Clay searches off stops it too, the counts' own switch
// doesn't (as with a count going).
//
// The checks and the start are startClayAdd (scripts/lib/clay/start.mjs): the
// size (400), 166 (409 not_migrated), the count (404; still going: 409
// going), a count's switches (the pipelines its kind needs, the Clay
// searches, the counts' own switch and client list), one open add of the
// client and kind (409 add_active), the worker online with the pipeline and
// the Clay searches and its heartbeat listing clay_add (409 worker_add:
// refused until the worker that adds is deployed), the originals, the client,
// the disk line (409 disk_line, or disk_unknown when its size can't be read)
// and something left in the count's list (409 nothing_left). Each refusal is
// in plain words, with nothing written. Manager and up: adding starts the
// pipeline's paid steps. Audit line clay_search_add. Answers the add as the
// count card shows it (201).

export const dynamic = "force-dynamic";

const fmt = (n: number) => Number(n).toLocaleString("en-US");

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { id?: unknown; size?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!isUuid(body.id)) return NextResponse.json({ error: "id must be a Clay count id" }, { status: 400 });
  const id = body.id;
  const all = body.size === undefined || body.size === null || body.size === "all";
  if (!all && !(typeof body.size === "number" && Number.isInteger(body.size) && body.size >= 1 && body.size <= CLAY_ADD_SIZE_MAX)) {
    return NextResponse.json({ error: `size must be all or a whole number from 1 to ${fmt(CLAY_ADD_SIZE_MAX)}` }, { status: 400 });
  }
  const size = all ? null : (body.size as number);
  try {
    const out = await withTx(
      async (c) => {
        const started = await startClayAdd(c, { id, size, createdBy: auth.user.id, worker: () => clayWorker(c) });
        if ("error" in started) return started;
        const row = await clayAddById(c, started.run.id);
        if (!row) throw new Error("The add just queued could not be read back");
        return { add: addView(row, 0), left: started.left };
      },
      { timeoutMs: 20_000 }
    );
    if ("error" in out) return NextResponse.json({ error: out.error, code: out.code }, { status: out.status });
    const a = out.add;
    const what = a.all ? `all ${fmt(out.left)} left in its list` : `${fmt(a.size_requested)} of the ${fmt(out.left)} left in its list`;
    await logAudit({
      action: "clay_search_add",
      performedBy: auth.user.id,
      details: `${a.client_tag}: ${a.mode} ${CLAY_LABELS[a.kind]} add queued from count ${a.card.count_id}: ${what}, no Clay search result used (add ${a.id})`,
    });
    return NextResponse.json({ add: a }, { status: 201 });
  } catch (err) {
    console.error("clay/search/add POST:", err);
    return NextResponse.json({ error: "Could not start the Clay add" }, { status: 500 });
  }
}
