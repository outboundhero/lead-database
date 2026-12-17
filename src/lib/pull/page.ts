// The one section's words and rules on the Clay tab (C2 stages 9a and 9b; the user, 2026-12-17: "move it to the clay
// section"), beside the tab's Find Companies (Clay) and Find People (Clay) sheets, which stay:
//   - before a click: the stages with their chips (Will run, Waits, Skipped) and what each asks, the split under the
//     one size (as the click cuts it, settings.mjs pullSizes), the cost box (AI Ark in credits, Clay's results left,
//     run 2's companies ready now, what happens to every person after), why the button can't start, the one confirm
//     that adds up every stage's spend, and the second one that names a client's receive block;
//   - the click: what it sends (POST /api/pull) and what its answer means;
//   - an open pull: its stages as the button row shows them;
//   - the Maps pull (C5 contract v1): its button in every state (Not connected yet, blocked, ready, starting,
//     preparing, scraping, delivering, and the newest that ended: done, failed, cancelled, refused), how often the
//     panel reads it, its confirm from the scraper app's dry run, and what a start's answer means;
//   - the history: how often it is read, what each entry used, each entry's confirm, and the routes its buttons may
//     call.
// Pure, and no imports but types: the components, scripts/test-tab-split.mjs (run for real) and the route tests
// (run on the routes' own answers) read the same words.

import type { ClayKind, ClayQuotaView, ClayWho } from "@/lib/clay/types";
import type {
  MapsButtonState,
  MapsCounts,
  MapsPreviewAnswer,
  MapsRunStatus,
  MapsRunView,
  MapsStartAnswer,
  PullEngineMode,
  PullHistoryAction,
  PullHistoryAnswer,
  PullHistoryEntry,
  PullPlanAnswer,
  PullProgressView,
  PullStage,
  PullStageNow,
  PullStageView,
  PullStartAnswer,
} from "./types";

