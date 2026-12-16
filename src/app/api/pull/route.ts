import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { logAudit } from "@/lib/api/log-audit";
import { cleanTag, creditsLeft, modes, TAG_RE } from "@/lib/aiark/server";
import { notReady, runSummary } from "@/lib/client-runs/server";
import { mapsConnection } from "@/lib/pull/maps";
import { pullPlanView, pullWorker, withCredits } from "@/lib/pull/server";
import type { PullEngineMode, PullStartAnswer } from "@/lib/pull/types";
import { createClientRun } from "../../../../scripts/lib/client-runs/advance.mjs";
import { pullSizeOk } from "../../../../scripts/lib/client-runs/pull.mjs";
import { CLIENT_RUNS_RANGES } from "../../../../scripts/lib/client-runs/settings.mjs";

// The one pull (C2 stage 8): one click on the Clay tab's Pull card makes one
// client run with the trigger 'pull' (migration 161), worked by the lead-run
// engine: AI Ark's company search and Clay's Find Companies side by side,
// then Clay's run 1 (people in the client's places), then run 2 (people at
// its companies with no good lead yet) once run 1 has ended and the new
// companies have had their first pass (at most first_pass_hours, 6). One size
// N (Clay results plus AI Ark companies, 1 to 50,000) split 20/20/30/30 by
// client_runs.pull.split, the rest on the largest Clay share; Clay results a
// Clay stage leaves unused pass on to the next. None of A4's money rules
// (scripts/lib/client-runs/advance.mjs createClientRun, pull.mjs planPull).
//
// GET  /api/pull?tag=TAG&size=N&mode=live|demo: the plan for one click, read
//      only (15 s): each stage's share, size and whether it would run, wait or
//      be skipped and why (the client's switches, the worker, the engines'
//      plans, Clay's pause and the room above its 15% reserve), the versions to
//      send back, Clay's allowance in the pull's mode, AI Ark's brake and its
//      credits left (a free read, after the transaction, as the AI Ark tab
//      reads them), the client's receive block, why the button can't start
//      now, the client's open run (and an open pull's stages as they stand,
//      with its good emails so far), the Maps pull's state (read here only:
//      GET /api/pull/maps asks the scraper app) and the seam for C10's S7
//      counts. size defaults to the setting's (500), mode to live.
// POST /api/pull {tag, size, mode, versions, receive_block}: the click.
//      createClientRun(trigger 'pull'): mode is the engines' mode (live or
//      demo, kept on the run), versions the plan's versions the page showed
//      (409 changed when one moved), receive_block the client's receive block
//      as the page showed it (null when none): a client that can't receive
//      leads for a reason other than churn is refused with 409 receive_block
//      until the click names the block as it is now (a churned or churning
//      client is refused outright). Who clicked comes from the session. 201
//      {run, created: true}; a second click while the client has a run open
//      (a pull or a lead run) answers 409 already_open with that run; every
//      other refusal in plain words with its code, nothing written. Audit
//      line: "TAG: pull of up to N queued (run ...)".
// Manager and up, like every pull: a live pull spends Clay search results and
// AI Ark credits. POST /api/companies/count (AI Ark's Count matches) stays as
// it is: the Clay counts in this section come later (C10's S7).

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const fmt = (n: number) => n.toLocaleString("en-US");
const isMode = (v: unknown): v is PullEngineMode => v === "live" || v === "demo";

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const sp = req.nextUrl.searchParams;
  const tag = cleanTag(sp.get("tag"));
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const rawSize = sp.get("size");
  const size = rawSize === null || rawSize === "" ? null : Number(rawSize);
  if (size !== null && !pullSizeOk(size)) {
    return NextResponse.json(
      { error: `size must be a whole number from ${fmt(CLIENT_RUNS_RANGES.pull_size.min)} to ${fmt(CLIENT_RUNS_RANGES.pull_size.max)}` },
      { status: 400 }
    );
  }
  const mode = sp.get("mode") ?? "live";
  if (!isMode(mode)) return NextResponse.json({ error: "mode must be live or demo" }, { status: 400 });
  try {
    const out = await withTx((c) => pullPlanView(c, { tag, size, mode, maps: mapsConnection() }), { readOnly: true, timeoutMs: 15_000 });
    // AI Ark's balance for the pull's mode, read free after the transaction (only when its stage would run).
    const stage = out.plan?.stages.aiark_companies;
    if (out.aiark && stage && stage.will !== "skip") {
      const m = modes();
      out.aiark = withCredits(out.aiark, m[mode].ready ? await creditsLeft(mode) : { credits: null, error: m[mode].why }, stage.size);
    }
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (notReady(err)) {
      return NextResponse.json({ ready: false, tag, error: "Pulls are not set up in this database yet (migrations 156 and 161)." }, { headers: { "Cache-Control": "no-store" } });
    }
    console.error("pull GET:", err);
    return NextResponse.json({ error: "Could not load the pull" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { tag?: unknown; size?: unknown; mode?: unknown; versions?: unknown; receive_block?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Body must be an object" }, { status: 400 });
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  if (!isMode(body.mode)) return NextResponse.json({ error: "mode must be live or demo (the engines' mode)" }, { status: 400 });
  const mode = body.mode;
  if (body.receive_block !== undefined && body.receive_block !== null && typeof body.receive_block !== "string") {
    return NextResponse.json({ error: "receive_block must be the block the page showed, or null" }, { status: 400 });
  }
  const blockSeen = typeof body.receive_block === "string" ? body.receive_block : null;
  try {
    const out = await withTx(
      async (c) => {
        const made = await createClientRun(c, {
          tag,
          trigger: "pull",
          // Checked by the click itself, with its words (a whole number from 1 to 50,000; the plan's stages).
          size: body.size as number,
          engineMode: mode,
          versions: (body.versions ?? null) as Record<string, string | null> | null,
          requestedBy: auth.user.id,
          blockSeen,
          // The heartbeat as this app reads it everywhere else, in the pull's shape (its Clay and AI Ark parts).
          worker: () => pullWorker(c),
        });
        if ("error" in made) return made;
        const run = await runSummary(c, String(made.run.id));
        if (!run) throw new Error("the run just made could not be read back");
        return { run, created: made.created };
      },
      { timeoutMs: 20_000 }
    );
    if ("error" in out) {
      const e = out as { status: number; error: string; code: string; changed?: boolean; block?: string };
      const answer: PullStartAnswer = { error: e.error, code: e.code, ...(e.changed ? { changed: true } : {}), ...(e.block ? { block: e.block } : {}) };
      return NextResponse.json(answer, { status: e.status });
    }
    if (!out.created) {
      const answer: PullStartAnswer = {
        error:
          out.run.trigger === "pull"
            ? `A pull of ${tag}'s is already going, so nothing new was started: one at a time.`
            : `${tag} already has a lead run going, so no pull was started: one run per client at a time.`,
        code: "already_open",
        run: out.run,
      };
      return NextResponse.json(answer, { status: 409 });
    }
    await logAudit({
      action: "pull",
      performedBy: auth.user.id,
      details: `${tag}: pull of up to ${fmt(Number(body.size))} queued${mode === "demo" ? " on the stand-ins (demo)" : ""} (run ${out.run.id})`,
    });
    const answer: PullStartAnswer = { run: out.run, created: true };
    return NextResponse.json(answer, { status: 201 });
  } catch (err) {
    if (notReady(err)) {
      return NextResponse.json({ error: "Pulls are not set up in this database yet (migrations 156 and 161), so nothing was started." }, { status: 409 });
    }
    const name = err instanceof Error ? err.name : "";
    if (name === "RetiredV1Table" || name === "OriginalsMissing") {
      return NextResponse.json({ error: name === "OriginalsMissing" ? "The Clay originals are not loaded, so nothing was started." : (err as Error).message }, { status: 409 });
    }
    console.error("pull POST:", err);
    return NextResponse.json({ error: "Could not start the pull" }, { status: 500 });
  }
}
