// The one pull's plain words: each stage's name, the Maps pull's statuses and
// the scraper app's answers (the C5 contract v1, sections 7 and 11) as
// sentences, and the history's group names. No imports but types and the
// lead runs' number helpers: client components, the routes and the tests read
// it.

import { fmt } from "@/lib/client-runs/words";
import type { MapsRunStatus, PullHistoryGroup, PullStage } from "./types";

/** Each stage as the Pull card names it (scripts/lib/client-runs/pull.mjs STAGE_WORDS: the tests keep them the same). */
export const PULL_STAGE_LABEL: Record<PullStage, string> = {
  aiark_companies: "AI Ark's company search",
  clay_companies: "Clay's Find Companies",
  run1: "Run 1 (people in the client's places)",
  run2: "Run 2 (people at its companies with no good lead yet)",
};

export const HISTORY_GROUP_LABEL: Record<"all" | PullHistoryGroup, string> = {
  all: "All",
  pulls: "Pulls",
  companies: "Companies",
  people: "People",
  maps: "Maps",
  topups: "Top-ups",
};

// ── The Maps pull ───────────────────────────────────────────────────────────

/** The Maps pull's statuses that are still going: ours (starting) and the scraper app's open ones. */
export const MAPS_OPEN_STATUSES: readonly MapsRunStatus[] = ["starting", "preparing", "scraping", "delivering"];
export const isMapsOpen = (s: string) => (MAPS_OPEN_STATUSES as readonly string[]).includes(s);