export const fmt = (n: number | null | undefined) => Math.round(Number(n ?? 0)).toLocaleString("en-US");
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${Math.round(n) === 1 ? one : many}`;
const creditWords = (n: number) => `${n.toLocaleString("en-US", { maximumFractionDigits: 1 })} AI Ark credit${n === 1 ? "" : "s"}`;
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
/** A reason without its leading "Skipped: " or "Waits: " (the chip says it). */
export const bareReason = (s: string | null | undefined) => String(s ?? "").replace(/^(Skipped|Waits): /, "").trim();

/** A date for people, in UTC: "1 January 2027" (as the Clay sheet says it). */
export const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "an unknown date";
/** "Dec 12, 3:04 PM", in the browser's own time. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
}

/** The stages in the order they run (scripts/lib/client-runs/settings.mjs PULL_STAGES). */
export const STAGES: readonly PullStage[] = ["aiark_companies", "clay_companies", "run1", "run2"];
/** The Clay stages, in the order Clay results left unused pass on (settings.mjs PULL_CLAY_STAGES). */
export const CLAY_STAGES: readonly PullStage[] = ["clay_companies", "run1", "run2"];

/**
 * About this many paid finder and checker calls a person inside the client's area gets after the free database check
 * (the C2 design's measure: about 2.7 Clay people make one new approved email, 11-30 to 12-12).
 */
export const FINDER_CALLS_PER_PERSON = 2.9;

/** The tones the section's chips come in (the components give each its colours). */
export type Tone = "muted" | "primary" | "success" | "warning" | "destructive";

// ── The size and the split ──────────────────────────────────────────────────

/**
 * The one size split over the four stages exactly as the click splits it (settings.mjs pullSizes): each share rounded
 * down, the rest on the last Clay stage with the largest share that isn't 0 (never on a share of 0). Every share 0 for
 * a size that is not a whole number in range.
 */
export function splitOf(size: number | null, split: Record<PullStage, number>, range: { min: number; max: number } = { min: 1, max: 50_000 }): Record<PullStage, number> {
  const n = typeof size === "number" && Number.isInteger(size) && size >= range.min && size <= range.max ? size : 0;
  const out = Object.fromEntries(STAGES.map((k) => [k, Math.floor((n * (split[k] ?? 0)) / 100)])) as Record<PullStage, number>;
  const left = n - STAGES.reduce((a, k) => a + out[k], 0);
  if (left > 0) {
    let top: PullStage | null = null;
    for (const k of [...CLAY_STAGES].reverse()) if ((split[k] ?? 0) > 0 && (top === null || split[k] > split[top])) top = k;
    if (top) out[top] += left;
  }
  return out;
}

/** A size as typed: digits, with commas or spaces between them; null when it is not a whole number. */
export function parseSize(text: string): number | null {
  const t = String(text ?? "").replace(/[,\s]/g, "");
  return /^\d{1,9}$/.test(t) ? Number(t) : null;
}

/** Why a size can't be pulled, or null: a whole number from the setting's least to its most (1 to 50,000). */
export function sizeRefusal(size: number | null, s: { min: number; max: number }): string | null {
  return size !== null && Number.isInteger(size) && size >= s.min && size <= s.max ? null : `The size must be a whole number from ${fmt(s.min)} to ${fmt(s.max)}.`;
}

/** The line under the size: each stage's share, and the split it comes from. */
export function splitLine(shares: Record<PullStage, number>, split: Record<PullStage, number>): string {
  return (
    `AI Ark ${plural(shares.aiark_companies, "company", "companies")} · Clay companies ${fmt(shares.clay_companies)} · run 1 ${fmt(shares.run1)} · ` +
    `run 2 ${fmt(shares.run2)} Clay results (split ${STAGES.map((k) => split[k] ?? 0).join("/")}; what rounding leaves goes to the largest Clay share)`
  );
}

// ── The stages ──────────────────────────────────────────────────────────────

/** A stage's chip: Will run, Waits (it starts once what its reason names clears) or Skipped (its share is not used). */
export function stageChip(s: Pick<PullStageView, "will">): { label: string; tone: Tone } {
  if (s.will === "skip") return { label: "Skipped", tone: "muted" };
  if (s.will === "wait") return { label: "Waits", tone: "warning" };
  return { label: "Will run", tone: "success" };
}

/** What a stage would use, in words: companies for AI Ark, Clay search results for the Clay stages. */
export function stageSizeWords(s: PullStageView): string {
  const unit = s.stage === "aiark_companies" ? ["company", "companies"] : ["Clay result", "Clay results"];
  if (s.will === "skip") return s.share > 0 ? `its ${plural(s.share, unit[0], unit[1])} not used` : "no share";
  const cut = s.plan?.cut_to_room === true && s.size < s.share;
  return `up to ${plural(s.size, unit[0], unit[1])}${cut ? ` (its share ${fmt(s.share)}, cut to the room above Clay's reserve)` : ""}`;
}

/** The Pull card's three rows: the company searches side by side, run 1, run 2. */
export interface StageRow {
  key: "companies" | "run1" | "run2";
  title: string;
  sub: string;
  stages: PullStageView[];
}
export function stageRows(a: Pick<PullPlanAnswer, "tag" | "plan" | "settings">): StageRow[] {
  if (!a.plan) return [];
  const t = a.tag;
  const st = a.plan.stages;
  const h = a.settings.firstPassHours;
  return [
    { key: "companies", title: "Companies", sub: "AI Ark's company search and Clay's Find Companies, side by side.", stages: [st.aiark_companies, st.clay_companies] },
    { key: "run1", title: `People in ${t}'s places (run 1)`, sub: "Clay's Find People by the titles in its Clay lists, once both company searches have ended.", stages: [st.run1] },
    {
      key: "run2",
      title: `People at ${t}'s companies with no good lead yet (run 2)`,
      sub: `Once run 1 has ended and the new companies have had their first pass (at most ${plural(h, "hour")} after run 1 ends). One person a company, its roles in order.`,
      stages: [st.run2],
    },
  ];
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);

/**
 * Why a client's companies that pass its rules are left out of run 2, largest first, in the words of
 * scripts/lib/clay/refusals.mjs atCompaniesLeftOut (scripts/test-tab-split.mjs keeps the two the same).
 */
export function leftOutWords(counts: Record<string, unknown> | null | undefined, recheckDays = 90): string[] {
  if (!counts) return [];
  const reasons: Array<[string, string, string]> = [
    ["firstPass", "is still in its first pass", "are still in their first pass"],
    ["noDomain", "has no website domain", "have no website domain"],
    ["goodLead", "already has a good person lead", "already have a good person lead"],
    ["inWork", "has someone still being worked", "have someone still being worked"],
    ["overlap", "is in another run", "are in another run"],
    ["recent", `was asked in the last ${fmt(recheckDays)} days, or has had every role asked`, `were asked in the last ${fmt(recheckDays)} days, or have had every role asked`],
    ["blocked", "has a web address Clay can't be asked about, or one of the client's excluded keywords", "have a web address Clay can't be asked about, or one of the client's excluded keywords"],
    ["shared", "shares its domain with another of the client's companies", "share their domain with another of the client's companies"],
  ];
  return reasons
    .map(([k, one, more]) => ({ n: num(counts[k]) ?? 0, one, more }))
    .filter((x) => x.n > 0)
    .sort((x, y) => y.n - x.n)
    .map((x) => `${fmt(x.n)} ${x.n === 1 ? x.one : x.more}`);
}

