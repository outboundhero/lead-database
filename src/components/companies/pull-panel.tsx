"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronDown, Info, Loader2, Play, Search, Square, Table2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { IosSegmentedControl } from "@/components/ui/ios/ios-segmented-control";
import type { EmployeeBand, RunMode } from "@/lib/aiark/types";
import type { CompaniesSetup, CompanyCountResult, CompanyRun, CompanyRunStatus, CompanySeries, CompanyWorker, ModelPrice, PipelineView } from "@/lib/companies/types";
import {
  LINKEDIN_ABOUT,
  LINKEDIN_ON_SCREENS,
  LINKEDIN_SHOWN,
  type LinkedinKind,
  type LinkedinPlanView,
  type LinkedinSettingsResponse,
  type LinkedinSettingsView,
  type PullSource,
} from "@/lib/linkedin/types";
import { LinkedinLists, NotSent } from "@/components/aiark/linkedin-lists";
import { Details, FullList } from "./list-parts";

// The AI Ark tab's Pull companies (src/components/aiark/pull-panels.tsx): what
// an AI Ark search asks for the client, its company filters (read-only: they are
// saved with the People filters beside it; the card says which lists are in
// use, in the one list order of P3: saved, else the client's company Clay lists
// while it is on the "Clay lists in AI Ark searches" switch, with the Clay
// values AI Ark can't take as not sent, else the standard ones), the count and the pull, and the
// client's pulls. Every list shows in full (2026-12-12: FullList, the plan's
// placeList); notes and long explanations sit under a closed Details, while
// blockers stay in view. Every figure on cost comes from the design's prices (AI Ark
// 0.1 credit a company; web searches and Reoon checks below). A pull is an AI
// Ark search of the client's rules. LinkedIn (AI Ark data), an AI Ark search of
// the client's own places and keywords (migration 128), is off the screens
// since 2026-12-14 (LINKEDIN_ON_SCREENS): its source picker and its box below
// are not drawn, and a pull's LINKEDIN_SHOWN badge still marks the ones made
// with it. A pull bigger than the settings' largest pull runs as parts of that
// size, one after another, each a row of its own in the Pulls list.

export const fmt = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US");
export const cr = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 1 });
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const bandText = (b: EmployeeBand) => (b.end ? `${fmt(b.start ?? 1)} to ${fmt(b.end)}` : `${fmt(b.start ?? 1)}+`);

const PER_COMPANY = 0.1; // AI Ark credits per company returned
const EXCLUDE_NAMES_MAX = 300; // names one AI Ark search can leave out (ARRAY_MAX); a place sent under several names takes one for each
// The worst case of a company's paid steps, from the settings: the website
// search and the two email searches, each at its model's prices and its most
// tool calls, and the Reoon checks (AI Ark's own email, then each general
// inbox written). Assumptions, kept high: a call's prompt and answer at 2,000
// and 1,000 tokens (reasoning included), 8,000 tokens of search content a
// search where the price gives none, and a Reoon check at instant-credit
// prices, the dearest.
const CALL_TOKENS_IN = 2_000;
const CALL_TOKENS_OUT = 1_000;
const SEARCH_TOKENS = 8_000;
const CHECK_USD = 0.0012;

/** Where a pull stops itself: ceil(size × 0.125) + searches + 2 credits. */
export const brake = (size: number, searches: number) => Math.ceil(size * 0.125) + Math.max(1, searches) + 2;

/**
 * A pull bigger than the largest pull runs as parts of that size, one after
 * another (scripts/lib/aiark/company-runs.mjs). The brake is each part's own:
 * the whole pull stops before the parts' brakes added up.
 */
export function partsPlan(size: number, partSize: number, searches: number) {
  const parts = size > partSize ? Math.ceil(size / partSize) : 1;
  const rest = size % partSize;
  const whole = parts > 1 ? Math.floor(size / partSize) * brake(partSize, searches) + (rest ? brake(rest, searches) : 0) : brake(size, searches);
  return { parts, partBrake: brake(Math.min(size, partSize), searches), whole };
}

/** About how many parts a chain runs as: "about", as a part that pulls fewer than it asked for is the last. */
export const partsAbout = (s: CompanySeries, size: number) => Math.max(s.part, Math.ceil(s.total / Math.max(1, s.part_size ?? size)));

/** A model's prices, or the dearest held when it has none (as the daily caps count it). */
function priceOf(prices: PipelineView["prices"], model: string | null): ModelPrice {
  const known = Object.entries(prices)
    .filter(([k, v]) => k !== "web_search_call" && v && typeof v === "object")
    .map(([, v]) => v as ModelPrice);
  const p = model ? prices[model] : null;
  if (p && typeof p === "object") return p;
  return {
    in: Math.max(0, ...known.map((v) => v.in)),
    out: Math.max(0, ...known.map((v) => v.out)),
    search_tokens: Math.max(0, ...known.map((v) => v.search_tokens ?? 0)),
  };
}

/** The most a company's website and email searches and its Reoon checks could cost, at the settings' models and caps. */
export function worstPerCompany(p: PipelineView) {
  const perSearch = typeof p.prices.web_search_call === "number" ? p.prices.web_search_call : 0.01;
  let usd = 0;
  for (const s of p.steps) {
    const pr = priceOf(p.prices, s.model);
    const searchTokens = pr.search_tokens || SEARCH_TOKENS;
    usd += s.searches * (perSearch + (searchTokens * pr.in) / 1e6) + (CALL_TOKENS_IN * pr.in + CALL_TOKENS_OUT * pr.out) / 1e6;
  }
  return usd + (1 + p.inboxesPerCompany) * CHECK_USD;
}

