// Planning, starting, listing and cancelling a client's Clay pull ("Find
// Companies from LinkedIn (Clay)" and "Find People from LinkedIn (Clay)"):
// the checks the Clay tab's routes make, in one place the lead runs' Clay
// steps can call too (step 4), so a pull a lead run starts meets exactly the
// rules a manager's does. The worker's engine is ./runs.mjs.
//
// A Start, in this order (each refusal { status, error, code }, as the route
// answers it; nothing is written):
//   - the size (1 to 50,000: clay_runs.size_requested), the kind, the mode;
//   - the client's Clay lock, so two clicks at once never start two pulls;
//   - the switches (refusals.mjs claySwitchRefusal): company pulls on and the
//     client listed (people: people runs too, since each person's company row
//     is worked by the company pipeline), the Clay searches on and the client
//     listed;
//   - one open pull per client and kind (a Clay pull may run beside an AI Ark
//     pull of the same client: another vendor);
//   - the enrichment worker online, with the pipeline's originals
//     (pipeline_v2) and the Clay searches (clay_search), and, live, holding
//     CLAY_API_KEY (demo: CLAY_DEMO=1 on the worker);
//   - no phase 1 (companies_v1) table, the Clay originals loaded, the client;
//   - Clay itself (refusals.mjs clayStateRefusal): not paused after a 402,
//     and a size that leaves the reserve (15% of the period's results) alone,
//     answering the largest size allowed;
//   - the plan's blockers, and the version the page loaded (409 `changed`).
// Then createClayRun makes or updates the client's three pipeline tables
// (ensurePipelineTables, so the Companies table has the clay_id and clay_run
// inputs, and the People table person_clay_id and clay_run, before the first
// Clay row is written), the pull's delivery (enrich_sources kind 'clay': on
// the Companies table, or for people on the People table with a second one on
// the Companies table for the company rows built from their jobs) and the
// queued clay_runs row.
//
// Plain JavaScript: the Next.js routes and the worker share it. Every query
// runs on the caller's client, inside the caller's transaction.

import { linkedinSettingsFor } from "../aiark/linkedin-settings.mjs";
import { clientInfo, WORKER_ONLINE_WITHIN_S } from "../aiark/start-run.mjs";
import { CLIENT_RUN_FILTER_KEY, clientRunLink } from "../client-runs/link.mjs";
import { geoFor } from "../enrich/client-checks.mjs";
import { originalsSummary } from "../enrich/compile-original.mjs";
import { settingsFrom } from "../enrich/settings.mjs";
import { ensurePipelineTables, hasRetiredV1, lockPipelineTables, variantFor } from "../enrich/templates.mjs";
import { DEMO_WORKSPACE } from "./demo.mjs";
import { CLAY_LABELS } from "./labels.mjs";
import { linkedinKey, linkedinUrlOf } from "./map.mjs";
import { companyQueryPlan, notCovered, peopleQueryPlan } from "./query.mjs";
import { readClayQuota, roomOf, workspaceIdOf } from "./quota.mjs";
import { CLAY_SEARCH_CAPABILITY, claySwitchRefusal, clayStateRefusal } from "./refusals.mjs";

/** The two kinds of Clay pull, both built. */
export const CLAY_KINDS = Object.freeze(["companies", "people"]);
export const CLAY_KINDS_BUILT = Object.freeze(["companies", "people"]);
/** A pull reads 1 to 50,000 results (clay_runs.size_requested). No other cap: the reserve is the one limit. */
export const CLAY_SIZE_MAX = 50_000;
/** The sizes the Clay tab offers beside its own number. */
export const CLAY_SIZE_PRESETS = Object.freeze([25, 100, 500, 1000]);
/** The 10 newest pulls a client's panel shows. */
export const CLAY_RUNS_SHOWN = 10;

const fmt = (n) => Number(n).toLocaleString("en-US");

