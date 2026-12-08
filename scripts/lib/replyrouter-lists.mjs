// ReplyRouter's exclusion list and service-area removals, applied to every
// push (ReplyRouter's ask, 2026-12-04: "since your pushes don't call us, they
// skip our exclusion list (people who asked to be removed, wrong person, etc.)
// and our service-area removals ... please call both endpoints from every push
// path"). Every push goes through scripts/push-worker.mjs, which uses this file.
//
// TWO HALVES.
//   The sync copies ReplyRouter's lists into the Lead Database (migration 144):
//     - GET /api/exclusions/blocked: one list for every client, read as changes
//       since the last address read (5,000 a page, oldest change first; while
//       next_after is set, ask again with since=next_since&after=next_after).
//     - GET /api/service-area/blocked?tag=: per client, the contacts taken out
//       (all current ones without since; with since, what changed after it,
//       paged by address) and removed_places, the FULL list on every read, so a
//       client's places are replaced each time (a change sent back to review or
//       cancelled drops out).
//     It runs in any push worker that has REPLYROUTER_URL, EXCLUSIONS_API_KEY
//     and SERVICE_AREA_API_KEY, whether the check is on or not (so the copies
//     are ready before it is). A lease in rr_sync_state lets one worker copy a
//     list at a time; each list is copied at most every 5 minutes, a failed copy
//     is tried again after a minute, and a client's service-area list is read
//     only while it has a push open (plus a full read once a day).
//   The check (switch enrich_settings.replyrouter_lists = {"enabled": true}; no
//     row is off) runs before every push, for every lead:
//     - excluded: skipped, for every client; an exclusion with scope "others"
//       still lets the clients in its own_tags have the contact;
//     - taken out of this client's service area: skipped for this client only;
//     - in a place this client removed, from the place's removal date (UTC): a
//       ZIP place matches the lead's ZIP (leads.postal_code), a city place its
//       city and state together, a state place its state; exact places only, no
//       radius, US leads only; other clients are not affected.
//     A skipped lead gets the reason ("ReplyRouter exclusion: <category>",
//     "ReplyRouter service-area removal: ...") and is never retried.
//     Until the exclusion list has been read to the end once, no push runs. A
//     client whose service-area list was never read waits for the first read
//     (its leads go back to the queue untouched); if that read FAILS (ReplyRouter
//     refused the key, timed out or answered badly), its leads go ahead with the
//     exclusion list only, and its service-area removals apply from the first
//     read that works. (2026-12-07: ReplyRouter refused the service-area key and
//     every push waited about two hours.) A copy that later fails to refresh is
//     still used.

/** The enrich_settings key of the check's switch. */
export const RR_SETTING_KEY = "replyrouter_lists";
/** The switch's row. */
export const RR_SETTINGS_SQL = `SELECT value FROM enrich_settings WHERE key = '${RR_SETTING_KEY}'`;
/** A list is copied at most this often. */
export const RR_SYNC_EVERY_S = 300;
/** A failed copy is tried again after this. */
export const RR_RETRY_AFTER_S = 60;
/** How long one worker holds a list's lease. */
export const RR_LEASE_S = 180;
/** A client's service-area list is read in full (not as changes) at least this often. */
export const RR_FULL_EVERY_S = 24 * 3600;
/** Pages read for one list in one copy (5,000 each); the exclusion list carries on next time. */
export const RR_MAX_PAGES = 40;
/** One request to ReplyRouter. */
export const RR_TIMEOUT_MS = 20_000;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number }> }} Db
 * @typedef {Db & { connect: () => Promise<Db & { release: () => void }> }} Pool
 * @typedef {{ ok: true, base: string, exclusionsKey: string, serviceAreaKey: string } | { ok: false, missing: string[] }} RrConfig
 * @typedef {(url: string, init?: any) => Promise<any>} FetchFn
 */

