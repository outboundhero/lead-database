// Why a Clay search ("Find Companies from LinkedIn (Clay)", "Find People from
// LinkedIn (Clay)") can't start for a client, in the words the routes answer
// (409) and the lead runs' Clay steps keep: written once here, so the Clay
// tab's routes, the worker and the lead runs never disagree. Modelled on
// ../aiark/linkedin-refusals.mjs.
//
// Two kinds of reason:
//   the switches (claySwitchRefusal): the pipeline a kind needs (company pulls
//     for companies; people runs and company pulls for people, since each
//     person's company row is worked by the company pipeline), then the Clay
//     searches switch (enrich_settings.clay_search, migration 158, shipped
//     off) and its client list. In a lead run these mean the step is skipped.
//   Clay itself (clayStateRefusal): no key on the worker, a worker that can't
//     run Clay searches, Clay paused after a 402, and the reserve of the
//     period's results. In a lead run the first two need our team, the last
//     two make the step wait.
//   Run 2, "Find People from LinkedIn (Clay): at its companies", started from
//     the Clay tab's Find People sheet (start.mjs, who "companies"): a worker
//     whose heartbeat doesn't list clay_at_companies (atCompaniesWorkerRefusal),
//     and no company to ask about, or none counted in time
//     (atCompaniesNoneRefusal, whose reasons the Find People sheet also lists
//     beside the companies that qualify: atCompaniesLeftOut). The switches,
//     the pause and the reserve are run 1's, above.
//   A Clay count (C10 step 3, start.mjs startClayCount; Keep counting and
//     Continue too): a worker whose heartbeat doesn't list clay_count
//     (countWorkerRefusal), and the disk line (countDiskRefusal: the database
//     and its WAL at or over clay_search.count.disk_line_gib). The switches,
//     the pause and the reserve are a pull's, in a count's words (the
//     reserve checked at the count's check-in), and since C10 step 4 the
//     counts' own switch and client list on top (countSwitchRefusal:
//     clay_search.count.enabled and .tags, off with no client until an admin
//     switches counts on).
//   A Clay add (C10 step 5, start.mjs startClayAdd: Add from the count): a
//     worker whose heartbeat doesn't list clay_add (addWorkerRefusal), and the
//     disk line in an add's words (addDiskRefusal). The switches are a
//     count's (a pull's and the counts' own); Clay's pause and reserve don't
//     apply, since an add asks Clay nothing.
//
// Plain JavaScript: the routes, the worker and the tests share it.

import { normTag } from "../enrich/settings.mjs";
import { diskGibOf } from "./add.mjs";
import { pauseText, RESERVE_PCT, startRoom } from "./quota.mjs";

/** The enrich-worker's capability for Clay searches (its heartbeat lists it once the Clay loop is in, phase 2). */
export const CLAY_SEARCH_CAPABILITY = "clay_search";

/**
 * The enrich-worker's capability for run 2 ("Find People from LinkedIn (Clay): at its companies", 161): its heartbeat
 * lists it once its Clay loop works a run-2 pull's roles one after another. A run-2 pull is refused until then, so no
 * older worker ever reads one.
 */
export const CLAY_AT_COMPANIES_CAPABILITY = "clay_at_companies";

/**
 * The enrich-worker's capability for Clay counts (C10 step 3, 166's clay_runs purpose 'count'): its heartbeat lists it
 * once its Clay loop counts (every match read into our own list, no row written), stops at a count's check-in, and
 * works a count or a pull put back in the queue (Continue, Keep counting). A count's Start, Keep counting and Continue
 * are refused until then (start.mjs), so no older worker ever reads a count.
 */
export const CLAY_COUNT_CAPABILITY = "clay_count";

/**
 * The enrich-worker's capability for Clay adds (C10 step 5, 166's clay_runs purpose 'add'): its heartbeat lists it once
 * its Clay loop claims an add and writes a count's records as rows (no Clay call), paced by the rows its tables still
 * have to work and paused at the disk line. An Add is refused until then (start.mjs startClayAdd), so no older worker
 * ever reads an add (step 3's never claims one).
 */
export const CLAY_ADD_CAPABILITY = "clay_add";

const fmt = (/** @type {number} */ n) => Number(n).toLocaleString("en-US");

/**
 * Why a Clay search of this kind can't run for the client now, or null.
 *
 * @param {{ company_pipeline: { enabled: boolean }, people_pipeline: { enabled: boolean }, clay_search?: { enabled: boolean },
 *           flagOn: (name: string, tag: string) => boolean }} s  settingsFrom()'s value
 * @param {string} tag
 * @param {"companies" | "people"} kind
 * @param {"started" | "counted" | "continued"} [what]  the words' "nothing was ..." (a count's Start: counted; Continue: continued)
 * @returns {{ code: "pulls_off" | "not_listed" | "people_off" | "people_not_listed" | "clay_off" | "clay_not_listed", error: string } | null}
 */
