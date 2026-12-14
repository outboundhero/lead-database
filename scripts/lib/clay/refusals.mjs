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
//
// Plain JavaScript: the routes, the worker and the tests share it.

import { normTag } from "../enrich/settings.mjs";
import { pauseText, RESERVE_PCT, startRoom } from "./quota.mjs";

/** The enrich-worker's capability for Clay searches (its heartbeat lists it once the Clay loop is in, phase 2). */
export const CLAY_SEARCH_CAPABILITY = "clay_search";

/**
 * Why a Clay search of this kind can't run for the client now, or null.
 *
 * @param {{ company_pipeline: { enabled: boolean }, people_pipeline: { enabled: boolean }, clay_search?: { enabled: boolean },
 *           flagOn: (name: string, tag: string) => boolean }} s  settingsFrom()'s value
 * @param {string} tag
 * @param {"companies" | "people"} kind
 * @param {"started" | "counted"} [what]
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
 * Why Clay itself keeps a search from starting, or null: checked in this
 * order, each from what the caller read (the worker's heartbeat, clay_quota).
 *
 * @param {{ workerKey: boolean, workerCapable: boolean, pause?: { paused: boolean } | null,
 *           quota?: { limit: number, remaining: number, resetsAt?: string | null } | null, size: number, pct?: number }} p
 *   workerKey: the worker's heartbeat says CLAY_API_KEY is set (info.clay.key); workerCapable: it lists clay_search
 * @returns {{ code: "worker_clay" | "clay_key" | "clay_paused" | "clay_quota", error: string, largest?: number | null } | null}
 */
export function clayStateRefusal({ workerKey, workerCapable, pause = null, quota = null, size, pct = RESERVE_PCT }) {
  if (!workerCapable) {
    return { code: "worker_clay", error: "The worker that is running can't do Clay searches yet, so nothing was started. Deploy the latest worker first." };
  }
  if (!workerKey) {
    return {
      code: "clay_key",
      error: "The Clay key is not set on the worker (CLAY_API_KEY on the enrich-worker), so nothing was started. The owner sets it in Railway.",
    };
  }
  if (pause?.paused) return { code: "clay_paused", error: `${pauseText(pause)} Nothing was started.` };
  const room = startRoom({ size, quota, pct });
  if (!room.ok) return { code: "clay_quota", error: `${room.reason} Nothing was started.`, largest: room.largest };
  return null;
}
