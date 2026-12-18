// The Clay tab's Find People from LinkedIn (Clay) sheet (src/components/clay/clay-search-sheet.tsx): which people a
// pull looks for, and the sheet's words for it. Two choices, `who`:
//   places     "People in the client's places": run 1, the pull as it has always been, and the default: people who
//              live in the client's places, by the titles in its Clay lists.
//   companies  "People at its companies with no good lead yet": run 2, "Find People from LinkedIn (Clay): at its
//              companies": people at the client's own companies that pass its rules, sit inside its area and have
//              no good person lead yet (scripts/lib/clay/companies.mjs), one person a company, its roles in order.
// Both start from the same route (POST /api/clay/search/runs) under the same rules: the switches (people runs, the
// company pipeline, the Clay searches on with the client listed), one Find People pull a client at a time, the
// worker, Clay's pause and its 15% reserve. Run 2's Start sends who "companies" with its own version (the setup's
// atCompanies.version) and meets its own blockers (a worker that runs it, its parts, a company to ask about), never
// run 1's. Clay counts a result only for each person it returns, so run 2's size is the most results it may use; it
// asks about at most that many companies, and on a pilot client it used about one result for every four asked.
//
// Here: the choice's words; the Start's body and its confirm; why a Start can't go now (its first reason in plain
// words, run 1's exactly as before the choice); what a run-2 pull of a size asks; the largest pull now; and how the
// newest pulls are listed, each run-2 pull with its own label and counts (the companies asked, the people found, those
// written, those at another company), and run 1's and Find Companies' with how far they read: Clay can't count before
// reading, so a pull reads every match until Clay has no more, at most its size, and its row says "so far" and "Clay
// has more" while it reads, "All N matches read" once every search ended (progress.ended) with no answer lost ("at
// least N match" when answers were lost: a page Clay served can't be asked for again), or that it stopped at its size
// with Clay having more; a Find People pull's row also lists its job types. No imports but types and the Clay labels
// (constants): the sheet and the tests read it.
//
// And the count card, "How many match?" (C10 step 4, migration 166), above the Pull card on Find Companies and on Find
// People in its places: Clay can't count without reading, so a count reads every match into our own list and writes
// no row; its words are here: why Count matches can't go now (the switches and the counts' own, 166, the worker and
// clay_count, the pause, the plan, a pull or count going, the disk line, the reserve), the allowance and the check-in
// under the button, the live progress (by search and job type), the result (exact or at least N, each record by where
// it landed), what came back twice, a search Clay dropped, the results used and left, the examples read free from the
// list, the Add estimate (marked as one, for what is left in the list), Keep counting / Stop here at the check-in,
// Continue counting, the waits and the confirms. On Find People at its companies (run 2) the card is run 2's free
// count, read from the client's own tables.
//
// And Add from the count (C10 step 5): Add all (and on Find Companies Add 1,000 now) writes the records still in the
// newest count's list as rows, asking Clay nothing. Its words are here: why Add can't go now (the switches, 166, the
// worker and clay_add, the count or an add going, the disk line, nothing left, what is left not read for this count),
// the buttons, the confirm, the add's progress while it goes (added of the records it takes, those through their first
// steps, those that reached the client's tables after the count), why it waits (its tables have no room, the disk
// line) or its last failed try, how it ended and Stop adding's confirm.

import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";
import type { ClayAddView, ClayAtCompaniesView, ClayCountView, ClayMode, ClayQuotaView, ClayRunView, ClaySearchSetup, ClayWho } from "./types";

const fmt = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US");
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;

/** The choice on the Find People sheet: today's pull first (the default), then run 2. Find Companies has none. */
export const WHO_CHOICES: ReadonlyArray<{ who: ClayWho; label: string }> = Object.freeze([
  { who: "places", label: "People in the client's places" },
  { who: "companies", label: "People at its companies with no good lead yet" },
]);
export const WHO_DEFAULT: ClayWho = "places";

/** The line under each choice. */
export function whoHint(who: ClayWho, tag: string): string {
  return who === "companies"
    ? `Run 2: people at ${tag}'s own companies that pass its rules and have no good person lead yet, one person a company, its roles in order.`
    : `Today's pull: people who live in ${tag}'s places, by the titles in its Clay lists.`;
}

/**
 * What run 2 used on a pilot client (the probe of 2026-12-15): Clay counts a result only for each person it returns,
 * and asking its companies every role used about 0.24 results a company, one for every four. Only the estimate shown
 * before a pull: the size is the one limit.
 */
export const COMPANIES_PER_RESULT = 4;

/** How the titles are matched, in words. */
export const TITLE_MODE: Record<string, string> = {
  SMART: "matched by meaning (Clay's smart match)",
  WORD: "matched as whole words",
  STRICT: "matched exactly",
};

/** A date for people, in UTC: "1 January 2027". */
export const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "an unknown date";

/** Clay's pause after a 402, in words. */
export function pauseWords(p: NonNullable<ClayQuotaView["pause"]>) {
  const when = p.until ? `until it resets on ${day(p.until)}` : "until a person clears the pause";
  return `Clay pulls are paused ${when}: Clay said a limit was reached (402).${p.message ? ` Clay's words: "${p.message}"` : ""}`;
}

/**
 * The largest pull now, as the allowance line says it: the smaller of the most one pull reads (the size limit, `max`)
 * and the room above the reserve (the allowance's `largest`); null while the allowance is not read.
 */
export function largestPull(q: Pick<ClayQuotaView, "largest"> | null | undefined, max: number): number | null {
  return q?.largest == null ? null : Math.min(max, q.largest);
}

export const isOpen = (r: Pick<ClayRunView, "status">) => r.status === "queued" || r.status === "running";
/** Is the pull run 2 (Find People from LinkedIn (Clay): at its companies)? */
export const isAtCompanies = (r: Pick<ClayRunView, "phase">) => r.phase === "at_companies";
/** Is this choice run 2? Only Find People has the choice. */
export const isRun2 = (setup: Pick<ClaySearchSetup, "kind">, who: ClayWho) => setup.kind === "people" && who === "companies";

// ── A Start ─────────────────────────────────────────────────────────────────

/**
 * At a size, what a run-2 pull asks: the companies (at most its size, and at most as many as one pull holds now:
 * askedMost), the qualifying ones left for a later pull, and the results it would likely use (the pilot's one for
 * every four companies asked, never more than the size).
 */
export function atCompaniesAt(at: Pick<ClayAtCompaniesView, "counts" | "askedMost">, size: number) {
  const n = Number.isInteger(size) && size > 0 ? size : 0;
  const companies = Math.min(n, Math.max(0, at.askedMost));
  return {
    companies,
    later: Math.max(0, (at.counts?.ready ?? 0) - companies),
    likely: Math.min(n, Math.ceil(companies / COMPANIES_PER_RESULT)),
  };
}

