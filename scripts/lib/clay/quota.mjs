// Clay's search results allowance (migration 158's clay_quota): what each run
// answer says is left, the reserve a pull never goes under, and the pause after
// a 402.
//
// Clay counts results, not dollars: every person or company a run call returns
// counts once against the workspace's period quota, including the ones we then
// skip. Plans (Clay's docs, 2026-12-14): Free 100 per rolling 30 days; Trial
// 10,000 for the trial; Paid 1,000,000 per rolling 30 days (usage ages out
// daily at midnight UTC); legacy paid (Starter, Explorer, Pro) 1,000,000 a
// calendar year, reset on January 1 (UTC); Enterprise 10,000,000 per 30 days.
// A call asks for at most 500 on paid plans, 50 on Free and Trial. The
// allowance and the rate limit are shared with every key and with the CLI.
//
// period_quota comes back on run answers only (never on a create, never from
// the free reads) and is optional: when an answer has none, the last allowance
// read is kept. search_quota is the one search's own allowance.
//
// The reserve: a pull never takes the workspace under reserve_pct (15 by
// default, enrich_settings.clay_search) of the period's limit. Each page asks
// for no more than the room above the reserve, and a pull stops when there is
// none: "pulling more would leave under 15% of Clay's search results for this
// period". A Start is refused for more than the room, with the largest size
// allowed. While nothing has been read (or the last read is over an hour old,
// as others share the allowance) a pull's next page asks for 25 at most, to
// learn it. No other cap is added. A Clay count (C10 step 3, clay_runs
// purpose 'count') keeps the same reserve page by page, in a count's words
// ("counting more would leave under 15% ..."); its Start is refused when its
// check-in (the results it reads before it stops to ask) is larger than the
// room.
//
// A 402: Clay's message is stored and shown as Clay wrote it (at most 500
// characters, never a key). Only a 402 that names the period's limit pauses
// Clay until its reset (the first date the message states that is ahead, else
// the last reset read while it is still ahead); any other (per search, credits
// or a usage limit, a per-request one the client already asked again with 50,
// or one it can't read) pauses Clay until a person clears it. pauseAfter402
// reads the free credit balance with it, to tell which limit was hit, and
// keeps it beside the pause. A pause covers every Clay pull of the workspace
// (clay_quota.paused_*).
//
// Plain JavaScript: the worker, the routes and the tests share it.

/** The share of the period's limit a pull never goes under, by default (enrich_settings.clay_search.reserve_pct). */
export const RESERVE_PCT = 15;
/** A page's size while the allowance is not known (or last read over an hour ago). */
export const PROBE_SIZE = 25;
/** How old an allowance may be before the next page probes again. */
export const QUOTA_FRESH_MS = 60 * 60_000;
/** Pages in a row whose call failed with no data (each possibly charged) before a pull stops. */
export const LOST_PAGES_MAX = 3;
/** What a 402 can name (clay_quota.paused_kind). */
export const PAUSE_KINDS = Object.freeze(["period", "per_search", "per_request", "credits", "unknown"]);
const MESSAGE_MAX = 500;

const text = (v) => (v == null ? "" : String(v).trim());
const cut = (s, max) => {
  const t = String(s ?? "").toWellFormed();
  if (t.length <= max) return t;
  const c = t.charCodeAt(max - 1);
  return t.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
};
const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const fmt = (n) => Number(n).toLocaleString("en-US");
const isoOrNull = (v) => {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  if (typeof v !== "string" || !v.trim() || v.length > 64) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
/** A date for people: "1 January 2027" (UTC). */
export const dayText = (iso) => {
  const ms = Date.parse(String(iso ?? ""));
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "an unknown date";
};

/**
 * A run answer's period_quota, checked: { limit, used, remaining, resetsAt,
 * message }, or null when it is missing or not numbers (then the last one
 * read is kept).
 *
 * @param {unknown} v
 * @returns {{ limit: number, used: number, remaining: number, resetsAt: string | null, message: string | null } | null}
 */
export function periodQuotaOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const q = /** @type {Record<string, unknown>} */ (v);
  const limit = count(q.limit);
  const used = count(q.used);
  const remaining = count(q.remaining);
  if (limit === null || used === null || remaining === null) return null;
  return {
    limit,
    used,
    remaining,
    resetsAt: isoOrNull(q.resets_at ?? q.resetsAt),
    message: cut(text(q.display_message), 300) || null,
  };
}

