import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { withTx } from "@/lib/enrich/db";
import { clientInfo } from "../../../scripts/lib/aiark/start-run.mjs";
import { pullReceiveCheck } from "../../../scripts/lib/client-runs/pull.mjs";
import { settingsFrom } from "../../../scripts/lib/enrich/settings.mjs";
import type { MapsButtonState, MapsCheck, MapsCounts, MapsPreviewAnswer, MapsRunStatus, MapsRunView, MapsStartAnswer } from "./types";
import { isMapsOpen, MAPS_STATUS_LABEL, MAPS_STATUS_WORDS, mapsCodeWords, mapsFailedWords, mapsSearchesWords } from "./words";
import { fmt } from "@/lib/client-runs/words";

// The Maps pull (C5, the contract v1 of 2026-12-15): this database asks the
// scraper app (gmaps-ui) to scrape ONE client in full, reads the run and can
// cancel it. Nothing is picked here: the scraper app scrapes every category,
// keyword and town it holds for the client, less the keywords this database's
// exclusion list rules out (its places feed carries exclude_terms). Its
// places come back as they always do, through the client's inbound URL on its
// scraper card, each chunk now carrying extra.run_id (the intake keeps it in
// the delivery's meta, enrich_sources.meta.run_id), so the places of each run
// are counted here: the scraper app counts none.
//
// The calls, server to server only (the key never reaches a browser):
//   POST {GMAPS_UI_URL}/api/database/runs                start (or dry_run: a preview, nothing made)
//   GET  {GMAPS_UI_URL}/api/database/runs?client_tag=    the client's runs, newest first
//   GET  {GMAPS_UI_URL}/api/database/runs/{run_id}       one run
//   POST {GMAPS_UI_URL}/api/database/runs/{run_id}/cancel
// each with Authorization: Bearer MAPS_RUN_KEY, redirects never followed (a
// 3xx, or any answer without a JSON code, means "not live right now"), 60 s
// for a start or a preview and 30 s for a read or a cancel. GMAPS_UI_URL and
// MAPS_RUN_KEY live on this web service only; without them the button says
// "Not connected yet" and nothing is called. Their values are never logged,
// stored, answered or put in an error: only their names.
//
// maps_runs (migration 161) keeps one row per click, keyed by the request_id
// made here: written 'starting' BEFORE the start is sent, so a start whose
// answer is lost is sent again with the same request_id, which the scraper
// app answers with the run it already made (never a second one). A refusal
// (4xx) of the first send is 'refused': nothing was made. A refusal of a send
// after one whose answer was lost proves nothing (that first send may have
// made the run: a key changed on one side first, say), so the row stays
// starting; and 'refused' is only this database's inference: an answer that
// carries a run with the row's own request_id moves it to that run's status.
// Then the scraper app's own statuses, moved forward only (a slow read never
// takes a run back): preparing, scraping, delivering (open), done, failed,
// cancelled (closed). One open row per client: a click while one is open
// follows it. The status is read again, at most every 30 s, when the panel
// polls (every 60 s while a run is open). A start still waiting for its
// answer is sent again (the same request) by the poll only, for 15 minutes
// after the click (MAPS_RETRY_WINDOW_MS); never after: past that window and
// the last send's own minute (MAPS_SETTLE_AFTER_MS) the scraper app's list of
// the client's runs says what became of it (its run followed, or the row
// closed as refused, not_made), and a click is a new request with this
// database's checks, the dry run and the confirm first (contract section 12:
// "A new click gets a new request_id").
//
// Before a start this database checks what the scraper app can't see
// (contract section 12): the client is not churned (nor its churn date near),
// it is not on the scraper cards job's Held clients, its scraper card's state
// is ok or changed (its places come here), and the dry run shows exactly one
// active URL on its card (else its places would go elsewhere, or wait).
// Managers and up, as every pull: a run spends money.

/** The source this database sends: the contract's name for the one button (it moved to the Clay tab; renaming it needs the scraper app's side). */
export const MAPS_SOURCE = "aiark_tab";
/** The poll's pace while a run is open, and the least time between two reads of one run (contract section 12). */
export const MAPS_POLL_SECONDS = 60;
export const MAPS_MIN_READ_MS = 30_000;
/** How long a start may take to answer (a dry run too), and a read or a cancel. */
export const MAPS_START_TIMEOUT_MS = 60_000;
export const MAPS_READ_TIMEOUT_MS = 30_000;
/** A start still waiting for its answer is sent again (the same request) by the poll, and only by the poll, this long after the click. */
export const MAPS_RETRY_WINDOW_MS = 15 * 60_000;
/**
 * Past the window and the last send's own minute to answer, a start still waiting is never sent again: the scraper
 * app's list of the client's runs settles it (its run followed, or the row closed: nothing was made).
 */
export const MAPS_SETTLE_AFTER_MS = MAPS_RETRY_WINDOW_MS + MAPS_START_TIMEOUT_MS;
/** The runs of the client's list read to settle a start (the contract's most a list). */
const MAPS_LIST_MAX = 20;
/** The shortest key the scraper app accepts (it answers 503 not_set_up below it). */
export const MAPS_KEY_MIN = 32;

/** The scraper app's statuses (contract section 7), and each one's place: a status only ever moves forward. */
const SCRAPER_STATUSES = ["preparing", "scraping", "delivering", "done", "failed", "cancelled"] as const;
const RANK: Record<MapsRunStatus, number> = { starting: 0, preparing: 1, scraping: 2, delivering: 3, done: 4, failed: 4, cancelled: 4, refused: 4 };
const CLOSED = new Set<MapsRunStatus>(["refused", "done", "failed", "cancelled"]);
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Two request ids the same (a uuid, in any case). */
const sameRequest = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const iso = (v: unknown): string | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};

// ── The connection ──────────────────────────────────────────────────────────

type Conn = { base: string; key: string };
export type MapsConnection = { ok: true; conn: Conn } | { ok: false; why: string };

/**
 * GMAPS_UI_URL and MAPS_RUN_KEY as this web service holds them, checked: the address an https origin (http only on
 * this machine, for the tests' stand-in), the key at least 32 characters with no space inside (the scraper app's own
 * rule). Words name the variables, never their values.
 */
