// The lead run pages' plain words: what each status means, and each step's
// counts (scripts/lib/client-runs/tally.mjs) and preview plan
// (scripts/lib/client-runs/advance.mjs previewRun) as sentences, grouped the
// way the run page shows them: what it found, what was skipped because we
// already had it, what the client's rules left out, what went into campaigns,
// what is still waiting, and what failed or was held back. It also names each
// step (STEP_LABELS): the worker writes no step label, so a text it keeps
// names a step by its key in braces and stepWords puts the label in its place.
// No imports but types and LINKEDIN_SHOWN (a constant): client components and
// the tests read it.

import { LINKEDIN_SHOWN } from "@/lib/linkedin/types";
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
 * in the texts it keeps, so what the screens call the LinkedIn sources (LINKEDIN_SHOWN) is never written (D2).
 */
export const STEP_LABELS: Record<ClientRunStepKey, string> = {
  people_aiark: "AI Ark people search",
  people_linkedin: `${LINKEDIN_SHOWN} people search`,
  companies_aiark: "AI Ark company search",
  companies_linkedin: `${LINKEDIN_SHOWN} company search`,
  companies_maps: "Google Maps places",
  decision_makers: "Decision makers at the run's companies",
  general_emails: "General emails",
  push: "Into the client's campaigns",
};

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
};

export const MODE_LABEL: Record<ClientRunMode, string> = { preview: "Preview", live: "Live" };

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
  "General inbox already in the database": "alreadyHad",
  "People already in the database": "alreadyHad",
  "Already in the database": "alreadyHad",
  "General emails sent to checks": "found",
  "General and people emails": "found",
  "Has a general email": "found",
  "Has people emails": "found",
  "No working website": "found",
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
      const outcomes = c.outcomes && typeof c.outcomes === "object" ? (c.outcomes as Record<string, unknown>) : {};
      for (const [o, v] of Object.entries(outcomes).sort((a, b) => num(b[1]) - num(a[1]))) {
        const k = num(v);
        if (o === "Not worked yet") add("waiting", k, `${plural(k, "company", "companies")} not worked yet.`);
        else add(outcomeGroup(o), k, `${o}: ${plural(k, "company", "companies")}.`);
      }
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

const FILTERS_FROM: Record<string, string> = {
  saved: "the people filters saved on the AI Ark tab",
  // The one list order (P3): with nothing saved, a client on the switch uses its own Clay people lists.
  clay: "the client's own Clay people lists (it is on “Clay lists in AI Ark searches”)",
  cleaning: "the standard filters for cleaning clients",
  none: "no people filters",
};

/** A preview's plan for one step, as sentences. */
export function planLines(step: ClientRunStepKey, plan: StepPlan | null | undefined): string[] {
  if (!plan) return [];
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
    ["Good emails", x.good_emails],
    ["New leads", x.leads_added],
    ["In campaigns", x.pushed],
    ["Held back", x.held],
    ["Skipped, already had", x.already_had],
  ];
  return rows.filter(([, v]) => num(v) > 0).map(([label, v]) => ({ label, value: fmt(num(v)) }));
}
