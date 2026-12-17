// The lead run pages' plain words: what each status means, and each step's
// counts (scripts/lib/client-runs/tally.mjs) and preview plan
// (scripts/lib/client-runs/advance.mjs previewRun) as sentences, grouped the
// way the run page shows them: what it found, what was skipped because we
// already had it, what the client's rules left out, what went into campaigns,
// what is still waiting, and what failed or was held back. It also names each
// step (STEP_LABELS): the worker writes no step label, so a text it keeps
// names a step by its key in braces and stepWords puts the label in its place.
// The two LinkedIn steps are Clay's own search since step 4 of the Clay work
// (2026-12-14): "Find People from LinkedIn (Clay)" and "Find Companies from
// LinkedIn (Clay)", the labels the Clay tab and the worker's deliveries use
// (CLAY_LABELS); they count Clay search results, never AI Ark credits.
// No imports but types and the Clay labels (constants): client components and
// the tests read it.

import { CLAY_LABELS } from "../../../scripts/lib/clay/labels.mjs";
import type {
  ClientRunMode,
  ClientRunStatus,
  ClientRunStepKey,
  ClientRunStepStatus,
  ClientRunTotals,
  ClientRunTrigger,
  IssueOwner,
  StepPlan,
} from "./types";

export const fmt = (n: number | null | undefined) => Math.round(Number(n ?? 0)).toLocaleString("en-US");
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${Math.round(n) === 1 ? one : many}`;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : 0);
export const credits = (n: number | null | undefined) =>
  `${Number(n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 1 })} credit${Number(n ?? 0) === 1 ? "" : "s"}`;
export const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "Dec 12, 3:04 PM". */
export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
}

/** "just now", "12 min ago", "3 h ago", "2 days ago". */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const min = Math.max(0, Math.round((now - t) / 60_000));
  if (min < 1) return "just now";
  if (min < 90) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** A batch day (YYYY-MM-DD) as "Dec 1". */
export function day(ymd: string | null | undefined): string {
  if (!ymd) return "";
  const d = new Date(`${ymd}T00:00:00Z`);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : ymd;
}

/** "in 4 min", "in 2 h", or "now" for a time that has passed. */
export function inTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const min = Math.round((t - now) / 60_000);
  if (min < 1) return "now";
  return min < 90 ? `in ${min} min` : `in ${Math.round(min / 60)} h`;
}

export const RUN_STATUS_LABEL: Record<ClientRunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  finishing: "Finishing",
  done: "Done",
  stopped: "Stopped",
  error: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
};

/** What each run status means, for its badge's hover. */
export const RUN_STATUS_HINT: Record<ClientRunStatus, string> = {
  queued: "Made, not started yet: the worker starts it at its next look (about once a minute).",
  running: "At least one step is going.",
  waiting: "Nothing is going: a step waits for something that clears by itself. It is tried again on its own.",
  finishing: "Every paid step is over. The run waits for its rows and its push, then closes.",
  done: "Closed. Its numbers no longer change.",
  stopped: "Closed early: lead runs or its trigger were switched off.",
  error: "Closed with an error.",
  cancelled: "Cancelled by a person. Nothing more was bought after that.",
  skipped: "Never started.",
};

/**
 * What the run pages call each step (client_run_steps.step). The labels live here, on the screens' side: the
 * worker names a step by its key in braces ("{people_linkedin}", stepRef in scripts/lib/client-runs/advance.mjs)
 * in the texts it keeps, so a step's name on screen never has to be written by the worker (D2). The two LinkedIn
 * steps are the Clay tab's two Clay searches, named as the Clay tab names them.
 */
export const STEP_LABELS: Record<ClientRunStepKey, string> = {
  people_aiark: "AI Ark people search",
  people_linkedin: CLAY_LABELS.people,
  companies_aiark: "AI Ark company search",
  companies_linkedin: CLAY_LABELS.companies,
  companies_maps: "Google Maps places",
  decision_makers: "Decision makers at the run's companies",
  general_emails: "General emails",
  push: "Into the client's campaigns",
};

/** The steps that spend AI Ark credits, each from its share of the run's budget (advance.mjs PAID_STEPS). */
export const PAID_STEP_KEYS: readonly ClientRunStepKey[] = ["people_aiark", "companies_aiark", "decision_makers"];
/** The Clay steps: they spend Clay search results, never AI Ark credits (settings.mjs CLAY_STEPS). */
export const CLAY_STEP_KEYS: readonly ClientRunStepKey[] = ["people_linkedin", "companies_linkedin"];
/** Is this step one of the Clay steps? */
export const isClayStepKey = (step: string) => (CLAY_STEP_KEYS as readonly string[]).includes(step);

/** A step's label; anything that is not a step as it is. */
export function stepLabel(step: string): string {
  return Object.hasOwn(STEP_LABELS, step) ? STEP_LABELS[step as ClientRunStepKey] : step;
}

/**
 * A text the worker kept (a run's note, a step's reason or log line, a needs-attention line) with each step it
 * names by key ("Running: {people_aiark}, {companies_linkedin}.") in its label. Braces around anything that is
 * not a step stay as they are.
 */
export function stepWords(text: string): string;
export function stepWords(text: string | null): string | null;
export function stepWords(text: string | null): string | null {
  return text === null ? null : text.replace(/\{([a-z_]+)\}/g, (whole, key: string) => (Object.hasOwn(STEP_LABELS, key) ? STEP_LABELS[key as ClientRunStepKey] : whole));
}

export const STEP_STATUS_LABEL: Record<ClientRunStepStatus, string> = {
  pending: "Not started",
  waiting: "Waiting",
  running: "Running",
  done: "Done",
  skipped: "Skipped",
  stopped: "Stopped",
  error: "Failed",
  needs_person: "Needs a person",
  cancelled: "Cancelled",
};

export const TRIGGER_LABEL: Record<ClientRunTrigger, string> = {
  run_now: "Run now",
  scheduled: "1st/15th batch",
  onboarding: "Onboarding",
  pull: "Pull",
};

export const MODE_LABEL: Record<ClientRunMode, string> = { preview: "Preview", live: "Live" };

/**
 * What Run now says when the client has a run open already (one open run per client, of any trigger: a pull from
 * the Clay tab holds it as a lead run does), so nothing new was started. `going`: the dialog's line above the run.
 */
export function alreadyOpenWords(run: { tag: string; trigger: ClientRunTrigger; mode: ClientRunMode }): { error: string; going: string } {
  if (run.trigger === "pull") {
    return {
      error: `${run.tag} has a pull going (from the Clay tab), so nothing new was started: one run per client at a time.`,
      going: `${run.tag} has a pull going (from the Clay tab).`,
    };
  }
  return run.mode === "preview"
    ? {
        error: `A preview of ${run.tag}'s lead run is being planned, so nothing new was started. It is ready within about a minute.`,
        going: `A preview of ${run.tag}'s lead run is being planned.`,
      }
    : { error: `${run.tag} already has a lead run going, so nothing new was started: one run per client at a time.`, going: `${run.tag} already has a lead run going.` };
}

