// New-lead batches (ask 1, step 3; migration 153): enrich_settings.new_lead_batches,
// read here on its own and never through scripts/lib/enrich/settings.mjs, which
// the push-worker imports and this build leaves as it is. Plain JavaScript with
// no imports: the settings route, the settings sheet and the batch job (step 5,
// not built yet) load it.
//
// What it is for (client decisions 2026-12-10): every 2 weeks, on the 1st and
// the 15th (UTC), every client that can receive leads gets new leads bought
// from AI Ark for up to $100, one person at a time with the database checked
// before each buy, so a lead we already hold is never paid for. AI Ark charges
// credits, so the dollar amounts are turned into credits with AI Ark's price
// of one credit, read off its invoice: the switch can't be turned on without
// it.
//
// Ships off (enabled false, mode preview, no price per credit). Switching it on
// sets first_batch to the next batch day, so switching on in the middle of a
// cycle buys nothing until then. Switching it off clears first_batch.

/** The enrich_settings key. */
export const NEW_LEAD_SETTING_KEY = "new_lead_batches";
/** The batch days when the row names none: the 1st and the 15th (UTC). */
export const NEW_LEAD_DEFAULT_DAYS = Object.freeze([1, 15]);
/** The most batch days a month. */
export const NEW_LEAD_DAYS_MAX = 4;

/** The setting as 153 seeds it. */
export const NEW_LEAD_DEFAULTS = Object.freeze({
  enabled: false,
  mode: "preview",
  clients: "receivers",
  tags: Object.freeze([]),
  exclude_tags: Object.freeze([]),
  usd_per_client: 100,
  usd_per_credit: null,
  usd_batch_cap: 9000,
  min_balance: 10_000,
  days: NEW_LEAD_DEFAULT_DAYS,
  start_hour_utc: 14,
  first_batch: null,
});

/** Each number's range and its decimals (a value out of it reads as its default, and a save refuses it). */
export const NEW_LEAD_RANGES = Object.freeze({
  usd_per_client: Object.freeze({ min: 1, max: 10_000, decimals: 2 }),
  usd_per_credit: Object.freeze({ min: 0.000001, max: 10, decimals: 6 }),
  usd_batch_cap: Object.freeze({ min: 1, max: 1_000_000, decimals: 2 }),
  min_balance: Object.freeze({ min: 0, max: 10_000_000, decimals: 0 }),
  start_hour_utc: Object.freeze({ min: 0, max: 23, decimals: 0 }),
});

/** What a save calls each number, in its error. */
const LABELS = {
  usd_per_client: "New-lead batches: dollars per client per batch",
  usd_per_credit: "New-lead batches: AI Ark's dollars per credit",
  usd_batch_cap: "New-lead batches: most dollars a batch",
  min_balance: "New-lead batches: lowest AI Ark balance (credits)",
  start_hour_utc: "New-lead batches: start hour (UTC)",
};

const TAG_TEXT = /^[A-Z0-9][A-Z0-9_&-]{0,63}$/;
const TAGS_MAX = 2000;
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fmt = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 });

/** A number in its range with at most its decimals (money in cents, a price in millionths of a dollar). */
function numberIn(v, { min, max, decimals }) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return null;
  const scaled = v * 10 ** decimals;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6 ? v : null;
}