/** Run 2's size in words, under its size: what a pull of that size asks and would likely use; null with nothing to ask. */
export function atSizeWords(at: Pick<ClayAtCompaniesView, "counts" | "askedMost">, size: number): string | null {
  if (!at.counts || at.askedMost < 1 || !Number.isInteger(size) || size < 1) return null;
  const { companies, later, likely } = atCompaniesAt(at, size);
  return (
    `A pull of ${fmt(size)} asks Clay about up to ${plural(companies, "company", "companies")} of the ${fmt(at.counts.ready)} that qualify now` +
    `${later ? ` (${later === 1 ? "the other one waits" : `the other ${fmt(later)} wait`} for a later pull)` : ""}. At the pilot client's one result for every four companies asked, it would use about ${plural(likely, "result")}, never more than ${fmt(size)}.`
  );
}

/** What a Start sends (POST /api/clay/search/runs): Find People its choice, run 2 with its own version; Find Companies as before. */
export function startBody({ setup, who, mode, size }: { setup: ClaySearchSetup; who: ClayWho; mode: ClayMode; size: number }) {
  if (setup.kind !== "people") return { tag: setup.tag, kind: setup.kind, mode, size, version: setup.plan?.version };
  const run2 = isRun2(setup, who);
  return { tag: setup.tag, kind: setup.kind, mode, size, version: run2 ? setup.atCompanies?.version : setup.plan?.version, who: run2 ? "companies" : "places" };
}

/** The question a Start asks first. Run 1's and Find Companies' as before. */
export function startConfirm({ setup, who, mode, size }: { setup: ClaySearchSetup; who: ClayWho; mode: ClayMode; size: number }): string {
  const madeUp = mode === "demo" ? " (made up)" : "";
  if (isRun2(setup, who) && setup.atCompanies) {
    const { companies, likely } = atCompaniesAt(setup.atCompanies, size);
    return (
      `Ask Clay for people at ${setup.tag}'s companies with no good lead yet${madeUp}: up to ${plural(companies, "company", "companies")}, one person a company? ` +
      `It may use up to ${fmt(size)} of Clay's search results, one for each person Clay returns, counted whether or not the client already has them ` +
      `(about ${fmt(likely)} at the pilot client's one for every four companies asked).`
    );
  }
  const what = setup.kind === "companies" ? "companies" : "people";
  return `Pull up to ${fmt(size)} ${what} for ${setup.tag} from Clay${madeUp}? It uses up to ${fmt(size)} of Clay's search results, counted whether or not the client already has them.`;
}

/** A Find People pull going: run 1's words for one of the chosen kind; the other kind named, since one runs at a time. */
function openWords(open: ClayRunView, run2: boolean) {
  if (isAtCompanies(open) === run2) return "A pull for this client is going. Cancel it or let it finish first.";
  return `A Find People pull ${isAtCompanies(open) ? "at its companies" : "in its places"} is going for this client, and only one runs at a time. Cancel it or let it finish first.`;
}

/**
 * Why a Start can't go now, in plain words (the first reason), or null. For either choice, in this order: the
 * switches, the mode (the worker, the key), Clay's pause, the plan not read. Then the choice's own: run 1's plan
 * blockers; or run 2's plan not read, a worker that doesn't run it, its blockers (its parts, no company that
 * qualifies, the companies not counted in time), never run 1's. Then a pull going (one Find People pull a client at a
 * time, run 1 or run 2), a count going (C10 step 4: it holds the same slot), the size, and the reserve. Run 1's reasons,
 * words and order are as before the choice.
 */
export function startRefusal({
  setup,
  who,
  mode,
  size,
  quota: q,
  runs,
  count = null,
}: {
  setup: ClaySearchSetup;
  who: ClayWho;
  mode: ClayMode;
  size: number;
  /** The allowance of the mode chosen. */
  quota: ClayQuotaView | null;
  runs: ClayRunView[];
  /** The newest count of this kind (C10 step 4): one going holds the client's one slot of the kind, as a pull does. */
  count?: Pick<ClayCountView, "status"> | null;
}): string | null {
  const run2 = isRun2(setup, who);
  const at = run2 ? setup.atCompanies : null;
  const max = at ? at.sizes.max : setup.sizes.max;
  const open = runs.find(isOpen) ?? null;
  const tooBig = q?.known && q.largest != null && size > q.largest;
  let own: string | null = null;
  if (!run2) own = setup.plan?.blockers.length ? setup.plan.blockers.join(" ") : null;
  else if (setup.atCompaniesError) own = `People at its companies could not be read: ${setup.atCompaniesError}`;
  else if (!at) own = "People at its companies could not be read.";
  else if (!at.worker.ready) own = at.worker.why ?? "The worker that is running can't look for people at a client's own companies yet.";
  else if (at.blockers.length) own = at.blockers.join(" ");
  return (
    setup.blocked?.error ??
    (!setup.modes[mode].ready ? setup.modes[mode].why : null) ??
    (q?.pause ? pauseWords(q.pause) : null) ??
    (setup.planError ? `The plan could not be read: ${setup.planError}` : null) ??
    own ??
    (open ? openWords(open, run2) : null) ??
    (isCountOpen(count) ? COUNT_GOING_FOR_PULL : null) ??
    (!Number.isInteger(size) || size < 1 || size > max ? `The size is a whole number from 1 to ${fmt(max)}.` : null) ??
    (tooBig ? `A pull of ${fmt(size)} would leave under ${q?.reservePct}% of Clay's search results for this period. The largest pull now is ${fmt(q?.largest)}.` : null)
  );
}

// ── Run 2's companies and what Clay will be asked ───────────────────────────

/**
 * The companies that qualify for run 2 now (companies.mjs), and the main reasons the others that pass the client's
 * rules are left out: the largest first, at most `most` of them, the rest summed. Null when they could not be counted.
 */
export function qualifyWords(at: Pick<ClayAtCompaniesView, "counts" | "leftOut">, tag: string, most = 4): { head: string; leftOut: string[] } | null {
  const c = at.counts;
  if (!c) return null;
  if (!c.passing) return { head: `None of ${tag}'s companies passes its rules with its office inside its area yet.`, leftOut: [] };
  const head =
    `${fmt(c.ready)} of ${tag}'s ${plural(c.passing, "company", "companies")} that ${c.passing === 1 ? "passes" : "pass"} its rules ${c.ready === 1 ? "qualifies" : "qualify"} now` +
    `${c.resuming ? `, ${fmt(c.resuming)} of them carrying on a round at their next role` : ""}.`;
  const byCount = [...at.leftOut].sort((a, b) => b.count - a.count);
  const shown = byCount.slice(0, most).map((r) => r.words);
  const rest = byCount.slice(most);
  if (rest.length) {
    const n = rest.reduce((s, r) => s + r.count, 0);
    shown.push(`${fmt(n)} for ${rest.length === 1 ? "one other reason" : `${fmt(rest.length)} other reasons`}`);
  }
  return { head, leftOut: shown };
}

