// Client runs (P4): enrich_settings.client_runs (migration 156), read and
// checked here on its own, as the new-lead batches' module reads its row; never
// through scripts/lib/enrich/settings.mjs, which the push-worker imports.
//
// A client run starts, for one client, the engines that already do the work
// (the AI Ark tab's pull, the company pulls, the people runs, and the Clay
// tab's two Clay searches), in the client's order. This row holds only what
// the new-lead batches switch (A4, migration 153) does not: the master switch,
// each trigger and each step on or off, how the run's credits are split over
// the paid steps, the pace of scheduled runs, the time limits, the second
// chances and the vendors' prices. The money is A4's, read through
// scripts/lib/new-leads/settings.mjs and never copied: dollars per client per
// batch, AI Ark's price per credit, the most dollars a batch and the lowest AI
// Ark balance. Without a price per credit a live run can't start
// (clientRunBudget says why); a preview still can. No spend cap is added here.
//
// The two LinkedIn steps (step 4 of the Clay work, 2026-12-14) start Clay's own
// search, "Find People from LinkedIn (Clay)" and "Find Companies from LinkedIn
// (Clay)" (scripts/lib/clay/, engine clay_runs, migration 158). They spend
// Clay search results, not AI Ark credits, so they draw on no share of the
// budget (CLAY_STEPS, not STEP_BUDGET_GROUP); their size is the Clay setting's
// run_sizes, under Clay's own reserve.
//
// Ships off (156): enabled false, every trigger and step false, waves not set,
// vendor prices empty. Plain JavaScript with no database access but
// readClientRunSettings(): the worker, the routes and the tests share it.

import { NEW_LEAD_SETTING_KEY, newLeadBatchesFrom, newLeadBudget, newLeadTag } from "../new-leads/settings.mjs";

/** The enrich_settings key. */
export const CLIENT_RUNS_SETTING_KEY = "client_runs";

/** What starts a run: a manager's Run now, a batch day (the 1st and 15th), a client's first day able to receive leads. */
export const CLIENT_RUN_TRIGGERS = Object.freeze(["run_now", "scheduled", "onboarding"]);

/**
 * A run's steps, in the client's order (client_run_steps.step, 156). The first
 * seven can be switched off; general emails happen inside each company row and
 * are only watched.
 */
export const CLIENT_RUN_STEPS = Object.freeze([
  "people_aiark", // raw people from AI Ark, one at a time with the database check (the AI Ark tab's pull)
  "people_linkedin", // Find People from LinkedIn (Clay): a Clay people pull (the Clay tab's search)
  "companies_aiark", // AI Ark companies (a company pull)
  "companies_linkedin", // Find Companies from LinkedIn (Clay): a Clay company pull (the Clay tab's search)
  "companies_maps", // Google Maps places (watched until the run can start a scrape)
  "decision_makers", // the people at the run's AI Ark companies (a people run)
  "general_emails", // each company row's general inboxes (watched)
  "push", // the AI Ark pull's leads into the client's campaigns
]);
/** The steps a setting switches on or off. */
export const SWITCHED_STEPS = Object.freeze(CLIENT_RUN_STEPS.filter((s) => s !== "general_emails"));

/** How the run's credits are split: people, companies, decision makers. */
export const BUDGET_GROUPS = Object.freeze(["people", "companies", "decision_makers"]);
/** The paid steps (AI Ark credits) and the share of the budget each draws on. */
export const STEP_BUDGET_GROUP = Object.freeze({
  people_aiark: "people",
  companies_aiark: "companies",
  decision_makers: "decision_makers",
});
/**
 * The Clay steps and the kind of Clay pull each starts (clay_runs.kind). They
 * spend Clay search results, never AI Ark credits: no share of the budget, no
 * AI Ark balance check.
 */
export const CLAY_STEPS = Object.freeze({
  people_linkedin: "people",
  companies_linkedin: "companies",
});

/** The vendors whose dollars per paid unit the run page multiplies (null: not set). */
export const VENDOR_PRICE_KEYS = Object.freeze(["findymail", "prospeo", "anymail_finder", "enrichley", "anyapi"]);

const allOff = (keys) => Object.freeze(Object.fromEntries(keys.map((k) => [k, false])));

