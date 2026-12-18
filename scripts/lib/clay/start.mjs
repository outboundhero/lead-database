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
// A Find People pull looks for one of two kinds of people (`who`), chosen on
// the Clay tab's Find People sheet:
//   places     run 1, the pull as it has always been: people who live in the
//              client's places, by title (the default: a lead run's Clay step
//              and a page that sends no `who` start this one);
//   companies  run 2, "Find People from LinkedIn (Clay): at its companies":
//              people at the client's own companies that pass its rules, sit
//              inside its area, have a domain Clay can take and no good person
//              lead yet, and are not asked recently, in work or in another run
//              (companies.mjs). Run 1's blockers don't apply (no places is no
//              reason); run 2's do: its parts (query.mjs atCompaniesParts: no
//              titles or seniority, no country, the starter keywords), no
//              company to ask about (or none counted in time), and a worker
//              whose heartbeat doesn't list clay_at_companies. The switches,
//              one open people pull per client (run 1 or run 2), the worker,
//              Clay's pause and its reserve are run 1's. Its version is the
//              people plan's and its own parts' (atCompaniesVersion): a title
//              change moves it, a new company never does. The pull asks each
//              company its own next role (a new round: the client's first
//              role) for at most `size` companies, with room kept in the 100
//              queries a pull holds for every role still to come; the later
//              roles are the worker's to add as each role's searches end, so
//              no run-2 pull starts until the worker's heartbeat lists
//              clay_at_companies. In the same transaction it writes the
//              companies' asks rows (clay_company_asks, 161): asking, this
//              pull the last to ask, a new round started where one had
//              settled, a round in progress carried on.
//
// Counts (C10 step 3, migration 166; count.mjs holds a count's numbers and
// words): startClayCount makes a clay_runs row of purpose 'count' (today's
// plan of searches read into our own list, no table, delivery or row written)
// after a pull's checks in a count's words, the worker's clay_count
// capability, its check-in within the room above the reserve and the disk
// line (the database and its WAL under clay_search.count.disk_line_gib).
// continueClayRun puts a stopped count or pull back in the queue (Continue;
// a count at its check-in has its size raised to its ceiling: Keep counting),
// and stopCountHere marks a count at its check-in stopped by a person. Step
// 4's routes call them (POST /api/clay/search/count, its /stop, and
// /api/clay/search/runs/continue), each refused while the counts' own switch
// is off for the client (refusals.mjs countSwitchRefusal); the count card
// reads a count with clayCountsFor (CLAY_COUNT_FIELDS), a few counted records
// with clayCountExamples and a people count's companies with
// clayCountCompanies, and the Pulls list (clayRunsFor) holds pulls only. A
// pull and a count of a kind share the client's one open slot (166's
// clay_runs_one_open), so a Start names a count going as it names a pull. A
// record a count only listed (counted, no row) is not held: the held lists
// below never leave it out of a query, so a later pull or count is given it
// again and weighs it again.
//
// Adds (C10 step 5, 166's purpose 'add'; add.mjs holds an add's numbers and
// words): startClayAdd makes a clay_runs row of purpose 'add' from a count
// that has stopped (Add all: as many records as are still in its list at
// the Start, never more, so what the count lists later mostly waits for the next Add; Add N:
// that many), after a count's switches, one open add of the client and kind
// (166's clay_runs_one_open_add: an add runs beside a pull or a count, so the
// open pull or count checks above leave adds out), the worker (online, the
// pipeline, the Clay searches, and its heartbeat listing clay_add; no Clay key,
// since an add asks Clay nothing), the originals, the client, the disk line,
// and something left in the count's list; with the client's tables made or
// compiled, its delivery (and a people add's second one for the company rows)
// and its filters (its count's, so its rows' rule check reads the count's
// keyword union, and add.count_id). The worker's Clay loop does the writing
// (runs.mjs advanceAdd). Stop adding is a cancel (cancelClayRun); an add is
// never continued (Add takes what is left). The count card reads adds with
// clayAddsFor (CLAY_ADD_FIELDS) and what is left with clayCountLeft.
//
// Plain JavaScript: the Next.js routes and the worker share it. Every query
// runs on the caller's client, inside the caller's transaction.

import { createHash } from "node:crypto";
import { linkedinSettingsFor } from "../aiark/linkedin-settings.mjs";
import { clientInfo, targetingOf, WORKER_ONLINE_WITHIN_S } from "../aiark/start-run.mjs";
import { CLIENT_RUN_FILTER_KEY, clientRunLink } from "../client-runs/link.mjs";
import { geoFor } from "../enrich/client-checks.mjs";
import { originalsSummary } from "../enrich/compile-original.mjs";
import { normTag, settingsFrom } from "../enrich/settings.mjs";
import { ensurePipelineTables, hasRetiredV1, lockPipelineTables, variantFor } from "../enrich/templates.mjs";
import { AT_COMPANIES_TIMEOUT_MS, atCompaniesRead, rowsWithin } from "./companies.mjs";
import { DEMO_WORKSPACE } from "./demo.mjs";
import { CLAY_LABELS } from "./labels.mjs";
import { clayCompanyInputs, headOfficeOf, linkedinKey, linkedinUrlOf, personSourceObject } from "./map.mjs";
import {
  AT_INLINE_IDS_MAX, atCompaniesParts, atCompaniesQueries, companyQueryPlan, notCovered, PEOPLE_EXCLUDE_FN, peopleQueryPlan, QUERIES_MAX, withHeld,
} from "./query.mjs";
import { readClayQuota, roomOf, workspaceIdOf } from "./quota.mjs";
import {
  addDiskRefusal, addWorkerRefusal, atCompaniesNoneRefusal, atCompaniesWorkerRefusal, CLAY_ADD_CAPABILITY, CLAY_AT_COMPANIES_CAPABILITY, CLAY_COUNT_CAPABILITY,
  CLAY_SEARCH_CAPABILITY, claySwitchRefusal, clayStateRefusal, countDiskRefusal, countSwitchRefusal, countWorkerRefusal,
} from "./refusals.mjs";
import { COUNT_SEARCH_MAX, countMost, countStopWords, isClayCount } from "./count.mjs";

/** The two kinds of Clay pull, both built. */
export const CLAY_KINDS = Object.freeze(["companies", "people"]);
export const CLAY_KINDS_BUILT = Object.freeze(["companies", "people"]);
/**
 * Who a Find People from LinkedIn (Clay) pull looks for: "places", run 1 (people who live in the client's places, by
 * title: the pull as it has always been, and the default), or "companies", run 2 ("Find People from LinkedIn (Clay):
 * at its companies": people at the client's own companies that have no good person lead yet). Companies pulls are
 * "places" only.
 */
export const CLAY_WHO = Object.freeze(["places", "companies"]);
/**
 * A pull reads 1 to 50,000 results (clay_runs.size_requested; 166's clay_runs_pull_size_check keeps a pull there in
 * the database too). No other cap: the reserve is the one limit.
 */
export const CLAY_SIZE_MAX = 50_000;
/**
 * What a clay_runs row is for (clay_runs.purpose, C10 step 2, migration 166): a pull (reads Clay and writes rows:
 * every row before 166, and every pull this file makes), a count (reads every match into our own list and writes no
 * row: step 3, startClayCount) or an add (writes counted records as rows and asks Clay nothing: step 5,
 * startClayAdd). A pull's Start reads purpose through to_jsonb, so it works the same with or without 166.
 */
export const CLAY_PURPOSES = Object.freeze(["pull", "count", "add"]);
/**
 * A count or an add holds 1 to 1,000,000 results (166's clay_runs_size_requested_check): a count up to its ceiling
 * (clay_search.count.ceiling, at most this), an add up to what was counted. A pull keeps CLAY_SIZE_MAX.
 */
export const CLAY_COUNT_SIZE_MAX = 1_000_000;
/** The sizes the Clay tab offers beside its own number. */
export const CLAY_SIZE_PRESETS = Object.freeze([25, 100, 500, 1000]);
/**
 * A worker's slice holds its pull or count this long (its claim); one claimed longer ago is taken again. The engine's
 * (runs.mjs re-exports it), kept here so Continue can tell a row still being worked from one whose worker died.
 */
export const CLAY_LEASE_MIN = 10;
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
 * its capabilities (atCompanies: it works run 2's roles, clay_at_companies;
 * count: it counts, stops at a count's check-in and works a count or a pull put
 * back in the queue, clay_count; add: it writes a count's records as rows,
 * clay_add), whether it holds CLAY_API_KEY (never the key) or runs demo
 * pulls, and the key's workspace (read once, free).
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
    atCompanies: can(CLAY_AT_COMPANIES_CAPABILITY),
    count: can(CLAY_COUNT_CAPABILITY),
    add: can(CLAY_ADD_CAPABILITY),
    key: w?.clay?.key === true,
    demo: w?.clay?.demo === true,
    workspace: ws && typeof ws.id === "string" && workspaceIdOf(ws.id) ? { id: ws.id, name: typeof ws.name === "string" ? ws.name : null } : null,
  };
}

/** The workspace a pull of this mode uses: the key's (once the worker has read it), or the demo's. */
export const workspaceFor = (mode, view) => (mode === "demo" ? DEMO_WORKSPACE.id : view.workspace?.id ?? null);

/**
 * Why the worker can't run a pull of this mode, or null. A count's (C10 step 3, `noun` "count") in a count's words.
 *
 * @param {"live" | "demo"} mode
 * @param {ReturnType<typeof clayWorkerView>} view
 * @param {"pull" | "count"} [noun]
 * @param {string | null} [said]  the words' "nothing was ..." (null: started, or counted for a count)
 */
export function modeRefusal(mode, view, noun = "pull", said = null) {
  const count = noun === "count";
  const what = said ?? (count ? "counted" : "started");
  if (!view.online) {
    return { status: 409, error: `${count ? "Counts" : "Pulls"} can't start yet: the service that runs them is off, so nothing was ${what}.`, code: "worker_offline" };
  }
  if (!view.pipeline) {
    return { status: 409, error: `The worker that is running doesn't run the pipeline's Clay originals yet, so nothing was ${what}. Deploy the latest worker first.`, code: "worker_old" };
  }
  if (mode === "demo") {
    if (!view.capable) return { status: 409, error: `The worker that is running can't do Clay searches yet, so nothing was ${what}. Deploy the latest worker first.`, code: "worker_clay" };
    if (!view.demo) return { status: 409, error: `Demo Clay ${count ? "counts" : "pulls"} are off on the worker (CLAY_DEMO=1 turns them on), so nothing was ${what}.`, code: "demo_off" };
    return null;
  }
  const r = clayStateRefusal({ workerKey: view.key, workerCapable: view.capable, size: 1, noun, what });
  return r ? { status: 409, error: r.error, code: r.code } : null;
}

/**
 * A Clay record a client is not held to have (C10 step 3): one a count kept in our own list that no row was written for
 * yet (outcome 'counted', or 'duplicate': the same company or person as one it counted; row_id null), unless it is the
 * asking run's own ($3: a count's search made again leaves its own records out first). Never left out of a query, so a
 * later pull or count is given it again and weighs it again.
 */