/**
 * A run answer's search_quota (this search's own allowance), checked, or null.
 *
 * @param {unknown} v
 * @returns {{ limit: number, used: number, remaining: number } | null}
 */
export function searchQuotaOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const q = /** @type {Record<string, unknown>} */ (v);
  const limit = count(q.limit);
  const used = count(q.used);
  const remaining = count(q.remaining);
  return limit === null || used === null || remaining === null ? null : { limit, used, remaining };
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Every date (and time) a message states, in order, as ISO in UTC. A date alone is its midnight UTC. */
export function datesIn(message) {
  const s = String(message ?? "");
  /** @type {Array<{ at: number, iso: string }>} */
  const out = [];
  for (const m of s.matchAll(/\b(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?\b/g)) {
    const [, y, mo, d, h, mi, se, zone] = m;
    const z = zone ? (zone === "Z" ? "Z" : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone) : "Z";
    const ms = Date.parse(`${y}-${mo}-${d}T${h ?? "00"}:${mi ?? "00"}:${se ?? "00"}${z}`);
    if (Number.isFinite(ms)) out.push({ at: m.index ?? 0, iso: new Date(ms).toISOString() });
  }
  for (const m of s.matchAll(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)) {
    const ms = Date.UTC(Number(m[3]), MONTHS.indexOf(m[1].toLowerCase()), Number(m[2]));
    if (Number.isFinite(ms)) out.push({ at: m.index ?? 0, iso: new Date(ms).toISOString() });
  }
  return out.sort((a, b) => a.at - b.at).map((x) => x.iso);
}

/** The first date a message states, or null. */
export const dateIn = (message) => datesIn(message)[0] ?? null;

/**
 * Which limit a 402's message names, and how long Clay pauses for it.
 *   per_request  the most results one call may ask for (the client asks once more with 50)
 *   per_search   one search's allowance
 *   credits      data credits, or the key owner's or the workspace's usage limit
 *   period       the workspace's period allowance: paused until its reset
 *   unknown      a message none of these words fit
 * Only `period` with a reset still ahead (the first date the message states
 * that is ahead, else lastResetsAt while it is ahead) pauses until a time;
 * everything else pauses until a person clears it.
 *
 * @param {string | null | undefined} message  Clay's 402 message
 * @param {{ lastResetsAt?: string | null, now?: number }} [opts]
 * @returns {{ kind: "period" | "per_search" | "per_request" | "credits" | "unknown", resetsAt: string | null, until: string | null, needsPerson: boolean }}
 */
export function quota402(message, { lastResetsAt = null, now = Date.now() } = {}) {
  const m = String(message ?? "").toLowerCase();
  /** @type {"period" | "per_search" | "per_request" | "credits" | "unknown"} */
  let kind = "unknown";
  if (/per[\s_-]*request|results? (?:per|a|each) (?:request|call)|request (?:size )?limit/.test(m)) kind = "per_request";
  else if (/per[\s_-]*search|results? (?:per|a|each) search|search(?:'s)? (?:result )?(?:allowance|limit)/.test(m)) kind = "per_search";
  else if (/credit|usage limit|spend(?:ing)? limit|monthly limit/.test(m)) kind = "credits";
  else if (/\bperiod\b|per (?:30 days|year|month)|\b(?:annual|yearly)\b|result (?:quota|limit)|\bresets?\b/.test(m)) kind = "period";
  const ahead = (iso) => Boolean(iso) && Date.parse(/** @type {string} */ (iso)) > now;
  const stated = kind === "period" ? datesIn(message) : [];
  const known = kind === "period" ? isoOrNull(lastResetsAt) : null;
  const resetsAt = stated.find(ahead) ?? (ahead(known) ? known : null) ?? stated[0] ?? known;
  const until = kind === "period" && ahead(resetsAt) ? resetsAt : null;
  return { kind, resetsAt: resetsAt ?? null, until, needsPerson: until === null };
}

/** The results kept back: reserve_pct of the period's limit, rounded up. */
export function reserveOf(limit, pct = RESERVE_PCT) {
  const l = count(limit);
  const p = typeof pct === "number" && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : RESERVE_PCT;
  return l === null ? 0 : Math.ceil((l * p) / 100);
}

/**
 * The results a pull may still use before the reserve: remaining less the
 * reserve, never under 0. Null when the allowance is not known.
 *
 * @param {{ limit: number, remaining: number } | null | undefined} quota
 * @param {number} [pct]
 */
export function roomOf(quota, pct = RESERVE_PCT) {
  const limit = count(quota?.limit);
  const remaining = count(quota?.remaining);
  if (limit === null || remaining === null || limit <= 0) return null;
  return Math.max(0, Math.floor(remaining) - reserveOf(limit, pct));
}

/**
 * How many results the next page asks for, or why none:
 * the least of what the pull still wants, the page size, the most one call
 * may ask for, what is left of this search's own allowance and the room above
 * the reserve; while the allowance is not known (or last read over an hour
 * ago), at most PROBE_SIZE.
 *
 * @param {{ want: number, pageSize: number, quota?: { limit: number, remaining: number, resetsAt?: string | null } | null,
 *           readAt?: string | null, pct?: number, requestMax?: number | null, searchRemaining?: number | null, now?: number }} p
 * @returns {{ ask: number, probe: boolean, stop: null | { code: "clay_reserve" | "clay_search_spent" | "done", reason: string } }}
 */
export function pageAsk({ want, pageSize, quota = null, readAt = null, pct = RESERVE_PCT, requestMax = null, searchRemaining = null, now = Date.now() }) {
  const w = Math.max(0, Math.floor(Number(want) || 0));
  if (w === 0) return { ask: 0, probe: false, stop: { code: "done", reason: "The pull has the results it asked for." } };
  if (searchRemaining !== null && searchRemaining !== undefined && searchRemaining <= 0) {
    return { ask: 0, probe: false, stop: { code: "clay_search_spent", reason: "This Clay search's own allowance is used up." } };
  }
  let ask = Math.min(w, Math.max(1, Math.floor(Number(pageSize) || 1)), requestMax && requestMax > 0 ? requestMax : 500);
  if (searchRemaining !== null && searchRemaining !== undefined) ask = Math.min(ask, Math.floor(searchRemaining));
  const room = roomOf(quota, pct);
  const read = Date.parse(String(readAt ?? ""));
  const fresh = Number.isFinite(read) && now - read <= QUOTA_FRESH_MS;
  if (room === null || !fresh) return { ask: Math.min(ask, PROBE_SIZE), probe: true, stop: null };
  if (room <= 0) return { ask: 0, probe: false, stop: { code: "clay_reserve", reason: reserveStopText(quota, pct) } };
  return { ask: Math.min(ask, room), probe: false, stop: null };
}

/**
 * Why a pull stopped (or was refused) at the reserve, in plain words. A count's (C10 step 3, `noun` "count") says
 * counting.
 *
 * @param {{ resetsAt?: string | null } | null | undefined} quota
 * @param {number} [pct]
 * @param {"pull" | "count"} [noun]
 */
export function reserveStopText(quota, pct = RESERVE_PCT, noun = "pull") {
  const reset = quota?.resetsAt ? ` (it resets on ${dayText(quota.resetsAt)})` : "";
  return `Stopped: ${noun === "count" ? "counting" : "pulling"} more would leave under ${pct}% of Clay's search results for this period${reset}.`;
}

/**
 * Whether a pull of `size` may start against the last allowance read: refused
 * when it would take the workspace under the reserve, with the largest size
 * that fits. An allowance not read yet allows it (the first page probes).
 * A count (C10 step 3, `noun` "count") is checked at its check-in, the
 * results it reads before it stops to ask, in a count's words.
 *
 * @param {{ size: number, quota?: { limit: number, remaining: number, resetsAt?: string | null } | null, pct?: number,
 *           noun?: "pull" | "count" }} p
 * @returns {{ ok: boolean, known: boolean, largest: number | null, reason: string | null }}
 */
export function startRoom({ size, quota = null, pct = RESERVE_PCT, noun = "pull" }) {
  const room = roomOf(quota, pct);
  if (room === null) return { ok: true, known: false, largest: null, reason: null };
  const n = Math.max(0, Math.floor(Number(size) || 0));
  if (n <= room) return { ok: true, known: true, largest: room, reason: null };
  const left = fmt(quota?.remaining ?? 0);
  const reset = quota?.resetsAt ? `, resetting on ${dayText(quota.resetsAt)}` : "";
  const count = noun === "count";
  const reason = room > 0
    ? count
      ? `A count that reads ${fmt(n)} before it stops to ask would leave under ${pct}% of Clay's search results for this period (${left} left${reset}). The most a count can read now is ${fmt(room)}.`
      : `A pull of ${fmt(n)} would leave under ${pct}% of Clay's search results for this period (${left} left${reset}). The largest pull now is ${fmt(room)}.`
    : `No Clay ${count ? "count" : "pull"} can start: ${left} search results are left this period${reset}, and ${pct}% of the period's ${fmt(quota?.limit ?? 0)} is kept back.`;
  return { ok: false, known: true, largest: room, reason };
}

/**
 * The run of failed pages: a page whose call failed with no data (possibly
 * charged) adds one, a clean page ends it. At LOST_PAGES_MAX in a row the pull
 * stops.
 *
 * @param {number} previous
 * @param {{ possiblyCharged?: number, failed?: boolean }} page  failed: the call ended with no page at all
 */
export function lostPageStreak(previous, { possiblyCharged = 0, failed = false } = {}) {
  const lost = failed || possiblyCharged > 0;
  const streak = lost ? Math.max(0, Math.floor(Number(previous) || 0)) + 1 : 0;
  return { streak, stop: streak >= LOST_PAGES_MAX };
}

/**
 * A clay_quota row's pause: on (until a time, or until a person clears it),
 * or not. A pause whose time has passed is over by itself.
 *
 * @param {{ paused_at?: unknown, paused_until?: unknown, paused_kind?: unknown, paused_message?: unknown } | null | undefined} row
 * @param {number} [now]
 * @returns {{ paused: boolean, until: string | null, needsPerson: boolean, kind: string | null, message: string | null, since: string | null }}
 */
export function pauseOf(row, now = Date.now()) {
  const since = isoOrNull(row?.paused_at);
  const until = isoOrNull(row?.paused_until);
  const kind = typeof row?.paused_kind === "string" && PAUSE_KINDS.includes(row.paused_kind) ? row.paused_kind : null;
  const message = typeof row?.paused_message === "string" ? row.paused_message : null;
  if (!since || (until && Date.parse(until) <= now)) return { paused: false, until: null, needsPerson: false, kind, message, since: null };
  return { paused: true, until, needsPerson: until === null, kind, message, since };
}

const KIND_WORDS = {
  period: "the period's search results",
  per_search: "one search's results",
  per_request: "the results one call may ask for",
  credits: "the workspace's credits or a usage limit",
  unknown: "a limit",
};

/** Why Clay pulls wait, in plain words, with Clay's own message. */
export function pauseText(p) {
  if (!p?.paused) return null;
  const what = KIND_WORDS[/** @type {keyof typeof KIND_WORDS} */ (p.kind ?? "unknown")] ?? KIND_WORDS.unknown;
  const when = p.until ? `until it resets on ${dayText(p.until)}` : "until a person clears the pause";
  return `Clay pulls are paused ${when}: Clay said ${what} ran out (402).${p.message ? ` Clay's words: "${p.message}"` : ""}`;
}

// ── clay_quota (migration 158) ──────────────────────────────────────────────

const QUOTA_FIELDS = `workspace_id, demo, workspace_name, period_limit::float8 AS period_limit, period_used::float8 AS period_used,
  period_remaining::float8 AS period_remaining, resets_at, display_message, quota_read_at, request_max, paused_at, paused_until,
  paused_kind, paused_message, paused_credits, cleared_at, cleared_by, updated_at`;

/** A workspace id as clay_quota keeps it, or null. */
export function workspaceIdOf(v) {
  const t = text(v);
  return /^[A-Za-z0-9_-]{1,64}$/.test(t) ? t : null;
}

/**
 * The workspace's row (null when none was written yet), as stored, with
 * `quota` (the allowance as pageAsk reads it, or null) and `pause` (pauseOf).
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ workspaceId: string, demo?: boolean, now?: number }} p
 */
export async function readClayQuota(db, { workspaceId, demo = false, now = Date.now() }) {
  const id = workspaceIdOf(workspaceId);
  if (!id) return null;
  const { rows: [r] } = await db.query(`SELECT ${QUOTA_FIELDS} FROM clay_quota WHERE workspace_id = $1 AND demo = $2`, [id, demo === true]);
  if (!r) return null;
  const read = r.period_limit === null || r.period_remaining === null
    ? null
    : { limit: Number(r.period_limit), used: Number(r.period_used ?? 0), remaining: Number(r.period_remaining), resetsAt: isoOrNull(r.resets_at) };
  // An allowance whose reset has passed is no longer known: the period reset (or aged out) since it was read. Kept as
  // known, a reserve reached before the reset would refuse every Start after it (the Clay tab's and a lead run's Clay
  // steps alike), and nothing would ever read it again: only a pull's page does, and the first page of a pull with
  // the allowance unknown asks for 25 at most (pageAsk).
  const quota = read && read.resetsAt && Date.parse(read.resetsAt) <= now ? null : read;
  return { ...r, quota, readAt: isoOrNull(r.quota_read_at), pause: pauseOf(r, now) };
}

/**
 * Keeps what a run answer said is left. With no period_quota in the answer
 * the last allowance is kept (only the workspace's name and the most one call
 * may ask for are written). Makes the row on its first write.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ workspaceId: string, demo?: boolean, workspaceName?: string | null, quota?: ReturnType<typeof periodQuotaOf>,
 *           requestMax?: number | null }} p
 */
export async function recordPeriodQuota(db, { workspaceId, demo = false, workspaceName = null, quota = null, requestMax = null }) {
  const id = workspaceIdOf(workspaceId);
  if (!id) throw new Error("A Clay workspace id is 1 to 64 letters, digits, _ or -");
  const name = workspaceName ? cut(text(workspaceName), 200) || null : null;
  const most = Number.isInteger(requestMax) && /** @type {number} */ (requestMax) >= 1 && /** @type {number} */ (requestMax) <= 500 ? requestMax : null;
  const q = quota ? periodQuotaOf({ limit: quota.limit, used: quota.used, remaining: quota.remaining, resets_at: quota.resetsAt, display_message: quota.message }) : null;
  if (!q) {
    await db.query(
      `INSERT INTO clay_quota (workspace_id, demo, workspace_name, request_max) VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, demo) DO UPDATE
         SET workspace_name = coalesce(EXCLUDED.workspace_name, clay_quota.workspace_name),
             request_max = coalesce(EXCLUDED.request_max, clay_quota.request_max)`,
      [id, demo === true, name, most]
    );
    return;
  }
  await db.query(
    `INSERT INTO clay_quota (workspace_id, demo, workspace_name, period_limit, period_used, period_remaining, resets_at, display_message,
                             quota_read_at, request_max)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9)
     ON CONFLICT (workspace_id, demo) DO UPDATE
       SET workspace_name = coalesce(EXCLUDED.workspace_name, clay_quota.workspace_name),
           period_limit = EXCLUDED.period_limit, period_used = EXCLUDED.period_used, period_remaining = EXCLUDED.period_remaining,
           resets_at = coalesce(EXCLUDED.resets_at, clay_quota.resets_at), display_message = EXCLUDED.display_message,
           quota_read_at = EXCLUDED.quota_read_at, request_max = coalesce(EXCLUDED.request_max, clay_quota.request_max)`,
    [id, demo === true, name, q.limit, q.used, q.remaining, q.resetsAt, q.message, most]
  );
}

/**
 * Pauses every Clay pull of the workspace after a 402: until the period's
 * reset when the message names the period's limit and a reset is ahead, else
 * until a person clears it. Keeps Clay's message (at most 500 characters,
 * scrub it of the key first) and the free credit balance read with it.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ workspaceId: string, demo?: boolean, message?: string | null,
 *           credits?: { balance: number | null, actionBalance?: number | null, userLimit?: number | null, userBalance?: number | null } | null,
 *           now?: number }} p
 * @returns {Promise<ReturnType<typeof quota402>>}
 */
export async function recordClayPause(db, { workspaceId, demo = false, message = null, credits = null, now = Date.now() }) {
  const id = workspaceIdOf(workspaceId);
  if (!id) throw new Error("A Clay workspace id is 1 to 64 letters, digits, _ or -");
  const before = await readClayQuota(db, { workspaceId: id, demo, now });
  const q = quota402(message, { lastResetsAt: before?.quota?.resetsAt ?? null, now });
  const words = cut(text(message), MESSAGE_MAX) || null;
  const snapshot = credits
    ? {
        balance: count(credits.balance),
        action_balance: count(credits.actionBalance ?? null),
        user_limit: count(credits.userLimit ?? null),
        user_balance: count(credits.userBalance ?? null),
        read_at: new Date(now).toISOString(),
      }
    : null;
  await db.query(
    `INSERT INTO clay_quota (workspace_id, demo, paused_at, paused_until, paused_kind, paused_message, paused_credits, cleared_at, cleared_by)
     VALUES ($1, $2, to_timestamp($3::float8 / 1000), $4, $5, $6, $7, NULL, NULL)
     ON CONFLICT (workspace_id, demo) DO UPDATE
       SET paused_at = EXCLUDED.paused_at, paused_until = EXCLUDED.paused_until, paused_kind = EXCLUDED.paused_kind,
           paused_message = EXCLUDED.paused_message, paused_credits = coalesce(EXCLUDED.paused_credits, clay_quota.paused_credits),
           cleared_at = NULL, cleared_by = NULL`,
    [id, demo === true, now, q.until, q.kind, words, snapshot ? JSON.stringify(snapshot) : null]
  );
  return q;
}

/**
 * What the engine does with a 402 (a ClayError of kind "quota"): reads the
 * free credit balance, which says which limit was hit (data credits, the key
 * owner's monthly limit; a read that fails is left out, never retried here),
 * then pauses the workspace's Clay pulls with Clay's message (recordClayPause).
 * Answers the pause.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ credits: (opts?: { stop?: () => boolean }) => Promise<{ balance: number, actionBalance: number | null,
 *           userLimit: number | null, userBalance: number | null }> }} client  a Clay client (client.mjs)
 * @param {{ workspaceId: string, demo?: boolean, message?: string | null, stop?: () => boolean, now?: number }} p
 */
export async function pauseAfter402(db, client, { workspaceId, demo = false, message = null, stop = () => false, now = Date.now() }) {
  let credits = null;
  try {
    credits = await client.credits({ stop });
  } catch {
    credits = null; // the pause matters more than the balance: it is recorded either way
  }
  return recordClayPause(db, { workspaceId, demo, message, credits, now });
}

/**
 * Ends the workspace's pause (a person did it: `by` is their id, null for
 * the SQL editor). Clay's message and the kind are kept, for the record.
 * Answers whether a pause was on.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} db
 * @param {{ workspaceId: string, demo?: boolean, by?: string | null }} p
 */
export async function clearClayPause(db, { workspaceId, demo = false, by = null }) {
  const id = workspaceIdOf(workspaceId);
  if (!id) return false;
  const { rowCount } = await db.query(
    `UPDATE clay_quota SET paused_at = NULL, paused_until = NULL, cleared_at = now(), cleared_by = $3
      WHERE workspace_id = $1 AND demo = $2 AND paused_at IS NOT NULL`,
    [id, demo === true, by]
  );
  return (rowCount ?? 0) > 0;
}
