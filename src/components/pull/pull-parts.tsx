"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Search, ShoppingCart, Square, Table2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { ClayKind } from "@/lib/clay/types";
import type { ClientRunStepStatus } from "@/lib/client-runs/types";
import { STEP_STATUS_LABEL } from "@/lib/client-runs/words";
import type { MapsButtonState, MapsRunView, PullHistoryEntry, PullPlanAnswer, PullProgressView, PullStageView } from "@/lib/pull/types";
import {
  actionAllowed,
  askLines,
  bareReason,
  type CostBox,
  entryTone,
  entryUsed,
  MAPS_TONE,
  mapsRunLine,
  progressRows,
  stageChip,
  stageRows,
  stageSizeWords,
  type Tone,
  when,
} from "@/lib/pull/page";

// The one section's parts on the Clay tab (C2 stage 9): what they show comes in as props, and nothing here asks a
// route (src/components/pull/pull-card.tsx, maps-pull-button.tsx and pull-history.tsx do), so each one renders the
// same in the page and in the tests (scripts/test-client-runs.mjs renders them with the routes' own answers). The
// words are src/lib/pull/page.ts's.

const TONE: Record<Tone, string> = {
  muted: "bg-muted text-muted-foreground",
  primary: "bg-primary/12 text-primary",
  success: "bg-[var(--success)]/15 text-[var(--success)]",
  warning: "bg-[var(--warning)]/15 text-[var(--warning)]",
  destructive: "bg-destructive/12 text-destructive",
};

/** A status chip in one of the section's tones; `spin` while it is going. */
export function Chip({ tone, spin = false, children, title }: { tone: Tone; spin?: boolean; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold", TONE[tone])}>
      {spin && <Loader2 className="size-3 animate-spin" />}
      {children}
    </span>
  );
}