/** The setting as 156 seeds it. */
export const CLIENT_RUNS_DEFAULTS = Object.freeze({
  enabled: false,
  triggers: allOff(CLIENT_RUN_TRIGGERS),
  steps: allOff(SWITCHED_STEPS),
  budget_split: Object.freeze({ people: 40, companies: 30, decision_makers: 30 }),
  pass_unused: true,
  waves: Object.freeze({ runs_per_hour: null }),
  time_limits: Object.freeze({ finishing_days: 5, maps_days: 3, onboarding_campaign_days: 7, placement_wait_hours: 3 }),
  second_chance: Object.freeze({ delays_minutes: Object.freeze([60, 360]), recheck_minutes: 15 }),
  vendor_prices: Object.freeze(Object.fromEntries(VENDOR_PRICE_KEYS.map((k) => [k, null]))),
});

/** Each whole number's range (a value out of it reads as its default, and a save refuses it). */
export const CLIENT_RUNS_RANGES = Object.freeze({
  runs_per_hour: Object.freeze({ min: 1, max: 1_000 }),
  finishing_days: Object.freeze({ min: 1, max: 30 }),
  maps_days: Object.freeze({ min: 1, max: 14 }),
  onboarding_campaign_days: Object.freeze({ min: 1, max: 30 }),
  placement_wait_hours: Object.freeze({ min: 1, max: 48 }),
  delay_minutes: Object.freeze({ min: 5, max: 10_080 }),
  recheck_minutes: Object.freeze({ min: 5, max: 1_440 }),
});
/** The most second chances, and a vendor's most dollars per paid unit (6 decimals). */
export const SECOND_CHANCES_MAX = 5;
export const VENDOR_PRICE_MAX = 100;

/** What a save calls each field, in its error. */
const LABELS = {
  runs_per_hour: "Lead runs: scheduled runs to start each hour",
  finishing_days: "Lead runs: days a finished run waits for its rows and pushes",
  maps_days: "Lead runs: days a run watches its Maps places",
  onboarding_campaign_days: "Lead runs: days an onboarding run waits for campaigns",
  placement_wait_hours: "Lead runs: hours new leads wait for their place before the push",
  recheck_minutes: "Lead runs: minutes between checks that a problem was fixed",
};
/** Why a trigger that is off started nothing. */
const TRIGGER_OFF = {
  run_now: "Run now is off, so nothing was started. An admin can switch it on in the settings.",
  scheduled: "The 1st and 15th runs are off, so nothing was started. An admin can switch them on in the settings.",
  onboarding: "Onboarding runs are off, so nothing was started. An admin can switch them on in the settings.",
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fmt = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 });
const wholeIn = (v, { min, max }) => (Number.isInteger(v) && v >= min && v <= max ? v : null);

/** A price: a number above 0, at most VENDOR_PRICE_MAX, with at most 6 decimals; else null. */
function priceOf(v) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > VENDOR_PRICE_MAX) return null;
  const scaled = v * 1e6;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6 ? v : null;
}

/** The split as stored: a whole per cent for each group, summing to 100; else null. */
function splitOf(v) {
  if (!isObject(v)) return null;
  const out = {};
  for (const g of BUDGET_GROUPS) {
    const n = wholeIn(v[g], { min: 0, max: 100 });
    if (n === null) return null;
    out[g] = n;
  }
  return Object.values(out).reduce((a, b) => a + b, 0) === 100 ? out : null;
}

/** The second chances' delays as stored: 0 to SECOND_CHANCES_MAX whole minutes, each later than the one before; else null. */
function delaysOf(v) {
  if (!Array.isArray(v) || v.length > SECOND_CHANCES_MAX) return null;
  for (let i = 0; i < v.length; i++) {
    if (wholeIn(v[i], CLIENT_RUNS_RANGES.delay_minutes) === null || (i > 0 && v[i] <= v[i - 1])) return null;
  }
  return [...v];
}

/**
 * @typedef {{ enabled: boolean, triggers: Record<string, boolean>, steps: Record<string, boolean>,
 *             budget_split: { people: number, companies: number, decision_makers: number }, pass_unused: boolean,
 *             waves: { runs_per_hour: number | null },
 *             time_limits: { finishing_days: number, maps_days: number, onboarding_campaign_days: number, placement_wait_hours: number },
 *             second_chance: { delays_minutes: number[], recheck_minutes: number },
 *             vendor_prices: Record<string, number | null> }} ClientRunSettings
 */