/** What Clay will be asked for run 2, line by line: the roles in order, each role's titles, each query, where the people live (the state guard), and the rest of the job's block. */
export function atAskLines(at: ClayAtCompaniesView): Array<{ label: string; text: string }> {
  const mode = TITLE_MODE[at.titleMode] ?? at.titleMode;
  const lines: Array<{ label: string; text: string }> = [
    { label: "Roles, in order", text: at.roles.length ? at.roles.map((r, i) => `${i + 1}. ${r.label}`).join("; ") : "none" },
    ...at.roles.map((r) => ({ label: `Titles: ${r.label}`, text: r.titles.length ? `${r.titles.join(", ")} (${mode})` : "any title, by seniority" })),
    {
      label: "Each query",
      text: `At most ${plural(at.batchIds, "company", "companies")}, by their web address, inside the job Clay looks for, beside the role's titles; one person a company. Each company is asked one role at a time: the next role only where nobody was found.`,
    },
    {
      label: "Living in",
      text: `${at.places.length ? at.places.join("; ") : "nowhere yet"}. ${
        at.stateGuard
          ? "The state guard is on: each country is kept to the client's own states, unless its places hold the whole country."
          : "The state guard is off (the Clay searches settings): every state of these countries counts."
      }`,
    },
  ];
  if (at.excludeTitles.length) lines.push({ label: "Titles left out", text: at.excludeTitles.join(", ") });
  if (at.seniority.length) lines.push({ label: "Seniority", text: at.seniority.join(", ") });
  lines.push({ label: "Company types left out", text: at.typesOut.length ? at.typesOut.join(", ") : "none" });
  lines.push({ label: "Employer's size", text: at.sizeTop !== null ? `At most ${fmt(at.sizeTop)} employees, or size not known` : "any" });
  lines.push({ label: "Asked again", text: `${plural(at.recheckDays, "day")} after a company's round ends` });
  return lines;
}

// ── The pulls ───────────────────────────────────────────────────────────────

/** A pull's own label: run 2's, else its kind's. */
export const runLabel = (r: Pick<ClayRunView, "kind" | "phase">) => (isAtCompanies(r) ? CLAY_LABELS.peopleAtCompanies : CLAY_LABELS[r.kind]);

/** Which people a Find People pull looked for, as its chip says; Find Companies pulls have none. */
export const runChip = (r: Pick<ClayRunView, "kind" | "phase">) => (r.kind !== "people" ? null : isAtCompanies(r) ? "At its companies" : "In its places");

/**
 * A pull's size on its row: run 1's and Find Companies' "Reads every match, at most N" (it reads until Clay has no
 * more, at most its size); run 2's "Up to N", the most Clay results it may use, as before.
 */
export const runSizeWords = (r: Pick<ClayRunView, "phase" | "size_requested">) =>
  isAtCompanies(r) ? `Up to ${fmt(r.size_requested)}` : `Reads every match, at most ${fmt(r.size_requested)}`;

/** What progress.ended keeps for a search Clay had no more for (one that ended without saying why too). */
const NO_MORE = "no_more_results";

/** Why query `i` (its place in the pull, from 0) ended, or null while it hasn't (or the row has no progress.ended). */
const endedOf = (r: Pick<ClayRunView, "ended">, i: number): string | null => r.ended?.[String(i)] ?? null;

/** Whether every one of a pull's searches ended, each as `ok` says (any reason, unless told). */
function everyEnded(r: Pick<ClayRunView, "queries" | "ended">, ok: (why: string) => boolean = () => true): boolean {
  if (!r.ended || !(r.queries > 0)) return false;
  for (let i = 0; i < r.queries; i++) {
    const why = endedOf(r, i);
    if (why === null || !ok(why)) return false;
  }
  return true;
}

/**
 * Whether every one of a pull's searches was read to its end: each ended with Clay having no more (progress.ended
 * names every query, each "no_more_results"), so Clay has no more for it. False while a search is still to read, for
 * one cut short (its own allowance used up, or a limit Clay stopped at), and for a row with no progress.ended. Every
 * match was read only when no answer was lost on the way too (allRead).
 */
export const readToEnd = (r: Pick<ClayRunView, "queries" | "ended">) => everyEnded(r, (why) => why === NO_MORE);

/**
 * Whether a pull read every match: every search read to its end (readToEnd) and no answer lost on the way. Results in
 * a lost answer (lost_results: a page in flight when the worker stopped, or one whose answer never came back) may be
 * matches never read, since a search reads forward only and a page Clay served can't be asked for again: up to that
 * many may be missing.
 */
export const allRead = (r: Pick<ClayRunView, "queries" | "ended" | "lost_results">) => readToEnd(r) && !(r.lost_results > 0);

/** A pull whose results read (and possibly used by lost answers) reach its size. */
const atSize = (r: Pick<ClayRunView, "fetched" | "lost_results" | "size_requested">) => r.size_requested > 0 && r.fetched + r.lost_results >= r.size_requested;

/**
 * Whether Clay has more for a run-1 or Find Companies pull: one running that has read something and has a search
 * still to end (progress.ended lacks it); or one finished at its size with a search not read to its end. Nothing
 * read yet, nobody knows.
 */
function clayHasMore(r: ClayRunView): boolean {
  if (r.status === "running") return r.fetched > 0 && !everyEnded(r);
  return !isOpen(r) && atSize(r) && !readToEnd(r);
}

/** Every match a pull read, in words. */
const allReadWords = (n: number) => (n === 0 ? "No matches" : n === 1 ? "The one match read" : `All ${fmt(n)} matches read`);

/** Every search read to its end, but `lost` results were in answers that were lost: at least those read match. */
const lostReadWords = (n: number, lost: number) => `${n === 0 ? "No matches read" : `At least ${fmt(n)} match`}, up to ${fmt(lost)} may be missing`;

/**
 * A pull's counts in words, as its row lists them. Run 1's and Find Companies': while it is open, the results read so
 * far, and "Clay has more" while it runs with a search still to end; once finished, "All N matches read" when every
 * search ended with Clay having no more (even when the last page also reached the size) and no answer was lost, "At
 * least N match, up to L may be missing" when answers were lost on the way (L, lost_results, also in the tail), else
 * at its size "N read, the most one pull reads" (`most`, the size limit; under it "the most this pull reads") with
 * "Clay has more", else (stopped, cancelled or failed short of its size, and a row with no progress.ended) as before:
 * "N of its size read", its stored stop reason on the line below. Then the new, the rest and the tail as before. Run
 * 2's own: the companies it asks about, while it is going the role it is on, the people found (each one a result),
 * those written, those at another company than the ones asked about (not written), then the rest as run 1 has them
 * (its skipped less those at another company), and the web addresses Clay refused.
 */