export function mapsConnection(env: Record<string, string | undefined> = process.env): MapsConnection {
  const raw = String(env.GMAPS_UI_URL ?? "").trim();
  const key = String(env.MAPS_RUN_KEY ?? "").trim();
  const missing = [raw ? null : "GMAPS_UI_URL", key ? null : "MAPS_RUN_KEY"].filter(Boolean) as string[];
  if (missing.length) {
    return { ok: false, why: `Not connected yet: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set on this web service, so nothing is asked of the scraper app.` };
  }
  if (key.length < MAPS_KEY_MIN || /\s/.test(key)) {
    return { ok: false, why: `Not connected yet: MAPS_RUN_KEY on this web service must be at least ${MAPS_KEY_MIN} characters with no spaces, so nothing is asked of the scraper app.` };
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, why: "Not connected yet: GMAPS_UI_URL on this web service is not an address, so nothing is asked of the scraper app." };
  }
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local)) || u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) {
    return { ok: false, why: "Not connected yet: GMAPS_UI_URL on this web service must be the scraper app's https address alone (no path), so nothing is asked of the scraper app." };
  }
  return { ok: true, conn: { base: u.origin, key } };
}

// ── The calls ───────────────────────────────────────────────────────────────

/**
 * One answer of the scraper app: ok (a 2xx with a JSON object), refused (a 4xx with a JSON code: nothing was made),
 * or retry (no answer, a timeout, a 3xx or an answer without a JSON code: not live; a 5xx; request_in_progress): the
 * same request may be sent again. message: the scraper app's own words, cut to 300 characters, never an address.
 */
export interface MapsCall {
  kind: "ok" | "refused" | "retry";
  http: number | null;
  code: string | null;
  message: string | null;
  body: Record<string, unknown> | null;
}

/** Text safe to keep: no address, no key, at most 300 characters. */
function safeWords(v: unknown, key: string): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  return v.split(key).join("[key]").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]").replace(/\s+/g, " ").trim().slice(0, 300) || null;
}

/**
 * An answer as it may be kept: every text in it without the key or an address (the contract promises neither ever
 * comes; this holds even if one did), each at most 1,000 characters; 6 levels deep at most.
 */
function safeAnswer(v: unknown, key: string, depth = 0): unknown {
  if (typeof v === "string") return v.split(key).join("[key]").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]").slice(0, 1_000);
  if (depth >= 6 || v === null || typeof v !== "object") return typeof v === "object" ? null : v;
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => safeAnswer(x, key, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 100).map(([k, x]) => [k, safeAnswer(x, key, depth + 1)]));
}