const LISTED_ONLY_SQL = `coalesce(outcome IN ('counted', 'duplicate') AND row_id IS NULL, false)`;
const NOT_LISTED_ONLY = `(NOT ${LISTED_ONLY_SQL} OR last_run_id IS NOT DISTINCT FROM $3::uuid)`;

/**
 * The domains a client holds, newest first: the ones this pull already got
 * (when `runId` is given: a search made again leaves those out first), then
 * those of the newest rows of the client's Companies table (any source: AI
 * Ark, Google Maps, Clay), then those earlier Clay pulls returned (a row
 * deleted since included), each once. For the query's exclusions. A record a
 * count only listed (counted, no row yet) is not held, so it is not left out
 * (NOT_LISTED_ONLY), unless it is this run's own.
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
      WHERE client_tag = $1 AND kind = 'companies' AND demo = $2 AND domain IS NOT NULL AND ${NOT_LISTED_ONLY}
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
 * included), each once. A person a count only listed (counted, no row yet) is
 * not held (NOT_LISTED_ONLY), unless it is this run's own.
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
      WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND linkedin_key IS NOT NULL AND ${NOT_LISTED_ONLY}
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
  // Earlier Clay pulls' people at these domains (clay_client_records_domain_idx), never one a count only listed.
  if (doms.length && out.length < n) {
    const { rows } = await db.query(
      `SELECT linkedin_key FROM clay_client_records
        WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND domain = ANY($3::text[]) AND linkedin_key IS NOT NULL
          AND NOT ${LISTED_ONLY_SQL}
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
 * the pull. Pure; createClayRun keeps it on a run-2 pull.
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

// ── Run 2: Find People from LinkedIn (Clay): at its companies ───────────────

/**
 * The size a run-2 pull is offered at on the Find People sheet: clay_search.at_companies.run_size, or, when that is 0
 * (no run 2 in a lead run), the people pulls' own (run_sizes.people). The most Clay results the pull may use.
 *
 * @param {ReturnType<typeof settingsFrom>} settings
 */
export function atCompaniesDefaultSize(settings) {
  const cs = settings.clay_search;
  return cs.at_companies.run_size >= 1 ? cs.at_companies.run_size : cs.run_sizes.people;
}

/**
 * Run 2's version: the people plan's (clayPlanVersion: the lists, places, keywords, rules and query settings) followed
 * by a hash of what run 2's queries are built from (atCompaniesParts: the roles and their titles, the title match, the
 * titles left out, seniority, the company types left out, the size cap, the standard keywords, where the people live,
 * run 2's longest query, companies a query and held addresses a query), recheck_days and batch_ids. Never the company
 * list, which is read again at the Start: a new company never changes it, a title change always does.
 *
 * @param {string} peopleVersion  clayPlan's version for people
 * @param {import("./query.mjs").AtCompaniesParts} parts
 * @param {number} recheckDays  clay_search.at_companies.recheck_days
 */
export function atCompaniesVersion(peopleVersion, parts, recheckDays) {
  const h = createHash("sha256").update(JSON.stringify({ parts, recheck_days: recheckDays, batch_ids: parts.batchIds })).digest("hex").slice(0, 16);
  return `${peopleVersion}|at:${h}`;
}

/** atCompaniesQueries' notes on companies left for the next pull: replaced by one note for the pull as a whole. */
const WAITS_NOTE = /\bwaits? for the next pull\b/;

/**
 * Run 2's first queries for the companies given (companies.mjs atCompaniesFor's, in its order: those resuming a round
 * first, then the lowest row id), with no held address yet (atCompaniesHeld adds them). Each company is asked its own
 * next role (a new round: the client's first role), so the companies are grouped by that role, the groups in the order
 * of their first company, and each group's batches are atCompaniesQueries' for that role: room is kept for every role
 * still to come after it (the worker adds those as each role's searches end) in the queries a pull holds
 * (QUERIES_MAX), and at most `size` companies are asked in all (a query gives at most one person a company: limit 1 by
 * clay_company_id). The rest wait for a later pull. A group that can't be asked (a role too long to ask, no room left)
 * waits, with its reason a note; when nothing is asked at all, the reasons are the blockers. Pure.
 *
 * @param {{ parts: import("./query.mjs").AtCompaniesParts, companies: import("./companies.mjs").AtCompany[], size: number }} p
 * @returns {{ queries: import("./query.mjs").AtCompaniesQuery[], asked: number[], waiting: number[],
 *             left: Array<{ row_id: number, domain: string, why: string }>, blockers: string[], notes: string[], queriesNeeded: number }}
 *   asked: the companies in the queries, in their order; waiting: those for a later pull; left: those that can't be
 *   asked (atCompaniesQueries' reasons); queriesNeeded: the queries the asked companies need over every role to come
 */
export function atCompaniesFirst({ parts, companies, size }) {
  const order = parts.roles.map((r) => r.role);
  /** @type {Map<string, import("./companies.mjs").AtCompany[]>} */
  const groups = new Map();
  /** @type {Array<{ row_id: number, domain: string, why: string }>} */
  const left = [];
  for (const c of Array.isArray(companies) ? companies : []) {
    const done = Array.isArray(c.roles_done) ? c.roles_done : [];
    const role = c.role && order.includes(c.role) ? c.role : order.find((r) => !done.includes(r)) ?? null;
    if (!role) {
      left.push({ row_id: c.row_id, domain: c.domain, why: "its round has asked every role already" });
      continue;
    }
    const g = groups.get(role);
    if (g) g.push(c);
    else groups.set(role, [c]);
  }
  /** @type {import("./query.mjs").AtCompaniesQuery[]} */
  const queries = [];
  /** @type {number[]} */
  const asked = [];
  /** @type {number[]} */
  const waiting = [];
  /** @type {string[]} */
  const blocked = [];
  /** @type {string[]} */
  const notes = [];
  const sizeMax = Math.max(0, Math.floor(Number(size) || 0));
  let room = QUERIES_MAX;
  let most = sizeMax;
  let needed = 0;
  for (const [role, rows] of groups) {
    if (room < 1 || most < 1) {
      waiting.push(...rows.map((c) => c.row_id));
      continue;
    }
    const res = atCompaniesQueries({ parts, role, rows, queriesLeft: room, size: most });
    queries.push(...res.queries);
    asked.push(...res.asked);
    waiting.push(...res.waiting);
    left.push(...res.left);
    for (const b of res.blockers) if (!blocked.includes(b)) blocked.push(b);
    for (const n of res.notes) if (!WAITS_NOTE.test(n) && !notes.includes(n)) notes.push(n);
    room -= res.queriesNeeded;
    most -= res.asked.length;
    needed += res.queriesNeeded;
  }
  if (!queries.length) return { queries, asked, waiting, left, blockers: blocked, notes, queriesNeeded: 0 };
  for (const b of blocked) notes.push(`Some of the client's companies wait for a later pull: ${b}`);
  if (waiting.length) {
    notes.push(
      `${fmt(waiting.length)} more ready ${waiting.length === 1 ? "company waits" : "companies wait"} for a later pull: a pull asks at most as many companies as its size (${fmt(sizeMax)}), and only as many as its ${fmt(QUERIES_MAX)} queries hold with every role still to ask.`
    );
  }
  return { queries, asked, waiting, left, blockers: [], notes, queriesNeeded: needed };
}

/**
 * Run 2's queries with their held addresses: each query's batch leaves out the people the client already holds at its
 * companies first (heldPeopleAt: under the batch's rows, then at its domains, then, given `runId`, the pull's own,
 * then the newest the client holds), as many as fit in run 2's longest query and in Clay's 1,000 inline identifiers
 * less the batch's companies (withHeld on the query's base, which never touches the company list). Only the first
 * `only` queries (null: every one); the rest are given back as they are. Read only.
 *
 * @param {Db} db
 * @param {{ tag: string, peopleTableId: string | null, demo?: boolean, parts: import("./query.mjs").AtCompaniesParts,
 *           queries: import("./query.mjs").AtCompaniesQuery[], only?: number | null, runId?: string | null }} p
 *   runId: the pull asking (the worker's next role, runs.mjs): its own people come third
 * @returns {Promise<import("./query.mjs").AtCompaniesQuery[]>}
 */
export async function atCompaniesHeld(db, { tag, peopleTableId, demo = false, parts, queries, only = null, runId = null }) {
  /** @type {import("./query.mjs").AtCompaniesQuery[]} */
  const out = [];
  for (const [i, q] of queries.entries()) {
    if (only !== null && i >= only) {
      out.push(q);
      continue;
    }
    const max = Math.max(0, Math.min(parts.excludeMax, AT_INLINE_IDS_MAX - q.domains.length));
    const held = max ? await heldPeopleAt(db, { tag, peopleTableId, rowIds: q.rows, domains: q.domains, limit: max, demo, runId }) : [];
    const h = withHeld(q.base, held, { limit: parts.queryChars, max, fn: PEOPLE_EXCLUDE_FN });
    out.push({ ...q, text: h.text, chars: h.text.length, held: h.held });
  }
  return out;
}

/**
 * @typedef {{
 *   parts: import("./query.mjs").AtCompaniesParts, version: string, size: number, recheckDays: number,
 *   counts: import("./companies.mjs").AtCompaniesCounts | null, companies: import("./companies.mjs").AtCompany[],
 *   queries: import("./query.mjs").AtCompaniesQuery[], asked: number[], waiting: number[], left: Array<{ row_id: number, domain: string, why: string }>,
 *   queriesNeeded: number, blockers: string[], notes: string[], refusal: { status: number, error: string, code: string } | null,
 * }} AtCompaniesPlan
 *   Run 2's plan for a client at a size: what its queries are built from (parts), its version, the companies counted
 *   (null: not counted in time) and ready, the first queries and the companies they ask (the rest wait), and why it
 *   can't start (blockers, and refusal: the Start's answer for them)
 */

/**
 * Run 2's plan for a client ("Find People from LinkedIn (Clay): at its companies"), read only: its parts from the
 * people plan (clayPlan's, given as `people`) and the client's rules (atCompaniesParts: the roles and titles, where the
 * people live, the size cap), its version (atCompaniesVersion), the client's companies (companies.mjs atCompaniesRead:
 * the counts by why each is left out, and the ready ones in order), and the first queries a pull of `size` results
 * would make (atCompaniesFirst), with the held addresses of the first query only (`held` "sample": the sheet's sample
 * query), of every query ("all": a Start) or of none. Blocked, in this order: run 2's parts (400 blocked), the
 * companies not counted in time (503 not_counted), no company ready (409 no_companies, the counts in words), none of
 * the ready ones can be asked (atCompaniesQueries' reasons).
 *
 * @param {Db} db
 * @param {{ tag: string, settings: ReturnType<typeof settingsFrom>, people: { effective: any, plan: any, tableId: string | null, version: string },
 *           demo?: boolean, geo?: any, size?: number | null, held?: "sample" | "all" | "none", clientRunId?: string | null, timeoutMs?: number }} p
 *   size: the pull's size (null: atCompaniesDefaultSize); clientRunId: the client run asking (its own rows are never
 *   another run's); timeoutMs: the companies read's own time limit (5 s)
 * @returns {Promise<AtCompaniesPlan>}
 */