export function runParts(r: ClayRunView, most?: number): string[] {
  const rest = (skipped: number) => [
    r.already_held ? `${fmt(r.already_held)} already in the table` : "",
    r.seen_before ? `${fmt(r.seen_before)} from an earlier Clay pull` : "",
    r.over_room ? `${fmt(r.over_room)} past the people a company` : "",
    skipped > 0 ? `${fmt(skipped)} skipped` : "",
  ];
  const tail = [
    r.lost_results ? `${fmt(r.lost_results)} possibly used by answers that were lost` : "",
    r.queries > 1 ? `query ${fmt(Math.min(r.query_at + 1, r.queries))} of ${fmt(r.queries)}` : "",
  ];
  if (!isAtCompanies(r)) {
    const head = isOpen(r)
      ? `${fmt(r.fetched)} read so far`
      : readToEnd(r)
        ? allRead(r)
          ? allReadWords(r.fetched)
          : lostReadWords(r.fetched, r.lost_results)
        : atSize(r)
          ? `${fmt(r.fetched)} read, the most ${most !== undefined && r.size_requested >= most ? "one" : "this"} pull reads`
          : `${fmt(r.fetched)} of ${fmt(r.size_requested)} read`;
    return [head, `${fmt(r.written)} new`, ...rest(r.skipped), ...tail, clayHasMore(r) ? "Clay has more" : ""].filter(Boolean);
  }
  const at = r.at;
  const other = at?.other_company ?? 0;
  const going = isOpen(r);
  return [
    at?.companies != null ? `${going ? "Asking" : "Asked"} about ${plural(at.companies, "company", "companies")}` : "",
    going && at?.role ? `role ${fmt(at.role.at)} of ${fmt(at.roles)}${at.role.label ? ` (${at.role.label})` : ""}` : "",
    `${plural(r.fetched, "person", "people")} found`,
    `${fmt(r.written)} written`,
    other ? `${fmt(other)} at another company (not written)` : "",
    ...rest(r.skipped - other),
    at?.refused ? `${plural(at.refused, "web address", "web addresses")} Clay refused` : "",
    ...tail,
  ].filter(Boolean);
}

/**
 * How full a pull's bar is: run 1 and Find Companies by the results used of the size, full once finished with every
 * match read (every search ended with Clay having no more, no answer lost); finished with every search read to its
 * end but answers lost on the way, the share read of at most the results read and lost (never full: up to the lost
 * may be missing); run 2 by the queries it has read (it uses a result only for each person Clay returns, far fewer
 * than its size), full once it is done.
 */
export function runPct(r: ClayRunView): number {
  if (!isAtCompanies(r)) {
    if (!isOpen(r) && readToEnd(r)) return allRead(r) ? 100 : Math.floor((100 * r.fetched) / (r.fetched + r.lost_results));
    const used = r.fetched + r.lost_results;
    return r.size_requested ? Math.min(100, Math.round((used / r.size_requested) * 100)) : 0;
  }
  if (r.status === "done") return 100;
  return r.queries ? Math.min(100, Math.round((Math.min(r.query_at, r.queries) / r.queries) * 100)) : 0;
}