/**
 * The switch. Off unless "enabled" is exactly true. Pure.
 *
 * @param {unknown} value  enrich_settings.value of the replyrouter_lists row, or null
 * @returns {{ enabled: boolean }}
 */
export function rrSettings(value) {
  const v = value && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
  return { enabled: v.enabled === true };
}

/**
 * The switch, from the database. A database without enrich_settings is off;
 * any other failure throws.
 *
 * @param {Db} db
 * @returns {Promise<{ enabled: boolean }>}
 */
export async function readRrSettings(db) {
  try {
    const { rows } = await db.query(RR_SETTINGS_SQL);
    return rrSettings(rows[0]?.value ?? null);
  } catch (e) {
    if (/** @type {{ code?: string }} */ (e)?.code === "42P01") return rrSettings(null);
    throw e;
  }
}

/**
 * Whether the check is on (the synchronous push route closes while it is).
 *
 * @param {Db} db
 * @returns {Promise<boolean>}
 */
export async function rrEnabled(db) {
  return (await readRrSettings(db)).enabled;
}

/**
 * Where ReplyRouter is and the two keys, from the environment. Pure.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {RrConfig}
 */
export function rrConfig(env) {
  const raw = String(env.REPLYROUTER_URL ?? "").trim();
  const exclusionsKey = String(env.EXCLUSIONS_API_KEY ?? "").trim();
  const serviceAreaKey = String(env.SERVICE_AREA_API_KEY ?? "").trim();
  const missing = [];
  if (!raw) missing.push("REPLYROUTER_URL");
  if (!exclusionsKey) missing.push("EXCLUSIONS_API_KEY");
  if (!serviceAreaKey) missing.push("SERVICE_AREA_API_KEY");
  if (missing.length) return { ok: false, missing };
  let base;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    base = `${u.protocol}//${u.host}`;
  } catch {
    return { ok: false, missing: ["REPLYROUTER_URL (not an address)"] };
  }
  return { ok: true, base, exclusionsKey, serviceAreaKey };
}

/**
 * GET one ReplyRouter page. Throws on a failure, never with the key or the
 * query (which can carry an address) in the message.
 *
 * @param {Extract<RrConfig, { ok: true }>} cfg
 * @param {string} path  with its query
 * @param {string} key
 * @param {FetchFn} [fetchFn]
 * @returns {Promise<any>}
 */
