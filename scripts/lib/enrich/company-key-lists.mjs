// The lists the company key (company-key.mjs) checks a website against, and
// a reviewer's splits, read from the database (C6 and C7, migration 164):
//   freemail   freemail_domains       (both read by fit-keys.mjs
//   excluded   fit_domain_exclusions   loadFitExclusions, as the fit gate reads them)
//   shared     enrich_shared_sites: the domains more than 3 different cleaned
//              names use, over every client's Companies rows. Null ("not
//              loaded") until the first refresh, when the table is missing, or
//              when its stamp is: no website then makes a key (rule 2, rule 4,
//              the r1 site part), which fails closed (never "nothing is shared")
//   splits     enrich_company_splits: a reviewer's "not the same company", by
//              client: a key split whole (row_id 0: every row its own company)
//              or one row taken out of a key. Empty when the table is missing
//
// keyLists() keeps them for 10 minutes and looks at most every 30 seconds
// whether the shared sites were refreshed or a split was added or removed (two
// small reads); either change reloads them at once. So a refresh, or a split
// written by the backfill, reaches every worker within 30 s (the backfill's
// --apply waits 35 s after switching on). Splits are added and removed, never
// edited in place.
//
// refreshSharedSites() pages enrich_companies by row id, counts the distinct
// names (keyName, so there is no SQL copy of the rule) on each domain (the
// summary's bare domain, as the design measured it), and replaces
// enrich_shared_sites in one transaction, stamping enrich_settings
// 'shared_sites' with when and how many. The worker's daily step, the backfill
// and the seed run it. countSharedSites() is its count alone, written
// nowhere: the backfill's dry run keys rows with it, as --apply will after its
// refresh. The key checks a site's parent domains against the
// list too, so a page under a shared domain is shared.
//
// keyLists' reads are plain SELECTs (no SET): fine on a pool, or on a client
// inside the caller's read-only transaction (a missing table is looked up with
// to_regclass first, so they never abort a transaction). refreshSharedSites
// writes in a transaction of its own (SET LOCAL only), or under a savepoint
// inside the caller's.

import { keyName } from "./company-key.mjs";
import { bareDomain } from "./domain.mjs";
import { loadFitExclusions } from "./fit-keys.mjs";

/** How long keyLists keeps the lists at most, and how often it looks whether they changed. */
export const KEY_LISTS_TTL_MS = 10 * 60_000;
export const KEY_LISTS_STAMP_MS = 30_000;
/** A domain more than this many different cleaned names use is a shared site. */
export const SHARED_SITE_NAMES = 3;
/** The enrich_settings key refreshSharedSites stamps: { refreshed_at, domains, rows_read, names_over }. */
export const SHARED_SITES_STAMP_KEY = "shared_sites";
/** Pages of enrich_companies the refresh reads at a time. */
const PAGE_ROWS = 20_000;
/** enrich_shared_sites.domain's check: at most 253 characters (a host name's longest). */
const DOMAIN_MAX = 253;

/**
 * @typedef {import("./company-key.mjs").KeyLists & {
 *   freemail: Set<string>, excluded: Set<string>, shared: Set<string> | null,
 *   splits: Map<string, { keys: Set<string>, rows: Set<string> }>,
 *   refreshedAt: string | null, sharedCount: number | null, splitCount: number }} LoadedKeyLists
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[], rowCount?: number | null }> }} Db
 */

/** @type {{ loadedAt: number, checkedAt: number, stamp: string, value: LoadedKeyLists } | null} */
let cache = null;
/** @type {Promise<LoadedKeyLists> | null} the read under way, shared by every caller meanwhile */
let pending = null;