export function claySwitchRefusal(s, tag, kind, what = "started") {
  const t = normTag(tag);
  if (kind === "people") {
    if (!s.people_pipeline.enabled) return { code: "people_off", error: `People runs are off, so nothing was ${what}. An admin can switch them on in the settings.` };
    if (!s.flagOn("people_pipeline", t)) {
      return { code: "people_not_listed", error: `${t} is not on the people runs' client list, so nothing was ${what}. An admin can add it in the settings.` };
    }
  }
  if (!s.company_pipeline.enabled) {
    return {
      code: "pulls_off",
      error: kind === "people"
        ? `Company pulls are off, so nothing was ${what}: each person's company is worked by the company pipeline. An admin can switch them on in the settings.`
        : `Company pulls are off, so nothing was ${what}. An admin can switch them on in the settings.`,
    };
  }
  if (!s.flagOn("company_pipeline", t)) {
    return { code: "not_listed", error: `${t} is not on the company pipeline's client list, so nothing was ${what}. An admin adds it in the settings.` };
  }
  if (!s.clay_search?.enabled) return { code: "clay_off", error: `Clay searches are off, so nothing was ${what}. An admin can switch them on in the settings.` };
  if (!s.flagOn("clay_search", t)) {
    return { code: "clay_not_listed", error: `${t} is not on the Clay searches' client list, so nothing was ${what}. An admin adds it in the settings.` };
  }
  return null;
}

/**
 * Why the counts' own switch keeps a Clay count from starting, keeping counting or being continued for the client, or
 * null (C10 step 4): clay_search.count.enabled, then the client on clay_search.count.tags. Checked after
 * claySwitchRefusal, so a client the Clay searches don't cover is named as such first. Shipped off with no client: the
 * count route's push starts nothing until an admin switches counts on for a client.
 *
 * @param {{ clay_search?: { count?: { enabled?: boolean, tags?: string[] } } }} s  settingsFrom()'s value
 * @param {string} tag
 * @param {"counted" | "continued"} [what]
 * @returns {{ code: "count_off" | "count_not_listed", error: string } | null}
 */
export function countSwitchRefusal(s, tag, what = "counted") {
  const t = normTag(tag);
  const c = s.clay_search?.count;
  if (c?.enabled !== true) return { code: "count_off", error: `Clay counts are off, so nothing was ${what}. An admin can switch them on in the settings.` };
  if (!Array.isArray(c.tags) || !c.tags.includes(t)) {
    return { code: "count_not_listed", error: `${t} is not on the Clay counts' client list, so nothing was ${what}. An admin adds it in the settings.` };
  }
  return null;
}

/**
 * Why Clay itself keeps a search from starting, or null: checked in this
 * order, each from what the caller read (the worker's heartbeat, clay_quota).
 * A count (C10 step 3, `noun` "count") is checked at its check-in (`size`), and
 * its words say nothing was counted.
 *
 * @param {{ workerKey: boolean, workerCapable: boolean, pause?: { paused: boolean } | null,
 *           quota?: { limit: number, remaining: number, resetsAt?: string | null } | null, size: number, pct?: number,
 *           noun?: "pull" | "count", what?: string | null }} p
 *   workerKey: the worker's heartbeat says CLAY_API_KEY is set (info.clay.key); workerCapable: it lists clay_search;
 *   what: the words' "nothing was ..." (null: started, or counted for a count)
 * @returns {{ code: "worker_clay" | "clay_key" | "clay_paused" | "clay_quota", error: string, largest?: number | null } | null}
 */
export function clayStateRefusal({ workerKey, workerCapable, pause = null, quota = null, size, pct = RESERVE_PCT, noun = "pull", what: said = null }) {
  const what = said ?? (noun === "count" ? "counted" : "started");
  if (!workerCapable) {
    return { code: "worker_clay", error: `The worker that is running can't do Clay searches yet, so nothing was ${what}. Deploy the latest worker first.` };
  }
  if (!workerKey) {
    return {
      code: "clay_key",
      error: `The Clay key is not set on the worker (CLAY_API_KEY on the enrich-worker), so nothing was ${what}. The owner sets it in Railway.`,
    };
  }
  if (pause?.paused) return { code: "clay_paused", error: `${pauseText(pause)} Nothing was ${what}.` };
  const room = startRoom({ size, quota, pct, noun });
  if (!room.ok) return { code: "clay_quota", error: `${room.reason} Nothing was ${what}.`, largest: room.largest };
  return null;
}