/** A job type's words at the head of its part. */
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A Find People pull's searches by job type (run 1: each role's query or queries, read in the client's order), in one
 * line: each job type's results read, then "(all)" once its searches ended with Clay having no more ("Clay had no
 * more" instead when the pull lost answers on the way: the lost results aren't kept by query, so any job type may miss
 * some), "so far" while it is read, "Clay has more" when it was cut short, or "not read yet" (once finished, "not
 * read"). Null for any other pull, for one with a single job type (its row says it all) or listed without its job
 * types, and before its first page.
 */
export function jobTypeWords(r: ClayRunView): string | null {
  const roles = r.query_roles;
  if (r.kind !== "people" || isAtCompanies(r) || !Array.isArray(roles) || !roles.length || (!r.read && !r.ended)) return null;
  const types: Array<{ role: string; label: string; at: number[] }> = [];
  for (let i = 0; i < roles.length; i++) {
    const role = roles[i]?.role;
    if (!role) return null;
    let t = types.find((x) => x.role === role);
    if (!t) types.push((t = { role, label: roles[i].label || role.replace(/_/g, " "), at: [] }));
    t.at.push(i);
  }
  if (types.length < 2) return null;
  const open = isOpen(r);
  const parts = types.map((t) => {
    const read = t.at.reduce((n, i) => n + (Number(r.read?.[String(i)]) || 0), 0);
    const name = capital(t.label);
    if (t.at.every((i) => endedOf(r, i) === NO_MORE)) return r.lost_results > 0 ? `${name} ${fmt(read)}, Clay had no more` : `${name} ${fmt(read)} (all)`;
    if (open && t.at.includes(r.query_at)) return `${name} ${fmt(read)} so far`;
    if (read > 0 || t.at.some((i) => endedOf(r, i) !== null)) return `${name} ${fmt(read)}, Clay has more`;
    return `${name}: ${open ? "not read yet" : "not read"}`;
  });
  return `By job type: ${parts.join(" · ")}`;
}

/** The last run-2 pull in a line, beside the Start (run 1's line is the sheet's own, as before). */
export function lastAtWords(r: ClayRunView): string {
  const parts = runParts(r).filter((p) => !p.startsWith("query "));
  const said = parts.join(", ");
  return `Last pull at its companies (${day(r.finished_at ?? r.created_at)}): ${said.charAt(0).toLowerCase()}${said.slice(1)}.${r.stop_reason ? ` ${r.stop_reason}` : ""}`;
}

// ── The count card (C10 step 4): How many match? ────────────────────────────

/** The card's title. */
export const COUNT_TITLE = "How many match?";

/** A pull's Start while a count of the kind is going (they share the client's one slot). */
export const COUNT_GOING_FOR_PULL = "A count for this client is going, and a pull shares its one slot. Cancel the count or let it finish first.";

/** Is a count going (queued or running)? */
export const isCountOpen = (c: Pick<ClayCountView, "status"> | null | undefined) => Boolean(c) && (c?.status === "queued" || c?.status === "running");

const nounOf = (kind: ClayCountView["kind"], n: number) => (kind === "people" ? (n === 1 ? "person" : "people") : n === 1 ? "company" : "companies");

/** The card's lead: Clay can't count without reading; what a count spends, and what it doesn't. */
export function countIntro(tag: string): string {
  return (
    `Clay can't count without reading. Counting reads every match into our own list, and Clay counts each one as one of this period's search ` +
    `results, the same as a pull, even ones ${tag} already has. Nothing goes into ${tag}'s tables and nothing else is paid for until you press ` +
    `Add. Adding uses no more Clay search results.`
  );
}

/** Count matches' own words: when it stops to ask, or (a check-in at the ceiling) the most it reads. */
export function countButtonWords(n: { check_in: number; ceiling: number }): string {
  return n.check_in >= n.ceiling
    ? `Count matches (reads at most ${fmt(n.ceiling)} Clay search results)`
    : `Count matches (asks you after ${fmt(n.check_in)} Clay search results)`;
}

/** The line under the button: the results left, what is kept back, and where a count stops to ask and stops for good. */
export function countAllowanceWords(q: ClayQuotaView | null | undefined, n: { check_in: number; ceiling: number; search_max: number }): string {
  const rules =
    n.check_in >= n.ceiling
      ? `One count never reads more than ${fmt(n.ceiling)}.`
      : `Once a count has read ${fmt(n.check_in)}, it stops at the end of the search it is on (at most ${fmt(n.search_max)} in one search) and asks ` +
        `before going on, and one count never reads more than ${fmt(n.ceiling)}.`;
  if (!q?.known) {
    return `Clay's search results left this period: not read yet (a count's first page asks for 25 to learn them). ${rules}`;
  }
  const kept = Math.ceil(((q.limit ?? 0) * q.reservePct) / 100);
  return (
    `${fmt(q.remaining)} of ${fmt(q.limit)} Clay search results are left this period${q.resetsAt ? ` (it resets on ${day(q.resetsAt)})` : ""}. ` +
    `${fmt(kept)} are always kept back. ${rules}`
  );
}

/**
 * Why Count matches can't go now, in plain words (the first reason), or null: the count card not read; the switches
 * and the counts' own switch and client list; migration 166; the mode (the worker, its key or demo, and its heartbeat
 * listing clay_count); Clay's pause; the plan not read, or its blockers; a count or a pull of this kind going (one
 * slot a client and kind); the disk line; the reserve (the check-in past the room above it).
 */
export function countRefusal({
  setup,
  mode,
  quota: q,
  runs,
  count,
}: {
  setup: ClaySearchSetup;
  mode: ClayMode;
  quota: ClayQuotaView | null;
  runs: ClayRunView[];
  count: Pick<ClayCountView, "status"> | null;
}): string | null {
  const c = setup.count;
  if (!c) return setup.countError ? `The count could not be read: ${setup.countError}` : "The count could not be read.";
  const n = c.numbers.check_in;
  const tooBig = q?.known && q.largest != null && n > q.largest;
  return (
    c.blocked?.error ??
    (!c.migrated ? "Clay counts need migration 166, which is not applied yet." : null) ??
    (!c.modes[mode].ready ? c.modes[mode].why : null) ??
    (q?.pause ? pauseWords(q.pause) : null) ??
    (setup.planError ? `The plan could not be read: ${setup.planError}` : null) ??
    (setup.plan?.blockers.length ? setup.plan.blockers.join(" ") : null) ??
    (isCountOpen(count) ? "A count for this client is going. Cancel it or let it finish first." : null) ??
    (runs.some(isOpen) ? "A pull for this client is going, and a count shares its one slot. Cancel the pull or let it finish first." : null) ??
    c.disk.why ??
    (tooBig
      ? `A count that reads ${fmt(n)} before it stops to ask would leave under ${q?.reservePct}% of Clay's search results for this period. The most a count can read now is ${fmt(q?.largest)}.`
      : null)
  );
}

/** The question Count matches asks first. */
export function countConfirm({ tag, kind, mode, numbers: n }: { tag: string; kind: ClayCountView["kind"]; mode: ClayMode; numbers: { check_in: number; ceiling: number } }): string {
  const what = kind === "people" ? "people in its places" : "companies";
  const madeUp = mode === "demo" ? " (made up)" : "";
  const most = n.check_in >= n.ceiling ? `at most ${fmt(n.ceiling)}` : `up to ${fmt(n.check_in)} before it asks you, and at most ${fmt(n.ceiling)} in all`;
  return (
    `Count every match of ${tag}'s ${what} on Clay${madeUp}? Each match Clay returns is one of this period's search results (${most}), ` +
    `whether or not ${tag} already has it. Nothing is added to ${tag}'s tables.`
  );
}

/** How long a count has been at it, in words: "less than a minute so far", "2 minutes so far", "1 hour 5 minutes so far". */
export function countSoFarWords(startedAt: string | null | undefined, now: number = Date.now()): string | null {
  if (!startedAt) return null;
  const m = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60_000));
  if (!Number.isFinite(m)) return null;
  if (m < 1) return "less than a minute so far";
  if (m < 60) return `${plural(m, "minute")} so far`;
  const h = Math.floor(m / 60);
  return `${plural(h, "hour")}${m % 60 ? ` ${plural(m % 60, "minute")}` : ""} so far`;
}

/** Where a count's records landed, in words, after its head (new, in the tables, the same as another match, and the rest). */
function landedParts(v: ClayCountView, tag: string): string[] {
  const c = v.card;
  return [
    `${fmt(c.counted)} new to ${tag}`,
    c.in_tables ? `${fmt(c.in_tables)} already in ${tag}'s tables` : "",
    c.web ? `${fmt(c.web)} sharing a web address with another match` : "",
    c.person ? `${fmt(c.person)} the same person as another match` : "",
    c.seen_before ? `${fmt(c.seen_before)} from an earlier Clay pull` : "",
    c.over_room ? `${fmt(c.over_room)} past ${c.per_company ? fmt(c.per_company) : "the people"} at one company` : "",
    c.no_company ? `${fmt(c.no_company)} with no company` : "",
    c.no_id ? `${fmt(c.no_id)} with no Clay id` : "",
  ].filter(Boolean);
}

/** Whether Clay has more for a count going: it has read something and a search is still to end. */
function countHasMore(v: ClayCountView): boolean {
  if (v.status !== "running" || !(v.card.used > 0)) return false;
  for (let i = 0; i < v.queries; i++) if (!v.ended?.[String(i)]) return true;
  return false;
}

/**
 * A count going, in one line (C10 step 4): "Counting: 4,100 found so far · 3,950 new to TAG · 150 already in TAG's
 * tables · Clay has more · 2 minutes so far"; queued, "Queued", what it has so far if it was put back in the queue.
 */
export function countLiveWords(v: ClayCountView, tag: string, now: number = Date.now()): string {
  const head = v.status === "running" ? "Counting" : "Queued";
  if (v.status !== "running" && !(v.card.used > 0)) return `${head}: the worker starts it within a minute or so.`;
  const parts = [`${fmt(v.card.matches)} found so far`, ...landedParts(v, tag), countHasMore(v) ? "Clay has more" : "", countSoFarWords(v.started_at, now) ?? ""];
  return `${head}: ${parts.filter(Boolean).join(" · ")}`;
}

/**
 * A count's searches by job type (Find People in its places: each role's searches, in the client's order) or by search
 * (Find Companies with more than one), in one line: each one's results read, then "(all)" once its searches ended with
 * Clay having no more ("Clay had no more" when results may be missing), "so far, Clay has more" while it is read,
 * "Clay has more" when it was cut short, "next" for the next one while the count goes and "not read yet" after it
 * ("not read" once it has stopped). Null with a single search or job type, or before its first page.
 */
