// The 50K cap, step 3: the refill on the 1st and 15th. The rules and the
// statements behind scripts/campaign-refill.mjs (see its head for a run), kept
// here so scripts/test-campaign-refill.mjs checks them one by one.
//
// What goes into a campaign with room, in this order: new first (Spencer,
// 2026-12-10, replacing the 2026-12-02 order "previously removed contacts
// first, then new ones"; the swap, step 2b, needs it, or the refill would put
// the reused contacts the swap took out straight back in front of new leads):
//   1. new leads a push held back from it at the cap (a push item 'skipped'
//      with CAP_REASON that is still the lead's latest item for the client,
//      marked 'new' or in a new-lead push: heldIsNew), oldest first;
//   2. only with "new_leads" on: new pulls never pushed to the client (A3's
//      rule: not the Email Bison copy, in the database under 30 days);
//   3. contacts the trim or the swap took out of it (campaign_cap_backlog
//      'waiting', reason 'trimmed' or 'swapped'), oldest removal first;
//   4. reused leads a push held back from it at the cap (ours, and
//      ReplyRouter's hard-reset import's), oldest first;
//   5. only with "new_leads" on: the client's other database leads.
// None of the five is ever a contact the keep-out list (migration 173,
// scripts/lib/keep-out.mjs) keeps out for the client (the statements leave it
// out), nor one it keeps out of the campaign the contact would go to (the
// refill checks that once the campaign is chosen).
// The per-provider routing (TASK-5B Step 2, commit B) decides where each one
// goes, by the rules in scripts/lib/esp-bucket.mjs, on the side of the
// campaign's install (B2B by leads.esp, B2C by the address):
//   - a slot is one role on one install (campaignSlots): the client's one live
//     main campaign of that role there, and the lead buckets it alone receives
//     among the client's live main campaigns on the install (the receivers
//     rule: paused ones count, so a catch-all never takes a bucket whose own
//     campaign exists). A lead bucket two campaigns receive is no slot's.
//   - new leads (2 and 5) go only to a slot's single campaign: leads of its
//     side whose bucket is one of the slot's (leadBucketSql), less the buckets
//     the default ESP exclusion leaves out (Mimecast), by the client's rules,
//     never sent to the client, not tried for it in the last RETRY_DAYS, not
//     held. Their batch carries the slot's routing stamp.
//   - a contact put back (1, 3 and 4) goes one at a time (putBackTarget): to
//     its own campaign while that still receives the contact's bucket or names
//     none (a bespoke campaign keeps its contacts), else to the one live
//     campaign of the install that receives it, also when its own is archived
//     or finished; with none, or two, it waits. The put-back batch names that
//     one campaign with no bucket: the choice is made here, per contact.
// The overflow rule (scripts/lib/campaign-overflow.mjs; enrich_settings
// .campaign_overflow, shipped off), for the clients it is on for:
//   - two or more live main campaigns of one role on an install (a full
//     "Google + Custom" and its "2") make one slot after all: the campaign
//     the rule picks (open over paused, under the cap's limit, else the
//     newest), with the lead buckets they share. Its new leads (2 and 5)
//     leave out a lead the Bison mirror (bison_leads) shows in one of the
//     others, so the full campaign keeps its contacts. The mirror is a copy
//     and can trail Bison: that is the limit of this guard;
//   - only with "move_held_new" also on: held NEW leads (1) whose bucket two
//     campaigns receive go to the rule's choice instead of waiting for their
//     own full campaign, unless the mirror shows them in one of the others.
//     Trimmed, swapped and held reused contacts keep going back to their own
//     campaign, as above.

import { REPUSH_SOURCE } from "./bounce-recovery-source.mjs";
import { CAP_REASON } from "./campaign-cap.mjs";
import { isNurtureName } from "./campaign-cap-trim.mjs";
import { NEW_LEAD_SOURCES, REFILL_SOURCE } from "./cap-push-sources.mjs";
import {
  GMAIL_DOMAINS, OTHER_SEG_PATTERNS, OUTLOOK_DOMAIN_RE, OUTLOOK_RE, bucketLabel, espBucket, receivers, routingPlan, suggestBucketFromName,
} from "./esp-bucket.mjs";
import { ELIGIBLE } from "./enrich/fit-push.mjs";
import { keptOutSql } from "./keep-out.mjs";
import { campaignTag, FINISHED_CAMPAIGN_STATUSES } from "./push-attach.mjs";
import { overflowWinner, rowFacts } from "./campaign-overflow.mjs";
import { loadQuestionSettings, questionSwitchOn } from "./questions/settings.mjs";

/** The switch's enrich_settings key. */
export const REFILL_SETTING_KEY = "campaign_refill";
export const REFILL_SETTINGS_SQL = `SELECT value FROM enrich_settings WHERE key = '${REFILL_SETTING_KEY}'`;
/**
 * worker_locks key: one live refill at a time. The swap (step 2b) holds it
 * too while it runs, so the swap and the refill never size a campaign's room
 * at the same time.
 */
export const REFILL_LEASE_KEY = "campaign-refill";
/** push_options.source of a refill's push batches (cap-push-sources.mjs, which the push route reads too). */
export { REFILL_SOURCE };
/** campaign_cap_backlog reasons the refill puts back: the trim's and the swap's. */
export const BACKLOG_REASONS = Object.freeze(["trimmed", "swapped"]);
/** A lead entered the database this many days ago or less is a new pull (A3's rule, migration 152). */
export const NEW_PULL_DAYS = 30;
/** The cycle days of the month (UTC) when the switch names none. */
export const DEFAULT_DAYS = Object.freeze([1, 15]);
/** Lead ids per push batch. */
export const BATCH_MAX = 25_000;
/** A lead the client's pushes tried in this many days is not "new" (a skip is not retried at once). */
export const RETRY_DAYS = 30;
/** New leads read per statement. */
export const NEW_CHUNK = 5_000;
/** As src/types/filters.ts DEFAULT_ESP_EXCLUDE: what the Leads page leaves out unless an operator adds it. */
export const DEFAULT_ESP_EXCLUDE = Object.freeze(["Mimecast"]);
/** As src/lib/bison/push-batch-core.ts TARGET_MARKET_COLUMNS: the client's rules kept on each batch. */
export const TARGET_MARKET_COLUMNS =
  "countries, include_locations, exclude_locations, exclude_industries, exclude_keywords, require_location, allow_inferred_location, commercial_cleaning";