export const OWNER_LABEL: Record<IssueOwner, string> = { you: "For you", our_team: "With our team", vendor: "Waiting on a vendor" };

/** An engine run's status (AI Ark tab pulls, company pulls, people runs, push batches), in a few words. */
export const ENGINE_STATUS_LABEL: Record<string, string> = {
  queued: "queued",
  running: "going",
  looked: "waiting for a Buy click",
  done: "done",
  stopped: "stopped",
  error: "failed",
  cancelled: "cancelled",
  pending: "waiting to be sent",
  gathering: "gathering its leads",
  scoring: "fit scoring first",
  processing: "sending",
  complete: "sent",
};

export const WOULD_LABEL: Record<NonNullable<StepPlan["would"]>, string> = {
  start: "Would start",
  skip: "Would be skipped",
  wait: "Would wait",
  needs_person: "Would need a person",
  watch: "Watched",
};

/** A badge's look for each status. */
export type Tone = "success" | "warning" | "destructive" | "secondary" | "tinted" | "outline";
export const RUN_STATUS_TONE: Record<ClientRunStatus, Tone> = {
  queued: "secondary",
  running: "tinted",
  waiting: "warning",
  finishing: "tinted",
  done: "success",
  stopped: "warning",
  error: "destructive",
  cancelled: "outline",
  skipped: "outline",
};
export const STEP_STATUS_TONE: Record<ClientRunStepStatus, Tone> = {
  pending: "secondary",
  waiting: "warning",
  running: "tinted",
  done: "success",
  skipped: "outline",
  stopped: "warning",
  error: "destructive",
  needs_person: "destructive",
  cancelled: "outline",
};

