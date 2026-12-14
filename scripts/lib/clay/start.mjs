// Planning, starting, listing and cancelling a client's Clay pull ("Find
// Companies from LinkedIn (Clay)"; "Find People from LinkedIn (Clay)" comes
// next): the checks the Clay tab's routes make, in one place the lead runs'
// Clay steps can call too (step 4), so a pull a lead run starts meets exactly
// the rules a manager's does. The worker's engine is ./runs.mjs.
//
// A Start, in this order (each refusal { status, error, code }, as the route
// answers it; nothing is written):
//   - the size (1 to 50,000: clay_runs.size_requested), the kind, the mode;
//   - the client's Clay lock, so two clicks at once never start two pulls;
//   - the switches (refusals.mjs claySwitchRefusal): company pulls on and the
//     client listed, the Clay searches on and the client listed;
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
// inputs before the first Clay row is written), the pull's delivery
// (enrich_sources kind 'clay') and the queued clay_runs row.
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
import { companyQueryPlan } from "./query.mjs";
import { readClayQuota, roomOf, workspaceIdOf } from "./quota.mjs";
import { CLAY_SEARCH_CAPABILITY, claySwitchRefusal, clayStateRefusal } from "./refusals.mjs";

/** The two kinds of Clay pull; only companies is built (Find People from LinkedIn (Clay) comes next). */
export const CLAY_KINDS = Object.freeze(["companies", "people"]);
export const CLAY_KINDS_BUILT = Object.freeze(["companies"]);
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

/**
 * The version a Start sends back: the client's own LinkedIn places and
 * keywords (or the rules and the starter list it has none of), its rules
 * (its places are narrowed to them), the Clay lists in use, and the query's
 * two settings. A change to any of them since the page loaded the plan is a
 * 409 `changed`. The held identifiers are read again at the Start.
 */
export function clayPlanVersion(effective, lists, cs) {
  return `${effective.versions.own}|rules:${effective.versions.rules ?? "none"}|lists:${lists.version}|chars:${cs.query_chars}|held:${cs.exclude_max}`;
}

/**
 * The plan of a client's Clay pull of a kind: what Clay will be asked (the
 * queries, with the client's newest held domains left out as far as they
 * fit), what is not sent and why, the blockers and the version.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: "companies", settings: ReturnType<typeof settingsFrom>, demo?: boolean, geo?: any }} p
 */
export async function clayPlan(db, { tag, kind, settings, demo = false, geo = null }) {
  if (kind !== "companies") throw new Error("Only Find Companies from LinkedIn (Clay) is built yet");
  const cs = settings.clay_search;
  const effective = await linkedinSettingsFor(db, { tag, kind });
  const tableId = await companiesTableOf(db, tag);
  const held = await heldDomains(db, { tag, tableId, demo, limit: cs.exclude_max });
  const g = geo ?? (await geoFor(db)).geo;
  const plan = companyQueryPlan({ effective, geo: g, held, queryChars: cs.query_chars, excludeMax: cs.exclude_max });
  return { effective, plan, tableId, version: clayPlanVersion(effective, plan.lists, cs) };
}

/**
 * What a pull keeps in clay_runs.filters: where its lists came from, the
 * version, the keywords (the whole union: client_exclusions reads
 * filters.keywords.union through each row's clay_run), what was not sent,
 * the plan's notes, and the client run that started it.
 */
export function clayRunFilters({ effective, plan, version, link = null }) {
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
    ...(link ? { [CLIENT_RUN_FILTER_KEY]: link } : {}),
  };
}

/**
 * Makes or updates the client's three pipeline tables, then the pull's
 * delivery (enrich_sources kind 'clay') and its queued clay_runs row. Inside
 * the caller's transaction.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: "companies", mode: "live" | "demo", size: number, plan: any, effective: any, version: string,
 *           workspaceId: string | null, createdBy?: string | null, clientRun?: { id: string, step: string } | null }} p
 */
export async function createClayRun(db, { tag, kind, mode, size, plan, effective, version, workspaceId, createdBy = null, clientRun = null }) {
  if (kind !== "companies") throw new Error("Only Find Companies from LinkedIn (Clay) is built yet");
  const link = clientRunLink(clientRun);
  await lockPipelineTables(db, tag);
  // Compiled now, so the Companies table has the clay_id and clay_run inputs before the first Clay row lands.
  const tables = await ensurePipelineTables(db, tag);
  const { rows: [{ id }] } = await db.query(`SELECT gen_random_uuid() AS id`);
  const demo = mode === "demo" ? " (made-up companies)" : "";
  const { rows: [source] } = await db.query(
    `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'clay', $2, $3, $4) RETURNING id`,
    [tables.companies, `${CLAY_LABELS.companies}${demo}`, JSON.stringify({ clay_run_id: id, mode, size }), createdBy]
  );
  const queries = plan.queries.map((q) => ({ text: q.text, base: q.base, places: q.places, keywords: q.keywords, held: q.held, search_id: null }));
  const { rows: [run] } = await db.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, size_requested, table_id, source_id, workspace_id, queries, filters, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [id, tag, kind, mode, size, tables.companies, source.id, workspaceId, JSON.stringify(queries),
      JSON.stringify(clayRunFilters({ effective, plan, version, link })), createdBy]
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
    return { status: 409, error: "Find People from LinkedIn (Clay) is not built yet, so nothing was started.", code: "not_built" };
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
  const run = await createClayRun(db, { tag, kind, mode, size, plan, effective, version: now, workspaceId, createdBy, clientRun });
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
