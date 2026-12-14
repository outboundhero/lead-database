// Starting a company pull: the checks POST /api/companies/runs has always made,
// in one function the route and the enrichment worker both call, so a pull a
// client run starts on its own meets exactly the rules a manager's does (as
// start-run.mjs does for the AI Ark tab's pulls). In this order:
//
//   - the client's pull lock, so two clicks at once (or a click and the
//     worker) never start two pulls;
//   - company pulls switched on, the client on their client list, and for a
//     LinkedIn pull the LinkedIn searches too;
//   - one pull per client at a time, of either source;
//   - the enrichment worker online, doing company pulls and the pipeline's
//     Clay originals (pipeline_v2), LinkedIn searches for a LinkedIn pull, and
//     pulls in parts for a pull bigger than one part (an older worker would
//     end the pull after its first part);
//   - no phase 1 (companies_v1) table, and the Clay originals loaded;
//   - the client exists;
//   - for an AI Ark pull, its company filters in the one list order (P3:
//     saved on the AI Ark tab, else its company Clay lists while it is on the
//     "Clay lists in AI Ark searches" switch, else a cleaning client's
//     standard ones; the pull keeps where they came from in
//     filters.defaults_from);
//   - the versions the page loaded, when the caller has them (the route; the
//     worker passes none and reads the current rows): the filters' version is
//     that of the lists in use, so a switch or a Clay list changed since the
//     page loaded them starts nothing;
//   - the plan's blockers.
//
// Then createCompanyRun (company-runs.mjs) makes or updates the client's three
// pipeline tables and queues the pull. A pull bigger than the settings'
// largest pull starts as part 1 of a chain of parts (seriesStart), up to
// COMPANY_SERIES_MAX. A pull a client run starts carries the run in its
// filters (clientRun: filters.client_run, scripts/lib/client-runs/link.mjs),
// and the rows it writes carry the run's id.
//
// What stays in the route: the session (manager and up), the request's shape,
// the modes this server can start (its AI Ark key, or demo), the count a pull
// needs first, the versions it sends, the answer's fields and the audit line.
//
// A refusal comes back as { status, error, code } (changed: true only when
// the rules, filters or LinkedIn search changed since the page loaded them),
// exactly as the route answers it; nothing is written. A LinkedIn pull the
// engine could not make as one throws (LinkedinPullRefused), so the caller's
// transaction rolls back.
//
// Plain JavaScript: the Next.js route and the worker share it. Every query
// runs on the caller's client, inside the caller's transaction.

import { buildCompanyRequests, companyFiltersFor, pickCompanyFilters } from "./company-filters.mjs";
import { COMPANY_SERIES_MAX, companyPartSize, createCompanyRun, seriesStart } from "./company-runs.mjs";
import { linkedinChangedText, linkedinSwitchRefusal } from "./linkedin-refusals.mjs";
import { linkedinCompanyRequests, linkedinRunFilters } from "./linkedin-requests.mjs";
import { linkedinSettingsFor } from "./linkedin-settings.mjs";
import {
  aiArkClayLists, clientInfo, competitorsOf, listsVersionOf, peopleFor, savedPeople, targetingOf, WORKER_ONLINE_WITHIN_S,
} from "./start-run.mjs";
import { standardFor } from "./standard-filters.mjs";
import { geoFor } from "../enrich/client-checks.mjs";
import { originalsSummary } from "../enrich/compile-original.mjs";
import { settingsFrom } from "../enrich/settings.mjs";
import { hasRetiredV1, variantFor } from "../enrich/templates.mjs";

/** Where a company pull's companies come from: the client's rules (AI Ark) or its LinkedIn settings. */
export const PULL_SOURCES = Object.freeze(["ai_ark", "linkedin"]);

const fmt = (n) => Number(n).toLocaleString("en-US");

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {{ online: boolean, capabilities: unknown }} WorkerNow
 * @typedef {{ status: number, error: string, code: string, changed?: true }} PullRefusal
 */

/**
 * The enrichment worker as its latest heartbeat says (the rule of workerState()
 * in src/lib/enrich/queries.ts): online within 45 s and not stopping, and what
 * it can do. Null with no heartbeat at all.
 *
 * @param {Db} db
 * @returns {Promise<WorkerNow | null>}
 */
export async function enrichWorkerNow(db) {
  const { rows } = await db.query(
    `SELECT extract(epoch FROM now() - last_seen)::int AS seconds_ago, info FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1`
  );
  const w = rows[0];
  if (!w) return null;
  return { online: w.seconds_ago <= WORKER_ONLINE_WITHIN_S && !w.info?.stopped, capabilities: w.info?.capabilities };
}