/** The company outcomes (scripts/lib/enrich/company-template-v2.mjs), by the group the run page lists them in. */
const OUTCOME_GROUP: Record<string, keyof StepLines> = {
  "Outside the client's area": "notUsed",
  "Excluded by the client's rules": "notUsed",
  "A large company (brand list)": "notUsed",
  "No inclusion keyword matched": "notUsed",
  "Stopped by the client's filters": "notUsed",
  "On the never-contact list": "notUsed",
  // C6 (migration 164): another row of the client is the company's own row, and this one makes no paid step.
  "Duplicate of another row": "alreadyHad",
  "General inbox already in the database": "alreadyHad",
  "People already in the database": "alreadyHad",
  "Already in the database": "alreadyHad",
  "General emails sent to checks": "found",
  // C8: the Facebook steps' outcomes (for the clients on the Facebook emails switch).
  "Facebook email sent to checks": "found",
  "Facebook page not this location's": "found",
  "No email on its Facebook page": "found",
  "No Facebook page found": "found",
  "General and people emails": "found",
  "Has a general email": "found",
  "Has people emails": "found",
  "No working website": "found",
  // C7 (migration 164): the company's general email was searched within the days, with nothing found, so not again.
  "Searched before, nothing found": "alreadyHad",
  "No general email found": "found",
  "Not worked yet": "waiting",
};

/** The group a company outcome is listed in ("found" for one this page doesn't know). */
export const outcomeGroup = (outcome: string): keyof StepLines => OUTCOME_GROUP[outcome] ?? "found";
/** Whether this page knows the outcome (the tests check every outcome the pipeline writes). */
export const knownOutcome = (outcome: string) => Object.hasOwn(OUTCOME_GROUP, outcome);

/** A step's counts as sentences, by group. A group with nothing to say is empty. */
export interface StepLines {
  found: string[];
  alreadyHad: string[];
  notUsed: string[];
  campaigns: string[];
  waiting: string[];
  failed: string[];
}

export const LINE_GROUPS: Array<{ key: keyof StepLines; title: string }> = [
  { key: "found", title: "What it found" },
  { key: "alreadyHad", title: "Skipped: we already had it" },
  { key: "notUsed", title: "Left out by the client's rules" },
  { key: "campaigns", title: "Into the client's campaigns" },
  { key: "waiting", title: "Still waiting" },
  { key: "failed", title: "Failed or held back" },
];

/**
 * What a step's counts say, in plain words (the keys tally.mjs writes for
 * each step). A count of 0 says nothing.
 */