export function countBySearchWords(v: ClayCountView): string | null {
  if (!v.read && !v.ended) return null;
  const roles = v.kind === "people" && Array.isArray(v.query_roles) && v.query_roles.length === v.queries ? v.query_roles : null;
  const groups: Array<{ name: string; at: number[] }> = [];
  for (let i = 0; i < v.queries; i++) {
    const key = roles ? roles[i]?.role ?? null : String(i);
    if (key === null) return null;
    let g = groups.find((x) => x.name === (roles ? roles[i]?.label || key.replace(/_/g, " ") : `search ${i + 1}`));
    if (!g) groups.push((g = { name: roles ? roles[i]?.label || key.replace(/_/g, " ") : `search ${i + 1}`, at: [] }));
    g.at.push(i);
  }
  if (groups.length < 2) return null;
  const open = isCountOpen(v);
  const missing = v.card.missing > 0;
  let nextSaid = false;
  const parts = groups.map((g) => {
    const read = g.at.reduce((n, i) => n + (Number(v.read?.[String(i)]) || 0), 0);
    const name = g.name.charAt(0).toUpperCase() + g.name.slice(1);
    const endedOf = (i: number) => v.ended?.[String(i)] ?? null;
    if (g.at.every((i) => endedOf(i) === "no_more_results")) return missing ? `${name} ${fmt(read)}, Clay had no more` : `${name} ${fmt(read)} (all)`;
    if (open && g.at.includes(v.query_at)) return read > 0 ? `${name} ${fmt(read)} so far, Clay has more` : `${name}: reading now`;
    if (read > 0 || g.at.some((i) => endedOf(i) !== null)) return `${name} ${fmt(read)}, Clay has more`;
    if (!open) return `${name}: not read`;
    if (!nextSaid) {
      nextSaid = true;
      return `${name}: next`;
    }
    return `${name}: not read yet`;
  });
  return `${roles ? "By job type" : "By search"}: ${parts.join(" · ")}`;
}

/**
 * A count once it has stopped, in one line: "6,242 companies match · 5,982 new to TAG · ..." when every search was
 * read to its end with nothing missing, else "At least N match · ..." (it stopped early, or a search ended at a limit
 * Clay stopped it at, or results may be missing), then where each record landed.
 */
export function countResultWords(v: ClayCountView, tag: string): string {
  const c = v.card;
  const head = c.exact
    ? `${fmt(c.matches)} ${nounOf(v.kind, c.matches)} ${c.matches === 1 ? "matches" : "match"}`
    : `At least ${fmt(c.matches)} ${nounOf(v.kind, c.matches)} ${c.matches === 1 ? "matches" : "match"}`;
  return [head, ...landedParts(v, tag)].join(" · ");
}

/**
 * Results Clay returned that were not new records: the same record again (a person under a second job type, or a
 * search Clay dropped read again from the top) or twice on one page. Counted once here, but Clay counted each one.
 */
export function countAgainWords(v: ClayCountView): string | null {
  const c = v.card;
  const n = c.same_record + c.twice;
  if (!n) return null;
  const these = v.queries > 1 ? `these ${fmt(v.queries)} searches` : "this search";
  const why =
    v.kind === "people" && !c.dropped.length && v.queries > 1
      ? "came back under a second job type"
      : c.dropped.length
        ? "came back a second time (read again after Clay dropped a search, or in a second search)"
        : "came back a second time";
  return `Clay returned ${plural(c.fetched, "result")} for ${these}. ${fmt(n)} ${nounOf(v.kind, n)} ${why}. They're counted once here, but Clay counted each one.`;
}

/** A count's search by name: a people count's job type ("the Owner or CEO search"), else "search N" (or "the search"). */
function countSearchNameOf(v: ClayCountView, q: number): string {
  const label = v.kind === "people" ? v.query_roles?.[q]?.label : null;
  if (label) return `the ${label} search`;
  return v.queries > 1 ? `search ${fmt(q + 1)}` : "the search";
}

/**
 * The searches Clay dropped (404) and that were read again from the top: each with what it had read then. A search a
 * count stopped at instead (its stop code remake) is in its stop words.
 */
export function countDroppedWords(v: ClayCountView): string[] {
  const what = v.kind === "people" ? "people" : "companies";
  return v.card.dropped
    .filter((d) => !(v.card.stop_code === "remake" && d.query === v.query_at))
    .map(
      (d) =>
        `Clay dropped ${countSearchNameOf(v, d.query)} after ${fmt(d.read)} ${what}. It was started again from the top, so Clay counted what it returned again. Each is still counted once here.`
    );
}

/** The results a count used and those left: "Counted on 16 December 2026. This count used 6,242 Clay search results; 967,541 are left this period." */
export function countUsedWords(v: ClayCountView, q: ClayQuotaView | null | undefined): string {
  const c = v.card;
  const lost = c.lost ? ` (and possibly ${fmt(c.lost)} more, in answers that were lost)` : "";
  const left = q?.known && q.remaining != null ? `; ${fmt(q.remaining)} are left this period` : "";
  const used = `${plural(c.fetched, "Clay search result")}${lost}${left}`;
  return isCountOpen(v) ? `So far this count has used ${used}.` : `Counted on ${day(v.finished_at ?? v.created_at)}. This count used ${used}.`;
}

/** The check-in's question, with the ceiling Keep counting raises it to (the setting now). */
export function countCheckInWords(v: ClayCountView, ceiling: number): string {
  return (
    `At least ${fmt(v.card.matches)} match so far, and Clay has more. Going on uses one more Clay search result for each match, up to ` +
    `${fmt(ceiling)} in all. Clay doesn't say how long it keeps a search: if it has dropped this one, counting starts it again from the top and ` +
    `those results count again. What was counted stays in the list either way.`
  );
}

/** A time of day, in the person's own clock: "3:15 PM". */
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/**
 * Why a count going waits, or null: Clay paused after a 402 ("Waiting: ..." in its pause's words), or a slice that
 * failed and is tried again later ("Waiting: <why>. Trying again at 3:15 PM (try 3 of 12).").
 */
export function countWaitWords(v: ClayCountView): string | null {
  if (!isCountOpen(v)) return null;
  if (v.waiting?.why) return `Waiting: ${v.waiting.why}`;
  const t = v.card.tries;
  if (t.failed > 0 && v.last_error) {
    return `Waiting: ${v.last_error.trim().replace(/[.\s]+$/, "")}. Trying again at ${timeOf(v.next_try_at)} (try ${fmt(t.failed + 1)} of ${fmt(t.most)}).`;
  }
  return null;
}

/**
 * What the card offers a count that has stopped (the route decides, in words, whether it may): Keep counting and Stop
 * here at its check-in; Continue counting where something is left to read and the most it may read is not used up
 * ("Continue counting anyway" after Clay dropped a search it had read much of); nothing once every search was read to
 * its end, or while it goes. `ceiling`: the setting now (Continue after Stop here, or at the ceiling, reads on to it).
 */
