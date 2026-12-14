"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { History } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RunsAnswer } from "@/lib/client-runs/types";
import { ago, MODE_LABEL, TRIGGER_LABEL, when } from "@/lib/client-runs/words";
import { RunStatusBadge } from "./run-parts";
import { RunNowButton } from "./run-now";

// The Companies tab's Lead runs card for the client on screen: its run going
// now (or its last one), why Run now can't start (lead runs off, the worker),
// Run now, and a link to the client's runs on the Lead runs page.

export function LeadRunsCard({ tag }: { tag: string }) {
  const [data, setData] = useState<RunsAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/client-runs?client=${encodeURIComponent(tag)}&limit=1`, { cache: "no-store" });
      const j = (await r.json()) as RunsAnswer & { error?: string };
      if (!r.ok) throw new Error(j.error ?? "Could not load the lead runs");
      setData(j);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the lead runs");
    }
  }, [tag]);

  useEffect(() => {
    void load();
  }, [load]);

  // While a run is going: read again every 20 s (a hidden page skips a tick).
  const openId = data?.open[0]?.id ?? null;
  useEffect(() => {
    if (!openId) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 20_000);
    return () => clearInterval(t);
  }, [openId, load]);

  const open = data?.open[0] ?? null;
  const last = data?.history[0] ?? null;
  const blockers = data?.state?.blockers ?? [];
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-2xl bg-card p-4 text-[13px] shadow-ios">
      <div className="min-w-0 flex-1 space-y-1 leading-relaxed">
        <p>
          <span className="font-semibold">Lead runs.</span> One click runs {tag}&apos;s searches in its order (AI Ark people, the company searches,
          then decision makers at the run&apos;s companies) and pushes the new leads into its campaigns. A preview comes first.
        </p>
        {error && <p className="text-destructive">{error}</p>}
        {data && !data.ready && <p className="text-muted-foreground">Lead runs are not set up in this database yet.</p>}
        {open && (
          <p className="flex flex-wrap items-center gap-2">
            <RunStatusBadge status={open.status} />
            <span>
              {MODE_LABEL[open.mode]} run from {TRIGGER_LABEL[open.trigger]}, {ago(open.created_at)}
              {open.note ? `: ${open.note}` : ""}
            </span>
            <Link href={`/leads/runs/${open.id}`} className="font-medium text-primary hover:opacity-80">
              Open
            </Link>
          </p>
        )}
        {!open && last && (
          <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
            <span>Last run:</span>
            <RunStatusBadge status={last.status} />
            <span>
              {MODE_LABEL[last.mode]}, {when(last.finished_at ?? last.created_at)}
              {last.note ? `: ${last.note}` : ""}
            </span>
            <Link href={`/leads/runs/${last.id}`} className="font-medium text-primary hover:opacity-80">
              Open
            </Link>
          </p>
        )}
        {data?.ready && !open && !last && <p className="text-muted-foreground">No lead run yet.</p>}
        {blockers.length > 0 && <p className="text-muted-foreground">{blockers.join(" ")}</p>}
      </div>
      <RunNowButton tag={tag} onClosed={load} />
      <Button size="sm" variant="outline" asChild>
        <Link href={`/leads/runs?client=${encodeURIComponent(tag)}`}>
          <History /> All runs
        </Link>
      </Button>
    </section>
  );
}