export function stepLines(step: ClientRunStepKey, counts: Record<string, unknown> | null | undefined): StepLines {
  const c = counts ?? {};
  const n = (k: string) => num(c[k]);
  const out: StepLines = { found: [], alreadyHad: [], notUsed: [], campaigns: [], waiting: [], failed: [] };
  const add = (group: keyof StepLines, count: number, text: string) => {
    if (count > 0) out[group].push(text);
  };
  // A Clay step's counts (tally.mjs marks them clay: true): Clay's results, never AI Ark credits. (A run made before the
  // Clay steps counted its LinkedIn steps as AI Ark engines: those counts are read as before, below.)
  if (c.clay === true && isClayStepKey(step)) {
    clayLines(step === "people_linkedin" ? "people" : "companies", n, c, add);
    return out;
  }
  switch (step) {
    case "people_aiark": {
      const pulls = n("pulls");
      add("found", n("pulled"), `${plural(n("pulled"), "person", "people")} pulled from AI Ark${n("with_email") ? `, ${fmt(n("with_email"))} with an email` : ""}${pulls > 1 ? ` (${fmt(pulls)} pulls)` : ""}.`);
      add("found", n("added"), `${plural(n("added"), "new lead")} added to the database.`);
      add("found", n("no_email"), `${plural(n("no_email"), "person", "people")} had no email at AI Ark${n("no_email_to_finders") ? `: ${fmt(n("no_email_to_finders"))} went to our email finders` : ""}.`);
      add("alreadyHad", n("already_in_database"), `${plural(n("already_in_database"), "person", "people")} already in our database, so not bought (checked before each buy).`);
      add("alreadyHad", n("bought_before"), `${plural(n("bought_before"), "person", "people")} bought by an earlier pull, so not bought again.`);
      add("alreadyHad", n("already_leads"), `${plural(n("already_leads"), "person was already a lead", "people were already leads")}, so not added again.`);
      add("notUsed", n("excluded_by_keyword"), `${plural(n("excluded_by_keyword"), "person", "people")} left out by the client's exclusion keywords.`);
      add("notUsed", n("wrong_size"), `${plural(n("wrong_size"), "person", "people")} at a company of the wrong size.`);
      add("waiting", n("going"), "The pull is still going.");
      add("waiting", n("waiting_to_add"), `${plural(n("waiting_to_add"), "person", "people")} waiting to be added as leads.`);
      add("waiting", n("adding"), `${plural(n("adding"), "person", "people")} being added now.`);
      add("failed", n("add_failed"), `${plural(n("add_failed"), "person", "people")} could not be added.`);
      break;
    }
    case "companies_aiark":
    case "companies_linkedin": {
      const parts = n("parts");
      add("found", n("pulled"), `${plural(n("pulled"), "company", "companies")} into the client's Companies table${parts > 1 ? ` in ${fmt(parts)} parts` : ""}.`);
      add("found", n("bought"), `${plural(n("bought"), "company", "companies")} returned by AI Ark (paid).`);
      add("found", n("passing"), `${plural(n("passing"), "company", "companies")} pass the client's rules.`);
      add("alreadyHad", n("copied_free"), `${plural(n("copied_free"), "company", "companies")} bought by an earlier pull, copied free.`);
      add("alreadyHad", n("bought_before"), `${plural(n("bought_before"), "company", "companies")} we had already were paid for again: AI Ark's lists couldn't leave them out.`);
      outcomeLines(c, add);
      add("waiting", n("going"), n("going") === 1 ? "A part of the pull is still going." : `${fmt(n("going"))} parts of the pull are still going.`);
      add("waiting", n("in_work"), `${plural(n("in_work"), "company", "companies")} still being worked (area, rules, website, general emails).`);
      add("failed", n("errors"), `${plural(n("errors"), "company", "companies")} stopped with an error (shown on the Clay tab).`);
      break;
    }
    case "people_linkedin":
    case "decision_makers": {
      add("found", n("companies"), `${plural(n("companies"), "company", "companies")} searched.`);
      add("found", n("looked"), `${plural(n("looked"), "person", "people")} looked at, ${fmt(n("picked"))} picked to buy.`);
      add("found", n("bought"), `${plural(n("bought"), "person", "people")} bought${n("with_email") ? `, ${fmt(n("with_email"))} with an email` : ""}.`);
      add("found", n("good_emails"), `${plural(n("good_emails"), "good email")} found.`);
      add("alreadyHad", n("copied_free"), `${plural(n("copied_free"), "person", "people")} bought by an earlier run, copied free.`);
      add("alreadyHad", n("companies_held_already"), `${plural(n("companies_held_already"), "company", "companies")} skipped: someone usable is held there already.`);
      add("waiting", n("going"), "The people run is still going.");
      add("waiting", n("in_work"), `${plural(n("in_work"), "person", "people")} still being worked (email checks and finders).`);
      break;
    }
    case "companies_maps": {
      add("found", n("deliveries"), `${plural(n("deliveries"), "delivery", "deliveries")} from the scraper app during the run: ${plural(n("places"), "place")}, ${plural(n("new_rows"), "new company", "new companies")}.`);
      add("alreadyHad", n("already_in_table"), `${plural(n("already_in_table"), "place")} already in the client's Companies table.`);
      break;
    }
    case "general_emails": {
      add("found", n("found"), `${plural(n("found"), "general email")} found at this run's companies, ${fmt(n("usable"))} usable.`);
      break;
    }
    case "push": {
      add("campaigns", n("handed_over"), `${plural(n("handed_over"), "new lead")} handed to the push${n("batches") ? ` in ${plural(n("batches"), "push batch", "push batches")}` : ""}.`);
      add("campaigns", n("sent"), `${plural(n("sent"), "lead")} in the client's campaigns (${fmt(n("new_leads"))} new, ${fmt(n("reused_leads"))} reused).`);
      add("alreadyHad", n("dropped"), `${plural(n("dropped"), "lead")} already in one of the client's pushes, so left out.`);
      add("waiting", n("waiting"), `${plural(n("waiting"), "lead")} waiting to be sent.`);
      add("failed", n("held"), `${plural(n("held"), "lead")} held back from the campaigns (see Needs attention).`);
      add("failed", n("held_at_cap"), `${plural(n("held_at_cap"), "lead")} held at the campaign cap.`);
      add("failed", Math.max(0, n("skipped") - n("held_at_cap")), `${plural(Math.max(0, n("skipped") - n("held_at_cap")), "lead")} skipped by the push.`);
      add("failed", n("failed"), `${plural(n("failed"), "lead")} could not be sent.`);
      break;
    }
  }
  return out;
}

