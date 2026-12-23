// The overflow rule (2026-12-23): when one client has two or more MAIN
// campaigns of the same role on one install (a "true duplicate": two
// "Google + Custom" campaigns, two "Outlook" ones, two old "SEGs"), new leads
// go to the one with room under the 50K cap instead of to none of them.
//
// Today such a duplicate is a clash (routingPlan, scripts/lib/esp-bucket.mjs):
// autopick ticks nothing for the whole client, so the automatic push of
// promoted leads, client runs and share pushes hold every lead, the refill
// gives the role no slot and the bounce re-push waits. The usual cause is a
// campaign that filled up: the team makes "TAG: Google + Custom 2" next to a
// "TAG: Google + Custom" holding 50,000 leads or more, and the full one keeps
// its leads and keeps sending.
//
// THE RULE (overflowWinner), over the receivers of one clash (one client, one
// install, one role, every name naming that role):
//   1. a campaign that can send beats one that cannot: open (Active, Launching
//      or Draft) beats paused, paused beats finished (archived, completed,
//      stopped, deleted: FINISHED_CAMPAIGN_STATUSES). The rule runs within
//      the best tier present; one alone there wins without reading counts;
//   2. under the cap beats full: Bison's total_leads below the cap's limit
//      (enrich_settings.campaign_cap.limit through capSettings, 50,000 by
//      default). The limit is used whether the cap switch is on or off: the
//      rule only chooses between duplicates. A count equal to the limit is
//      full, as the cap guard counts it;
//   3. tie: the newest, the highest Bison campaign id (ids only grow per
//      install, and a clash is always on one install). None under the cap:
//      the newest too, and the cap guard holds its leads as it does today for
//      a single full campaign.
// Never a guess: an unknown status, a missing count for a campaign that could
// win, ids that are not Bison ids, or a bad limit leave the clash undecided,
// and the caller keeps today's behaviour with the reason written out (the
// automated pushes hold, as they do for a clash today). The counts are read
// newest first, so a missing count matters only when every newer campaign is
// known to be full: the full "Google + Custom" with no count next to its empty
// "2" is still decided for the 2.
//
// WHICH CAMPAIGNS FORM A DUPLICATE THE RULE MAY DECIDE: overflowMembersWhy,
// the one test every flow applies (one client's campaigns, every name naming
// the role); overflowChoice runs it and the rule over Bison rows.
//
// THE SWITCH: enrich_settings.campaign_overflow =
//   {"enabled": true, "tags": ["TAG"], "move_held_new": false}
// "tags" lists the clients the rule is on for ("*" for every client). No row,
// "enabled" anything but true, or "tags" not a list of tags: off, and every
// caller passes null and behaves exactly as before. "move_held_new" (default
// false) also lets the new leads already held at the cap for a full campaign
// go to the overflow's choice (the refill's put-back of held new leads and
// the swap): those need the team's own yes, so the switch alone never moves
// them. Shipped OFF; read per request (web) and per run (scripts), so turning
// it on or off needs no deploy.
//
// Pure: no database (readOverflowSettings takes the caller's connection), no
// network. Its imports have no imports of their own, so the export popup's
// browser bundle can load it, as it loads scripts/lib/questions/names.mjs.
// scripts/test-campaign-overflow.mts covers it.

import { LEAD_BUCKETS, LEGACY_BUCKETS, suggestBucketFromName } from "./esp-bucket.mjs";
import { campaignTag, FINISHED_CAMPAIGN_STATUSES } from "./push-attach.mjs";
import { CAP_SETTING_KEY, capSettings } from "./campaign-cap.mjs";

/** The enrich_settings key of the switch. */
export const OVERFLOW_SETTING_KEY = "campaign_overflow";

/** Statuses that can send now: the best tier. */
export const OVERFLOW_OPEN_STATUSES = Object.freeze(["active", "launching", "draft"]);
/** Statuses that are not finished but send nothing now: the middle tier. */
export const OVERFLOW_PAUSED_STATUSES = Object.freeze(["paused"]);

/** The switch's two rows, read in one statement. */
export const OVERFLOW_SETTINGS_SQL =
  `SELECT key, value FROM enrich_settings WHERE key IN ('${OVERFLOW_SETTING_KEY}', '${CAP_SETTING_KEY}')`;

