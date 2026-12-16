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

import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";
import type { ClayAtCompaniesView, ClayMode, ClayQuotaView, ClayRunView, ClaySearchSetup, ClayWho } from "./types";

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
 * time, run 1 or run 2), the size, and the reserve. Run 1's reasons, words and order are as before the choice.
 */
export function startRefusal({
  setup,
  who,
  mode,
  size,
  quota: q,
  runs,
}: {
  setup: ClaySearchSetup;
  who: ClayWho;
  mode: ClayMode;
  size: number;
  /** The allowance of the mode chosen. */
  quota: ClayQuotaView | null;
  runs: ClayRunView[];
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