export const RUN_STATUS: Record<CompanyRunStatus, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-muted text-muted-foreground" },
  running: { label: "Pulling", cls: "bg-primary/12 text-primary" },
  done: { label: "Done", cls: "bg-[var(--success)]/15 text-[var(--success)]" },
  stopped: { label: "Stopped", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  error: { label: "Failed", cls: "bg-destructive/12 text-destructive" },
  cancelled: { label: "Cancelled", cls: "bg-muted text-muted-foreground" },
};

export const isActive = (r: CompanyRun) => r.status === "queued" || r.status === "running";

// ── Small layout parts, shared by the tab ───────────────────────────────────

export function Card({ title, sub, right, children, className }: { title: string; sub?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-2xl bg-card p-4 shadow-ios", className)}>
      <div className="mb-3 flex items-start gap-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>
          {sub && <p className="text-[12px] text-muted-foreground">{sub}</p>}
        </div>
        {right && <div className="ml-auto shrink-0">{right}</div>}
      </div>
      {children}
    </section>
  );
}

export function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="w-28 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0">{children}</span>
    </div>
  );
}

// ── The source: AI Ark or LinkedIn (AI Ark data) ────────────────────────────

/**
 * Where a panel's edit link goes, beside the panels on the AI Ark tab: the
 * People filters, or the LinkedIn (AI Ark data) card opened on that search.
 */
export type EditTarget = "filters" | LinkedinKind;

/**
 * Why the client's LinkedIn (AI Ark data) search of this kind can't be used
 * here, or null: the switch, its client list, the pipeline it needs, and the
 * worker. Each reason names the source.
 */
export function linkedinWhyNot(li: LinkedinPlanView | null | undefined, tag: string, worker: CompanyWorker | null): string | null {
  if (!li) return `The ${LINKEDIN_SHOWN} search could not be read`;
  if (!li.switch.enabled) return `${LINKEDIN_SHOWN} searches are off. An admin can switch them on in the settings`;
  if (!li.switch.onList) return `${tag} is not on the ${LINKEDIN_SHOWN} client list. An admin can add it in the settings`;
  if (li.kind === "companies" && !li.switch.companies) return `Company pulls are off for this client, and a ${LINKEDIN_SHOWN} company search needs them`;
  if (li.kind === "people" && !li.switch.people) return `People runs are off for this client, and a ${LINKEDIN_SHOWN} people search needs them`;
  if (!worker?.linkedin) return `The worker that is running doesn't do ${LINKEDIN_SHOWN} searches yet`;
  return null;
}

/** The AI Ark source's name and hint, as Pull companies shows it. */
const AI_ARK_SEARCH = {
  label: "AI Ark search",
  title: "An AI Ark search in the client's places, leaving out its exclusions (both from its rules), at the size and industries of the company filters below.",
};

/**
 * The AI Ark source (named by the panel) or LinkedIn (AI Ark data); LinkedIn is
 * disabled, with its reason, when it can't be used. Its hint says what it is.
 */
export function SourcePicker({
  value,
  onChange,
  linkedinWhy,
  aiArk = AI_ARK_SEARCH,
}: {
  value: PullSource;
  onChange: (v: PullSource) => void;
  linkedinWhy: string | null;
  aiArk?: { label: string; title: string };
}) {
  const option = (v: PullSource, label: string, disabled: boolean, title?: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={value === v}
      disabled={disabled}
      title={title}
      onClick={() => onChange(v)}
      className={cn(
        "inline-flex h-7 flex-1 items-center justify-center rounded-[10px] px-3 text-[12px] font-medium transition-all",
        value === v ? "bg-card text-foreground shadow-[0_2px_6px_rgba(0,0,0,0.08),0_1px_2px_rgba(0,0,0,0.06)]" : "text-muted-foreground hover:text-foreground",
        disabled && "cursor-not-allowed opacity-50 hover:text-muted-foreground"
      )}
    >
      {label}
    </button>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="tablist" className="inline-flex h-8 w-[360px] max-w-full items-center rounded-xl bg-[oklch(0.92_0.004_264)] p-0.5 dark:bg-[oklch(0.22_0.005_264)]">
        {option("ai_ark", aiArk.label, false, aiArk.title)}
        {/* the title: why it can't be used when it can't, else what it is */}
        {option("linkedin", LINKEDIN_SHOWN, Boolean(linkedinWhy) && value !== "linkedin", linkedinWhy ?? LINKEDIN_ABOUT)}
      </div>
      {linkedinWhy && <span className="text-[12px] text-muted-foreground">{linkedinWhy}.</span>}
    </div>
  );
}

/** What each kind of search takes from the lists it uses (`filtersFrom`), as the box's "Lists used" row says it. */
function listsUsed(plan: LinkedinPlanView): string {
  if (plan.filtersFrom === "clay") {
    return plan.kind === "people"
      ? "This client's own Clay search lists: job titles, titles left out, seniority, company sizes, industries"
      : "This client's own Clay search lists: company sizes, industries to find, industries left out";
  }
  if (plan.filtersFrom === "saved") return "This client's filters saved in the People filters";
  return "The standard lists, the same for every client";
}

/**
 * The client's LinkedIn (AI Ark data) search as the panels show it: its places
 * (the ones its sending rules allow are searched), its keywords (the ones AI
 * Ark's request can't hold are checked after the pull), the lists it uses, the
 * searches, and what stops it. "Show the lists" shows every list in full, read
 * from GET /api/aiark/linkedin-settings (no AI Ark call). Its places and
 * keywords are edited in the card beside the panels.
 */