/**
 * @typedef {{ id: unknown, status: unknown, leads: unknown }} OverflowFacts
 * @typedef {{ winner: number, why: string } | { winner: null, why: string }} OverflowAnswer
 * @typedef {{ enabled: boolean, tags: string[], limit: number, moveHeldNew: boolean }} OverflowSettings
 * @typedef {{ limit: number, moveHeldNew: boolean }} OverflowFor
 */

/** @param {unknown} v */
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** @param {unknown} v */
const text = (v) => {
  try {
    return String(v ?? "");
  } catch {
    return "";
  }
};

/**
 * A campaign id as digits without leading zeros, or null when it is not a
 * Bison id (a positive whole number, or a string of digits).
 *
 * @param {unknown} v
 * @returns {string | null}
 */
function idDigits(v) {
  let s = null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) s = String(v);
  else if (typeof v === "string" && /^\d+$/.test(v.trim())) s = v.trim();
  if (s === null) return null;
  const d = s.replace(/^0+/, "");
  return d === "" ? null : d;
}

/** Which of two digit strings is the larger number (never rounded). @param {string} a @param {string} b */
const idAbove = (a, b) => a.length > b.length || (a.length === b.length && a > b);

/**
 * A lead count: a whole number of at least 0, or a string of digits; else null.
 *
 * @param {unknown} v
 * @returns {number | null}
 */
