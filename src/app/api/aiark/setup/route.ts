import { NextRequest, NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { requireRole } from "@/lib/enrich/auth";
import { withTx } from "@/lib/enrich/db";
import { workerState } from "@/lib/enrich/queries";
import {
  cleanPeopleFilters,
  cleanTag,
  clayListsView,
  clientInfo,
  competitorsFor,
  competitorsListView,
  creditsLeft,
  DEPARTMENT_SUGGESTIONS,
  geo,
  INDUSTRY_SUGGESTIONS,
  modes,
  peopleOrDefaults,
  planView,
  readClayLists,
  runsFor,
  savedPeople,
  SENIORITY,
  TAG_RE,
  targetingOf,
} from "@/lib/aiark/server";
import type { AiArkSetup, PeopleFilters } from "@/lib/aiark/types";

// GET  /api/aiark/setup?tag=ABC — everything the AI Ark tab shows for a
//      client: its rules, the lists its people searches use in the one list
//      order (P3: saved, else its Clay people lists while it is on the "Clay
//      lists in AI Ark searches" switch, else the standard ones: the editor's
//      starting point), its Clay lists and the switch (clayLists), the
//      built-in competitors list its searches leave out (cleaning clients),
//      what AI Ark would be asked, its runs, the credits left and whether the
//      worker is up. Reading the balance is a free AI Ark call.
// POST /api/aiark/setup {tag, filters} — the plan for filters not saved yet.
//      No AI Ark call, nothing spent.
// Manager and up, like the rest of the AI Ark tab.

export const dynamic = "force-dynamic";

async function setupFor(c: PoolClient, tag: string | null, override: PeopleFilters | null) {
  const g = await geo(c);
  const w = await workerState(c);
  const base = {
    modes: modes(),
    worker: w ? { online: w.online, secondsAgo: w.seconds_ago } : null,
    suggestions: { departments: DEPARTMENT_SUGGESTIONS, industries: INDUSTRY_SUGGESTIONS, seniority: SENIORITY },
  };
  if (!tag) {
    const people = peopleOrDefaults(null, null);
    return {
      ...base, client: null, targeting: null, people, clayLists: null, competitors: null, plan: planView(null, people.value, g), runs: await runsFor(c, null),
    };
  }
  const client = await clientInfo(c, tag);
  const targeting = await targetingOf(c, tag);
  // The one list order (P3): its Clay people lists come after a save, and only while it is on the switch.
  const clay = await readClayLists(c, tag);
  const people = peopleOrDefaults(await savedPeople(c, tag), client?.client_type ?? null, clay.on ? clay.held.people : null);
  const competitors = await competitorsFor(c, client?.client_type ?? null);
  const p = planView(targeting, override ?? people.value, g, client?.client_type ?? null, competitors);
  return {
    ...base,
    client,
    targeting: targeting
      ? {
          updatedAt: targeting.updated_at,
          version: targeting.version,
          places: Array.isArray(targeting.include_locations) ? targeting.include_locations.length : 0,
          excludeTerms: Array.isArray(targeting.exclude_terms) ? targeting.exclude_terms.length : 0,
          commercialCleaning: Boolean(targeting.commercial_cleaning),
        }
      : null,
    people,
    clayLists: clayListsView(clay),
    competitors: competitorsListView(competitors),
    plan: p,
    runs: await runsFor(c, tag),
  };
}

export async function GET(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  const tag = cleanTag(req.nextUrl.searchParams.get("tag"));
  if (tag && !TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  try {
    const out = await withTx((c) => setupFor(c, tag || null, null), { readOnly: true, timeoutMs: 10_000 });
    const credits: AiArkSetup["credits"] = {};
    if (out.modes.demo.ready) credits.demo = await creditsLeft("demo");
    if (out.modes.live.ready) credits.live = await creditsLeft("live");
    return NextResponse.json({ ...out, credits }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("aiark/setup:", err);
    return NextResponse.json({ error: "Could not load the AI Ark tab" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireRole("manager");
  if ("error" in auth) return auth.error;
  let body: { tag?: unknown; filters?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body is not JSON" }, { status: 400 });
  }
  const tag = cleanTag(body.tag);
  if (!TAG_RE.test(tag)) return NextResponse.json({ error: "tag is not a client tag" }, { status: 400 });
  const { value, errors } = cleanPeopleFilters(body.filters);
  try {
    const out = await withTx((c) => setupFor(c, tag, value as PeopleFilters), { readOnly: true, timeoutMs: 10_000 });
    return NextResponse.json({ plan: out.plan, errors }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("aiark/setup POST:", err);
    return NextResponse.json({ error: "Could not work out the plan" }, { status: 500 });
  }
}
