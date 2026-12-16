"use client";

import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import type { ClientRunIssueView, ClientRunStepView, ClientRunView, EngineRunView, IssueOwner } from "@/lib/client-runs/types";
import { aiArkHref } from "@/lib/aiark/sections";
import { pullHref } from "@/lib/pull/href";
import { credits, ENGINE_STATUS_LABEL, fmt, inTime, isClayStepKey, OWNER_LABEL, PAID_STEP_KEYS, totalsList, when } from "@/lib/client-runs/words";
import { StepCounts, StepStatusBadge } from "./run-parts";

// The run page's sections (/leads/runs/<id>): what came out, what needs
// attention and who can fix it, and one card per step in the client's order
// with its counts in plain words, the engine runs it started and its log. The
// two Clay steps (Find People and Find Companies from LinkedIn (Clay)) spend
// Clay search results, never AI Ark credits: their cards say how many results
// they used, and their pulls link to the Clay tab's search panel.

const PAID = new Set<string>(PAID_STEP_KEYS);
const OWNER_ORDER: IssueOwner[] = ["you", "our_team", "vendor"];

/** The run's numbers, frozen when it closes. */
export function RunTotals({ run }: { run: ClientRunView }) {
  const totals = totalsList(run.totals);
  return (
    <section className="rounded-2xl bg-card p-4 shadow-ios">
      <h2 className="mb-2 text-[15px] font-semibold tracking-tight">What came out</h2>
      {totals.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">Nothing counted yet. The worker counts a run every few minutes and when a step ends.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {totals.map((x) => (
            <div key={x.label} className="rounded-xl bg-muted/50 px-3 py-2">
              <p className="text-[17px] font-semibold tabular-nums">{x.value}</p>
              <p className="text-[11.5px] text-muted-foreground">{x.label}</p>
            </div>
          ))}
        </div>
      )}
      {run.tallied_at && (
        <p className="mt-2 text-[11.5px] text-muted-foreground">
          Counted {when(run.tallied_at)}
          {run.open ? "" : ", frozen when the run closed"}.
        </p>
      )}
    </section>
  );
}