async function send(conn: Conn, method: "GET" | "POST", path: string, body: Record<string, unknown> | null, timeoutMs: number): Promise<MapsCall> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(`${conn.base}${path}`, {
        method,
        redirect: "manual",
        cache: "no-store",
        signal: ctl.signal,
        headers: { Authorization: `Bearer ${conn.key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      return { kind: "retry", http: null, code: ctl.signal.aborted ? "timeout" : "network", message: null, body: null };
    }
    let text = "";
    try {
      text = await res.text();
    } catch {
      return { kind: "retry", http: res.status, code: ctl.signal.aborted ? "timeout" : "network", message: null, body: null };
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const json = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (safeAnswer(parsed, conn.key) as Record<string, unknown>) : null;
    const code = typeof json?.code === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(json.code) ? json.code : null;
    const message = safeWords(json?.message, conn.key);
    // A redirect (never followed), or an answer that is not the API's JSON (a deploy's page): not live right now.
    if (res.status >= 300 && res.status < 400) return { kind: "retry", http: res.status, code: "not_live", message: null, body: null };
    if (res.status >= 200 && res.status < 300) return json ? { kind: "ok", http: res.status, code: null, message: null, body: json } : { kind: "retry", http: res.status, code: "not_live", message: null, body: null };
    if (!code) return { kind: "retry", http: res.status, code: "not_live", message: null, body: null };
    if (res.status >= 500 || code === "request_in_progress") return { kind: "retry", http: res.status, code, message, body: json };
    return { kind: "refused", http: res.status, code, message, body: json };
  } finally {
    clearTimeout(timer);
  }
}

/** The scraper app's four calls, on a checked connection. */
const api = {
  start: (conn: Conn, p: { tag: string; requestId: string; requestedBy: string; dryRun: boolean }) =>
    send(conn, "POST", "/api/database/runs", {
      client_tag: p.tag,
      request_id: p.requestId,
      source: MAPS_SOURCE,
      requested_by: p.requestedBy,
      dry_run: p.dryRun,
    }, MAPS_START_TIMEOUT_MS),
  list: (conn: Conn, tag: string, limit = 5) =>
    send(conn, "GET", `/api/database/runs?${new URLSearchParams({ client_tag: tag, limit: String(limit) })}`, null, MAPS_READ_TIMEOUT_MS),
  run: (conn: Conn, runId: string) => send(conn, "GET", `/api/database/runs/${encodeURIComponent(runId)}`, null, MAPS_READ_TIMEOUT_MS),
  cancel: (conn: Conn, runId: string, requestedBy: string) =>
    send(conn, "POST", `/api/database/runs/${encodeURIComponent(runId)}/cancel`, { requested_by: requestedBy }, MAPS_READ_TIMEOUT_MS),
};

/** A run the scraper app answered with (contract section 6), or null when the body is not one. */
function runOf(body: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!body) return null;
  const id = body.run_id;
  const status = body.status;
  if (typeof id !== "string" || !RUN_ID_RE.test(id)) return null;
  if (typeof status !== "string" || !(SCRAPER_STATUSES as readonly string[]).includes(status)) return null;
  return body;
}

/** The counts as kept: the seven numbers, each a whole number, else null. */
function countsOf(v: unknown): MapsCounts | null {
  const c = obj(v);
  const keys = ["categories", "keywords", "keywords_excluded", "locations", "locations_skipped", "locations_merged", "searches"] as const;
  if (!keys.every((k) => Number.isSafeInteger(c[k]))) return null;
  return Object.fromEntries(keys.map((k) => [k, c[k] as number])) as unknown as MapsCounts;
}

/** What is kept of an answer (maps_runs.last_answer): when, the HTTP status, its code and words, and the run it carried. */
function answerRecord(call: MapsCall, what: "start" | "dry_run" | "read" | "cancel" | "list"): Record<string, unknown> {
  const b = call.body ?? {};
  const run = runOf(call.body);
  const fields = Object.fromEntries(
    ["run_id", "running", "max", "searches_waiting", "counts"].filter((k) => b[k] !== undefined && !run).map((k) => [k, k === "counts" ? countsOf(b[k]) : b[k]])
  );
  return {
    at: new Date().toISOString(),
    call: what,
    kind: call.kind,
    http: call.http,
    code: call.code,
    message: call.message,
    ...(run ? { run, run_at: new Date().toISOString() } : {}),
    ...(Object.keys(fields).length ? { fields } : {}),
  };
}

// ── The record (maps_runs) ──────────────────────────────────────────────────

export interface MapsRow {
  request_id: string;
  client_tag: string;
  run_id: string | null;
  status: MapsRunStatus;
  last_answer: Record<string, unknown> | null;
  counts: Record<string, unknown>;
  requested_by: string | null;
  source: string;
  created_at: Date | string;
  updated_at: Date | string;
  requested_by_name: string | null;
  cancelled_by_name: string | null;
}

const ROW_FIELDS = `m.request_id::text AS request_id, m.client_tag, m.run_id, m.status, m.last_answer, m.counts, m.requested_by::text AS requested_by,
  m.source, m.created_at, m.updated_at, coalesce(nullif(btrim(up.full_name), ''), up.email) AS requested_by_name,
  coalesce(nullif(btrim(uc.full_name), ''), uc.email) AS cancelled_by_name`;
// cancelled_by is the requested_by sent with a cancel: this database's user id (a uuid) when it was this database's.
const ROW_FROM = `maps_runs m LEFT JOIN user_profiles up ON up.id = m.requested_by
  LEFT JOIN user_profiles uc ON uc.id = CASE WHEN (m.last_answer #>> '{run,cancelled_by}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                            THEN (m.last_answer #>> '{run,cancelled_by}')::uuid END`;

/** A client's Maps pulls, newest first. */
export async function mapsRows(c: PoolClient, tag: string, limit = 10): Promise<MapsRow[]> {
  const { rows } = await c.query<MapsRow>(`SELECT ${ROW_FIELDS} FROM ${ROW_FROM} WHERE m.client_tag = $1 ORDER BY m.created_at DESC LIMIT $2`, [tag, limit]);
  return rows;
}

/** A page of a client's Maps pulls for the history, newest first, each with its place in the list (its created_at to the microsecond). */
export async function mapsRowsPage(c: PoolClient, tag: string, before: string | null, take: number): Promise<Array<MapsRow & { cursor: string }>> {
  const { rows } = await c.query<MapsRow & { cursor: string }>(
    `SELECT ${ROW_FIELDS}, to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor FROM ${ROW_FROM}
      WHERE m.client_tag = $1 AND ($2::timestamptz IS NULL OR m.created_at < $2::timestamptz) ORDER BY m.created_at DESC LIMIT $3`,
    [tag, before, take]
  );
  return rows;
}

async function rowById(c: PoolClient, requestId: string): Promise<MapsRow | null> {
  const { rows } = await c.query<MapsRow>(`SELECT ${ROW_FIELDS} FROM ${ROW_FROM} WHERE m.request_id = $1`, [requestId]);
  return rows[0] ?? null;
}

async function openRowOf(c: PoolClient, tag: string): Promise<MapsRow | null> {
  const { rows } = await c.query<MapsRow>(
    `SELECT ${ROW_FIELDS} FROM ${ROW_FROM} WHERE m.client_tag = $1 AND m.status IN ('starting', 'preparing', 'scraping', 'delivering') ORDER BY m.created_at DESC LIMIT 1`,
    [tag]
  );
  return rows[0] ?? null;
}

/**
 * Writes an answer into a row, in the caller's transaction, the row locked first: its last answer, and when it
 * carried a run the run's id (kept once set), its status (forward only: a closed status never changes, a slow read
 * never takes a run back) and its counts. A refusal of the FIRST answer to a start ends a row still starting as
 * refused (nothing was made); a refusal of a send after one whose answer was lost keeps it starting (that send may
 * have made the run: the scraper app checks the key before it looks the request up). 'refused' is this database's
 * inference, so a run that carries the row's own request_id moves a refused row to the run's status: the scraper
 * app's run is the truth. Null: no such row.
 */
async function recordAnswer(c: PoolClient, requestId: string, call: MapsCall, what: "start" | "dry_run" | "read" | "cancel" | "list"): Promise<MapsRow | null> {
  const { rows: [cur] } = await c.query<{ status: MapsRunStatus; run_id: string | null; last_answer: Record<string, unknown> | null }>(
    `SELECT status, run_id, last_answer FROM maps_runs WHERE request_id = $1 FOR UPDATE`,
    [requestId]
  );
  if (!cur) return null;
  const run = runOf(call.body);
  const before = obj(cur.last_answer);
  // An answer with no run (a refusal, a read that did not get through) keeps the run read last, and when it was read.
  const record = run || !before.run ? answerRecord(call, what) : { ...answerRecord(call, what), run: before.run, run_at: before.run_at ?? before.at ?? null };
  let status: MapsRunStatus = cur.status;
  let runId = cur.run_id;
  let counts: MapsCounts | null = null;
  if (run && call.kind === "ok" && (cur.status !== "refused" || sameRequest(run.request_id, requestId))) {
    const theirs = String(run.run_id);
    if (!runId) runId = theirs;
    if (runId === theirs) {
      const next = run.status as MapsRunStatus;
      if (cur.status === "refused" || (!CLOSED.has(cur.status) && RANK[next] >= RANK[cur.status])) status = next;
      counts = countsOf(run.counts);
    }
  } else if (call.kind === "refused" && cur.status === "starting" && what === "start" && !cur.last_answer) {
    status = "refused";
  }
  await c.query("SAVEPOINT maps_answer");
  try {
    await c.query(
      `UPDATE maps_runs SET status = $2, run_id = $3, last_answer = $4, counts = coalesce($5::jsonb, counts) WHERE request_id = $1`,
      [requestId, status, runId, JSON.stringify(record), counts ? JSON.stringify(counts) : null]
    );
    await c.query("RELEASE SAVEPOINT maps_answer");
  } catch (e) {
    // The run's id already belongs to another row (never expected: one request, one run): the answer is kept, the id not.
    await c.query("ROLLBACK TO SAVEPOINT maps_answer");
    if ((e as { code?: string } | null)?.code !== "23505") throw e;
    await c.query(`UPDATE maps_runs SET last_answer = $2 WHERE request_id = $1`, [requestId, JSON.stringify({ ...record, note: "this run id is kept on another row" })]);
  }
  return rowById(c, requestId);
}

/**
 * A run of the client's that the scraper app has open and this database did not hold as open (its 409 run_open): kept
 * under its own request_id so it is followed here (that request_id is this database's when the row exists already).
 * Only a run of one of the contract's sources is written.
 */
async function keepFollowed(c: PoolClient, tag: string, run: Record<string, unknown>): Promise<MapsRow | null> {
  const requestId = typeof run.request_id === "string" && UUID_RE.test(run.request_id) ? run.request_id : null;
  if (!requestId) return null;
  const mine = await rowById(c, requestId);
  const call: MapsCall = { kind: "ok", http: 200, code: null, message: null, body: run };
  if (mine) return recordAnswer(c, requestId, call, "read");
  if (run.source !== "aiark_tab" && run.source !== "lead_run") return null;
  const by = typeof run.requested_by === "string" && UUID_RE.test(run.requested_by) ? run.requested_by : null;
  await c.query(
    `INSERT INTO maps_runs (request_id, client_tag, run_id, status, last_answer, counts, requested_by, source)
     VALUES ($1, $2, $3, $4, $5, coalesce($6::jsonb, '{}'::jsonb), $7, $8) ON CONFLICT DO NOTHING`,
    [requestId, tag, String(run.run_id), String(run.status), JSON.stringify(answerRecord(call, "read")), countsOf(run.counts) ? JSON.stringify(countsOf(run.counts)) : null, by, run.source]
  );
  return rowById(c, requestId);
}

/** The places this database received with each run's id (enrich_sources.meta.run_id), from the client's Companies tables. */
async function placesByRun(c: PoolClient, tag: string, rows: MapsRow[]): Promise<Map<string, { deliveries: number; places: number; newRows: number }>> {
  const out = new Map<string, { deliveries: number; places: number; newRows: number }>();
  const withId = rows.filter((r) => r.run_id);
  if (!withId.length) return out;
  // Deliveries come after the run was made: read from then (an hour early, for any clock between the two apps).
  const since = new Date(Math.min(...withId.map((r) => new Date(r.created_at).getTime())) - 3_600_000).toISOString();
  const { rows: got } = await c.query<{ run_id: string; deliveries: number; places: number; new_rows: number }>(
    `SELECT s.meta ->> 'run_id' AS run_id, count(*)::int AS deliveries, coalesce(sum(s.received), 0)::int AS places, coalesce(sum(s.created), 0)::int AS new_rows
       FROM enrich_sources s
      WHERE s.table_id IN (SELECT t.id FROM enrich_tables t WHERE t.client_tag = $1 AND t.kind = 'companies')
        AND s.kind = 'maps' AND s.created_at >= $3::timestamptz AND s.meta ->> 'run_id' = ANY($2::text[])
      GROUP BY 1`,
    [tag, withId.map((r) => String(r.run_id)), since]
  );
  for (const g of got) out.set(g.run_id, { deliveries: g.deliveries, places: g.places, newRows: g.new_rows });
  return out;
}

/**
 * A start still waiting for its answer, in words: inside the window, its last answer's (none yet; a code that means it
 * is sent again; or a refusal of a later send, which proves nothing); past it, that it is never sent again, and that the
 * scraper app's list of the client's runs settles it (or could not be read yet).
 */
function startingWords(r: MapsRow, ans: Record<string, unknown>, code: string | null, fields: Record<string, unknown>): string {
  const age = Date.now() - new Date(r.created_at).getTime();
  if (age > MAPS_SETTLE_AFTER_MS) {
    return `No answer came back within 15 minutes, so this start is never sent again. Whether it made a run is read from the scraper app's list of ${r.client_tag}'s runs${
      ans.call === "list" && code ? `, which could not be read yet (${code})` : ""
    }: at the next poll, every 30 seconds while this panel is open.`;
  }
  if (age > MAPS_RETRY_WINDOW_MS) {
    return `No answer came back within 15 minutes, so this start is not sent again: once its last send's minute is over, the scraper app's list of ${r.client_tag}'s runs says whether it made a run.`;
  }
  if (ans.kind === "refused" && code) {
    return `The scraper app refused this start when it was sent again (${code})${
      code === "unauthorized" ? ": MAPS_RUN_KEY must be the same on the scraper app and on this web service" : ""
    }. An earlier send got no answer and may have made the run, so it is not taken as refused: it is sent again by itself for 15 minutes after the click (it can never start a second run), and after that the scraper app's list says whether it made one.`;
  }
  if (ans.kind === "retry" && code) return mapsCodeWords(code, r.client_tag, fields);
  return MAPS_STATUS_WORDS.starting;
}

/** One row as the button and the history show it. */
export function mapsRunView(r: MapsRow, places = { deliveries: 0, places: 0, newRows: 0 }): MapsRunView {
  const status = r.status;
  const ans = obj(r.last_answer);
  const run = obj(ans.run);
  const counts = countsOf(r.counts) ?? countsOf(run.counts) ?? countsOf(obj(ans.fields).counts);
  const s = obj(run.searches);
  const d = obj(run.delivery);
  const searches = Object.keys(s).length ? { total: num(s.total) ?? 0, waiting: num(s.waiting) ?? 0, sent: num(s.sent) ?? 0, failed: num(s.failed) ?? 0 } : null;
  const delivery = Object.keys(d).length
    ? { chunks_buffered: num(d.chunks_buffered) ?? 0, active_urls: num(d.active_urls) ?? 0, sending_paused: d.sending_paused === true }
    : null;
  const err = obj(run.error);
  const code = typeof ans.code === "string" ? ans.code : null;
  const fields = { ...obj(ans.fields), ...(counts ? { counts } : {}) };
  let error: MapsRunView["error"] = null;
  if (status === "failed") error = { code: typeof err.code === "string" ? err.code : "failed", words: mapsFailedWords(typeof err.code === "string" ? err.code : null, typeof err.message === "string" ? err.message : null) };
  else if (status === "refused" && code) error = { code, words: mapsCodeWords(code, r.client_tag, fields) };

  const parts: string[] = [];
  if (status === "starting") parts.push(startingWords(r, ans, code, fields));
  else if (status === "refused") parts.push(error?.words ?? MAPS_STATUS_WORDS.refused);
  else if (status === "failed") parts.push(error?.words ?? MAPS_STATUS_WORDS.failed);
  else parts.push(MAPS_STATUS_WORDS[status]);
  const total = mapsSearchesWords(counts);
  if (total && status !== "refused") parts.push(`${total}.`);
  if (searches && (status === "scraping" || status === "delivering" || status === "preparing")) {
    parts.push(`${fmt(searches.sent)} of ${fmt(searches.total)} searches sent${searches.failed ? `, ${fmt(searches.failed)} failed` : ""}${searches.waiting ? `, ${fmt(searches.waiting)} waiting` : ""}.`);
  }
  if (delivery && isMapsOpen(status)) {
    if (delivery.sending_paused) parts.push(`${r.client_tag}'s sending is paused in the scraper app: its places wait there until it is resumed.`);
    if (delivery.active_urls !== 1) parts.push(`${r.client_tag}'s scraper card has ${fmt(delivery.active_urls)} active URLs: its places ${delivery.active_urls ? "are shared with another address" : "wait in the scraper app"}.`);
  }
  if (places.deliveries) parts.push(`${fmt(places.places)} places received here in ${fmt(places.deliveries)} deliveries, ${fmt(places.newRows)} new.`);
  if (status !== "starting" && isMapsOpen(status) && ans.kind === "retry") {
    parts.push(`The last read of the scraper app did not get through (${code ?? "not_live"}): these numbers are from the read before. It is read again at the next poll.`);
  }
  const cancelledBy = typeof run.cancelled_by === "string" ? r.cancelled_by_name ?? "someone else" : null;
  if (status === "cancelled" && cancelledBy) parts.push(`Cancelled by ${cancelledBy}.`);

  return {
    requestId: r.request_id,
    runId: r.run_id,
    tag: r.client_tag,
    status,
    statusLabel: MAPS_STATUS_LABEL[status] ?? status,
    open: isMapsOpen(status),
    words: parts.join(" "),
    counts,
    searches,
    delivery,
    townsFromOnboarding: typeof run.towns_from_onboarding === "boolean" ? run.towns_from_onboarding : null,
    error,
    places,
    requestedBy: r.requested_by_name,
    cancelledBy,
    createdAt: iso(r.created_at) ?? "",
    answeredAt: typeof ans.at === "string" ? ans.at : null,
    checkedAt: typeof run.checked_at === "string" ? run.checked_at : null,
    finishedAt: typeof run.finished_at === "string" ? run.finished_at : null,
    canCancel: status === "scraping" || status === "delivering",
    cancelNote: status === "preparing" ? "It can be cancelled once it is scraping, in a few minutes." : status === "starting" ? "It can be cancelled once the scraper app has answered." : null,
  };
}

/** Rows as views, each with the places received for its run. */
export async function mapsViews(c: PoolClient, tag: string, rows: MapsRow[]): Promise<MapsRunView[]> {
  const places = await placesByRun(c, tag, rows);
  return rows.map((r) => mapsRunView(r, (r.run_id && places.get(r.run_id)) || undefined));
}

// ── This database's checks (contract section 12) ────────────────────────────

const CARD_WORDS: Record<string, (tag: string, note: string | null) => string> = {
  would_change: (t) => `${t}'s scraper card is not set to this database yet (the scraper cards job's dry run would change it), so its places would go elsewhere.`,
  applying: (t) => `${t}'s scraper card is being changed by the scraper cards job right now. Try again in a minute.`,
  held: (t) => `${t}'s scraper card is held on its old URLs, so its places would not come here.`,
  no_card: (t) => `${t} has no card in the scraper app yet, so it can't be scraped.`,
  no_url: (t, n) => `${t}'s scraper card has no URL of this database${n ? ` (${n})` : ""}, so its places would not come here.`,
  skipped: (t, n) => `The scraper cards job left ${t}'s card alone${n ? ` (${n})` : ""}, so where its places would go is not known.`,
  error: (t, n) => `${t}'s scraper card's last change did not go through${n ? ` (${n})` : ""}, so where its places would go is not known.`,
};

/**
 * Why this database won't ask for a client's Maps pull now (every check that fails, in order), and what is worth
 * knowing: not a client; churned, or its churn date past or within 15 days; on the scraper cards job's Held clients;
 * its scraper card's state not ok or changed (never checked counts too). A client off the company pulls' list is a
 * note: its places are kept, held, until it is on.
 */
export async function mapsChecks(c: PoolClient, tag: string): Promise<{ blockers: MapsCheck[]; notes: string[] }> {
  const blockers: MapsCheck[] = [];
  const notes: string[] = [];
  const client = await clientInfo(c, tag);
  if (!client) return { blockers: [{ code: "not_client", words: `${tag} is not a client.` }], notes };
  const receive = await pullReceiveCheck(c, { tag, status: client.status });
  if (receive.refusal?.code === "churned") {
    blockers.push({ code: "churned", words: `${tag} has churned (its status is ${String(client.status ?? "").trim()}): a Maps pull would pay for searches for a client that takes no leads.` });
  } else if (receive.refusal) {
    blockers.push({ code: "churning", words: `${tag}'s ${receive.block} is past or within 15 days: a Maps pull would pay for searches for a client that takes no leads.` });
  }
  const { rows: settingRows } = await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM enrich_settings WHERE key = 'scraper_cards'`);
  const cards = settingsFrom(settingRows).scraper_cards;
  if (cards.hold_tags.includes(tag)) {
    blockers.push({ code: "held", words: `${tag} is on the scraper cards job's Held clients (the Clay tab's Inbound URLs), so its places would go to its old URLs, not here.` });
  }
  const { rows: [card] } = await c.query<{ state: string; note: string | null; last_error: string | null }>(
    `SELECT state, note, last_error FROM enrich_scraper_cards WHERE client_tag = $1`,
    [tag]
  );
  if (!card) {
    blockers.push({ code: "card_unchecked", words: `The scraper cards job has not checked ${tag}'s card yet, so where its places would go is not known.` });
  } else if (card.state !== "ok" && card.state !== "changed") {
    const words = CARD_WORDS[card.state] ?? ((t: string) => `${t}'s scraper card is ${card.state}.`);
    blockers.push({ code: `card_${card.state}`, words: words(tag, card.last_error ?? card.note) });
  }
  const { rows: [sw] } = await c.query<{ on: boolean }>(`SELECT public.fn_enrich_company_switch_on($1) AS on`, [tag]);
  if (sw && sw.on !== true) notes.push(`${tag} is not on the company pulls' client list: its places are kept, held, until it is.`);
  return { blockers, notes };
}

/** The button's state, read from this database only (nothing is asked of the scraper app). */
export async function mapsButton(c: PoolClient, tag: string, conn: MapsConnection = mapsConnection()): Promise<MapsButtonState> {
  const { blockers, notes } = await mapsChecks(c, tag);
  const runs = await mapsViews(c, tag, await mapsRows(c, tag, 10));
  const open = runs.find((r) => r.open) ?? null;
  const last = runs.find((r) => !r.open) ?? null;
  const state: MapsButtonState["state"] = !conn.ok ? "not_connected" : open ? "open" : blockers.length ? "blocked" : "ready";
  return {
    connected: conn.ok,
    state,
    label: state === "not_connected" ? "Not connected yet" : open ? `Maps pull: ${open.statusLabel.toLowerCase()}` : "Maps pull",
    why: !conn.ok ? conn.why : open ? open.words : blockers[0]?.words ?? null,
    blockers,
    notes,
    open,
    last,
    runs,
    pollSeconds: MAPS_POLL_SECONDS,
  };
}

// ── The flows (each call made outside a transaction, each write in its own) ──

/** What a flow answers: the HTTP status, the body, and the audit line to write (the route writes it), if any. */
export interface MapsOutcome<T> {
  status: number;
  body: T;
  audit?: string;
}

const viewOne = async (c: PoolClient, row: MapsRow | null) => (row ? (await mapsViews(c, row.client_tag, [row]))[0] : null);

/**
 * A start's answer written into its row: a run (followed from then on), a refusal (and the open run a run_open names,
 * followed), or no answer yet. A 2xx that is not a run counts as no answer. Answers the row after, and the answer as
 * it was taken.
 */
async function applyStart(conn: Conn, row: MapsRow, call: MapsCall): Promise<{ after: MapsRow | null; call: MapsCall }> {
  const fixed: MapsCall = call.kind === "ok" && !runOf(call.body) ? { kind: "retry", http: call.http, code: "not_a_run", message: null, body: null } : call;
  const after = await withTx((c) => recordAnswer(c, row.request_id, fixed, "start"), { timeoutMs: 8_000 });
  if (fixed.kind === "refused" && fixed.code === "run_open") await follow(conn, row.client_tag, fixed.body);
  return { after, call: fixed };
}

/** The open run a 409 run_open names: read, and kept here so it is followed. Best effort: a failed read leaves it. */
async function follow(conn: Conn, tag: string, body: Record<string, unknown> | null): Promise<MapsRow | null> {
  const id = typeof body?.run_id === "string" && RUN_ID_RE.test(body.run_id) ? body.run_id : null;
  if (!id) return null;
  const read = await api.run(conn, id);
  const run = read.kind === "ok" ? runOf(read.body) : null;
  if (!run) return null;
  return withTx((c) => keepFollowed(c, tag, run), { timeoutMs: 8_000 });
}

/**
 * The open run read again from the scraper app, when it is due (MAPS_MIN_READ_MS since its last answer) or on a
 * click: a run's status read. A start still waiting for its answer: sent again with its own request_id by the poll
 * only (never on a click: "a new click gets a new request_id"), when due, for MAPS_RETRY_WINDOW_MS after the click,
 * and never while the first send may still be waiting for its own answer; past MAPS_SETTLE_AFTER_MS never sent
 * again, but settled from the scraper app's list (settleStarting). Nothing when the client has no open run. Answers
 * the row after (open or not).
 */
export async function refreshOpen(conn: Conn, tag: string, { click = false }: { click?: boolean } = {}): Promise<MapsRow | null> {
  const open = await withTx((c) => openRowOf(c, tag), { readOnly: true, timeoutMs: 8_000 });
  if (!open) return null;
  const last = Date.parse(String(obj(open.last_answer).at ?? "")) || 0;
  const due = Date.now() - last >= MAPS_MIN_READ_MS;
  if (open.status === "starting") {
    const age = Date.now() - new Date(open.created_at).getTime();
    if (age > MAPS_SETTLE_AFTER_MS) return due || click ? settleStarting(conn, open) : open;
    if (click || !due || age > MAPS_RETRY_WINDOW_MS || !open.requested_by || (!open.last_answer && age < MAPS_START_TIMEOUT_MS)) return open;
    return (await applyStart(conn, open, await api.start(conn, { tag, requestId: open.request_id, requestedBy: open.requested_by, dryRun: false }))).after;
  }
  if ((!due && !click) || !open.run_id) return open;
  const read = await api.run(conn, open.run_id);
  return withTx((c) => recordAnswer(c, open.request_id, read, "read"), { timeoutMs: 8_000 });
}

/**
 * A start with no answer past MAPS_SETTLE_AFTER_MS, settled from the scraper app's list of the client's runs (a read:
 * the start is never sent again). The list holds a run with the row's request_id: that run is followed on the row,
 * whatever its status. It holds none: nothing was made, and the row is closed as refused with the code not_made (what
 * it last heard kept beside it). The list not read: the row stays starting, its answer kept (read again when due).
 */
async function settleStarting(conn: Conn, row: MapsRow): Promise<MapsRow | null> {
  const list = await api.list(conn, row.client_tag, MAPS_LIST_MAX);
  const runs = list.kind === "ok" && Array.isArray(list.body?.runs) ? (list.body.runs as unknown[]) : null;
  if (!runs) {
    const call: MapsCall = list.kind === "ok" ? { kind: "retry", http: list.http, code: "not_a_list", message: null, body: null } : list;
    return withTx((c) => recordAnswer(c, row.request_id, call, "list"), { timeoutMs: 8_000 });
  }
  const mine = runs.map((x) => runOf(obj(x))).find((x) => x && sameRequest(x.request_id, row.request_id)) ?? null;
  if (mine) {
    return withTx((c) => recordAnswer(c, row.request_id, { kind: "ok", http: list.http, code: null, message: null, body: mine }, "read"), { timeoutMs: 8_000 });
  }
  return withTx(async (c) => {
    const { rows: [cur] } = await c.query<{ status: MapsRunStatus; last_answer: Record<string, unknown> | null }>(
      `SELECT status, last_answer FROM maps_runs WHERE request_id = $1 FOR UPDATE`,
      [row.request_id]
    );
    if (cur?.status !== "starting") return rowById(c, row.request_id);
    const heard = obj(cur.last_answer);
    const record = {
      at: new Date().toISOString(), call: "list", kind: "ok", http: list.http, code: "not_made", message: null,
      heard: { call: heard.call ?? null, kind: heard.kind ?? null, http: heard.http ?? null, code: heard.code ?? null, at: heard.at ?? null },
    };
    await c.query(`UPDATE maps_runs SET status = 'refused', last_answer = $2 WHERE request_id = $1`, [row.request_id, JSON.stringify(record)]);
    return rowById(c, row.request_id);
  }, { timeoutMs: 8_000 });
}

/** GET /api/pull/maps: the button's state, the open run read again from the scraper app first when it is due. */
export async function mapsState(tag: string, { refresh = true, env = process.env }: { refresh?: boolean; env?: Record<string, string | undefined> } = {}) {
  const conn = mapsConnection(env);
  if (refresh && conn.ok) await refreshOpen(conn.conn, tag);
  return withTx((c) => mapsButton(c, tag, conn), { readOnly: true, timeoutMs: 8_000 });
}

/** A refusal of the scraper app's (or not live) as this route answers it. */
function callRefusal(call: MapsCall, tag: string): { status: number; body: { error: string; code: string } } {
  const code = call.code ?? "not_live";
  const fields = call.body ?? {};
  if (call.kind === "retry") return { status: 503, body: { error: mapsCodeWords(code, tag, fields).replace(/ The same request is sent again.*$/, " Nothing was made; try again."), code } };
  const status = call.http === 422 ? 422 : call.http === 404 ? 404 : 409;
  return { status, body: { error: mapsCodeWords(code, tag, fields), code } };
}

/** The checks, then the dry run: shared by the preview and the start. */
async function checkThenPreview(conn: Conn, tag: string, userId: string): Promise<
  | { ok: true; preview: MapsPreviewAnswer["preview"]; call: MapsCall }
  | { ok: false; outcome: MapsOutcome<Record<string, unknown>> }
> {
  const { blockers } = await withTx((c) => mapsChecks(c, tag), { readOnly: true, timeoutMs: 8_000 });
  if (blockers.length) return { ok: false, outcome: { status: 409, body: { error: blockers[0].words, code: blockers[0].code, blockers } } };
  const call = await api.start(conn, { tag, requestId: randomUUID(), requestedBy: userId, dryRun: true });
  if (call.kind !== "ok") {
    if (call.code === "run_open") {
      const kept = await follow(conn, tag, call.body);
      const run = kept ? await withTx((c) => viewOne(c, kept), { readOnly: true, timeoutMs: 8_000 }) : null;
      return { ok: false, outcome: { status: 409, body: { ...callRefusal(call, tag).body, ...(run ? { run } : {}) } } };
    }
    const r = callRefusal(call, tag);
    return { ok: false, outcome: { status: r.status, body: r.body } };
  }
  const b = call.body ?? {};
  const delivery = obj(b.delivery);
  const activeUrls = num(b.active_urls) ?? num(delivery.active_urls);
  const paused = typeof b.sending_paused === "boolean" ? b.sending_paused : typeof delivery.sending_paused === "boolean" ? delivery.sending_paused : null;
  return {
    ok: true,
    call,
    preview: {
      counts: countsOf(b.counts),
      townsFromOnboarding: typeof b.towns_from_onboarding === "boolean" ? b.towns_from_onboarding : null,
      activeUrls,
      sendingPaused: paused,
      termsVersion: typeof b.terms_version === "string" ? b.terms_version.slice(0, 64) : null,
    },
  };
}

/** Why the card's URLs refuse a start (the dry run's active_urls must be exactly 1), or null. */
function urlsRefusal(tag: string, p: MapsPreviewAnswer["preview"]): { code: string; words: string } | null {
  if (p.activeUrls === 1) return null;
  if (p.activeUrls === null) return { code: "active_urls", words: `The scraper app's preview did not say how many URLs ${tag}'s card has on, so nothing was started.` };
  return p.activeUrls === 0
    ? { code: "active_urls", words: `${tag}'s scraper card has no active URL, so its places would wait in the scraper app; nothing was started.` }
    : { code: "active_urls", words: `${tag}'s scraper card has ${fmt(p.activeUrls)} active URLs, so its places would be shared with another address; nothing was started.` };
}

/**
 * POST /api/pull/maps {tag, dry_run: true}: what the confirm shows (the dry run's searches, whether its towns come
 * from onboarding, the client's newest run from the scraper app's list). Nothing is made, here or there.
 */
export async function mapsPreview(tag: string, userId: string, env: Record<string, string | undefined> = process.env): Promise<MapsOutcome<MapsPreviewAnswer | Record<string, unknown>>> {
  const conn = mapsConnection(env);
  if (!conn.ok) return { status: 409, body: { error: conn.why, code: "not_connected" } };
  // A click: the open run read again first, and a start with no answer past its window settled (never sent again).
  const open = await refreshOpen(conn.conn, tag, { click: true });
  if (open && isMapsOpen(open.status)) return answerOpen(tag, open, "preview");
  const checked = await checkThenPreview(conn.conn, tag, userId);
  if (!checked.ok) return checked.outcome;
  const list = await api.list(conn.conn, tag, 1);
  const first = list.kind === "ok" && Array.isArray(list.body?.runs) ? runOf(obj((list.body.runs as unknown[])[0])) : null;
  const newest = first
    ? mapsRunView({
        request_id: String(first.request_id ?? ""), client_tag: tag, run_id: String(first.run_id), status: first.status as MapsRunStatus,
        last_answer: { at: new Date().toISOString(), kind: "ok", run: first }, counts: obj(first.counts), requested_by: null, source: String(first.source ?? ""),
        created_at: String(first.created_at ?? new Date().toISOString()), updated_at: new Date().toISOString(), requested_by_name: null, cancelled_by_name: null,
      })
    : null;
  const urls = urlsRefusal(tag, checked.preview);
  const why = urls?.words.replace(/; nothing was started\.$|, so nothing was started\.$/, ".") ??
    (checked.preview.sendingPaused ? `${tag}'s sending is paused in the scraper app: a start would be refused until it is resumed.` : null);
  return { status: 200, body: { preview: checked.preview, newest, canStart: !why, why } };
}

/**
 * POST /api/pull/maps {tag}: a Maps pull, always a new request (contract section 12: "A new click gets a new
 * request_id"). The client's open run read again first (refreshOpen with click): a start with no answer past its
 * window is settled from the scraper app's list, never sent again (its run followed, or its row closed: nothing was
 * made); one still inside its window is left to the poll's own retries, and nothing is sent (409). Another open run is
 * followed (409 run_open). Then this database's checks, the dry run (exactly one active URL on the card), the row
 * written 'starting' with a new request_id (one open row per client, under a lock), and the start. 201: made; 200: the
 * scraper app had it already (the same request); 202: no answer yet, sent again by the next poll; a refusal: nothing
 * made, the row kept as refused.
 */
export async function mapsStart(tag: string, userId: string, env: Record<string, string | undefined> = process.env): Promise<MapsOutcome<MapsStartAnswer | Record<string, unknown>>> {
  const conn = mapsConnection(env);
  if (!conn.ok) return { status: 409, body: { error: conn.why, code: "not_connected" } };
  const open = await refreshOpen(conn.conn, tag, { click: true });
  if (open && isMapsOpen(open.status)) return answerOpen(tag, open, "start");

  const checked = await checkThenPreview(conn.conn, tag, userId);
  if (!checked.ok) return checked.outcome;
  const urls = urlsRefusal(tag, checked.preview);
  if (urls) return { status: 409, body: { error: urls.words, code: urls.code, preview: checked.preview } };

  // One open row per client: the lock, then the open row read again (another click may have made one meanwhile).
  const made = await withTx(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('maps-run:' || $1))`, [tag]);
    const other = await openRowOf(c, tag);
    if (other) return { other };
    const { rows: [r] } = await c.query<{ request_id: string }>(
      `INSERT INTO maps_runs (client_tag, status, source, requested_by, counts) VALUES ($1, 'starting', $2, $3, coalesce($4::jsonb, '{}'::jsonb)) RETURNING request_id::text AS request_id`,
      [tag, MAPS_SOURCE, userId, checked.preview.counts ? JSON.stringify(checked.preview.counts) : null]
    );
    return { row: await rowById(c, r.request_id) };
  }, { timeoutMs: 8_000 });
  if ("other" in made && made.other) return answerOpen(tag, made.other, "start");
  const row = (made as { row: MapsRow | null }).row;
  if (!row) throw new Error("the Maps pull just written could not be read back");
  const sent = await applyStart(conn.conn, row, await api.start(conn.conn, { tag, requestId: row.request_id, requestedBy: userId, dryRun: false }));
  return startAnswer(tag, row, sent.after, sent.call);
}

/**
 * A click (a start, or its preview) while the client has a Maps pull open, already read again: nothing is sent. A start
 * still inside its window is left to the poll's own retries (the same request); one past it whose list could not be
 * read can't be settled yet (503: a new request now might be a second run); any other run is followed.
 */
async function answerOpen(tag: string, open: MapsRow, what: "start" | "preview"): Promise<MapsOutcome<Record<string, unknown>>> {
  const run = await withTx((c) => viewOne(c, open), { readOnly: true, timeoutMs: 8_000 });
  const nothing = what === "preview" ? "so there is nothing to preview" : "so nothing new was sent";
  if (open.status === "starting") {
    if (Date.now() - new Date(open.created_at).getTime() > MAPS_SETTLE_AFTER_MS) {
      const code = typeof obj(open.last_answer).code === "string" ? String(obj(open.last_answer).code) : "not_live";
      return {
        status: 503,
        body: {
          error: `${tag}'s last Maps pull got no answer, and the scraper app's list of ${tag}'s runs could not be read to see whether it made one (${code}), ${nothing}: a new request now might start a second run. Try again in a few minutes.`,
          code,
          run,
        },
      };
    }
    return {
      status: 409,
      body: {
        error: `${tag}'s Maps pull is still waiting for the scraper app's answer, ${nothing}: the same request is sent again by itself for 15 minutes after the click (it can never start a second run).`,
        code: "run_open",
        run,
      },
    };
  }
  return {
    status: 409,
    body: {
      error: what === "preview"
        ? `${tag} already has a Maps pull ${run?.statusLabel.toLowerCase() ?? "going"}, so there is nothing to preview: follow it.`
        : `${tag} already has a Maps pull ${run?.statusLabel.toLowerCase() ?? "going"}, so no new one was started: one at a time.`,
      code: "run_open",
      run,
    },
  };
}

