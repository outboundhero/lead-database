"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { PULL_HISTORY_GROUPS, type PullHistoryAnswer, type PullHistoryEntry, type PullHistoryGroup } from "@/lib/pull/types";
import { HISTORY_GROUP_LABEL } from "@/lib/pull/words";
import { actionAllowed, actionConfirm, historyPollMs } from "@/lib/pull/page";
import { HistoryEntryRow, Section } from "./pull-parts";
import { getJson, postJson, usePoll } from "./use-poll";

// The one section's history on the Clay tab (C2 stage 9b, GET /api/pull/history): every kind of pull of the client,
// newest first, 20 a page: its pulls and lead runs (each with its stages inside, a pull's good emails counted now),
// then the engine runs no client run started: the AI Ark tab's pulls and the weekly top-ups, its company pulls, its
// people runs (Buy and Cancel while one waits for its Buy click), the Clay pulls of the Find sheets, the Maps pulls
// and the Maps places that came on their own. Chips keep one group (All, Pulls, Companies, People, Maps, Top-ups).
// Each entry's Cancel is its own tab's cancel route, and Buy the people runs' (src/lib/pull/page.ts ACTION_ROUTES:
// no other route is called). Read every 5 s while something listed is going, else every 20 s (a Maps pull alone
// counts as not going: it runs for hours, and the Maps panel reads it).

export function PullHistory({
  tag,
  reloadKey,
  onChanged,
  onFollow,
}: {
  tag: string;
  reloadKey: number;
  /** A Cancel or Buy went through: the Pull card reads its plan again. */
  onChanged: () => void;
  /** A link followed (a table, a run page): the section closes. */
  onFollow?: () => void;
}) {
  const [kind, setKind] = useState<"all" | PullHistoryGroup>("all");
  // The pages read so far: the `before` of each (null: the newest).
  const [pages, setPages] = useState<Array<string | null>>([null]);
  const [answer, setAnswer] = useState<PullHistoryAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const reqId = useRef(0);
  const before = pages[pages.length - 1];

  const load = useCallback(async () => {
    const id = ++reqId.current;
    const sp = new URLSearchParams({ tag, kind });
    if (before) sp.set("before", before);
    const r = await getJson<PullHistoryAnswer>(`/api/pull/history?${sp}`);
    if (id !== reqId.current) return;
    if (!r.body) {
      setError(r.error ?? "Could not load the pulls");
      return;
    }
    setError(null);
    setAnswer(r.body);
  }, [tag, kind, before]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);
  usePoll(answer ? historyPollMs(answer) : null, load);

  const act = async (e: PullHistoryEntry, what: "cancel" | "buy") => {
    const a = what === "buy" ? e.buy : e.cancel;
    if (!actionAllowed(a) || !window.confirm(actionConfirm(e, what))) return;
    setBusy(e.key);
    try {
      const r = await postJson<{ notes?: string[] }>(a.route, a.body, 95_000);
      if (r.status !== 200) throw new Error(r.body?.error ?? (what === "buy" ? "Could not approve buying" : "Could not cancel it"));
      toast.success(what === "buy" ? "Buying approved: the chosen people are bought next." : `${e.title}: cancelled.`);
      for (const n of r.body?.notes ?? []) toast.info(n, { duration: 10_000 });
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not do that", { duration: 10_000 });
    } finally {
      setBusy(null);
      await load();
    }
  };

  const chips: Array<"all" | PullHistoryGroup> = ["all", ...PULL_HISTORY_GROUPS];
  return (
    <Section
      title="Pulls"
      sub={`Every pull of ${tag}'s, newest first: the pulls made here, the lead runs, and those of the AI Ark tab, the Find sheets and the Maps pull.`}
      right={
        <Button size="icon-sm" variant="ghost" onClick={() => void load()} aria-label="Read the pulls again">
          <RefreshCw />
        </Button>
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-1" role="tablist" aria-label="Which pulls">
        {chips.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={kind === k}
            onClick={() => {
              if (k === kind) return;
              setAnswer(null);
              setKind(k);
              setPages([null]);
            }}
            className={cn(
              "rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors",
              kind === k ? "bg-primary text-primary-foreground" : "bg-muted text-foreground hover:bg-accent"
            )}
          >
            {HISTORY_GROUP_LABEL[k]}
          </button>
        ))}
      </div>
      {error && (
        <p className="mb-2 text-[12.5px] text-destructive">
          {error}{" "}
          <button type="button" className="font-semibold underline" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {!answer ? (
        !error && (
          <div className="flex min-h-[100px] items-center justify-center text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
          </div>
        )
      ) : !answer.ready ? (
        <p className="text-[13px] text-muted-foreground">Pulls are not set up in this database yet (migrations 156 and 161).</p>
      ) : answer.entries.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          {pages.length > 1 ? "Nothing older." : kind === "all" ? `No pulls for ${tag} yet.` : `No ${HISTORY_GROUP_LABEL[kind].toLowerCase()} for ${tag} yet.`}
        </p>
      ) : (
        <div className="divide-y divide-border/60">
          {answer.entries.map((e) => (
            <HistoryEntryRow key={e.key} entry={e} busy={busy === e.key} onAct={act} onFollow={onFollow} />
          ))}
        </div>
      )}
      {answer?.ready && (pages.length > 1 || answer.next) && (
        <div className="mt-3 flex items-center gap-2 text-[12.5px] text-muted-foreground">
          <Button size="xs" variant="outline" disabled={pages.length <= 1} onClick={() => setPages((p) => p.slice(0, -1))}>
            <ChevronLeft /> Newer
          </Button>
          <span>Page {pages.length}</span>
          <Button size="xs" variant="outline" disabled={!answer.next} onClick={() => answer.next && setPages((p) => [...p, answer.next])}>
            Older <ChevronRight />
          </Button>
        </div>
      )}
    </Section>
  );
}