/** The needs-attention lines: who can fix each, what to do and where; those still open first. */
export function Issues({ issues, open }: { issues: ClientRunIssueView[]; open: boolean }) {
  const live = issues.filter((i) => i.state === "open" || i.state === "retrying");
  const settled = issues.filter((i) => i.state === "fixed" || i.state === "ignored");
  if (!issues.length) return null;
  return (
    <section className="rounded-2xl bg-card p-4 shadow-ios">
      <h2 className="mb-2 text-[15px] font-semibold tracking-tight">
        Needs attention{live.length ? ` (${fmt(live.length)})` : ""}
        {!open && live.length > 0 && <span className="ml-2 text-[12px] font-normal text-muted-foreground">as the run closed</span>}
      </h2>
      {live.length === 0 && <p className="text-[13px] text-muted-foreground">Nothing open.</p>}
      {OWNER_ORDER.map((owner) => {
        const list = live.filter((i) => i.owner === owner);
        if (!list.length) return null;
        return (
          <div key={owner} className="mb-3 space-y-1.5 last:mb-0">
            <p className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">{OWNER_LABEL[owner]}</p>
            {list.map((i) => (
              <IssueLine key={i.id} issue={i} />
            ))}
          </div>
        );
      })}
      {settled.length > 0 && (
        <details className="mt-2 text-[12.5px] text-muted-foreground">
          <summary className="cursor-pointer select-none">Cleared ({fmt(settled.length)})</summary>
          <ul className="mt-1 space-y-1">
            {settled.map((i) => (
              <li key={i.id}>
                {i.message} <span className="text-[11.5px]">({i.state === "fixed" ? "cleared" : "ignored"} {when(i.last_seen_at)})</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function IssueLine({ issue: i }: { issue: ClientRunIssueView }) {
  return (
    <div className={cn("rounded-xl px-3 py-2 text-[13px] leading-relaxed", i.severity === "info" ? "bg-muted/40" : "bg-[var(--warning)]/10")}>
      <p>{i.message}</p>
      {(i.fix || i.fix_link) && (
        <p className="mt-0.5 text-[12.5px]">
          {i.fix && <span className="text-muted-foreground">What to do: {i.fix} </span>}
          {i.fix_link && (
            <Link href={i.fix_link} className="font-medium text-primary hover:opacity-80">
              Go there
            </Link>
          )}
        </p>
      )}
      {i.auto_retry && <p className="mt-0.5 text-[12px] text-muted-foreground">Checked again by itself; the run carries on once it clears.</p>}
      {i.samples.length > 0 && <p className="mt-0.5 text-[11.5px] text-muted-foreground">Examples: {i.samples.join(", ")}</p>}
    </div>
  );
}

/**
 * Where an engine run is seen: its table on the Clay tab, the Clay tab's search panel, its section of the AI Ark tab,
 * or the Exports page. A pull's (trigger pull) company searches and Clay pulls are seen in the Clay tab's one section.
 */
export function engineLink(tag: string, e: EngineRunView, trigger: string | null = null): { href: string; label: string } {
  if (trigger === "pull" && (e.kind === "clay_runs" || e.kind === "aiark_company_runs")) return { href: pullHref(tag), label: "in the Clay tab's Pull" };
  switch (e.kind) {
    case "aiark_runs":
      return e.table_id ? { href: `/leads/clay?t=${e.table_id}`, label: "its table" } : { href: `/leads/clay?client=${encodeURIComponent(tag)}`, label: "Clay tab" };
    case "clay_runs":
      // The Clay tab's search panel of the client, on the pull's kind: its pulls with their progress, and Cancel.
      return { href: `/leads/clay?client=${encodeURIComponent(tag)}&clay=${e.step === "people_linkedin" ? "people" : "companies"}`, label: "on the Clay tab" };
    case "aiark_company_runs":
      return { href: aiArkHref(tag, "pull-companies"), label: "on the AI Ark tab" };
    case "aiark_people_runs":
      return { href: aiArkHref(tag, "find-people"), label: "on the AI Ark tab" };
    default:
      return { href: "/exports", label: "on the Exports page" };
  }
}

/** An engine run in a few words: which, its state, how far it got, what it spent. */
export function engineText(e: EngineRunView): string {
  const short = e.id.slice(0, 8);
  const status = ENGINE_STATUS_LABEL[e.status] ?? e.status;
  const spent = e.credits != null ? `, ${credits(e.credits)}` : "";
  switch (e.kind) {
    case "aiark_runs":
      return `AI Ark pull ${short}: ${status}, ${fmt(e.done)}${e.size != null ? ` of ${fmt(e.size)}` : ""} people${spent}`;
    case "aiark_company_runs":
      return `Company pull ${e.part ? `part ${e.part} ` : ""}${short}: ${status}, ${fmt(e.done)}${e.size != null ? ` of ${fmt(e.size)}` : ""} companies${spent}`;
    case "aiark_people_runs":
      return `People run ${short}: ${status}, ${fmt(e.done)} bought${e.size != null ? ` of at most ${fmt(e.size)}` : ""}${spent}`;
    case "clay_runs":
      return `${e.step === "people_linkedin" ? (e.phase === "at_companies" ? "Run 2's " : "") : ""}Clay pull ${short}: ${status}, ${fmt(e.done)}${e.size != null ? ` of ${fmt(e.size)}` : ""} results read, ${fmt(e.written ?? 0)} new rows`;
    default:
      return `Push batch ${short}: ${status}, ${fmt(e.done)}${e.size != null ? ` of ${fmt(e.size)}` : ""} sent`;
  }
}

/** One step: its state and why, its credits, its counts in plain words, the engine runs it started, and its log. */
export function StepCard({ run, step: s, engines }: { run: ClientRunView; step: ClientRunStepView; engines: EngineRunView[] }) {
  const paid = PAID.has(s.step);
  // A Clay step's results used: read from Clay's search, and possibly used by answers that were lost.
  const clayUsed = isClayStepKey(s.step) ? Number(s.counts.results ?? 0) + Number(s.counts.lost_results ?? 0) : 0;
  return (
    <section className="space-y-2 rounded-2xl bg-card p-4 shadow-ios">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] tabular-nums text-muted-foreground">{s.position}.</span>
        <h3 className="text-[14.5px] font-semibold tracking-tight">{s.label}</h3>
        <StepStatusBadge status={s.status} />
        {paid && (s.budget_credits != null || s.credits_used > 0) && (
          <span className="ml-auto text-[12px] text-muted-foreground">
            {credits(s.credits_used)} spent{s.budget_credits != null ? ` of ${credits(s.budget_credits)}` : ""}
            {s.credits_held > 0 ? ` · ${credits(s.credits_held)} set aside` : ""}
          </span>
        )}
        {clayUsed > 0 && (
          <span className="ml-auto text-[12px] text-muted-foreground">
            {fmt(clayUsed)} Clay search result{clayUsed === 1 ? "" : "s"} used{s.size_requested != null ? ` of up to ${fmt(s.size_requested)}` : ""}
          </span>
        )}
      </div>
      {s.reason && <p className="text-[13px] leading-relaxed">{s.reason}</p>}
      {s.status === "waiting" && s.next_try_at && <p className="text-[12px] text-muted-foreground">Checked again {inTime(s.next_try_at)}.</p>}
      {s.last_error && <p className="text-[12px] text-destructive">Last error: {s.last_error}</p>}
      <StepCounts step={s.step} counts={s.counts} />
      {engines.length > 0 && (
        <ul className="space-y-0.5 text-[12.5px]">
          {engines.map((e) => {
            const link = engineLink(run.tag, e, run.trigger);
            return (
              <li key={e.id} className="flex flex-wrap items-center gap-x-2">
                <span>{engineText(e)}</span>
                {e.stop_reason && <span className="text-muted-foreground">({e.stop_reason})</span>}
                <Link href={link.href} className="inline-flex items-center gap-0.5 font-medium text-primary hover:opacity-80">
                  {link.label} <ExternalLink className="size-3" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {s.log.length > 0 && (
        <details className="text-[12.5px]">
          <summary className="cursor-pointer select-none text-muted-foreground">What happened ({fmt(s.log.length)})</summary>
          <ul className="mt-1 space-y-0.5">
            {s.log.map((l, i) => (
              <li key={i} className="flex gap-2">
                <span className="shrink-0 tabular-nums text-muted-foreground">{when(l.at)}</span>
                <span>{l.text}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {s.status === "pending" && !s.reason && <Badge variant="secondary">Starts when its turn comes</Badge>}
    </section>
  );
}