/** The start's answer as the route gives it, with its audit line. */
async function startAnswer(tag: string, row: MapsRow, after: MapsRow | null, call: MapsCall): Promise<MapsOutcome<MapsStartAnswer | Record<string, unknown>>> {
  const run = await withTx((c) => viewOne(c, after ?? row), { readOnly: true, timeoutMs: 8_000 });
  const rid = row.request_id;
  if (call.kind === "ok" && run && run.runId) {
    const created = call.http === 202;
    return {
      status: created ? 201 : 200,
      body: { run, created },
      audit: `${tag}: Maps pull ${created ? "started" : "answered again"} by the scraper app (request ${rid}, run ${run.runId}, ${run.statusLabel.toLowerCase()}${run.counts ? `, ${fmt(run.counts.searches)} searches` : ""})`,
    };
  }
  if (call.kind === "refused") {
    const r = callRefusal(call, tag);
    return { status: r.status, body: { ...r.body, run }, audit: `${tag}: Maps pull refused by the scraper app (request ${rid}): ${call.code}` };
  }
  return {
    status: 202,
    body: { run, retrying: true, error: mapsCodeWords(call.code ?? "not_live", tag, call.body ?? {}), code: call.code ?? "not_live" },
    audit: `${tag}: Maps pull asked of the scraper app (request ${rid}): no answer yet (${call.code ?? "not_live"}), sent again with the same request`,
  };
}