export function countNext(v: ClayCountView, ceiling: number): { keep: boolean; stop: boolean; cont: string | null } {
  const none = { keep: false, stop: false, cont: null };
  if (isCountOpen(v) || v.query_at >= v.queries) return none;
  const c = v.card;
  if (v.status === "stopped" && c.stop_code === "check_in") return { keep: true, stop: true, cont: null };
  if (c.stop_code === "by_you" || c.stop_code === "ceiling") return ceiling > c.used ? { ...none, cont: "Continue counting" } : none;
  if (c.used >= c.most) return none;
  return { ...none, cont: c.stop_code === "remake" ? "Continue counting anyway" : "Continue counting" };
}

/** The question Keep counting or Continue counting asks first. */
export function countContinueConfirm(v: ClayCountView, { keep, ceiling }: { keep: boolean; ceiling: number }): string {
  const c = v.card;
  if (c.stop_code === "remake") {
    const read = c.dropped.find((d) => d.query === v.query_at)?.read ?? 0;
    return `Continue counting anyway? Clay dropped this search, so it is read again from the top: about ${fmt(read)} of Clay's search results are used again, and every match after them costs one more.`;
  }
  const most = keep || c.stop_code === "by_you" || c.stop_code === "ceiling" ? ceiling : c.most;
  return `${keep ? "Keep counting" : "Continue counting"}? It reads on from where it stopped, one more Clay search result for each match, up to ${fmt(most)} in all.`;
}

/** The question Cancel asks first, for a count. */
export const COUNT_CANCEL_CONFIRM =
  "Cancel this count? Nothing more is asked of Clay. A page Clay already answered is still read into the list, what was counted stays there, and Continue counting reads on later.";

/** The examples' columns, by kind: a company as its row would hold it, a person by the job they were matched on. */
export const COUNT_EXAMPLE_COLUMNS: Record<ClayCountView["kind"], ReadonlyArray<{ key: string; label: string }>> = {
  companies: [
    { key: "name", label: "Company" },
    { key: "website", label: "Website" },
    { key: "office", label: "Head office" },
    { key: "employees", label: "Employees" },
    { key: "industry", label: "Industry" },
  ],
  people: [
    { key: "name", label: "Name" },
    { key: "title", label: "Job title" },
    { key: "company", label: "Company" },
    { key: "place", label: "Lives in" },
  ],
};

/** The examples' heading, or null with none. */
export function countExamplesHead(v: ClayCountView): string | null {
  if (!v.examples?.length) return null;
  return `Examples from the count, ${fmt(v.examples.length)} of the ${fmt(v.card.counted)} new. They are kept in our own list, so reading them used no Clay search result.`;
}

/**
 * What adding one new record costs, from one client's December 2026 rows (C10's plan: its measured costs per Clay result,
 * the people's with the company rows built for them, turned per new record, and the database's own memory of each row
 * added): OpenAI dollars, paid email-finder and checker calls, kB of database space (WAL aside) and worker-hours a
 * thousand. `leftOut`: about how many new ones never became leads on those rows, and why. Estimates only: vendor prices
 * aren't recorded, and every client's rows differ.
 */
export const ADD_ESTIMATE: Record<ClayCountView["kind"], { openaiUsd: number; paidCalls: number; kb: number; hoursPer1000: number; leftOut: string }> = {
  companies: { openaiUsd: 0.0401, paidCalls: 1.16, kb: 74.7, hoursPer1000: 0.34, leftOut: "about 1 in 6 new companies was left out by the client's rules or had no working website" },
  people: { openaiUsd: 0.0276, paidCalls: 2.53, kb: 67.3, hoursPer1000: 0.32, leftOut: "about 1 in 3 new people was left out by the client's rules or was already in the database" },
};

/** A number as an estimate says it: whole under 100, else to two figures (6,927 is 6,900; 42,922 is 43,000). */
export function aboutNumber(x: number): number {
  const n = Math.round(Math.max(0, x));
  if (n < 100) return n;
  const p = 10 ** (String(n).length - 2);
  return Math.round(n / p) * p;
}

/** Dollars, space and time as an estimate says them. */
const aboutUsd = (x: number) => (x < 1 ? "under $1" : `about $${fmt(aboutNumber(x))}`);
const aboutSpace = (kb: number) => {
  const gb = kb / 1e6;
  if (gb >= 10) return `about ${fmt(aboutNumber(gb))} GB`;
  if (gb >= 0.1) return `about ${(Math.round(gb * 10) / 10).toLocaleString("en-US")} GB`;
  return `about ${fmt(Math.max(1, aboutNumber(kb / 1e3)))} MB`;
};
const aboutTime = (hours: number) => {
  if (hours < 1) return `about ${plural(Math.max(1, Math.round(hours * 60)), "minute")}`;
  return `about ${plural(aboutNumber(hours), "hour")}`;
};

/**
 * The Add estimate for what a count found new and is still in its list, marked as an estimate: what each new company or
 * person would then go through, and about how much OpenAI, how many paid finder and checker calls, how much database
 * space and how long of the worker that is (ADD_ESTIMATE); for people, the companies they work at that the client
 * doesn't have yet (read from what is left in the list), which would be added too. Since step 5 an add takes records
 * out of the list, so it prices `left`, what is left in the list (addLeftOf: read for this count), and every record the
 * count found new only while that is not read. Null with nothing new, or nothing left.
 */
export function countAddEstimateWords(v: ClayCountView, tag: string, left: number | null = null): string | null {
  const n = left ?? v.card.counted;
  if (!n) return null;
  // Fewer left than the count found new: some were added (or taken by a pull since), and the words say which these are.
  const what = n < v.card.counted ? " left in the count's list" : "";
  const e = ADD_ESTIMATE[v.kind];
  const costs = `${aboutUsd(n * e.openaiUsd)} of OpenAI, about ${fmt(aboutNumber(n * e.paidCalls))} paid email-finder and checker calls, ${aboutSpace(n * e.kb)} of database space and ${aboutTime((n * e.hoursPer1000) / 1000)} of the worker`;
  const later = "Adding them uses no more Clay search results.";
  if (v.kind === "people") {
    const cos = v.companies?.new
      ? ` They work at about ${fmt(v.companies.new)} ${v.companies.new === 1 ? "company" : "companies"} ${tag} doesn't have yet, which would be added too.`
      : "";
    return (
      `If the ${plural(n, "new person", "new people")}${what} were added:${cos} Each new person gets the free database check first, then the email finders: ` +
      `from one client's December rows that is ${costs}. On those rows ${e.leftOut}. These are estimates. ${later}`
    );
  }
  return (
    `If the ${plural(n, "new company", "new companies")}${what} were added, each would go through the usual steps: website, general emails and decision ` +
    `makers. From one client's December rows that is ${costs}. On those rows ${e.leftOut}. These are estimates. ${later}`
  );
}

/** Run 2's free count (Find People at its companies): read from the client's own tables, no Clay search result used. */
export function atFreeCountWords(at: Pick<ClayAtCompaniesView, "counts" | "askedMost">, tag: string): string | null {
  if (!at.counts) return null;
  const k = at.counts.ready;
  return (
    `${fmt(k)} of ${tag}'s companies ${k === 1 ? "has" : "have"} no good lead yet and ${k === 1 ? "qualifies" : "qualify"} now. Asking Clay about them uses about one ` +
    `result for every four companies (the pilot client's). One pull asks about at most ${fmt(at.askedMost)} of them. This number is free: it is read from ` +
    `${tag}'s own tables, with no Clay search result used.`
  );
}