export function LinkedinPlanBox({ tag, plan, onEdit }: { tag: string; plan: LinkedinPlanView; onEdit: (to: EditTarget) => void }) {
  const k = plan.keywords;
  const [lists, setLists] = useState<{ open: boolean; view: LinkedinSettingsView | null; error: string | null }>({ open: false, view: null, error: null });
  const seq = useRef(0);
  const toggleLists = async () => {
    const mine = ++seq.current;
    if (lists.open) {
      setLists({ open: false, view: null, error: null });
      return;
    }
    setLists({ open: true, view: null, error: null });
    try {
      const res = await fetch(`/api/aiark/linkedin-settings?tag=${encodeURIComponent(tag)}&kind=${plan.kind}`);
      const j = await res.json().catch(() => ({}));
      const view = res.ok ? ((j as LinkedinSettingsResponse)[plan.kind] ?? null) : null;
      if (!view) throw new Error(j.error ?? "Could not load the lists");
      if (mine === seq.current) setLists({ open: true, view, error: null });
    } catch (e) {
      if (mine === seq.current) setLists({ open: true, view: null, error: e instanceof Error ? e.message : "Could not load the lists" });
    }
  };
  return (
    <div className="space-y-2 rounded-xl border border-border/70 p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">
          {LINKEDIN_SHOWN} {plan.kind === "people" ? "people" : "company"} search
        </span>
        <span className="text-[12px] text-muted-foreground">
          {plan.searches} search{plan.searches === 1 ? "" : "es"}
          {plan.from === "row" ? ", this client's own places and keywords" : ", its rules' places and the starter keywords: it has no settings of its own yet"}
        </span>
        <Button size="xs" variant="outline" className="ml-auto" onClick={() => onEdit(plan.kind)}>
          Edit places and keywords
        </Button>
      </div>
      {plan.blockers.length > 0 && (
        <ul className="space-y-1 rounded-xl bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive">
          {plan.blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      )}
      <Row label="Places">
        {fmt(plan.placesSent)} searched
        {plan.notSearched ? (
          <span className="block text-[12px] text-[var(--warning)]">
            {fmt(plan.notSearched)} not searched: outside the client&apos;s sending rules. Adding them to its rules brings them in.
          </span>
        ) : null}
        {plan.narrowed ? (
          <span className="block text-[12px] text-muted-foreground">
            {fmt(plan.narrowed)} {plan.narrowed === 1 ? "state, country or city with boroughs" : "states, countries or cities with boroughs"} searched only where the client&apos;s rules reach inside{" "}
            {plan.narrowed === 1 ? "it" : "them"}
          </span>
        ) : null}
        {plan.unplaced ? (
          <span className="block text-[12px] text-muted-foreground">
            {fmt(plan.unplaced)} {plan.unplaced === 1 ? "place" : "places"} from Clay could not be matched (never searched)
          </span>
        ) : null}
      </Row>
      <Row label="Places left out">{plan.excludedPlaces ? fmt(plan.excludedPlaces) : "none"}</Row>
      <Row label="Keywords">
        {fmt(k.union)} excluded keywords, sent to AI Ark as {fmt(k.sent)} phrases
        {k.checkedAfter ? `; ${fmt(k.checkedAfter)} more checked by us after the pull` : ""}
      </Row>
      <Row label="Lists used">{listsUsed(plan)}</Row>
      {plan.pullBlockers.length > 0 && (
        <ul className="space-y-1.5 text-[12.5px] leading-relaxed text-[var(--warning)]">
          {plan.pullBlockers.map((n) => (
            <li key={n} className="flex gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {n}
            </li>
          ))}
        </ul>
      )}
      <div>
        <button type="button" onClick={toggleLists} className="flex items-center gap-1 text-[12px] font-medium text-primary">
          <ChevronDown className={cn("size-3.5 transition-transform", lists.open && "rotate-180")} />
          {lists.open ? "Hide" : "Show"} the lists
        </button>
        {lists.open && (
          <div className="mt-2">
            {lists.error ? (
              <p className="text-[12.5px] text-destructive">{lists.error}</p>
            ) : !lists.view ? (
              <Loader2 className="size-4 animate-spin text-muted-foreground" />
            ) : (
              <>
                {lists.view.searchVersion !== plan.version && (
                  <p className="mb-2 text-[12.5px] text-[var(--warning)]">These lists changed since this page loaded. Reload to see them.</p>
                )}
                <LinkedinLists view={lists.view} />
              </>
            )}
          </div>
        )}
      </div>
      {plan.notes.length > 0 && (
        <Details>
          <ul className="space-y-1.5">
            {plan.notes.map((n) => (
              <li key={n} className="flex gap-2">
                <Info className="mt-0.5 size-3.5 shrink-0" /> {n}
              </li>
            ))}
          </ul>
        </Details>
      )}
    </div>
  );
}

// ── What an AI Ark search asks for ──────────────────────────────────────────

/** A rules entry as text: "City, State, Country", whatever it holds. */
const entryText = (e: unknown) => {
  const o = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
  const parts = [o.city, o.state, o.country].filter((x) => typeof x === "string" && x.trim()) as string[];
  return parts.length ? parts.join(", ") : JSON.stringify(e);
};

export function PlanCard({ tag, setup }: { tag: string; setup: CompaniesSetup }) {
  const [showBody, setShowBody] = useState(false);
  const plan = setup.plan;
  if (!plan) return null;
  const r = plan.report;
  const places = plan.placeList ?? [];
  const out = plan.excludePlaceList ?? [];
  const sentOut = r.excludeLocations?.sent ?? out.length;
  const dropped = r.locations?.dropped ?? [];
  const droppedIn = dropped.filter((d) => !d.exclude).map((d) => `${entryText(d.entry)}: ${d.why}`);
  const droppedOut = dropped.filter((d) => d.exclude).map((d) => `${entryText(d.entry)}: ${d.why}`);
  const types = r.excludeCompanyTypes ?? [];
  return (
    <Card
      title="What an AI Ark search asks for"
      sub={`${plan.searches ? `${plan.searches} search${plan.searches === 1 ? "" : "es"}, one for each group of places. ` : ""}Used when Search is AI Ark.`}
    >
      {!setup.targeting && (
        <p className="mb-3 text-[13px] text-destructive">
          {tag} has no targeting rules yet. Add its locations and exclusions on the{" "}
          <Link className="font-medium underline" href="/clients">
            Clients page
          </Link>{" "}
          (Rules), or sync the sheet.
        </p>
      )}
      {plan.blockers.length > 0 && (
        <ul className="mb-3 space-y-1 rounded-xl bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive">
          {plan.blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      )}
      {setup.targeting && (
        <div className="space-y-2 text-[13px]">
          <Row label="Places">
            {fmt(places.length)} place{places.length === 1 ? "" : "s"}
            <FullList items={places} />
            {droppedIn.length > 0 && (
              <span className="mt-1 block">
                <span className="block text-[12px] text-[var(--warning)]">
                  {fmt(droppedIn.length)} {droppedIn.length === 1 ? "place" : "places"} could not be matched, so {droppedIn.length === 1 ? "it is" : "they are"} not
                  searched:
                </span>
                <FullList items={droppedIn} tone="warn" />
              </span>
            )}
          </Row>
          <Row label="Places left out">
            {out.length ? (
              <>
                {sentOut < out.length
                  ? `${fmt(sentOut)} of ${fmt(out.length)} sent (a search takes at most ${fmt(EXCLUDE_NAMES_MAX)} names: a place AI Ark is sent under several names counts once for each)`
                  : fmt(out.length)}
                <FullList items={out} />
              </>
            ) : (
              "none"
            )}
            {droppedOut.length > 0 && (
              <span className="mt-1 block">
                <span className="block text-[12px] text-[var(--warning)]">
                  {fmt(droppedOut.length)} {droppedOut.length === 1 ? "place" : "places"} to leave out could not be matched, so{" "}
                  {droppedOut.length === 1 ? "it is" : "they are"} not sent as left out:
                </span>
                <FullList items={droppedOut} tone="warn" />
              </span>
            )}
          </Row>
          <Row label="Exclusion terms">
            {r.excludeTerms?.total ? (
              <>
                {fmt(r.excludeTerms.sent)} of {fmt(r.excludeTerms.total)} sent
                {r.excludeTerms.standard ? ` (${fmt(r.excludeTerms.standard)} standard)` : ""}
                {r.excludeTerms.sent < r.excludeTerms.total && (
                  <span className="text-[var(--warning)]">; every company is checked against all of them after the pull</span>
                )}
              </>
            ) : (
              "none"
            )}
          </Row>
          <Row label="Company size">{r.bands?.length ? r.bands.map(bandText).join(", ") : "any"}</Row>
          <Row label="Industries">
            <span className="flex flex-col gap-1">
              {r.industryValues?.length ? <FullList label="To find" items={r.industryValues} /> : <span>Any industry</span>}
              {r.excludeIndustryValues?.length ? <FullList label="Left out" items={r.excludeIndustryValues} /> : null}
            </span>
          </Row>
          <Row label="Company types">
            {types.length ? `no ${types.map((t) => t.replace(/_/g, " ").toLowerCase()).join(" or ")} companies` : "any"}
          </Row>
        </div>
      )}
      {plan.pullBlockers.length > 0 && !plan.blockers.length && (
        <ul className="mt-3 space-y-1.5 text-[12.5px] leading-relaxed text-[var(--warning)]">
          {plan.pullBlockers.map((n) => (
            <li key={n} className="flex gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {n}
            </li>
          ))}
        </ul>
      )}
      {plan.notes.length > 0 && (
        <Details className="mt-3">
          <ul className="space-y-1.5">
            {plan.notes.map((n) => (
              <li key={n} className="flex gap-2">
                <Info className="mt-0.5 size-3.5 shrink-0" /> {n}
              </li>
            ))}
          </ul>
        </Details>
      )}
      {plan.example && (
        <div className="mt-3">
          <button type="button" onClick={() => setShowBody((v) => !v)} className="flex items-center gap-1 text-[12px] font-medium text-primary">
            <ChevronDown className={cn("size-3.5 transition-transform", showBody && "rotate-180")} />
            {showBody ? "Hide" : "Show"} the request{plan.searches > 1 ? " (first search)" : ""}
          </button>
          {showBody && (
            <pre className="mt-2 max-h-80 overflow-auto rounded-xl bg-muted p-3 text-[12px] leading-snug">{JSON.stringify(plan.example, null, 2)}</pre>
          )}
        </div>
      )}
      {setup.targeting && (
        <p className="mt-3 text-[12px] text-muted-foreground">
          Places and exclusions come from the client sheet, last changed{" "}
          {new Date(setup.targeting.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}. See and edit them on the{" "}
          <Link className="underline" href="/clients">
            Clients page
          </Link>
          .
        </p>
      )}
    </Card>
  );
}

// ── Company filters (read-only) ─────────────────────────────────────────────

export function FiltersCard({ setup, onEdit }: { setup: CompaniesSetup; onEdit: (to: EditTarget) => void }) {
  const f = setup.filters;
  // Which lists are in use, in the one list order (P3): saved, else the company Clay lists (on the switch), else the standard ones.
  const where = f.saved
    ? `Saved on the AI Ark tab${f.updatedAt ? ` on ${new Date(f.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}` : ""}, in the People filters.`
    : f.defaultsFrom === "clay"
      ? "Using this client's Clay lists (its company Clay search). Nothing is saved for this client."
      : f.defaultsFrom === "cleaning"
        ? "Standard cleaning lists. Nothing is saved for this client yet."
        : "Nothing is saved for this client: any size, any industry.";
  // What the client's LinkedIn (AI Ark data) company search uses, when it can be read (and it is on the screens).
  const li = LINKEDIN_ON_SCREENS ? setup.linkedin : null;
  const liLists = !li
    ? null
    : li.filtersFrom === "clay"
      ? f.defaultsFrom === "clay"
        ? "uses the same Clay lists"
        : "uses this client's own Clay search lists instead"
      : li.filtersFrom === "saved"
        ? "uses these saved filters too"
        : "uses the standard lists, the same for every client";
  return (
    <Card
      title="Company filters (AI Ark search)"
      sub={where}
      right={
        <Button size="xs" variant="outline" onClick={() => onEdit("filters")}>
          Edit the People filters
        </Button>
      }
    >
      <div className="space-y-2 text-[13px]">
        <Row label="Company size">{f.value.employee_bands.length ? f.value.employee_bands.map(bandText).join(", ") : "any"}</Row>
        <Row label="Industries to find">{f.value.industries.length ? <FullList items={f.value.industries} /> : "any"}</Row>
        <Row label="Industries left out">{f.value.exclude_industries.length ? <FullList items={f.value.exclude_industries} /> : "none"}</Row>
      </div>
      {f.defaultsFrom === "clay" && f.clay && (
        <div className="mt-3 space-y-2">
          <NotSent notSent={f.clay.notSent} />
          {f.clay.renamed.length > 0 && (
            <FullList label="Sent under AI Ark's name for the same industry" items={f.clay.renamed.map((r) => `${r.from} = ${r.to}`)} />
          )}
        </div>
      )}
      <p className="mt-3 text-[12px] leading-relaxed text-muted-foreground">
        {f.defaultsFrom === "clay"
          ? "Used when Search is AI Ark. The client's people pulls use its people Clay lists, with their own sizes and industries. A save of the People filters replaces both."
          : "Used when Search is AI Ark. The same size and industries go into the client's people pulls; job titles, seniority and departments are for people only."}
        {liLists ? ` A ${LINKEDIN_SHOWN} search ${liLists}: pick it as the Search above, then Show the lists.` : ""}
      </p>
    </Card>
  );
}

// ── Count and pull ──────────────────────────────────────────────────────────

type HeldCount = CompanyCountResult & { key: string };

export function PullCard({
  tag,
  setup,
  runs,
  onStarted,
  onReload,
  onEdit,
}: {
  tag: string;
  setup: CompaniesSetup;
  runs: CompanyRun[];
  onStarted: (run: CompanyRun) => void;
  /** The rules or filters changed on the server: load them again. */
  onReload: () => void;
  /** The LinkedIn (AI Ark data) box's edit link. */
  onEdit: (to: EditTarget) => void;
}) {
  const { modes, pipeline, worker, plan } = setup;
  // LinkedIn (AI Ark data) as a source, while it is on the screens; else the pull is the AI Ark search alone.
  const li = LINKEDIN_ON_SCREENS ? setup.linkedin : null;
  const [mode, setMode] = useState<RunMode>(() => (modes.demo.ready ? "demo" : "live"));
  const [source, setSource] = useState<PullSource>(() => (linkedinWhyNot(li, tag, worker) ? "ai_ark" : "linkedin"));
  const [count, setCount] = useState<HeldCount | null>(null);
  const [counting, setCounting] = useState(false);
  const [size, setSize] = useState(() => Math.min(100, pipeline.maxPullSize));
  const [starting, setStarting] = useState(false);

  // Keep the chosen source while it works; otherwise whichever is ready.
  useEffect(() => {
    setMode((m) => (modes[m].ready ? m : modes.demo.ready ? "demo" : "live"));
  }, [modes]);

  // LinkedIn is the default while it can be used for this client (2026-12-08), unless the
  // manager picked a source themselves; back to AI Ark when LinkedIn can't be used any more.
  const liWhy = linkedinWhyNot(li, tag, worker);
  const picked = useRef(false);
  useEffect(() => {
    if (liWhy) setSource("ai_ark");
    else if (!picked.current) setSource("linkedin");
  }, [liWhy]);
  const linkedin = source === "linkedin" && li ? li : null;

  const versions = { rules: setup.targeting?.version ?? null, filters: setup.filters.version, linkedin: li?.version ?? null };
  // A count only counts for the client, mode, source and the versions it was made for.
  const countNow =
    count &&
    count.key === `${tag}|${mode}|${source}` &&
    (linkedin ? count.linkedinVersion === versions.linkedin : count.rulesVersion === versions.rules && count.filtersVersion === versions.filters)
      ? count
      : null;
  const searches = (linkedin ? linkedin.searches : plan?.searches) ?? 0;
  const blockers = (linkedin ? linkedin.blockers : plan?.blockers) ?? [];
  const pullBlockers = (linkedin ? linkedin.pullBlockers : plan?.pullBlockers) ?? [];
  const activeHere = runs.find((r) => isActive(r) && r.client_tag === tag);
  const ceiling = brake(size, searches);
  // The largest pull is the size of one part: a bigger pull runs in parts, one after another.
  const partSize = pipeline.maxPullSize;
  const inParts = Number.isInteger(size) && size > partSize;
  const chain = partsPlan(size, partSize, searches);
  const worst = worstPerCompany(pipeline) * (Number.isFinite(size) ? Math.max(0, size) : 0);
  const presets = [100, 500, 1000, 5000, 10000].filter((n) => n <= pipeline.seriesMax);
  // Every match the count found, up to the most one pull may ask for.
  const allMatches = countNow && countNow.total > 0 ? Math.min(countNow.total, pipeline.seriesMax) : null;
  const left = setup.credits[mode];
  // Pulls stop before AI Ark's balance goes under the pipeline's minimum.
  const lowBalance =
    left?.credits != null && Number.isFinite(size) && left.credits - pipeline.minBalance < size * PER_COMPANY
      ? `The account has ${cr(left.credits)} credits and pulls stop at ${fmt(pipeline.minBalance)}, so this pull may stop early.`
      : null;
  // 5 example companies on the first search, 1 on each other: 0.1 credit each.
  const countCost = PER_COMPANY * 5 + PER_COMPANY * Math.max(0, searches - 1);
  const canCount = pipeline.enabled && modes[mode].ready && !blockers.length && searches > 0 && !(source === "linkedin" && liWhy);

  const pullWhyNot =
    !pipeline.enabled ? "Company pulls are off" :
    pipeline.onList === false ? `${tag} is not on the company pulls' client list (an admin can add it in the settings)` :
    source === "linkedin" && liWhy ? liWhy :
    !modes[mode].ready ? modes[mode].why ?? "Not available" :
    !worker?.online ? "The service that runs pulls is off. Counting works" :
    !worker.companyRuns ? "The worker that is running doesn't do company pulls yet. Counting works" :
    blockers.length ? (linkedin ? `Fix what is listed under the ${LINKEDIN_SHOWN} company search` : "Fix what is listed under “What an AI Ark search asks for”") :
    pullBlockers.length ? pullBlockers[0] :
    activeHere ? "This client already has a pull going" :
    !Number.isInteger(size) || size < 1 || size > pipeline.seriesMax ? `Pull between 1 and ${fmt(pipeline.seriesMax)} companies` :
    inParts && !worker.companyParts ? `The worker that is running can't pull in parts yet: pull at most ${fmt(partSize)}` :
    !countNow ? "Count the matches first: a pull starts after a count of these rules and filters" :
    null;

  const runCount = async () => {
    const key = `${tag}|${mode}|${source}`;
    setCounting(true);
    try {
      const res = await fetch("/api/companies/count", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          linkedin
            ? { tag, mode, source: "linkedin", linkedinVersion: versions.linkedin }
            : { tag, mode, rulesVersion: versions.rules, filtersVersion: versions.filters }
        ),
      });
      const j = await res.json();
      if (!res.ok) {
        if (j.changed) onReload();
        throw new Error(j.error ?? "The count failed");
      }
      setCount({ ...j, key });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCounting(false);
    }
  };

  const start = async () => {
    if (!countNow) return;
    const which = linkedin ? `${LINKEDIN_SHOWN} ` : "";
    const parts = inParts ? ` It runs as ${fmt(chain.parts)} parts of up to ${fmt(partSize)}, one after another.` : "";
    const what =
      mode === "demo"
        ? `a DEMO ${which}pull of ${fmt(size)} companies for ${tag}? They are made up, and nothing is bought from AI Ark.${parts}`
        : inParts
          ? `a LIVE ${which}pull of ${fmt(size)} companies for ${tag}? About ${cr(size * PER_COMPANY)} AI Ark credits in all.${parts} Each part stops itself before passing ${fmt(chain.partBrake)} credits, so the whole pull stops before about ${fmt(chain.whole)}. Website and email searches and email checks add at most about ${usd(worst)}.`
          : `a LIVE ${which}pull of ${fmt(size)} companies for ${tag}? About ${cr(size * PER_COMPANY)} AI Ark credits; the pull stops itself before passing ${fmt(ceiling)}. Website and email searches and email checks add at most about ${usd(worst)}.`;
    if (!window.confirm(`Start ${what}${lowBalance ? ` ${lowBalance}` : ""}`)) return;
    setStarting(true);
    try {
      const res = await fetch("/api/companies/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          linkedin
            ? { tag, mode, size, matchCount: countNow.total, source: "linkedin", linkedinVersion: versions.linkedin }
            : { tag, mode, size, matchCount: countNow.total, rulesVersion: versions.rules, filtersVersion: versions.filters }
        ),
      });
      const j = await res.json();
      if (!res.ok) {
        if (j.changed) {
          onReload();
          throw new Error(`${j.error ?? "Something changed since this page loaded."} The page now shows them as they are: count again, then start.`);
        }
        throw new Error(j.error ?? "Could not start the pull");
      }
      onStarted(j.run);
      const series: CompanySeries | null = j.run?.series ?? null;
      toast.success(
        series
          ? `Pull queued: part 1 of about ${fmt(partsAbout(series, j.run.size_requested))}. The worker picks it up in a few seconds.`
          : "Pull queued. The worker picks it up in a few seconds."
      );
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  return (
    <Card
      title="Pull companies"
      sub="Each company AI Ark returns is added to the client's Companies table on the Clay tab, enriched there, and listed on the Companies tab once a general email is found."
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="w-20 text-[12.5px] text-muted-foreground">From</span>
          <IosSegmentedControl
            size="sm"
            className="w-[220px]"
            value={mode}
            onChange={(v) => {
              setMode(v);
              setCount(null);
            }}
            options={[{ value: "live", label: "AI Ark" }, ...(modes.demo.ready ? [{ value: "demo" as RunMode, label: "Demo" }] : [])]}
          />
          {mode === "live" && !modes.live.ready && <span className="text-[12px] text-[var(--warning)]">{modes.live.why}</span>}
        </div>
        {LINKEDIN_ON_SCREENS && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="w-20 text-[12.5px] text-muted-foreground">Search</span>
            <SourcePicker
              value={source}
              onChange={(v) => {
                picked.current = true;
                setSource(v);
                setCount(null);
              }}
              linkedinWhy={liWhy}
            />
          </div>
        )}
        {linkedin && <LinkedinPlanBox tag={tag} plan={linkedin} onEdit={onEdit} />}

        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={runCount} variant="outline" disabled={counting || !canCount}>
            {counting ? <Loader2 className="animate-spin" /> : <Search />} Count matches
            <span className="text-[12px] text-muted-foreground">
              (up to {cr(countCost)} credit{countCost === 1 ? "" : "s"}
              {mode === "demo" ? ", demo" : ""})
            </span>
          </Button>
        </div>
        {countNow && <CountView count={countNow} />}

        <div className="flex flex-wrap items-center gap-3">
          <span className="w-20 text-[12.5px] text-muted-foreground">How many</span>
          <Input
            type="number"
            min={1}
            max={pipeline.seriesMax}
            value={Number.isFinite(size) ? size : ""}
            onChange={(e) => setSize(Math.floor(Number(e.target.value)))}
            className="h-9 w-28 rounded-full text-[13px] tabular-nums"
            aria-label="Companies to pull"
          />
          {presets.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setSize(n)}
              className={cn("rounded-full px-3 py-1.5 text-[12px] font-medium", size === n ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-accent")}
            >
              {fmt(n)}
            </button>
          ))}
          {allMatches != null && countNow && (
            <button
              type="button"
              onClick={() => setSize(allMatches)}
              title={`${fmt(countNow.total)} at the count. A company in two groups of places is counted twice, so the pull may end sooner, with "No more matches".`}
              className={cn("rounded-full px-3 py-1.5 text-[12px] font-medium", size === allMatches ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-accent")}
            >
              {countNow.total <= pipeline.seriesMax ? "All matches" : `First ${fmt(pipeline.seriesMax)} of ${fmt(countNow.total)}`}
            </button>
          )}
          <span className="text-[12px] text-muted-foreground">
            Over {fmt(partSize)}, the pull runs in parts of up to {fmt(partSize)}, one after another.
          </span>
        </div>

        <div className="space-y-1 rounded-xl bg-muted/60 px-3 py-2 text-[12.5px] leading-relaxed">
          {mode === "demo" ? (
            <p>
              About <b>{cr(size * PER_COMPANY)}</b> demo credits (made up: nothing is bought).
              {inParts && ` It runs as ${fmt(chain.parts)} parts of up to ${fmt(partSize)}, one after another.`}
            </p>
          ) : inParts ? (
            <p>
              <b>AI Ark:</b> about <b>{cr(size * PER_COMPANY)}</b> credits in all (0.1 a company). It runs as {fmt(chain.parts)} parts of up to{" "}
              {fmt(partSize)}, one after another. Each part stops itself before passing {fmt(chain.partBrake)} credits, so the whole pull stops before
              about {fmt(chain.whole)}. Companies already bought in an earlier pull, for any client, are reused free when{" "}
              {linkedin ? "their head office is" : "they are"} in this client&apos;s places.
            </p>
          ) : (
            <p>
              <b>AI Ark:</b> about <b>{cr(size * PER_COMPANY)}</b> credits (0.1 a company). The pull stops itself before passing {fmt(ceiling)}. Companies
              already bought in an earlier pull, for any client, are reused free when {linkedin ? "their head office is" : "they are"} in this client&apos;s
              places.
            </p>
          )}
          <p>
            <b>Searches and checks:</b> at most about <b>{usd(worst)}</b>.
          </p>
          <Details>
            <p>
              That is if every company took the website search and both email searches at their most tool calls, and a Reoon check for AI Ark&apos;s
              email and for each of up to {fmt(pipeline.inboxesPerCompany)} general inboxes. Companies outside the client&apos;s area, excluded by its
              rules, or already in the database cost nothing more. The day&apos;s spend caps hold the rest for the next day.
            </p>
          </Details>
          {left?.credits != null && (
            <p className="text-muted-foreground">
              {cr(left.credits)} AI Ark credits left{mode === "demo" ? " on the demo account" : ""}.
            </p>
          )}
          {lowBalance && (
            <p className="flex gap-2 text-[var(--warning)]">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {lowBalance}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={start} disabled={!!pullWhyNot || starting} title={pullWhyNot ?? undefined}>
            {starting ? <Loader2 className="animate-spin" /> : <Play />} {mode === "demo" ? "Start demo pull" : "Start pull"}
          </Button>
        </div>
        {pullWhyNot && <p className="-mt-2 text-[12px] text-muted-foreground">{pullWhyNot}.</p>}
      </div>
    </Card>
  );
}

function CountView({ count }: { count: CompanyCountResult }) {
  return (
    <div className="rounded-xl border border-border/70 p-3">
      <p className="text-[13.5px]">
        <b className="text-[17px] tabular-nums">{fmt(count.total)}</b> companies match{count.mode === "demo" ? " (demo)" : ""}
        <span className="text-[12px] text-muted-foreground">
          {" "}
          · {cr(count.credits)} AI Ark credit{count.credits === 1 ? "" : "s"} used
        </span>
      </p>
      <p className="mt-0.5 text-[12px] text-muted-foreground">Includes companies already bought in earlier pulls. A pull skips them, or reuses them free.</p>
      {count.perSearch.length > 1 && (
        <Details className="mt-1">
          <p>
            By search: {count.perSearch.map(fmt).join(" + ")}. Each group of places is counted on its own, so a company with offices in two groups counts
            twice.
          </p>
        </Details>
      )}
      {count.sample.length > 0 && (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[520px] text-[12px]">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="py-1 pr-2 font-medium">Company</th>
                <th className="py-1 pr-2 font-medium">Website</th>
                <th className="py-1 pr-2 font-medium">Head office</th>
                <th className="py-1 pr-2 font-medium">Employees</th>
                <th className="py-1 font-medium">Industry</th>
              </tr>
            </thead>
            <tbody>
              {count.sample.map((s, i) => (
                <tr key={i} className="border-t border-border/50 align-top">
                  <td className="py-1 pr-2">{s.name}</td>
                  <td className="py-1 pr-2">{s.domain ?? "not given"}</td>
                  <td className="py-1 pr-2">{s.place ?? "not given"}</td>
                  <td className="py-1 pr-2 tabular-nums">{s.employees ?? "not given"}</td>
                  <td className="py-1">{s.industry ?? "not given"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-1.5 text-[12px] text-muted-foreground">Examples only: they are not kept, so a pull may buy them again.</p>
    </div>
  );
}

// ── The client's pulls ──────────────────────────────────────────────────────

export function PullsCard({ tag, runs, onCancel }: { tag: string; runs: CompanyRun[]; onCancel: (run: CompanyRun) => void }) {
  return (
    <Card title="Pulls" sub={`${tag}'s 10 newest company pulls. A pull in parts has a row for each part.`}>
      {runs.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No company pulls for {tag} yet.</p>
      ) : (
        <div className="divide-y divide-border/60">
          {runs.map((r) => (
            <RunRow key={r.id} run={r} onCancel={() => onCancel(r)} />
          ))}
        </div>
      )}
    </Card>
  );
}

function RunRow({ run, onCancel }: { run: CompanyRun; onCancel: () => void }) {
  const st = RUN_STATUS[run.status] ?? { label: run.status, cls: "bg-muted text-muted-foreground" };
  const pct = run.size_requested ? Math.min(100, Math.round((run.pulled / run.size_requested) * 100)) : 0;
  const when = new Date(run.started_at ?? run.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  // One part of a bigger pull: the whole pull's progress so far.
  const series = run.series ?? null;
  const parts = [
    `${fmt(run.pulled)} of ${fmt(run.size_requested)} pulled`,
    series ? `${fmt(series.before + run.pulled)} of ${fmt(series.total)} pulled across the parts so far` : "",
    run.from_registry ? `${fmt(run.from_registry)} reused free` : "",
    run.bought_before ? `${fmt(run.bought_before)} paid for again (already bought in an earlier pull)` : "",
    `${cr(run.credits_used)} credits`,
    series ? `${cr(Number(series.spent ?? 0) + run.credits_used)} credits across the parts` : "",
    run.match_count != null ? `${fmt(run.match_count)} matches when counted` : "",
  ].filter(Boolean);
  return (
    <div className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-semibold", st.cls)}>
          {run.status === "running" && <Loader2 className="mr-1 inline size-3 animate-spin" />}
          {st.label}
        </span>
        <span className="text-[13px] font-medium">
          {fmt(run.size_requested)} companies
          {series && ` · Part ${fmt(series.part)} of about ${fmt(partsAbout(series, run.size_requested))}`}
          {run.source === "linkedin" && <span className="ml-1 rounded-full bg-primary/12 px-1.5 text-[12px] text-primary">{LINKEDIN_SHOWN}</span>}
          {run.mode === "demo" && <span className="ml-1 rounded-full bg-muted px-1.5 text-[12px] text-muted-foreground">demo</span>}
        </span>
        <span className="text-[12px] text-muted-foreground">
          {run.started_at ? "Started" : "Queued"} {when}
          {run.created_by_name ? ` by ${run.created_by_name}` : ""}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {run.table_id && (
            <Link href={`/leads/clay?t=${run.table_id}`} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <Table2 className="size-3.5" /> Open table
            </Link>
          )}
          {isActive(run) && (
            <Button size="xs" variant="outline" className="text-destructive" onClick={onCancel}>
              <Square className="size-3" /> Cancel
            </Button>
          )}
        </div>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full transition-all", run.status === "error" ? "bg-destructive" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1.5 text-[12px] tabular-nums text-muted-foreground">{parts.join(" · ")}</p>
      {(run.stop_reason || run.last_error) && (
        <p className={cn("mt-1 text-[12px]", run.status === "error" ? "text-destructive" : "text-muted-foreground")}>
          {[run.stop_reason, run.last_error].filter(Boolean).join(" · ")}
        </p>
      )}
    </div>
  );
}