/** The lock a client's Clay pulls of one kind start and cancel under (the worker's slices never take it). */
export async function lockClayRuns(db, tag, kind) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('clay-run:' || $1 || '|' || $2))`, [tag, kind]);
}

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 * @typedef {{ online: boolean, capabilities: unknown, clay?: { key?: boolean, demo?: boolean, workspace?: { id?: string, name?: string | null } | null } | null }} WorkerNow
 */

/**
 * The enrichment worker as its latest heartbeat says (online within 45 s and
 * not stopping), with its Clay part (info.clay: never a key). Null with no
 * heartbeat.
 *
 * @param {Db} db
 * @returns {Promise<WorkerNow | null>}
 */
export async function clayWorkerNow(db) {
  const { rows } = await db.query(
    `SELECT extract(epoch FROM now() - last_seen)::int AS seconds_ago, info FROM enrich_worker_state ORDER BY last_seen DESC LIMIT 1`
  );
  const w = rows[0];
  if (!w) return null;
  return { online: w.seconds_ago <= WORKER_ONLINE_WITHIN_S && !w.info?.stopped, capabilities: w.info?.capabilities, clay: w.info?.clay ?? null };
}

/**
 * What the worker can do for Clay pulls, read from its heartbeat: online,
 * its capabilities, whether it holds CLAY_API_KEY (never the key) or runs
 * demo pulls, and the key's workspace (read once, free).
 *
 * @param {WorkerNow | null} w
 */
export function clayWorkerView(w) {
  const can = (c) => Array.isArray(w?.capabilities) && w.capabilities.includes(c);
  const ws = w?.clay?.workspace;
  return {
    online: Boolean(w?.online),
    pipeline: can("pipeline_v2"),
    capable: can(CLAY_SEARCH_CAPABILITY),
    key: w?.clay?.key === true,
    demo: w?.clay?.demo === true,
    workspace: ws && typeof ws.id === "string" && workspaceIdOf(ws.id) ? { id: ws.id, name: typeof ws.name === "string" ? ws.name : null } : null,
  };
}

/** The workspace a pull of this mode uses: the key's (once the worker has read it), or the demo's. */
export const workspaceFor = (mode, view) => (mode === "demo" ? DEMO_WORKSPACE.id : view.workspace?.id ?? null);

/**
 * Why the worker can't run a pull of this mode, or null.
 *
 * @param {"live" | "demo"} mode
 * @param {ReturnType<typeof clayWorkerView>} view
 */
export function modeRefusal(mode, view) {
  if (!view.online) return { status: 409, error: "Pulls can't start yet: the service that runs them is off, so nothing was started.", code: "worker_offline" };
  if (!view.pipeline) {
    return { status: 409, error: "The worker that is running doesn't run the pipeline's Clay originals yet, so nothing was started. Deploy the latest worker first.", code: "worker_old" };
  }
  if (mode === "demo") {
    if (!view.capable) return { status: 409, error: "The worker that is running can't do Clay searches yet, so nothing was started. Deploy the latest worker first.", code: "worker_clay" };
    if (!view.demo) return { status: 409, error: "Demo Clay pulls are off on the worker (CLAY_DEMO=1 turns them on), so nothing was started.", code: "demo_off" };
    return null;
  }
  const r = clayStateRefusal({ workerKey: view.key, workerCapable: view.capable, size: 1 });
  return r ? { status: 409, error: r.error, code: r.code } : null;
}

/**
 * The domains a client holds, newest first: the ones this pull already got
 * (when `runId` is given: a search made again leaves those out first), then
 * those of the newest rows of the client's Companies table (any source: AI
 * Ark, Google Maps, Clay), then those earlier Clay pulls returned (a row
 * deleted since included), each once. For the query's exclusions.
 *
 * @param {Db} db
 * @param {{ tag: string, tableId: string | null, demo: boolean, limit: number, runId?: string | null }} p
 * @returns {Promise<string[]>}
 */
export async function heldDomains(db, { tag, tableId, demo, limit, runId = null }) {
  const n = Math.max(0, Math.floor(Number(limit) || 0));
  if (!n) return [];
  const { rows: clay } = await db.query(
    `SELECT domain, last_run_id IS NOT DISTINCT FROM $3::uuid AS own FROM clay_client_records
      WHERE client_tag = $1 AND kind = 'companies' AND demo = $2 AND domain IS NOT NULL
      ORDER BY 2 DESC, last_seen_at DESC
      LIMIT $4`,
    [tag, demo, runId, n]
  );
  const { rows: table } = tableId
    ? await db.query(
        `SELECT c.value #>> '{}' AS domain
           FROM (SELECT id FROM enrich_rows WHERE table_id = $1 ORDER BY id DESC LIMIT $2) r
           JOIN enrich_cells c ON c.row_id = r.id AND c.column_key = 'domain' AND c.status = 'done'
          ORDER BY r.id DESC`,
        [tableId, n * 2]
      )
    : { rows: [] };
  const out = [];
  const seen = new Set();
  const add = (d) => {
    const s = typeof d === "string" ? d.trim().toLowerCase() : "";
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  // This pull's own first (a search made again), then the table's newest rows (every source), then earlier Clay pulls'.
  for (const r of clay) if (r.own && runId) add(r.domain);
  for (const r of table) add(r.domain);
  for (const r of clay) add(r.domain);
  return out.slice(0, n);
}

/** The client's Companies (pipeline) table, if it has one yet (no write). */
export async function companiesTableOf(db, tag) {
  const { rows } = await db.query(
    `SELECT id FROM enrich_tables WHERE client_tag = $1 AND kind = 'companies' AND template = 'companies_v2' ORDER BY created_at LIMIT 1`,
    [tag]
  );
  return rows[0]?.id ?? null;
}

/** The client's People (pipeline) table, if it has one yet (no write). */
export async function peopleTableOf(db, tag) {
  const { rows } = await db.query(
    `SELECT id FROM enrich_tables WHERE client_tag = $1 AND kind = 'people' AND template = 'people_v1' ORDER BY created_at LIMIT 1`,
    [tag]
  );
  return rows[0]?.id ?? null;
}

/** The table a pull of this kind writes its rows into, if the client has it yet. */
export const clayTableOf = (db, tag, kind) => (kind === "people" ? peopleTableOf(db, tag) : companiesTableOf(db, tag));

/**
 * The LinkedIn addresses a client holds, newest first, as a people query's
 * exclusion identifiers (https://www. and the key, map.mjs linkedinUrlOf):
 * the ones this pull already got (when `runId` is given: a search made again
 * leaves those out first), then those of the newest rows of the client's
 * People table (any source: AI Ark people runs, the AI searches, uploads,
 * Clay; the source object's address, or the person's LinkedIn URL the row
 * worked out), then those earlier Clay pulls returned (a row deleted since
 * included), each once.
 *
 * @param {Db} db
 * @param {{ tag: string, tableId: string | null, demo: boolean, limit: number, runId?: string | null }} p
 * @returns {Promise<string[]>}
 */
export async function heldPeople(db, { tag, tableId, demo, limit, runId = null }) {
  const n = Math.max(0, Math.floor(Number(limit) || 0));
  if (!n) return [];
  const { rows: clay } = await db.query(
    `SELECT linkedin_key, last_run_id IS NOT DISTINCT FROM $3::uuid AS own FROM clay_client_records
      WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND linkedin_key IS NOT NULL
      ORDER BY 2 DESC, last_seen_at DESC
      LIMIT $4`,
    [tag, demo, runId, n]
  );
  const { rows: table } = tableId
    ? await db.query(
        `SELECT CASE WHEN jsonb_typeof(c.value) = 'object' THEN c.value ->> 'url' ELSE c.value #>> '{}' END AS url
           FROM (SELECT id FROM enrich_rows WHERE table_id = $1 ORDER BY id DESC LIMIT $2) r
           JOIN enrich_cells c ON c.row_id = r.id AND c.status = 'done'
                AND c.column_key IN ('find_people_from_linkedin_company_url', 'person_linkedin_url', 'written_person_linkedin_url')
          ORDER BY r.id DESC`,
        [tableId, n * 2]
      )
    : { rows: [] };
  const out = [];
  const seen = new Set();
  const add = (key) => {
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(/** @type {string} */ (linkedinUrlOf(key)));
    }
  };
  for (const r of clay) if (r.own && runId) add(r.linkedin_key);
  for (const r of table) add(linkedinKey(r.url));
  for (const r of clay) add(r.linkedin_key);
  return out.slice(0, n);
}

/**
 * The People rows under some company rows, newest first, with their LinkedIn
 * addresses: those that finished their pass, through their contact
 * (enrich_contacts' company index: the worker writes one for every People row
 * that finishes with a company row, an upload's aside), and those still in
 * work (held, queued, running or waiting: enrich_rows' status index, then each
 * one's company_row cell by the primary key). Never a read of the whole
 * table's cells. $1 the People table, $2 the company rows (bigint), $3 the
 * same as text (the company_row input), $4 the most address cells read.
 */
const PEOPLE_AT_ROWS_SQL = `
  SELECT u.row_id, CASE WHEN jsonb_typeof(x.value) = 'object' THEN x.value ->> 'url' ELSE x.value #>> '{}' END AS url
    FROM (SELECT k.row_id FROM enrich_contacts k
           WHERE k.company_row_id = ANY($2::bigint[]) AND k.kind = 'person' AND k.table_id = $1
          UNION
          SELECT p.id FROM enrich_rows p
           WHERE p.table_id = $1 AND p.run_status IN ('held', 'queued', 'running', 'waiting')
             AND (SELECT c.value #>> '{}' FROM enrich_cells c WHERE c.row_id = p.id AND c.column_key = 'company_row' AND c.status = 'done') = ANY($3::text[])) u
    JOIN enrich_cells x ON x.row_id = u.row_id AND x.status = 'done'
         AND x.column_key IN ('find_people_from_linkedin_company_url', 'person_linkedin_url', 'written_person_linkedin_url')
   ORDER BY u.row_id DESC, x.column_key
   LIMIT $4`;

/**
 * The LinkedIn addresses a run-2 batch leaves out ("Find People from LinkedIn
 * (Clay): at its companies", query.mjs atCompaniesQueries), as a people
 * query's exclusion identifiers, in this order: the people the client's People
 * table holds under the batch's company rows (their company_row input; any
 * source, finished or in work, newest row first), then those earlier Clay
 * pulls returned at the batch's domains (a run-2 record keeps its target's
 * domain), then this pull's own (when `runId` is given), then heldPeople's
 * usual order (the People table's newest rows, then earlier Clay pulls'), each
 * once, at most `limit`. So the people already at a batch's companies are the
 * first left out, and the room the query has left goes to them first. Read
 * only, by indexes, in the caller's transaction.
 *
 * @param {Db} db
 * @param {{ tag: string, peopleTableId: string | null, rowIds?: Array<number | string>, domains?: string[], runId?: string | null,
 *           limit: number, demo?: boolean }} p
 *   rowIds: the batch's Companies rows; domains: their domains; runId: the pull asking (its own people come third);
 *   demo: a demo pull's records, else a live pull's
 * @returns {Promise<string[]>}
 */
export async function heldPeopleAt(db, { tag, peopleTableId, rowIds = [], domains = [], runId = null, limit, demo = false }) {
  const n = Math.max(0, Math.floor(Number(limit) || 0));
  if (!n) return [];
  const ids = [...new Set((Array.isArray(rowIds) ? rowIds : []).map(Number).filter((x) => Number.isSafeInteger(x) && x > 0))];
  const doms = [...new Set((Array.isArray(domains) ? domains : []).map((d) => (typeof d === "string" ? d.trim().toLowerCase() : "")).filter(Boolean))];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  const add = (/** @type {string | null} */ key) => {
    if (key && !seen.has(key) && out.length < n) {
      seen.add(key);
      out.push(/** @type {string} */ (linkedinUrlOf(key)));
    }
  };
  // The people under these company rows.
  if (peopleTableId && ids.length) {
    const { rows } = await db.query(PEOPLE_AT_ROWS_SQL, [peopleTableId, ids, ids.map(String), n * 3]);
    for (const r of rows) add(linkedinKey(r.url));
  }
  // Earlier Clay pulls' people at these domains (clay_client_records_domain_idx).
  if (doms.length && out.length < n) {
    const { rows } = await db.query(
      `SELECT linkedin_key FROM clay_client_records
        WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND domain = ANY($3::text[]) AND linkedin_key IS NOT NULL
        ORDER BY last_seen_at DESC
        LIMIT $4`,
      [tag, demo, doms, n]
    );
    for (const r of rows) add(r.linkedin_key);
  }
  // Then this pull's own, then the newest the client holds (heldPeople's order).
  if (out.length < n) {
    for (const url of await heldPeople(db, { tag, tableId: peopleTableId, demo, limit: n, runId })) add(linkedinKey(url));
  }
  return out;
}

/**
 * The version a Start sends back: the client's own LinkedIn places and
 * keywords (or the rules and the starter list it has none of), its rules
 * (its places are narrowed to them), the Clay lists in use, and the query's
 * two settings. A change to any of them since the page loaded the plan is a
 * 409 `changed`. The held identifiers are read again at the Start.
 */
export function clayPlanVersion(effective, lists, cs, plan = null) {
  const base = `${effective.versions.own}|rules:${effective.versions.rules ?? "none"}|lists:${lists.version}|chars:${cs.query_chars}|held:${cs.exclude_max}`;
  // A people plan also depends on people a company and the people tracks (its role split): its queries' text says both.
  return plan?.basesHash ? `${base}|per:${plan.perCompany}|q:${plan.basesHash}` : base;
}

/**
 * The plan of a client's Clay pull of a kind: what Clay will be asked (the
 * queries, with the client's newest held domains, or for people LinkedIn
 * addresses, left out as far as they fit), what is not sent and why, the
 * blockers and the version.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: "companies" | "people", settings: ReturnType<typeof settingsFrom>, demo?: boolean, geo?: any }} p
 */
export async function clayPlan(db, { tag, kind, settings, demo = false, geo = null }) {
  if (!CLAY_KINDS.includes(kind)) throw new Error("kind must be companies or people");
  const cs = settings.clay_search;
  const effective = await linkedinSettingsFor(db, { tag, kind });
  const g = geo ?? (await geoFor(db)).geo;
  if (kind === "people") {
    const tableId = await peopleTableOf(db, tag);
    const held = await heldPeople(db, { tag, tableId, demo, limit: cs.exclude_max });
    const plan = peopleQueryPlan({
      effective, geo: g, tracks: settings.people_tracks ?? null, held, queryChars: cs.query_chars, excludeMax: cs.exclude_max,
      peoplePerCompany: cs.people_per_company,
    });
    return { effective, plan, tableId, version: clayPlanVersion(effective, plan.lists, cs, plan) };
  }
  const tableId = await companiesTableOf(db, tag);
  const held = await heldDomains(db, { tag, tableId, demo, limit: cs.exclude_max });
  const plan = companyQueryPlan({ effective, geo: g, held, queryChars: cs.query_chars, excludeMax: cs.exclude_max });
  return { effective, plan, tableId, version: clayPlanVersion(effective, plan.lists, cs) };
}

/**
 * What a pull keeps in clay_runs.filters: where its lists came from, the
 * version, the keywords (the whole union: client_exclusions reads
 * filters.keywords.union through each row's clay_run), what was not sent,
 * the plan's notes, and the client run that started it. A people pull also
 * keeps people a company (the room a company, across its role queries) and
 * the people tracks (its rows' track and rank), as an AI Ark people run does.
 */
export function clayRunFilters({ effective, plan, version, link = null, tracks = null }) {
  return {
    lists_from: plan.lists.from,
    lists_version: plan.lists.version,
    places_from: effective.from,
    version,
    keywords: { union: plan.keywords.union, in_every_query: plan.keywords.inEveryQuery.length, cut: plan.keywords.cut.length },
    sent: plan.sent,
    not_sent: plan.notSent.slice(0, 500),
    notes: plan.notes,
    query_chars: plan.queryChars,
    exclude_max: plan.excludeMax,
    ...(plan.perCompany ? { people_per_company: plan.perCompany, tracks } : {}),
    ...(link ? { [CLIENT_RUN_FILTER_KEY]: link } : {}),
  };
}

/**
 * What a run-2 pull ("Find People from LinkedIn (Clay): at its companies")
 * keeps in clay_runs.filters (check issue 7): everything clayRunFilters keeps
 * for the people plan it came from, so the keyword union every row's
 * rule_match reads after the pull (filters.keywords.union through its
 * clay_run), where the lists came from, the version and the client run that
 * started it stay as a people pull keeps them; then run 2's own: the phase,
 * what its queries are built from (parts, so each role's queries are built
 * from the same), the countries and states its people may live in,
 * recheck_days and batch_ids, what it sends (sent), could not send and its
 * notes, and one person a company. Its keywords record says how many standard
 * keywords went into every one of `queries` (the person's headline and about)
 * and how many of the union no sent one covers: all of them are checked after
 * the pull. Pure; nothing calls it until a run-2 pull can start.
 *
 * @param {{ effective: any, plan: any, parts: import("./query.mjs").AtCompaniesParts, version: string, link?: any, tracks?: any,
 *           recheckDays?: number, queries?: Array<{ keywords?: number }> }} p
 *   plan: the people plan (peopleQueryPlan's) the parts came from; recheckDays: clay_search.at_companies.recheck_days;
 *   queries: the pull's run-2 queries so far (atCompaniesQueries')
 */
export function atCompaniesRunFilters({ effective, plan, parts, version, link = null, tracks = null, recheckDays = 90, queries = [] }) {
  const days = Number(recheckDays);
  const union = Array.isArray(plan?.keywords?.union) ? plan.keywords.union : [];
  const counts = (Array.isArray(queries) ? queries : []).map((q) => Math.max(0, Math.floor(Number(q?.keywords) || 0)));
  const inEvery = parts.standard.slice(0, counts.length ? Math.min(...counts) : 0);
  return {
    ...clayRunFilters({ effective, plan, version, link, tracks }),
    keywords: { union, in_every_query: inEvery.length, cut: notCovered(union, inEvery).length },
    phase: "at_companies",
    sent: {
      template: parts.template,
      roles: parts.roles.map((r) => ({ role: r.role, label: r.label, titles: r.titles.length })),
      titleMode: parts.titleMode,
      excludeTitles: parts.excludeTitles,
      seniority: parts.seniority,
      typesOut: parts.typesOut,
      sizeTop: parts.sizeTop,
      places: parts.places,
      perCompany: parts.perCompany,
    },
    not_sent: parts.notSent.slice(0, 500),
    notes: parts.notes,
    query_chars: parts.queryChars,
    exclude_max: parts.excludeMax,
    people_per_company: parts.perCompany,
    recheck_days: Number.isInteger(days) && days >= 0 && days <= 365 ? days : 90,
    batch_ids: parts.batchIds,
    parts,
    countries: parts.countries,
    states: parts.places.flatMap((p) => p.states ?? []),
  };
}

/**
 * Makes or updates the client's three pipeline tables, then the pull's
 * delivery (enrich_sources kind 'clay') and its queued clay_runs row. A people
 * pull writes its People rows into the People table (table_id, source_id) and
 * the company rows built from their jobs into the Companies table
 * (companies_table_id, company_source_id). Inside the caller's transaction.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: "companies" | "people", mode: "live" | "demo", size: number, plan: any, effective: any, version: string,
 *           workspaceId: string | null, createdBy?: string | null, clientRun?: { id: string, step: string } | null, tracks?: any }} p
 *   tracks: the people tracks (settings.people_tracks), kept on a people pull for its rows' track and rank
 */
export async function createClayRun(db, { tag, kind, mode, size, plan, effective, version, workspaceId, createdBy = null, clientRun = null, tracks = null }) {
  if (!CLAY_KINDS.includes(kind)) throw new Error("kind must be companies or people");
  const link = clientRunLink(clientRun);
  await lockPipelineTables(db, tag);
  // Compiled now, so the tables have the Clay inputs (clay_id and clay_run; person_clay_id and clay_run) before the
  // first Clay row lands.
  const tables = await ensurePipelineTables(db, tag);
  const { rows: [{ id }] } = await db.query(`SELECT gen_random_uuid() AS id`);
  const madeUp = mode === "demo" ? (kind === "people" ? " (made-up people)" : " (made-up companies)") : "";
  const meta = JSON.stringify({ clay_run_id: id, mode, size });
  const tableId = kind === "people" ? tables.people : tables.companies;
  const { rows: [source] } = await db.query(
    `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'clay', $2, $3, $4) RETURNING id`,
    [tableId, `${CLAY_LABELS[kind]}${madeUp}`, meta, createdBy]
  );
  const companySource = kind === "people"
    ? (await db.query(
        `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'clay', $2, $3, $4) RETURNING id`,
        [tables.companies, `${CLAY_LABELS.peopleCompanies}${madeUp}`, meta, createdBy]
      )).rows[0]
    : null;
  const queries = plan.queries.map((q) => ({
    text: q.text, base: q.base, places: q.places, keywords: q.keywords, held: q.held, search_id: null, ...(q.role ? { role: q.role, titles: q.titles } : {}),
  }));
  const { rows: [run] } = await db.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, size_requested, table_id, companies_table_id, source_id, company_source_id, workspace_id,
                            queries, filters, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [id, tag, kind, mode, size, tableId, kind === "people" ? tables.companies : null, source.id, companySource?.id ?? null, workspaceId,
      JSON.stringify(queries), JSON.stringify(clayRunFilters({ effective, plan, version, link, tracks: kind === "people" ? tracks : null })), createdBy]
  );
  return run;
}

/**
 * Starts a client's Clay pull, or says why not. `db` is a client inside the
 * caller's transaction; nothing is written unless a pull is queued.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, mode: string, size: number, version?: string | null, createdBy?: string | null,
 *           clientRun?: { id: string, step: string } | null, worker?: (db: Db) => Promise<WorkerNow | null>, geo?: any }} opts
 *   version: the plan's version the page loaded (null: not checked, the worker's lead runs read the current rows)
 * @returns {Promise<{ run: Record<string, any> } | { status: number, error: string, code: string, changed?: true, largest?: number | null }>}
 */
export async function startClayPull(db, opts) {
  const { tag, kind, mode, size, version = null, createdBy = null, clientRun = null, worker = clayWorkerNow, geo = null } = opts;
  if (!CLAY_KINDS.includes(kind)) return { status: 400, error: "kind must be companies or people", code: "kind" };
  if (!CLAY_KINDS_BUILT.includes(kind)) {
    return { status: 409, error: `${CLAY_LABELS[kind]} is not built yet, so nothing was started.`, code: "not_built" };
  }
  if (mode !== "live" && mode !== "demo") return { status: 400, error: "mode must be live or demo", code: "mode" };
  if (!Number.isInteger(size) || size < 1 || size > CLAY_SIZE_MAX) {
    return { status: 400, error: `size must be a whole number from 1 to ${fmt(CLAY_SIZE_MAX)}`, code: "size" };
  }
  await lockClayRuns(db, tag, kind);
  const { rows: settingRows } = await db.query(`SELECT key, value FROM enrich_settings`);
  const settings = settingsFrom(settingRows);
  const sw = claySwitchRefusal(settings, tag, kind, "started");
  if (sw) return { status: 409, error: sw.error, code: sw.code };
  const { rows: open } = await db.query(
    `SELECT id FROM clay_runs WHERE client_tag = $1 AND kind = $2 AND status IN ('queued', 'running') LIMIT 1`,
    [tag, kind]
  );
  if (open.length) {
    return { status: 409, error: `${tag} already has a ${CLAY_LABELS[kind]} pull going. Cancel it or let it finish first.`, code: "pull_active" };
  }
  const view = clayWorkerView(await worker(db));
  const m = modeRefusal(mode, view);
  if (m) return m;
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
    return { status: 409, error: "The Clay originals are not loaded, so nothing was started. They are loaded with scripts/enrich-seed-originals.mjs.", code: "originals_missing" };
  }
  if (!(await clientInfo(db, tag))) return { status: 404, error: `${tag} is not a client`, code: "not_client" };
  const workspaceId = workspaceFor(mode, view);
  const q = workspaceId ? await readClayQuota(db, { workspaceId, demo: mode === "demo" }) : null;
  const state = clayStateRefusal({
    workerKey: mode === "demo" || view.key, workerCapable: view.capable, pause: q?.pause ?? null, quota: q?.quota ?? null, size,
    pct: settings.clay_search.reserve_pct,
  });
  if (state) return { status: 409, error: state.error, code: state.code, ...(state.code === "clay_quota" ? { largest: state.largest ?? null } : {}) };
  const { effective, plan, version: now } = await clayPlan(db, { tag, kind, settings, demo: mode === "demo", geo });
  if (version !== null && version !== now) {
    return { status: 409, error: `${tag}'s Clay search changed since this page loaded it (its lists, places, keywords, rules or the query settings), so nothing was started.`, changed: true, code: "changed" };
  }
  if (plan.blockers.length) return { status: 400, error: plan.blockers.join(" "), code: "blocked" };
  if (!plan.queries.length) return { status: 400, error: "There is nothing to ask Clay, so nothing was started.", code: "blocked" };
  const run = await createClayRun(db, { tag, kind, mode, size, plan, effective, version: now, workspaceId, createdBy, clientRun, tracks: settings.people_tracks ?? null });
  return { run };
}