/** A card of the section. */
export function Section({ title, sub, right, children, className }: { title: string; sub?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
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

// ── The stages before a click ───────────────────────────────────────────────

/**
 * The Pull card's three rows (the company searches side by side, run 1, run 2): each stage with its chip (Will run,
 * Waits, Skipped), what it would use and why it waits or is skipped, and a fold with what it asks. The Clay stages'
 * folds open the Clay tab's Find sheets (what Clay is asked in full, and the client's places and keywords for it);
 * AI Ark's points to its filters and its Count matches on the AI Ark tab.
 */
export function StageList({
  answer,
  aiArkLink,
  onOpenClay,
}: {
  answer: Pick<PullPlanAnswer, "tag" | "plan" | "settings">;
  /** The AI Ark tab's Pull companies section for the client (its company filters and Count matches). */
  aiArkLink: string;
  onOpenClay?: (kind: ClayKind) => void;
}) {
  const rows = stageRows(answer);
  if (!rows.length) return null;
  return (
    <div className="divide-y divide-border/60 rounded-xl bg-muted/40">
      {rows.map((row) => (
        <div key={row.key} className="px-3 py-2.5">
          <p className="text-[13px] font-semibold">{row.title}</p>
          <p className="text-[12px] text-muted-foreground">{row.sub}</p>
          <div className="mt-1.5 space-y-2">
            {row.stages.map((s) => (
              <StageLine key={s.stage} stage={s} tag={answer.tag} aiArkLink={aiArkLink} onOpenClay={onOpenClay} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function StageLine({ stage, tag, aiArkLink, onOpenClay }: { stage: PullStageView; tag: string; aiArkLink: string; onOpenClay?: (kind: ClayKind) => void }) {
  const [open, setOpen] = useState(false);
  const chip = stageChip(stage);
  const asks = askLines(stage, tag);
  // Run 2 with no company ready now still runs (the pull's own companies join after their first pass): its reason is a note.
  const note = stage.will === "run" ? stage.reason : null;
  const clayKind: ClayKind | null = stage.stage === "clay_companies" ? "companies" : stage.stage === "aiark_companies" ? null : "people";
  return (
    <div className="text-[12.5px]" data-stage={stage.stage}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{stage.label}</span>
        <Chip tone={chip.tone}>{chip.label}</Chip>
        <span className="tabular-nums text-muted-foreground">{stageSizeWords(stage)}</span>
      </div>
      {stage.will !== "run" && stage.reason && <p className={cn("mt-0.5", stage.will === "wait" ? "text-[var(--warning)]" : "text-muted-foreground")}>{bareReason(stage.reason)}</p>}
      {note && <p className="mt-0.5 text-muted-foreground">{note}</p>}
      {(asks.length > 0 || clayKind || stage.stage === "aiark_companies") && (
        <button type="button" className="mt-1 flex items-center gap-1 text-[12px] font-medium text-primary" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          What it asks
        </button>
      )}
      {open && (
        <div className="mt-1 space-y-1 rounded-lg bg-card px-3 py-2 text-[12px]">
          {asks.map((l, i) => (
            <p key={i}>{l}</p>
          ))}
          {/* The seam for C10's S7 (not built): GET /api/pull's count.clay, null until then, will carry each Clay stage's
              count of matches; it is drawn here, under what the stage asks. AI Ark's count stays its Count matches. */}
          {stage.stage === "aiark_companies" ? (
            <Link href={aiArkLink} className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
              <ExternalLink className="size-3" /> Its company filters, and Count matches, on the AI Ark tab
            </Link>
          ) : (
            clayKind &&
            onOpenClay && (
              <button type="button" className="inline-flex items-center gap-1 font-medium text-primary hover:underline" onClick={() => onOpenClay(clayKind)}>
                <Search className="size-3" />
                {clayKind === "companies"
                  ? "What Clay is asked in full, and the places and keywords: Find Companies (Clay)"
                  : "What Clay is asked in full, and the places and keywords: Find People (Clay)"}
              </button>
            )
          )}
        </div>
      )}
    </div>
  );
}

// ── The cost box ────────────────────────────────────────────────────────────

/** The cost box: the warnings first, then AI Ark, Clay, run 2 and what happens after the pull. */
export function CostBoxView({ box }: { box: CostBox }) {
  const block = (label: string, lines: string[]) =>
    lines.length > 0 && (
      <div className="flex gap-3">
        <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
        <div className="min-w-0 space-y-0.5">
          {lines.map((l, i) => (
            <p key={i}>{l}</p>
          ))}
        </div>
      </div>
    );
  return (
    <div className="space-y-2 rounded-xl border border-border/60 px-3 py-2.5 text-[12.5px]" data-part="cost">
      {box.warnings.map((w, i) => (
        <p key={i} className="text-[var(--warning)]">
          {w}
        </p>
      ))}
      {block("AI Ark", box.aiark)}
      {block("Clay", box.clay)}
      {block("Run 2", box.run2)}
      {block("After it", box.after)}
    </div>
  );
}

// ── An open pull ────────────────────────────────────────────────────────────

/** An open pull as the button row shows it: each stage now, the good emails so far, Cancel and the links. */
export function ProgressView({
  progress,
  cancelling = false,
  onCancel,
  onFollow,
}: {
  progress: PullProgressView;
  cancelling?: boolean;
  onCancel?: () => void;
  /** A link followed: the section closes (a table opens on the Clay tab, under it). */
  onFollow?: () => void;
}) {
  const run = progress.run;
  return (
    <div className="space-y-2 rounded-xl bg-primary/5 px-3 py-2.5 text-[12.5px]" data-part="progress">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-semibold">Pull going</span>
        <span className="text-muted-foreground">
          made {when(run.created_at)}
          {run.requested_by_name ? ` by ${run.requested_by_name}` : ""}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {progress.links.companies && (
            <Link href={progress.links.companies} onClick={onFollow} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <Table2 className="size-3.5" /> Companies table
            </Link>
          )}
          {progress.links.people && (
            <Link href={progress.links.people} onClick={onFollow} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <Table2 className="size-3.5" /> People table
            </Link>
          )}
          <Link href={progress.links.run} onClick={onFollow} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
            <ExternalLink className="size-3.5" /> Run page
          </Link>
          {onCancel && (
            <Button size="xs" variant="outline" className="text-destructive" disabled={cancelling} onClick={onCancel}>
              {cancelling ? <Loader2 className="animate-spin" /> : <Square className="size-3" />} Cancel the pull
            </Button>
          )}
        </div>
      </div>
      <div className="space-y-1.5">
        {progressRows(progress).map((r) => (
          <div key={r.stage} className="flex flex-wrap items-start gap-2" data-stage={r.stage}>
            <span className="w-56 shrink-0 font-medium">{r.label}</span>
            <Chip tone={r.chip.tone} spin={r.chip.tone === "primary"}>
              {r.chip.label}
            </Chip>
            <span className="min-w-0 flex-1 text-muted-foreground">{r.text}</span>
          </div>
        ))}
      </div>
      {progress.goodEmailsSoFar !== null && (
        <p className="text-muted-foreground">
          Good emails so far at what it brought: <span className="font-semibold tabular-nums text-foreground">{progress.goodEmailsSoFar.toLocaleString("en-US")}</span> (counted now, while
          its people are still worked).
        </p>
      )}
    </div>
  );
}

// ── The Maps pull ───────────────────────────────────────────────────────────

/** One Maps pull: its status chip, its words (what is happening, or how it ended), and Cancel while it can be. */
export function MapsRunBlock({ run, label, busy = false, onCancel }: { run: MapsRunView; label: string; busy?: boolean; onCancel?: () => void }) {
  return (
    <div className="space-y-1 text-[12.5px]" data-maps-status={run.status}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">{label}</span>
        <Chip tone={MAPS_TONE[run.status] ?? "muted"} spin={run.open}>
          {run.statusLabel}
        </Chip>
        {run.open && onCancel && run.canCancel && (
          <Button size="xs" variant="outline" className="ml-auto text-destructive" disabled={busy} onClick={onCancel}>
            {busy ? <Loader2 className="animate-spin" /> : <Square className="size-3" />} Cancel the Maps pull
          </Button>
        )}
      </div>
      <p className={cn(run.status === "failed" || run.status === "refused" ? "text-destructive" : "text-muted-foreground")}>{run.open ? run.words : mapsRunLine(run)}</p>
      {run.open && run.cancelNote && <p className="text-muted-foreground">{run.cancelNote}</p>}
    </div>
  );
}

/**
 * What shows under the Maps pull button: why it can't be clicked (not connected: its words; blocked: every check that
 * fails, shown even while not connected), what is worth knowing, the run going and the newest that ended.
 */
export function MapsDetails({ state, busy = false, onCancel }: { state: MapsButtonState; busy?: boolean; onCancel?: () => void }) {
  const why = state.state === "open" ? null : state.why;
  const more = state.state === "blocked" ? state.blockers.slice(1) : state.state === "not_connected" ? state.blockers : [];
  return (
    <div className="space-y-2" data-part="maps" data-maps-state={state.state}>
      {why && <p className={cn("text-[12.5px]", state.state === "not_connected" ? "text-muted-foreground" : "text-[var(--warning)]")}>{why}</p>}
      {more.length > 0 && (
        <div className="text-[12px] text-muted-foreground">
          <p>{state.state === "not_connected" ? "Once connected, it would still be refused for now:" : "Also:"}</p>
          <ul className="list-disc pl-5">
            {more.map((b) => (
              <li key={b.code}>{b.words}</li>
            ))}
          </ul>
        </div>
      )}
      {state.notes.map((n) => (
        <p key={n} className="text-[12px] text-muted-foreground">
          {n}
        </p>
      ))}
      {/* Cancel goes through the scraper app: offered only while this web service is connected to it. */}
      {state.open && <MapsRunBlock run={state.open} label="Now:" busy={busy} onCancel={state.connected ? onCancel : undefined} />}
      {state.last && <MapsRunBlock run={state.last} label="Last Maps pull:" />}
    </div>
  );
}

// ── The history ─────────────────────────────────────────────────────────────

/**
 * One entry of the history: its status, title, mode, when and by whom, its size, what it used, what it brought and why
 * it ended, its stages (a pull or a lead run), and its buttons: its table, its run page, Buy (a people run waiting for
 * it) and its own tab's Cancel. A button whose route is not one of the history's (ACTION_ROUTES) is not drawn.
 */
export function HistoryEntryRow({
  entry,
  busy = false,
  onAct,
  onFollow,
}: {
  entry: PullHistoryEntry;
  busy?: boolean;
  onAct?: (e: PullHistoryEntry, what: "cancel" | "buy") => void;
  /** A link followed: the section closes (a table opens on the Clay tab, under it). */
  onFollow?: () => void;
}) {
  const used = entryUsed(entry);
  return (
    <div className="py-3 first:pt-0 last:pb-0" data-entry={entry.kind}>
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={entryTone(entry)} spin={entry.open}>
          {entry.statusLabel}
        </Chip>
        <span className="text-[13px] font-medium">{entry.title}</span>
        {entry.mode === "demo" && <span className="rounded-full bg-muted px-1.5 text-[12px] text-muted-foreground">demo</span>}
        {entry.mode === "preview" && <span className="rounded-full bg-muted px-1.5 text-[12px] text-muted-foreground">preview</span>}
        <span className="text-[12px] text-muted-foreground">
          {when(entry.at)}
          {entry.by ? ` · ${entry.by}` : ""}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {entry.links.table && (
            <Link href={entry.links.table} onClick={onFollow} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <Table2 className="size-3.5" /> Open table
            </Link>
          )}
          {entry.links.run && (
            <Link href={entry.links.run} onClick={onFollow} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <ExternalLink className="size-3.5" /> Run page
            </Link>
          )}
          {onAct && actionAllowed(entry.buy) && (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => onAct(entry, "buy")}>
              <ShoppingCart className="size-3" /> {entry.buy.label}
            </Button>
          )}
          {onAct && actionAllowed(entry.cancel) && (
            <Button size="xs" variant="outline" className="text-destructive" disabled={busy} onClick={() => onAct(entry, "cancel")}>
              {busy ? <Loader2 className="animate-spin" /> : <Square className="size-3" />} {entry.cancel.label}
            </Button>
          )}
        </div>
      </div>
      {entry.size && <p className="mt-1 text-[12px] tabular-nums text-muted-foreground">Size: {entry.size}</p>}
      {used && <p className="mt-0.5 text-[12px] tabular-nums text-muted-foreground">{used}</p>}
      {entry.lines.map((l, i) => (
        <p key={i} className="mt-0.5 text-[12px] tabular-nums">
          {l}
        </p>
      ))}
      {entry.parts && entry.parts > 1 ? <p className="mt-0.5 text-[12px] text-muted-foreground">In {entry.parts} parts.</p> : null}
      {entry.steps && entry.steps.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-[12px]">
          {entry.steps.map((s) => (
            <li key={s.step} className="flex flex-wrap gap-x-2">
              <span className="font-medium">{s.label}</span>
              <span className="text-muted-foreground">{STEP_STATUS_LABEL[s.status as ClientRunStepStatus] ?? s.status}</span>
              {s.reason && <span className="min-w-0 text-muted-foreground">· {s.reason}</span>}
            </li>
          ))}
        </ul>
      )}
      {entry.note && <p className="mt-1 text-[12px] text-muted-foreground">{entry.note}</p>}
    </div>
  );
}
