// Client runs: why the client's own switch keeps a step from starting, in the
// words a step's reason keeps. The lead-run engine (advance.mjs) and a
// manager's pull (pull.mjs, trigger 'pull') read the same switches, so a stage
// a pull skips says exactly what a lead run's step says. Moved here from
// advance.mjs unchanged, so pull.mjs needs no import of the engine.
//
// Plain JavaScript with no database access: the worker, the routes and the
// tests share it.

import { claySwitchRefusal } from "../clay/refusals.mjs";
import { normTag } from "../enrich/settings.mjs";
import { CLAY_STEPS } from "./settings.mjs";

/**
 * Why the client's own switch keeps a step from starting, in plain words, or null.
 *
 * @param {any} s  settingsFrom()'s value (scripts/lib/enrich/settings.mjs)
 * @param {string} step  a client_run_steps.step
 * @param {string} tag
 * @returns {string | null}
 */
export function switchedOff(s, step, tag) {
  const t = normTag(tag);
  switch (step) {
    case "companies_aiark":
    case "companies_maps":
      if (!s.company_pipeline.enabled) return "Skipped: company pulls are switched off.";
      if (!s.flagOn("company_pipeline", t)) return `Skipped: ${t} is not on the company pulls' client list.`;
      return null;
    case "companies_linkedin":
    case "people_linkedin": {
      // The Clay searches' switches, word for word as the Clay tab's Start answers them (refusals.mjs): company pulls (and
      // people runs for people), then the Clay searches and the client on their list.
      const r = claySwitchRefusal(s, t, /** @type {"companies" | "people"} */ (CLAY_STEPS[/** @type {keyof typeof CLAY_STEPS} */ (step)]), "started");
      return r ? `Skipped: ${r.error}` : null;
    }
    case "decision_makers":
      if (!s.people_pipeline.enabled) return "Skipped: people runs are switched off.";
      if (!s.flagOn("people_pipeline", t)) return `Skipped: ${t} is not on the people runs' client list.`;
      return null;
    case "push":
      return s.flagOn("promotion_push", t)
        ? null
        : `Skipped: the push into campaigns is off for ${t} (Promotion and "Push into campaigns" on the Companies tab's settings), so the AI Ark people search's leads stay in the database.`;
    default:
      return null;
  }
}
