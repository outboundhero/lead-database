"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Ban, Loader2, Play, RefreshCw, Workflow } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AccessDenied } from "@/components/layout/access-denied";
import { useHasPermission } from "@/lib/context/role-context";
import { MoneyLine, ModeBadge, PreviewPlan, RunStatusBadge } from "@/components/client-runs/run-parts";
import { Issues, RunTotals, StepCard } from "@/components/client-runs/run-sections";
import { readRun, startLiveRun } from "@/components/client-runs/run-now";
import type { ClientRunView } from "@/lib/client-runs/types";
import { day, TRIGGER_LABEL, when } from "@/lib/client-runs/words";

// A lead run's page (GET /api/client-runs/<id>): who or what started it, its
// status and money, what came out, what needs attention and who can fix it,
// then every step in the client's order: what it found, what was skipped
// because we already had it (and why), what the client's rules left out, what
// went into campaigns, what is still waiting and what failed, with the engine
// runs it started and a short log. A preview shows its checks and each step's
// plan, and a manager can start the live run from it. A run going can be
// cancelled (POST /api/client-runs/cancel). Managers and up.

export default function LeadRunPage() {
  const canView = useHasPermission("manager");
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === "string" ? params.id : "";
  const [run, setRun] = useState<ClientRunView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    try {
      setRun(await readRun(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the lead run");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (canView) void load();
  }, [canView, load]);

  // While it is going: read again every 10 s, and at once when the page is shown again.
  const open = run?.open === true;
  useEffect(() => {
    if (!open) return;
    const tick = () => {
      if (document.visibilityState === "visible") void load();
    };
    const t = setInterval(tick, 10_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [open, load]);

  const cancel = async () => {
    setCancelling(true);
    try {
      const r = await fetch("/api/client-runs/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string; notes?: string[] };
      if (!r.ok) throw new Error(j.error ?? "Could not cancel the lead run");
      toast.success("The lead run was cancelled. Nothing more is bought for it.");
      for (const n of j.notes ?? []) toast.info(n, { duration: 10_000 });
      setConfirmCancel(false);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not cancel the lead run");
    } finally {
      setCancelling(false);
    }
  };

  const startLive = async () => {
    if (!run) return;
    setStarting(true);
    const why = await startLiveRun(run.tag, router);
    setStarting(false);
    if (why) toast.error(why);
  };

  if (!canView) return <AccessDenied />;
  if (!run) {
    return (
      <div className="flex flex-col gap-4 pb-10">
        <BackLink tag={null} />
        {error ? (
          <p className="rounded-2xl bg-destructive/10 p-4 text-[13px] text-destructive">{error}</p>
        ) : (
          <div className="flex min-h-[200px] items-center justify-center text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
          </div>
        )}
      </div>
    );
  }

  const preview = run.mode === "preview";
  // The price as the run was made, or as the worker found it when it planned the preview (the route checks it again).
  const priced = run.budget?.ok === true || run.checks?.price?.ok === true;
  const canStartLive = preview && !run.open && run.status === "done" && priced;
  return (
    <div className="flex flex-col gap-4 pb-10">
      <BackLink tag={run.tag} />
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex size-10 items-center justify-center rounded-2xl bg-primary/12 text-primary">
          <Workflow className="size-5" strokeWidth={1.75} />
        </div>
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2 text-[22px] font-semibold tracking-tight">
            {run.tag}
            {run.client_name && <span className="text-[15px] font-normal text-muted-foreground">{run.client_name}</span>}
          </h1>
          <p className="text-[12.5px] text-muted-foreground">
            {preview ? "Preview of a lead run" : run.trigger === "pull" ? "A manager's pull from the Clay tab" : "Lead run"}
            {run.trigger === "pull" ? "" : ` · ${TRIGGER_LABEL[run.trigger]}`}
            {run.requested_by_name ? ` by ${run.requested_by_name}` : ""} · made {when(run.created_at)}
            {run.finished_at ? ` · closed ${when(run.finished_at)}` : ""}
            {run.cycle_date && !preview ? ` · counts toward the ${day(run.cycle_date)} batch` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ModeBadge mode={run.mode} />
          <RunStatusBadge status={run.status} />
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {canStartLive && (
            <Button size="sm" onClick={startLive} disabled={starting}>
              {starting ? <Loader2 className="animate-spin" /> : <Play />} Start the live run
            </Button>
          )}
          {run.open && (
            <Button size="sm" variant="outline" onClick={() => setConfirmCancel(true)}>
              <Ban /> Cancel the run
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void load()} aria-label="Reload" disabled={loading}>
            {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          </Button>
        </div>
      </div>

      {error && <p className="rounded-2xl bg-destructive/10 p-3 text-[13px] text-destructive">{error}</p>}

      <section className="space-y-2 rounded-2xl bg-card p-4 shadow-ios">
        {run.note && <p className="text-[14px] font-medium leading-relaxed">{run.note}</p>}
        <MoneyLine run={run} />
        {run.last_error && run.open && <p className="text-[12.5px] text-muted-foreground">The worker&apos;s last look hit an error, tried again shortly: {run.last_error}</p>}
        {preview && run.status === "done" && !priced && (
          <p className="flex gap-2 text-[13px]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
            <span>A live run can&apos;t start yet: {run.budget?.reason ?? "AI Ark's price per credit isn't set."}</span>
          </p>
        )}
      </section>

      {preview ? (
        run.status === "cancelled" ? null : (
          <section className="rounded-2xl bg-card p-4 shadow-ios">
            <PreviewPlan run={run} />
          </section>
        )
      ) : (
        <>
          <RunTotals run={run} />
          <Issues issues={run.issues} open={run.open} />
          <section className="space-y-3">
            <h2 className="text-[15px] font-semibold tracking-tight">Each step, in the client&apos;s order</h2>
            {run.stepViews.map((s) => (
              <StepCard key={s.step} run={run} step={s} engines={run.engines.filter((e) => e.step === s.step)} />
            ))}
          </section>
        </>
      )}

      <Dialog open={confirmCancel} onOpenChange={(o) => !o && !cancelling && setConfirmCancel(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel {run.tag}&apos;s lead run?</DialogTitle>
            <DialogDescription>
              Its searches are told to stop: nothing more is bought for it. What they bought so far stays in the client&apos;s tables and is still
              worked. New leads added after this are not pushed by the run, and its numbers stop changing.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setConfirmCancel(false)} disabled={cancelling}>
              Keep it going
            </Button>
            <Button size="sm" variant="destructive" onClick={cancel} disabled={cancelling}>
              {cancelling ? <Loader2 className="animate-spin" /> : <Ban />} Cancel the run
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function BackLink({ tag }: { tag: string | null }) {
  return (
    <Link
      href={tag ? `/leads/runs?client=${encodeURIComponent(tag)}` : "/leads/runs"}
      className="flex w-fit items-center gap-1 text-[13px] font-medium text-primary hover:opacity-80"
    >
      <ArrowLeft className="size-4" /> Lead runs
    </Link>
  );
}
