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
// A manager's pull (trigger 'pull', migration 161) is the one button on the
// Clay tab: one click makes one client run on the same engine, with its own
// steps (the company searches, then Clay's run 1, then run 2). It is not a lead
// run: it never reads the master switch (enabled) or A4's money, only its own
// trigger, which reads on unless set false (check issue 3: 156's row has no
// such key), and each stage still obeys the client's own engine switches. Its
// numbers are the pull block: the default size and the sizes offered, the
// split of the one size over its four stages (pullSizes), and how long run 2
// waits for the company rows' first pass.
//
// Ships off (156): enabled false, the lead runs' three triggers and every step
// false, waves not set, vendor prices empty. 161 seeds nothing: the pull
// trigger and the pull block read as their defaults while the row lacks them.
// Plain JavaScript with no database access but readClientRunSettings(): the
// worker, the routes and the tests share it.

import { NEW_LEAD_SETTING_KEY, newLeadBatchesFrom, newLeadBudget, newLeadTag } from "../new-leads/settings.mjs";

/** The enrich_settings key. */
export const CLIENT_RUNS_SETTING_KEY = "client_runs";

/** What starts a lead run: a manager's Run now, a batch day (the 1st and 15th), a client's first day able to receive leads. */
export const LEAD_RUN_TRIGGERS = Object.freeze(["run_now", "scheduled", "onboarding"]);
/** What starts a client run: the lead runs' three, and a manager's pull from the Clay tab (161). */
export const CLIENT_RUN_TRIGGERS = Object.freeze([...LEAD_RUN_TRIGGERS, "pull"]);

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

/**
 * A pull's stages, in the order they run, each with its share of the pull's one size (client_runs.pull.split):
 *   aiark_companies  the AI Ark company search (its companies_aiark step)
 *   clay_companies   Clay's Find Companies (its companies_linkedin step)
 *   run1             Clay's Find People by the client's titles in its places (its people_linkedin step's first pull)
 *   run2             Clay's Find People at the client's qualified companies with no good lead yet (the same step's second pull)
 */
export const PULL_STAGES = Object.freeze(["aiark_companies", "clay_companies", "run1", "run2"]);
/**
 * The Clay stages, in order: they spend Clay search results, one currency, so results one leaves unused pass on to
 * the next. AI Ark's companies are not Clay results: its share never passes on, and takes no rounding left over.
 */
export const PULL_CLAY_STAGES = Object.freeze(["clay_companies", "run1", "run2"]);
/** The most sizes the Pull card offers as presets (the manager may still type any size in range). */
export const PULL_PRESETS_MAX = 8;

const allOff = (keys) => Object.freeze(Object.fromEntries(keys.map((k) => [k, false])));

/**
 * The setting as 156 seeds it, plus what 161's pull reads when the row lacks it: the pull trigger on (a manager's
 * click is what starts a pull, and it ignores the master switch), and the pull block.
 */