const FILTERS_FROM: Record<string, (tag: string) => string> = {
  saved: () => "Its company filters: the ones saved on the AI Ark tab.",
  clay: (t) => `Its company filters: ${t}'s company Clay lists (the "Clay lists in AI Ark searches" switch).`,
  cleaning: () => "Its company filters: the standard cleaning lists (none saved on the AI Ark tab).",
};

/** What a stage asks, in lines, for its fold ("What it asks"): from the plan GET /api/pull answers. */
export function askLines(s: PullStageView, tag: string): string[] {
  const p = s.plan ?? {};
  const notes = strs(p.notes).map(sentence);
  if (s.stage === "aiark_companies") {
    const searches = num(p.searches);
    const part = num(p.part_size);
    if (searches === null) return notes;
    const from = typeof p.filters_from === "string" ? FILTERS_FROM[p.filters_from] : undefined;
    return [
      `${plural(searches, "search", "searches")} of AI Ark's company search${part && s.share > part ? `, in parts of ${fmt(part)} companies` : ""}.`,
      from ? from(tag) : "No company filters saved on the AI Ark tab: any size and industry.",
      ...notes,
    ];
  }
  if (s.stage === "clay_companies" || s.stage === "run1") {
    const queries = num(p.queries);
    if (queries === null) return notes;
    const people = s.stage === "run1";
    const lists =
      p.lists_from === "clay"
        ? `By ${tag}'s own Clay search lists for ${people ? "people" : "companies"} (not the AI Ark tab's saved filters).`
        : `By the standard lists: ${tag} has no Clay search lists of its own for ${people ? "people" : "companies"}.`;
    const perCompany = num(p.people_per_company);
    return [
      people
        ? `${plural(queries, "query", "queries")} to Clay for people who live in ${tag}'s places, by the titles in its lists.`
        : `${plural(queries, "query", "queries")} to Clay for companies with their head office in ${tag}'s places.`,
      lists,
      ...(people && perCompany !== null ? [`At most ${plural(perCompany, "person", "people")} a company, less those ${tag}'s People table already holds there.`] : []),
      ...notes,
    ];
  }
  // Run 2: its companies ready now (informative: the pull's own new companies join after their first pass).
  const counts = p.counts && typeof p.counts === "object" ? (p.counts as Record<string, unknown>) : null;
  const ready = num(p.ready);
  const passing = counts ? num(counts.passing) : null;
  const resuming = counts ? num(counts.resuming) ?? 0 : 0;
  const recheck = num(p.recheck_days) ?? 90;
  const roles = Array.isArray(p.roles) ? p.roles.map((r) => (r && typeof r === "object" ? String((r as { label?: unknown }).label ?? (r as { role?: unknown }).role ?? "") : "")).filter(Boolean) : [];
  const lines: string[] = [];
  if (ready === null) {
    if (s.will !== "skip") lines.push("Its companies were not counted in time: run 2 counts them when it starts.");
  } else {
    lines.push(
      `${plural(ready, "company", "companies")} of ${tag}'s ${ready === 1 ? "is" : "are"} ready now${passing !== null ? ` (of the ${fmt(passing)} that pass its rules)` : ""}${
        resuming ? `, ${fmt(resuming)} carrying on at their next role` : ""
      }: inside its area, with no good person lead yet. The pull's own new companies join once their first pass is done.`
    );
    const out = leftOutWords(counts, recheck);
    if (out.length) lines.push(`Left out now: ${out.join("; ")}.`);
  }
  if (roles.length) lines.push(`Its roles, in order: ${roles.join(", ")}.`);
  if (s.will !== "skip") lines.push(`A company asked about is asked again after ${plural(recheck, "day")}.`);
  return [...lines, ...notes];
}

/**
 * The link under a Clay stage's "What it asks": the client's Find sheet that shows what Clay is asked in full, opened
 * at the stage's own view: Find Companies for Clay's companies, Find People in the client's places for run 1, and Find
 * People at its companies for run 2 (who "companies"). None for AI Ark's stage (its link goes to the AI Ark tab).
 */
export function clayLinkOf(stage: PullStage): { kind: ClayKind; who: ClayWho; words: string } | null {
  switch (stage) {
    case "clay_companies":
      return { kind: "companies", who: "places", words: "What Clay is asked in full, and the places and keywords: Find Companies (Clay)" };
    case "run1":
      return { kind: "people", who: "places", words: "What Clay is asked in full, and the places and keywords: Find People (Clay)" };
    case "run2":
      return { kind: "people", who: "companies", words: "What Clay is asked in full, at its companies: Find People (Clay)" };
    default:
      return null;
  }
}