export async function atCompaniesPlan(db, { tag, settings, people, demo = false, geo = null, size = null, held = "sample", clientRunId = null,
  timeoutMs = AT_COMPANIES_TIMEOUT_MS }) {
  const t = normTag(tag);
  const at = settings.clay_search.at_companies;
  const g = geo ?? (await geoFor(db)).geo;
  const parts = atCompaniesParts(people.plan, await targetingOf(db, t), g, settings, { tag: t, effective: people.effective });
  const version = atCompaniesVersion(people.version, parts, at.recheck_days);
  const most = Number.isInteger(size) && /** @type {number} */ (size) >= 1 ? /** @type {number} */ (size) : atCompaniesDefaultSize(settings);
  const read = await atCompaniesRead(db, {
    tag: t, demo, recheckDays: at.recheck_days, runId: clientRunId, keywords: people.plan.keywords?.union ?? [], roles: parts.roles.map((r) => r.role), timeoutMs,
  });
  /** @type {AtCompaniesPlan} */
  const out = {
    parts, version, size: most, recheckDays: at.recheck_days, counts: read?.counts ?? null, companies: read?.companies ?? [], queries: [], asked: [], waiting: [],
    left: [], queriesNeeded: 0, blockers: [], notes: [...parts.notes], refusal: null,
  };
  if (parts.blockers.length) return { ...out, blockers: [...parts.blockers], refusal: { status: 400, error: parts.blockers.join(" "), code: "blocked" } };
  if (!read || !read.companies.length) {
    const r = atCompaniesNoneRefusal(t, read?.counts ?? null, { recheckDays: at.recheck_days });
    return { ...out, blockers: [r.error], refusal: { status: r.code === "not_counted" ? 503 : 409, error: r.error, code: r.code } };
  }
  const first = atCompaniesFirst({ parts, companies: read.companies, size: most });
  if (!first.queries.length) {
    const why = first.blockers.length
      ? first.blockers.join(" ")
      : `There is no company to ask Clay about, so nothing was started: none of ${t}'s ${fmt(read.companies.length)} ready ${read.companies.length === 1 ? "company" : "companies"} can be asked (${first.left
          .slice(0, 3)
          .map((l) => `${l.domain || `row ${l.row_id}`}: ${l.why}`)
          .join("; ")}${first.left.length > 3 ? `; and ${fmt(first.left.length - 3)} more` : ""}).`;
    return {
      ...out, left: first.left, waiting: first.waiting, blockers: [why],
      refusal: first.blockers.length ? { status: 400, error: why, code: "blocked" } : { status: 409, error: why, code: "no_companies" },
    };
  }
  const queries = held === "none"
    ? first.queries
    : await atCompaniesHeld(db, { tag: t, peopleTableId: people.tableId, demo, parts, queries: first.queries, only: held === "sample" ? 1 : null });
  return {
    ...out, queries, asked: first.asked, waiting: first.waiting, left: first.left, queriesNeeded: first.queriesNeeded, notes: [...parts.notes, ...first.notes],
  };
}

/**
 * How many of the companies a run-2 Start is about to ask changed since they were read, each asks row locked (FOR
 * UPDATE, in row order) so nothing changes it until the Start commits: one read as resuming its round must still be
 * asking, and one read as starting a round must have no asks row or a settled one. Only the worker's sweep that settles
 * asks (asks.mjs settleClayAsks, which skips a row locked here) changes a row between the read and here; a Start's own
 * writes are serialized by the client's Clay lock.
 *
 * @param {Db} db
 * @param {{ companies: import("./companies.mjs").AtCompany[], asked: number[], demo: boolean }} p
 */
async function atCompaniesMoved(db, { companies, asked, demo }) {
  if (!asked.length) return 0;
  const resuming = new Map(companies.map((c) => [c.row_id, c.resuming]));
  const { rows } = await db.query(
    `SELECT company_row_id, state FROM clay_company_asks WHERE company_row_id = ANY($1::bigint[]) AND demo = $2 ORDER BY company_row_id FOR UPDATE`,
    [asked, demo]
  );
  const state = new Map(rows.map((r) => [Number(r.company_row_id), r.state]));
  return asked.filter((id) => (resuming.get(id) ? state.get(id) !== "asking" : state.get(id) === "asking")).length;
}

/**
 * A run-2 pull's asks rows (clay_company_asks, 161), written with the pull: one for each company its first queries
 * ask, keyed by its Companies row (and demo), with the domain sent, state asking and this pull the last to ask. A
 * company whose round had settled starts a new one (no role asked, nothing found or refused, the round started now); a
 * round in progress is carried on (its roles asked, what it found and when it began kept). roles_total is the roles
 * asked so far and those the client has now that are still to ask, so the round ends exactly when the last of them is
 * asked. $1 the rows (row_id, domain, total), $2 demo, $3 the client, $4 the pull.
 */
const ASKS_START_SQL = `
  INSERT INTO clay_company_asks AS a (company_row_id, demo, client_tag, domain, roles_done, roles_total, state, last_run_id, round_started_at)
  SELECT x.row_id, $2::boolean, $3, x.domain, '{}'::text[], x.total, 'asking', $4::uuid, now()
    FROM jsonb_to_recordset($1::jsonb) AS x(row_id bigint, domain text, total smallint)
  ON CONFLICT (company_row_id, demo) DO UPDATE
    SET client_tag = EXCLUDED.client_tag, domain = EXCLUDED.domain, last_run_id = EXCLUDED.last_run_id, roles_total = EXCLUDED.roles_total,
        roles_done = CASE WHEN a.state = 'settled' THEN '{}'::text[] ELSE a.roles_done END,
        found_row_id = CASE WHEN a.state = 'settled' THEN NULL ELSE a.found_row_id END,
        refused = CASE WHEN a.state = 'settled' THEN NULL ELSE a.refused END,
        round_started_at = CASE WHEN a.state = 'settled' THEN now() ELSE a.round_started_at END,
        state = 'asking', settled_why = NULL, settled_at = NULL
  RETURNING a.company_row_id`;

/**
 * Makes or updates the client's three pipeline tables, then the pull's
 * delivery (enrich_sources kind 'clay') and its queued clay_runs row. A people
 * pull writes its People rows into the People table (table_id, source_id) and
 * the company rows built from their jobs into the Companies table
 * (companies_table_id, company_source_id). Inside the caller's transaction.
 *
 * A run-2 pull (`atCompanies`, atCompaniesPlan's with every query's held
 * addresses): its delivery is labelled "Find People from LinkedIn (Clay): at
 * its companies"; it has no second delivery, since it builds no company row
 * (each person goes under the company row asked about, which companies_table_id
 * names); its queries are the plan's first ones, each with its role, batch,
 * rows and domains; its filters are run 2's (atCompaniesRunFilters, so the
 * keyword union every row's rule_match reads is kept), with the plan's notes
 * and how many companies it asks and leaves for later; and the asks rows of the
 * companies it asks are written in the same transaction (ASKS_START_SQL).
 *
 * @param {Db} db
 * @param {{ tag: string, kind: "companies" | "people", mode: "live" | "demo", size: number, plan: any, effective: any, version: string,
 *           workspaceId: string | null, createdBy?: string | null, clientRun?: { id: string, step: string } | null, tracks?: any,
 *           atCompanies?: AtCompaniesPlan | null }} p
 *   tracks: the people tracks (settings.people_tracks), kept on a people pull for its rows' track and rank;
 *   atCompanies: run 2's plan (people only), its version the one given
 */
export async function createClayRun(db, { tag, kind, mode, size, plan, effective, version, workspaceId, createdBy = null, clientRun = null, tracks = null,
  atCompanies = null }) {
  if (!CLAY_KINDS.includes(kind)) throw new Error("kind must be companies or people");
  const at = kind === "people" ? atCompanies : null;
  if (atCompanies && !at) throw new Error("Only a people pull looks for people at the client's companies");
  if (at && !at.queries.length) throw new Error("A run-2 pull needs its first queries");
  const link = clientRunLink(clientRun);
  await lockPipelineTables(db, tag);
  // Compiled now, so the tables have the Clay inputs (clay_id and clay_run; person_clay_id and clay_run) before the
  // first Clay row lands.
  const tables = await ensurePipelineTables(db, tag);
  const { rows: [{ id }] } = await db.query(`SELECT gen_random_uuid() AS id`);
  const madeUp = mode === "demo" ? (kind === "people" ? " (made-up people)" : " (made-up companies)") : "";
  const meta = JSON.stringify({ clay_run_id: id, mode, size, ...(at ? { phase: "at_companies" } : {}) });
  const tableId = kind === "people" ? tables.people : tables.companies;
  const { rows: [source] } = await db.query(
    `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'clay', $2, $3, $4) RETURNING id`,
    [tableId, `${at ? CLAY_LABELS.peopleAtCompanies : CLAY_LABELS[kind]}${madeUp}`, meta, createdBy]
  );
  const companySource = kind === "people" && !at
    ? (await db.query(
        `INSERT INTO enrich_sources (table_id, kind, label, meta, created_by) VALUES ($1, 'clay', $2, $3, $4) RETURNING id`,
        [tables.companies, `${CLAY_LABELS.peopleCompanies}${madeUp}`, meta, createdBy]
      )).rows[0]
    : null;
  const queries = at
    ? at.queries.map((q) => ({
        text: q.text, base: q.base, places: q.places, keywords: q.keywords, held: q.held, search_id: null, role: q.role, titles: q.titles, batch: q.batch,
        rows: q.rows, domains: q.domains,
      }))
    : plan.queries.map((q) => ({
        text: q.text, base: q.base, places: q.places, keywords: q.keywords, held: q.held, search_id: null, ...(q.role ? { role: q.role, titles: q.titles } : {}),
      }));
  const filters = at
    ? {
        ...atCompaniesRunFilters({ effective, plan, parts: at.parts, version, link, tracks, recheckDays: at.recheckDays, queries: at.queries }),
        notes: at.notes,
        companies: { asked: at.asked.length, waiting: at.waiting.length, counts: at.counts },
      }
    : clayRunFilters({ effective, plan, version, link, tracks: kind === "people" ? tracks : null });
  const { rows: [run] } = await db.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, size_requested, table_id, companies_table_id, source_id, company_source_id, workspace_id,
                            queries, filters, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [id, tag, kind, mode, size, tableId, kind === "people" ? tables.companies : null, source.id, companySource?.id ?? null, workspaceId,
      JSON.stringify(queries), JSON.stringify(filters), createdBy]
  );
  if (at) {
    // Each company asked, once, with the domain sent: a round's roles are the ones asked so far and the client's
    // others still to ask (a new round: all of them).
    const order = at.parts.roles.map((r) => r.role);
    const byRow = new Map(at.companies.map((c) => [c.row_id, c]));
    /** @type {Map<number, { row_id: number, domain: string, total: number }>} */
    const asks = new Map();
    for (const q of at.queries) {
      q.rows.forEach((rowId, i) => {
        const c = byRow.get(rowId);
        const done = c?.resuming && Array.isArray(c.roles_done) ? c.roles_done : [];
        const total = done.length + order.filter((r) => !done.includes(r)).length;
        if (!asks.has(rowId)) asks.set(rowId, { row_id: rowId, domain: q.domains[i], total: Math.min(20, Math.max(1, total)) });
      });
    }
    const { rowCount } = await db.query(ASKS_START_SQL, [JSON.stringify([...asks.values()]), mode === "demo", normTag(tag), id]);
    if (rowCount !== asks.size) throw new Error(`A run-2 pull's asks rows: ${rowCount} of ${asks.size} written`);
  }
  return run;
}

