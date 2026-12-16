"use client";

import { useEffect, useState } from "react";
import { Loader2, PencilLine, Play, RotateCcw } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { withNames, type CellDetail, type CellStatus, type EnrichColumn } from "@/lib/enrich/types";
import { ColumnIcon, FOUND_COLUMN, KIND_LABEL, notRunHere, writtenElsewhere } from "./clay-cell";

// The panel a cell click opens: what the cell holds and why — Clay's formula
// or run condition for the column (with column names, as Clay shows them), the
// values it read, the client's own Clay value when one was imported, and every
// provider call made for it.

const STATUS: Record<CellStatus, { label: string; variant: "success" | "secondary" | "warning" | "destructive" | "tinted" }> = {
  done: { label: "Has a value", variant: "success" },
  empty: { label: "No result", variant: "secondary" },
  skipped: { label: "Run condition not met", variant: "secondary" },
  error: { label: "Error", variant: "destructive" },
  needs_key: { label: "Needs key", variant: "warning" },
  running: { label: "Running", variant: "tinted" },
};

/** A held row: only the worker starts it, once its client is on the switch of its table (129, 130). */
const HELD_NOTES: Record<string, string> = {
  companies_v2:
    "Held: a Google Maps place from the client's inbound URL. Nothing runs or is spent on it until the client is switched on (Company pulls, in the Companies tab's settings); then the worker starts it.",
  people_v1:
    "Held: a no-email row of an upload. It is worked once its client is on People runs (in the Companies tab's settings); nothing runs or is spent on it until then.",
};
const heldNote = (template: string | null | undefined) =>
  (template && HELD_NOTES[template]) || "Held: nothing runs or is spent on this row until the worker releases it.";
/** A held People row the worker copied from an AI Ark pull (its source "AI Ark pull <date>: no email"): what it waits for. */
const PULL_HELD_NOTE =
  "Held: a person an AI Ark pull bought with no email. The worker starts it while its client is on People runs, at most 2,000 rows of this table at a time; nothing runs or is spent on it until then.";
const pullHeldNote = (row: { source_label: string | null }) => (row.source_label?.startsWith("AI Ark pull") ? PULL_HELD_NOTE : null);

function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("space-y-1.5", className)}>
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Code({ text, limit = 700 }: { text: string; limit?: number }) {
  const [open, setOpen] = useState(false);
  const long = text.length > limit;
  return (
    <div className="rounded-xl bg-muted/70 p-2.5">
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
        {open || !long ? text : `${text.slice(0, limit)}…`}
      </pre>
      {long && (
        <button type="button" onClick={() => setOpen((o) => !o)} className="mt-1 text-[11px] font-medium text-primary">
          {open ? "Show less" : `Show all ${text.length.toLocaleString("en-US")} characters`}
        </button>
      )}
    </div>
  );
}

const pretty = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** A personalisation AI step of a People or General (pipeline) table: a client's own text can replace its prompt. */
const isPromptStep = (col: EnrichColumn, template: string | null | undefined) =>
  (template === "people_v1" || template === "inboxes_v1") &&
  col.action === "ai_web" &&
  Array.isArray(col.config?.flag) &&
  (col.config.flag as unknown[]).includes("personalisation");