export const CLIENT_RUNS_DEFAULTS = Object.freeze({
  enabled: false,
  triggers: Object.freeze({ ...allOff(LEAD_RUN_TRIGGERS), pull: true }),
  steps: allOff(SWITCHED_STEPS),
  budget_split: Object.freeze({ people: 40, companies: 30, decision_makers: 30 }),
  pass_unused: true,
  waves: Object.freeze({ runs_per_hour: null }),
  time_limits: Object.freeze({ finishing_days: 5, maps_days: 3, onboarding_campaign_days: 7, placement_wait_hours: 3 }),
  second_chance: Object.freeze({ delays_minutes: Object.freeze([60, 360]), recheck_minutes: 15 }),
  vendor_prices: Object.freeze(Object.fromEntries(VENDOR_PRICE_KEYS.map((k) => [k, null]))),
  pull: Object.freeze({
    size: 500,
    presets: Object.freeze([100, 250, 500, 1_000, 2_500]),
    split: Object.freeze({ aiark_companies: 20, clay_companies: 20, run1: 30, run2: 30 }),
    first_pass_hours: 6,
  }),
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
  // A pull's one size (Clay results plus AI Ark companies), its default and each preset.
  pull_size: Object.freeze({ min: 1, max: 50_000 }),
  // The most hours run 2 waits, after run 1 ends, for the company rows' first pass.
  first_pass_hours: Object.freeze({ min: 1, max: 48 }),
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
  pull_size: "Pulls: the default size",
  first_pass_hours: "Pulls: the most hours run 2 waits for the companies' first pass",
};
/** Why a trigger that is off started nothing. */
const TRIGGER_OFF = {
  run_now: "Run now is off, so nothing was started. An admin can switch it on in the settings.",
  scheduled: "The 1st and 15th runs are off, so nothing was started. An admin can switch them on in the settings.",
  onboarding: "Onboarding runs are off, so nothing was started. An admin can switch them on in the settings.",
  pull: "Pulls are off, so nothing was started. An admin can switch them on in the pipeline settings (Settings on the Companies tab, under Pulls).",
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
 * A pull's split as stored: a whole per cent for each stage (PULL_STAGES), summing to 100; else null. A share of 0
 * skips its stage.
 *
 * @returns {{ aiark_companies: number, clay_companies: number, run1: number, run2: number } | null}
 */
function pullSplitOf(v) {
  if (!isObject(v)) return null;
  const out = {};
  for (const k of PULL_STAGES) {
    const n = wholeIn(v[k], { min: 0, max: 100 });
    if (n === null) return null;
    out[k] = n;
  }
  return Object.values(out).reduce((a, b) => a + b, 0) === 100 ? /** @type {any} */ (out) : null;
}

/** The sizes the Pull card offers: 1 to PULL_PRESETS_MAX whole sizes in range, each larger than the one before; else null. */
function presetsOf(v) {
  if (!Array.isArray(v) || v.length < 1 || v.length > PULL_PRESETS_MAX) return null;
  for (let i = 0; i < v.length; i++) {
    if (wholeIn(v[i], CLIENT_RUNS_RANGES.pull_size) === null || (i > 0 && v[i] <= v[i - 1])) return null;
  }
  return [...v];
}

/**
 * @typedef {{ aiark_companies: number, clay_companies: number, run1: number, run2: number }} PullSplit
 * @typedef {{ size: number, presets: number[], split: PullSplit, first_pass_hours: number }} PullSettings
 * @typedef {{ enabled: boolean, triggers: Record<string, boolean>, steps: Record<string, boolean>,
 *             budget_split: { people: number, companies: number, decision_makers: number }, pass_unused: boolean,
 *             waves: { runs_per_hour: number | null },
 *             time_limits: { finishing_days: number, maps_days: number, onboarding_campaign_days: number, placement_wait_hours: number },
 *             second_chance: { delays_minutes: number[], recheck_minutes: number },
 *             vendor_prices: Record<string, number | null>, pull: PullSettings }} ClientRunSettings
 */

/**
 * The client_runs setting as stored, read field by field: a field missing, of
 * the wrong type or out of its range takes its default (a switch: off, but the
 * pull trigger, which reads on unless stored false; a split: its default as a
 * whole, since one bad share would break the sum; waves and prices: not set;
 * the pull's sizes offered: the default list as a whole).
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
  const pl = isObject(v.pull) ? v.pull : {};
  return {
    enabled: v.enabled === true,
    // The lead runs' triggers read on only as true. A manager's pull reads on unless stored false (check issue 3):
    // 156's row has no such key, and a sheet save that leaves the triggers out keeps it as it was.
    triggers: { ...flags(v.triggers, LEAD_RUN_TRIGGERS), pull: !(isObject(v.triggers) && v.triggers.pull === false) },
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
    pull: {
      size: wholeIn(pl.size, R.pull_size) ?? D.pull.size,
      presets: presetsOf(pl.presets) ?? [...D.pull.presets],
      split: pullSplitOf(pl.split) ?? { ...D.pull.split },
      first_pass_hours: wholeIn(pl.first_pass_hours, R.first_pass_hours) ?? D.pull.first_pass_hours,
    },
  };
}

/**
 * The settings sheet's save of client_runs checked: anything of the wrong type
 * or out of range is refused with its reason, never quietly replaced. A field
 * the input leaves out keeps its value in `previous` (the row as read before
 * this save), else its default; triggers, steps, time limits, second chances,
 * prices and the pull block merge key by key (a split, and the pull's sizes
 * offered, are each saved whole). Scheduled runs can't be switched on without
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

  /**
   * A whole number in its range (R[k], LABELS[k]), from an object field (`key`, k unless named) merged onto what was
   * stored; null allowed when `nullable`.
   */
  const whole = (obj, prev, k, { nullable = false, key = k } = {}) => {
    const raw = obj?.[key] === undefined ? prev[key] : obj[key];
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

  // A manager's pull (161): its default size, the sizes offered, the split over its stages and run 2's wait.
  const pull = { ...before.pull, presets: [...before.pull.presets], split: { ...before.pull.split } };
  if (v.pull !== undefined) {
    if (!isObject(v.pull)) {
      errors.push("Pulls: must be the default size, the sizes offered, the split and the hours run 2 waits.");
    } else {
      const p = /** @type {Record<string, any>} */ (v.pull);
      pull.size = whole(p, before.pull, "pull_size", { key: "size" }) ?? before.pull.size;
      pull.first_pass_hours = whole(p, before.pull, "first_pass_hours") ?? before.pull.first_pass_hours;
      if (p.presets !== undefined) {
        const ps = presetsOf(p.presets);
        if (!ps) {
          errors.push(
            `Pulls: the sizes offered must be 1 to ${PULL_PRESETS_MAX} whole numbers from ${fmt(R.pull_size.min)} to ${fmt(R.pull_size.max)}, each larger than the one before.`
          );
        } else pull.presets = ps;
      }
      if (p.split !== undefined) {
        const s = pullSplitOf(p.split);
        if (!s) errors.push("Pulls: the split must be whole per cents for AI Ark companies, Clay companies, run 1 and run 2, adding up to 100.");
        else pull.split = s;
      }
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
      pull,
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
 * trigger off. A manager's pull reads only its own trigger, on unless set
 * false, never the lead runs' master switch (check issue 3). Plain words for
 * the page and the run's note.
 *
 * @param {ClientRunSettings} runs
 * @param {string} trigger
 * @returns {{ code: "runs_off" | "trigger_off", reason: string } | null}
 */
export function triggerRefusal(runs, trigger) {
  if (!CLIENT_RUN_TRIGGERS.includes(trigger)) throw new Error(`Unknown client run trigger "${trigger}"`);
  if (trigger === "pull") return runs.triggers?.pull === false ? { code: "trigger_off", reason: TRIGGER_OFF.pull } : null;
  if (!runs.enabled) return { code: "runs_off", reason: "Lead runs are off, so nothing was started. An admin can switch them on in the settings." };
  if (!runs.triggers[trigger]) return { code: "trigger_off", reason: TRIGGER_OFF[trigger] };
  return null;
}

/**
 * A pull's one size over its stages (pure: the Pull card and the engine share
 * it). Each stage gets its per cent of the size, rounded down. What the
 * rounding leaves goes to the Clay stage with the largest share (run 2, then
 * run 1, then Clay's companies on a tie), never to a stage whose share is 0,
 * which is skipped, and never to AI Ark, whose companies are not Clay results
 * (check issue 10). With every Clay share 0, AI Ark's is 100 and nothing is
 * left over. A size that isn't a whole number from 1 to 50,000 splits into
 * nothing; a split that isn't valid reads as the default one.
 *
 * @param {number} size  the pull's one size: Clay results plus AI Ark companies
 * @param {PullSplit} split  whole per cents for each stage, adding up to 100
 * @returns {PullSplit}
 */
export function pullSizes(size, split) {
  const n = wholeIn(size, CLIENT_RUNS_RANGES.pull_size) ?? 0;
  const s = pullSplitOf(split) ?? { ...CLIENT_RUNS_DEFAULTS.pull.split };
  const out = /** @type {PullSplit} */ (Object.fromEntries(PULL_STAGES.map((k) => [k, Math.floor((n * s[k]) / 100)])));
  const left = n - PULL_STAGES.reduce((a, k) => a + out[k], 0);
  if (left > 0) {
    // The last Clay stage with the largest share that isn't 0.
    let top = null;
    for (const k of [...PULL_CLAY_STAGES].reverse()) if (s[k] > 0 && (top === null || s[k] > s[top])) top = k;
    if (top) out[top] += left;
  }
  return out;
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