/**
 * The client_runs setting as stored, read field by field: a field missing, of
 * the wrong type or out of its range takes its default (a switch: off; the
 * split: 40/30/30 as a whole, since one bad share would break the sum; waves
 * and prices: not set).
 *
 * @param {Array<{ key: string, value: unknown }> | unknown} rows  enrich_settings rows (or the value itself)
 * @returns {ClientRunSettings}
 */
export function clientRunsFrom(rows) {
  const raw = Array.isArray(rows) ? rows.find((r) => r && r.key === CLIENT_RUNS_SETTING_KEY)?.value : rows;
  const v = isObject(raw) ? /** @type {Record<string, any>} */ (raw) : {};
  const D = CLIENT_RUNS_DEFAULTS;
  const R = CLIENT_RUNS_RANGES;
  const flags = (o, keys) => Object.fromEntries(keys.map((k) => [k, isObject(o) && o[k] === true]));
  const tl = isObject(v.time_limits) ? v.time_limits : {};
  const sc = isObject(v.second_chance) ? v.second_chance : {};
  const vp = isObject(v.vendor_prices) ? v.vendor_prices : {};
  return {
    enabled: v.enabled === true,
    triggers: flags(v.triggers, CLIENT_RUN_TRIGGERS),
    steps: flags(v.steps, SWITCHED_STEPS),
    budget_split: splitOf(v.budget_split) ?? { ...D.budget_split },
    pass_unused: typeof v.pass_unused === "boolean" ? v.pass_unused : D.pass_unused,
    waves: { runs_per_hour: wholeIn(isObject(v.waves) ? v.waves.runs_per_hour : null, R.runs_per_hour) },
    time_limits: {
      finishing_days: wholeIn(tl.finishing_days, R.finishing_days) ?? D.time_limits.finishing_days,
      maps_days: wholeIn(tl.maps_days, R.maps_days) ?? D.time_limits.maps_days,
      onboarding_campaign_days: wholeIn(tl.onboarding_campaign_days, R.onboarding_campaign_days) ?? D.time_limits.onboarding_campaign_days,
      placement_wait_hours: wholeIn(tl.placement_wait_hours, R.placement_wait_hours) ?? D.time_limits.placement_wait_hours,
    },
    second_chance: {
      delays_minutes: delaysOf(sc.delays_minutes) ?? [...D.second_chance.delays_minutes],
      recheck_minutes: wholeIn(sc.recheck_minutes, R.recheck_minutes) ?? D.second_chance.recheck_minutes,
    },
    vendor_prices: Object.fromEntries(VENDOR_PRICE_KEYS.map((k) => [k, priceOf(vp[k])])),
  };
}

/**
 * The settings sheet's save of client_runs checked: anything of the wrong type
 * or out of range is refused with its reason, never quietly replaced. A field
 * the input leaves out keeps its value in `previous` (the row as read before
 * this save), else its default; triggers, steps, time limits, second chances
 * and prices merge key by key. Scheduled runs can't be switched on without
 * the number of runs to start each hour.
 *
 * @param {unknown} input
 * @param {{ previous?: unknown }} [opts]
 * @returns {{ value: ClientRunSettings | null, error: string | null, errors: string[] }}
 */