type AddLine = (group: keyof StepLines, count: number, text: string) => void;

/** A company search's rows by what their first pass made of them, each outcome in its group. */
function outcomeLines(c: Record<string, unknown>, add: AddLine) {
  const outcomes = c.outcomes && typeof c.outcomes === "object" ? (c.outcomes as Record<string, unknown>) : {};
  for (const [o, v] of Object.entries(outcomes).sort((a, b) => num(b[1]) - num(a[1]))) {
    const k = num(v);
    if (o === "Not worked yet") add("waiting", k, `${plural(k, "company", "companies")} not worked yet.`);
    else add(outcomeGroup(o), k, `${o}: ${plural(k, "company", "companies")}.`);
  }
}

/**
 * A Clay step's counts (tally.mjs): the results Clay's search returned (each counts against the Clay workspace's
 * period), the new rows, what the client had already, what was left out, and the rows still to be worked.
 */
function clayLines(kind: "people" | "companies", n: (k: string) => number, c: Record<string, unknown>, add: AddLine) {
  const pulls = n("pulls");
  const [one, many] = kind === "people" ? ["person", "people"] : ["company", "companies"];
  add("found", n("results"), `${plural(n("results"), "result")} read from Clay's search${pulls > 1 ? ` (${fmt(pulls)} pulls)` : ""}, each counted against the Clay workspace's search results.`);
  if (kind === "people") {
    add(
      "found",
      n("written"),
      `${plural(n("written"), "new person", "new people")} into the client's People table${n("companies_made") ? `, with ${plural(n("companies_made"), "company row")} built from their jobs` : ""}.`
    );
    add("found", n("good_emails"), `${plural(n("good_emails"), "good email")} found.`);
  } else {
    add("found", n("written"), `${plural(n("written"), "new company", "new companies")} into the client's Companies table.`);
    add("found", n("passing"), `${plural(n("passing"), "company", "companies")} pass the client's rules.`);
  }
  // A pull's people step holds run 1 and run 2 (tally.mjs counts.phases): each one's own lines, after the step's.
  if (kind === "people") phaseLines(c.phases, add);
  add("alreadyHad", n("already_held"), `${plural(n("already_held"), one, many)} already in the client's table (from any source), so not written again.`);
  add("alreadyHad", n("seen_before"), `${plural(n("seen_before"), one, many)} from an earlier Clay pull of this client, so not written again.`);
  add("notUsed", n("over_room"), `${plural(n("over_room"), "person", "people")} past the people a company, so not written.`);
  if (kind === "companies") outcomeLines(c, add);
  add("waiting", n("going"), "The Clay pull is still going.");
  add("waiting", n("in_work"), `${plural(n("in_work"), one, many)} still being worked (${kind === "people" ? "email checks and finders" : "area, rules, website, general emails"}).`);
  add("waiting", n("held"), `${plural(n("held"), "person", "people")} held until the people release queues them (while the client is on people runs).`);
  add("failed", n("skipped"), `${plural(n("skipped"), "result")} skipped (no Clay id, twice on a page, or no company).`);
  add("failed", n("lost_results"), `${plural(n("lost_results"), "result")} possibly used by answers that were lost: counted, never written.`);
  add("failed", n("errors"), `${plural(n("errors"), "company", "companies")} stopped with an error (shown on the Clay tab).`);
}