/** A valid ISO time, else null. */
function isoOrNull(v) {
  if (typeof v !== "string" || !v.trim() || v.length > 64) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Which of 164's tables exist, the shared sites' stamp, and the splits' count
 * and newest time: what tells keyLists the lists changed.
 *
 * @param {Db} db
 */
async function readStamp(db) {
  const { rows: [t] } = await db.query(
    `SELECT to_regclass('public.enrich_shared_sites') IS NOT NULL AS sites,
            to_regclass('public.enrich_company_splits') IS NOT NULL AS splits,
            (SELECT value ->> 'refreshed_at' FROM enrich_settings WHERE key = $1) AS refreshed_at`,
    [SHARED_SITES_STAMP_KEY]
  );
  let splitCount = 0;
  let splitsAt = "";
  if (t.splits) {
    const { rows: [s] } = await db.query(`SELECT count(*)::int AS n, coalesce(max(created_at)::text, '') AS at FROM enrich_company_splits`);
    splitCount = s.n;
    splitsAt = s.at;
  }
  const refreshedAt = t.sites ? isoOrNull(t.refreshed_at) : null;
  return {
    sitesTable: Boolean(t.sites),
    splitsTable: Boolean(t.splits),
    refreshedAt,
    stamp: `${t.sites ? 1 : 0}|${refreshedAt ?? ""}|${t.splits ? 1 : 0}|${splitCount}|${splitsAt}`,
  };
}

/**
 * Reads every list once.
 *
 * @param {Db} db
 * @returns {Promise<{ value: LoadedKeyLists, stamp: string }>}
 */
async function loadLists(db) {
  const st = await readStamp(db);
  const { freemail, excluded } = await loadFitExclusions(db);
  /** @type {Set<string> | null} */
  let shared = null;
  if (st.sitesTable && st.refreshedAt) {
    const { rows } = await db.query(`SELECT domain FROM enrich_shared_sites`);
    shared = new Set(rows.map((r) => r.domain));
  }
  /** @type {Map<string, { keys: Set<string>, rows: Set<string> }>} */
  const splits = new Map();
  let splitCount = 0;
  if (st.splitsTable) {
    const { rows } = await db.query(`SELECT client_tag, key, row_id::text AS row_id FROM enrich_company_splits`);
    for (const r of rows) {
      let s = splits.get(r.client_tag);
      if (!s) splits.set(r.client_tag, (s = { keys: new Set(), rows: new Set() }));
      if (r.row_id === "0") s.keys.add(r.key);
      else s.rows.add(`${r.key}#${r.row_id}`);
      splitCount++;
    }
  }
  return {
    value: {
      freemail,
      excluded,
      shared,
      splits,
      refreshedAt: st.refreshedAt,
      sharedCount: shared ? shared.size : null,
      splitCount,
    },
    stamp: st.stamp,
  };
}

/**
 * The lists the company key needs (company-key.mjs KeyLists), at most 10
 * minutes old and reloaded within 30 seconds of a refresh of the shared sites
 * or a change of the splits. Callers at the same moment share one read.
 *
 * @param {Db} db  a pool, or a client (in a transaction or not)
 * @param {{ maxAgeMs?: number, stampEveryMs?: number }} [opts]
 * @returns {Promise<LoadedKeyLists>}
 */
export async function keyLists(db, { maxAgeMs = KEY_LISTS_TTL_MS, stampEveryMs = KEY_LISTS_STAMP_MS } = {}) {
  const now = Date.now();
  if (cache && now - cache.loadedAt < maxAgeMs && now - cache.checkedAt < stampEveryMs) return cache.value;
  if (pending) return pending;
  const was = cache;
  pending = (async () => {
    if (was && now - was.loadedAt < maxAgeMs) {
      let st;
      try {
        st = await readStamp(db);
      } catch {
        // A failed look keeps the lists it has (at most maxAgeMs old) and looks again on the next call.
        return was.value;
      }
      if (st.stamp === was.stamp) {
        cache = { ...was, checkedAt: Date.now() };
        return was.value;
      }
    }
    const { value, stamp } = await loadLists(db);
    const at = Date.now();
    cache = { loadedAt: at, checkedAt: at, stamp, value };
    return value;
  })();
  try {
    return await pending;
  } finally {
    pending = null;
  }
}

/** For tests, and after this process refreshes the shared sites or writes a split: the next keyLists reads the database. */
export function resetKeyListsCache() {
  cache = null;
}

/** A pg Pool (it hands out clients), as against a client. */
const isPool = (/** @type {any} */ db) =>
  typeof db?.connect === "function" && typeof db?.release !== "function" && typeof db?.totalCount === "number";

const SAVEPOINT = "shared_sites_refresh";

/**
 * Counts the shared sites without writing them: every enrich_companies row
 * with a domain, paged by row id; the distinct names (keyName) on each
 * domain; every domain with more than SHARED_SITE_NAMES of them. Plain
 * SELECTs on the db given (a pool, or a client in the caller's transaction:
 * the backfill's dry run reads them in a read-only one).
 *
 * @param {Db} db
 * @param {{ pageRows?: number }} [opts]
 * @returns {Promise<{ domains: string[], counts: number[], rowsRead: number }>}
 */
export async function countSharedSites(db, { pageRows = PAGE_ROWS } = {}) {
  const size = Number.isInteger(pageRows) && pageRows > 0 ? pageRows : PAGE_ROWS;
  /** @type {Map<string, string | Set<string>>} a domain's one name, or its names once it has two */
  const names = new Map();
  const add = (/** @type {string} */ d, /** @type {string} */ n) => {
    const cur = names.get(d);
    if (cur === undefined) names.set(d, n);
    else if (typeof cur === "string") {
      if (cur !== n) names.set(d, new Set([cur, n]));
    } else cur.add(n);
  };
  let after = "0";
  let rowsRead = 0;
  for (;;) {
    const { rows } = await db.query(
      // ORDER BY names the table's column: an unqualified "row_id" would be the text output column above, whose
      // order ("10" < "9") makes the keyset paging skip most rows.
      `SELECT row_id::text AS row_id, company, domain FROM enrich_companies
        WHERE row_id > $1::bigint AND domain IS NOT NULL ORDER BY enrich_companies.row_id LIMIT $2`,
      [after, size]
    );
    for (const r of rows) {
      rowsRead++;
      const n = keyName(r.company);
      const d = bareDomain(r.domain);
      if (n && d) add(d, n);
    }
    if (rows.length < size) break;
    after = rows[rows.length - 1].row_id;
  }

  /** @type {string[]} */
  const domains = [];
  /** @type {number[]} */
  const counts = [];
  for (const [d, v] of names) {
    const n = typeof v === "string" ? 1 : v.size;
    if (n > SHARED_SITE_NAMES && d.length <= DOMAIN_MAX) {
      domains.push(d);
      counts.push(n);
    }
  }
  return { domains, counts, rowsRead };
}

/**
 * Recounts the shared sites (countSharedSites): every domain with more than
 * SHARED_SITE_NAMES names is written, with its count, and nothing
 * else. One transaction replaces the
 * table and stamps enrich_settings 'shared_sites', so a reader sees the old
 * list or the new one, never half of each. Given a client inside a
 * transaction, it writes under a savepoint and the caller commits.
 *
 * @param {Db & { connect?: Function }} db  a pool, or a client
 * @param {{ pageRows?: number }} [opts]
 * @returns {Promise<{ domains: number, rowsRead: number, refreshedAt: string, top: Array<{ domain: string, names: number }> }>}
 *   top: the 10 domains with the most names, for the log
 */
export async function refreshSharedSites(db, { pageRows = PAGE_ROWS } = {}) {
  const pooled = isPool(db);
  const c = pooled ? await /** @type {any} */ (db).connect() : db;
  try {
    const { rows: [t] } = await c.query(`SELECT to_regclass('public.enrich_shared_sites') IS NOT NULL AS ok`);
    if (!t.ok) throw new Error("enrich_shared_sites is missing: migration 164 is not applied");
    const { domains, counts, rowsRead } = await countSharedSites(c, { pageRows });
    const refreshedAt = new Date().toISOString();
    const stamp = { refreshed_at: refreshedAt, domains: domains.length, rows_read: rowsRead, names_over: SHARED_SITE_NAMES };

    let own = pooled;
    if (!own) {
      try {
        await c.query(`SAVEPOINT ${SAVEPOINT}`);
      } catch (e) {
        // 25P01: no transaction is open on this client, so it gets one of its own.
        if (/** @type {any} */ (e)?.code !== "25P01") throw e;
        own = true;
      }
    }
    if (own) {
      await c.query("BEGIN");
      // Its own transaction only: the caller's settings are never changed.
      await c.query("SET LOCAL lock_timeout = '5s'");
      await c.query("SET LOCAL statement_timeout = '60s'");
    }
    try {
      await c.query(`DELETE FROM enrich_shared_sites`);
      await c.query(
        `INSERT INTO enrich_shared_sites (domain, names, refreshed_at)
         SELECT x.d, x.n, $3::timestamptz FROM unnest($1::text[], $2::int[]) AS x(d, n)`,
        [domains, counts, refreshedAt]
      );
      await c.query(
        `INSERT INTO enrich_settings (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [SHARED_SITES_STAMP_KEY, JSON.stringify(stamp)]
      );
      if (own) await c.query("COMMIT");
      else await c.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    } catch (e) {
      if (own) await c.query("ROLLBACK").catch(() => {});
      else await c.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`).catch(() => {});
      throw e;
    }
    resetKeyListsCache();
    const top = domains
      .map((domain, i) => ({ domain, names: counts[i] }))
      .sort((a, b) => b.names - a.names || (a.domain < b.domain ? -1 : 1))
      .slice(0, 10);
    return { domains: domains.length, rowsRead, refreshedAt, top };
  } finally {
    if (pooled) /** @type {any} */ (c).release();
  }
}