export function cleanClientRuns(input, { previous = null } = {}) {
  if (!isObject(input)) {
    const errors = ["Lead runs: must be the switch and its settings."];
    return { value: null, error: errors[0], errors };
  }
  const v = /** @type {Record<string, any>} */ (input);
  const before = clientRunsFrom(isObject(previous) ? previous : {});
  const errors = [];
  const R = CLIENT_RUNS_RANGES;

  const enabled = v.enabled === undefined ? before.enabled : v.enabled;
  if (typeof enabled !== "boolean") errors.push("Lead runs must be on or off.");

  /** Switches given as { key: boolean }, merged onto what was stored. */
  const switches = (field, keys, label) => {
    const raw = v[field];
    if (raw === undefined) return { ...before[field] };
    if (!isObject(raw)) {
      errors.push(`Lead runs: ${label} must each be on or off.`);
      return { ...before[field] };
    }
    const out = { ...before[field] };
    for (const [k, x] of Object.entries(raw)) {
      if (!keys.includes(k)) errors.push(`Lead runs: "${String(k).slice(0, 40)}" is not one of the ${label}.`);
      else if (typeof x !== "boolean") errors.push(`Lead runs: ${label} must each be on or off (${k}).`);
      else out[k] = x;
    }
    return out;
  };
  const triggers = switches("triggers", CLIENT_RUN_TRIGGERS, "triggers");
  const steps = switches("steps", SWITCHED_STEPS, "steps");

  let budget_split = before.budget_split;
  if (v.budget_split !== undefined) {
    const s = splitOf(v.budget_split);
    if (!s) errors.push("Lead runs: the budget split must be whole per cents for people, companies and decision makers, adding up to 100.");
    else budget_split = s;
  }

  const pass_unused = v.pass_unused === undefined ? before.pass_unused : v.pass_unused;
  if (typeof pass_unused !== "boolean") errors.push("Lead runs: passing unused credits on must be on or off.");

  /** A whole number in its range, from an object field merged onto what was stored; null allowed when `nullable`. */
  const whole = (obj, prev, k, { nullable = false } = {}) => {
    const raw = obj?.[k] === undefined ? prev[k] : obj[k];
    if (nullable && raw === null) return null;
    const n = wholeIn(raw, R[k]);
    if (n === null) errors.push(`${LABELS[k]} must be a whole number from ${fmt(R[k].min)} to ${fmt(R[k].max)}${nullable ? ", or empty" : ""}.`);
    return n;
  };
  const objectOrNothing = (field) => {
    const raw = v[field];
    if (raw === undefined) return {};
    if (!isObject(raw)) {
      errors.push(`Lead runs: ${field.replace(/_/g, " ")} must be a set of values.`);
      return {};
    }
    return raw;
  };

  const wv = objectOrNothing("waves");
  const waves = { runs_per_hour: whole(wv, before.waves, "runs_per_hour", { nullable: true }) };

  const tl = objectOrNothing("time_limits");
  const time_limits = {
    finishing_days: whole(tl, before.time_limits, "finishing_days"),
    maps_days: whole(tl, before.time_limits, "maps_days"),
    onboarding_campaign_days: whole(tl, before.time_limits, "onboarding_campaign_days"),
    placement_wait_hours: whole(tl, before.time_limits, "placement_wait_hours"),
  };

  const sc = objectOrNothing("second_chance");
  let delays = before.second_chance.delays_minutes;
  if (sc.delays_minutes !== undefined) {
    const d = delaysOf(sc.delays_minutes);
    if (!d) {
      errors.push(
        `Lead runs: the second chances must be at most ${SECOND_CHANCES_MAX} waits in whole minutes from ${fmt(R.delay_minutes.min)} to ${fmt(R.delay_minutes.max)}, each longer than the one before.`
      );
    } else delays = d;
  }
  const second_chance = { delays_minutes: delays, recheck_minutes: whole(sc, before.second_chance, "recheck_minutes") };

  const vp = objectOrNothing("vendor_prices");
  const vendor_prices = { ...before.vendor_prices };
  for (const [k, x] of Object.entries(vp)) {
    if (!VENDOR_PRICE_KEYS.includes(k)) {
      errors.push(`Lead runs: "${String(k).slice(0, 40)}" is not a vendor with a price.`);
    } else if (x === null) {
      vendor_prices[k] = null;
    } else {
      const p = priceOf(x);
      if (p === null) errors.push(`Lead runs: ${k}'s dollars per paid unit must be a number above 0 and at most ${fmt(VENDOR_PRICE_MAX)}, with at most 6 decimals, or empty.`);
      else vendor_prices[k] = p;
    }
  }

  if (triggers.scheduled === true && waves.runs_per_hour === null && !errors.some((e) => e.startsWith(LABELS.runs_per_hour))) {
    errors.push(
      "Lead runs: the 1st and 15th runs can't be switched on without the number of runs to start each hour, so a batch day never starts every client at once."
    );
  }
  if (errors.length) return { value: null, error: errors.join(" "), errors };
  return {
    value: {
      enabled: /** @type {boolean} */ (enabled),
      triggers,
      steps,
      budget_split,
      pass_unused: /** @type {boolean} */ (pass_unused),
      waves,
      time_limits: /** @type {ClientRunSettings["time_limits"]} */ (time_limits),
      second_chance: /** @type {ClientRunSettings["second_chance"]} */ (second_chance),
      vendor_prices,
    },
    error: null,
    errors,
  };
}

/**
 * The client_runs and new_lead_batches settings, read fresh (one query): a
 * missing row reads as its defaults, switched off.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }} db
 * @returns {Promise<{ runs: ClientRunSettings, batches: ReturnType<typeof newLeadBatchesFrom> }>}
 */