/**
 * The allowance a client's panel shows: the workspace's as last read (shared
 * with every key and the CLI), the reserve, the largest pull now, the pause.
 *
 * @param {Db} db
 * @param {{ workspaceId: string | null, demo: boolean, pct: number }} p
 */
export async function clayQuotaView(db, { workspaceId, demo, pct }) {
  const q = workspaceId ? await readClayQuota(db, { workspaceId, demo }) : null;
  const quota = q?.quota ?? null;
  const room = roomOf(quota, pct);
  return {
    workspace: workspaceId,
    name: q?.workspace_name ?? null,
    known: quota !== null,
    limit: quota?.limit ?? null,
    used: quota?.used ?? null,
    remaining: quota?.remaining ?? null,
    resetsAt: quota?.resetsAt ?? null,
    readAt: q?.readAt ?? null,
    message: q?.display_message ?? null,
    reservePct: pct,
    largest: room,
    requestMax: q?.request_max ?? null,
    pause: q?.pause?.paused
      ? { until: q.pause.until, needsPerson: q.pause.needsPerson, kind: q.pause.kind, message: q.pause.message, since: q.pause.since }
      : null,
  };
}

/** The fields a pull is listed with (clay_runs r, user_profiles up). */
export const CLAY_RUN_FIELDS = `r.id, r.client_tag, r.kind, r.mode, r.status, r.size_requested, r.table_id, r.workspace_id,
  r.fetched, r.written, r.already_held, r.seen_before, r.over_room, r.skipped, r.lost_results, r.attempts, r.next_try_at,
  r.stop_reason, r.last_error, r.created_at, r.started_at, r.finished_at, jsonb_array_length(r.queries) AS queries,
  coalesce((r.progress ->> 'query')::int, 0) AS query_at, r.progress -> 'waiting' AS waiting, up.full_name AS created_by_name`;