// ── The cost box ────────────────────────────────────────────────────────────

/** The cost box: each engine's part, run 2's companies, what happens after, and the warnings (shown first). */
export interface CostBox {
  aiark: string[];
  clay: string[];
  run2: string[];
  after: string[];
  warnings: string[];
}

/** Clay's pause after a 402, in words (as the Clay sheet says it). */
export function pauseWords(p: NonNullable<ClayQuotaView["pause"]>): string {
  const until = p.until ? `until it resets on ${day(p.until)}` : "until a person clears the pause";
  return `Clay pulls are paused ${until}: Clay said a limit was reached (402).${p.message ? ` Clay's words: "${p.message}"` : ""} The Clay stages wait until it is over.`;
}

/** The Clay results a plan would use at most: every Clay stage that isn't skipped, at its size. */
export function clayTotal(a: Pick<PullPlanAnswer, "plan">): number {
  return a.plan ? CLAY_STAGES.reduce((n, k) => n + (a.plan!.stages[k].will === "skip" ? 0 : a.plan!.stages[k].size), 0) : 0;
}

/** AI Ark's part: about 0.1 credit a company it returns, at most its brake (null when its stage is skipped). */
export function aiarkSpend(a: Pick<PullPlanAnswer, "plan" | "aiark">): { companies: number; about: number; most: number } | null {
  const st = a.plan?.stages.aiark_companies;
  if (!st || st.will === "skip" || !a.aiark) return null;
  return { companies: st.size, about: Math.round(st.size * a.aiark.perCompany * 10) / 10, most: a.aiark.brake };
}

/**
 * The cost box before a click (the design's "What the manager sees before clicking"): AI Ark in credits (its price per
 * credit is not set) with its balance and the low-balance warning; Clay's results this pull may use, of what is left
 * this period, the reset, the share kept back and the largest pull now; run 2's companies ready now; and after the
 * pull, the free database check, the email finders (about 2.9 paid calls a person; the finders the worker holds no
 * key for are named: their steps are skipped) and the company steps. `missingFinders`: the finders' names with no key.
 */
export function costBox(a: PullPlanAnswer, { missingFinders = [] }: { missingFinders?: string[] } = {}): CostBox {
  const demo = a.mode === "demo";
  const out: CostBox = { aiark: [], clay: [], run2: [], after: [], warnings: [] };
  const ai = aiarkSpend(a);
  if (!ai) out.aiark.push("AI Ark's company search is skipped: no AI Ark credits.");
  else {
    out.aiark.push(
      `Up to ${plural(ai.companies, "company", "companies")}: about ${creditWords(ai.about)} (about ${a.aiark!.perCompany} a company), at most ${creditWords(ai.most)} (its brake over every part).`
    );
    if (a.aiark!.creditsLeft !== null) {
      out.aiark.push(`${fmt(a.aiark!.creditsLeft)} credits left on AI Ark's ${demo ? "demo account" : "account"}; company pulls stop before it goes under ${fmt(a.aiark!.minBalance)}.`);
    } else if (a.aiark!.creditsError) {
      out.aiark.push(`AI Ark's credits left could not be read: ${sentence(a.aiark!.creditsError)}`);
    }
    out.aiark.push(demo ? "Demo: AI Ark's stand-in, nothing is bought." : "AI Ark's price per credit is not set, so this is in credits, not dollars.");
    if (a.aiark!.lowBalance) out.warnings.push(a.aiark!.lowBalance);
  }

  const total = clayTotal(a);
  const q = a.allowance;
  if (!total) out.clay.push("Every Clay stage is skipped: no Clay search results.");
  else if (q?.known) {
    const kept = Math.ceil(((q.limit ?? 0) * q.reservePct) / 100);
    out.clay.push(
      `Up to ${fmt(total)} of the ${fmt(q.remaining)} Clay search results left this period${q.limit !== null ? ` (of ${fmt(q.limit)})` : ""}${q.resetsAt ? `; it resets on ${day(q.resetsAt)}` : ""}.`
    );
    out.clay.push(
      `A pull never takes the workspace under ${q.reservePct}% (${fmt(kept)} kept back).${q.largest !== null ? ` The largest pull now is ${fmt(Math.min(q.largest, a.settings.max))}.` : ""}`
    );
  } else {
    out.clay.push(
      `Up to ${fmt(total)} Clay search results. The results left this period are not read yet: the first page of a pull reads them, and a pull never takes the workspace under ${q?.reservePct ?? 15}%.`
    );
  }
  if (total) {
    out.clay.push(
      demo
        ? "Demo: Clay's stand-in, nothing is asked of Clay."
        : "Every result counts against the workspace's search results, even one the client already has (those are left out of its tables); making a search is free."
    );
  }
  if (q?.pause) out.warnings.push(pauseWords(q.pause));

  const run2 = a.plan?.stages.run2;
  if (run2 && run2.will !== "skip") {
    const ready = num(run2.plan?.ready);
    out.run2.push(
      ready === null
        ? "Run 2's companies were not counted in time: it counts them when it starts."
        : `About ${plural(ready, "company", "companies")} of ${a.tag}'s ${ready === 1 ? "is" : "are"} ready for run 2 now, and the pull's own new companies join once their first pass is done. Clay counts a result only for each person it returns: a company where it finds nobody costs nothing.`
    );
  }

  out.after.push("Every new person gets the database check first, which is free.");
  out.after.push(
    `People inside ${a.tag}'s area then go to the email finders: about ${FINDER_CALLS_PER_PERSON} paid calls a person.${
      missingFinders.length ? ` The worker holds no key for ${missingFinders.join(", ")}: ${missingFinders.length === 1 ? "its steps are" : "their steps are"} skipped.` : ""
    }`
  );
  out.after.push("New companies run the company steps (website, general emails with their checks, the AI searches when they are on), under the daily caps.");
  return out;
}

