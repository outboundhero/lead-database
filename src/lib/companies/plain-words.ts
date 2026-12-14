// The words the people panels show (2026-12-12; the client, testing: "Too many
// terms ... We don't need to see all of this; it just needs to run correctly",
// and "One lead showed both 'picked' and 'bought before'"). One meaning each,
// kept here with no React, so the screens and the tests use the same words.
// Display only: the stored codes (a candidate's verdict and pick, a run's
// status and counts, the outcome values) never change.
//
// In the code a people run "looks" (People Preview, 1 credit a page), screens
// everyone for free, "picks" one person a track at each company and then
// buys. On screen that is a search, free checks, choosing and buying; a track
// is a role.

import { LINKEDIN_SHOWN } from "@/lib/linkedin/types";
import {
  ACTIVE_PEOPLE_RUN_STATUSES,
  TRACK_LABELS,
  TRACKS,
  type CandidatePick,
  type CandidateVerdict,
  type PeopleRun,
  type PeopleRunStatus,
} from "./types";

const fmt = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US");
const cr = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 1 });
const s = (n: number | null | undefined, one: string, many: string) => (n === 1 ? one : many);

/** A people run's status as the panels name it. "looked": the search is done and the run waits for a manager's Buy. */
export const PEOPLE_STATUS_WORDS: Record<PeopleRunStatus, string> = {
  queued: "Queued",
  running: "Working",
  looked: "Waiting for approval to buy",
  done: "Done",
  stopped: "Stopped",
  error: "Failed",
  cancelled: "Cancelled",
};

/** Queued, working or waiting for approval to buy: the run may still choose, buy or reuse people. */
export const peopleRunGoing = (status: PeopleRunStatus) => ACTIVE_PEOPLE_RUN_STATUSES.includes(status);

export type ResultTone = "good" | "info" | "warn" | "bad" | "muted";

/** What happened to one person a people run found, in one label, with its one-line hint. */
export interface PersonResult {
  label: string;
  hint: string;
  tone: ResultTone;
}

/** The candidate fields the Result column reads. has_email: we hold an email for the person from an earlier pull. */
export interface ResultInput {
  verdict: CandidateVerdict;
  pick: CandidatePick;
  row_id: number | null;
  has_email?: boolean | null;
}

/** The free checks' verdicts, when nothing was chosen or bought. */
const CHECKED: Record<Exclude<CandidateVerdict, "candidate" | "bought_before">, PersonResult> = {
  held: {
    label: "Already in the database",
    hint: "A lead with this name at this company is already in the database, so they are not bought.",
    tone: "good",
  },
  never_contact: { label: "On the never-contact list", hint: "They are on the never-contact list, so they are not bought.", tone: "bad" },
  bounced: { label: "Bounced before", hint: "A lead of theirs bounced, so they are not bought.", tone: "bad" },
  outside: {
    label: "Outside the client's area",
    hint: `Their own place is outside the client's area. On a ${LINKEDIN_SHOWN} run, also when no office of their company is inside it.`,
    tone: "muted",
  },
  excluded: {
    label: "Excluded by the client's rules",
    hint: `The company or the title matches the client's exclusions, or on a ${LINKEDIN_SHOWN} run, the keywords of that search.`,
    tone: "muted",
  },
  no_track: { label: "Title matches no role", hint: "Their job title holds none of the roles' title words, so they are never chosen.", tone: "muted" },
  no_company: {
    label: "AI Ark gave no company",
    hint: `AI Ark gives no company for them, so they are never chosen. This happens on ${LINKEDIN_SHOWN} runs.`,
    tone: "muted",
  },
};

/**
 * One person's result in the people-found table, from their verdict (the free
 * checks), their pick (chosen, backup, bought) and the run's status. It never
 * says "no email" of someone who was simply not chosen: a person bought in an
 * earlier pull reads as reused free when this run copied them, and as having
 * no email only when we hold none for them.
 */