/**
 * Starts a client's Clay pull, or says why not. `db` is a client inside the
 * caller's transaction; nothing is written unless a pull is queued.
 *
 * A Find People pull looks for `who`: "places" (run 1, the default) or
 * "companies" (run 2, "Find People from LinkedIn (Clay): at its companies";
 * see the head of this file). One people pull a client is open at a time,
 * whichever it is.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, mode: string, size: number, version?: string | null, createdBy?: string | null,
 *           clientRun?: { id: string, step: string } | null, worker?: (db: Db) => Promise<WorkerNow | null>, geo?: any, who?: string,
 *           atCompaniesTimeoutMs?: number, onCompaniesRead?: ((db: Db) => Promise<void>) | null }} opts
 *   version: the plan's version the page loaded (null: not checked, the worker's lead runs read the current rows); who:
 *   run 2's version is atCompaniesVersion's; atCompaniesTimeoutMs and onCompaniesRead: for the tests (the companies
 *   read's own time limit; a step between the read and the lock)
 * @returns {Promise<{ run: Record<string, any> } | { status: number, error: string, code: string, changed?: true, largest?: number | null }>}
 */
export async function startClayPull(db, opts) {
  const {
    tag, kind, mode, size, version = null, createdBy = null, clientRun = null, worker = clayWorkerNow, geo = null, who = "places",
    atCompaniesTimeoutMs = AT_COMPANIES_TIMEOUT_MS, onCompaniesRead = null,
  } = opts;
  if (!CLAY_KINDS.includes(kind)) return { status: 400, error: "kind must be companies or people", code: "kind" };
  if (!CLAY_KINDS_BUILT.includes(kind)) {
    return { status: 409, error: `${CLAY_LABELS[kind]} is not built yet, so nothing was started.`, code: "not_built" };
  }
  if (!CLAY_WHO.includes(who)) {
    return { status: 400, error: "who must be places (people living in the client's places) or companies (people at its own companies)", code: "who" };
  }
  if (who === "companies" && kind !== "people") {
    return { status: 400, error: "Only Find People from LinkedIn (Clay) can look at the client's own companies (who companies).", code: "who" };
  }
  const run2 = who === "companies";
  if (mode !== "live" && mode !== "demo") return { status: 400, error: "mode must be live or demo", code: "mode" };
  if (!Number.isInteger(size) || size < 1 || size > CLAY_SIZE_MAX) {
    return { status: 400, error: `size must be a whole number from 1 to ${fmt(CLAY_SIZE_MAX)}`, code: "size" };
  }
  await lockClayRuns(db, tag, kind);
  const { rows: settingRows } = await db.query(`SELECT key, value FROM enrich_settings`);
  const settings = settingsFrom(settingRows);
  const sw = claySwitchRefusal(settings, tag, kind, "started");
  if (sw) return { status: 409, error: sw.error, code: sw.code };
  // One open pull per client and kind: for people, run 1 and run 2 alike, and a count of the kind (C10 step 3) too: they
  // share the slot (the open one is named). An add (step 5) has its own slot: a pull starts beside it.
  const open = await openClayRun(db, tag, kind);
  if (open) return openRefusal(tag, kind, open, "started");
  const view = clayWorkerView(await worker(db));
  const m = modeRefusal(mode, view);
  if (m) return m;
  if (run2) {
    const w = atCompaniesWorkerRefusal(view.atCompanies);
    if (w) return { status: 409, error: w.error, code: w.code };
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
  const changed = () => ({
    status: 409, error: `${tag}'s Clay search changed since this page loaded it (its lists, places, keywords, rules or the query settings), so nothing was started.`,
    changed: /** @type {true} */ (true), code: "changed",
  });
  const people = await clayPlan(db, { tag, kind, settings, demo: mode === "demo", geo });
  const { effective, plan, version: now } = people;
  if (run2) {
    // Run 2: its own version, blockers and companies (run 1's blockers don't apply), then the held addresses of every
    // query, the companies' asks rows locked and checked, and the pull with its asks rows.
    const at = await atCompaniesPlan(db, {
      tag, settings, people, demo: mode === "demo", geo, size, held: "none", clientRunId: clientRun?.id ?? null, timeoutMs: atCompaniesTimeoutMs,
    });
    if (version !== null && version !== at.version) return changed();
    if (at.refusal) return at.refusal;
    if (onCompaniesRead) await onCompaniesRead(db);
    const moved = await atCompaniesMoved(db, { companies: at.companies, asked: at.asked, demo: mode === "demo" });
    if (moved) {
      return {
        status: 409,
        error: `${moved === 1 ? "One" : fmt(moved)} of ${tag}'s companies this pull would ask about ${moved === 1 ? "was" : "were"} settled while it was being made, so nothing was started. Start it again.`,
        code: "companies_changed",
      };
    }
    const queries = await atCompaniesHeld(db, { tag, peopleTableId: people.tableId, demo: mode === "demo", parts: at.parts, queries: at.queries });
    const run = await createClayRun(db, {
      tag, kind, mode, size, plan, effective, version: at.version, workspaceId, createdBy, clientRun, tracks: settings.people_tracks ?? null,
      atCompanies: { ...at, queries },
    });
    return { run };
  }
  if (version !== null && version !== now) return changed();
  if (plan.blockers.length) return { status: 400, error: plan.blockers.join(" "), code: "blocked" };
  if (!plan.queries.length) return { status: 400, error: "There is nothing to ask Clay, so nothing was started.", code: "blocked" };
  const run = await createClayRun(db, { tag, kind, mode, size, plan, effective, version: now, workspaceId, createdBy, clientRun, tracks: settings.people_tracks ?? null });
  return { run };
}

// ── Counts (C10 step 3): count first, then add ──────────────────────────────

/**
 * The client's open Clay pull or count of a kind (queued or running), if any: its id, run 2's phase and what it is for
 * (166's purpose, read through to_jsonb so this works before 166 too, when every row is a pull). A pull and a count of
 * a kind share the client's slot (166's clay_runs_one_open); an add (C10 step 5) has its own beside them
 * (clay_runs_one_open_add, openClayAdd), so a long paced add never holds up the next pull or count.
 *
 * @param {Db} db
 * @param {string} tag
 * @param {string} kind
 * @returns {Promise<{ id: string, phase: string | null, purpose: string } | null>}
 */
async function openClayRun(db, tag, kind) {
  const { rows } = await db.query(
    `SELECT r.id, r.filters ->> 'phase' AS phase, coalesce(to_jsonb(r) ->> 'purpose', 'pull') AS purpose
       FROM clay_runs r WHERE r.client_tag = $1 AND r.kind = $2 AND r.status IN ('queued', 'running')
        AND coalesce(to_jsonb(r) ->> 'purpose', 'pull') IN ('pull', 'count') LIMIT 1`,
    [tag, kind]
  );
  return rows[0] ?? null;
}

/**
 * The client's open Clay add of a kind (queued or running), if any (C10 step 5): one a client and kind at a time
 * (166's clay_runs_one_open_add). None before 166.
 *
 * @param {Db} db
 * @param {string} tag
 * @param {string} kind
 * @returns {Promise<{ id: string } | null>}
 */
async function openClayAdd(db, tag, kind) {
  const { rows } = await db.query(
    `SELECT r.id FROM clay_runs r
      WHERE r.client_tag = $1 AND r.kind = $2 AND r.status IN ('queued', 'running') AND coalesce(to_jsonb(r) ->> 'purpose', 'pull') = 'add' LIMIT 1`,
    [tag, kind]
  );
  return rows[0] ?? null;
}

/** The refusal for the client's open Clay row of the kind, naming it (a pull, run 2's pull or a count). Code pull_active either way. */
function openRefusal(tag, kind, open) {
  const going = kind === "people" && open.phase === "at_companies" ? CLAY_LABELS.peopleAtCompanies : CLAY_LABELS[kind];
  const noun = open.purpose === "count" ? "count" : open.purpose === "add" ? "add" : "pull";
  return { status: 409, error: `${tag} already has a ${going} ${noun} going. Cancel it or let it finish first.`, code: "pull_active" };
}

/** Whether clay_runs has 166's purpose column (a count needs it; the web lists pulls and counts apart by it, C10 step 4). */
export async function hasPurposeColumn(db) {
  const { rows: [r] } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.clay_runs') AND attname = 'purpose' AND NOT attisdropped) AS ok`
  );
  return r?.ok === true;
}

/**
 * The database's size and its WAL, in bytes, as the disk watcher reads them (pg_database_size, pg_ls_waldir), for a
 * count's disk line (refusals.mjs countDiskRefusal). The WAL is read only where the role may (pg_monitor, or a
 * superuser); otherwise walBytes is null and the database's own size is checked.
 *
 * @param {Db} db
 * @returns {Promise<{ bytes: number | null, walBytes: number | null }>}
 */
export async function databaseSize(db) {
  const { rows: [r] } = await db.query(
    `SELECT pg_database_size(current_database())::float8 AS bytes, has_function_privilege('pg_catalog.pg_ls_waldir()', 'EXECUTE') AS wal_ok`
  );
  const walBytes = r?.wal_ok ? Number((await db.query(`SELECT coalesce(sum(size), 0)::float8 AS wal FROM pg_ls_waldir()`)).rows[0]?.wal ?? 0) : null;
  return { bytes: r && r.bytes !== null ? Number(r.bytes) : null, walBytes };
}

/**
 * Makes a client's queued Clay count (C10 step 3, 166's purpose 'count'): today's plan of searches (its queries as a
 * pull's), its size its check-in, and in filters a pull's (clayRunFilters) and the count's own numbers (count: the
 * check-in, the ceiling, remake_max and search_max, the most it reads inside one search before it asks). It writes no
 * table, delivery or row: table_id (and for people companies_table_id) name the client's tables when it has them, only
 * so the count can see what the client holds. Inside the caller's transaction.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: "companies" | "people", mode: "live" | "demo", plan: any, effective: any, version: string,
 *           workspaceId: string | null, createdBy?: string | null, tracks?: any, count: import("../enrich/settings.mjs").ClayCount }} p
 */