// ── The click ───────────────────────────────────────────────────────────────

/**
 * Why the Pull button can't be clicked now, the first reason first, or null: the plan not read (or not for the size
 * and mode on screen), the size, then the route's own blockers (pulls off, not a client, churned, the worker, a run
 * going, nothing would run, the plan unreadable).
 */
export function pullRefusal(
  a: PullPlanAnswer | null,
  { size, mode, loading = false }: { size: number | null; mode: PullEngineMode; loading?: boolean }
): string | null {
  if (!a) return "Reading the plan…";
  if (!a.ready) return "Pulls are not set up in this database yet (migrations 156 and 161).";
  const bad = sizeRefusal(size, a.settings);
  if (bad) return bad;
  if (loading || a.size !== size || a.mode !== mode) return "Reading the plan for this size…";
  if (a.blockers.length) return a.blockers[0];
  if (!a.plan) return a.planError ? "The plan could not be read just now, so the button waits: read it again in a moment." : "Reading the plan…";
  return null;
}

/** POST /api/pull's body: the plan's size, mode and versions as shown, and the receive block shown (null when none). */
export interface PullClickBody {
  tag: string;
  size: number;
  mode: PullEngineMode;
  versions: Record<PullStage, string | null> | null;
  receive_block: string | null;
}
export function clickBody(a: PullPlanAnswer): PullClickBody {
  return { tag: a.tag, size: a.size, mode: a.mode, versions: a.plan?.versions ?? null, receive_block: a.receive.block ?? null };
}

/** The one confirm: every stage's spend, added up. */
export function confirmText(a: PullPlanAnswer): string {
  const demo = a.mode === "demo";
  const lines: string[] = [
    demo
      ? `Pull up to ${fmt(a.size)} for ${a.tag} on the stand-ins (demo)? Everything is made up: nothing is asked of AI Ark or Clay, and nothing real is spent.`
      : `Pull up to ${fmt(a.size)} for ${a.tag}?`,
    "",
  ];
  const st = a.plan?.stages;
  if (st) {
    for (const k of STAGES) {
      const s = st[k];
      if (s.will === "skip") {
        lines.push(`${s.label}: skipped (${sentence(bareReason(s.reason))})`);
        continue;
      }
      const ai = k === "aiark_companies" ? aiarkSpend(a) : null;
      const size = ai
        ? `up to ${plural(s.size, "company", "companies")}, about ${creditWords(ai.about)} (at most ${fmt(ai.most)}, its brake)`
        : `up to ${plural(s.size, "Clay search result")}`;
      const after = k === "run2" ? `, after run 1 and the new companies' first pass (at most ${plural(a.settings.firstPassHours, "hour")})` : "";
      lines.push(`${s.label}: ${size}${after}${s.will === "wait" ? `; it waits: ${sentence(bareReason(s.reason))}` : "."}`);
    }
  }
  const total = clayTotal(a);
  const ai = aiarkSpend(a);
  const q = a.allowance;
  lines.push("");
  lines.push(
    `In all${demo ? " (made up)" : ""}: up to ${fmt(total)} of Clay's search results${q?.known && q.remaining !== null ? ` (${fmt(q.remaining)} left this period)` : ""}` +
      `${ai ? ` and about ${creditWords(ai.about)}, at most ${fmt(ai.most)}` : ""}. Clay results a stage leaves unused pass on to the next.`
  );
  lines.push(
    `Then each new person gets the database check (free), and the email finders look for the rest: about ${FINDER_CALLS_PER_PERSON} paid calls a person. New companies run the company steps.`
  );
  return lines.join("\n");
}