export const MAPS_STATUS_LABEL: Record<MapsRunStatus, string> = {
  starting: "Starting",
  refused: "Refused",
  preparing: "Preparing",
  scraping: "Scraping",
  delivering: "Delivering",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** What each status means, in a sentence (contract section 7). */
export const MAPS_STATUS_WORDS: Record<MapsRunStatus, string> = {
  starting:
    "Asked of the scraper app; its answer has not come back yet. The same request is sent again by itself for 15 minutes after the click (it can never start a second run); after that, the scraper app's list of the client's runs says whether it made one.",
  refused: "The scraper app refused it, so nothing was made.",
  preparing: "The scraper app is saving the searches: roughly 5 to 15 minutes per 100,000.",
  scraping: "Every search is saved. They are being sent to the scraper, or wait their turn (at most 2 batches at a time across all clients).",
  delivering: "No search is left to send. Places are still coming back from the scraper, or wait in the scraper app to be sent here.",
  done: "Every place it found has been delivered.",
  failed: "It failed, and it never scrapes again. Searches already sent still deliver their places.",
  cancelled: "Cancelled: no further search is sent. Searches already sent were paid for, and their places still come.",
};

/** Why a failed run failed (the scraper app's error.code, contract section 7). */
const FAILED_WORDS: Record<string, string> = {
  save_failed: "Saving the searches failed in the scraper app.",
  interrupted: "The scraper app restarted while the run was preparing.",
  searches_failed: "The scraper accepted none of the run's searches.",
  client_removed: "The client was removed from the scraper app while the run was open.",
};

/** A failed run's error in words. */
export function mapsFailedWords(code: string | null | undefined, message?: string | null): string {
  return (code && FAILED_WORDS[code]) || (message ? `The run failed: ${message}` : "The run failed.");
}

/**
 * The scraper app's answer codes (contract section 11), and this database's own (not_connected, the network), as
 * what happened and what to do. `extra` carries the answer's own fields (running and max, searches_waiting, counts).
 */
export function mapsCodeWords(code: string, tag: string, extra: Record<string, unknown> = {}): string {
  const n = (k: string) => (typeof extra[k] === "number" ? fmt(extra[k] as number) : null);
  const counts = extra.counts && typeof extra.counts === "object" ? (extra.counts as Record<string, unknown>) : null;
  switch (code) {
    case "not_connected":
      return "Not connected yet: this web service needs GMAPS_UI_URL (the scraper app's address) and MAPS_RUN_KEY (the key both apps hold), so nothing was asked.";
    case "bad_request":
      return "The scraper app could not read the request, so nothing was made. This is a fault on this side: tell the team.";
    case "unauthorized":
      return "The scraper app refused the key, so nothing was made: MAPS_RUN_KEY must be the same on the scraper app and on this web service.";
    case "unknown_client":
      return `The scraper app has no client ${tag} yet, so nothing was made. A new client reaches it at its next sheets sync (daily at 04:30 UTC, or Sync Now); a tag the two apps split differently needs a person.`;
    case "unknown_run":
      return "The scraper app doesn't know this run.";
    case "run_open":
      return `${tag} already has a Maps pull open in the scraper app, so no new one was made: it is followed here instead.`;
    case "too_many_runs":
      return `Too many Maps pulls are being prepared or scraped right now${n("running") && n("max") ? ` (${n("running")} of at most ${n("max")})` : ""}, so nothing was made. Try again later.`;
    case "sending_paused":
      return `${tag}'s sending is paused in the scraper app, so nothing was made. Ask whoever paused it.`;
    case "sync_running":
      return `A sheets sync is rewriting ${tag} in the scraper app, so nothing was made. Try again in a few minutes.`;
    case "client_busy":
      return `Other searches of ${tag} are queued, being sent or being saved in the scraper app${n("searches_waiting") ? ` (${n("searches_waiting")} waiting)` : ""}, so nothing was made. Try again later.`;
    case "request_in_progress":
      return "The scraper app is still taking this start. The same request is sent again shortly; it can never start a second run.";
    case "request_id_reused":
      return "The scraper app says this request belongs to another client, so nothing was made. This is a fault on this side: a new click makes a new request.";
    case "exclusions_not_ready":
      return `The scraper app can't read ${tag}'s exclusion list from this database yet, so nothing was made. Try later, and tell the scraper app's side if it lasts.`;
    case "run_preparing":
      return "The run is still preparing (saving its searches), so it can't be cancelled yet. Cancel again once it is scraping, in a few minutes.";
    case "run_closed":
      return "The run has already ended, so there is nothing to cancel.";
    case "nothing_to_scrape":
      return `Nothing to scrape for ${tag}: no keyword or no town is left after its exclusions and the towns with no Google location${
        counts && typeof counts.keywords === "number" && typeof counts.locations === "number" ? ` (${fmt(counts.keywords)} keywords, ${fmt(counts.locations)} towns)` : ""
      }. Fix it in onboarding or in the scraper app.`;
    case "too_many_searches":
      return `${tag}'s Maps pull would be ${counts && typeof counts.searches === "number" ? `${fmt(counts.searches)} searches` : "too many searches"}, over the scraper app's 250,000 a run, so nothing was made. Ask the scraper app's side.`;
    case "internal":
      return "The scraper app failed with an internal error. The same request is sent again; it can never start a second run.";
    case "not_set_up":
      return "The scraper app is not set up for Maps pulls yet (its MAPS_RUN_KEY is not saved). The same request is sent again once it is.";
    case "not_live":
      return "The scraper app is not answering right now (a deploy, or it is down). The same request is sent again; it can never start a second run.";
    case "timeout":
      return "The scraper app did not answer in time. The same request is sent again; it can never start a second run.";
    case "network":
      return "The scraper app could not be reached. The same request is sent again; it can never start a second run.";
    case "not_a_run":
      return "The scraper app's answer was not a run this database can read. The same request is sent again.";
    case "not_a_list":
      return `The scraper app's list of ${tag}'s runs was not a list this database can read.`;
    case "not_made":
      return `No run was made: the scraper app did not answer this start within 15 minutes, and its list of ${tag}'s runs has no run for it. A click of Maps pull asks again, as a new request (the checks, the dry run and the confirm first).`;
    default:
      return `The scraper app answered ${code}.`;
  }
}

/** A Maps pull's searches in words: "95,532 searches: 114 keywords in 838 towns". */
export function mapsSearchesWords(c: { searches?: number; keywords?: number; locations?: number } | null | undefined): string | null {
  if (!c || typeof c.searches !== "number") return null;
  const parts = typeof c.keywords === "number" && typeof c.locations === "number" ? `: ${fmt(c.keywords)} keywords in ${fmt(c.locations)} towns` : "";
  return `${fmt(c.searches)} search${c.searches === 1 ? "" : "es"}${parts}`;
}
