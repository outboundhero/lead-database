import type { PoolClient } from "pg";
import { workerState } from "@/lib/enrich/queries";
import { hasPermission, type UserRole } from "@/types/auth";
import type { ClayKind, ClayModeView, ClayPeoplePlanView, ClayPlanView, ClayQueryView, ClayQuotaView, ClayRunView, ClaySearchSetup } from "@/lib/clay/types";
import { placeText } from "../../../scripts/lib/aiark/linkedin-settings.mjs";
import { geoFor } from "../../../scripts/lib/enrich/client-checks.mjs";
import { settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";
import { claySwitchRefusal } from "../../../scripts/lib/clay/refusals.mjs";
import {
  CLAY_KINDS_BUILT, CLAY_SIZE_MAX, CLAY_SIZE_PRESETS, clayPlan, clayQuotaView, clayRunsFor, clayTableOf, clayWorkerView, modeRefusal,
  workspaceFor, type WorkerNow,
} from "../../../scripts/lib/clay/start.mjs";

// The Clay tab's Clay searches panel, server side (migration 158): what its
// routes read, in one place. Nothing here holds or reads a Clay key: the
// worker does every Clay call, and its heartbeat says what it holds (never the
// key). Plain reads, run inside the routes' read-only transactions.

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
  if (built) {
    try {
      const { geo } = await geoFor(c);
      const p = await clayPlan(c, { tag, kind, settings, demo: false, geo });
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
    runs: await clayRuns(c, tag, kind),
    table: await clayTableOf(c, tag, kind),
    canClearPause: hasPermission(role, "admin"),
  };
}

/** What the panel polls: the newest pulls and the allowance. */
export async function clayPoll(c: PoolClient, tag: string, kind: ClayKind) {
  const settings = await readSettings(c);
  const view = clayWorkerView(await clayWorker(c));
  return { runs: await clayRuns(c, tag, kind), quota: await quotaViews(c, view, settings.clay_search.reserve_pct) };
}