// ── Add from the count (C10 step 5) ─────────────────────────────────────────

/** Is an add going (queued or running)? */
export const isAddOpen = (a: Pick<ClayAddView, "status"> | null | undefined) => Boolean(a) && (a?.status === "queued" || a?.status === "running");

/** The add's tries before it ends in error (runs.mjs PULL_ATTEMPTS: an add backs off as a pull does). */
export const ADD_TRIES = 6;

/** The add buttons for what is left in the count's list: Add all, and on Find Companies Add N now when more than N is left. */
export function addButtons(kind: ClayCountView["kind"], left: number | null, some: number): Array<{ size: number | null; label: string }> {
  if (!left || left < 1) return [];
  const out: Array<{ size: number | null; label: string }> = [{ size: null, label: `Add all ${fmt(left)}` }];
  if (kind === "companies" && left > some) out.push({ size: some, label: `Add ${fmt(some)} now` });
  return out;
}

/**
 * What is left in a count's list as the sheet's setup read it (what Add all takes now), or null when it was not read
 * for this count: not in time, while the count was going, or for another count. The poll can show a newer count than
 * the one the setup read, and the setup is read again only when an add ends or nothing is going, so a number read for
 * one count never names another's.
 */
export function addLeftOf(setup: ClaySearchSetup, count: Pick<ClayCountView, "id"> | null): number | null {
  const c = setup.count;
  return c?.latest && count && c.latest.id === count.id ? c.add.left : null;
}

/**
 * Why Add can't go now, in plain words (the first reason), or null: the count card not read; the switches and the
 * counts' own; migration 166; the worker and its heartbeat listing clay_add; the count still going; an add of this kind
 * going (one a client and kind); the disk line; nothing left in the count's list (or not read in time, or not read for
 * this count: addLeftOf).
 */
export function addRefusal({
  setup,
  count,
  add,
}: {
  setup: ClaySearchSetup;
  count: Pick<ClayCountView, "id" | "status"> | null;
  add: Pick<ClayAddView, "status"> | null;
}): string | null {
  const c = setup.count;
  if (!c) return setup.countError ? `The count could not be read: ${setup.countError}` : "The count could not be read.";
  const left = addLeftOf(setup, count);
  return (
    c.blocked?.error ??
    (!c.migrated ? "Adding needs migration 166, which is not applied yet." : null) ??
    c.add.why ??
    (!count ? "Nothing is counted yet: count first, then add." : null) ??
    (isCountOpen(count) ? "This count is still going. Add what it counted once it stops." : null) ??
    (isAddOpen(add) ? "An add for this client is going. Stop it or let it finish first." : null) ??
    c.add.disk ??
    (left === null
      ? "What is left in the count's list could not be read in time. Read the sheet again in a minute."
      : left < 1
        ? "Nothing is left in this count's list: every record it counted has a row now."
        : null)
  );
}

/** The question Add asks first: how many, into which table, what it uses and what it starts. */
export function addConfirm({ tag, kind, size, left }: { tag: string; kind: ClayCountView["kind"]; size: number | null; left: number }): string {
  const n = size === null ? left : Math.min(size, left);
  const head = size === null ? `all ${fmt(n)}` : fmt(n);
  if (kind === "people") {
    return (
      `Add ${head} new ${n === 1 ? "person" : "people"} to ${tag}'s People table? This uses no Clay search results. A person's company is added ` +
      `too when ${tag} doesn't have it yet. Each new person gets the free database check first, then the email finders, which cost OpenAI and ` +
      `paid finder and checker calls (see the estimate). People are added 500 at a time while the People and Companies tables have fewer than ` +
      `2,000 rows still to work, and adding pauses if the database is nearly full.`
    );
  }
  return (
    `Add ${head} new ${n === 1 ? "company" : "companies"} to ${tag}'s Companies table? This uses no Clay search results. Each one then goes ` +
    `through the usual steps (website, general emails and decision makers), which cost OpenAI and paid finder and checker calls (see the ` +
    `estimate). Companies are added 500 at a time while the table has fewer than 2,000 rows still to work, and adding pauses if the database ` +
    `is nearly full.`
  );
}

/** Stop adding's question. */
export const ADD_STOP_CONFIRM =
  "Stop adding? Nothing more is added. What was added stays in the table and is worked, and the rest stays counted: Add takes it later.";

/** The records an add takes, as its words count them: Add all, what was left when it started; Add N, its size. */
export const addTarget = (a: Pick<ClayAddView, "all" | "left" | "size_requested">) => (a.all ? a.left : a.size_requested);

/**
 * An add's progress in words: "Adding: 2,000 of 5,982 added · 1,210 through their first steps · 12 skipped (they
 * reached ABC's tables after the count)", with people past the room at their company now, records with nothing kept,
 * and for people the company rows built for them.
 */
export function addLiveWords(a: ClayAddView, tag: string): string {
  const c = a.card;
  const parts = [`Adding: ${fmt(c.written)} of ${fmt(addTarget(a))} added`];
  if (a.worked !== null && c.written > 0) parts.push(`${fmt(a.worked)} through their first steps`);
  if (c.held) parts.push(`${fmt(c.held)} skipped (they reached ${tag}'s tables after the count)`);
  if (c.over_room) parts.push(`${fmt(c.over_room)} past the people a company holds now`);
  if (c.skipped) parts.push(`${fmt(c.skipped)} with no record kept`);
  if (a.kind === "people" && c.companies_made) parts.push(`${plural(c.companies_made, "company row")} built for them`);
  return parts.join(" · ");
}

/** Why an add waits (its tables have no room yet, the disk line), or its last failed try, in words; null when neither. */
export function addWaitWords(a: ClayAddView): string | null {
  if (!isAddOpen(a)) return null;
  if (a.waiting?.why) return a.waiting.why;
  if (a.attempts > 0 && a.last_error) return `The last try failed (${a.last_error}). It tries again by itself (try ${a.attempts} of ${ADD_TRIES}).`;
  return null;
}

/** How an add ended, in words: its stop words (done or its size), stopped by you, a switch turned off, or failed. */
export function addResultWords(a: ClayAddView): string {
  const c = a.card;
  if (a.status === "cancelled") {
    return `You stopped adding: ${fmt(c.written)} added of ${fmt(c.taken)} taken from the count's list. The rest stays counted, and Add takes it later.`;
  }
  if (a.status === "error") {
    return `Adding failed${a.last_error ? ` (${a.last_error})` : ""}: ${fmt(c.written)} added. The rest stays counted, and Add takes it later.`;
  }
  return a.stop_reason ?? `${fmt(c.written)} added.`;
}