/** The second confirm, when the client can't receive leads for a reason other than churn: it names the block. */
export function receiveConfirm(a: Pick<PullPlanAnswer, "tag" | "receive">): string | null {
  if (!a.receive.block || a.receive.refusal) return null;
  return `${a.tag} can't receive leads now (${a.receive.block}). A pull only fills the database: nothing goes into campaigns. Pull anyway?`;
}

/**
 * What the click's answer means: started, the run already going (a second click), the plan moved since the page read it
 * or the client's receive block changed (both: read the plan again, check it, click again), or refused in words.
 */
export function clickOutcome(
  status: number,
  body: PullStartAnswer | null,
  sent: Pick<PullClickBody, "size" | "mode">
): { kind: "started" | "open" | "changed" | "block" | "refused"; message: string } {
  const b = body ?? {};
  if (status === 201 && b.run) {
    return {
      kind: "started",
      message: `Pull of up to ${fmt(sent.size)} queued${sent.mode === "demo" ? " on the stand-ins (demo)" : ""}: the worker starts it at its next look, about once a minute.`,
    };
  }
  if (b.code === "already_open") return { kind: "open", message: b.error ?? "A run of this client's is already going." };
  if (b.code === "changed" || b.changed) return { kind: "changed", message: `${sentence(b.error ?? "The plan changed since this page read it.")} It was read again: check it and click again.` };
  if (b.code === "receive_block") return { kind: "block", message: `${sentence(b.error ?? "The client can't receive leads now.")} It was read again: check it and click again.` };
  return { kind: "refused", message: b.error ?? "Could not start the pull." };
}

/** The confirm before cancelling the open pull (or a lead run) from the button row or the history. */
export function cancelRunConfirm(tag: string, trigger: string): string {
  return trigger === "pull"
    ? `Cancel ${tag}'s pull? The stage going stops with its own cancel, and the stages after it never start. Everything it brought so far stays in ${tag}'s tables and is still worked.`
    : `Cancel ${tag}'s lead run? Nothing more is started or bought for it. Everything it brought so far stays in ${tag}'s tables and is still worked.`;
}

// ── An open pull ────────────────────────────────────────────────────────────

/** Each state of an open pull's stage, as its chip says it. */
export const STATE_CHIP: Record<PullStageNow["state"], { label: string; tone: Tone }> = {
  not_started: { label: "Not started", tone: "muted" },
  going: { label: "Going", tone: "primary" },
  first_pass: { label: "Waits for the first pass", tone: "warning" },
  waiting: { label: "Waits", tone: "warning" },
  done: { label: "Done", tone: "success" },
  skipped: { label: "Skipped", tone: "muted" },
  stopped: { label: "Stopped", tone: "warning" },
  failed: { label: "Failed", tone: "destructive" },
  cancelled: { label: "Cancelled", tone: "muted" },
};

/** An open pull's stages as the button row shows them: each one's label, chip and line. */
export function progressRows(p: Pick<PullProgressView, "stages">): Array<{ stage: PullStage; label: string; chip: { label: string; tone: Tone }; text: string }> {
  return p.stages.map((s) => ({ stage: s.stage, label: s.label, chip: STATE_CHIP[s.state] ?? { label: s.state, tone: "muted" }, text: s.text }));
}

// ── The Maps pull (C5 contract v1) ──────────────────────────────────────────

/** Each Maps pull status's chip: ours (starting, refused) and the scraper app's (contract section 7). */
export const MAPS_TONE: Record<MapsRunStatus, Tone> = {
  starting: "primary",
  preparing: "primary",
  scraping: "primary",
  delivering: "primary",
  done: "success",
  failed: "destructive",
  cancelled: "muted",
  refused: "warning",
};

/** The Maps pull button in a state: whether it can be clicked, its label, what a click does, and why. */
export interface MapsButtonView {
  disabled: boolean;
  label: string;
  /** preview: the dry run, then the confirm and the start (always a new request). */
  action: "preview" | null;
  why: string | null;
}