async function createClayCount(db, { tag, kind, mode, plan, effective, version, workspaceId, createdBy = null, tracks = null, count }) {
  const tableId = await clayTableOf(db, tag, kind);
  const companiesTableId = kind === "people" ? await companiesTableOf(db, tag) : null;
  const queries = plan.queries.map((q) => ({
    text: q.text, base: q.base, places: q.places, keywords: q.keywords, held: q.held, search_id: null, ...(q.role ? { role: q.role, titles: q.titles } : {}),
  }));
  const filters = {
    ...clayRunFilters({ effective, plan, version, tracks: kind === "people" ? tracks : null }),
    count: { check_in: count.check_in, ceiling: count.ceiling, remake_max: count.remake_max, search_max: COUNT_SEARCH_MAX },
  };
  const { rows: [run] } = await db.query(
    `INSERT INTO clay_runs (client_tag, kind, mode, purpose, size_requested, table_id, companies_table_id, workspace_id, queries, filters, created_by)
     VALUES ($1, $2, $3, 'count', $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [tag, kind, mode, count.check_in, tableId, companiesTableId, workspaceId, JSON.stringify(queries), JSON.stringify(filters), createdBy]
  );
  return run;
}

/**
 * Starts a client's Clay count (C10 step 3), or says why not: a Find Companies or Find People (in its places) search
 * read into our own list, with no row written, so no enrichment, finder call or disk growth starts until a person adds
 * (step 5). `db` is a client inside the caller's transaction; nothing is written unless a count is queued. The checks a
 * pull's Start makes (startClayPull), in a count's words, and two of its own:
 *   - who: run 1 only (run 2's companies to ask are counted from our own tables, free);
 *   - 166 applied (clay_runs.purpose);
 *   - the switches, and the counts' own (clay_search.count.enabled and .tags, C10 step 4: off with no client until an
 *     admin switches counts on); one open pull or count of the client and kind (they share the slot);
 *   - the worker online, the pipeline's originals and the Clay searches, the key (demo: CLAY_DEMO), and its heartbeat
 *     listing clay_count (refusals.mjs countWorkerRefusal), so no older worker ever reads a count;
 *   - no phase 1 table, the originals loaded (an add writes rows they work), the client;
 *   - Clay: not paused, and its check-in (clay_search.count.check_in) within the room above the reserve;
 *   - the disk line: the database and its WAL under clay_search.count.disk_line_gib (refusals.mjs countDiskRefusal);
 *   - the plan's version and blockers.
 * Then createClayCount. Step 4's route (POST /api/clay/search/count) calls this.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, mode: string, version?: string | null, createdBy?: string | null,
 *           worker?: (db: Db) => Promise<WorkerNow | null>, geo?: any, who?: string,
 *           disk?: (db: Db) => Promise<{ bytes: number | null, walBytes?: number | null }> }} opts
 *   disk: the database's size (databaseSize; the tests hand in their own)
 * @returns {Promise<{ run: Record<string, any> } | { status: number, error: string, code: string, changed?: true, largest?: number | null }>}
 */
export async function startClayCount(db, opts) {
  const { tag, kind, mode, version = null, createdBy = null, worker = clayWorkerNow, geo = null, who = "places", disk = databaseSize } = opts;
  if (!CLAY_KINDS.includes(kind)) return { status: 400, error: "kind must be companies or people", code: "kind" };
  if (who !== "places") {
    return {
      status: 400,
      error: "Only Find Companies and Find People in its places are counted: the companies run 2 would ask about are counted from our own tables, with no Clay result used.",
      code: "who",
    };
  }
  if (mode !== "live" && mode !== "demo") return { status: 400, error: "mode must be live or demo", code: "mode" };
  if (!(await hasPurposeColumn(db))) {
    return { status: 409, error: "Clay counts need migration 166, which is not applied yet, so nothing was counted.", code: "not_migrated" };
  }
  await lockClayRuns(db, tag, kind);
  const { rows: settingRows } = await db.query(`SELECT key, value FROM enrich_settings`);
  const settings = settingsFrom(settingRows);
  const sw = claySwitchRefusal(settings, tag, kind, "counted") ?? countSwitchRefusal(settings, tag, "counted");
  if (sw) return { status: 409, error: sw.error, code: sw.code };
  const open = await openClayRun(db, tag, kind);
  if (open) return openRefusal(tag, kind, open);
  const view = clayWorkerView(await worker(db));
  const m = modeRefusal(mode, view, "count");
  if (m) return m;
  const w = countWorkerRefusal(view.count);
  if (w) return { status: 409, error: w.error, code: w.code };
  if (await hasRetiredV1(db, tag)) {
    return {
      status: 409,
      error: `${tag} still has a phase 1 (companies_v1) table, so nothing was counted: its pulls and counts wait until the owner decides what happens to it.`,
      code: "retired_v1",
    };
  }
  const variant = await variantFor(db, tag);
  const loaded = await originalsSummary(db, variant === "default" ? null : variant);
  if (!(variant === "default" ? loaded.default.complete : loaded.client?.complete)) {
    return {
      status: 409,
      error: "The Clay originals are not loaded, so nothing was counted (an add writes rows they work). They are loaded with scripts/enrich-seed-originals.mjs.",
      code: "originals_missing",
    };
  }
  if (!(await clientInfo(db, tag))) return { status: 404, error: `${tag} is not a client`, code: "not_client" };
  const c = settings.clay_search.count;
  const workspaceId = workspaceFor(mode, view);
  const q = workspaceId ? await readClayQuota(db, { workspaceId, demo: mode === "demo" }) : null;
  const state = clayStateRefusal({
    workerKey: mode === "demo" || view.key, workerCapable: view.capable, pause: q?.pause ?? null, quota: q?.quota ?? null, size: c.check_in,
    pct: settings.clay_search.reserve_pct, noun: "count",
  });
  if (state) return { status: 409, error: state.error, code: state.code, ...(state.code === "clay_quota" ? { largest: state.largest ?? null } : {}) };
  const full = countDiskRefusal(await disk(db), c.disk_line_gib);
  if (full) return { status: 409, error: full.error, code: full.code };
  const { effective, plan, version: now } = await clayPlan(db, { tag, kind, settings, demo: mode === "demo", geo });
  if (version !== null && version !== now) {
    return {
      status: 409, error: `${tag}'s Clay search changed since this page loaded it (its lists, places, keywords, rules or the query settings), so nothing was counted.`,
      changed: /** @type {true} */ (true), code: "changed",
    };
  }
  if (plan.blockers.length) return { status: 400, error: plan.blockers.join(" "), code: "blocked" };
  if (!plan.queries.length) return { status: 400, error: "There is nothing to ask Clay, so nothing was counted.", code: "blocked" };
  const run = await createClayCount(db, { tag, kind, mode, plan, effective, version: now, workspaceId, createdBy, tracks: settings.people_tracks ?? null, count: c });
  return { run };
}

/**
 * Reads a Clay pull or count under its client's Clay lock, the row locked (FOR UPDATE), with what it is for (purpose,
 * read through to_jsonb: a row before 166 is a pull) and whether a worker's slice still holds it (worked_now: its claim
 * within the lease, by the database's clock). Null when there is none.
 *
 * @param {Db} db
 * @param {string} id
 */
async function lockedClayRun(db, id) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows: [head] } = await db.query(`SELECT client_tag, kind FROM clay_runs WHERE id = $1`, [id]);
  if (!head) return null;
  await lockClayRuns(db, head.client_tag, head.kind);
  const { rows: [r] } = await db.query(
    `SELECT r.*, coalesce(to_jsonb(r) ->> 'purpose', 'pull') AS purpose_of,
            (r.claim_token IS NOT NULL AND r.claimed_at > now() - make_interval(mins => $2)) AS worked_now
       FROM clay_runs r WHERE r.id = $1 FOR UPDATE`,
    [id, CLAY_LEASE_MIN]
  );
  return r ?? null;
}

/**
 * Puts a Clay count or pull that stopped back in the queue (C10 step 3: Continue, and a count's Keep counting), or
 * says why not. The same row goes on (158's clay_runs_closed_finished allows it once finished_at is cleared): every
 * search it finished stays done, and the one it was on reads on while Clay keeps it (else, dropped, it is made again
 * from the top, as an expired search is). Its counters, records and progress are kept; its stop code, stop words,
 * error, tries and run of lost answers are cleared.
 *   - A count at its check-in (stop code check_in), stopped there by a person (by_you) or at its ceiling: its size is
 *     raised to the ceiling as set now (clay_search.count.ceiling), so it reads on to its ceiling with no more
 *     check-in (Keep counting is this, `keep`, and only at its check-in). Refused when it has used the ceiling.
 *   - Any other count reads on to its own most (its ceiling while its check-in is ahead, so it still asks there).
 *   - A pull reads on to its size (refused once it has used it).
 *   - A search Clay dropped too often (expired) may be made again; a count's search dropped past remake_max (remake)
 *     is made again even so: the person chose to.
 * Refused: an add, one still going, run 2 (its next pull carries each company on), one a lead run started (its run
 * has moved on), one whose every search was read to its end; then a Start's checks for what is left to read (the
 * switches, and for a count the counts' own (C10 step 4); one open pull or count of the client and kind, the worker and
 * clay_count, Clay's pause and some room above the reserve; a count, the disk line).
 *
 * @param {Db} db  a client inside the caller's transaction
 * @param {{ id: string, worker?: (db: Db) => Promise<WorkerNow | null>, keep?: boolean,
 *           disk?: (db: Db) => Promise<{ bytes: number | null, walBytes?: number | null }> }} opts
 * @returns {Promise<{ run: Record<string, any> } | { status: number, error: string, code: string }>}
 */