export async function rrGet(cfg, path, key, fetchFn = globalThis.fetch) {
  const where = `ReplyRouter GET ${path.split("?")[0]}`;
  let res;
  try {
    res = await fetchFn(cfg.base + path, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(RR_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`${where}: ${e instanceof Error ? e.message : "network error"}`);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = typeof json?.error === "string" ? json.error : text;
    throw Object.assign(new Error(`${where} -> ${res.status}: ${String(msg).slice(0, 200)}`), { status: res.status });
  }
  if (!json || typeof json !== "object") throw new Error(`${where}: the answer is not JSON`);
  return json;
}

const lowerEmail = (e) => String(e ?? "").trim().toLowerCase();
const upperTag = (t) => String(t ?? "").trim().toUpperCase();
const isoOrNull = (v) => {
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** A city as the check compares it: lower case, single spaces. Pure. */
export const normCity = (c) => String(c ?? "").trim().toLowerCase().replace(/\s+/g, " ") || null;

/**
 * Exclusion rows as stored: address lower-cased (one row per address, the
 * latest change wins), anything but blocked: false is blocked, anything but
 * scope "others" is "all", own_tags upper-cased. Pure.
 *
 * @param {any[]} list  ReplyRouter's `blocked`
 */
export function exclusionRows(list) {
  /** @type {Map<string, { email: string, blocked: boolean, category: string | null, scope: "all" | "others", own_tags: string[], changed_at: string | null }>} */
  const byEmail = new Map();
  for (const x of Array.isArray(list) ? list : []) {
    const email = lowerEmail(x?.email);
    if (!email) continue;
    const row = {
      email,
      blocked: x?.blocked !== false,
      category: x?.category == null || String(x.category).trim() === "" ? null : String(x.category).trim(),
      scope: /** @type {"all" | "others"} */ (x?.scope === "others" ? "others" : "all"),
      own_tags: Array.isArray(x?.own_tags) ? [...new Set(x.own_tags.map(upperTag).filter(Boolean))] : [],
      changed_at: isoOrNull(x?.changed_at),
    };
    const prev = byEmail.get(email);
    if (!prev || (row.changed_at ?? "") >= (prev.changed_at ?? "")) byEmail.set(email, row);
  }
  return [...byEmail.values()];
}

/**
 * A client's service-area contact rows: address lower-cased, one per address
 * (the latest change wins), anything but blocked: false is blocked. Pure.
 *
 * @param {any[]} list  ReplyRouter's `blocked`
 */
export function serviceAreaRows(list) {
  const byEmail = new Map();
  for (const x of Array.isArray(list) ? list : []) {
    const email = lowerEmail(x?.email);
    if (!email) continue;
    const id = Number(x?.change_id);
    const row = { email, blocked: x?.blocked !== false, changed_at: isoOrNull(x?.changed_at), change_id: Number.isSafeInteger(id) ? id : null };
    const prev = byEmail.get(email);
    if (!prev || (row.changed_at ?? "") >= (prev.changed_at ?? "")) byEmail.set(email, row);
  }
  return [...byEmail.values()];
}

/**
 * A client's removed places as stored. A ZIP place needs 5 digits, a city
 * place a city and a state, a state place a state; anything else (another
 * type, a place missing those) is left out and counted. A removal date that is
 * not a date counts from `today`, never later. Pure.
 *
 * @param {any[]} list  ReplyRouter's `removed_places`
 * @param {string} today  YYYY-MM-DD (UTC)
 * @returns {{ rows: Array<{ place_type: "zip" | "city" | "state", label: string | null, state: string | null, city_key: string | null, zip: string | null, removal_date: string, change_id: number | null }>, dropped: number }}
 */
export function placeRows(list, today) {
  const rows = [];
  let dropped = 0;
  for (const p of Array.isArray(list) ? list : []) {
    const type = String(p?.type ?? "").trim().toLowerCase();
    const state = p?.state ? String(p.state).trim().toUpperCase() || null : null;
    const zip = type === "zip" ? (/\d{5}/.exec(String(p?.zip ?? p?.label ?? ""))?.[0] ?? null) : null;
    const cityKey = type === "city" ? normCity(p?.city) : null;
    const ok = (type === "zip" && zip) || (type === "city" && cityKey && state) || (type === "state" && state);
    if (!ok) { dropped++; continue; }
    const id = Number(p?.change_id);
    rows.push({
      place_type: /** @type {"zip" | "city" | "state"} */ (type),
      label: p?.label == null ? null : String(p.label),
      state,
      city_key: cityKey,
      zip,
      removal_date: /^\d{4}-\d{2}-\d{2}/.exec(String(p?.removal_date ?? ""))?.[0] ?? today,
      change_id: Number.isSafeInteger(id) ? id : null,
    });
  }
  return { rows, dropped };
}

const todayUtc = () => new Date().toISOString().slice(0, 10);

// ── The sync ────────────────────────────────────────────────────────────────

/**
 * Takes a list's lease when the list is due (or `force`), and no other worker
 * holds it. The list's state, or null.
 */
async function claim(db, feed, tag, owner, force) {
  await db.query(`INSERT INTO rr_sync_state (feed, client_tag) VALUES ($1, $2) ON CONFLICT (feed, client_tag) DO NOTHING`, [feed, tag]);
  const { rows } = await db.query(
    `UPDATE rr_sync_state SET lease_owner = $3, lease_until = now() + make_interval(secs => $4)
      WHERE feed = $1 AND client_tag = $2
        AND (lease_until IS NULL OR lease_until < now())
        AND ($5 OR ((ok_at IS NULL OR ok_at < now() - make_interval(secs => $6))
                    AND (tried_at IS NULL OR tried_at < now() - make_interval(secs => $7))))
      RETURNING cursor_since, cursor_after, complete_at, full_at, ok_at`,
    [feed, tag, owner, RR_LEASE_S, force === true, RR_SYNC_EVERY_S, RR_RETRY_AFTER_S]
  );
  return rows[0] ?? null;
}

async function failed(db, feed, tag, owner, e) {
  const msg = e instanceof Error ? e.message : String(e);
  await db.query(
    `UPDATE rr_sync_state SET tried_at = now(), error = $4, lease_owner = NULL, lease_until = NULL
      WHERE feed = $1 AND client_tag = $2 AND lease_owner = $3`,
    [feed, tag, owner, msg.slice(0, 500)]
  ).catch(() => {});
  return msg;
}

/** Runs fn(client) in one transaction while the lease is still this worker's; false when it was lost. */
async function underLease(pool, feed, tag, owner, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL statement_timeout = '120s'");
    const { rows } = await c.query(
      `SELECT 1 FROM rr_sync_state WHERE feed = $1 AND client_tag = $2 AND lease_owner = $3 FOR UPDATE`, [feed, tag, owner]);
    if (rows.length === 0) { await c.query("ROLLBACK"); return false; }
    await fn(c);
    await c.query("COMMIT");
    return true;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const UPSERT_EXCLUSIONS_SQL = `INSERT INTO rr_exclusions (email, blocked, category, scope, own_tags, changed_at, synced_at)
SELECT x.email, x.blocked, x.category, x.scope, coalesce(x.own_tags, '{}'), coalesce(x.changed_at, now()), now()
  FROM jsonb_to_recordset($1::jsonb) AS x(email text, blocked boolean, category text, scope text, own_tags text[], changed_at timestamptz)
ON CONFLICT (email) DO UPDATE
   SET blocked = EXCLUDED.blocked, category = EXCLUDED.category, scope = EXCLUDED.scope,
       own_tags = EXCLUDED.own_tags, changed_at = EXCLUDED.changed_at, synced_at = now()
 WHERE rr_exclusions.changed_at <= EXCLUDED.changed_at`;

/**
 * Copies the exclusion list's changes since the last copy (all of it the first
 * time), page by page; where it got to is kept after every page.
 *
 * @param {Pool} pool
 * @param {Extract<RrConfig, { ok: true }>} cfg
 * @param {{ owner: string, fetchFn?: FetchFn, force?: boolean }} opts
 */
export async function syncExclusions(pool, cfg, { owner, fetchFn = globalThis.fetch, force = false }) {
  const feed = "exclusions";
  const st = await claim(pool, feed, "", owner, force);
  if (!st) return { feed, status: "not_due" };
  let since = st.cursor_since ?? null;
  let after = st.cursor_after ?? "";
  let pages = 0;
  let rows = 0;
  let complete = false;
  try {
    for (;;) {
      const q = new URLSearchParams();
      if (since) q.set("since", since);
      if (after) q.set("after", after);
      const qs = q.toString();
      const json = await rrGet(cfg, `/api/exclusions/blocked${qs ? `?${qs}` : ""}`, cfg.exclusionsKey, fetchFn);
      if (!Array.isArray(json.blocked)) throw new Error("ReplyRouter's exclusion answer has no blocked list");
      const list = exclusionRows(json.blocked);
      const last = json.blocked[json.blocked.length - 1];
      if (json.next_after) {
        since = String(json.next_since ?? last?.changed_at ?? since ?? "");
        after = String(json.next_after);
      } else if (last) {
        since = String(last.changed_at);
        after = String(last.email);
      }
      // The page and where it got to, together: a later page that fails leaves both as they are.
      const kept = await underLease(pool, feed, "", owner, async (c) => {
        if (list.length) await c.query(UPSERT_EXCLUSIONS_SQL, [JSON.stringify(list)]);
        await c.query(`UPDATE rr_sync_state SET cursor_since = $2, cursor_after = $3 WHERE feed = $1 AND client_tag = ''`, [feed, since, after]);
      });
      if (!kept) return { feed, status: "lost_lease", pages, rows };
      pages++;
      rows += json.blocked.length;
      if (!json.next_after) { complete = true; break; }
      if (pages >= RR_MAX_PAGES) break;
    }
    // A copy cut short at the page limit is due again at once (the rest next pass).
    await pool.query(
      `UPDATE rr_sync_state
          SET ok_at = CASE WHEN $3 THEN now() ELSE now() - make_interval(secs => $5) END,
              tried_at = CASE WHEN $3 THEN now() ELSE NULL END,
              complete_at = CASE WHEN $3 THEN coalesce(complete_at, now()) ELSE complete_at END,
              error = NULL, lease_owner = NULL, lease_until = NULL
        WHERE feed = $1 AND client_tag = $2 AND lease_owner = $4`,
      [feed, "", complete, owner, RR_SYNC_EVERY_S + 1]
    );
    return { feed, status: complete ? "ok" : "partial", pages, rows };
  } catch (e) {
    return { feed, status: "error", error: await failed(pool, feed, "", owner, e), pages, rows };
  }
}

const UPSERT_BLOCKS_SQL = `INSERT INTO rr_service_area_blocks (client_tag, email, blocked, changed_at, change_id, synced_at)
SELECT $2, x.email, x.blocked, x.changed_at, x.change_id, now()
  FROM jsonb_to_recordset($1::jsonb) AS x(email text, blocked boolean, changed_at timestamptz, change_id bigint)
ON CONFLICT (client_tag, email) DO UPDATE
   SET blocked = EXCLUDED.blocked, changed_at = EXCLUDED.changed_at, change_id = EXCLUDED.change_id, synced_at = now()`;

const INSERT_PLACES_SQL = `INSERT INTO rr_service_area_places
       (client_tag, place_type, label, state, state_name, city_key, zip, removal_date, change_id, synced_at)
SELECT $2, x.place_type, x.label, x.state,
       (SELECT lower(g.name) FROM geo_admin1 g WHERE g.country_code = 'US' AND g.state_code = x.state LIMIT 1),
       x.city_key, x.zip, x.removal_date, x.change_id, now()
  FROM jsonb_to_recordset($1::jsonb)
       AS x(place_type text, label text, state text, city_key text, zip text, removal_date date, change_id bigint)`;

/**
 * Copies one client's service-area list: the contacts (in full once a day and
 * the first time, else the changes since the last copy) and the removed places
 * (always the full list, replacing the client's rows), in one transaction.
 *
 * @param {Pool} pool
 * @param {Extract<RrConfig, { ok: true }>} cfg
 * @param {string} tag
 * @param {{ owner: string, fetchFn?: FetchFn, force?: boolean, full?: boolean }} opts
 */
export async function syncServiceArea(pool, cfg, tag, { owner, fetchFn = globalThis.fetch, force = false, full: forceFull = false }) {
  const feed = "service_area";
  const T = upperTag(tag);
  if (!T) return { feed, tag: T, status: "skipped" };
  const st = await claim(pool, feed, T, owner, force);
  if (!st) return { feed, tag: T, status: "not_due" };
  const full = forceFull || !st.cursor_since || !st.full_at || Date.now() - new Date(st.full_at).getTime() > RR_FULL_EVERY_S * 1000;
  try {
    let after = "";
    let nextSince = null;
    let places = [];
    let pages = 0;
    const blocked = [];
    for (;;) {
      const q = new URLSearchParams({ tag: T });
      if (!full) q.set("since", st.cursor_since);
      if (after) q.set("after", after);
      const json = await rrGet(cfg, `/api/service-area/blocked?${q.toString()}`, cfg.serviceAreaKey, fetchFn);
      if (!Array.isArray(json.blocked) || !Array.isArray(json.removed_places)) {
        throw new Error(`ReplyRouter's service-area answer for ${T} has no blocked list or no removed_places`);
      }
      // The first page's read time (less a minute) is the next copy's since; the last page's places are the newest.
      if (nextSince == null && json.next_since) nextSince = String(json.next_since);
      places = json.removed_places;
      blocked.push(...json.blocked);
      pages++;
      if (!json.next_after) break;
      if (pages >= RR_MAX_PAGES) throw new Error(`ReplyRouter's service-area list for ${T} runs past ${RR_MAX_PAGES} pages`);
      after = String(json.next_after);
    }
    const rows = serviceAreaRows(blocked);
    const pl = placeRows(places, todayUtc());
    const kept = await underLease(pool, feed, T, owner, async (c) => {
      if (full) await c.query(`DELETE FROM rr_service_area_blocks WHERE client_tag = $1`, [T]);
      if (rows.length) await c.query(UPSERT_BLOCKS_SQL, [JSON.stringify(rows), T]);
      await c.query(`DELETE FROM rr_service_area_places WHERE client_tag = $1`, [T]);
      if (pl.rows.length) await c.query(INSERT_PLACES_SQL, [JSON.stringify(pl.rows), T]);
      await c.query(
        `UPDATE rr_sync_state
            SET cursor_since = coalesce($3, cursor_since), ok_at = now(), tried_at = now(), error = NULL,
                full_at = CASE WHEN $4 THEN now() ELSE full_at END, lease_owner = NULL, lease_until = NULL
          WHERE feed = $1 AND client_tag = $2`,
        [feed, T, nextSince, full]
      );
    });
    if (!kept) return { feed, tag: T, status: "lost_lease" };
    return { feed, tag: T, status: "ok", full, contacts: rows.length, places: pl.rows.length, droppedPlaces: pl.dropped, pages };
  } catch (e) {
    return { feed, tag: T, status: "error", error: await failed(pool, feed, T, owner, e) };
  }
}

/** The clients with a push open: their service-area lists are the ones kept fresh. */
export const RR_ACTIVE_TAGS_SQL = `SELECT DISTINCT upper(btrim(client_tag)) AS tag FROM push_batches
 WHERE client_tag IS NOT NULL AND btrim(client_tag) <> '' AND status IN ('pending', 'gathering', 'processing', 'scoring')
 ORDER BY 1`;

/**
 * One pass: the exclusion list, then every client with a push open, each only
 * when due. Stops starting new clients after `budgetMs`.
 *
 * @param {Pool} pool
 * @param {Extract<RrConfig, { ok: true }>} cfg
 * @param {{ owner: string, fetchFn?: FetchFn, budgetMs?: number }} opts
 */
export async function syncPass(pool, cfg, { owner, fetchFn = globalThis.fetch, budgetMs = 60_000 }) {
  const t0 = Date.now();
  const out = [await syncExclusions(pool, cfg, { owner, fetchFn })];
  const { rows } = await pool.query(RR_ACTIVE_TAGS_SQL);
  for (const r of rows) {
    if (Date.now() - t0 > budgetMs) break;
    out.push(await syncServiceArea(pool, cfg, r.tag, { owner, fetchFn }));
  }
  return out;
}

// ── The check ───────────────────────────────────────────────────────────────

/**
 * Whether the copies can be used: the exclusion list read to the end once,
 * and each client's service-area list read once. A client whose list was never
 * read and whose last read FAILED is in `unreadable` (tag -> the error): the
 * push does not wait for it (see the header). Tables not there yet (migration
 * 144 not applied): nothing is ready.
 *
 * @param {Db} db
 * @param {string[]} tags
 * @returns {Promise<{ exclusions: boolean, tags: Map<string, boolean>, unreadable: Map<string, string>, missing?: boolean }>}
 */
export async function rrReadiness(db, tags) {
  const T = [...new Set((tags ?? []).map(upperTag).filter(Boolean))];
  const ready = { exclusions: false, tags: new Map(T.map((t) => [t, false])), unreadable: new Map() };
  try {
    const { rows } = await db.query(
      `SELECT feed, client_tag, complete_at IS NOT NULL AS complete, ok_at IS NOT NULL AS ok, error FROM rr_sync_state
        WHERE (feed = 'exclusions' AND client_tag = '') OR (feed = 'service_area' AND client_tag = ANY ($1::text[]))`,
      [T]
    );
    for (const r of rows) {
      if (r.feed === "exclusions") ready.exclusions = r.complete === true;
      else {
        ready.tags.set(r.client_tag, r.ok === true);
        if (r.ok !== true && r.error) ready.unreadable.set(r.client_tag, String(r.error));
      }
    }
    return ready;
  } catch (e) {
    if (/** @type {{ code?: string }} */ (e)?.code === "42P01") return { ...ready, missing: true };
    throw e;
  }
}

/**
 * Per lead ($1 lead ids, $2 the batch's client tag or null): the exclusion's
 * category, whether this client took the contact out, and the label of a
 * removed place the lead is in. Untagged batches: exclusions only.
 */
export const RR_GATE_SQL = `SELECT l.id,
  (SELECT coalesce(e.category, 'excluded') FROM rr_exclusions e
    WHERE e.email = lower(btrim(l.email)) AND e.blocked
      AND (e.scope <> 'others' OR $2::text IS NULL OR NOT (upper(btrim($2::text)) = ANY (e.own_tags)))
    LIMIT 1) AS exclusion,
  ($2::text IS NOT NULL AND EXISTS (
     SELECT 1 FROM rr_service_area_blocks b
      WHERE b.client_tag = upper(btrim($2::text)) AND b.email = lower(btrim(l.email)) AND b.blocked)) AS service_area_contact,
  (SELECT coalesce(p.label, p.zip, p.city_key, p.state) FROM rr_service_area_places p
    WHERE $2::text IS NOT NULL AND p.client_tag = upper(btrim($2::text))
      AND p.removal_date <= (now() AT TIME ZONE 'UTC')::date
      AND coalesce(nullif(upper(btrim(l.country_code)), ''), 'US') = 'US'
      AND CASE p.place_type
            WHEN 'zip' THEN left(btrim(coalesce(l.postal_code, '')), 5) = p.zip
            WHEN 'city' THEN lower(regexp_replace(btrim(coalesce(l.city, '')), '\\s+', ' ', 'g')) = p.city_key
                             AND (upper(btrim(coalesce(l.state_code, ''))) = p.state
                                  OR upper(btrim(coalesce(l.state, ''))) = p.state
                                  OR lower(btrim(coalesce(l.state, ''))) = p.state_name)
            WHEN 'state' THEN upper(btrim(coalesce(l.state_code, ''))) = p.state
                              OR upper(btrim(coalesce(l.state, ''))) = p.state
                              OR lower(btrim(coalesce(l.state, ''))) = p.state_name
            ELSE false END
    LIMIT 1) AS service_area_place
FROM leads l
WHERE l.id = ANY ($1::uuid[])`;

/**
 * The skip reason for one lead's row of RR_GATE_SQL, or null. Pure.
 *
 * @param {{ exclusion?: string | null, service_area_contact?: boolean, service_area_place?: string | null } | null | undefined} r
 * @returns {string | null}
 */
export function rrSkipReason(r) {
  if (!r) return null;
  if (r.exclusion) return `ReplyRouter exclusion: ${r.exclusion}`;
  if (r.service_area_contact) return "ReplyRouter service-area removal: contact taken out for this client";
  if (r.service_area_place) return `ReplyRouter service-area removal: ${r.service_area_place}`;
  return null;
}