/** A line in one of these needs nothing more this cycle; 'busy' and 'failed' are tried again on the next run. */
export const FINAL_LINE_STATUSES = new Set(["queued", "full", "nothing", "skipped"]);

/**
 * The switch as the refill uses it. Off unless "enabled" is exactly true; new
 * leads only with "new_leads" exactly true; the cycle days 1 to 28 (every
 * month has them), else the 1st and 15th; max_new_per_campaign a whole number
 * of at least 1, else no limit but the room. Pure.
 *
 * @param {unknown} value
 * @returns {{ enabled: boolean, newLeads: boolean, days: number[], maxNewPerCampaign: number | null }}
 */
export function refillSettings(value) {
  const v = value && typeof value === "object" && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : {};
  const days = Array.isArray(v.days)
    ? [...new Set(v.days.filter((x) => Number.isInteger(x) && x >= 1 && x <= 28))].sort((a, b) => a - b)
    : [];
  const max = v.max_new_per_campaign;
  return {
    enabled: v.enabled === true,
    newLeads: v.new_leads === true,
    days: days.length ? days : [...DEFAULT_DAYS],
    maxNewPerCampaign: Number.isSafeInteger(max) && max >= 1 ? max : null,
  };
}

/** The switch, read. A database without enrich_settings is off. */
export async function readRefillSettings(db) {
  try {
    const { rows } = await db.query(REFILL_SETTINGS_SQL);
    return refillSettings(rows[0]?.value ?? null);
  } catch (e) {
    if (e?.code === "42P01") return refillSettings(null);
    throw e;
  }
}

/**
 * The cycle a day belongs to: the latest cycle day (UTC) on or before it, as
 * YYYY-MM-DD. Pure.
 *
 * @param {string | Date} today
 * @param {number[]} [days]
 */
export function cycleDate(today, days = DEFAULT_DAYS) {
  const d = typeof today === "string" ? new Date(`${today.slice(0, 10)}T00:00:00Z`) : new Date(today);
  if (Number.isNaN(d.getTime())) throw new Error("cycleDate: not a date");
  const list = [...days].sort((a, b) => a - b);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const inMonth = list.filter((x) => x <= d.getUTCDate());
  const at = inMonth.length ? Date.UTC(y, m, inMonth[inMonth.length - 1]) : Date.UTC(y, m - 1, list[list.length - 1]);
  return new Date(at).toISOString().slice(0, 10);
}

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sqlText = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * The B2B gateways that get campaigns of their own, in the order espBucket()
 * tests them, each with the words of an ESP value that name it. Every other
 * gateway word (OTHER_SEG_PATTERNS) is other_segs.
 */
const NAMED_GATEWAYS = Object.freeze([
  ["mimecast", Object.freeze(["mimecast"])],
  ["proofpoint", Object.freeze(["proofpoint"])],
  ["barracuda", Object.freeze(["barracuda"])],
  ["cisco", Object.freeze(["cisco", "ironport"])],
]);

/**
 * The lead buckets the refill reads no new leads for, per side, while
 * DEFAULT_ESP_EXCLUDE leaves their ESP out (TASK-5B Q2: Mimecast stays left
 * out by default): the bucket of each excluded value, when that bucket is
 * one gateway's own (mimecast for "Mimecast"). A slot whose lead buckets are
 * all here runs no new-lead statement. On B2C a lead's bucket comes from its
 * address, so the exclusion empties none there (the statement still leaves
 * the excluded ESP out, by the client's conditions).
 */
export const EXCLUDED_NEW_BUCKETS = Object.freeze({
  b2b: Object.freeze([...new Set(DEFAULT_ESP_EXCLUDE.map((v) => espBucket(v, "b2b")))]
    .filter((b) => NAMED_GATEWAYS.some(([g]) => g === b))),
  b2c: Object.freeze([]),
});

/** "WHEN <v> holds one of the words THEN '<bucket>' ", or nothing for no words (an empty pattern would match every value). */
const whenAnyOf = (v, words, bucket) => (words.length ? `WHEN ${v} ~ ${sqlText(words.map(reEscape).join("|"))} THEN '${bucket}' ` : "");

/**
 * A lead's bucket in SQL under the per-provider rules (TASK-5B Step 2),
 * exactly as espBucket(esp, side, email) decides it, built from the same lists
 * (scripts/lib/esp-bucket.mjs). It reads the lead as `l`.
 *   B2B, from l.esp, lower-cased: Microsoft's first (OUTLOOK_RE), then
 *     mimecast, proofpoint, barracuda and cisco (or ironport), then the other
 *     gateway words (other_segs), else google_custom.
 *   B2C, from the address domain (l.esp is not read), split with the emailSide
 *     split's own expression, split_part(lower(l.email), '@', 2), as
 *     fn_lead_filter_conditions writes it (migration 141): a GMAIL_DOMAINS
 *     domain is gmail, an OUTLOOK_DOMAIN_RE one outlook, anything else other
 *     (also no address).
 * espBucket also trims the address, and lower-cases it in JavaScript. The two
 * still read the same domain for every lead the emailSide split calls B2C:
 * freemail_domains holds bare domains, so a domain with trailing spaces is
 * never B2C, and on a database with an ICU locale (the local one) lower()
 * turns "İ" into "i" plus a combining dot, as JavaScript does.
 * scripts/test-campaign-refill.mjs checks both against the database. Any side
 * but "b2c" reads as B2B, as in espBucket. The new-lead statement
 * (newLeadsSql) filters on it.
 *
 * @param {string} side  "b2b" or "b2c"
 */