/**
 * The company filters a pull uses, in the one list order (P3, companyFiltersFor
 * in company-filters.mjs): the size and industries saved on the AI Ark tab,
 * else the client's company Clay lists (`clay`: given only while it is on the
 * "Clay lists in AI Ark searches" switch, aiArkClayLists in start-run.mjs),
 * else a cleaning client's standard ones while nothing is saved (peopleFor in
 * start-run.mjs, the rule the AI Ark tab reads). Job titles, seniority and
 * departments are people filters and are not used. version is what a count or
 * pull sends back: the save's (null when nothing is saved), or "clay:<the Clay
 * lists' version>" (listsVersionOf); without the Clay lists the answer is as
 * before P3. The Companies tab's routes read them through companyFiltersFor
 * (src/lib/companies/server.ts), which calls this, and so do a pull's start
 * and a client run's plan, so none of them can differ.
 *
 * @param {Record<string, unknown> | null} saved  savedPeople()'s row
 * @param {string | null} clientType
 * @param {{ clay?: import("./standard-filters.mjs").ClayLists | null }} [opts]
 *   clay: aiArkClayLists(..., "companies"), null for a client off the switch or with no company Clay lists
 * @returns {{ saved: boolean, updatedAt: string | null, version: string | null, defaultsFrom: "cleaning" | "clay" | null,
 *             value: { employee_bands: Array<{ start: number, end: number }>, industries: string[], exclude_industries: string[] },
 *             clay?: { notSent: Array<{ field: string, value: string, why: string }>, renamed: Array<{ field: string, from: string, to: string }> } }}
 */
export function companyPullFilters(saved, clientType, { clay = null } = {}) {
  const rule = companyFiltersFor(saved, clientType, { clay });
  if (rule.defaultsFrom === "clay" && rule.clay) {
    return {
      saved: false,
      updatedAt: null,
      version: listsVersionOf("clay", rule.clay.version),
      defaultsFrom: "clay",
      value: rule.value,
      clay: { notSent: rule.clay.notSent, renamed: rule.clay.renamed },
    };
  }
  // A save, the standard lists or none: exactly as before P3.
  const p = peopleFor(saved, clientType);
  return {
    saved: p.saved,
    updatedAt: p.updatedAt,
    version: p.version,
    defaultsFrom: p.defaultsFrom === "cleaning" ? "cleaning" : null,
    value: { employee_bands: p.value.employee_bands, industries: p.value.industries, exclude_industries: p.value.exclude_industries },
  };
}

/**
 * What AI Ark would be asked for the client's rules: one Company Search per
 * group of places (buildCompanyRequests, as the tab's companyPlan reads it).
 * A cleaning client's search leaves out the built-in competitors list beside
 * the standard keywords; `keywords` is what a pull keeps for the checks after
 * it (filters.keywords), or null.
 *
 * @param {Record<string, unknown> | null} targeting
 * @param {object} filters  companyPullFilters()'s value
 * @param {any} geo  loadGeo()'s value
 * @param {string | null} clientType
 * @param {import("./competitors.mjs").Competitors | undefined} competitors  competitorsOf()'s value
 */
export function companyPullPlan(targeting, filters, geo, clientType, competitors) {
  const built = buildCompanyRequests({ targeting, filters, geo, cleaning: standardFor(clientType, "ai_ark"), competitors });
  const requests = Array.isArray(built.requests) ? built.requests : [];
  return {
    requests,
    report: built.report ?? { locations: { total: 0, sent: 0, requests: 0, examples: [], dropped: [] } },
    notes: built.notes ?? [],
    blockers: built.blockers ?? [],
    pullBlockers: built.pullBlockers ?? [],
    keywords: built.keywords ?? null,
  };
}

/**
 * What a LinkedIn company pull keeps in its filters: what it was asked, and
 * filters.linkedin (linkedinRunFilters), whose keywords' whole union every row
 * the pull writes is checked against.
 *
 * @param {any} effective  linkedinSettingsFor()'s value, kind "companies"
 * @param {any} built  linkedinCompanyRequests()'s value
 */
export function linkedinPullFilters(effective, built) {
  return {
    source: "linkedin",
    company: pickCompanyFilters(effective.filters.value),
    filters_from: effective.filters.from,
    linkedin_version: effective.version,
    report: built.report,
    notes: built.notes,
    linkedin: linkedinRunFilters(effective),
  };
}

/** A LinkedIn pull the engine could not make as one: the caller's transaction is rolled back and the route answers 409. */
export class LinkedinPullRefused extends Error {
  constructor(message) {
    super(message);
    this.name = "LinkedinPullRefused";
  }
}