export async function continueClayRun(db, { id, worker = clayWorkerNow, keep = false, disk = databaseSize }) {
  const r = await lockedClayRun(db, id);
  if (!r) return { status: 404, error: "That Clay pull or count is not there.", code: "not_found" };
  const purpose = r.purpose_of;
  const count = purpose === "count";
  const noun = count ? "count" : "pull";
  if (purpose === "add") {
    return { status: 409, error: "An add is not continued: Add from its count again, and it takes what is left in the count's list.", code: "not_continued" };
  }
  const label = r.kind === "people" && r.filters?.phase === "at_companies" ? CLAY_LABELS.peopleAtCompanies : CLAY_LABELS[/** @type {"companies" | "people"} */ (r.kind)];
  if (r.status === "queued" || r.status === "running") return { status: 409, error: `This ${label} ${noun} is still going.`, code: "going" };
  // Cancelled while a worker was mid-page: its slice writes that page and lets go first (a claim older than the lease is
  // a worker that died; Continue lets it go, and the next slice counts its page in flight).
  if (r.worked_now === true) {
    return { status: 409, error: `This ${label} ${noun} is still finishing the page it was on. Try again in a minute.`, code: "finishing" };
  }
  if (!count && r.filters?.phase === "at_companies") {
    return { status: 409, error: `A ${CLAY_LABELS.peopleAtCompanies} pull is not continued: a new one carries each company on where this one left off.`, code: "run2" };
  }
  if (r.filters?.[CLIENT_RUN_FILTER_KEY]) {
    return { status: 409, error: `This ${noun} belongs to a lead run, so it is not continued here: its run has moved on.`, code: "client_run" };
  }
  const p = r.progress && typeof r.progress === "object" ? r.progress : {};
  const queries = Array.isArray(r.queries) ? r.queries.length : 0;
  const qi = Math.max(0, Math.floor(Number(p.query) || 0));
  if (qi >= queries) {
    return { status: 409, error: `Every search of this ${noun} was read to its end, so there is nothing more for it to read: a new ${noun} reads them again from the top.`, code: "read_to_end" };
  }
  const code = typeof p.stop_code === "string" ? p.stop_code : null;
  const used = Number(r.fetched) + Number(r.lost_results);
  const { rows: settingRows } = await db.query(`SELECT key, value FROM enrich_settings`);
  const settings = settingsFrom(settingRows);
  let size = Number(r.size_requested);
  let filters = r.filters ?? {};
  if (count) {
    if (keep && code !== "check_in") return { status: 409, error: "This count is not waiting at its check-in, so there is nothing to keep counting.", code: "not_at_check_in" };
    if (keep || code === "check_in" || code === "by_you" || code === "ceiling") {
      const ceiling = settings.clay_search.count.ceiling;
      if (ceiling <= used) {
        return { status: 409, error: `This count has used ${fmt(used)} of Clay's search results, and one count reads at most ${fmt(ceiling)} (a setting), so nothing more was counted.`, code: "at_ceiling" };
      }
      size = ceiling;
      filters = { ...filters, count: { ...(filters.count && typeof filters.count === "object" ? filters.count : {}), ceiling } };
    } else if (used >= countMost(r)) {
      return { status: 409, error: `This count has used ${fmt(used)} of Clay's search results, the most it reads, so nothing more was counted.`, code: "at_ceiling" };
    }
  } else if (used >= size) {
    return { status: 409, error: `This pull has read its size (${fmt(size)}), so there is nothing more for it to read: a new pull reads more.`, code: "at_size" };
  }
  const sw = claySwitchRefusal(settings, r.client_tag, r.kind, "continued") ?? (count ? countSwitchRefusal(settings, r.client_tag, "continued") : null);
  if (sw) return { status: 409, error: sw.error, code: sw.code };
  const open = await openClayRun(db, r.client_tag, r.kind);
  if (open) return openRefusal(r.client_tag, r.kind, open);
  const view = clayWorkerView(await worker(db));
  const m = modeRefusal(r.mode, view, noun, "continued");
  if (m) return m;
  const w = countWorkerRefusal(view.count, "continued");
  if (w) return { status: 409, error: w.error, code: w.code };
  const workspaceId = r.workspace_id ?? workspaceFor(r.mode, view);
  const q = workspaceId ? await readClayQuota(db, { workspaceId, demo: r.mode === "demo" }) : null;
  const state = clayStateRefusal({
    workerKey: r.mode === "demo" || view.key, workerCapable: view.capable, pause: q?.pause ?? null, quota: q?.quota ?? null, size: 1,
    pct: settings.clay_search.reserve_pct, noun, what: "continued",
  });
  if (state) return { status: 409, error: state.error, code: state.code };
  if (count) {
    const full = countDiskRefusal(await disk(db), settings.clay_search.count.disk_line_gib, "continued");
    if (full) return { status: 409, error: full.error, code: full.code };
  }
  // What it goes on from: its stop code and any wait gone, the run of lost answers begun again, how often it was
  // continued; a search Clay dropped too often (or, for a count, past remake_max) may be made again.
  const { stop_code: _code, waiting: _waiting, ...rest } = p;
  void _code;
  void _waiting;
  const again = code === "expired" || code === "remake";
  const remade = { ...(p.remade && typeof p.remade === "object" ? p.remade : {}) };
  if (again) delete remade[qi];
  const progress = {
    ...rest, lost_in_row: 0, continued: Math.max(0, Math.floor(Number(p.continued) || 0)) + 1, ...(again ? { remade } : {}), ...(count && again ? { remake_ok: qi } : {}),
  };
  const { rows: [run] } = await db.query(
    `UPDATE clay_runs SET status = 'queued', finished_at = NULL, stop_reason = NULL, last_error = NULL, attempts = 0, next_try_at = now(),
            claim_token = NULL, claimed_at = NULL, size_requested = $2, filters = $3::jsonb, progress = $4::jsonb
      WHERE id = $1 AND status IN ('stopped', 'cancelled', 'error', 'done') RETURNING *`,
    [r.id, size, JSON.stringify(filters), JSON.stringify(progress)]
  );
  return run ? { run } : { status: 409, error: `This ${noun} changed while it was being continued. Try again.`, code: "changed" };
}

/**
 * A count waiting at its check-in, stopped there by a person ("Stop here", C10 step 3): its stop code becomes by_you and
 * its words say so. What it counted stays in the list (an add, step 5, writes it), and Continue still reads on to its
 * ceiling. Refused for anything else.
 *
 * @param {Db} db  a client inside the caller's transaction
 * @param {{ id: string }} p
 * @returns {Promise<{ run: Record<string, any> } | { status: number, error: string, code: string }>}
 */
export async function stopCountHere(db, { id }) {
  const r = await lockedClayRun(db, id);
  if (!r || !isClayCount({ purpose: r.purpose_of })) return { status: 404, error: "That Clay count is not there.", code: "not_found" };
  if (r.status !== "stopped" || r.progress?.stop_code !== "check_in") {
    return { status: 409, error: "This count is not waiting at its check-in, so there is nothing to stop.", code: "not_at_check_in" };
  }
  const progress = { ...r.progress, stop_code: "by_you" };
  const { rows: [run] } = await db.query(
    `UPDATE clay_runs SET stop_reason = $2, progress = $3::jsonb WHERE id = $1 AND status = 'stopped' RETURNING *`,
    [r.id, countStopWords({ ...r, progress }, "by_you"), JSON.stringify(progress)]
  );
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

/** A whole number a pull keeps at a jsonb path of one of its columns, 0 when it keeps none there. */
const runCount = (/** @type {string} */ col, /** @type {string} */ path) =>
  `CASE WHEN jsonb_typeof(r.${col} #> '${path}') = 'number' THEN (r.${col} #>> '${path}')::numeric::int ELSE 0 END`;
/** A run-2 pull's roles, in the order it asks them (filters.parts.roles), or none. */
const RUN_ROLES = `CASE WHEN jsonb_typeof(r.filters #> '{parts,roles}') = 'array' THEN r.filters #> '{parts,roles}' ELSE '[]'::jsonb END`;
/**
 * Run 2's own counts, as the Find People sheet lists its pulls (null for any other pull): the companies it asks about
 * (filters.companies.asked, written at its Start; null when it has none), the companies someone new was written under,
 * those settled with every role asked and nobody written, and the web addresses Clay refused (progress.at, counted in
 * the page statements), the people Clay returned at none of the companies asked about (progress.skipped_why.
 * other_company: not written, each still a result), the client's roles it asks, and the role it is on (its key, its
 * label and its place in that order, from 1). Small numbers only: nothing here grows with the pull.
 */
const AT_RUN_FIELD = `CASE WHEN r.kind = 'people' AND r.filters ->> 'phase' = 'at_companies' THEN jsonb_build_object(
    'companies', CASE WHEN jsonb_typeof(r.filters #> '{companies,asked}') = 'number' THEN (r.filters #>> '{companies,asked}')::numeric::int END,
    'found', ${runCount("progress", "{at,found}")},
    'settled', ${runCount("progress", "{at,settled}")},
    'refused', ${runCount("progress", "{at,refused}")},
    'other_company', ${runCount("progress", "{skipped_why,other_company}")},
    'roles', jsonb_array_length(${RUN_ROLES}),
    'role', (SELECT jsonb_build_object('key', e.v ->> 'role', 'label', e.v ->> 'label', 'at', e.n)
               FROM jsonb_array_elements(${RUN_ROLES}) WITH ORDINALITY AS e(v, n)
              WHERE e.v ->> 'role' = r.progress #>> '{at,role}' LIMIT 1)) END`;

/** What a pull keeps in its progress by query (read, ended: keyed by the query's place from 0), or null when it keeps none. */
const runByQuery = (/** @type {string} */ key) => `CASE WHEN jsonb_typeof(r.progress -> '${key}') = 'object' THEN r.progress -> '${key}' END`;
/**
 * Run 1's job types (Find People in its places: one query or more a role, read in the client's order): each query's
 * role, and its words as the pull was planned (filters.sent.roles), in the queries' order. Null for any other pull.
 */
const QUERY_ROLES_FIELD = `CASE WHEN r.kind = 'people' AND r.filters ->> 'phase' IS DISTINCT FROM 'at_companies' THEN (
    SELECT coalesce(jsonb_agg(jsonb_build_object('role', q.v ->> 'role', 'label', (
             SELECT s.v ->> 'label'
               FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.filters #> '{sent,roles}') = 'array' THEN r.filters #> '{sent,roles}' ELSE '[]'::jsonb END) AS s(v)
              WHERE s.v ->> 'role' = q.v ->> 'role' LIMIT 1)) ORDER BY q.n), '[]'::jsonb)
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.queries) = 'array' THEN r.queries ELSE '[]'::jsonb END) WITH ORDINALITY AS q(v, n)) END`;

/**
 * The fields a pull is listed with (clay_runs r, user_profiles up). phase: "at_companies" for run 2 ("Find People
 * from LinkedIn (Clay): at its companies"), else null; at: run 2's own counts (AT_RUN_FIELD), else null; read and
 * ended: the results each query read and why each search ended (progress.read and progress.ended, keyed by the
 * query's place from 0; null while there are none), so the sheet can say whether Clay has more; query_roles: run 1's
 * job types (QUERY_ROLES_FIELD), else null. Only the web lists pulls with these (clayRunsFor and the Start's answer).
 */
export const CLAY_RUN_FIELDS = `r.id, r.client_tag, r.kind, r.mode, r.status, r.size_requested, r.table_id, r.workspace_id,
  r.fetched, r.written, r.already_held, r.seen_before, r.over_room, r.skipped, r.lost_results, r.attempts, r.next_try_at,
  r.stop_reason, r.last_error, r.created_at, r.started_at, r.finished_at, jsonb_array_length(r.queries) AS queries,
  coalesce((r.progress ->> 'query')::int, 0) AS query_at, r.progress -> 'waiting' AS waiting, r.filters ->> 'phase' AS phase,
  ${AT_RUN_FIELD} AS at,
  ${runByQuery("read")} AS read, ${runByQuery("ended")} AS ended, ${QUERY_ROLES_FIELD} AS query_roles,
  up.full_name AS created_by_name`;

/**
 * A client's newest pulls of a kind: pulls only (166's purpose 'pull'; before 166 every row is one). Its counts are
 * the count card's (clayCountsFor, C10 step 4), and an add is step 5's.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, limit?: number }} p
 */
export async function clayRunsFor(db, { tag, kind, limit = CLAY_RUNS_SHOWN }) {
  const pullsOnly = (await hasPurposeColumn(db)) ? `AND r.purpose = 'pull'` : "";
  const { rows } = await db.query(
    `SELECT ${CLAY_RUN_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND r.kind = $2 ${pullsOnly} ORDER BY r.created_at DESC LIMIT $3`,
    [tag, kind, Math.max(1, Math.min(50, limit))]
  );
  return rows;
}

// ── The count card (C10 step 4): what the web shows of a count ──────────────

/**
 * The fields a count is listed with on the count card (clay_runs r, user_profiles up): its counters; its progress
 * whole (small: at most 100 searches' entries; count.mjs countCardOf reads it, and the card its read, ended and
 * waiting); its own numbers (filters.count, as count_numbers); the room at a company a people count kept
 * (per_company); run 1's job types (query_roles, as a pull's); how many searches it holds and the one it is on. Never
 * its queries' text. Only the web lists counts with these.
 */
export const CLAY_COUNT_FIELDS = `r.id, r.client_tag, r.kind, r.mode, r.status, r.size_requested, r.table_id, r.workspace_id,
  r.fetched, r.already_held, r.seen_before, r.over_room, r.skipped, r.lost_results, r.attempts, r.next_try_at,
  r.stop_reason, r.last_error, r.created_at, r.started_at, r.finished_at, jsonb_array_length(r.queries) AS queries,
  coalesce((r.progress ->> 'query')::int, 0) AS query_at, r.progress, r.filters -> 'count' AS count_numbers,
  CASE WHEN jsonb_typeof(r.filters -> 'people_per_company') = 'number' THEN (r.filters ->> 'people_per_company')::numeric::int END AS per_company,
  ${QUERY_ROLES_FIELD} AS query_roles, up.full_name AS created_by_name`;

/**
 * A client's newest counts of a kind (C10 step 4), newest first (the count card shows the newest); none before 166.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, limit?: number }} p
 */
export async function clayCountsFor(db, { tag, kind, limit = 1 }) {
  if (!(await hasPurposeColumn(db))) return [];
  const { rows } = await db.query(
    `SELECT ${CLAY_COUNT_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND r.kind = $2 AND r.purpose = 'count' ORDER BY r.created_at DESC LIMIT $3`,
    [tag, kind, Math.max(1, Math.min(10, limit))]
  );
  return rows;
}

/**
 * One count as the count card lists it, by its id, or null (none, or not a count; none before 166).
 *
 * @param {Db} db
 * @param {string} id
 */
export async function clayCountById(db, id) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || !(await hasPurposeColumn(db))) return null;
  const { rows } = await db.query(
    `SELECT ${CLAY_COUNT_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by WHERE r.id = $1 AND r.purpose = 'count'`,
    [id]
  );
  return rows[0] ?? null;
}