export function leadBucketSql(side) {
  if (side === "b2c") {
    const d = "split_part(lower(l.email), '@', 2)";
    return `(CASE WHEN ${d} IN (${GMAIL_DOMAINS.map(sqlText).join(", ") || "NULL"}) THEN 'gmail' ` +
           `WHEN ${d} ~ ${sqlText(OUTLOOK_DOMAIN_RE.source)} THEN 'outlook' ELSE 'other' END)`;
  }
  const v = "lower(coalesce(l.esp, ''))";
  return `(CASE WHEN ${v} ~ ${sqlText(OUTLOOK_RE.source)} THEN 'outlook' ` +
         NAMED_GATEWAYS.map(([bucket, words]) => whenAnyOf(v, words, bucket)).join("") +
         `${whenAnyOf(v, OTHER_SEG_PATTERNS, "other_segs")}ELSE 'google_custom' END)`;
}

/** An install as push batches store it: the bare domain, lower case. */
export const normInstall = (v) => String(v ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
export const slotKey = (install, bucket) => `${install}|${bucket}`;
export const campaignKey = (install, id) => `${normInstall(install)}#${String(id)}`;

/** One of the client's main campaigns that can still take leads: "TAG: …", not Nurture, not finished or archived. */
export function isLiveMain(c, tag) {
  if (!c || campaignTag(c.name) !== String(tag ?? "").trim().toUpperCase()) return false;
  if (isNurtureName(c.name)) return false;
  return !FINISHED_CAMPAIGN_STATUSES.has(String(c.status ?? "").trim().toLowerCase());
}

/** The client's installs: install -> side. */
export function sidesOf({ b2b, b2c }) {
  const out = new Map();
  if (normInstall(b2b)) out.set(normInstall(b2b), "b2b");
  if (normInstall(b2c) && !out.has(normInstall(b2c))) out.set(normInstall(b2c), "b2c");
  return out;
}

/**
 * The client's live main campaigns (isLiveMain: paused ones count) on each of
 * its installs: install -> campaigns, every install of the client listed
 * (none there: an empty list). The set S the receivers rule runs over for the
 * slots and the put-backs. Pure.
 *
 * @param {any[]} campaigns  the campaigns read from Bison, each with instance_url
 * @param {{ tag: string, b2b?: string | null, b2c?: string | null }} client
 * @returns {Map<string, any[]>}
 */
export function liveMains(campaigns, { tag, b2b, b2c }) {
  const out = new Map([...sidesOf({ b2b, b2c }).keys()].map((install) => [install, []]));
  for (const c of Array.isArray(campaigns) ? campaigns : []) {
    const list = out.get(normInstall(c?.instance_url));
    if (list && isLiveMain(c, tag)) list.push(c);
  }
  return out;
}

/**
 * Each campaign's role and covers on one install, by its name only: the
 * receivers rule (routingPlan) over copies that carry just the name, so no
 * other field of a Bison row is ever read as a bucket. In the list's order.
 */
function planByName(list, side) {
  return routingPlan(list.map((c) => ({ name: c?.name })), side).entries.map((e, i) => ({ campaign: list[i], role: e.role, covers: e.covers }));
}

/** The campaigns of one install that receive lead bucket `bucket` (receivers), by their names only, as planByName reads them. */
function receiversByName(list, bucket, side) {
  const copies = list.map((c) => ({ name: c?.name }));
  const takers = new Set(receivers(copies, bucket, side));
  return list.filter((_, i) => takers.has(copies[i]));
}

/**
 * The client's slots (TASK-5B Step 2): per install and role, its one live
 * main campaign of that role there, with the lead buckets it alone receives
 * (covers) among the client's live main campaigns on the install, paused
 * ones included. The receivers of a lead bucket share one role, so a role
 * held by one campaign receives its buckets alone. Two or more campaigns of
 * one role make no campaign (which one is meant is the team's call, as the
 * export popup leaves it): ambiguous lists them, clash the lead buckets they
 * share (none for campaigns that take no lead), and covers is empty. A
 * campaign whose name names no bucket has its side's default role
 * (google_custom on B2B, the old catch-all on B2C). With `overflow` (the
 * overflow rule on for the client, overflowFor of campaign-overflow.mjs), two
 * or more campaigns of one role that share lead buckets and all name the role
 * make a slot after all: the campaign overflowWinner picks by their Bison
 * rows (status, total_leads, id), with overflow = { losers, why }; one it
 * cannot decide stays ambiguous, with undecided = its why. Pure.
 *
 * @param {any[]} campaigns  the campaigns read from Bison, each with instance_url
 * @param {{ tag: string, b2b?: string | null, b2c?: string | null }} client
 * @param {{ limit: number } | null} [overflow]
 * @returns {Map<string, { install: string, side: string, bucket: string, campaign: any | null, covers: string[],
 *                         ambiguous?: any[], clash?: string[], undecided?: string,
 *                         overflow?: { losers: any[], why: string } }>}  keyed by slotKey(install, role); bucket is the role
 */
export function campaignSlots(campaigns, { tag, b2b, b2c }, overflow = null) {
  const sides = sidesOf({ b2b, b2c });
  const out = new Map();
  for (const [install, list] of liveMains(campaigns, { tag, b2b, b2c })) {
    const side = sides.get(install);
    const byRole = new Map();
    for (const e of planByName(list, side)) {
      if (!byRole.has(e.role)) byRole.set(e.role, []);
      byRole.get(e.role).push(e);
    }
    for (const [role, es] of byRole) {
      if (es.length === 1) {
        out.set(slotKey(install, role), { install, side, bucket: role, campaign: es[0].campaign, covers: [...es[0].covers] });
        continue;
      }
      const ambiguous = { install, side, bucket: role, campaign: null, covers: [], clash: [...es[0].covers],
        ambiguous: es.map((e) => e.campaign).sort((a, b) => Number(a.id) - Number(b.id)) };
      // The overflow rule decides a duplicate that takes leads, when every name names the role (never a bespoke one).
      if (overflow && es[0].covers.length > 0 && es.every((e) => suggestBucketFromName(e.campaign?.name, side) !== null)) {
        const r = overflowWinner(es.map((e) => rowFacts(e.campaign)), overflow.limit);
        if (r.winner !== null) {
          const w = es[r.winner];
          out.set(slotKey(install, role), { install, side, bucket: role, campaign: w.campaign, covers: [...w.covers],
            overflow: { losers: es.filter((e) => e !== w).map((e) => e.campaign), why: r.why } });
        } else {
          out.set(slotKey(install, role), { ...ambiguous, undecided: r.why });
        }
        continue;
      }
      out.set(slotKey(install, role), ambiguous);
    }
  }
  return out;
}

/**
 * The lead buckets a slot's new leads are read for: the ones it alone
 * receives, less those the default ESP exclusion leaves out on its side
 * (EXCLUDED_NEW_BUCKETS). Empty for an ambiguous slot. A slot with none runs
 * no new-lead statement. Pure.
 *
 * @param {{ side?: string, campaign?: any, covers?: string[] } | null | undefined} slot
 * @returns {string[]}
 */
export function newLeadBuckets(slot) {
  if (!slot?.campaign || !Array.isArray(slot.covers)) return [];
  const out = EXCLUDED_NEW_BUCKETS[slot.side === "b2c" ? "b2c" : "b2b"];
  return slot.covers.filter((b) => !out.includes(b));
}

/**
 * Why a slot's campaign gets no new leads, for its line, or null when it does
 * (or has no campaign): it takes no lead at all (a SEGs or gateway name on a
 * B2C install; an old catch-all whose every bucket has a campaign of its own),
 * or every bucket it takes is left out by default. Pure.
 *
 * @param {{ side?: string, bucket?: string, campaign?: any, covers?: string[] } | null | undefined} slot
 * @returns {string | null}
 */
export function noNewLeadsWhy(slot) {
  if (!slot?.campaign || newLeadBuckets(slot).length) return null;
  const covers = Array.isArray(slot.covers) ? slot.covers : [];
  if (!covers.length) {
    return `new leads: none (${slot.side === "b2c" && slot.bucket === "seg" ? "takes no lead on a B2C install" : "every lead it would take has a campaign of its own"})`;
  }
  return `new leads: none (${covers.map((b) => bucketLabel(b, slot.side)).join(", ")} left out by default, as on the Leads page)`;
}

/**
 * What putBackTarget reads for one client: every campaign read from Bison
 * (byKey, campaignKey -> campaign), the client's installs with their sides,
 * and its live main campaigns on each (liveMains). Pure.
 *
 * @param {any[]} campaigns  the client's campaigns read from Bison (at least its "TAG: …" ones), each with instance_url
 * @param {Map<string, any>} byKey
 * @param {{ tag: string, b2b?: string | null, b2c?: string | null }} client
 * @param {{ limit: number, moveHeldNew?: boolean } | null} [overflow]  the overflow rule for the client (overflowFor), or null
 */
export function putBackLookup(campaigns, byKey, { tag, b2b, b2c }, overflow = null) {
  return { byKey, sides: sidesOf({ b2b, b2c }), tag, live: liveMains(campaigns, { tag, b2b, b2c }), overflow };
}

/**
 * Where a contact taken out of (or held back from) a campaign goes back, one
 * contact at a time by the per-provider rules (TASK-5B Step 2). Its bucket is
 * espBucket(lead.esp, side, lead.email) on the side of its campaign's
 * install, and the campaigns that may take it are that bucket's receivers
 * among the client's live main campaigns there, paused ones included
 * (receivers: the exact campaign of the bucket, else the old catch-all that
 * covers it):
 *   1. its own campaign, while that is one of the client's live main
 *      campaigns and either receives the bucket or names no bucket (a bespoke
 *      campaign keeps its contacts, as always);
 *   2. else the one campaign that receives it (instead: true), also when its
 *      own campaign is archived or finished; so a contact held for an old
 *      SEGs that a Proofpoint campaign now shadows goes to the Proofpoint one,
 *      and a renamed campaign keeps only the contacts its new name takes;
 *   3. else { why }: it waits (none, or two, could take it), as it does when
 *      its campaign is gone from Bison, off the client's installs, or no
 *      longer one of the client's main campaigns.
 * The overflow rule (ctx.overflow, with moveHeldNew) applies to held NEW
 * leads only (newLead): when two or more campaigns that all name the role
 * receive the bucket, the one overflowWinner picks takes it, before rule 1
 * (a new lead held for a full campaign goes to its "2"), with overflow = why
 * and losers = the others. One it cannot decide falls back to the rules
 * above, with undecided = its why. Pure.
 *
 * @param {{ instance_url: string, campaign_id: string | number }} ref
 * @param {{ esp?: unknown, email?: unknown } | null | undefined} lead  the contact's leads.esp and leads.email
 * @param {{ byKey: Map<string, any>, sides: Map<string, string>, tag: string, live: Map<string, any[]>,
 *           overflow?: { limit: number, moveHeldNew?: boolean } | null }} ctx  putBackLookup's
 * @param {{ newLead?: boolean }} [opts]  newLead: a held new lead (heldIsNew)
 * @returns {{ campaign: any, side: string, instead: boolean, overflow?: string, losers?: any[], undecided?: string } | { why: string, undecided?: string }}
 */
export function putBackTarget(ref, lead, { byKey, sides, tag, live, overflow = null }, { newLead = false } = {}) {
  const install = normInstall(ref?.instance_url);
  const c = byKey.get(campaignKey(install, ref?.campaign_id));
  if (!c) return { why: "its campaign is no longer in Bison" };
  const side = sides.get(install);
  if (!side) return { why: `its campaign is not on ${tag}'s installs` };
  const own = isLiveMain(c, tag);
  if (!own && (campaignTag(c.name) !== tag || isNurtureName(c.name))) return { why: "its campaign is not one of the client's main campaigns now" };
  if (own && suggestBucketFromName(c.name, side) === null) return { campaign: c, side, instead: false };
  const bucket = espBucket(lead?.esp, side, lead?.email);
  const takers = receiversByName(live?.get(install) ?? [], bucket, side);
  const key = campaignKey(install, c.id);
  /** @type {{ undecided?: string }} */
  const note = {};
  if (newLead && overflow?.moveHeldNew === true && takers.length > 1 && takers.every((x) => suggestBucketFromName(x.name, side) !== null)) {
    const r = overflowWinner(takers.map((x) => rowFacts(x)), overflow.limit);
    if (r.winner !== null) {
      const w = takers[r.winner];
      return { campaign: w, side, instead: campaignKey(w.instance_url, w.id) !== key, overflow: r.why, losers: takers.filter((x) => x !== w) };
    }
    note.undecided = r.why;
  }
  if (own && takers.some((x) => campaignKey(x.instance_url, x.id) === key)) return { campaign: c, side, instead: false, ...note };
  if (takers.length === 1) return { campaign: takers[0], side, instead: true, ...note };
  const label = bucketLabel(bucket, side);
  const now = own ? `its campaign takes no ${label} lead now` : `its campaign is ${String(c.status ?? "").trim().toLowerCase() || "finished"}`;
  if (takers.length > 1) {
    const ids = takers.map((x) => x.id).sort((a, b) => Number(a) - Number(b)).map((id) => `#${id}`).join(", ");
    return { why: `${now}, and ${takers.length === 2 ? "two" : takers.length} campaigns could take it (${ids})`, ...note };
  }
  return { why: `${now}, and ${tag} has no live ${label} campaign on that install`, ...note };
}

/**
 * Of these leads, the ones the Bison mirror (bison_leads.campaign_ids) shows
 * in any of these campaigns of one install: what the overflow rule's moves
 * leave out, so a full campaign keeps its contacts ($1 lead ids, $2 install,
 * $3 campaign ids). The mirror is a copy of Bison and can trail it.
 */
export const IN_CAMPAIGNS_BY_MIRROR_SQL =
  `SELECT l.id::text AS id FROM leads l
    WHERE l.id = ANY ($1::uuid[])
      AND EXISTS (SELECT 1 FROM bison_leads bl WHERE bl.email = l.email AND bl.instance_url = $2 AND bl.campaign_ids && $3::bigint[])`;

/**
 * The leads of `leadIds` the Bison mirror shows in one of `campaigns` (one
 * install's, each with id and instance_url), in chunks; an empty set when
 * there is nothing to check.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @param {string[]} leadIds
 * @param {Array<{ id: string | number, instance_url: string }>} campaigns
 * @returns {Promise<Set<string>>}
 */
export async function inCampaignsByMirror(db, leadIds, campaigns) {
  const out = new Set();
  const byInstall = new Map();
  for (const c of campaigns ?? []) {
    const id = Number(c?.id);
    if (!Number.isSafeInteger(id)) continue;
    const install = normInstall(c.instance_url);
    byInstall.set(install, [...(byInstall.get(install) ?? []), id]);
  }
  if (!leadIds?.length || !byInstall.size) return out;
  for (const [install, ids] of byInstall) {
    for (const part of chunks(leadIds, NEW_CHUNK)) {
      for (const r of (await db.query(IN_CAMPAIGNS_BY_MIRROR_SQL, [part, install, ids])).rows) out.add(r.id);
    }
  }
  return out;
}

/**
 * The campaigns a held push item was held back from: every target when its
 * error is CAP_REASON; with several targets ("#1: …; #2: …") the ones whose
 * reason is CAP_REASON. Pure.
 *
 * @param {{ target_campaigns?: any, error?: string | null }} item
 * @returns {Array<{ id: string, instance_url: string }>}
 */
export function heldTargets(item) {
  const list = Array.isArray(item?.target_campaigns) ? item.target_campaigns : [];
  const targets = list.filter((t) => t && typeof t === "object" && t.id != null && /^\d+$/.test(String(t.id)))
    .map((t) => ({ id: String(t.id), instance_url: normInstall(t.instance_url) }));
  const err = String(item?.error ?? "");
  if (err === CAP_REASON) return targets;
  const held = new Set();
  for (const m of err.matchAll(/#(\d+): ([^;]*)/g)) if (m[2].trim() === CAP_REASON) held.add(m[1]);
  return targets.filter((t) => held.has(t.id));
}

/** Room left in a campaign: the cap minus its count and what is already on its way to it. */
export const roomOf = ({ limit, total, inFlight }) => Math.max(0, limit - total - inFlight);

/**
 * What became of a trimmed contact queued back, by its refill batch and its
 * push item there: { status: 'restored' | 'waiting' | 'dropped', why } or
 * { status: null } while the push has not finished with it. Pure.
 *
 * @param {{ batchStatus: string | null, item: { status: string, error?: string | null } | null }} p
 */
export function queuedOutcome({ batchStatus, item }) {
  if (batchStatus == null || batchStatus === "cancelled" || batchStatus === "error") return { status: "waiting", why: null };
  if (!item) {
    return batchStatus === "processing" || batchStatus === "complete"
      ? { status: "dropped", why: "the push left it out (bounced, not valid or no email now)" }
      : { status: null, why: null };
  }
  if (item.status === "sent") return { status: "restored", why: null };
  if (item.status === "pending" || item.status === "pushing") return { status: null, why: null };
  const err = String(item.error ?? "");
  if (item.status === "skipped" && (err.includes(CAP_REASON) || err === "batch cancelled")) return { status: "waiting", why: null };
  return { status: "dropped", why: err || (item.status === "failed" ? "the push failed" : "the push skipped it") };
}

/**
 * The push options of a refill batch. A put-back must not leave out a lead
 * sent to the client before (a trimmed contact was). routing: 2 marks a batch
 * queued by the per-provider routing (TASK-5B commit B): the push worker
 * cancels a refill batch without it that names a campaign of the new set
 * (staleScriptBatchReason, scripts/lib/push-side.mjs), as one queued by a
 * script from an older checkout.
 */
export function refillPushOptions({ kind, cycle, runId }) {
  return {
    includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false,
    source: REFILL_SOURCE, kind, cycle, run: runId, force: true, routing: 2,
    ...(kind === "new" ? { skipAlreadySent: true } : {}),
  };
}

/**
 * A campaign as a refill batch names it. A put-back names no bucket and no
 * routing, so the worker sends every lead of it to that campaign: the choice
 * was made per contact (putBackTarget), and a stamp would turn a later ESP
 * change into a skip that loses the hold. New leads name the slot's role and
 * its routing stamp, { v: 2, side, covers }: the worker attaches a lead only
 * when its bucket is one of covers.
 *
 * @param {{ id: string | number, name?: string, instance_url: string }} c
 * @param {{ side: string, bucket?: string | null, routing?: { v: 2, side: string, covers: string[] } | null }} opts
 */
export function batchCampaign(c, { side, bucket = null, routing = null }) {
  return {
    id: String(c.id), name: String(c.name ?? ""), instance_url: normInstall(c.instance_url), side,
    ...(bucket ? { bucket } : {}), ...(routing ? { routing } : {}),
  };
}

/** Splits ids into batches of at most BATCH_MAX. */
export function chunks(ids, size = BATCH_MAX) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

// ── Statements ───────────────────────────────────────────────────────────────

/** Every client, its installs, and why it cannot receive leads now (null = it can). $1 = tags to keep, or null for all. */
export const CLIENTS_SQL =
  `SELECT upper(btrim(ct.tag)) AS tag, ct.b2b_instance, ct.b2c_instance, public.fn_client_receive_block(ct.tag) AS block
     FROM client_tags ct
    WHERE ct.tag IS NOT NULL AND btrim(ct.tag) <> '' AND ($1::text[] IS NULL OR upper(btrim(ct.tag)) = ANY ($1::text[]))
    ORDER BY 1`;

/**
 * A campaign_cap_backlog row's lead (the row read as `b`): by the row's lead
 * id, or by its address when the row has none (the trim had none). Two LEFT
 * JOINs, each through an index (the primary key; leads_email_key, as the
 * swap's ourRecordsSql reads it). With BACKLOG_LEAD_COLUMNS.
 */
export const BACKLOG_LEAD_JOIN =
  `LEFT JOIN leads li ON li.id = b.lead_id
     LEFT JOIN leads la ON b.lead_id IS NULL AND la.email = lower(b.email)`;

/**
 * What a backlog row's lead gives the put-back (BACKLOG_LEAD_JOIN): our lead
 * id (null when the address is not in the lead database), its address
 * (lead_email; the row's own email is the address as Bison spelled it) and
 * its ESP, which putBackTarget routes the contact by.
 */
export const BACKLOG_LEAD_COLUMNS =
  `coalesce(b.lead_id, la.id)::text AS lead_id, coalesce(li.email, la.email) AS lead_email, coalesce(li.esp, la.esp) AS esp`;

/**
 * A client's contacts the trim or the swap took out, waiting to go back
 * (reason one of $2, BACKLOG_REASONS: a reason added later is never put back by
 * accident), oldest removal first, with our lead id (found by address when the
 * trim had none), and that lead's address and ESP. A contact the keep-out list
 * keeps out for the client (scope 'client', by the row's own address; migration
 * 173) is never read: its row stays waiting until the list lets it go.
 */
export const TRIMMED_SQL =
  `SELECT b.id::text AS id, b.instance_url, b.campaign_id, b.bison_lead_id::text AS bison_lead_id, b.email, b.reason,
          ${BACKLOG_LEAD_COLUMNS}
     FROM campaign_cap_backlog b
     ${BACKLOG_LEAD_JOIN}
    WHERE b.client_tag = $1 AND b.status = 'waiting' AND b.reason = ANY ($2::text[])
      AND NOT ${keptOutSql("$1", "b.email")}
    ORDER BY b.id`;

/**
 * A client's leads held back at the cap, whose latest item for the client is
 * still that hold, and that a push would still take (the worker's base gate:
 * an address, not bounced, valid or unchecked); oldest first, with the hold's
 * A3 mark (origin) and its batch's source (src), so new leads go first, and
 * the lead's address and ESP, which putBackTarget routes it by. $2 =
 * CAP_REASON. A hold in a bounce-recovery put-back (push_options.source
 * REPUSH_SOURCE) is never taken: that step settles its own holds, and the
 * slot's one live campaign could be the campaign the contact bounced in.
 *
 * Read batch by batch (2026-12-14): the client's batches, then each one's
 * skipped items through idx_push_items_claim (batch_id, status), the LATERAL
 * kept apart by OFFSET 0. The plain join it replaces planned as one parallel
 * scan of the whole 263 MB index (its only condition status = 'skipped': the
 * index's second column, and PostgreSQL 17 has no skip scan) and read about
 * 0.86M skipped items of every client, for each client. Same rows.
 *
 * A lead the keep-out list keeps out for the client (scope 'client',
 * migration 173) is never read: a hold of it is never put back (ReplyRouter's
 * hard-reset holds included).
 */
export const HELD_SQL =
  `WITH b AS (
     SELECT pb.id, pb.created_at, coalesce(pb.push_options->>'source', '') AS src
       FROM push_batches pb
      WHERE pb.client_tag = $1 AND coalesce(pb.push_options->>'source', '') <> '${REPUSH_SOURCE}'
   ), h AS (
     SELECT DISTINCT ON (i.lead_id) i.lead_id, i.batch_id, i.target_campaigns, i.error, i.origin, b.src, b.created_at
       FROM b CROSS JOIN LATERAL (
              SELECT p.lead_id, p.batch_id, p.target_campaigns, p.error, p.origin
                FROM push_items p WHERE p.batch_id = b.id AND p.status = 'skipped' OFFSET 0) i
      WHERE strpos(coalesce(i.error, ''), $2) > 0
      ORDER BY i.lead_id, b.created_at DESC
   )
   SELECT h.lead_id::text AS lead_id, h.batch_id::text AS batch_id, h.target_campaigns, h.error, h.created_at, h.origin, h.src,
          l.email, l.esp
     FROM h JOIN leads l ON l.id = h.lead_id
    WHERE ${ELIGIBLE}
      AND NOT ${keptOutSql("$1", "l.email")}
      AND NOT EXISTS (SELECT 1 FROM push_items i2 JOIN push_batches b2 ON b2.id = i2.batch_id
                       WHERE i2.lead_id = h.lead_id AND b2.client_tag = $1 AND b2.id <> h.batch_id AND b2.created_at >= h.created_at)
    ORDER BY h.created_at, h.lead_id`;

/** Is a held lead (a row of HELD_SQL) a new lead? Marked new by A3, or held in a push that pushes only new leads. Pure. */
export const heldIsNew = (h) => h?.origin === "new" || NEW_LEAD_SOURCES.includes(String(h?.src ?? ""));

/**
 * What is already on its way to each campaign: the unfinished items of open
 * batches naming it, and the ids of those not gathered yet. A filters batch
 * not gathered yet has no known size (unknown = true).
 */
export const IN_FLIGHT_SQL =
  `SELECT lower(regexp_replace(regexp_replace(coalesce(c->>'instance_url', ''), '^https?://', ''), '/.*$', '')) AS install,
          c->>'id' AS campaign_id,
          sum(CASE WHEN o.status = 'processing' THEN o.unfinished ELSE coalesce(cardinality(o.selected_ids), 0) END)::int AS n,
          bool_or(o.status <> 'processing' AND coalesce(cardinality(o.selected_ids), 0) = 0) AS unknown
     FROM (SELECT b.id, b.status, b.campaigns, b.selected_ids,
                  CASE WHEN b.status = 'processing'
                       THEN (SELECT count(*) FROM push_items i WHERE i.batch_id = b.id AND i.status IN ('pending', 'pushing'))
                       ELSE 0 END AS unfinished
             FROM push_batches b WHERE b.status IN ('pending', 'scoring', 'gathering', 'processing')) o
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.campaigns) = 'array' THEN o.campaigns ELSE '[]'::jsonb END) c
    GROUP BY 1, 2`;

/** The client's leads already on their way in an open push (an unfinished item, or an id not gathered yet). */
export const IN_FLIGHT_LEADS_SQL =
  `SELECT DISTINCT s.lead_id::text AS lead_id FROM (
     SELECT i.lead_id FROM push_items i JOIN push_batches b ON b.id = i.batch_id
      WHERE b.client_tag = $1 AND i.status IN ('pending', 'pushing') AND b.status IN ('pending', 'scoring', 'gathering', 'processing')
     UNION ALL
     SELECT t.lead_id FROM push_batches b CROSS JOIN LATERAL unnest(b.selected_ids) AS t(lead_id)
      WHERE b.client_tag = $1 AND b.status IN ('pending', 'scoring', 'gathering')
   ) s`;

/**
 * A3's "new pull" (migration 152): not the Email Bison copy, and its first
 * 'created' history entry is under NEW_PULL_DAYS old. NULL when it has none.
 */
export const NEW_PULL_SQL =
  `(lower(btrim(coalesce(l.source, ''))) <> 'email bison'
    AND (SELECT min(h.created_at) FROM lead_history h WHERE h.lead_id = l.id AND h.event_type = 'created') >= now() - interval '${NEW_PULL_DAYS} days')`;

/**
 * New leads for one client, side and slot. conds: fn_lead_filter_conditions
 * of {applyClientTargeting, emailSide, esp exclude} (trusted SQL, as the push
 * worker's gather joins them). side: the slot's install's side, which the
 * lead's bucket is read on (leadBucketSql). $1 tag, $2 the slot's lead
 * buckets (newLeadBuckets: a text[]), $3 RETRY_DAYS, $4 CAP_REASON, $5 the
 * last id read (or null), $6 how many, $7 the question variable's id.
 * fresh true: only new pulls (NEW_PULL_SQL), the refill's second lane; false:
 * only the others, its last lane; unset: both. Never a lead the keep-out list
 * keeps out for the client (scope 'client', migration 173). notInMirror (an
 * overflow winner's slot): also leave out a lead the Bison mirror shows in
 * the campaigns the overflow rule passed over, given as the next two
 * parameters (after $7 when withVar, else from $7): the install, then their
 * ids (a bigint[]).
 *
 * @param {string[]} conds
 * @param {{ side?: string, withVar?: boolean, fresh?: boolean, notInMirror?: boolean }} [opts]
 */
export function newLeadsSql(conds, { side, withVar = false, fresh, notInMirror = false } = {}) {
  const where = conds.length ? conds.join(" AND ") : "TRUE";
  const pull = fresh === true ? ` AND ${NEW_PULL_SQL}` : fresh === false ? ` AND NOT coalesce(${NEW_PULL_SQL}, false)` : "";
  const m = withVar ? 8 : 7;
  const mirror = notInMirror ? `
       AND NOT EXISTS (SELECT 1 FROM bison_leads bl WHERE bl.email = l.email AND bl.instance_url = $${m} AND bl.campaign_ids && $${m + 1}::bigint[])` : "";
  return `WITH pend AS (
      SELECT DISTINCT t.id FROM push_batches pb CROSS JOIN LATERAL unnest(pb.selected_ids) AS t(id)
       WHERE pb.client_tag = $1 AND pb.status IN ('pending', 'scoring', 'gathering'))
    SELECT l.id::text AS id FROM leads l
     WHERE ${where} AND ${ELIGIBLE} AND ${leadBucketSql(side)} = ANY ($2::text[])${pull}
       AND NOT ${keptOutSql("$1", "l.email")}
       AND NOT EXISTS (SELECT 1 FROM push_items pi JOIN push_batches pb ON pb.id = pi.batch_id
                        WHERE pi.lead_id = l.id AND pb.client_tag = $1
                          AND (pi.status IN ('sent', 'pending', 'pushing')
                               OR pb.created_at > now() - make_interval(days => $3::int)
                               OR (pi.status = 'skipped' AND strpos(coalesce(pi.error, ''), $4) > 0)))
       AND NOT EXISTS (SELECT 1 FROM pend WHERE pend.id = l.id)${withVar ? `
       AND EXISTS (SELECT 1 FROM lead_question_values v
                    WHERE v.variable_id = $7::uuid AND v.lead_id = l.id AND v.status = 'done' AND btrim(coalesce(v.value, '')) <> '')` : ""}${mirror}
       AND ($5::uuid IS NULL OR l.id > $5::uuid)
     ORDER BY l.id LIMIT $6`;
}

/** Of these leads, the ones with a written value of the question variable ($1 variable, $2 ids). */
export const WRITTEN_SQL =
  `SELECT v.lead_id::text AS lead_id FROM lead_question_values v
    WHERE v.variable_id = $1::uuid AND v.lead_id = ANY ($2::uuid[]) AND v.status = 'done' AND btrim(coalesce(v.value, '')) <> ''`;

/** A push batch as a refill queues it (never with an empty id list: the worker would gather the whole table). */
export function insertBatchSql({ withVar = false } = {}) {
  return `INSERT INTO push_batches (created_by, campaigns, filters, target_market, selected_ids, range_from, range_to, max_leads,
                                   client_tag, email_side, push_options, status${withVar ? ", question_variable_id, question_variable_name" : ""})
          SELECT NULL, $1::jsonb, NULL, $2::jsonb, $3::uuid[], NULL, NULL, NULL, $4, NULL, $5::jsonb, $6${withVar ? ", $7::uuid, $8" : ""}
           WHERE cardinality($3::uuid[]) > 0
          RETURNING id::text AS id`;
}

/** Trimmed contacts queued back and their refill items (reconcile). */
export const RECONCILE_SQL =
  `SELECT b.id::text AS id, pb.status AS batch_status, pi.status AS item_status, pi.error AS item_error
     FROM campaign_cap_backlog b
     LEFT JOIN push_batches pb ON pb.id = b.refill_batch_id
     LEFT JOIN push_items pi ON pi.batch_id = b.refill_batch_id AND pi.lead_id = b.lead_id
    WHERE b.status = 'queued'`;

/**
 * Settles every contact queued back (by the refill, or the swap's undo) by its
 * put-back's push item: restored, waiting again, dropped (queuedOutcome), or
 * left queued while the push still has it. One transaction; each update fenced
 * on status = 'queued', so two settles never clash. The refill's daily run and
 * the swap's run both call it.
 *
 * @param {{ query: Function, connect: () => Promise<any> }} pool
 * @returns {Promise<{ restored: number, waiting: number, dropped: number, open: number }>}
 */
export async function settleQueued(pool) {
  const { rows } = await pool.query(RECONCILE_SQL);
  const out = { restored: [], waiting: [], dropped: [] };
  for (const r of rows) {
    const o = queuedOutcome({ batchStatus: r.batch_status, item: r.item_status ? { status: r.item_status, error: r.item_error } : null });
    if (o.status) out[o.status].push({ id: Number(r.id), why: o.why });
  }
  if (out.restored.length + out.waiting.length + out.dropped.length) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL statement_timeout = '120s'");
      if (out.restored.length) {
        await c.query(`UPDATE campaign_cap_backlog SET status = 'restored', restored_at = now(), restored_batch_id = refill_batch_id
                        WHERE id = ANY ($1::bigint[]) AND status = 'queued'`, [out.restored.map((x) => x.id)]);
      }
      if (out.waiting.length) {
        await c.query(`UPDATE campaign_cap_backlog SET status = 'waiting', refill_batch_id = NULL, queued_at = NULL
                        WHERE id = ANY ($1::bigint[]) AND status = 'queued'`, [out.waiting.map((x) => x.id)]);
      }
      if (out.dropped.length) {
        await c.query(`UPDATE campaign_cap_backlog b SET status = 'dropped', dropped_at = now(), dropped_why = x.why
                         FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, why text)
                        WHERE b.id = x.id AND b.status = 'queued'`, [JSON.stringify(out.dropped)]);
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  const settled = out.restored.length + out.waiting.length + out.dropped.length;
  return { restored: out.restored.length, waiting: out.waiting.length, dropped: out.dropped.length, open: rows.length - settled };
}

/**
 * The question variable the client's pushes send (139), when its switch is on
 * and a live one is chosen for the client; else null. As
 * src/lib/companies/promote-push.ts questionVariableOf.
 */
export async function questionVariableOf(db, tag) {
  if (!questionSwitchOn(await loadQuestionSettings(db), tag)) return null;
  const { rows: [ready] } = await db.query(
    `SELECT to_regclass('public.client_question_settings') IS NOT NULL AND to_regclass('public.question_variables') IS NOT NULL AS ok`);
  if (!ready?.ok) return null;
  const { rows: [v] } = await db.query(
    `SELECT v.id::text AS id, v.name FROM client_question_settings s JOIN question_variables v ON v.id = s.variable_id
      WHERE s.client_tag = $1 AND v.archived_at IS NULL`, [tag]);
  return v?.name ? { id: v.id, name: String(v.name) } : null;
}

/**
 * Every campaign on one install, every page, or a throw (a short list must
 * never look complete). Waits out a 429; a network error or 5xx is tried
 * three times. Each row gets its instance_url.
 *
 * @param {string} install
 * @param {string} key
 * @param {{ fetchFn?: typeof fetch, gapMs?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 */
export async function listInstallCampaigns(install, key, { fetchFn = globalThis.fetch, gapMs = 250, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const get = async (page) => {
    for (let a = 1, waits = 0; ; ) {
      let res;
      try {
        res = await fetchFn(`https://${install}/api/campaigns?page=${page}`, {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
          signal: AbortSignal.timeout(45_000),
        });
      } catch (e) {
        if (a++ >= 3) throw new Error(`${install}: campaigns page ${page}: ${e instanceof Error ? e.message : "network error"}`);
        await sleep(2000 * a);
        continue;
      }
      if (res.status === 429 && waits++ < 12) {
        const ra = Number(res.headers?.get?.("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 45_000);
        continue;
      }
      const json = await res.json().catch(() => null);
      if (res.ok && json && Array.isArray(json.data)) return json;
      if (res.status < 500 || a++ >= 3) throw new Error(`${install}: campaigns page ${page}: HTTP ${res.status}`);
      await sleep(2000 * a);
    }
  };
  const first = await get(1);
  const last = Math.max(1, Number(first.meta?.last_page ?? 1) || 1);
  const rows = [...first.data];
  for (let p = 2; p <= last; p++) {
    if (gapMs > 0) await sleep(gapMs);
    rows.push(...(await get(p)).data);
  }
  return rows.map((c) => ({ ...c, instance_url: install }));
}