/**
 * Starts a company pull, or says why not. `db` is a client inside the caller's
 * transaction; nothing is written unless a pull is queued.
 *
 * @param {Db} db
 * @param {{ tag: string, mode: "live" | "demo", size: number, source?: "ai_ark" | "linkedin", matchCount?: number | null,
 *           versions?: { rules?: string | null, filters?: string | null, linkedin?: string | null } | null,
 *           createdBy?: string | null, clientRun?: { id: string, step: string } | null,
 *           geo?: any, worker?: (db: Db) => Promise<WorkerNow | null> }} opts
 *   size: companies asked for, 1 to COMPANY_SERIES_MAX; versions: what the page loaded (rules and filters for an
 *   AI Ark pull, filters being companyPullFilters()'s version of the lists in use; linkedin for a LinkedIn one),
 *   null to skip the check (the worker reads the current rows);
 *   geo: loadGeo()'s value, or a function giving it, read only once the checks pass (left out: the copy the
 *   row checks keep, geoFor); worker: how the enrichment worker is read (the route reads it its own way)
 * @returns {Promise<{ run: Record<string, any>, partSize: number } | PullRefusal>}
 */
export async function startCompanyPull(db, opts) {
  const {
    tag, mode, size, source = "ai_ark", matchCount = null, versions = null, createdBy = null, clientRun = null, geo = null, worker = enrichWorkerNow,
  } = opts;
  if (!Number.isInteger(size) || size < 1 || size > COMPANY_SERIES_MAX) {
    return { status: 400, error: `size must be a whole number from 1 to ${fmt(COMPANY_SERIES_MAX)}`, code: "size" };
  }
  if (!PULL_SOURCES.includes(source)) return { status: 400, error: "source must be ai_ark or linkedin", code: "source" };
  if (mode !== "live" && mode !== "demo") return { status: 400, error: "mode must be live or demo", code: "mode" };

  // Two clicks at once (or the worker and a click) must not start two pulls for the client.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('aiark-company-run:' || $1))`, [tag]);
  const { rows: settingRows } = await db.query(`SELECT key, value FROM enrich_settings`);
  const all = settingsFrom(settingRows);
  const settings = all.company_pipeline;
  if (!settings.enabled) {
    return { status: 409, error: "Company pulls are off, so nothing was started. An admin can switch them on in the settings.", code: "pulls_off" };
  }
  if (!all.flagOn("company_pipeline", tag)) {
    return {
      status: 409,
      error: `${tag} is not on the company pipeline's client list, so nothing was started. An admin adds it in the settings.`,
      code: "not_listed",
    };
  }
  if (source === "linkedin") {
    const why = linkedinSwitchRefusal(all, tag, "companies", "started");
    if (why) return { status: 409, error: why.error, code: why.code };
  }
  // The largest pull is the size of one part: a bigger pull starts as part 1 of a chain.
  const partSize = companyPartSize(settings.max_pull_size);
  const start = seriesStart(size, partSize);
  const { rows: active } = await db.query(
    `SELECT id FROM aiark_company_runs WHERE client_tag = $1 AND status IN ('queued', 'running') LIMIT 1`,
    [tag]
  );
  if (active.length) return { status: 409, error: `${tag} already has a company pull going. Cancel it or let it finish first.`, code: "pull_active" };
  // A pull queued now would start spending the moment a worker that knows company pulls appears.
  const w = await worker(db);
  if (!w?.online) {
    return { status: 409, error: "Pulls can't start yet: the service that runs them is off, so nothing was started.", code: "worker_offline" };
  }
  const can = (capability) => Array.isArray(w.capabilities) && w.capabilities.includes(capability);
  if (!can("company_runs")) {
    return { status: 409, error: "The worker that is running doesn't do company pulls yet, so nothing was started. Deploy the latest worker first.", code: "worker_old" };
  }
  if (!can("pipeline_v2")) {
    return {
      status: 409,
      error: "The worker that is running doesn't run the pipeline's Clay originals yet, so nothing was started. Deploy the latest worker first.",
      code: "worker_old",
    };
  }
  if (source === "linkedin" && !can("linkedin_sources")) {
    return { status: 409, error: "The worker that is running doesn't do LinkedIn searches yet, so nothing was started. Deploy the latest worker first.", code: "worker_old" };
  }
  // An older worker would end the pull after its first part.
  if (start.progress && !can("company_parts")) {
    return {
      status: 409,
      error: `The worker that is running can't pull in parts yet, so nothing was started. Pull at most ${fmt(partSize)} companies, or deploy the latest worker first.`,
      code: "worker_old",
    };
  }
  if (await hasRetiredV1(db, tag)) {
    return {
      status: 409,
      error: `${tag} still has a phase 1 (companies_v1) table, so nothing was started: its pulls wait until the owner decides what happens to it.`,
      code: "retired_v1",
    };
  }
  const variant = await variantFor(db, tag);
  const loaded = await originalsSummary(db, variant === "default" ? null : variant);
  if (!(variant === "default" ? loaded.default.complete : loaded.client?.complete)) {
    return {
      status: 409,
      error: "The Clay originals are not loaded, so nothing was started. They are loaded with scripts/enrich-seed-originals.mjs.",
      code: "originals_missing",
    };
  }
  const client = await clientInfo(db, tag);
  if (!client) return { status: 404, error: `${tag} is not a client`, code: "not_client" };
  const geoNow = async () => (geo == null ? (await geoFor(db)).geo : typeof geo === "function" ? await geo() : geo);

  if (source === "linkedin") {
    const effective = await linkedinSettingsFor(db, { tag, kind: "companies" });
    if (versions && effective.version !== (versions.linkedin ?? null)) {
      return { status: 409, error: linkedinChangedText(tag, "companies", "started"), changed: true, code: "changed" };
    }
    const built = linkedinCompanyRequests({ effective, geo: await geoNow() });
    const blocked = [...built.blockers, ...built.pullBlockers];
    if (blocked.length) return { status: 400, error: blocked.join(" "), code: "blocked" };
    // The copy matches the LinkedIn places (the made-up rules the requests were built from), and the bought rows are kind linkedin.
    const run = await createCompanyRun(db, {
      tag,
      mode,
      size: start.size,
      progress: start.progress,
      filters: linkedinPullFilters(effective, built),
      requests: built.requests,
      matchCount,
      createdBy,
      source: "linkedin",
      targeting: built.targeting,
      clientRun,
    });
    // An engine that did not keep the source would copy and buy by the client's database rules instead.
    if (run?.source !== "linkedin") {
      throw new LinkedinPullRefused("This build can't make LinkedIn company pulls yet (the pull engine kept no LinkedIn source), so nothing was started.");
    }
    return { run, partSize };
  }

  const targeting = await targetingOf(db, tag);
  const saved = await savedPeople(db, tag);
  const clientType = client.client_type ?? null;
  // The one list order (P3): a save, else its company Clay lists while it is on the switch, else the standard lists.
  const filters = companyPullFilters(saved, clientType, { clay: await aiArkClayLists(db, tag, "companies", { settings: all }) });
  if (versions) {
    // filters.version: the save's version as before, or the Clay lists' (a switch or a Clay list changed is a change).
    const filtersChanged = filters.version !== (versions.filters ?? null);
    if (filtersChanged || (targeting?.version ?? null) !== (versions.rules ?? null)) {
      const what = filtersChanged ? "company filters (size and industries: saved on the AI Ark tab, or its Clay lists)" : "rules (locations and exclusions)";
      return { status: 409, error: `${tag}'s ${what} changed since this page loaded them, so nothing was started.`, changed: true, code: "changed" };
    }
  }
  const p = companyPullPlan(targeting, filters.value, await geoNow(), clientType, await competitorsOf(db, clientType));
  const blocked = [...p.blockers, ...p.pullBlockers];
  if (blocked.length) return { status: 400, error: blocked.join(" "), code: "blocked" };
  // createCompanyRun makes the client's three pipeline tables (Companies companies_v2, General inboxes,
  // People), compiled from the Clay originals, on its first pull and brings their columns up to date on
  // every pull, then adds the pull's sources and row. The checks above make its own refusals (a v1 table,
  // originals missing) unreachable, short of a race.
  const run = await createCompanyRun(db, {
    tag,
    mode,
    size: start.size,
    progress: start.progress,
    filters: {
      company: filters.value,
      defaults_from: filters.defaultsFrom,
      rules_version: versions ? versions.rules ?? null : targeting?.version ?? null,
      // The version of the lists in use (companyPullFilters): the one the page sent, which the check above matched.
      filters_version: versions ? versions.filters ?? null : filters.version,
      targeting_updated_at: targeting?.updated_at ?? null,
      filters_updated_at: saved?.updated_at ?? null,
      report: p.report,
      notes: p.notes,
      // The excluded keywords the pull keeps: each row it writes is checked against all of them (client_exclusions).
      ...(p.keywords ? { keywords: p.keywords } : {}),
    },
    requests: p.requests,
    matchCount,
    createdBy,
    clientRun,
  });
  return { run, partSize };
}