function leadCount(v) {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * The cap's limit for the rule: a whole number of at least 1, else null.
 *
 * @param {unknown} v
 * @returns {number | null}
 */
function limitOf(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null;
}

/**
 * A status's tier: 0 open, 1 paused, 2 finished; null when it is unknown or missing.
 *
 * @param {unknown} status
 * @returns {0 | 1 | 2 | null}
 */
export function statusTier(status) {
  const s = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (OVERFLOW_OPEN_STATUSES.includes(s)) return 0;
  if (OVERFLOW_PAUSED_STATUSES.includes(s)) return 1;
  if (s && FINISHED_CAMPAIGN_STATUSES.has(s)) return 2;
  return null;
}

/** "50,000". @param {number} n */
const fmt = (n) => n.toLocaleString("en-US");

/**
 * THE RULE (see the head of this file): which of the receivers of one clash
 * takes its leads. Within the best tier, the counts are read newest first:
 * the first campaign under the limit wins (the newest under the cap), so a
 * count missing for an older campaign changes nothing, and a count missing
 * for a newer one (it could win) leaves the clash undecided.
 *
 * @param {unknown} candidates  two or more { id, status, leads } (Bison's id, status and total_leads)
 * @param {unknown} limit       the cap's limit (capSettings(...).limit)
 * @returns {OverflowAnswer}    winner: the index in candidates; null when undecided, with why
 */
export function overflowWinner(candidates, limit) {
  /** @param {string} why @returns {OverflowAnswer} */
  const undecided = (why) => ({ winner: null, why });
  try {
    const list = Array.isArray(candidates) ? candidates : [];
    if (list.length < 2) return undecided("fewer than two campaigns, so there is no duplicate to choose between");
    const L = limitOf(limit);
    if (L === null) return undecided("the cap's limit is not known");
    const facts = list.map((c) => (isObject(c) ? /** @type {Record<string, unknown>} */ (c) : {}));
    const ids = facts.map((f) => idDigits(f.id));
    if (ids.some((d) => d === null) || new Set(ids).size !== ids.length) return undecided("a campaign id is not a Bison id");
    const tiers = facts.map((f) => statusTier(f.status));
    const unknown = tiers.findIndex((t) => t === null);
    if (unknown >= 0) return undecided(`#${ids[unknown]}'s status is not known`);
    const best = Math.min(.../** @type {number[]} */ (tiers));
    const pool = tiers.flatMap((t, i) => (t === best ? [i] : []));
    if (pool.length === 1) {
      return { winner: pool[0], why: best === 0 ? "the only one open (Active, Launching or Draft)" : "the only one not finished" };
    }
    // Newest first (the ids are distinct): every campaign before the first one under the limit is known to be full.
    const newestFirst = [...pool].sort((a, b) => (idAbove(/** @type {string} */ (ids[a]), /** @type {string} */ (ids[b])) ? -1 : 1));
    const counts = newestFirst.map((i) => leadCount(facts[i].leads));
    const at = counts.findIndex((n) => n === null || n < L);
    if (at < 0) return { winner: newestFirst[0], why: `none is under the ${fmt(L)} cap, so the newest` };
    if (counts[at] === null) return undecided(`#${ids[newestFirst[at]]}'s lead count is not known`);
    // "under the cap" only when every older one is known to be full; else it is the newest of those under it.
    const alone = counts.slice(at + 1).every((n) => n !== null && n >= L);
    return { winner: newestFirst[at], why: alone ? `under the ${fmt(L)} cap` : `the newest under the ${fmt(L)} cap` };
  } catch {
    return undecided("the campaigns could not be read");
  }
}

/** A campaign row as Bison lists it, as the rule reads it. @param {any} row @returns {OverflowFacts} */
export function rowFacts(row) {
  const r = isObject(row) ? row : {};
  return { id: r.id, status: r.status, leads: r.total_leads };
}

/**
 * Does a campaign name its role, on the side: a valid bucket it carries, else
 * its name's (suggestBucketFromName)? A bespoke name ("TAG: Spring Event
 * Ask") names none: on B2B it only counts as Google + Custom by default, so a
 * clash with one is never decided by size.
 *
 * @param {unknown} campaign
 * @param {string} side
 */
function namesRole(campaign, side) {
  const c = isObject(campaign) ? /** @type {Record<string, unknown>} */ (campaign) : {};
  const s = side === "b2c" ? "b2c" : "b2b";
  const roles = [...LEAD_BUCKETS[s], ...LEGACY_BUCKETS];
  if (typeof c.bucket === "string" && roles.includes(c.bucket)) return true;
  return suggestBucketFromName(c.name, s) !== null;
}

/**
 * Why a clash's receivers may not be decided by the rule, or null when they
 * may: two clients' campaigns, a campaign with no client tag, or one whose
 * name names no role (a bespoke campaign). THE ONE TEST of which campaigns
 * form a duplicate the rule decides, applied by every flow before
 * overflowWinner: applyOverflow (autopick, so the popup, promotion, client
 * runs and the share pick), overflowStamps (the push route), and through
 * overflowChoice campaignSlots and putBackTarget (the refill and the swap)
 * and targetFor (the bounce re-push). Give copies that carry only { name }
 * where the role comes from the name alone; a valid bucket a campaign
 * carries (a push stamp's) names its role too. Pure, never throws.
 *
 * @param {unknown[]} campaigns
 * @param {string} side
 * @returns {string | null}
 */
export function overflowMembersWhy(campaigns, side) {
  try {
    const list = Array.isArray(campaigns) ? campaigns : [];
    const tags = list.map((c) => campaignTag(isObject(c) ? /** @type {Record<string, unknown>} */ (c).name : null));
    if (tags.some((t) => t === null)) return "a campaign has no client tag";
    if (new Set(tags).size > 1) return "they are two clients' campaigns";
    if (!list.every((c) => namesRole(c, side))) return "one of them names no bucket (a bespoke campaign)";
    return null;
  } catch {
    return "the campaigns could not be read";
  }
}

/**
 * The rule over one duplicate of Bison rows (each with name, id, status and
 * total_leads), as the refill's slots and put-backs and the bounce re-push
 * run it: overflowMembersWhy by the names alone, then overflowWinner over
 * rowFacts. Pure, never throws.
 *
 * @param {any[]} rows   the duplicate's campaigns, two or more
 * @param {unknown} limit
 * @param {string} side  the install's side
 * @returns {OverflowAnswer}  winner: the index in rows
 */
export function overflowChoice(rows, limit, side) {
  const list = Array.isArray(rows) ? rows : [];
  const notMembers = overflowMembersWhy(list.map((r) => ({ name: isObject(r) ? r.name : null })), side);
  return notMembers ? { winner: null, why: notMembers } : overflowWinner(list.map((r) => rowFacts(r)), limit);
}

/**
 * @template C
 * @typedef {{ side: string, entries: Array<{ campaign: C, role: string, covers: string[] }>,
 *             clashes: Array<{ role: string, buckets: string[], campaigns: C[] }>, unreceived: string[] }} PlanIn
 */
/**
 * @template C
 * @typedef {{ side: string,
 *             entries: Array<{ campaign: C, role: string, covers: string[], lost?: { winner: number, why: string } }>,
 *             clashes: Array<{ role: string, buckets: string[], campaigns: C[], why?: string }>,
 *             unreceived: string[],
 *             overflow?: Array<{ role: string, buckets: string[], winner: number, losers: number[], why: string }> }} PlanOut
 */

/**
 * The overflow over one install's routing plan (routingPlan's answer). Each
 * clash whose receivers are one client's campaigns that all name the role,
 * with facts for each (factsOf(campaign, entry index): { id, status, leads },
 * or null when they are not known), goes to overflowWinner. Decided: the
 * winner keeps its covers, each loser's covers lose the clash's buckets (the
 * receivers of a clash share one role, so a loser takes nothing), and its
 * entry gets lost = { winner: the winner's entry index, why }; the decision is
 * listed in overflow (absent when there is none). The clashes left are the
 * undecided ones, each with why. A plan with no clash comes back as it is.
 * Never throws: a plan it cannot read comes back as it is.
 *
 * @template C
 * @param {PlanIn<C>} plan
 * @param {(campaign: C, index: number) => (OverflowFacts | null | undefined)} factsOf
 * @param {unknown} limit
 * @returns {PlanOut<C>}
 */
export function applyOverflow(plan, factsOf, limit) {
  try {
    if (!isObject(plan) || !Array.isArray(plan.entries) || !Array.isArray(plan.clashes) || plan.clashes.length === 0) return plan;
    const side = plan.side === "b2c" ? "b2c" : "b2b";
    /** @type {PlanOut<C>["entries"]} */
    const entries = plan.entries.map((e) => ({ ...e, covers: [...e.covers] }));
    /** @type {PlanOut<C>["clashes"]} */
    const clashes = [];
    /** @type {NonNullable<PlanOut<C>["overflow"]>} */
    const overflow = [];
    for (const k of plan.clashes) {
      const at = k.campaigns.map((c) => plan.entries.findIndex((e) => e.campaign === c));
      /** @param {string} why */
      const keep = (why) => clashes.push({ ...k, why });
      if (at.some((i) => i < 0)) { keep("its campaigns could not be matched"); continue; }
      const notMembers = overflowMembersWhy(k.campaigns, side);
      if (notMembers) { keep(notMembers); continue; }
      const facts = at.map((i) => {
        try {
          return factsOf(plan.entries[i].campaign, i) ?? null;
        } catch {
          return null;
        }
      });
      if (facts.some((f) => f === null)) { keep("their lead counts and statuses are not known here"); continue; }
      const r = overflowWinner(facts, limit);
      if (r.winner === null) { keep(r.why); continue; }
      const winner = at[r.winner];
      const losers = at.filter((i) => i !== winner);
      for (const i of losers) {
        entries[i].covers = entries[i].covers.filter((b) => !k.buckets.includes(b));
        entries[i].lost = { winner, why: r.why };
      }
      overflow.push({ role: k.role, buckets: [...k.buckets], winner, losers, why: r.why });
    }
    return { ...plan, entries, clashes, ...(overflow.length ? { overflow } : {}) };
  } catch {
    return plan;
  }
}

/**
 * @typedef {{ install: string, side: string, buckets: string[], winner: string, losers: string[], why: string }} StampDecision
 * @typedef {{ install: string, side: string, buckets: string[], campaigns: string[], why: string }} StampUndecided
 */

/**
 * The overflow over a batch that is already stamped (stampCampaigns: routing
 * { v: 2, side, covers }), for a batch that names two or more receivers of
 * one clash (the export popup's operator ticked both). Per install and
 * routing side, the lead buckets that two or more of the batch's campaigns
 * cover are a clash (a campaign named twice counts once). It is decided when
 * its campaigns form a duplicate the rule may decide (overflowMembersWhy:
 * one client's, each naming its role; the stamp gave it a bucket), the rule
 * is on for that client (opts.decides) and factsOf(campaign) gives each
 * one's { id, status, leads }: each loser's routing.covers lose the clash's
 * buckets, so the worker sends those leads to the winner only. MUTATES the
 * campaigns; returns the decisions and the clashes left undecided (with why),
 * for the batch's audit. A batch with no such clash is left exactly as it is.
 * Never throws.
 *
 * @param {Array<{ id?: unknown, name?: unknown, instance_url?: unknown, bucket?: unknown, routing?: unknown }>} campaigns
 * @param {(campaign: any) => (OverflowFacts | null | undefined)} factsOf
 * @param {unknown} limit
 * @param {{ decides?: (tag: string) => boolean, noFacts?: string }} [opts]
 *   decides: is the rule on for this client (the clash's tag)? The switch is per client (overflowFor), and a batch
 *            can tick another client's campaigns: a clash of a client it is off for stays undecided. Default: every
 *            client. noFacts: the why when factsOf gives no facts for a campaign (default: not sent with the push).
 * @returns {{ decided: StampDecision[], undecided: StampUndecided[] }}
 */
export function overflowStamps(campaigns, factsOf, limit, opts = {}) {
  /** @type {StampDecision[]} */
  const decided = [];
  /** @type {StampUndecided[]} */
  const undecided = [];
  try {
    const o = isObject(opts) ? /** @type {{ decides?: unknown, noFacts?: unknown }} */ (opts) : {};
    const decides = typeof o.decides === "function" ? /** @type {(tag: string) => unknown} */ (o.decides) : null;
    const noFacts = typeof o.noFacts === "string" && o.noFacts.trim() ? o.noFacts : "their lead counts and statuses were not sent with the push";
    const list = Array.isArray(campaigns) ? campaigns : [];
    /** @type {Map<string, { install: string, side: string, ids: string[], byId: Map<string, any[]> }>} */
    const groups = new Map();
    for (const c of list) {
      if (!isObject(c) || !isObject(c.routing)) continue;
      const routing = /** @type {Record<string, unknown>} */ (c.routing);
      if (!Array.isArray(routing.covers)) continue;
      const install = text(c.instance_url).trim().toLowerCase();
      const side = routing.side === "b2c" ? "b2c" : "b2b";
      const id = text(c.id).trim();
      const gk = `${install}|${side}`;
      if (!groups.has(gk)) groups.set(gk, { install, side, ids: [], byId: new Map() });
      const g = /** @type {{ install: string, side: string, ids: string[], byId: Map<string, any[]> }} */ (groups.get(gk));
      if (!g.byId.has(id)) { g.byId.set(id, []); g.ids.push(id); }
      /** @type {any[]} */ (g.byId.get(id)).push(c);
    }
    for (const g of groups.values()) {
      // Per lead bucket, the campaigns (by id) that cover it; grouped by that set, as routingPlan groups its clashes.
      /** @type {Map<string, { ids: string[], buckets: string[] }>} */
      const clashes = new Map();
      for (const b of LEAD_BUCKETS[g.side === "b2c" ? "b2c" : "b2b"]) {
        const takers = g.ids.filter((id) => /** @type {any[]} */ (g.byId.get(id))[0].routing.covers.includes(b));
        if (takers.length < 2) continue;
        const key = takers.join(",");
        if (!clashes.has(key)) clashes.set(key, { ids: takers, buckets: [] });
        /** @type {{ ids: string[], buckets: string[] }} */ (clashes.get(key)).buckets.push(b);
      }
      for (const k of clashes.values()) {
        const firsts = k.ids.map((id) => /** @type {any[]} */ (g.byId.get(id))[0]);
        /** @param {string} why */
        const keep = (why) => undecided.push({ install: g.install, side: g.side, buckets: k.buckets, campaigns: k.ids, why });
        const notMembers = overflowMembersWhy(firsts, g.side);
        if (notMembers) { keep(notMembers); continue; }
        const tag = String(campaignTag(firsts[0].name));
        let on = true;
        if (decides) {
          try {
            on = Boolean(decides(tag));
          } catch {
            on = false;
          }
        }
        if (!on) { keep(`the overflow rule is off for ${tag}`); continue; }
        const facts = firsts.map((c) => {
          try {
            return factsOf(c) ?? null;
          } catch {
            return null;
          }
        });
        if (facts.some((f) => f === null)) { keep(noFacts); continue; }
        const r = overflowWinner(facts, limit);
        if (r.winner === null) { keep(r.why); continue; }
        const losers = k.ids.filter((_, i) => i !== r.winner);
        for (const id of losers) {
          for (const c of /** @type {any[]} */ (g.byId.get(id))) {
            c.routing = { ...c.routing, covers: c.routing.covers.filter((/** @type {string} */ b) => !k.buckets.includes(b)) };
          }
        }
        decided.push({ install: g.install, side: g.side, buckets: k.buckets, winner: k.ids[r.winner], losers, why: r.why });
      }
    }
  } catch {
    // Never throws: whatever was decided before the failure stands, and is reported.
  }
  return { decided, undecided };
}

/**
 * The switch as the callers use it (see the head of this file). Off unless
 * "enabled" is exactly true and "tags" is a non-empty list of tags (text);
 * "*" means every client. The limit is the cap's (capSettings: the cap
 * switch's "limit", else 50,000), whether the cap is on or off. Pure.
 *
 * @param {unknown} value     enrich_settings.value of the campaign_overflow row, or null
 * @param {unknown} capValue  enrich_settings.value of the campaign_cap row, or null
 * @returns {OverflowSettings}
 */
export function overflowSettings(value, capValue) {
  const v = isObject(value) ? /** @type {Record<string, unknown>} */ (value) : {};
  const raw = v.tags;
  const list = Array.isArray(raw) && raw.length > 0 && raw.every((t) => typeof t === "string")
    ? [...new Set(raw.map((t) => String(t).trim().toUpperCase()).filter(Boolean))]
    : [];
  const enabled = v.enabled === true && list.length > 0;
  return { enabled, tags: enabled ? list : [], limit: capSettings(capValue).limit, moveHeldNew: enabled && v.move_held_new === true };
}

/** The switch when it cannot be read: off. */
export const OVERFLOW_OFF = Object.freeze(overflowSettings(null, null));

/**
 * The switch, read from the database (both rows in one statement). A
 * database without enrich_settings is off; any other failure throws.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @returns {Promise<OverflowSettings>}
 */
export async function readOverflowSettings(db) {
  try {
    const { rows } = await db.query(OVERFLOW_SETTINGS_SQL);
    const of = (/** @type {string} */ key) => rows.find((r) => r?.key === key)?.value ?? null;
    return overflowSettings(of(OVERFLOW_SETTING_KEY), of(CAP_SETTING_KEY));
  } catch (e) {
    if (/** @type {{ code?: string }} */ (e)?.code === "42P01") return { ...OVERFLOW_OFF, tags: [] };
    throw e;
  }
}

/**
 * The switch for a caller that must keep today's behaviour whatever happens:
 * any failure (or no answer within timeoutMs) reads as off, with a warning.
 * Run it on a pool, never inside the caller's own transaction (a failed
 * statement would abort that transaction).
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {{ label?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<OverflowSettings>}
 */
export async function readOverflowSettingsSafely(db, { label = "overflow", timeoutMs = 5_000 } = {}) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
    });
    return /** @type {OverflowSettings} */ (await Promise.race([readOverflowSettings(db), timeout]));
  } catch (e) {
    console.warn(`[${label}] the campaign_overflow switch could not be read, so it counts as off: ${e instanceof Error ? e.message : text(e)}`);
    return { ...OVERFLOW_OFF, tags: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The rule's settings for one client: { limit, moveHeldNew } while the switch
 * is on for its tag (or for every client), else null. Pure.
 *
 * @param {OverflowSettings | null | undefined} settings
 * @param {unknown} tag
 * @returns {OverflowFor | null}
 */
export function overflowFor(settings, tag) {
  if (!settings || settings.enabled !== true || !Array.isArray(settings.tags)) return null;
  const t = text(tag).trim().toUpperCase();
  if (!t || !(settings.tags.includes("*") || settings.tags.includes(t))) return null;
  const limit = limitOf(settings.limit);
  return limit === null ? null : { limit, moveHeldNew: settings.moveHeldNew === true };
}