/**
 * Why the worker can't run a Clay count (C10 step 3), or Keep counting or Continue a count or a pull, or null: its
 * heartbeat must list clay_count. Checked after the worker's other checks (start.mjs modeRefusal), so a worker that is
 * off, or can't do Clay searches at all, is named as such first.
 *
 * @param {boolean} capable  the heartbeat lists CLAY_COUNT_CAPABILITY (start.mjs clayWorkerView's count)
 * @param {"counted" | "continued"} [what]
 * @returns {{ code: "worker_count", error: string } | null}
 */
export function countWorkerRefusal(capable, what = "counted") {
  if (capable === true) return null;
  return {
    code: "worker_count",
    error: `The worker that is running can't ${what === "continued" ? "go on with a Clay count or pull it stopped" : "count Clay matches"} yet, so nothing was ${what}. Deploy the latest worker first.`,
  };
}

/** A GiB, in bytes. */
const GIB = 1024 ** 3;

/**
 * Why a Clay count can't start (or go on) for the disk, or null (C10 step 3): the database's size and its WAL, as the
 * disk watcher reads them, at or over clay_search.count.disk_line_gib. A count keeps about 1.5 KB of each match in our
 * own list (clay_records and clay_client_records), so a big one needs room. When the size could not be read the count
 * is refused too (never counted blind); when only the WAL could not be read, the database's own size is checked.
 *
 * @param {{ bytes: number | null, walBytes?: number | null } | null} size  start.mjs databaseSize's
 * @param {number} lineGib  clay_search.count.disk_line_gib
 * @param {"counted" | "continued"} [what]
 * @returns {{ code: "disk_line" | "disk_unknown", error: string } | null}
 */
export function countDiskRefusal(size, lineGib, what = "counted") {
  const bytes = typeof size?.bytes === "number" && Number.isFinite(size.bytes) && size.bytes >= 0 ? size.bytes : null;
  if (bytes === null) {
    return { code: "disk_unknown", error: `The database's size could not be read, so nothing was ${what}: a count is never started blind to the disk. Try again in a minute.` };
  }
  const wal = typeof size?.walBytes === "number" && Number.isFinite(size.walBytes) && size.walBytes >= 0 ? size.walBytes : 0;
  const total = (bytes + wal) / GIB;
  if (total < lineGib) return null;
  return {
    code: "disk_line",
    error: `Not ${what}: the database is nearly full (${total.toFixed(1)} GiB with its WAL, at or over the ${fmt(lineGib)} GiB line). A count keeps about 1.5 KB for each match (about 0.3 GB for 200,000), so counting waits until room is made.`,
  };
}

/**
 * Why the worker can't run a Clay add (C10 step 5), or null: its heartbeat must list clay_add. Checked after the
 * worker's other checks (start.mjs addModeRefusal), so a worker that is off, or can't do Clay searches at all, is named
 * as such first.
 *
 * @param {boolean} capable  the heartbeat lists CLAY_ADD_CAPABILITY (start.mjs clayWorkerView's add)
 * @returns {{ code: "worker_add", error: string } | null}
 */
export function addWorkerRefusal(capable) {
  if (capable === true) return null;
  return {
    code: "worker_add",
    error: "The worker that is running can't add counted Clay records yet, so nothing was added. Deploy the latest worker first.",
  };
}

/**
 * Why a Clay add can't start for the disk, or null (C10 step 5): the database's size and its WAL, as a count's Start
 * reads them, at or over clay_search.count.disk_line_gib. Every record added becomes a row with its cells, then its
 * enrichment (about 75 kB a company, 67 kB a person, from one client's rows), so an add never starts past the line,
 * nor when the size could not be read (never blind); the worker pauses an add going at the same line (add.mjs
 * addDiskWait).
 *
 * @param {{ bytes: number | null, walBytes?: number | null } | null} size  start.mjs databaseSize's
 * @param {number} lineGib  clay_search.count.disk_line_gib
 * @returns {{ code: "disk_line" | "disk_unknown", error: string } | null}
 */
export function addDiskRefusal(size, lineGib) {
  const gib = diskGibOf(size);
  if (gib === null) {
    return { code: "disk_unknown", error: "The database's size could not be read, so nothing was added: adding never starts blind to the disk. Try again in a minute." };
  }
  if (gib < lineGib) return null;
  return {
    code: "disk_line",
    error: `Not added: the database is nearly full (${gib.toFixed(1)} GiB with its WAL, at or over the ${fmt(lineGib)} GiB line). Each record added becomes a row and then its enrichment, so adding waits until room is made.`,
  };
}

