import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { workerState } from "@/lib/enrich/queries";
import { logAudit } from "@/lib/api/log-audit";
import { cleanTag, TAG_RE } from "@/lib/aiark/server";
import { HISTORY_MAX, leadRunsState, notReady, runSummary, runsList } from "@/lib/client-runs/server";
import { CLIENT_RUN_TRIGGER_KEYS, type ClientRunSummary } from "@/lib/client-runs/types";
import { alreadyOpenWords } from "@/lib/client-runs/words";
import { createClientRun } from "../../../../scripts/lib/client-runs/advance.mjs";

// GET  /api/client-runs?client=TAG&limit=30&before=ISO&trigger=: the lead runs going
//      now (one per client at most), then the closed ones, newest first; every
//      client's, or one client's. limit (0 to 100, default 30) is the history's
//      page (0: the runs going now only); before is the `next` of the page
//      before; trigger (run_now, scheduled, onboarding or pull: a manager's
//      pull from the Clay tab) keeps the runs of that trigger only. Also
//      whether Run now can start now, in plain words (`state`: the switch, Run
//      now, the steps, A4's price per credit, the worker).
//      Without migration 156: { ready: false }.
// POST /api/client-runs {tag, mode}: Run now. mode "preview" plans every step
//      and starts nothing (the worker plans it at its next look, about once a
//      minute); "live" starts the client's steps in its order. One open run per
//      client: a click while one is open answers 409 with code already_open
//      and that run, so the page opens it (a pull from the Clay tab holds it
//      too, and is named as a pull). Refused with a 409 and the reason in
//      plain words, writing nothing (createClientRun,
//      scripts/lib/client-runs/advance.mjs): lead runs or Run now switched off,
//      no step on, the client left out of the new-lead batches or unable to
//      receive leads, the worker offline or without lead runs (client_runs),
//      and for a live run AI Ark's price per credit not set (a preview still
//      works). 404 not a client. Who clicked comes from the session, never the
//      body. Answers 201 {run, created: true}.
// Manager and up, like every Companies, Clay and AI Ark tab route: a live run
// spends AI Ark credits (A4's money: no new cap).

export const dynamic = "force-dynamic";

/** The run the client has open already (a lead run, its preview, or a pull from the Clay tab), in words. */
function alreadyOpen(run: ClientRunSummary): string {
  return alreadyOpenWords(run).error;
}

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const sp = req.nextUrl.searchParams;
  const raw = sp.get("client");
  const tag = raw === null || raw.trim() === "" ? null : cleanTag(raw);
  if (tag !== null && !TAG_RE.test(tag)) return NextResponse.json({ error: "client is not a client tag" }, { status: 400 });
  const limitRaw = sp.get("limit");
  const limit = limitRaw === null || limitRaw === "" ? 30 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 0 || limit > HISTORY_MAX) {
    return NextResponse.json({ error: `limit must be a whole number from 0 to ${HISTORY_MAX}` }, { status: 400 });
  }
  const before = sp.get("before") || null;
  if (before !== null && !Number.isFinite(Date.parse(before))) return NextResponse.json({ error: "before must be a time" }, { status: 400 });
  const trigger = sp.get("trigger") || null;
  if (trigger !== null && !(CLIENT_RUN_TRIGGER_KEYS as string[]).includes(trigger)) {
    return NextResponse.json({ error: `trigger must be one of ${CLIENT_RUN_TRIGGER_KEYS.join(", ")}` }, { status: 400 });
  }
  try {
    const out = await withTx(
      async (c) => ({ state: await leadRunsState(c), ...(await runsList(c, { tag, limit, before, trigger })) }),
      { readOnly: true, timeoutMs: 8_000 }
    );
    return NextResponse.json({ ready: true, ...out }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) {
      return NextResponse.json({ ready: false, state: null, open: [], history: [], next: null }, { headers: { "Cache-Control": "no-store" } });
    }
    console.error("client-runs GET:", err);
    return NextResponse.json({ error: "Could not load the lead runs" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { tag?: unknown; mode?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Body must be an object" }, { status: 400 });
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const mode = body.mode === "preview" || body.mode === "live" ? body.mode : null;
  if (!mode) return NextResponse.json({ error: "mode must be preview or live" }, { status: 400 });

  try {
    const out = await withTx(
      async (c) => {
        const made = await createClientRun(c, {
          tag,
          mode,
          trigger: "run_now",
          requestedBy: auth.user.id,
          // The heartbeat as this app reads it everywhere else (workerState).
          worker: async () => {
            const w = await workerState(c);
            return w ? { online: w.online, capabilities: w.info?.capabilities } : null;
          },
        });
        if ("error" in made) return made;
        const run = await runSummary(c, String(made.run.id));
        if (!run) throw new Error("the run just made could not be read back");
        return { run, created: made.created };
      },
      { timeoutMs: 15_000 }
    );
    if ("error" in out) return NextResponse.json({ error: out.error, code: out.code }, { status: out.status });
    if (!out.created) return NextResponse.json({ error: alreadyOpen(out.run), code: "already_open", run: out.run }, { status: 409 });
    await logAudit({
      action: "client_run",
      performedBy: auth.user.id,
      details: `${tag}: ${mode === "preview" ? "preview of a lead run" : "live lead run"} queued with Run now (run ${out.run.id})`,
    });
    return NextResponse.json({ run: out.run, created: true }, { status: 201 });
  } catch (err) {
    if (notReady(err)) {
      return NextResponse.json({ error: "Lead runs are not set up in this database yet (migration 156), so nothing was started." }, { status: 409 });
    }
    console.error("client-runs POST:", err);
    return NextResponse.json({ error: "Could not start the lead run" }, { status: 500 });
  }
}
