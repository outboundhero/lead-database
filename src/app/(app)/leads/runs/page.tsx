"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, Loader2, RefreshCw, Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AccessDenied } from "@/components/layout/access-denied";
import { useHasPermission } from "@/lib/context/role-context";
import { ClientSelector } from "@/components/filters/client-selector";
import { ModeBadge, RunStatusBadge, StepsStrip } from "@/components/client-runs/run-parts";
import type { ClientRunSummary, RunsAnswer } from "@/lib/client-runs/types";
import { ago, credits, fmt, TRIGGER_LABEL, when } from "@/lib/client-runs/words";

// The Lead runs page: each client's lead run going now, then every run that
// has closed, newest first (GET /api/client-runs); ?client=TAG shows one
// client's. A row opens its run's page (/leads/runs/<id>). Runs start with
// Run now, on the client's row of the Clients page and on the Companies tab.
// Managers and up, like the routes.

export default function LeadRunsPage() {
  return (
    <Suspense fallback={null}>
      <LeadRuns />
    </Suspense>
  );
}

function LeadRuns() {
  const canView = useHasPermission("manager");
  const router = useRouter();
  const tag = useSearchParams().get("client")?.trim().toUpperCase() || null;
  const [data, setData] = useState<RunsAnswer | null>(null);
  const [more, setMore] = useState<ClientRunSummary[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // An answer is used only if it still belongs to the client on screen.
  const seq = useRef(0);

  const load = useCallback(
    async (before: string | null = null) => {
      const mine = ++seq.current;
      setLoading(true);
      try {
        const q = new URLSearchParams({ limit: "30" });
        if (tag) q.set("client", tag);
        if (before) q.set("before", before);
        const r = await fetch(`/api/client-runs?${q}`, { cache: "no-store" });
        const j = (await r.json()) as RunsAnswer & { error?: string };
        if (mine !== seq.current) return;
        if (!r.ok) throw new Error(j.error ?? "Could not load the lead runs");
        if (before) setMore((m) => [...m, ...j.history]);
        else {
          setData(j);
          setMore([]);
        }
        setNext(j.next);
        setError(null);
      } catch (e) {
        if (mine === seq.current) setError(e instanceof Error ? e.message : "Could not load the lead runs");
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [tag]
  );

  useEffect(() => {
    if (canView) void load();
  }, [canView, load]);

  // While a run is going: read again every 15 s, and at once when the page is shown again.
  const going = (data?.open.length ?? 0) > 0;
  useEffect(() => {
    if (!going) return;
    const tick = () => {
      if (document.visibilityState === "visible") void load();
    };
    const t = setInterval(tick, 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [going, load]);

  if (!canView) return <AccessDenied />;
  const history = [...(data?.history ?? []), ...more];
  const state = data?.state ?? null;
  return (
    <div className="flex flex-col gap-4 pb-10">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-2xl bg-primary/12 text-primary">
            <Workflow className="size-5" strokeWidth={1.75} />
          </div>
          <div>
            <h1 className="text-[22px] font-semibold tracking-tight">Lead runs</h1>
            <p className="text-[12.5px] text-muted-foreground">
              Each client&apos;s run of its searches in its order: what ran, what came out, and what went into its campaigns
            </p>
          </div>
        </div>
        <div className="ml-2">
          <ClientSelector clientTag={tag} onChange={(t) => router.replace(t ? `/leads/runs?client=${encodeURIComponent(t)}` : "/leads/runs")} />
        </div>
        <div className="ml-auto">
          <Button size="sm" variant="outline" onClick={() => void load()} aria-label="Reload" disabled={loading}>
            {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          </Button>
        </div>
      </div>

      {error && <p className="rounded-2xl bg-destructive/10 p-4 text-[13px] text-destructive">{error}</p>}
      {!data && !error && (
        <div className="flex min-h-[160px] items-center justify-center text-muted-foreground">
          <Loader2 className="size-5 animate-spin" />
        </div>
      )}
      {data && !data.ready && (
        <p className="rounded-2xl bg-[var(--warning)]/12 p-4 text-[13px]">Lead runs are not set up in this database yet (migration 155).</p>
      )}

      {state && (state.blockers.length > 0 || state.liveBlocker) && (
        <div className="flex gap-3 rounded-2xl bg-muted/60 p-4 text-[13px] leading-relaxed">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
          <div className="space-y-1">
            {state.blockers.map((b) => (
              <p key={b}>{b}</p>
            ))}
            {state.liveBlocker && state.blockers.length === 0 && <p>{state.liveBlocker}</p>}
          </div>
        </div>
      )}
      {state && state.blockers.length === 0 && (
        <p className="text-[12.5px] text-muted-foreground">
          Run now is on for {fmt(Object.values(state.steps).filter(Boolean).length)} step
          {Object.values(state.steps).filter(Boolean).length === 1 ? "" : "s"}
          {state.price.credits != null ? ` · ${credits(state.price.credits)} a run, the client's new-lead budget` : ""}
          {state.worker?.lastLook ? ` · the worker last looked at the runs ${ago(state.worker.lastLook)}` : ""}. Start a run from the client&apos;s row
          on the Clients page, or from the Companies tab.
        </p>
      )}

      {data?.ready && (
        <>
          <section className="space-y-2">
            <h2 className="text-[15px] font-semibold tracking-tight">Going now</h2>
            <div className="overflow-hidden rounded-2xl bg-card shadow-ios">
              {data.open.length === 0 && <p className="p-4 text-[13px] text-muted-foreground">No lead run is going{tag ? ` for ${tag}` : ""}.</p>}
              {data.open.map((r) => (
                <RunRow key={r.id} run={r} />
              ))}
            </div>
          </section>
          <section className="space-y-2">
            <h2 className="text-[15px] font-semibold tracking-tight">History</h2>
            <div className="overflow-hidden rounded-2xl bg-card shadow-ios">
              {history.length === 0 && <p className="p-4 text-[13px] text-muted-foreground">No lead run has closed yet{tag ? ` for ${tag}` : ""}.</p>}
              {history.map((r) => (
                <RunRow key={r.id} run={r} />
              ))}
            </div>
            {next && (
              <Button size="sm" variant="outline" onClick={() => void load(next)} disabled={loading}>
                More
              </Button>
            )}
          </section>
        </>
      )}
    </div>
  );
}

/** One run in a list: who and what, its state in words, its steps as dots, what it spent and brought. */
function RunRow({ run }: { run: ClientRunSummary }) {
  const t = run.totals;
  const bits = [
    run.mode === "live" ? `${credits(run.used_credits)} spent` : null,
    t.companies ? `${fmt(t.companies)} companies` : null,
    t.leads_added ? `${fmt(t.leads_added)} new leads` : null,
    t.pushed ? `${fmt(t.pushed)} in campaigns` : null,
  ].filter(Boolean);
  return (
    <Link
      href={`/leads/runs/${run.id}`}
      className="flex flex-col gap-1 border-b border-border/50 px-4 py-2.5 transition-colors last:border-0 hover:bg-muted/40"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13.5px] font-semibold">{run.tag}</span>
        {run.client_name && <span className="max-w-[240px] truncate text-[12.5px] text-muted-foreground">{run.client_name}</span>}
        <ModeBadge mode={run.mode} />
        <RunStatusBadge status={run.status} />
        {run.open && run.open_issues > 0 && <Badge variant="warning">{fmt(run.open_issues)} need attention</Badge>}
        <StepsStrip steps={run.steps} />
        <span className="ml-auto text-[12px] text-muted-foreground">
          {TRIGGER_LABEL[run.trigger]}
          {run.requested_by_name ? ` by ${run.requested_by_name}` : ""} · {when(run.created_at)}
        </span>
      </div>
      {run.note && <p className="text-[12.5px] leading-relaxed text-muted-foreground">{run.note}</p>}
      {bits.length > 0 && <p className="text-[12px] text-muted-foreground">{bits.join(" · ")}</p>}
    </Link>
  );
}