export function personResult(c: ResultInput, status: PeopleRunStatus): PersonResult {
  const going = peopleRunGoing(status);
  const leftOut = c.verdict === "excluded" || c.verdict === "outside";
  switch (c.pick) {
    case "bought":
    case "no_email": {
      const paid = c.pick === "bought";
      if (leftOut) {
        return {
          label: `Bought, then left out: ${c.verdict === "excluded" ? "excluded by the client's rules" : "company outside the client's area"}`,
          hint: `${paid ? "Bought with an email (1 credit)" : "Bought, and AI Ark had no email for them (no charge)"}. The check after buying found ${
            c.verdict === "excluded" ? "a match with the client's rules or the search's keywords" : "no office of their company in the client's area"
          }, so they are not used.`,
          tone: "warn",
        };
      }
      return paid
        ? { label: "Bought", hint: "Bought with an email: 1 credit.", tone: "good" }
        : { label: "Bought, no email found (no charge)", hint: "Bought, but AI Ark had no email for them, so it cost nothing.", tone: "muted" };
    }
    case "lost":
      return {
        label: "No answer from AI Ark (counted as 1 credit)",
        hint: "AI Ark did not answer when this person was bought. It is counted as 1 credit, in case it charged.",
        tone: "warn",
      };
    case "picked":
      if (c.verdict === "bought_before") {
        return going
          ? { label: "Chosen: reuse earlier copy free", hint: "We bought this person in an earlier pull. Buying copies them in at no cost.", tone: "info" }
          : { label: "Chosen to reuse free; search ended first", hint: "We bought this person in an earlier pull, but the run ended before it copied them.", tone: "muted" };
      }
      return going
        ? { label: "Chosen to buy", hint: "The search chose this person to be bought: 1 credit if AI Ark has an email, nothing if not.", tone: "info" }
        : { label: "Chosen; search ended before buying", hint: "The search chose this person, but the run ended before it bought them, so nothing was spent on them.", tone: "muted" };
    case "reserve":
      return going
        ? { label: "Backup", hint: "Bought only if the person chosen for this role at the company has no email.", tone: "info" }
        : { label: "Backup, not bought", hint: "Bought only if the person chosen for this role had no email. It wasn't needed, or the run ended first.", tone: "muted" };
    default:
      break;
  }
  if (c.verdict === "bought_before") {
    if (c.row_id != null) {
      return { label: "Already bought: reused free", hint: "We already paid for this person in an earlier pull, so that copy was reused at no cost.", tone: "good" };
    }
    if (c.has_email) {
      return going
        ? { label: "Already bought", hint: "We already paid for this person in an earlier pull. If the search chooses them, that copy is reused at no cost.", tone: "muted" }
        : {
            label: "Already bought, not chosen",
            hint: "We already paid for this person in an earlier pull. This run did not choose them (another person took the role, or the company was full), so nothing was copied.",
            tone: "muted",
          };
    }
    return { label: "Already bought, no email: skipped", hint: "We already paid for this person in an earlier pull, and AI Ark had no email for them, so they are skipped.", tone: "muted" };
  }
  if (c.verdict === "candidate") {
    return going
      ? { label: "Passed checks", hint: "They passed every free check, so the search may choose them.", tone: "info" }
      : {
          label: "Passed checks, not chosen",
          hint: "They passed every free check, but the run did not choose them: someone ranked higher took the role, the company was full, or the run's limit was reached.",
          tone: "muted",
        };
  }
  return CHECKED[c.verdict] ?? { label: String(c.verdict), hint: "", tone: "muted" };
}

/** The run's counts one line shows. */
type SummaryRun = Pick<PeopleRun, "looked" | "picked" | "bought" | "with_email" | "copied" | "credits_used">;

/**
 * A people run in one line: found, chosen, bought, reused free, credits. A
 * LinkedIn run's chosen people include those it reuses free, so the line
 * says "chosen (to buy or reuse)", not "chosen to buy".
 */
export function peopleRunSummary(r: SummaryRun): string {
  return [
    `${fmt(r.looked)} found`,
    `${fmt(r.picked)} chosen (to buy or reuse)`,
    `${fmt(r.bought)} bought (${fmt(r.with_email)} with an email)`,
    r.copied ? `${fmt(r.copied)} reused free` : "",
    `${cr(r.credits_used)} ${s(r.credits_used, "credit", "credits")}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The rest of a people run, for its closed Details: who the free checks left
 * out and why, titles found per role, pages read, page limits, companies
 * skipped or left for the next run, AI Ark not answering, and the brake.
 */
export function peopleRunDetails(r: PeopleRun): string[] {
  const v = r.verdicts ?? {};
  const out: string[] = [];
  const left = [
    v.held ? `${fmt(v.held)} already in the database` : "",
    v.never_contact ? `${fmt(v.never_contact)} on the never-contact list` : "",
    v.bounced ? `${fmt(v.bounced)} bounced before` : "",
    v.outside ? `${fmt(v.outside)} outside the client's area` : "",
    v.excluded ? `${fmt(v.excluded)} excluded by the client's rules` : "",
    v.no_track ? `${fmt(v.no_track)} with a title that matches no role` : "",
    v.no_company ? `${fmt(v.no_company)} with no company from AI Ark` : "",
  ].filter(Boolean);
  if (v.candidate) out.push(`${fmt(v.candidate)} passed every free check.`);
  if (left.length) out.push(`Left out by the free checks: ${left.join(", ")}.`);
  if (v.bought_before) {
    out.push(`${fmt(v.bought_before)} ${s(v.bought_before, "was", "were")} already bought in an earlier pull: never paid for again.`);
  }
  if (r.looked) out.push(`Titles found per role: ${TRACKS.map((t) => `${TRACK_LABELS[t]} ${fmt(r.tracks?.[t] ?? 0)}`).join(", ")}.`);
  if (r.pages) out.push(`${fmt(r.pages)} ${s(r.pages, "page", "pages")} of up to 100 people read, 1 credit each.`);
  if (r.skipped_held) out.push(`${fmt(r.skipped_held)} ${s(r.skipped_held, "company", "companies")} skipped: we already have a usable contact there.`);
  if (r.capped_batches) {
    out.push(`${fmt(r.capped_batches)} ${s(r.capped_batches, "search", "searches")} found more people than the page limit allows: the rest were not checked.`);
  }
  if (r.more_companies) out.push("More companies were ready than one run takes: the next run takes the rest.");
  if (r.lost_answers) out.push(`AI Ark did not answer ${fmt(r.lost_answers)} ${s(r.lost_answers, "time", "times")}. Each is counted as 1 credit, in case it charged.`);
  if (r.ceiling) out.push(`The run stops itself before passing ${fmt(r.ceiling)} credits.`);
  return out;
}
