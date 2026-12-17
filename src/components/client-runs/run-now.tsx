"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { AlertTriangle, Loader2, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ClientRunMode, ClientRunSummary, ClientRunView, RunNowAnswer } from "@/lib/client-runs/types";
import { alreadyOpenWords, credits, usd } from "@/lib/client-runs/words";
import { MoneyLine, PreviewPlan, RunStatusBadge } from "./run-parts";

// Run now (POST /api/client-runs), on the client's row of the Clients page and
// on the Companies tab. The button opens a confirm that asks for a preview
// first: it plans every step and starts nothing (the worker plans it at its
// next look, about once a minute). Once the preview is planned it shows what
// each step would do, and a manager can start the live run, which opens its
// page. A client with a run going gets that run instead: one run per client
// at a time, a pull from the Clay tab included (it is named as a pull). The
// route checks the role and every rule; this only shows them.

/** Asks the route for a run of the client: { status, body }. Never throws for an answer the route gave. */
export async function askRunNow(tag: string, mode: ClientRunMode): Promise<{ status: number; body: RunNowAnswer }> {
  const r = await fetch("/api/client-runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tag, mode }),
  });
  const body = (await r.json().catch(() => ({}))) as RunNowAnswer;
  return { status: r.status, body };
}

/** One run, all of it (GET /api/client-runs/<id>). */
export async function readRun(id: string, signal?: AbortSignal): Promise<ClientRunView> {
  const r = await fetch(`/api/client-runs/${encodeURIComponent(id)}`, { signal, cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as { run?: ClientRunView; error?: string };
  if (!r.ok || !j.run) throw new Error(j.error ?? "Could not load the lead run");
  return j.run;
}

/**
 * Starts the live run after a preview: opens its page, or the run already
 * going. Answers the reason when nothing was started.
 */
export async function startLiveRun(tag: string, router: ReturnType<typeof useRouter>): Promise<string | null> {
  try {
    const { status, body } = await askRunNow(tag, "live");
    if (status === 201 && body.run) {
      toast.success(`Lead run started for ${tag}.`);
      router.push(`/leads/runs/${body.run.id}`);
      return null;
    }
    if (status === 409 && body.code === "already_open" && body.run?.mode === "live") {
      toast.info(body.error ?? alreadyOpenWords(body.run).going);
      router.push(`/leads/runs/${body.run.id}`);
      return null;
    }
    return body.error ?? "The live run could not start.";
  } catch {
    return "Could not reach the server.";
  }
}

export function RunNowButton({
  tag,
  size = "sm",
  variant = "default",
  className,
  onClosed,
}: {
  tag: string;
  size?: "sm" | "xs";
  variant?: "default" | "outline" | "tinted";
  className?: string;
  /** Called when the confirm closes, so the page can read its runs again. */
  onClosed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    onClosed?.();
  };
  return (
    <>
      <Button size={size} variant={variant} className={className} onClick={() => setOpen(true)} title={`Preview, then start a lead run for ${tag}`}>
        <Play /> Run now
      </Button>
      <Dialog open={open} onOpenChange={(o) => !o && close()}>
        <DialogContent className="sm:max-w-2xl">{open && <RunNowBody tag={tag} onClose={close} />}</DialogContent>
      </Dialog>
    </>
  );
}

type Phase =
  | { kind: "asking" }
  | { kind: "refused"; error: string }
  | { kind: "going"; run: ClientRunSummary }
  | { kind: "planning"; id: string; since: number }
  | { kind: "planned"; run: ClientRunView };

const PLAN_WAIT_SLOW_MS = 120_000;

/** The confirm's body, made fresh each time it opens: one preview each time. */
function RunNowBody({ tag, onClose }: { tag: string; onClose: () => void }) {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>({ kind: "asking" });
  const [now, setNow] = useState(() => Date.now());
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  // The preview, asked for once.
  useEffect(() => {
    let gone = false;
    askRunNow(tag, "preview")
      .then(({ status, body }) => {
        if (gone) return;
        if (status === 201 && body.run) setPhase({ kind: "planning", id: body.run.id, since: Date.now() });
        else if (status === 409 && body.code === "already_open" && body.run) {
          setPhase(body.run.mode === "preview" ? { kind: "planning", id: body.run.id, since: Date.now() } : { kind: "going", run: body.run });
        } else setPhase({ kind: "refused", error: body.error ?? "Run now could not make a preview." });
      })
      .catch(() => !gone && setPhase({ kind: "refused", error: "Could not reach the server." }));
    return () => {
      gone = true;
    };
  }, [tag]);

  // Read every 2.5 s until the worker has planned it.
  const planningId = phase.kind === "planning" ? phase.id : null;
  useEffect(() => {
    if (!planningId) return;
    let gone = false;
    let ctl: AbortController | null = null;
    const tick = async () => {
      if (ctl) return;
      const mine = new AbortController();
      ctl = mine;
      try {
        const run = await readRun(planningId, mine.signal);
        if (!gone && !run.open) setPhase({ kind: "planned", run });
      } catch {
        /* the next tick tries again */
      } finally {
        if (ctl === mine) ctl = null;
        if (!gone) setNow(Date.now());
      }
    };
    void tick();
    const t = setInterval(tick, 2_500);
    return () => {
      gone = true;
      clearInterval(t);
      ctl?.abort();
    };
  }, [planningId]);

  const start = async () => {
    setStarting(true);
    setStartError(null);
    const why = await startLiveRun(tag, router);
    setStarting(false);
    if (why) setStartError(why);
    else onClose();
  };

  const planned = phase.kind === "planned" ? phase.run : null;
  const failing = planned?.checks ? Object.values(planned.checks).filter((c) => !c.ok && c.code !== "no_price") : [];
  // The price as the run was made, or as the worker found it when it planned the preview (the route checks it again).
  const noPrice = planned ? planned.budget?.ok !== true && planned.checks?.price?.ok !== true : false;
  const b = planned?.budget;
  return (
    <>
      <DialogHeader>
        <DialogTitle>Run now: {tag}</DialogTitle>
        <DialogDescription>
          First a preview: it plans every step in the client&apos;s order and starts nothing. Then you can start the live run, which buys within
          the client&apos;s budget and pushes the new leads into its campaigns.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3 text-[13px] leading-relaxed">
        {phase.kind === "asking" && (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Asking for a preview…
          </p>
        )}
        {phase.kind === "refused" && <p className="rounded-xl bg-destructive/10 p-3 text-destructive">{phase.error}</p>}
        {phase.kind === "going" && (
          <div className="space-y-2 rounded-xl bg-muted/50 p-3">
            <p className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{alreadyOpenWords(phase.run).going}</span> <RunStatusBadge status={phase.run.status} />
            </p>
            {phase.run.note && <p className="text-muted-foreground">{phase.run.note}</p>}
            <p className="text-muted-foreground">One run per client at a time: open it to see where it is, or cancel it there.</p>
          </div>
        )}
        {phase.kind === "planning" && (
          <div className="space-y-1">
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Planning the preview. The worker plans it at its next look, within about a minute (
              {Math.max(0, Math.round((now - phase.since) / 1000))} s so far).
            </p>
            {now - phase.since > PLAN_WAIT_SLOW_MS && (
              <p className="text-[var(--warning)]">
                Still waiting for the worker. You can close this: the preview appears on the Lead runs page once it is planned.
              </p>
            )}
          </div>
        )}
        {planned && (
          <>
            {planned.note && <p className="font-medium">{planned.note}</p>}
            {planned.status === "cancelled" ? null : (
              <>
                <MoneyLine run={planned} />
                <PreviewPlan run={planned} />
              </>
            )}
            {noPrice && (
              <p className="flex gap-2 rounded-xl bg-[var(--warning)]/12 p-3">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                <span>A live run can&apos;t start yet: {b?.reason ?? "AI Ark's price per credit isn't set."}</span>
              </p>
            )}
            {!noPrice && failing.length > 0 && (
              <p className="flex gap-2 rounded-xl bg-[var(--warning)]/12 p-3">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                <span>A live run would start but buy nothing until this clears, then carry on by itself: {failing[0].reason}</span>
              </p>
            )}
            {!noPrice && typeof b?.credits === "number" && (
              <p className="text-muted-foreground">
                The live run may spend up to {credits(b.credits)}
                {typeof b.usd === "number" ? ` (${usd(b.usd)})` : ""} of AI Ark credits, the client&apos;s new-lead budget, and counts toward this batch.
              </p>
            )}
          </>
        )}
        {startError && <p className="rounded-xl bg-destructive/10 p-3 text-destructive">{startError}</p>}
      </div>

      <DialogFooter className="sm:justify-between">
        <div>
          {(planned || phase.kind === "planning") && (
            <Button size="sm" variant="ghost" asChild>
              <Link href={`/leads/runs/${planned?.id ?? (phase.kind === "planning" ? phase.id : "")}`} onClick={onClose}>
                Open the preview&apos;s page
              </Link>
            </Button>
          )}
        </div>
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button size="sm" variant="outline" onClick={onClose}>
            Close
          </Button>
          {phase.kind === "going" && (
            <Button size="sm" asChild>
              <Link href={`/leads/runs/${phase.run.id}`} onClick={onClose}>
                Open the run
              </Link>
            </Button>
          )}
          {planned && planned.status !== "cancelled" && (
            <Button size="sm" onClick={start} disabled={starting || noPrice}>
              {starting ? <Loader2 className="animate-spin" /> : <Play />} Start the live run
            </Button>
          )}
        </div>
      </DialogFooter>
    </>
  );
}