/** The examples a count's card shows, read free from its list (no Clay call). */
export const COUNT_EXAMPLES = 5;

/**
 * @typedef {{ name: string, website: string, office: string, employees: string, industry: string }} CountCompanyExample
 * @typedef {{ name: string, title: string, company: string, place: string }} CountPersonExample
 */

/**
 * A counted record as the count card shows it, from the record Clay gave (clay_records.record), as a row would hold
 * it: a company's name, website, head office ("City, State"), employees and industry; a person's name, job title and
 * company (the job they were matched on) and where they live. Text only; "" where Clay gave nothing.
 *
 * @param {"companies" | "people"} kind
 * @param {Record<string, any> | null | undefined} record
 * @returns {CountCompanyExample | CountPersonExample}
 */
export function countExampleOf(kind, record) {
  if (kind === "people") {
    const so = personSourceObject(record);
    return { name: so.name, title: so.latest_experience_title, company: so.latest_experience_company, place: so.location_name };
  }
  const c = clayCompanyInputs(record ?? {}, { runId: "", clientTag: "" });
  const o = headOfficeOf(record?.location, record?.country);
  return {
    name: c.company ?? "",
    website: c.website ?? "",
    office: o ? [o.city, o.state].filter(Boolean).join(", ") || o.country : "",
    employees: c.employees ?? "",
    industry: c.industry ?? "",
  };
}

/**
 * A few of the records a count counted (new to the client, no row made for them yet), read free from its own list
 * (clay_client_records joined to the record Clay gave, by 166's counted records' index), the newest first, as the
 * count card shows them (countExampleOf). Only the count's own: a record a later pull wrote has left its list.
 *
 * @param {Db} db
 * @param {{ id: string, tag: string, kind: "companies" | "people", demo: boolean, limit?: number }} p
 */
export async function clayCountExamples(db, { id, tag, kind, demo, limit = COUNT_EXAMPLES }) {
  const { rows } = await db.query(
    `SELECT g.record FROM clay_client_records k
       JOIN clay_records g ON g.kind = k.kind AND g.clay_id = k.clay_id AND g.demo = k.demo
      WHERE k.client_tag = $1 AND k.kind = $2 AND k.demo = $3 AND k.outcome = 'counted' AND k.row_id IS NULL AND k.last_run_id = $4
      ORDER BY k.last_seen_at DESC, k.clay_id
      LIMIT $5`,
    [tag, kind, demo === true, id, Math.max(1, Math.min(20, Math.floor(Number(limit) || COUNT_EXAMPLES)))]
  );
  return rows.map((r) => countExampleOf(kind, r.record));
}

/** The most time the count card's read of a people count's companies may take (it is never read as none). */
export const COUNT_COMPANIES_TIMEOUT_MS = 3_000;

/**
 * The companies a people count's people work at (each once, by the company key the count kept), and those the
 * client's Companies table has no row for yet: none with its web address (any source), and none a Clay people pull
 * built for that company. An add would build those (step 5), as a people pull does. $1 the client, $2 demo, $3 the
 * count, $4 the client's Companies table (null: none yet, so every company is new).
 */
const COUNT_COMPANIES_SQL = `
  WITH k AS (
    SELECT company_key, max(domain) AS domain FROM clay_client_records
     WHERE client_tag = $1 AND kind = 'people' AND demo = $2 AND last_run_id = $3 AND outcome = 'counted' AND row_id IS NULL
       AND company_key IS NOT NULL
     GROUP BY company_key
  ), d AS (
    SELECT DISTINCT c.value #>> '{}' AS domain FROM enrich_cells c
     WHERE $4::uuid IS NOT NULL AND c.table_id = $4::uuid AND c.column_key = 'domain' AND c.status = 'done'
       AND c.value #>> '{}' IN (SELECT k.domain FROM k WHERE k.domain IS NOT NULL)
  ), b AS (
    SELECT r.row_key FROM enrich_rows r
     WHERE $4::uuid IS NOT NULL AND r.table_id = $4::uuid AND r.row_key IN (SELECT 'clay-co:' || k.company_key FROM k)
  )
  SELECT count(*)::int AS companies, count(*) FILTER (WHERE d.domain IS NULL AND b.row_key IS NULL)::int AS new_companies
    FROM k LEFT JOIN d ON d.domain = k.domain LEFT JOIN b ON b.row_key = 'clay-co:' || k.company_key`;

/**
 * The companies a people count's people work at, and how many the client doesn't have yet (COUNT_COMPANIES_SQL), read
 * within its own time limit (companies.mjs rowsWithin: a savepoint in the caller's transaction); null when it ran past
 * it ("not counted in time", never read as none).
 *
 * @param {Db} db
 * @param {{ id: string, tag: string, demo: boolean, timeoutMs?: number }} p
 * @returns {Promise<{ companies: number, new: number } | null>}
 */
export async function clayCountCompanies(db, { id, tag, demo, timeoutMs = COUNT_COMPANIES_TIMEOUT_MS }) {
  const table = await companiesTableOf(db, tag);
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 1 ? Math.floor(Number(timeoutMs)) : COUNT_COMPANIES_TIMEOUT_MS;
  const rows = await rowsWithin(db, COUNT_COMPANIES_SQL, [tag, demo === true, id, table], ms);
  if (!rows) return null;
  return { companies: Number(rows[0]?.companies ?? 0), new: Number(rows[0]?.new_companies ?? 0) };
}

/**
 * Cancels a queued or running pull or count: nothing more is asked of Clay
 * after the page in flight, which is still written (Clay counted it). A pull's
 * delivery gets its counts now; a count keeps what it counted in the list
 * (Continue reads on). Answers the row (with what it is for, `purpose`, and a
 * count's new records so far, `counted`), or null when it is not open.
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
      RETURNING id, client_tag, kind, fetched, written, source_id, company_source_id, coalesce(to_jsonb(clay_runs) ->> 'purpose', 'pull') AS purpose,
                CASE WHEN jsonb_typeof(progress -> 'counted') = 'number' THEN (progress ->> 'counted')::numeric::int ELSE 0 END AS counted,
                CASE WHEN jsonb_typeof(progress -> 'taken') = 'number' THEN (progress ->> 'taken')::numeric::int ELSE 0 END AS taken,
                CASE WHEN jsonb_typeof(progress -> 'companies_made') = 'number' THEN (progress ->> 'companies_made')::numeric::int ELSE 0 END AS companies_made`,
    [id]
  );
  if (!r) return null;
  // An add's (C10 step 5) delivery received the records it took from its count's list (it reads no Clay result), and a
  // people add's second one the company rows it built; a pull's, the results it read.
  const add = r.purpose === "add";
  if (r.source_id) await db.query(`UPDATE enrich_sources SET received = $2, created = $3 WHERE id = $1`, [r.source_id, add ? r.taken : r.fetched, r.written]);
  if (add && r.company_source_id) {
    await db.query(`UPDATE enrich_sources SET received = $2, created = $2 WHERE id = $1`, [r.company_source_id, r.companies_made]);
  }
  return r;
}

// ── Adds (C10 step 5): Add from the count ───────────────────────────────────

/**
 * The most records one Add N asks for: a count's most (its size is the smaller of N and what is left). Add all's size is
 * what is left in its count's list at its Start, never more.
 */
export const CLAY_ADD_SIZE_MAX = CLAY_COUNT_SIZE_MAX;
/** The Add N the count card offers beside Add all on Find Companies (C10's words: "Add 1,000 now"). */
export const CLAY_ADD_SOME = 1_000;
/** The most time the count card's read of what is left in a count's list may take (it is never read as none). */
export const COUNT_LEFT_TIMEOUT_MS = 3_000;

/**
 * Why the worker can't run a Clay add now, or null (C10 step 5): online, running the pipeline and the Clay searches, and
 * its heartbeat listing clay_add. No Clay key and no CLAY_DEMO: an add asks Clay nothing, so a demo count's made-up
 * records are added as a live count's are.
 *
 * @param {ReturnType<typeof clayWorkerView>} view
 * @returns {{ status: 409, error: string, code: string } | null}
 */
export function addModeRefusal(view) {
  if (!view.online) return { status: 409, error: "Adds can't start yet: the service that runs them is off, so nothing was added.", code: "worker_offline" };
  if (!view.pipeline) {
    return {
      status: 409, error: "The worker that is running doesn't run the pipeline's Clay originals yet, so nothing was added. Deploy the latest worker first.", code: "worker_old",
    };
  }
  if (!view.capable) {
    return { status: 409, error: "The worker that is running can't do Clay searches yet, so nothing was added. Deploy the latest worker first.", code: "worker_clay" };
  }
  const w = addWorkerRefusal(view.add);
  return w ? { status: 409, error: w.error, code: w.code } : null;
}

/**
 * The records still in a count's list (C10 step 5): counted (new to the client), no row made for them yet, and the
 * count the last run to see them (a later pull, count or add that took one has taken it out). By 166's counted index.
 * $1 the client, $2 the kind, $3 demo, $4 the count.
 */
const COUNT_LEFT_SQL = `
  SELECT count(*)::int AS n FROM clay_client_records
   WHERE client_tag = $1 AND kind = $2 AND demo = $3 AND outcome = 'counted' AND row_id IS NULL AND last_run_id = $4::uuid`;

