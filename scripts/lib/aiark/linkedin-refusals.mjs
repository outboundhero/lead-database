// Why a LinkedIn (AI Ark data) search can't be counted, pulled or run, in the
// words the routes answer (409): written once here, so the Companies tab's
// routes (through src/lib/linkedin/server.ts) and the company pull's start
// (start-company-pull.mjs, shared with the enrichment worker) never disagree.
//
// Plain JavaScript: the routes, the worker and the tests share it.

import { normTag } from "../enrich/settings.mjs";

/**
 * Why a LinkedIn search of this kind can't run for the client now: the
 * pipeline the source needs (company pulls for a company search, people runs
 * for a people search), then the LinkedIn switch and its client list. Null
 * when nothing stops it here.
 *
 * @param {{ company_pipeline: { enabled: boolean }, people_pipeline: { enabled: boolean }, linkedin_sources?: { enabled: boolean },
 *           flagOn: (name: string, tag: string) => boolean }} s  settingsFrom()'s value
 * @param {string} tag
 * @param {"companies" | "people"} kind
 * @param {"counted" | "started"} what
 * @returns {{ code: "pulls_off" | "not_listed" | "people_off" | "people_not_listed" | "linkedin_off" | "linkedin_not_listed", error: string } | null}
 */
export function linkedinSwitchRefusal(s, tag, kind, what) {
  const t = normTag(tag);
  if (kind === "companies") {
    if (!s.company_pipeline.enabled) return { code: "pulls_off", error: `Company pulls are off, so nothing was ${what}. An admin can switch them on in the settings.` };
    if (!s.flagOn("company_pipeline", t)) {
      return { code: "not_listed", error: `${t} is not on the company pipeline's client list, so nothing was ${what}. An admin adds it in the settings.` };
    }
  } else {
    if (!s.people_pipeline.enabled) return { code: "people_off", error: `People runs are off, so nothing was ${what}. An admin can switch them on in the settings.` };
    if (!s.flagOn("people_pipeline", t)) {
      return { code: "people_not_listed", error: `${t} is not on the people runs' client list, so nothing was ${what}. An admin can add it in the settings.` };
    }
  }
  if (!s.linkedin_sources?.enabled) return { code: "linkedin_off", error: `LinkedIn searches are off, so nothing was ${what}. An admin can switch them on in the settings.` };
  if (!s.flagOn("linkedin_sources", t)) {
    return { code: "linkedin_not_listed", error: `${t} is not on the LinkedIn searches' client list, so nothing was ${what}. An admin adds it in the settings.` };
  }
  return null;
}

/**
 * The 409 for a count, pull or run whose LinkedIn search changed since the page loaded it.
 *
 * @param {string} tag
 * @param {"companies" | "people"} kind
 * @param {"counted" | "started"} what
 */
export function linkedinChangedText(tag, kind, what) {
  return `${normTag(tag)}'s LinkedIn ${kind === "people" ? "people" : "company"} search changed since this page loaded it (its LinkedIn settings, its rules or its AI Ark people filters), so nothing was ${what}. Reload to see it.`;
}