export async function readClientRunSettings(db) {
  const { rows } = await db.query(`SELECT key, value FROM enrich_settings WHERE key = ANY($1::text[])`, [[CLIENT_RUNS_SETTING_KEY, NEW_LEAD_SETTING_KEY]]);
  return { runs: clientRunsFrom(rows), batches: newLeadBatchesFrom(rows) };
}

/**
 * Why a trigger can't start a run now, or null: lead runs off, or this
 * trigger off. Plain words for the page and the run's note.
 *
 * @param {ClientRunSettings} runs
 * @param {string} trigger
 * @returns {{ code: "runs_off" | "trigger_off", reason: string } | null}
 */
export function triggerRefusal(runs, trigger) {
  if (!CLIENT_RUN_TRIGGERS.includes(trigger)) throw new Error(`Unknown client run trigger "${trigger}"`);
  if (!runs.enabled) return { code: "runs_off", reason: "Lead runs are off, so nothing was started. An admin can switch them on in the settings." };
  if (!runs.triggers[trigger]) return { code: "trigger_off", reason: TRIGGER_OFF[trigger] };
  return null;
}

/**
 * Is the client on the new-lead batches' client list (A4's fields as they
 * are): every client but those left out, or only the clients listed. Whether
 * it can receive leads at all is the database's rule (fn_client_receive_block),
 * checked where the run starts.
 *
 * @param {ReturnType<typeof newLeadBatchesFrom>} batches
 * @param {string} tag
 * @returns {boolean}
 */
export function onBatchList(batches, tag) {
  const t = newLeadTag(tag);
  if (!t || batches.exclude_tags.includes(t)) return false;
  return batches.clients === "listed" ? batches.tags.includes(t) : true;
}

/**
 * A run's credits split over the budget groups: whole credits, each group its
 * per cent rounded down, the credits left over by the rounding to the group
 * with the largest share (the first of them on a tie). Pure.
 *
 * @param {number} credits  whole credits
 * @param {{ people: number, companies: number, decision_makers: number }} split
 * @returns {{ people: number, companies: number, decision_makers: number }}
 */
export function splitCredits(credits, split) {
  const total = Number.isSafeInteger(credits) && credits > 0 ? credits : 0;
  const out = /** @type {{ people: number, companies: number, decision_makers: number }} */ (
    Object.fromEntries(BUDGET_GROUPS.map((g) => [g, Math.floor((total * split[g]) / 100)]))
  );
  const left = total - BUDGET_GROUPS.reduce((a, g) => a + out[g], 0);
  if (left > 0) {
    const top = BUDGET_GROUPS.reduce((a, g) => (split[g] > split[a] ? g : a), BUDGET_GROUPS[0]);
    out[top] += left;
  }
  return out;
}

/**
 * A live run's money, from A4's fields as they are (newLeadBudget): its
 * credits (the dollars per client at AI Ark's price per credit, rounded down),
 * a whole batch's credits, the lowest AI Ark balance, and the credits split
 * over the paid steps. Refused, with the reason in plain words, while AI Ark's
 * price per credit is not set: a preview needs no money and still works.
 *
 * @param {ReturnType<typeof newLeadBatchesFrom>} batches
 * @param {ClientRunSettings} runs
 * @returns {{ ok: true, usd: number, usdPerCredit: number, credits: number, batchUsd: number, batchCredits: number, minBalance: number,
 *             split: { people: number, companies: number, decision_makers: number }, passUnused: boolean }
 *         | { ok: false, code: "no_price", reason: string }}
 */
export function clientRunBudget(batches, runs) {
  const b = newLeadBudget(batches);
  if (!b || batches.usd_per_credit === null) {
    return {
      ok: false,
      code: "no_price",
      reason:
        "AI Ark's price per credit isn't set (New-lead batches, on the settings sheet), so a live run can't start: its dollar budget is turned into AI Ark credits with it. A preview still works.",
    };
  }
  return {
    ok: true,
    usd: batches.usd_per_client,
    usdPerCredit: batches.usd_per_credit,
    credits: b.clientCredits,
    batchUsd: batches.usd_batch_cap,
    batchCredits: b.batchCredits,
    minBalance: batches.min_balance,
    split: splitCredits(b.clientCredits, runs.budget_split),
    passUnused: runs.pass_unused,
  };
}