/**
 * POST /api/pull/maps/cancel {request_id}: cancels a Maps pull that is scraping or delivering (the scraper app sends
 * no further search; those already sent were paid for and still deliver). Preparing: 409 run_preparing (cancel again
 * once it is scraping). Already cancelled: 200 with the run. Done, failed or refused: 409.
 */
export async function mapsCancel(requestId: string, userId: string, env: Record<string, string | undefined> = process.env): Promise<MapsOutcome<Record<string, unknown>>> {
  const row = await withTx((c) => rowById(c, requestId), { readOnly: true, timeoutMs: 8_000 });
  if (!row) return { status: 404, body: { error: "No such Maps pull.", code: "unknown_run" } };
  const tag = row.client_tag;
  const view = () => withTx((c) => viewOne(c, row), { readOnly: true, timeoutMs: 8_000 });
  if (row.status === "cancelled") return { status: 200, body: { cancelled: true, run: await view() } };
  if (row.status === "refused") {
    const words = obj(row.last_answer).code === "not_made"
      ? "The scraper app never answered this Maps pull and its list has no run for it, so nothing was made and there is nothing to cancel."
      : "The scraper app refused this Maps pull, so nothing was made and there is nothing to cancel.";
    return { status: 409, body: { error: words, code: "run_closed", run: await view() } };
  }
  if (row.status === "done" || row.status === "failed") return { status: 409, body: { error: mapsCodeWords("run_closed", tag), code: "run_closed", run: await view() } };
  if (row.status === "starting" || !row.run_id) {
    return { status: 409, body: { error: "The scraper app has not answered this Maps pull's start yet, so there is nothing to cancel yet.", code: "starting", run: await view() } };
  }
  const conn = mapsConnection(env);
  if (!conn.ok) return { status: 409, body: { error: conn.why, code: "not_connected" } };
  const call = await api.cancel(conn.conn, row.run_id, userId);
  if (call.kind === "ok" && runOf(call.body)) {
    const after = await withTx((c) => recordAnswer(c, requestId, call, "cancel"), { timeoutMs: 8_000 });
    const run = await withTx((c) => viewOne(c, after), { readOnly: true, timeoutMs: 8_000 });
    return { status: 200, body: { cancelled: run?.status === "cancelled", run }, audit: `${tag}: Maps pull ${row.run_id} cancelled (request ${requestId})` };
  }
  if (call.kind === "refused" && call.code === "run_closed") {
    const read = await api.run(conn.conn, row.run_id);
    const after = await withTx((c) => recordAnswer(c, requestId, read, "read"), { timeoutMs: 8_000 });
    return { status: 409, body: { error: mapsCodeWords("run_closed", tag), code: "run_closed", run: await withTx((c) => viewOne(c, after), { readOnly: true, timeoutMs: 8_000 }) } };
  }
  if (call.kind === "refused") {
    const r = callRefusal(call, tag);
    return { status: r.status, body: { ...r.body, run: await view() } };
  }
  return {
    status: 503,
    body: { error: `${mapsCodeWords(call.code ?? "not_live", tag).replace(/ The same request is sent again.*$/, "")} Nothing was cancelled; try again.`, code: call.code ?? "not_live", run: await view() },
  };
}