/**
 * A pull's people step's two runs (tally.mjs clayPhaseCounts, present only when the step has a run-2 pull): run 1, the
 * people in the client's places; run 2, the people at its companies with no good lead yet, with the companies asked,
 * found at, settled with nobody, at another company (not written) and refused.
 */
function phaseLines(phases: unknown, add: AddLine) {
  if (!phases || typeof phases !== "object") return;
  const p = phases as Record<string, Record<string, unknown> | undefined>;
  const r1 = p.run1;
  const r2 = p.run2;
  if (r1) {
    const g = (k: string) => num(r1[k]);
    add("found", g("pulls"), `Run 1 · ${plural(g("results"), "result")} read, ${plural(g("written"), "new person", "new people")}${g("good_emails") ? `, ${plural(g("good_emails"), "good email")}` : ""}${g("going") ? " (still going)" : ""}.`);
  }
  if (r2) {
    const g = (k: string) => num(r2[k]);
    const bits = [
      `asked about ${plural(g("companies"), "company", "companies")}`,
      g("found") ? `someone new at ${fmt(g("found"))}` : null,
      g("settled") ? `${fmt(g("settled"))} settled with nobody found` : null,
      g("other_company") ? `${plural(g("other_company"), "person", "people")} at another company (not written)` : null,
      g("refused") ? `${plural(g("refused"), "web address", "web addresses")} refused by Clay` : null,
    ].filter(Boolean);
    add("found", g("pulls"), `Run 2 · ${bits.join(", ")}; ${plural(g("results"), "result")} read, ${plural(g("written"), "new person", "new people")}${g("good_emails") ? `, ${plural(g("good_emails"), "good email")}` : ""}${g("going") ? " (still going)" : ""}.`);
  }
}

const FILTERS_FROM: Record<string, string> = {
  saved: "the people filters saved on the AI Ark tab",
  // The one list order (P3): with nothing saved, a client on the switch uses its own Clay people lists.
  clay: "the client's own Clay people lists (it is on “Clay lists in AI Ark searches”)",
  cleaning: "the standard filters for cleaning clients",
  none: "no people filters",
};

