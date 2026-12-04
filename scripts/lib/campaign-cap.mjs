// The 50,000-leads-per-campaign cap (the team's spec, 2026-12-02): no push
// attaches a lead to a campaign that already holds the cap's limit of leads.
// This file is step 1 of the cap build, the push worker's guard
// (scripts/push-worker.mjs). The leads it holds back are skipped with
// CAP_REASON, the reason the refill (step 3) looks for when room appears. The
// trim (step 2) is scripts/campaign-cap-trim.mjs, the refill (step 3)
// scripts/campaign-refill.mjs.
// Shipped OFF.
//
// THE SWITCH: enrich_settings.campaign_cap = {"enabled": true, "limit": 50000}.
// No row, or "enabled" anything but true, is off, and the worker attaches
// exactly as before: it does not even read a campaign's count. The worker reads
// the switch at most every 30 seconds, so turning it on or off needs no deploy.
//
// HOW A CAMPAIGN'S COUNT IS KNOWN. Bison's GET /api/campaigns/{id} gives
// total_leads. Bison adds leads to an ACTIVE campaign in the background (the
// worker's spot check waits for the same reason), so a read taken right after
// an attach may not hold the leads this process has just added. The tracker
// therefore keeps, per campaign, the last count read plus what this process has
// attached since, and a new read never lowers that estimate while this process
// attached to the campaign within LAG_MS. Once LAG_MS passes with no attach from
// here, a read is taken as it is again, so leads that left the campaign (the
// trim) or an attach Bison quietly dropped stop counting. A read never counts
// this process's own leads twice: a campaign gets exactly its room.
//
// WHAT IT CANNOT SEE: another process attaching at the same moment. The span
// worker and an install worker can share a campaign, and ReplyRouter's attach
// paths cap themselves (its 2c269fe). Each reads before it attaches, so two of
// them can overshoot the cap by what each attaches between the other's read and
// its own, about one or two chunks of 100. Accepted (the plan's step 1).

/** The enrich_settings key of the switch. */
export const CAP_SETTING_KEY = "campaign_cap";
/** The limit when the switch names none (or a bad one). */
export const DEFAULT_CAP_LIMIT = 50_000;
/**
 * push_items.error of a lead the cap held back (alone, or as one campaign's
 * reason in "#<id>: ..." and "partial: not added to ..." forms). The refill and
 * ReplyRouter's hard-reset import (asked 2026-12-04) use this exact text.
 */
export const CAP_REASON = "campaign at the 50K cap";
/** A count older than this is read again before attaching. */
export const CAP_READ_EVERY_MS = 60_000;
/** How long a reading of "full" stops leads before any Bison call (the worker's early hold). */
export const CAP_FULL_TRUST_MS = 5 * 60_000;
/** How long after this process's last attach to a campaign a read may still trail it. */
export const CAP_LAG_MS = 10 * 60_000;

/** The switch's row. */
export const CAP_SETTINGS_SQL = `SELECT value FROM enrich_settings WHERE key = '${CAP_SETTING_KEY}'`;

/**
 * @typedef {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} Db
 * @typedef {{ enabled: boolean, limit: number }} CapSettings
 */

/**
 * The switch as the worker uses it. Off unless "enabled" is exactly true; the
 * limit is a whole number of at least 1, else DEFAULT_CAP_LIMIT. Pure.
 *
 * @param {unknown} value  enrich_settings.value of the campaign_cap row, or null when there is none
 * @returns {CapSettings}
 */
export function capSettings(value) {
  const v = value && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
  const limit = typeof v.limit === "number" && Number.isSafeInteger(v.limit) && v.limit >= 1 ? v.limit : DEFAULT_CAP_LIMIT;
  return { enabled: v.enabled === true, limit };
}

/**
 * The switch, read from the database. A database without enrich_settings
 * (before migration 124) is off; any other failure throws.
 *
 * @param {Db} db
 * @returns {Promise<CapSettings>}
 */
export async function readCapSettings(db) {
  try {
    const { rows } = await db.query(CAP_SETTINGS_SQL);
    return capSettings(rows[0]?.value ?? null);
  } catch (e) {
    if (/** @type {{ code?: string }} */ (e)?.code === "42P01") return capSettings(null);
    throw e;
  }
}