/**
 * How many records are still in a count's list (COUNT_LEFT_SQL): what Add all would take now. With `timeoutMs` it is
 * read within that limit (companies.mjs rowsWithin: a savepoint in the caller's transaction) and is null when it ran
 * past it (never read as none); without, it is read whole (an add's Start).
 *
 * @param {Db} db
 * @param {{ id: string, tag: string, kind: "companies" | "people", demo: boolean, timeoutMs?: number | null }} p
 * @returns {Promise<number | null>}
 */
export async function clayCountLeft(db, { id, tag, kind, demo, timeoutMs = null }) {
  const params = [tag, kind, demo === true, id];
  if (timeoutMs === null) return Number((await db.query(COUNT_LEFT_SQL, params)).rows[0]?.n ?? 0);
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 1 ? Math.floor(Number(timeoutMs)) : COUNT_LEFT_TIMEOUT_MS;
  const rows = await rowsWithin(db, COUNT_LEFT_SQL, params, ms);
  return rows ? Number(rows[0]?.n ?? 0) : null;
}

/**
 * Makes a client's queued Clay add from a count (C10 step 5, 166's purpose 'add'): the client's tables made or compiled
 * (as a pull's Start makes them), its delivery ("Find Companies from LinkedIn (Clay)" or "Find People from LinkedIn
 * (Clay)", and a people add's second one for the company rows it builds), its size (`size` null, Add all: what is left
 * in the list now, as a number, so the records its count lists later, by Keep counting or Continue, mostly wait for the next Add, and the
 * manager gets no more than the "Add all N" asked; Add N: N, at most what is left), no query (it asks Clay nothing) and
 * in filters its count's (the keyword union every row's rule check reads, a people count's tracks and room), less the
 * count's own numbers, with `add`: the count it takes from, whether it is Add all (its words say so) and what was left
 * in the list when it started (its words' "of N"). Its workspace is its count's. Inside the caller's transaction.
 *
 * @param {Db} db
 * @param {{ count: Record<string, any>, size: number | null, left: number, createdBy?: string | null }} p
 */
async function createClayAdd(db, { count, size: asked, left, createdBy = null }) {
  const tag = count.client_tag;
  const kind = /** @type {"companies" | "people"} */ (count.kind);
  const mode = count.mode;
  const all = asked === null;
  const size = asked === null ? left : Math.min(asked, left);
  await lockPipelineTables(db, tag);
  const tables = await ensurePipelineTables(db, tag);
  const { rows: [{ id }] } = await db.query(`SELECT gen_random_uuid() AS id`);
  const madeUp = mode === "demo" ? (kind === "people" ? " (made-up people)" : " (made-up companies)") : "";
  const meta = JSON.stringify({ clay_run_id: id, mode, size, add: { count_id: count.id } });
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
  const kept = count.filters && typeof count.filters === "object" ? { ...count.filters } : {};
  delete kept.count;
  const filters = { ...kept, add: { count_id: count.id, all, left } };
  const { rows: [run] } = await db.query(
    `INSERT INTO clay_runs (id, client_tag, kind, mode, purpose, size_requested, table_id, companies_table_id, source_id, company_source_id, workspace_id,
                            queries, filters, created_by)
     VALUES ($1, $2, $3, $4, 'add', $5, $6, $7, $8, $9, $10, '[]'::jsonb, $11, $12) RETURNING *`,
    [id, tag, kind, mode, size, tableId, kind === "people" ? tables.companies : null, source.id, companySource?.id ?? null, count.workspace_id ?? null,
      JSON.stringify(filters), createdBy]
  );
  return run;
}

/**
 * Starts a Clay add (C10 step 5: Add from the count), or says why not. A count kept every record it read in our own
 * list and wrote no row; an add writes the records still in that list (counted, no row, the count the last run to see
 * them) as rows, through the worker's Clay loop (runs.mjs advanceAdd), asking Clay nothing: it uses no Clay search
 * result. `size` null is Add all (as many as are left in the count's list now: what the count lists later, by Keep
 * counting or Continue, mostly waits for the next Add), else Add N (at most N; the rest stays counted for the next Add). `db` is
 * a client inside the caller's transaction; nothing is written unless the add is queued. The checks, in order:
 *   - the size: a whole number from 1 to 1,000,000, or all (400 size); 166 applied (not_migrated);
 *   - the count: there and a count (404 not_found), and stopped: one still going is refused (going);
 *   - under the client's Clay lock, the switches: a count's (the pipelines its kind needs, the Clay searches, and the
 *     counts' own switch and client list);
 *   - one open add of the client and kind (166's clay_runs_one_open_add: add_active); a pull or count going doesn't
 *     hold it back, since an add asks Clay nothing;
 *   - the worker (addModeRefusal: online, the pipeline, the Clay searches, and its heartbeat listing clay_add);
 *   - no phase 1 table, the originals loaded (they work the rows an add writes), the client;
 *   - the disk line (refusals.mjs addDiskRefusal: the database and its WAL under clay_search.count.disk_line_gib, and
 *     its size read: never added blind);
 *   - something left in the count's list (nothing_left).
 * Then createClayAdd. The route (POST /api/clay/search/add) calls this. Answers the add and what was left in the list.
 *
 * @param {Db} db
 * @param {{ id: string, size?: number | null, createdBy?: string | null, worker?: (db: Db) => Promise<WorkerNow | null>,
 *           disk?: (db: Db) => Promise<{ bytes: number | null, walBytes?: number | null }> }} opts
 *   disk: the database's size (databaseSize; the tests hand in their own)
 * @returns {Promise<{ run: Record<string, any>, left: number } | { status: number, error: string, code: string }>}
 */
export async function startClayAdd(db, { id, size = null, createdBy = null, worker = clayWorkerNow, disk = databaseSize }) {
  if (size !== null && (!Number.isInteger(size) || size < 1 || size > CLAY_ADD_SIZE_MAX)) {
    return { status: 400, error: `size must be a whole number from 1 to ${fmt(CLAY_ADD_SIZE_MAX)}, or all`, code: "size" };
  }
  if (!(await hasPurposeColumn(db))) {
    return { status: 409, error: "Adding needs migration 166, which is not applied yet, so nothing was added.", code: "not_migrated" };
  }
  const r = await lockedClayRun(db, id);
  if (!r || r.purpose_of !== "count") return { status: 404, error: "That Clay count is not there.", code: "not_found" };
  const tag = r.client_tag;
  const kind = /** @type {"companies" | "people"} */ (r.kind);
  const label = CLAY_LABELS[kind];
  if (r.status === "queued" || r.status === "running") {
    return { status: 409, error: `This ${label} count is still going, so nothing was added. Add what it counted once it stops.`, code: "going" };
  }
  const settings = settingsFrom((await db.query(`SELECT key, value FROM enrich_settings`)).rows);
  const sw = claySwitchRefusal(settings, tag, kind, "added") ?? countSwitchRefusal(settings, tag, "added");
  if (sw) return { status: 409, error: sw.error, code: sw.code };
  if (await openClayAdd(db, tag, kind)) {
    return { status: 409, error: `${tag} already has a ${label} add going, so nothing was added. Stop it or let it finish first.`, code: "add_active" };
  }
  const m = addModeRefusal(clayWorkerView(await worker(db)));
  if (m) return m;
  if (await hasRetiredV1(db, tag)) {
    return {
      status: 409,
      error: `${tag} still has a phase 1 (companies_v1) table, so nothing was added: its adds wait until the owner decides what happens to it.`,
      code: "retired_v1",
    };
  }
  const variant = await variantFor(db, tag);
  const loaded = await originalsSummary(db, variant === "default" ? null : variant);
  if (!(variant === "default" ? loaded.default.complete : loaded.client?.complete)) {
    return {
      status: 409,
      error: "The Clay originals are not loaded, so nothing was added (they work the rows an add writes). They are loaded with scripts/enrich-seed-originals.mjs.",
      code: "originals_missing",
    };
  }
  if (!(await clientInfo(db, tag))) return { status: 404, error: `${tag} is not a client`, code: "not_client" };
  const full = addDiskRefusal(await disk(db), settings.clay_search.count.disk_line_gib);
  if (full) return { status: 409, error: full.error, code: full.code };
  const left = await clayCountLeft(db, { id: r.id, tag, kind, demo: r.mode === "demo" });
  if (!left) {
    return {
      status: 409,
      error: "Nothing is left in this count's list, so nothing was added: every record it counted has a row now (added, or taken by a pull since).",
      code: "nothing_left",
    };
  }
  const run = await createClayAdd(db, { count: r, size, left, createdBy });
  return { run, left };
}

/**
 * The fields an add is listed with on the count card (clay_runs r, user_profiles up; C10 step 5): its counters, its
 * progress whole (small: what it took, its pages, why it skipped, the company rows it built, why it waits, how it
 * ended), its filters' `add` (the count it takes from, Add all, what was left when it started) and its delivery (its
 * rows' source). Only the web lists adds with these.
 */
export const CLAY_ADD_FIELDS = `r.id, r.client_tag, r.kind, r.mode, r.status, r.size_requested, r.table_id, r.source_id,
  r.written, r.already_held, r.seen_before, r.over_room, r.skipped, r.attempts, r.next_try_at,
  r.stop_reason, r.last_error, r.created_at, r.started_at, r.finished_at, r.progress, r.filters -> 'add' AS add,
  up.full_name AS created_by_name`;

/**
 * A client's newest adds of a kind (C10 step 5), newest first; only one count's when `countId` is given; none before 166.
 *
 * @param {Db} db
 * @param {{ tag: string, kind: string, countId?: string | null, limit?: number }} p
 */
export async function clayAddsFor(db, { tag, kind, countId = null, limit = 1 }) {
  if (!(await hasPurposeColumn(db))) return [];
  const { rows } = await db.query(
    `SELECT ${CLAY_ADD_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by
      WHERE r.client_tag = $1 AND r.kind = $2 AND r.purpose = 'add' AND ($3::text IS NULL OR r.filters -> 'add' ->> 'count_id' = $3::text)
      ORDER BY r.created_at DESC LIMIT $4`,
    [tag, kind, countId, Math.max(1, Math.min(10, limit))]
  );
  return rows;
}

/**
 * One add as the count card lists it, by its id, or null (none, or not an add; none before 166).
 *
 * @param {Db} db
 * @param {string} id
 */
export async function clayAddById(db, id) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || !(await hasPurposeColumn(db))) return null;
  const { rows } = await db.query(
    `SELECT ${CLAY_ADD_FIELDS} FROM clay_runs r LEFT JOIN user_profiles up ON up.id = r.created_by WHERE r.id = $1 AND r.purpose = 'add'`,
    [id]
  );
  return rows[0] ?? null;
}

/**
 * How far an add's rows have gone (C10 step 5): its delivery's rows (the People rows for people) through their first
 * steps (done, waiting or error), by enrich_rows' source and status index. Null with no delivery.
 *
 * @param {Db} db
 * @param {string | null} sourceId
 * @returns {Promise<number | null>}
 */
export async function clayAddWorked(db, sourceId) {
  if (!sourceId) return null;
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS n FROM enrich_rows WHERE source_id = $1 AND run_status IN ('done', 'waiting', 'error')`,
    [sourceId]
  );
  return Number(r?.n ?? 0);
}