/** A Clay step's preview plan (advance.mjs engineInputs), as sentences. */
function clayPlanLines(step: ClientRunStepKey, plan: StepPlan): string[] {
  const out: string[] = [];
  const people = step === "people_linkedin";
  const size = plan.size ?? 0;
  const cut = typeof plan.run_size === "number" && size < plan.run_size ? ` (the lead runs' ${fmt(plan.run_size)}, cut to the room above Clay's reserve)` : "";
  out.push(
    `Up to ${plural(size, "result")} from Clay's search${cut}, ${plural(plan.queries ?? 0, "query", "queries")}: ${
      people ? "people in the client's places, by role" : "companies with their head office in the client's places"
    }.`
  );
  out.push(
    typeof plan.room === "number"
      ? `${plural(plan.room, "Clay search result")} can be used now above the reserve; the pull never takes the workspace under it.`
      : "Clay's search results left are not read yet: the pull's first page asks for 25 to learn them."
  );
  if (plan.lists_from) out.push(plan.lists_from === "clay" ? "Uses the client's own Clay search lists." : "Uses the standard lists: the client has no Clay search lists of its own.");
  if (people && typeof plan.people_per_company === "number") out.push(`At most ${plural(plan.people_per_company, "person", "people")} a company.`);
  out.push("Spends Clay search results, no AI Ark credits.");
  for (const note of plan.notes ?? []) out.push(note);
  return out;
}

/** A preview's plan for one step, as sentences. */
export function planLines(step: ClientRunStepKey, plan: StepPlan | null | undefined): string[] {
  if (!plan) return [];
  if (isClayStepKey(step) && typeof plan.queries === "number") return clayPlanLines(step, plan);
  const out: string[] = [];
  const sized = typeof plan.size === "number";
  switch (step) {
    case "people_aiark":
      if (plan.searches) {
        out.push(
          sized
            ? `Up to ${plural(plan.size ?? 0, "person", "people")} from ${plural(plan.searches, "search", "searches")}, bought one at a time after the database check.`
            : `${plural(plan.searches, "search", "searches")}, bought one at a time after the database check.`
        );
      }
      if (plan.filters_from) out.push(`Uses ${FILTERS_FROM[plan.filters_from] ?? `its filters (${plan.filters_from})`}.`);
      break;
    case "companies_aiark":
    case "companies_linkedin":
      if (plan.searches) {
        const parts = sized && plan.part_size && (plan.size ?? 0) > plan.part_size ? ` in parts of ${fmt(plan.part_size)}` : "";
        out.push(
          sized
            ? `Up to ${plural(plan.size ?? 0, "company", "companies")} from ${plural(plan.searches, "search", "searches")}${parts}.`
            : `${plural(plan.searches, "search", "searches")}.`
        );
      }
      if (plan.ledger_skips === null) out.push("Which companies the don't-pay-twice check would skip isn't known yet: that check comes later.");
      break;
    case "people_linkedin":
      if (plan.searches) {
        out.push(
          `${plural(plan.searches, "search", "searches")} of ${plural(plan.pages_per_search ?? 0, "page")} each${sized ? `, up to ${plural(plan.size ?? 0, "person", "people")} bought` : ""}.`
        );
      }
      break;
    case "decision_makers":
      if (plan.one_per_company) out.push(`One person a company${plan.order ? ` (${plan.order})` : ""}, stopping at the first good email.`);
      if (plan.after) out.push(`Starts after ${plan.after}.`);
      break;
  }
  if (typeof plan.most_credits === "number") out.push(`At most ${credits(plan.most_credits)}${typeof plan.budget === "number" ? ` of its ${credits(plan.budget)}` : ""}.`);
  if (plan.sizes) out.push(plan.sizes);
  for (const note of plan.notes ?? []) out.push(note);
  return out;
}

/** The run's totals as label and number pairs, the ones with something to say. */
export function totalsList(t: ClientRunTotals | null | undefined): Array<{ label: string; value: string }> {
  const x = t ?? {};
  const rows: Array<[string, number | undefined]> = [
    ["Companies", x.companies],
    ["People pulled", x.people_pulled],
    ["People bought", x.people_bought],
    ["People from Clay", x.clay_people],
    ["Good emails", x.good_emails],
    ["New leads", x.leads_added],
    ["In campaigns", x.pushed],
    ["Held back", x.held],
    ["Skipped, already had", x.already_had],
    ["Clay search results used", x.clay_results],
  ];
  return rows.filter(([, v]) => num(v) > 0).map(([label, v]) => ({ label, value: fmt(num(v)) }));
}