/**
 * Why the worker can't run a run-2 pull ("Find People from LinkedIn (Clay): at its companies"), or null: its heartbeat
 * must list clay_at_companies. Checked after the worker's other checks (start.mjs modeRefusal), so a worker that is
 * off, or can't do Clay searches at all, is named as such first.
 *
 * @param {boolean} capable  the heartbeat lists CLAY_AT_COMPANIES_CAPABILITY (start.mjs clayWorkerView's atCompanies)
 * @returns {{ code: "worker_at_companies", error: string } | null}
 */
export function atCompaniesWorkerRefusal(capable) {
  if (capable === true) return null;
  return {
    code: "worker_at_companies",
    error: "The worker that is running can't look for people at a client's own companies yet (Find People from LinkedIn (Clay): at its companies), so nothing was started. Deploy the latest worker first.",
  };
}

/**
 * Why run 2 has no company to ask Clay about, in plain words: none of the client's companies passes its rules with its
 * office inside its area, or every one that does is left out, each reason with how many (companies.mjs
 * atCompaniesCounts, in its order); or, when the companies could not be counted within the read's own time limit,
 * that (never read as "none").
 *
 * @param {string} tag
 * @param {import("./companies.mjs").AtCompaniesCounts | null} counts
 * @param {{ recheckDays?: number }} [opts]  recheckDays: clay_search.at_companies.recheck_days, named in the words
 * @returns {{ code: "no_companies" | "not_counted", error: string }}
 */
export function atCompaniesNoneRefusal(tag, counts, { recheckDays = 90 } = {}) {
  const t = normTag(tag);
  if (!counts) {
    return {
      code: "not_counted",
      error: `${t}'s companies could not be counted in time, so nothing was started. Try again in a minute.`,
    };
  }
  if (!counts.passing) {
    return {
      code: "no_companies",
      error: `There is no company to ask Clay about, so nothing was started: none of ${t}'s companies passes its rules with its office inside its area yet.`,
    };
  }
  const why = atCompaniesLeftOut(counts, { recheckDays }).map((r) => r.words);
  const of = counts.passing === 1 ? `the one company of ${t}'s that passes its rules` : `${t}'s ${fmt(counts.passing)} companies that pass its rules`;
  return {
    code: "no_companies",
    error: `There is no company to ask Clay about, so nothing was started: of ${of}, ${why.length ? why.join(", ") : "none is ready"}.`,
  };
}

/**
 * Why a client's companies that pass its rules are left out of run 2, in companies.mjs's order (AT_COMPANIES_REASONS),
 * each reason that leaves any out with how many and its words ("638 have no website domain"): the words a refusal for
 * no company joins (atCompaniesNoneRefusal) and the Find People sheet lists, the largest first, beside the companies
 * that qualify now (src/lib/clay/server.ts).
 *
 * @param {import("./companies.mjs").AtCompaniesCounts} counts
 * @param {{ recheckDays?: number }} [opts]  recheckDays: clay_search.at_companies.recheck_days, named in the words
 * @returns {Array<{ reason: string, count: number, words: string }>}
 */
export function atCompaniesLeftOut(counts, { recheckDays = 90 } = {}) {
  /** @type {Array<[string, number, string, string]>} the reason, how many, the words for one, the words for more */
  const reasons = [
    ["firstPass", counts.firstPass, "is still in its first pass", "are still in their first pass"],
    ["noDomain", counts.noDomain, "has no website domain", "have no website domain"],
    ["goodLead", counts.goodLead, "already has a good person lead", "already have a good person lead"],
    ["inWork", counts.inWork, "has someone still being worked", "have someone still being worked"],
    ["overlap", counts.overlap, "is in another run", "are in another run"],
    ["recent", counts.recent, `was asked in the last ${fmt(recheckDays)} days, or has had every role asked`, `were asked in the last ${fmt(recheckDays)} days, or have had every role asked`],
    ["blocked", counts.blocked, "has a web address Clay can't be asked about, or one of the client's excluded keywords", "have a web address Clay can't be asked about, or one of the client's excluded keywords"],
    ["shared", counts.shared, "shares its domain with another of the client's companies", "share their domain with another of the client's companies"],
  ];
  return reasons
    .filter(([, n]) => Number(n) > 0)
    .map(([reason, n, one, more]) => ({ reason, count: Number(n), words: `${fmt(n)} ${Number(n) === 1 ? one : more}` }));
}
