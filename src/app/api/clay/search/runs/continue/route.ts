import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { isUuid, withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { clayWorker, countViewFull } from "@/lib/clay/server";
import { CLAY_RUN_FIELDS, clayCountById, continueClayRun } from "../../../../../../../scripts/lib/clay/start.mjs";
import { clayPurposeOf } from "../../../../../../../scripts/lib/clay/count.mjs";
import { CLAY_LABELS } from "../../../../../../../scripts/lib/clay/labels.mjs";

// POST /api/clay/search/runs/continue {id, keep}: puts a Clay count or pull
// that stopped back in the queue (C10 step 4; continueClayRun,
// scripts/lib/clay/start.mjs): the same row reads on from where it stopped,
// its counters, records and progress kept (its stop words, error and tries
// cleared). On the count card: "Keep counting" ({keep: true}, only for a count
// waiting at its check-in: its size raised to the ceiling as set now, so it
// reads on with no second question) and "Continue counting" (a count stopped
// by a person, at its ceiling once the ceiling was raised, cancelled, failed,
// at the reserve, on lost answers, or after Clay dropped its search: that
// search is made again, so its results count again). A pull reads on to its
// size the same way.
//
// Refused in plain words (409), with nothing changed: an add; one still
// going, or still finishing the page it was on (a worker holds it); run 2
// (its next pull carries each company on); a lead run's pull; one whose every
// search was read to its end; one at its size or ceiling; then a Start's
// checks for what is left (the switches, and for a count the counts' own
// switch and client list; one open pull or count of the client and kind; the
// worker, and its heartbeat listing clay_count, so no older worker ever reads
// a row put back; Clay's pause and some room above the reserve; for a count
// the disk line). 404 for one that isn't there. Manager and up: it spends
// Clay search results. Audit line clay_search_continue. Answers the count as
// the card shows it, or the pull as the pulls list does.

export const dynamic = "force-dynamic";

const fmt = (n: number) => Number(n).toLocaleString("en-US");

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { id?: unknown; keep?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!isUuid(body.id)) return NextResponse.json({ error: "id must be a Clay count or pull id" }, { status: 400 });
  if (body.keep !== undefined && typeof body.keep !== "boolean") return NextResponse.json({ error: "keep must be true or false" }, { status: 400 });
  const id = body.id;
  const keep = body.keep === true;
  try {
    const out = await withTx(
      async (c) => {
        const went = await continueClayRun(c, { id, keep, worker: () => clayWorker(c) });
        if ("error" in went) return went;
        const purpose = clayPurposeOf(went.run);
        const used = Number(went.run.fetched) + Number(went.run.lost_results);
        const base = { purpose, tag: String(went.run.client_tag), kind: went.run.kind as "companies" | "people", size: Number(went.run.size_requested), used };
        if (purpose === "count") {
          const row = await clayCountById(c, id);
          if (!row) throw new Error("The count just put back could not be read back");
          return { ...base, count: await countViewFull(c, row), run: null };
        }
        const { rows } = await c.query(`SELECT ${CLAY_RUN_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by WHERE r.id = $1`, [id]);
        return { ...base, count: null, run: rows[0] ?? null };
      },
      { timeoutMs: 20_000 }
    );
    if ("error" in out) return NextResponse.json({ error: out.error, code: out.code }, { status: out.status });
    const noun = out.purpose === "count" ? "count" : "pull";
    await logAudit({
      action: "clay_search_continue",
      performedBy: auth.user.id,
      details: `${out.tag}: ${CLAY_LABELS[out.kind]} ${noun} ${id} ${keep ? "kept counting" : "continued"} from ${fmt(out.used)} of Clay's search results used, reading on to at most ${fmt(out.size)}`,
    });
    return NextResponse.json(out.count ? { count: out.count } : { run: out.run });
  } catch (err) {
    console.error("clay/search/runs/continue POST:", err);
    return NextResponse.json({ error: "Could not continue the Clay count or pull" }, { status: 500 });
  }
}
