import type { PoolClient } from "pg";
import { workerState } from "@/lib/enrich/queries";
import { hasPermission, type UserRole } from "@/types/auth";
import type {
  ClayAddCard, ClayAddSetup, ClayAddView, ClayAtCompaniesView, ClayCountCard, ClayCountSetup, ClayCountView, ClayKind, ClayModeView, ClayPeoplePlanView,
  ClayPlanView, ClayQueryView, ClayQuotaView, ClayRunView, ClaySearchSetup,
} from "@/lib/clay/types";
import { placeText } from "../../../scripts/lib/aiark/linkedin-settings.mjs";
import { geoFor } from "../../../scripts/lib/enrich/client-checks.mjs";
import { settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";
import { COUNT_SEARCH_MAX, countCardOf } from "../../../scripts/lib/clay/count.mjs";
import { addCardOf } from "../../../scripts/lib/clay/add.mjs";
import {
  addDiskRefusal, atCompaniesLeftOut, atCompaniesWorkerRefusal, claySwitchRefusal, countDiskRefusal, countSwitchRefusal, countWorkerRefusal,
} from "../../../scripts/lib/clay/refusals.mjs";
import {
  addModeRefusal, atCompaniesFirst, atCompaniesPlan, CLAY_ADD_SOME, CLAY_KINDS_BUILT, CLAY_SIZE_MAX, CLAY_SIZE_PRESETS, clayAddsFor, clayAddWorked,
  clayCountCompanies, clayCountExamples, clayCountLeft, clayCountsFor, clayPlan, clayQuotaView, clayRunsFor, clayTableOf, clayWorkerView,
  COUNT_LEFT_TIMEOUT_MS, databaseSize, hasPurposeColumn, modeRefusal, workspaceFor, type AtCompaniesPlan, type WorkerNow,
} from "../../../scripts/lib/clay/start.mjs";

// The Clay tab's Clay searches panel, server side (migration 158): what its
// routes read, in one place. Nothing here holds or reads a Clay key: the
// worker does every Clay call, and its heartbeat says what it holds (never the
// key). Plain reads, run inside the routes' read-only transactions. For Find
// People it also reads run 2 ("Find People from LinkedIn (Clay): at its
// companies", the sheet's who "companies"): its version, the client's
// companies counted by why each is left out (with the words for each reason),
// what a pull of the offered size would ask and the most one pull could ask
// at any size, the state guard, its sample query and why it can't start. Each
// pull listed carries run 2's own counts (start.mjs CLAY_RUN_FIELDS' at). The
// count card (C10 step 4, migration 166): why a count can't start now (the
// switches and the counts' own, the worker and clay_count, the disk line) and
// the newest count of the kind (count.mjs countCardOf's numbers), with a few
// of the records it counted and, for people, the companies they work at, read
// free from its own list once it has stopped; the pulls list holds pulls only.
// Add from the count (C10 step 5): why an add can't start (the worker and
// clay_add), what is left in the newest count's list (what Add all takes,
// read within its own time limit) and the newest add of the kind, with its
// rows through their first steps.

export const isClayKind = (v: unknown): v is ClayKind => v === "companies" || v === "people";

/** The worker's heartbeat as the Clay checks read it (start.mjs clayWorkerNow's shape). */
export async function clayWorker(c: PoolClient): Promise<WorkerNow | null> {
  const w = await workerState(c);
  return w ? { online: w.online, capabilities: w.info?.capabilities, clay: (w.info?.clay as WorkerNow["clay"]) ?? null } : null;
}

async function readSettings(c: PoolClient) {
  const { rows } = await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM enrich_settings`);
  return settingsFrom(rows);
}

/** The allowance of the workspace each mode uses: live (the key's, once the worker read it) and demo. */
export async function quotaViews(c: PoolClient, view: ReturnType<typeof clayWorkerView>, pct: number) {
  const live = workspaceFor("live", view);
  const out: { live: ClayQuotaView | null; demo: ClayQuotaView | null } = { live: null, demo: null };
  out.live = live ? ((await clayQuotaView(c, { workspaceId: live, demo: false, pct })) as ClayQuotaView) : null;
  out.demo = view.demo ? ((await clayQuotaView(c, { workspaceId: workspaceFor("demo", view), demo: true, pct })) as ClayQuotaView) : null;
  return out;
}

const modeView = (mode: "live" | "demo", view: ReturnType<typeof clayWorkerView>): ClayModeView => {
  const r = modeRefusal(mode, view);
  return { ready: !r, why: r ? r.error.replace(/, so nothing was started\./, ".") : null };
};

/** The client's newest pulls of a kind, as the panel lists them. */
export async function clayRuns(c: PoolClient, tag: string, kind: ClayKind): Promise<ClayRunView[]> {
  return (await clayRunsFor(c, { tag, kind })) as ClayRunView[];
}

/** A Start's refusal in the words shown before anything is asked: nothing was started, so that part goes. */
const beforeStart = (s: string) => s.replace(/, so nothing was started(?=[.:])/g, "");

/** A count's refusal in the words shown before anything is asked (C10 step 4): nothing was counted, so that part goes. */
export const beforeCount = (s: string) =>
  s
    .replace(/, so nothing was counted(?=[.:])/g, "")
    .replace(/ Nothing was counted\.$/, "")
    .replace(/^Not counted: (.)/, (_m, c: string) => c.toUpperCase());

/** A GiB, in bytes. */
const GIB = 1024 ** 3;

/** A count as the poll lists it (start.mjs CLAY_COUNT_FIELDS' row): its fields, and count.mjs countCardOf's numbers. */
export function countView(row: Record<string, unknown>): ClayCountView {
  const p = (row.progress && typeof row.progress === "object" ? row.progress : {}) as Record<string, unknown>;
  const byQuery = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, never>) : null);
  return {
    id: String(row.id),
    client_tag: String(row.client_tag),
    kind: row.kind === "people" ? "people" : "companies",
    mode: row.mode === "demo" ? "demo" : "live",
    status: row.status as ClayCountView["status"],
    size_requested: Number(row.size_requested),
    attempts: Number(row.attempts ?? 0),
    next_try_at: String(row.next_try_at instanceof Date ? row.next_try_at.toISOString() : row.next_try_at),
    stop_reason: (row.stop_reason as string | null) ?? null,
    last_error: (row.last_error as string | null) ?? null,
    created_at: String(row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at),
    started_at: row.started_at instanceof Date ? row.started_at.toISOString() : ((row.started_at as string | null) ?? null),
    finished_at: row.finished_at instanceof Date ? row.finished_at.toISOString() : ((row.finished_at as string | null) ?? null),
    queries: Number(row.queries ?? 0),
    query_at: Number(row.query_at ?? 0),
    waiting: (byQuery(p.waiting) as ClayCountView["waiting"]) ?? null,
    read: byQuery(p.read),
    ended: byQuery(p.ended),
    query_roles: Array.isArray(row.query_roles) ? (row.query_roles as ClayCountView["query_roles"]) : null,
    created_by_name: (row.created_by_name as string | null) ?? null,
    card: countCardOf(row) as ClayCountCard,
    examples: null,
    companies: null,
  };
}

const isOpenCount = (v: Pick<ClayCountView, "status">) => v.status === "queued" || v.status === "running";

/**
 * A count with what is read free from its own list once it has stopped: a few of the records it counted, and for
 * people the companies they work at (null when not counted in time). While it goes, only its numbers.
 */
export async function countViewFull(c: PoolClient, row: Record<string, unknown>): Promise<ClayCountView> {
  const v = countView(row);
  if (isOpenCount(v)) return v;
  const demo = v.mode === "demo";
  v.examples = await clayCountExamples(c, { id: v.id, tag: v.client_tag, kind: v.kind, demo });
  if (v.kind === "people") v.companies = await clayCountCompanies(c, { id: v.id, tag: v.client_tag, demo });
  return v;
}

/** The newest count of a kind as the poll lists it (its numbers only), or null. */
export async function latestCount(c: PoolClient, tag: string, kind: ClayKind): Promise<ClayCountView | null> {
  const [row] = await clayCountsFor(c, { tag, kind, limit: 1 });
  return row ? countView(row) : null;
}

/** An add's refusal in the words shown before anything is asked (C10 step 5): nothing was added, so that part goes. */
export const beforeAdd = (s: string) => s.replace(/, so nothing was added(?=[.:])/g, "").replace(/^Not added: (.)/, (_m, c: string) => c.toUpperCase());

/** An add as the count card lists it (start.mjs CLAY_ADD_FIELDS' row): its fields, and add.mjs addCardOf's numbers. */
export function addView(row: Record<string, unknown>, worked: number | null = null): ClayAddView {
  const p = (row.progress && typeof row.progress === "object" ? row.progress : {}) as Record<string, unknown>;
  const a = (row.add && typeof row.add === "object" ? row.add : {}) as Record<string, unknown>;
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : ((v as string | null) ?? null));
  const waiting = p.waiting && typeof p.waiting === "object" && !Array.isArray(p.waiting) ? (p.waiting as ClayAddView["waiting"]) : null;
  return {
    id: String(row.id),
    client_tag: String(row.client_tag),
    kind: row.kind === "people" ? "people" : "companies",
    mode: row.mode === "demo" ? "demo" : "live",
    status: row.status as ClayAddView["status"],
    size_requested: Number(row.size_requested),
    attempts: Number(row.attempts ?? 0),
    next_try_at: String(iso(row.next_try_at)),
    stop_reason: (row.stop_reason as string | null) ?? null,
    last_error: (row.last_error as string | null) ?? null,
    created_at: String(iso(row.created_at)),
    started_at: iso(row.started_at),
    finished_at: iso(row.finished_at),
    all: a.all === true,
    left: Math.max(0, Math.floor(Number(a.left) || 0)),
    waiting: row.status === "queued" || row.status === "running" ? waiting : null,
    worked,
    created_by_name: (row.created_by_name as string | null) ?? null,
    card: addCardOf({ ...row, filters: { add: a } }) as ClayAddCard,
  };
}

/** An add with its rows through their first steps (its delivery's rows done, waiting or error). */
export async function addViewFull(c: PoolClient, row: Record<string, unknown>): Promise<ClayAddView> {
  return addView(row, await clayAddWorked(c, (row.source_id as string | null) ?? null));
}

/** The newest add of a kind as the poll lists it, with its rows through their first steps, or null. */
export async function latestAdd(c: PoolClient, tag: string, kind: ClayKind): Promise<ClayAddView | null> {
  const [row] = await clayAddsFor(c, { tag, kind, limit: 1 });
  return row ? addViewFull(c, row) : null;
}

/**
 * Add from the count on the count card (C10 step 5): why an add can't start before a click (the worker and clay_add;
 * the card adds the switches from the count's), the disk line in an add's words (from the size the count's setup read:
 * none while the switches keep counts off), what is left in the newest count's list once it has stopped (what Add all
 * takes now; read within its own time limit, null when not read in time) and the newest add.
 */
async function addSetup(
  c: PoolClient,
  { tag, kind, view, count, size, line }: {
    tag: string; kind: ClayKind; view: ReturnType<typeof clayWorkerView>; count: ClayCountView | null;
    size: { bytes: number | null; walBytes?: number | null } | null; line: number;
  }
): Promise<ClayAddSetup> {
  const r = addModeRefusal(view);
  const full = size ? addDiskRefusal(size, line) : null;
  const left =
    count && !isOpenCount(count)
      ? await clayCountLeft(c, { id: count.id, tag, kind, demo: count.mode === "demo", timeoutMs: COUNT_LEFT_TIMEOUT_MS })
      : null;
  return { why: r ? beforeAdd(r.error) : null, disk: full ? beforeAdd(full.error) : null, left, latest: await latestAdd(c, tag, kind), some: CLAY_ADD_SOME };
}

/**
 * The count card's setup (C10 step 4): the count settings now, why a count can't start before a click (the switches
 * and the counts' own, each mode's worker with clay_count, the disk line; the rest, from the plan, the pause, a pull or
 * count going and the reserve, the card works out as the pull's), and the newest count with its examples. The
 * database's size is read only for a client the switches allow a count for, so while counts are off (as they ship)
 * opening a Find sheet reads nothing new but the count table.
 */
async function countSetup(
  c: PoolClient,
  { tag, kind, settings, view }: { tag: string; kind: ClayKind; settings: ReturnType<typeof settingsFrom>; view: ReturnType<typeof clayWorkerView> }
): Promise<ClayCountSetup> {
  const n = settings.clay_search.count;
  const migrated = await hasPurposeColumn(c);
  const sw = claySwitchRefusal(settings, tag, kind, "counted") ?? countSwitchRefusal(settings, tag, "counted");
  const modeOf = (mode: "live" | "demo"): ClayModeView => {
    const r = modeRefusal(mode, view, "count") ?? countWorkerRefusal(view.count);
    return { ready: !r, why: r ? beforeCount(r.error) : null };
  };
  const size = sw ? null : await databaseSize(c);
  const full = size ? countDiskRefusal(size, n.disk_line_gib) : null;
  const [row] = migrated ? await clayCountsFor(c, { tag, kind, limit: 1 }) : [];
  const latest = row ? await countViewFull(c, row) : null;
  return {
    migrated,
    numbers: { check_in: n.check_in, ceiling: n.ceiling, page_size: n.page_size, search_max: COUNT_SEARCH_MAX },
    blocked: sw ? { code: sw.code, error: beforeCount(sw.error) } : null,
    modes: { live: modeOf("live"), demo: modeOf("demo") },
    disk: { gib: size && size.bytes !== null ? (size.bytes + (size.walBytes ?? 0)) / GIB : null, line: n.disk_line_gib, why: full ? beforeCount(full.error) : null },
    latest,
    add: migrated
      ? await addSetup(c, { tag, kind, view, count: latest, size, line: n.disk_line_gib })
      : { why: null, disk: null, left: null, latest: null, some: CLAY_ADD_SOME },
  };
}

/**
 * Run 2's plan as the Find People sheet shows it (at the offered size, with the sample query's held addresses), and
 * the most companies one pull could ask now at any size (atCompaniesFirst at the largest size, pure: the sheet's
 * estimate for the size typed is the smaller of the two).
 */
function atCompaniesView(a: AtCompaniesPlan, worker: ReturnType<typeof clayWorkerView>): ClayAtCompaniesView {
  const w = atCompaniesWorkerRefusal(worker.atCompanies);
  const first = a.queries[0] ?? null;
  const askedMost = a.refusal || !a.companies.length ? 0 : atCompaniesFirst({ parts: a.parts, companies: a.companies, size: CLAY_SIZE_MAX }).asked.length;
  return {
    label: CLAY_LABELS.peopleAtCompanies,
    version: a.version,
    counts: a.counts,
    leftOut: a.counts ? atCompaniesLeftOut(a.counts, { recheckDays: a.recheckDays }) : [],
    sizes: { default: a.size, max: CLAY_SIZE_MAX },
    asked: a.asked.length,
    waiting: a.waiting.length,
    firstQueries: a.queries.length,
    queriesNeeded: a.queriesNeeded,
    askedMost,
    roles: a.parts.roles.map((r) => ({ role: r.role, label: r.label, titles: [...r.titles] })),
    titleMode: a.parts.titleMode,
    excludeTitles: a.parts.excludeTitles,
    seniority: a.parts.seniority,
    typesOut: a.parts.typesOut,
    sizeTop: a.parts.sizeTop,
    places: a.parts.places.map((p) => (p.states ? `${p.states.join(", ")} (${p.country})` : p.country)),
    stateGuard: a.parts.stateGuard,
    countriesFrom: a.parts.countriesFrom,
    recheckDays: a.recheckDays,
    batchIds: a.parts.batchIds,
    queryChars: a.parts.queryChars,
    sample: first ? { text: first.text, chars: first.chars, role: first.role, companies: first.rows.length, held: first.held, keywords: first.keywords } : null,
    notSent: a.parts.notSent,
    blockers: a.blockers.map(beforeStart),
    notes: a.notes,
    worker: { ready: !w, why: w ? beforeStart(w.error) : null },
  };
}

/**
 * Everything the panel shows for a client and kind: the switches, the
 * worker, the modes, the allowance, the plan (what Clay will be asked), the
 * sizes and the newest pulls.
 */
export async function claySetup(c: PoolClient, { tag, kind, role }: { tag: string; kind: ClayKind; role: UserRole }): Promise<ClaySearchSetup> {
  const settings = await readSettings(c);
  const cs = settings.clay_search;
  const view = clayWorkerView(await clayWorker(c));
  const built = (CLAY_KINDS_BUILT as readonly string[]).includes(kind);
  const blocked = claySwitchRefusal(settings, tag, kind, "started");
  let plan: ClayPlanView | null = null;
  let planError: string | null = null;
  let atCompanies: ClayAtCompaniesView | null = null;
  let atCompaniesError: string | null = null;
  let count: ClayCountSetup | null = null;
  let countError: string | null = null;
  if (built) {
    try {
      const { geo } = await geoFor(c);
      const p = await clayPlan(c, { tag, kind, settings, demo: false, geo });
      if (kind === "people") {
        // Run 2 from the same people plan, in a savepoint of its own: a failure there (a statement included) leaves run 1's
        // plan and the rest of the panel as they are.
        await c.query("SAVEPOINT clay_at_view");
        try {
          atCompanies = atCompaniesView(await atCompaniesPlan(c, { tag, settings, people: p, demo: false, geo, held: "sample" }), view);
          await c.query("RELEASE SAVEPOINT clay_at_view");
        } catch (e) {
          await c.query("ROLLBACK TO SAVEPOINT clay_at_view").catch(() => {});
          atCompaniesError = e instanceof Error ? e.message.slice(0, 300) : "Run 2's plan could not be read";
        }
      }
      const search = p.effective.search ?? { notSearched: [] };
      const sent = p.plan.sent as ClayPlanView["sent"] & Partial<ClayPeoplePlanView>;
      plan = {
        listsFrom: p.plan.lists.from,
        placesFrom: p.effective.from,
        version: p.version,
        queries: p.plan.queries.map((q: ClayQueryView) => ({
          text: q.text, chars: q.chars, places: q.places, keywords: q.keywords, held: q.held, ...(q.role ? { role: q.role, titles: q.titles } : {}),
        })),
        sent: {
          industries: sent.industries, excludeIndustries: sent.excludeIndustries, sizes: sent.sizes, sizeUnknown: sent.sizeUnknown, typesOut: sent.typesOut,
          keywordsToFind: sent.keywordsToFind, places: sent.places, placesOut: sent.placesOut,
        },
        keywords: { union: p.plan.keywords.union.length, inEveryQuery: p.plan.keywords.inEveryQuery, cut: p.plan.keywords.cut, cannot: p.plan.keywords.cannot },
        notSent: p.plan.notSent,
        notSearched: (search.notSearched ?? []).map((x: { entry: { country: string; state?: string; city?: string }; why: string }) => ({ place: placeText(x.entry, geo), why: x.why })),
        blockers: p.plan.blockers,
        notes: p.plan.notes,
        queryChars: p.plan.queryChars,
        excludeMax: p.plan.excludeMax,
        heldOffered: p.plan.heldOffered,
        people:
          kind === "people" && sent.roles
            ? { titleMode: sent.titleMode ?? "SMART", roles: sent.roles, excludeTitles: sent.excludeTitles ?? [], seniority: sent.seniority ?? [], perCompany: sent.perCompany ?? 0 }
            : null,
      };
    } catch (e) {
      planError = e instanceof Error ? e.message.slice(0, 300) : "The plan could not be read";
    }
    // The count card (C10 step 4), in a savepoint of its own: a failure there leaves the rest of the panel as it is.
    await c.query("SAVEPOINT clay_count_view");
    try {
      count = await countSetup(c, { tag, kind, settings, view });
      await c.query("RELEASE SAVEPOINT clay_count_view");
    } catch (e) {
      await c.query("ROLLBACK TO SAVEPOINT clay_count_view").catch(() => {});
      countError = e instanceof Error ? e.message.slice(0, 300) : "The count could not be read";
    }
  }
  return {
    tag,
    kind,
    built,
    label: CLAY_LABELS[kind],
    blocked: blocked ? { code: blocked.code, error: blocked.error } : null,
    worker: view,
    modes: { live: modeView("live", view), demo: modeView("demo", view) },
    quota: await quotaViews(c, view, cs.reserve_pct),
    sizes: { default: kind === "people" ? cs.run_sizes.people : cs.run_sizes.companies, presets: [...CLAY_SIZE_PRESETS], max: CLAY_SIZE_MAX },
    plan,
    planError,
    atCompanies,
    atCompaniesError,
    runs: await clayRuns(c, tag, kind),
    count,
    countError,
    table: await clayTableOf(c, tag, kind),
    canClearPause: hasPermission(role, "admin"),
  };
}

/** What the panel polls: the newest pulls, the allowance, the newest count (its numbers only, C10 step 4) and the newest add (step 5). */
export async function clayPoll(c: PoolClient, tag: string, kind: ClayKind) {
  const settings = await readSettings(c);
  const view = clayWorkerView(await clayWorker(c));
  return {
    runs: await clayRuns(c, tag, kind),
    quota: await quotaViews(c, view, settings.clay_search.reserve_pct),
    count: await latestCount(c, tag, kind),
    add: await latestAdd(c, tag, kind),
  };
}