/**
 * The button in each state of GET /api/pull/maps (and GET /api/pull's `maps`): Not connected yet (GMAPS_UI_URL or
 * MAPS_RUN_KEY missing on the web service: disabled, nothing is called), blocked (disabled with the first check that
 * fails), ready (a click shows the dry run's preview first, then the confirm: a new request each time), and open:
 * disabled, one open run per client. A start still waiting for its answer is sent again by the poll only (the same
 * request, for 15 minutes after the click), never by a click (contract section 12: "A new click gets a new
 * request_id"); past that the poll settles it from the scraper app's list, and the button is free again.
 */
export function mapsButtonView(m: MapsButtonState): MapsButtonView {
  if (m.state === "not_connected" || !m.connected) return { disabled: true, label: "Not connected yet", action: null, why: m.why };
  if (m.state === "open" && m.open) return { disabled: true, label: m.label, action: null, why: m.open.words };
  if (m.state === "blocked") return { disabled: true, label: m.label || "Maps pull", action: null, why: m.why };
  return { disabled: false, label: m.label || "Maps pull", action: "preview", why: null };
}

/**
 * How often the panel reads GET /api/pull/maps (the contract's section 12): every 30 s while a start waits for its
 * answer (each read may send it again inside its 15 minutes, or settle it from the scraper app's list after them),
 * every pollSeconds (60) while a run is open, never more often than every 30 s, and not at all once none is open.
 */
export function mapsPollMs(m: MapsButtonState | null): number | null {
  if (!m?.open?.open) return null;
  if (m.open.status === "starting") return 30_000;
  return Math.max(30, m.pollSeconds || 60) * 1000;
}

/** A Maps pull's searches: "95,532 searches: 114 keywords in 838 towns". */
export function searchesWords(c: Pick<MapsCounts, "searches" | "keywords" | "locations"> | null | undefined): string | null {
  if (!c || typeof c.searches !== "number") return null;
  return `${plural(c.searches, "search", "searches")}: ${fmt(c.keywords)} keywords in ${plural(c.locations, "town")}`;
}

/** A Maps pull in one line, for the panel: its status, when, and its words. */
export function mapsRunLine(r: MapsRunView): string {
  const at = r.finishedAt ?? r.createdAt;
  return `${r.statusLabel}${at ? ` · ${when(at)}` : ""}${r.requestedBy ? ` · ${r.requestedBy}` : ""}: ${r.words}`;
}

/**
 * The Maps pull's confirm, from the scraper app's dry run (contract section 12): its searches (keywords, those the
 * exclusion list leaves out, towns, those with no Google location), whether its towns come from onboarding, the card's
 * active URLs, and the client's newest run from the scraper app's list. Null when the preview says no start may follow
 * (its why is shown instead).
 */
