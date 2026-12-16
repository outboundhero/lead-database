"use client";

import { CircleAlert, CircleCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import type { ClientRunMode, ClientRunStatus, ClientRunStepStatus, ClientRunSummary, ClientRunView } from "@/lib/client-runs/types";
import {
  credits,
  fmt,
  LINE_GROUPS,
  MODE_LABEL,
  planLines,
  RUN_STATUS_HINT,
  RUN_STATUS_LABEL,
  RUN_STATUS_TONE,
  stepLines,
  STEP_STATUS_LABEL,
  STEP_STATUS_TONE,
  usd,
  WOULD_LABEL,
} from "@/lib/client-runs/words";

// Small parts the lead run pages share: the status badges, the strip of step
// states a list row shows, a preview's plan, and a step's counts in plain
// words (src/lib/client-runs/words.ts).

export function RunStatusBadge({ status }: { status: ClientRunStatus }) {
  return (
    <Badge variant={RUN_STATUS_TONE[status]} title={RUN_STATUS_HINT[status]}>
      {RUN_STATUS_LABEL[status]}
    </Badge>
  );
}

export function StepStatusBadge({ status }: { status: ClientRunStepStatus }) {
  return <Badge variant={STEP_STATUS_TONE[status]}>{STEP_STATUS_LABEL[status]}</Badge>;
}

export function ModeBadge({ mode }: { mode: ClientRunMode }) {
  return (
    <Badge variant={mode === "live" ? "default" : "outline"} title={mode === "live" ? "Buys and pushes" : "Plans every step and starts nothing"}>
      {MODE_LABEL[mode]}
    </Badge>
  );
}

const DOT: Record<ClientRunStepStatus, string> = {
  pending: "bg-muted-foreground/30",
  waiting: "bg-[var(--warning)]",
  running: "bg-primary",
  done: "bg-[var(--success)]",
  skipped: "bg-muted-foreground/20",
  stopped: "bg-[var(--warning)]",
  error: "bg-destructive",
  needs_person: "bg-destructive",
  cancelled: "bg-muted-foreground/40",
};

/** One dot a step, in the client's order; each says its step and state on hover. */
export function StepsStrip({ steps }: { steps: ClientRunSummary["steps"] }) {
  return (
    <span className="inline-flex items-center gap-1" aria-label="Steps">
      {steps.map((s) => (
        <span
          key={s.step}
          title={`${s.label}: ${STEP_STATUS_LABEL[s.status]}${s.reason ? `. ${s.reason}` : ""}`}
          className={cn("size-2.5 rounded-full", DOT[s.status])}
        />
      ))}
    </span>
  );
}

/** The run's money in one line: its credits, their dollars at its price, what it spent and still holds. */
export function MoneyLine({ run }: { run: ClientRunView }) {
  const b = run.budget;
  if (run.mode === "preview") {
    return (
      <p className="text-[13px] text-muted-foreground">
        A preview spends nothing.
        {b?.ok && typeof b.credits === "number" ? ` A live run would get ${credits(b.credits)}${typeof b.usd === "number" ? ` (${usd(b.usd)})` : ""}.` : ""}
      </p>
    );
  }
  if (run.trigger === "pull") {
    // A pull spends from no budget (its sizes come from its one size and the split): what it used, AI Ark's and Clay's.
    const used = Number(run.totals.clay_results ?? 0);
    return (
      <p className="text-[13px]">
        No budget: a pull&apos;s sizes come from its one size and the split, and each engine keeps its own brakes. Spent {credits(run.used_credits)}
        {run.held_credits > 0 ? ` · Set aside for the company search going ${credits(run.held_credits)}` : ""}
        {` · ${fmt(used)} Clay search result${used === 1 ? "" : "s"} used`}
      </p>
    );
  }
  if (!b?.ok) return <p className="text-[13px] text-muted-foreground">{b?.reason ?? "The run's budget is not known."}</p>;
  const spentUsd = typeof b.usdPerCredit === "number" ? ` (${usd(run.used_credits * b.usdPerCredit)})` : " (price not set)";
  // The Clay steps' search results: Clay's own allowance, not AI Ark credits, so beside the money rather than in it.
  const clay = Number(run.totals.clay_results ?? 0);
  return (
    <p className="text-[13px]">
      Budget {credits(b.credits)}
      {typeof b.usd === "number" && typeof b.usdPerCredit === "number" ? ` (${usd(b.usd)} at $${b.usdPerCredit} a credit)` : ""} · Spent {credits(run.used_credits)}
      {spentUsd}
      {run.held_credits > 0 ? ` · Set aside for the searches going ${credits(run.held_credits)}` : ""}
      {clay > 0 ? ` · ${fmt(clay)} Clay search result${clay === 1 ? "" : "s"} used` : ""}
    </p>
  );
}

const CHECK_LABEL: Record<string, string> = {
  price: "AI Ark's price per credit",
  receive: "The client can receive leads",
  campaigns: "Campaigns with room",
  balance: "AI Ark's balance above the minimum",
  clay: "Clay's search results: not paused, and room above the reserve",
};

/** A preview: the checks a live run makes before it buys, then each step's plan. */
export function PreviewPlan({ run }: { run: ClientRunView }) {
  const checks = run.checks ? Object.entries(run.checks) : [];
  return (
    <div className="space-y-3">
      {checks.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Before buying</p>
          {checks.map(([k, c]) => (
            <p key={k} className="flex gap-2 text-[13px] leading-relaxed">
              {c.ok ? (
                <CircleCheck className="mt-0.5 size-4 shrink-0 text-[var(--success)]" />
              ) : (
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
              )}
              <span>
                <span className="font-medium">{CHECK_LABEL[k] ?? k}</span>
                {c.ok ? ": yes." : `: no. ${c.reason ?? ""}`}
              </span>
            </p>
          ))}
        </div>
      )}
      <div className="space-y-2">
        <p className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Each step, in the client&apos;s order</p>
        {run.stepViews.map((s) => {
          const plan = s.plan;
          const would = plan?.would;
          const lines = planLines(s.step, plan);
          return (
            <div key={s.step} className="rounded-xl bg-muted/40 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-medium">{s.label}</span>
                {would ? (
                  <Badge variant={would === "start" ? "success" : would === "watch" ? "secondary" : would === "skip" ? "outline" : "warning"}>
                    {WOULD_LABEL[would]}
                  </Badge>
                ) : (
                  <StepStatusBadge status={s.status} />
                )}
              </div>
              {plan?.reason && <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">{plan.reason}</p>}
              {lines.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-[12.5px] leading-relaxed">
                  {lines.map((l, i) => (
                    <li key={i}>{l}</li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A step's counts in plain words, by group; nothing when it has counted nothing yet. */
export function StepCounts({ step, counts }: { step: ClientRunView["stepViews"][number]["step"]; counts: Record<string, unknown> }) {
  const lines = stepLines(step, counts);
  const groups = LINE_GROUPS.filter((g) => lines[g.key].length > 0);
  if (!groups.length) return null;
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {groups.map((g) => (
        <div key={g.key}>
          <p className={cn("text-[11.5px] font-semibold uppercase tracking-wide", g.key === "failed" ? "text-destructive" : "text-muted-foreground")}>{g.title}</p>
          <ul className="mt-0.5 space-y-0.5 text-[12.5px] leading-relaxed">
            {lines[g.key].map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
