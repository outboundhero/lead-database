import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { workerState } from "@/lib/enrich/queries";
import { logAudit } from "@/lib/api/log-audit";
import {
  cleanTag,
  COMPANY_RUN_FIELDS,
  COMPANY_SERIES_MAX,
  companyModes,
  companyRunsFor,
  countsFor,
  geo,
  pipelineView,
  readPipelineSettings,
  TAG_RE,
  workerView,
} from "@/lib/companies/server";
import type { RunMode } from "@/lib/aiark/types";
import type { PullSource } from "@/lib/linkedin/types";
import { startCompanyPull } from "../../../../../scripts/lib/aiark/start-company-pull.mjs";

// GET  /api/companies/runs?tag=ABC: a client's 10 newest company pulls, the
//      worker, the counts on its list and the settings' switch. The tab polls this.
// POST /api/companies/runs {tag, mode, size, matchCount, rulesVersion,
//      filtersVersion}: queues a pull. It uses the client's current rules and
//      its company filters in the one list order (P3: saved on the AI Ark tab,
//      else its company Clay lists while it is on the "Clay lists in AI Ark
//      searches" switch, else a cleaning client's standard ones; the pull keeps
//      where they came from in filters.defaults_from), never filters from the
//      request; the page sends the versions it showed, and a 409 with `changed`
//      answers any change since. In
//      one transaction it makes the client's Companies table on the Clay tab (or
//      brings its columns up to date), the pull's source and its
//      aiark_company_runs row; the enrichment worker does the buying.
//      Refused with a 409 while company pulls are switched off or the client is
//      not on their client list (company_pipeline.tags), while the worker is
//      offline or doesn't run the pipeline's Clay originals (pipeline_v2), while
//      the client has a pull going, while the Clay originals are not loaded, for
//      a client that still has a phase 1 (companies_v1) table (D24), without a
//      count, or when the rules or filters changed. The size is 1 to 100,000
//      (COMPANY_SERIES_MAX): a pull bigger than the settings' largest pull is
//      queued as part 1 of a chain of parts of that size (progress.series), and
//      the worker queues each next part when the one before has pulled its whole
//      size (scripts/lib/aiark/company-runs.mjs); refused with a 409 while the
//      worker running doesn't pull in parts (company_parts). Manager and up: a
//      live pull spends AI Ark credits.
//      source "linkedin" {..., source, linkedinVersion} (migration 128; "ai_ark"
//      when left out) queues the client's LinkedIn company pull instead: the
//      same refusals, and also while the LinkedIn searches are off or the client
//      is not on their list, with a worker that doesn't do LinkedIn searches
//      (linkedin_sources), and with `changed` when its LinkedIn search changed
//      since the page loaded it. One pull per client, of either source. The
//      pull keeps what it was asked in filters.linkedin.
//      The checks and the start are startCompanyPull (scripts/lib/aiark/
//      start-company-pull.mjs), which the enrichment worker calls too when a
//      client run starts a pull; this route keeps the session, the request's
//      shape, the modes this server can start, the count rule, the versions
//      the page sends, the answer and the audit line.

export const dynamic = "force-dynamic";

const fmt = (n: number) => n.toLocaleString("en-US");

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const tag = cleanTag(req.nextUrl.searchParams.get("tag"));
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  try {
    const out = await withTx(
      async (c) => ({
        runs: await companyRunsFor(c, tag),
        worker: workerView(await workerState(c)),
        counts: await countsFor(c, tag),
        pipeline: pipelineView((await readPipelineSettings(c)).value, tag),
      }),
      { readOnly: true, timeoutMs: 8_000 }
    );
    return NextResponse.json(out, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("companies/runs GET:", err);
    return NextResponse.json({ error: "Could not load the pulls" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: {
    tag?: unknown; mode?: unknown; size?: unknown; matchCount?: unknown; rulesVersion?: unknown; filtersVersion?: unknown; source?: unknown; linkedinVersion?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const mode = body.mode === "live" || body.mode === "demo" ? (body.mode as RunMode) : null;
  if (!mode) return NextResponse.json({ error: "mode must be live or demo" }, { status: 400 });
  const size = Number(body.size);
  if (!Number.isInteger(size) || size < 1 || size > COMPANY_SERIES_MAX) {
    return NextResponse.json({ error: `size must be a whole number from 1 to ${fmt(COMPANY_SERIES_MAX)}` }, { status: 400 });
  }
  const source: PullSource | null = body.source === undefined || body.source === null ? "ai_ark" : body.source === "ai_ark" || body.source === "linkedin" ? body.source : null;
  if (!source) return NextResponse.json({ error: "source must be ai_ark or linkedin" }, { status: 400 });
  const linkedinVersion = typeof body.linkedinVersion === "string" ? body.linkedinVersion : null;
  const ready = companyModes()[mode];
  if (!ready.ready) return NextResponse.json({ error: ready.why, needsKey: mode === "live" }, { status: 409 });
  const matchCount = typeof body.matchCount === "number" && Number.isSafeInteger(body.matchCount) && body.matchCount >= 0 ? body.matchCount : null;
  if (matchCount === null) {
    return NextResponse.json({ error: "Count the matches first: a pull starts only after a count for these rules and filters." }, { status: 409 });
  }
  const rulesVersion = typeof body.rulesVersion === "string" ? body.rulesVersion : null;
  const filtersVersion = typeof body.filtersVersion === "string" ? body.filtersVersion : null;

  try {
    const out = await withTx(
      async (c) => {
        const started = await startCompanyPull(c, {
          tag,
          mode,
          size,
          source,
          matchCount,
          versions: { rules: rulesVersion, filters: filtersVersion, linkedin: linkedinVersion },
          createdBy: auth.user.id,
          geo: () => geo(c),
          // The heartbeat as this app reads it everywhere else (workerState).
          worker: async () => {
            const w = await workerState(c);
            return w ? { online: w.online, capabilities: w.info?.capabilities } : null;
          },
        });
        if ("error" in started) return started;
        const { rows } = await c.query(
          `SELECT ${COMPANY_RUN_FIELDS} FROM aiark_company_runs r LEFT JOIN user_profiles up ON up.id = r.created_by WHERE r.id = $1`,
          [started.run.id]
        );
        return { run: rows[0], partSize: started.partSize };
      },
      { timeoutMs: 20_000 }
    );
    if ("error" in out) {
      return NextResponse.json({ error: out.error, changed: "changed" in out }, { status: out.status });
    }
    const inParts = size > out.partSize;
    await logAudit({
      action: "companies_run",
      performedBy: auth.user.id,
      details: inParts
        ? `${tag}: ${mode} ${source === "linkedin" ? "LinkedIn " : ""}pull of ${size} companies queued in parts of ${out.partSize}, about ${fmt(size / 10)} credits (run ${out.run.id}, part 1)`
        : `${tag}: ${mode} ${source === "linkedin" ? "LinkedIn " : ""}pull of ${size} companies queued (run ${out.run.id})`,
    });
    return NextResponse.json({ run: out.run }, { status: 201 });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "LinkedinPullRefused") return NextResponse.json({ error: (err as Error).message }, { status: 409 });
    if (name === "RetiredV1Table" || name === "OriginalsMissing") {
      return NextResponse.json(
        { error: name === "OriginalsMissing" ? "The Clay originals are not loaded, so nothing was started." : (err as Error).message },
        { status: 409 }
      );
    }
    console.error("companies/runs POST:", err);
    return NextResponse.json({ error: "Could not start the pull" }, { status: 500 });
  }
}