export function mapsConfirmText(tag: string, a: MapsPreviewAnswer): string | null {
  if (!a.canStart) return null;
  const c = a.preview.counts;
  const lines = [`Start a Maps pull for ${tag}?`, ""];
  lines.push(
    `The scraper app scrapes everything it holds for ${tag}, nothing picked here: ${c ? searchesWords(c) : "its searches were not counted"}.`
  );
  if (c) {
    lines.push(
      `${plural(c.categories, "category", "categories")}; ${plural(c.keywords, "keyword")}${c.keywords_excluded ? ` (${fmt(c.keywords_excluded)} more left out by ${tag}'s exclusion list)` : ""}; ` +
        `${plural(c.locations, "town")}${c.locations_skipped ? ` (${fmt(c.locations_skipped)} with no Google location, skipped)` : ""}${
          c.locations_merged ? ` and ${fmt(c.locations_merged)} folded into a town with the same Google location` : ""
        }.`
    );
  }
  if (a.preview.townsFromOnboarding === true) lines.push(`Its towns come from ${tag}'s onboarding places.`);
  else if (a.preview.townsFromOnboarding === false) lines.push(`Its towns are the scraper app's own list for ${tag}, not yet its onboarding places.`);
  lines.push(`Its places come here through ${tag}'s inbound URL (the only active URL on its scraper card).`);
  lines.push(
    a.newest
      ? `Its newest run in the scraper app: ${a.newest.statusLabel.toLowerCase()}, made ${when(a.newest.createdAt)}${a.newest.counts ? ` (${searchesWords(a.newest.counts)})` : ""}.`
      : `It has no run in the scraper app yet.`
  );
  lines.push("Every search is paid for again, even one that ran before. One run per client at a time.");
  return lines.join("\n");
}

/** What a Maps start's answer means, for its toast: made, the same request answered again, no answer yet, a run open, or refused. */
export function mapsStartOutcome(status: number, body: (MapsStartAnswer & { code?: string }) | null): { tone: "success" | "info" | "warning" | "error"; message: string } {
  const b = body ?? {};
  if ((status === 201 || status === 200) && b.run && !b.error) {
    return status === 201
      ? { tone: "success", message: `Maps pull started: the scraper app is preparing its searches${b.run.counts ? ` (${searchesWords(b.run.counts)})` : ""}.` }
      : { tone: "info", message: "The scraper app had this start already: its run is followed here." };
  }
  if (status === 202 || b.retrying) return { tone: "warning", message: b.error ?? "No answer from the scraper app yet: the same request is sent again." };
  if (b.code === "run_open") return { tone: "info", message: b.error ?? "A Maps pull of this client's is already open: it is followed here." };
  return { tone: "error", message: b.error ?? "Could not ask for the Maps pull." };
}

/** The confirm before cancelling a Maps pull (contract section 8). */
export function mapsCancelConfirm(tag: string): string {
  return `Cancel ${tag}'s Maps pull? The scraper app sends no further search of it (at most a few already on the wire). Searches already sent were paid for, and their places still come here.`;
}

// ── The history ─────────────────────────────────────────────────────────────

/**
 * How often the history is read (the design: every 5 s while anything is going, else every 20 s). A Maps pull alone
 * is read every 20 s: it runs for hours or days, and its panel reads it from the scraper app every 60 s.
 */
export function historyPollMs(h: Pick<PullHistoryAnswer, "entries"> | null): number {
  return h?.entries.some((e) => e.open && e.group !== "maps") ? 5_000 : 20_000;
}

/** The routes an entry's buttons may call: each tab's own cancel, and the people runs' Buy. Anything else is not called. */
export const ACTION_ROUTES: readonly string[] = [
  "/api/client-runs/cancel",
  "/api/aiark/runs/cancel",
  "/api/companies/runs/cancel",
  "/api/companies/people/runs/cancel",
  "/api/companies/people/runs/buy",
  "/api/clay/search/runs/cancel",
  "/api/pull/maps/cancel",
];
export const actionAllowed = (a: PullHistoryAction | null | undefined): a is PullHistoryAction => Boolean(a && ACTION_ROUTES.includes(a.route) && a.body && typeof a.body === "object");

/** What an entry used, in a line: AI Ark credits and Clay search results, or null. */
export function entryUsed(e: Pick<PullHistoryEntry, "used">): string | null {
  const parts = [
    e.used.credits ? creditWords(Math.round(e.used.credits * 10) / 10) : null,
    e.used.clayResults ? plural(e.used.clayResults, "Clay search result") : null,
  ].filter(Boolean);
  return parts.length ? `Used ${parts.join(" and ")}.` : null;
}

/** An entry's chip tone: going, done, failed, stopped or refused, cancelled or skipped. */
export function entryTone(e: Pick<PullHistoryEntry, "open" | "status">): Tone {
  if (e.open) return "primary";
  if (["done", "complete"].includes(e.status)) return "success";
  if (["error", "failed"].includes(e.status)) return "destructive";
  if (["stopped", "refused"].includes(e.status)) return "warning";
  return "muted";
}

/** The confirm before an entry's Cancel or Buy, in the words of the tab each kind belongs to. */
export function actionConfirm(e: Pick<PullHistoryEntry, "kind" | "tag" | "title">, what: "cancel" | "buy"): string {
  if (what === "buy") {
    return "Buy the people this run chose? At most 1 AI Ark credit for each email found. A person with no email, or one already bought in an earlier pull, costs nothing.";
  }
  switch (e.kind) {
    case "client_run":
      // A pull's title is "Pull of up to N" (src/lib/pull/server.ts clientRunEntries); a lead run's names its trigger.
      return cancelRunConfirm(e.tag, e.title.startsWith("Pull of up to") ? "pull" : "lead_run");
    case "aiark_run":
      return "Cancel this AI Ark pull? Nothing new is bought. Everyone pulled so far stays in its table.";
    case "company_pull":
      return `Cancel this company pull? Nothing new is bought, and the parts still to come won't start. Every company pulled so far stays in ${e.tag}'s table and is still worked.`;
    case "people_run":
      return `Cancel this people run? Nothing new is bought. Everyone bought or reused so far stays in ${e.tag}'s People table and is still worked.`;
    case "clay_pull":
      return "Cancel this Clay pull? Nothing more is asked of Clay. A page Clay already answered is still written, and everything pulled so far stays and is still worked.";
    case "maps_run":
      return mapsCancelConfirm(e.tag);
    default:
      return "Cancel it?";
  }
}