/**
 * Whether the cap is on (the synchronous push route closes while it is).
 *
 * @param {Db} db
 * @returns {Promise<boolean>}
 */
export async function capEnabled(db) {
  return (await readCapSettings(db)).enabled;
}

/**
 * The campaign's lead count from Bison's GET /api/campaigns/{id} answer
 * ({ data: { total_leads } }, or the campaign itself). Throws when the answer
 * carries no count: a lead is never attached on a guess. Pure.
 *
 * @param {unknown} json
 * @param {string | number} campaignId  for the message
 * @returns {number}
 */
export function campaignTotal(json, campaignId) {
  const j = /** @type {any} */ (json);
  const d = j && typeof j === "object" && j.data && typeof j.data === "object" ? j.data : j;
  const raw = d && typeof d === "object" ? d.total_leads : undefined;
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Bison gave no lead count (total_leads) for campaign #${campaignId}`);
  }
  return n;
}

/** The tracker's key for a campaign on an install. */
export const capKey = (domain, campaignId) => `${domain}|${campaignId}`;

/**
 * What one process knows of each campaign's count, across its cycles (see the
 * head of this file). Not shared between processes.
 */
export class CapTracker {
  /**
   * @param {{ now?: () => number, lagMs?: number, readEveryMs?: number, fullTrustMs?: number }} [opts]
   */
  constructor({ now = Date.now, lagMs = CAP_LAG_MS, readEveryMs = CAP_READ_EVERY_MS, fullTrustMs = CAP_FULL_TRUST_MS } = {}) {
    this.now = now;
    this.lagMs = lagMs;
    this.readEveryMs = readEveryMs;
    this.fullTrustMs = fullTrustMs;
    /** @type {Map<string, { total: number, readAt: number, added: number, lastAddAt: number | null }>} */
    this.byKey = new Map();
  }

  /**
   * The campaign's count as far as this process knows (the last read, never
   * below what it knew while its own attaches may not show yet, plus what it
   * attached since), or null before any read.
   *
   * @param {string} key
   * @returns {number | null}
   */
  estimate(key) {
    const s = this.byKey.get(key);
    return s ? s.total + s.added : null;
  }

  /**
   * Places left under `limit` (0 or less: full), or null before any read.
   *
   * @param {string} key
   * @param {number} limit
   * @returns {number | null}
   */
  room(key, limit) {
    const e = this.estimate(key);
    return e == null ? null : limit - e;
  }

  /**
   * Whether the count must be read before the next attach: never read, read
   * more than readEveryMs ago, or fewer than `lowRoom` places left (then every
   * chunk reads again, so the last places are counted, not guessed).
   *
   * @param {string} key
   * @param {number} limit
   * @param {number} lowRoom
   * @returns {boolean}
   */
  needsRead(key, limit, lowRoom) {
    const s = this.byKey.get(key);
    if (!s) return true;
    if (this.now() - s.readAt > this.readEveryMs) return true;
    return limit - (s.total + s.added) < lowRoom;
  }

  /**
   * A count just read from Bison.
   *
   * @param {string} key
   * @param {number} total
   */
  noteRead(key, total) {
    const t = this.now();
    const s = this.byKey.get(key);
    // While this process attached here within lagMs, Bison may not show those
    // leads yet: the read never lowers what was known (each of its own leads is
    // still counted once, by the floor or by the read, never by both).
    const floor = s && s.lastAddAt != null && t - s.lastAddAt <= this.lagMs ? s.total + s.added : 0;
    this.byKey.set(key, { total: Math.max(total, floor), readAt: t, added: 0, lastAddAt: s?.lastAddAt ?? null });
  }

  /**
   * Leads this process just attached to the campaign (only after a read; with
   * no reading there is nothing to add to).
   *
   * @param {string} key
   * @param {number} n
   */
  noteAdded(key, n) {
    const s = this.byKey.get(key);
    if (!s || !(n > 0)) return;
    s.added += n;
    s.lastAddAt = this.now();
  }

  /**
   * A reading within fullTrustMs says the campaign is full: the worker holds
   * leads bound for it before spending a Bison call on them.
   *
   * @param {string} key
   * @param {number} limit
   * @returns {boolean}
   */
  knownFull(key, limit) {
    const s = this.byKey.get(key);
    return s != null && this.now() - s.readAt <= this.fullTrustMs && limit - (s.total + s.added) <= 0;
  }
}