/**
 * A client's newest pulls of a kind.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, limit?: number }} p
 */
export async function clayRunsFor(db, { tag, kind, limit = CLAY_RUNS_SHOWN }) {
  const { rows } = await db.query(
    `SELECT ${CLAY_RUN_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND r.kind = $2 ORDER BY r.created_at DESC LIMIT $3`,
    [tag, kind, Math.max(1, Math.min(50, limit))]
  );
  return rows;
}

/**
 * Cancels a queued or running pull: nothing more is asked of Clay after the
 * page in flight, which is still written (Clay counted it). Its delivery gets
 * its counts now. Answers the pull, or null when it is not open.
 *
 * @param {Db} db
 * @param {{ id: string }} p
 */
export async function cancelClayRun(db, { id }) {
  const { rows: [pull] } = await db.query(`SELECT client_tag, kind FROM clay_runs WHERE id = $1`, [id]);
  if (!pull) return null;
  await lockClayRuns(db, pull.client_tag, pull.kind);
  const { rows: [r] } = await db.query(
    `UPDATE clay_runs SET status = 'cancelled', finished_at = coalesce(finished_at, now())
      WHERE id = $1 AND status IN ('queued', 'running')
      RETURNING id, client_tag, kind, fetched, written, source_id`,
    [id]
  );
  if (!r) return null;
  if (r.source_id) await db.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, r.fetched, r.written]);
  return r;
}