export function CellPanel({
  target,
  onClose,
  onRun,
  canRun,
  copy,
  run: isRun,
  onEditPrompt,
}: {
  target: { row: number; col: string } | null;
  onClose: () => void;
  onRun: (rowId: number, column: string | null) => Promise<void>;
  canRun: boolean;
  /** The table is a hand-seeded copy of the client's Clay table. */
  copy?: boolean;
  /** The table is an AI Ark run's: its find_email column is written by the pulls' copy. */
  run?: boolean;
  /** Opens the prompt editor on this step ("Edit prompt"), for a personalisation AI step. */
  onEditPrompt?: (col: EnrichColumn) => void;
}) {
  const [detail, setDetail] = useState<CellDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"cell" | "row" | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!target) return;
    const ctl = new AbortController();
    setError(null);
    fetch(`/api/enrich/cell?row=${target.row}&col=${encodeURIComponent(target.col)}`, { signal: ctl.signal })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load the cell");
        setDetail(j);
      })
      .catch((e) => {
        if (e.name !== "AbortError") setError(e.message);
      });
    return () => ctl.abort();
  }, [target, tick]);

  // While the row is being worked on, refresh the panel with it.
  useEffect(() => {
    if (!target || !detail || (detail.row.run_status !== "queued" && detail.row.run_status !== "running")) return;
    const t = setTimeout(() => setTick((n) => n + 1), 2_500);
    return () => clearTimeout(t);
  }, [target, detail]);

  const shown = detail && target && detail.column.key === target.col && detail.row.id === target.row ? detail : null;
  const col = shown?.column;
  const names = shown?.columnNames ?? {};
  const status = shown?.cell?.status;
  // What a held row waits for: a person copied from an AI Ark pull, else what its table's template holds.
  const heldText = shown ? (pullHeldNote(shown.row) ?? heldNote(shown.row.template)) : undefined;

  const run = async (scope: "cell" | "row") => {
    if (!shown) return;
    setBusy(scope);
    try {
      await onRun(shown.row.id, scope === "cell" ? shown.column.key : null);
      setTick((n) => n + 1);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet open={!!target} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="gap-0 sm:max-w-xl">
        <SheetHeader className="border-b border-border/60 pr-12">
          <SheetTitle className="flex items-center gap-2">
            {col && <ColumnIcon col={col} className="size-4" />}
            <span className="truncate">{col?.name ?? "Cell"}</span>
          </SheetTitle>
          <SheetDescription>
            {col
              ? [
                  KIND_LABEL[col.kind],
                  col.provider && col.provider !== KIND_LABEL[col.kind] ? col.provider : null,
                  shown?.row.title,
                  shown?.row.source_label ? `from ${shown.row.source_label}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : error ?? "Loading…"}
          </SheetDescription>
        </SheetHeader>

        {!shown ? (
          <div className="flex flex-1 items-center justify-center text-muted-foreground">
            {error ? <span className="text-destructive">{error}</span> : <Loader2 className="size-5 animate-spin" />}
          </div>
        ) : (
          <div className="flex-1 space-y-5 overflow-y-auto p-4">
            <Section title="Value">
              <div className="flex flex-wrap items-center gap-2">
                {status && writtenElsewhere(col!, { run: isRun }) ? (
                  // The step that wrote it worded it (Added, Held back, Not added ...); "Run condition not met" would be wrong here.
                  <Badge variant={status === "done" ? "success" : status === "error" ? "destructive" : status === "running" ? "tinted" : "secondary"}>
                    {shown.cell?.display || STATUS[status].label}
                  </Badge>
                ) : status ? (
                  <Badge variant={STATUS[status].variant}>{STATUS[status].label}</Badge>
                ) : writtenElsewhere(col!, { run: isRun }) ? (
                  <Badge variant="secondary">{col!.key === FOUND_COLUMN ? "Not sent yet" : "Not added"}</Badge>
                ) : notRunHere(col!, { run: isRun }) ? (
                  <Badge variant="secondary">{copy ? "Clay copy: not run here" : "Not built yet"}</Badge>
                ) : (
                  <Badge variant="secondary">{shown.row.run_status === "done" ? "Not set" : shown.row.run_status === "held" ? "Held" : "Queued"}</Badge>
                )}
                {shown.cell && shown.cell.runs > 0 && (
                  <span className="text-[11px] text-muted-foreground">
                    {shown.cell.runs} provider call{shown.cell.runs === 1 ? "" : "s"}
                  </span>
                )}
              </div>
              {shown.cell?.value !== null && shown.cell?.value !== undefined && <Code text={pretty(shown.cell.value)} limit={1500} />}
              {shown.cell?.note && <p className="text-[12.5px] text-muted-foreground">{shown.cell.note}</p>}
              {/* C7: the company's general email search record (the email searches and the Outcome of a Companies row). */}
              {shown.general_search && <p className="text-[12.5px] text-muted-foreground">{shown.general_search.line}</p>}
              {shown.row.last_error && shown.row.run_status !== "done" && (
                <p className="text-[12.5px] text-destructive">Row: {shown.row.last_error}</p>
              )}
              {shown.row.run_status === "held" && <p className="text-[12.5px] text-muted-foreground">{heldText}</p>}
            </Section>

            {shown.row.reference !== null && shown.row.reference !== undefined && (
              <Section title="Clay had">
                <Code text={shown.row.reference || "(empty)"} limit={600} />
              </Section>
            )}

            {col!.description && (
              <Section title="What this column does">
                <p className="text-[13px] leading-relaxed">{col!.description}</p>
              </Section>
            )}

            {shown.reads.length > 0 && (
              <Section title="Reads">
                <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60">
                  {shown.reads.map((r) => (
                    <div key={r.key} className="flex items-baseline gap-3 px-2.5 py-1.5 text-[12px]">
                      <span className="w-40 shrink-0 truncate text-muted-foreground">{r.name}</span>
                      <span className="min-w-0 flex-1 truncate">
                        {r.status === "done" ? r.display : <span className="italic text-muted-foreground">{r.status === "skipped" ? "Run condition not met" : r.status ?? "empty"}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {col!.run_if && (
              <Section title={col!.clay_field_id ? "Run condition (Clay's, verbatim)" : "Run condition"}>
                <Code text={withNames(col!.run_if, names)} />
              </Section>
            )}
            {col!.formula && (
              <Section title={col!.clay_field_id ? "Formula (Clay's, verbatim)" : "Formula"}>
                <Code text={withNames(col!.formula, names)} />
              </Section>
            )}
            {col!.waterfall && (
              <Section title={`Waterfall — first non-empty of ${col!.waterfall.length} steps`}>
                <div className="space-y-1.5">
                  {col!.waterfall.map((s, i) => (
                    <div key={i} className="flex gap-2">
                      <span className="mt-2.5 w-4 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">{i + 1}</span>
                      <div className="min-w-0 flex-1">
                        <Code text={withNames(s, names)} limit={300} />
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            )}
            {onEditPrompt && isPromptStep(col!, shown.row.template) && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-primary/5 px-3 py-2">
                <span className="text-[12.5px]">
                  {col!.config?.prompt_source === "edited" ? "This step runs the client's own prompt (edited)." : "This step runs the Clay prompt."}
                </span>
                <Button size="xs" variant="tinted" className="ml-auto" onClick={() => onEditPrompt(col!)}>
                  <PencilLine /> Edit prompt
                </Button>
              </div>
            )}
            {col!.kind === "action" && Object.keys(col!.inputs ?? {}).length > 0 && (
              <Section title="Inputs">
                {Object.entries(col!.inputs).map(([k, v]) => (
                  <div key={k} className="space-y-1">
                    <span className="text-[11px] font-medium">{k}</span>
                    <Code text={withNames(v, names)} limit={400} />
                  </div>
                ))}
              </Section>
            )}

            {shown.runs.length > 0 && (
              <Section title="Provider calls">
                <div className="space-y-2">
                  {shown.runs.map((r) => (
                    <details key={r.id} className="rounded-xl border border-border/60 px-2.5 py-1.5 text-[12px]">
                      <summary className="flex cursor-pointer items-center gap-2">
                        <span className={cn("font-medium", r.status === "error" ? "text-destructive" : r.status === "done" ? "text-[var(--success)]" : "text-muted-foreground")}>
                          {r.status}
                        </span>
                        <span className="text-muted-foreground">
                          {r.provider}
                          {r.http_status ? ` · HTTP ${r.http_status}` : ""}
                          {r.duration_ms != null ? ` · ${(r.duration_ms / 1000).toFixed(1)}s` : ""}
                        </span>
                        <span className="ml-auto text-[11px] text-muted-foreground">{new Date(r.started_at).toLocaleString()}</span>
                      </summary>
                      <div className="mt-2 space-y-2">
                        {r.error && <p className="text-destructive">{r.error}</p>}
                        <Code text={pretty({ request: r.request, response: r.response })} limit={1200} />
                      </div>
                    </details>
                  ))}
                </div>
              </Section>
            )}
          </div>
        )}

        {shown && canRun && col!.phase === 1 && (
          <div className="flex gap-2 border-t border-border/60 p-3">
            {col!.kind !== "input" && (
              <Button
                size="sm"
                variant="tinted"
                disabled={!!busy || shown.row.run_status === "running" || shown.row.run_status === "held"}
                title={shown.row.run_status === "held" ? heldText : undefined}
                onClick={() => run("cell")}
              >
                {busy === "cell" ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                Re-run this cell
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!!busy || shown.row.run_status === "running" || shown.row.run_status === "held"}
              title={shown.row.run_status === "held" ? heldText : undefined}
              onClick={() => run("row")}
            >
              {busy === "row" ? <Loader2 className="animate-spin" /> : <Play />}
              Re-run row
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