/** A day YYYY-MM-DD that exists. */
function isDay(v) {
  if (typeof v !== "string" || !DATE_TEXT.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** A client tag as client_tags holds it: trimmed, upper case. */
export function newLeadTag(tag) {
  return String(tag ?? "").trim().toUpperCase();
}

/** A client list as stored: tags trimmed, upper case, once each, at most 64 characters, never "*". */
function tagsOf(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const t of v) {
    if (typeof t !== "string") continue;
    const tag = newLeadTag(t);
    if (!tag || tag === "*" || tag.length > 64 || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= TAGS_MAX) break;
  }
  return out;
}

/** The batch days as stored: whole days 1 to 28 (every month has them), once each, in order, 1 to 4 of them; else null. */
function daysOf(v) {
  if (!Array.isArray(v)) return null;
  if (!v.every((x) => Number.isInteger(x) && x >= 1 && x <= 28)) return null;
  const days = [...new Set(v)].sort((a, b) => a - b);
  return days.length >= 1 && days.length <= NEW_LEAD_DAYS_MAX ? days : null;
}

/**
 * @typedef {{ enabled: boolean, mode: "preview" | "live", clients: "receivers" | "listed", tags: string[],
 *             exclude_tags: string[], usd_per_client: number, usd_per_credit: number | null, usd_batch_cap: number,
 *             min_balance: number, days: number[], start_hour_utc: number, first_batch: string | null }} NewLeadBatches
 */

/**
 * The new_lead_batches setting as stored, read field by field: a field missing,
 * of the wrong type or out of its range takes its default (the price per credit:
 * none); tags are trimmed, upper case and once each.
 *
 * @param {Array<{ key: string, value: unknown }> | unknown} rows  enrich_settings rows (or the value itself)
 * @returns {NewLeadBatches}
 */
export function newLeadBatchesFrom(rows) {
  const raw = Array.isArray(rows) ? rows.find((r) => r && r.key === NEW_LEAD_SETTING_KEY)?.value : rows;
  const v = isObject(raw) ? /** @type {Record<string, unknown>} */ (raw) : {};
  const D = NEW_LEAD_DEFAULTS;
  const R = NEW_LEAD_RANGES;
  return {
    enabled: v.enabled === true,
    mode: v.mode === "live" ? "live" : "preview",
    clients: v.clients === "listed" ? "listed" : "receivers",
    tags: tagsOf(v.tags),
    exclude_tags: tagsOf(v.exclude_tags),
    usd_per_client: numberIn(v.usd_per_client, R.usd_per_client) ?? D.usd_per_client,
    usd_per_credit: numberIn(v.usd_per_credit, R.usd_per_credit),
    usd_batch_cap: numberIn(v.usd_batch_cap, R.usd_batch_cap) ?? D.usd_batch_cap,
    min_balance: numberIn(v.min_balance, R.min_balance) ?? D.min_balance,
    days: daysOf(v.days) ?? [...D.days],
    start_hour_utc: numberIn(v.start_hour_utc, R.start_hour_utc) ?? D.start_hour_utc,
    first_batch: isDay(v.first_batch) ? /** @type {string} */ (v.first_batch) : null,
  };
}

/**
 * The credits a dollar amount buys at a price per credit, rounded down, worked
 * out exactly (whole millionths of a dollar, BigInt), so $100 at $0.03 is 3,333
 * and never 3,332 from a float. Null without a usable amount or price. Pure.
 *
 * @param {unknown} usd
 * @param {unknown} usdPerCredit
 * @returns {number | null}
 */
export function creditsFor(usd, usdPerCredit) {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  if (typeof usdPerCredit !== "number" || !Number.isFinite(usdPerCredit) || usdPerCredit <= 0) return null;
  const a = Math.round(usd * 1e6);
  const b = Math.round(usdPerCredit * 1e6);
  if (b <= 0 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  return Number(BigInt(a) / BigInt(b));
}

/**
 * What the dollars come to in credits: per client, for the whole batch, and how
 * many clients a batch's cap pays for in full. Null while no price per credit
 * is set (then nothing may be bought). Pure.
 *
 * @param {Partial<NewLeadBatches> | null | undefined} s  as newLeadBatchesFrom gives it
 * @returns {{ clientCredits: number, batchCredits: number, clientsPaidInFull: number } | null}
 */
export function newLeadBudget(s) {
  const clientCredits = creditsFor(s?.usd_per_client, s?.usd_per_credit);
  const batchCredits = creditsFor(s?.usd_batch_cap, s?.usd_per_credit);
  if (clientCredits === null || batchCredits === null || typeof s?.usd_per_client !== "number" || typeof s?.usd_batch_cap !== "number") return null;
  const cents = (x) => BigInt(Math.round(x * 100));
  const clientsPaidInFull = s.usd_per_client > 0 ? Number(cents(s.usd_batch_cap) / cents(s.usd_per_client)) : 0;
  return { clientCredits, batchCredits, clientsPaidInFull };
}

/**
 * The next batch day: the first of the batch days (UTC) whose start hour is
 * still to come after `now`, as YYYY-MM-DD. A batch that started at or before
 * `now` is not "next", so switching on at 14:30 UTC on the 15th points at the
 * next 1st. Pure.
 *
 * @param {Date | string | number} now
 * @param {number[]} [days]
 * @param {number} [hour]  0 to 23 (UTC)
 * @returns {string}
 */
export function nextBatchDay(now, days = NEW_LEAD_DEFAULT_DAYS, hour = NEW_LEAD_DEFAULTS.start_hour_utc) {
  const t = new Date(now).getTime();
  if (Number.isNaN(t)) throw new Error("nextBatchDay: not a date");
  const list = daysOf(days) ?? [...NEW_LEAD_DEFAULT_DAYS];
  const h = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : NEW_LEAD_DEFAULTS.start_hour_utc;
  const d = new Date(t);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  for (let i = 0; i < 2; i++) {
    for (const day of list) {
      const at = Date.UTC(y, m, day, h);
      if (at > t) return new Date(at).toISOString().slice(0, 10);
    }
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }
  // Unreachable: every list has a day in the next month.
  throw new Error("nextBatchDay: no batch day found");
}

/**
 * The settings sheet's save of new_lead_batches checked: anything out of range
 * or of the wrong type is refused with its reason, never quietly replaced. A
 * field the input leaves out keeps its value in `previous` (the row as read
 * before this save), else its default. first_batch is never taken from the
 * input: switching on sets it to the next batch day after `now`, switching off
 * clears it, and any other save keeps it. Switching on needs a price per credit.
 *
 * @param {unknown} input
 * @param {{ previous?: Partial<NewLeadBatches> | null, now?: Date | string | number }} [opts]
 * @returns {{ value: NewLeadBatches | null, error: string | null, errors: string[] }}
 */
export function cleanNewLeadBatches(input, { previous = null, now = new Date() } = {}) {
  if (!isObject(input)) {
    const errors = ["New-lead batches: must be the switch and its settings."];
    return { value: null, error: errors[0], errors };
  }
  const v = /** @type {Record<string, unknown>} */ (input);
  const before = newLeadBatchesFrom(isObject(previous) ? previous : {});
  const pick = (k) => (v[k] === undefined ? before[k] : v[k]);
  const errors = [];

  const enabled = pick("enabled");
  if (typeof enabled !== "boolean") errors.push("New-lead batches must be on or off.");
  const mode = pick("mode");
  if (mode !== "preview" && mode !== "live") errors.push("New-lead batches' mode must be preview or live.");
  const clients = pick("clients");
  if (clients !== "receivers" && clients !== "listed") {
    errors.push("New-lead batches' clients must be every client that can receive leads, or only the clients listed.");
  }

  /** @type {Record<string, string[]>} */
  const lists = {};
  for (const [k, label] of /** @type {const} */ ([["tags", "the client list"], ["exclude_tags", "the clients left out"]])) {
    const raw = pick(k);
    const out = [];
    if (!Array.isArray(raw)) {
      errors.push(`New-lead batches: ${label} must be a list of tags.`);
    } else {
      const bad = [];
      for (const x of raw) {
        const t = typeof x === "string" ? newLeadTag(x) : "";
        if (!t) continue;
        if (!TAG_TEXT.test(t)) bad.push(String(x).slice(0, 40));
        else if (!out.includes(t)) out.push(t);
      }
      if (bad.length) errors.push(`New-lead batches: ${bad.slice(0, 5).join(", ")} ${bad.length === 1 ? "is not a client tag" : "are not client tags"}.`);
      if (out.length > TAGS_MAX) errors.push(`New-lead batches: at most ${fmt(TAGS_MAX)} clients in ${label}.`);
    }
    lists[k] = out;
  }

  /** @type {Record<string, number | null>} */
  const nums = {};
  for (const k of /** @type {Array<keyof typeof NEW_LEAD_RANGES>} */ (["usd_per_client", "usd_per_credit", "usd_batch_cap", "min_balance", "start_hour_utc"])) {
    const r = NEW_LEAD_RANGES[k];
    const raw = pick(k);
    // The price per credit may be left unset (null); every other number is needed.
    if (k === "usd_per_credit" && raw === null) {
      nums[k] = null;
      continue;
    }
    const n = numberIn(raw, r);
    if (n === null) {
      const what = r.decimals === 0 ? "a whole number" : `a number with at most ${r.decimals} decimals`;
      errors.push(`${LABELS[k]} must be ${what} from ${fmt(r.min)} to ${fmt(r.max)}${k === "usd_per_credit" ? ", or empty" : ""}.`);
      nums[k] = null;
    } else {
      nums[k] = n;
    }
  }

  const rawDays = pick("days");
  const days = daysOf(rawDays);
  if (!days) errors.push(`New-lead batches: the batch days must be 1 to ${NEW_LEAD_DAYS_MAX} whole days of the month from 1 to 28 (every month has them).`);

  if (enabled === true && nums.usd_per_credit === null && !errors.some((e) => e.startsWith(LABELS.usd_per_credit))) {
    errors.push(
      "New-lead batches can't be switched on without AI Ark's dollars per credit (from its invoice): the dollar budget is turned into AI Ark credits with it."
    );
  }
  if (errors.length) return { value: null, error: errors.join(" "), errors };

  const hour = /** @type {number} */ (nums.start_hour_utc);
  const first_batch = enabled !== true ? null : before.enabled ? before.first_batch ?? nextBatchDay(now, days, hour) : nextBatchDay(now, days, hour);
  return {
    value: {
      enabled: /** @type {boolean} */ (enabled),
      mode: /** @type {"preview" | "live"} */ (mode),
      clients: /** @type {"receivers" | "listed"} */ (clients),
      tags: lists.tags,
      exclude_tags: lists.exclude_tags,
      usd_per_client: /** @type {number} */ (nums.usd_per_client),
      usd_per_credit: nums.usd_per_credit,
      usd_batch_cap: /** @type {number} */ (nums.usd_batch_cap),
      min_balance: /** @type {number} */ (nums.min_balance),
      days: /** @type {number[]} */ (days),
      start_hour_utc: hour,
      first_batch,
    },
    error: null,
    errors,
  };
}
