"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ExternalLink, Loader2, Play, RefreshCw, Unlock } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { IosSegmentedControl } from "@/components/ui/ios/ios-segmented-control";
import { useHasPermission } from "@/lib/context/role-context";
import { aiArkHref } from "@/lib/aiark/sections";
import type { ClayKind, ClayWho } from "@/lib/clay/types";
import type { MapsButtonState, PullEngineMode, PullPlanAnswer, PullStartAnswer } from "@/lib/pull/types";
import {
  cancelRunConfirm,
  clickBody,
  clickOutcome,
  confirmText,
  costBox,
  fmt,
  parseSize,
  pauseWords,
  pullRefusal,
  receiveConfirm,
  sizeRefusal,
  splitLine,
  splitOf,
} from "@/lib/pull/page";
import { CostBoxView, MapsDetails, ProgressView, Section, StageList } from "./pull-parts";
import { MapsPullButton, useMapsPull } from "./maps-pull-button";
import { getJson, postJson, usePoll } from "./use-poll";

// The Pull card of the one section on the Clay tab (C2 stages 9a and 9b): one size and one button for one client.
// One click (POST /api/pull) makes one client run with the trigger 'pull': AI Ark's company search and Clay's Find
// Companies side by side, then Clay's people in the client's places (run 1), then people at its companies with no
// good lead yet (run 2) once run 1 has ended and the new companies have had their first pass. Before the click it
// shows GET /api/pull's plan for the size and mode on screen (read again 400 ms after a size is typed): each stage
// with Will run, Waits or Skipped and why, what it asks, the split under the size, the cost box, and why the button
// can't start; the one confirm adds up every stage's spend, and a client that can't receive leads (for a reason other
// than churn) gets a second confirm that names it, sent with the click as receive_block. While a pull or a lead run
// of the client's is open the button row becomes its progress (read every 20 s), with Cancel the pull and its links.
// The Maps pull button sits beside it (src/components/pull/maps-pull-button.tsx). The words are
// src/lib/pull/page.ts's. Managers and up (the Clay tab's own rule; the routes check it too).

/** How often an open pull's progress is read again (GET /api/pull reads the whole plan, so not more often). */
const OPEN_POLL_MS = 20_000;
/** A size typed is read this long after the last key. */
const TYPE_WAIT_MS = 400;

export function OnePullCard({
  tag,
  reloadKey,
  onChanged,
  onOpenClay,
  missingFinders = [],
  onFollow,
}: {
  tag: string;
  /** Changes when the plan should be read again (the history cancelled something). */
  reloadKey: number;
  /** A pull started or was cancelled here: the history and the Clay tab's tables are read again. */
  onChanged: () => void;
  /** Opens the Clay tab's Find Companies (Clay) or Find People (Clay) sheet for this client, at the stage's own view (who). */
  onOpenClay?: (kind: ClayKind, who: ClayWho) => void;
  /** The email finders the worker holds no key for (their steps are skipped), named in the cost box. */
  missingFinders?: string[];
  /** A link followed (a table, a run page): the section closes. */
  onFollow?: () => void;
}) {
  const canClear = useHasPermission("admin");
  const [answer, setAnswer] = useState<PullPlanAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // null: the setting's size (until a size is typed or picked); a number out of range is refused in words, not read.
  const [size, setSize] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<PullEngineMode>("live");
  const [tick, setTick] = useState(0);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [maps, setMaps] = useState<MapsButtonState | null>(null);
  const reqId = useRef(0);
  const firstRead = useRef(true);
  const modePicked = useRef(false);
  const range = useRef({ min: 1, max: 50_000 });

  // The plan for the size and mode on screen: at once on opening, then TYPE_WAIT_MS after a change. A read started
  // later wins over one started before it; a read never started (its wait cut short by another change) counts for none.
  useEffect(() => {
    if (size !== null && sizeRefusal(size, range.current)) return;
    const wait = firstRead.current ? 0 : TYPE_WAIT_MS;
    firstRead.current = false;
    const t = setTimeout(async () => {
      const id = ++reqId.current;
      setLoading(true);
      const sp = new URLSearchParams({ tag, mode });
      if (size !== null) sp.set("size", String(size));
      const r = await getJson<PullPlanAnswer & { error?: string }>(`/api/pull?${sp}`);
      if (id !== reqId.current) return;
      setLoading(false);
      if (!r.body) {
        setError(r.error ?? "Could not load the pull");
        return;
      }
      const a = r.body;
      setError(null);
      setAnswer(a);
      if (!a.ready) return;
      range.current = { min: a.settings.min, max: a.settings.max };
      setMaps(a.maps);
      if (size === null) setText((x) => x || String(a.size));
      // The engines' mode: live, unless only the stand-ins can run on the worker now (a mode picked by hand stays).
      if (!modePicked.current && mode === "live" && !a.modes.live.ready && a.modes.demo.ready) setMode("demo");
    }, wait);
    return () => clearTimeout(t);
  }, [tag, size, mode, tick, reloadKey]);

  // While a pull or a lead run of the client's is open, its progress is read again.
  usePoll(answer?.ready && answer.open ? OPEN_POLL_MS : null, async () => setTick((n) => n + 1));
  const mapsPull = useMapsPull(tag, maps, setMaps);

  const shownSize = size ?? answer?.size ?? null;
  const why = pullRefusal(answer, { size: shownSize, mode, loading });
  const ready = answer?.ready === true;
  const stale = ready && (loading || answer!.size !== shownSize || answer!.mode !== mode) && !sizeRefusal(shownSize, answer!.settings);

  const pick = (n: number) => {
    setSize(n);
    setText(String(n));
  };

  const start = async () => {
    if (!answer || pullRefusal(answer, { size: shownSize, mode, loading })) return;
    if (!window.confirm(confirmText(answer))) return;
    const second = receiveConfirm(answer);
    if (second && !window.confirm(second)) return;
    const body = clickBody(answer);
    setStarting(true);
    try {
      const r = await postJson<PullStartAnswer>("/api/pull", body);
      const out = clickOutcome(r.status, r.body, body);
      if (out.kind === "started") toast.success(out.message, { description: "Its stages show here as they go, and in the pulls below." });
      else if (out.kind === "open") toast.info(out.message);
      else toast.error(r.status === 0 ? "No answer in time: read the pull again before clicking again." : out.message, { duration: 10_000 });
      onChanged();
    } finally {
      setStarting(false);
      setTick((n) => n + 1);
    }
  };

  const cancelOpen = async () => {
    const run = answer?.open;
    if (!run || !window.confirm(cancelRunConfirm(tag, run.trigger))) return;
    setCancelling(true);
    try {
      const r = await postJson<{ cancelled?: boolean; notes?: string[] }>("/api/client-runs/cancel", { id: run.id });
      if (r.status !== 200) throw new Error(r.body?.error ?? "Could not cancel the pull");
      toast.success(run.trigger === "pull" ? "The pull was cancelled: nothing more is started for it." : "The lead run was cancelled: nothing more is bought for it.");
      for (const n of r.body?.notes ?? []) toast.info(n, { duration: 10_000 });
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not cancel the pull");
    } finally {
      setCancelling(false);
      setTick((n) => n + 1);
    }
  };

  const clearPause = async () => {
    if (!window.confirm("Clear the Clay pause? Read Clay's words first: if what it named is not sorted, the next page gets the same answer and pauses again.")) return;
    setClearing(true);
    try {
      const r = await postJson<{ cleared?: boolean }>("/api/clay/search/pause/clear", { mode });
      if (r.status !== 200) throw new Error(r.body?.error ?? "Could not clear the pause");
      toast.success("Pause cleared");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not clear the pause");
    } finally {
      setClearing(false);
      setTick((n) => n + 1);
    }
  };

  const shares = ready && shownSize !== null ? splitOf(shownSize, answer!.settings.split, answer!.settings) : null;
  const box = ready && answer!.plan && !stale ? costBox(answer!, { missingFinders }) : null;
  const open = ready ? answer!.open : null;

  return (
    <Section
      title="Pull"
      sub={
        !ready
          ? undefined
          : mode === "demo"
            ? "Demo: the stand-ins of AI Ark and Clay. Everything is made up, and nothing real is spent."
            : "Live: AI Ark's company search spends its credits, and the Clay stages spend Clay's search results."
      }
      right={
        <Button size="icon-sm" variant="ghost" onClick={() => setTick((n) => n + 1)} aria-label="Read the pull again" disabled={loading}>
          {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
        </Button>
      }
    >
      {!answer && error && (
        <div className="rounded-xl bg-destructive/10 p-3 text-[13px] text-destructive">
          {error}{" "}
          <button type="button" className="font-semibold underline" onClick={() => setTick((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
      {!answer && !error && (
        <div className="flex min-h-[160px] items-center justify-center text-muted-foreground">
          <Loader2 className="size-5 animate-spin" />
        </div>
      )}
      {answer && !answer.ready && <p className="text-[13px] text-muted-foreground">{why}</p>}
      {ready && (
        <div className="space-y-3 text-[13px]">
          <p className="text-muted-foreground">
            One click: AI Ark&apos;s company search and Clay&apos;s Find Companies side by side, then Clay&apos;s people in {tag}&apos;s places (run 1), then people at its
            companies with no good lead yet (run 2), once run 1 has ended and the new companies have had their first pass. Every new person gets the database check
            first, then the email finders. One size, split over the four.
          </p>
          {error && <p className="text-[12.5px] text-destructive">{error}: what shows is from the read before.</p>}
          {answer.allowance?.pause && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--warning)]/12 px-3 py-2 text-[12.5px] text-[var(--warning)]">
              <span className="min-w-0 flex-1">{pauseWords(answer.allowance.pause)}</span>
              {canClear && (
                <Button size="xs" variant="outline" disabled={clearing} onClick={clearPause}>
                  <Unlock /> Clear the pause
                </Button>
              )}
            </div>
          )}
          {answer.receive.block && !answer.receive.refusal && (
            <p className="rounded-xl bg-[var(--warning)]/12 px-3 py-2 text-[12.5px] text-[var(--warning)]">
              {tag} can&apos;t receive leads now ({answer.receive.block}). A pull only fills the database: nothing goes into campaigns. The click asks you to confirm this.
            </p>
          )}
          {open ? (
            answer.progress ? (
              <ProgressView progress={answer.progress} cancelling={cancelling} onCancel={cancelOpen} onFollow={onFollow} />
            ) : (
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--warning)]/10 px-3 py-2.5 text-[12.5px]">
                <span className="min-w-0 flex-1">{answer.blockers[0] ?? `${tag} has a run going: a pull can start once it has ended.`}</span>
                <Link href={`/leads/runs/${open.id}`} onClick={onFollow} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
                  <ExternalLink className="size-3.5" /> Run page
                </Link>
              </div>
            )
          ) : (
            <>
              <StageList answer={answer} aiArkLink={aiArkHref(tag, "pull-companies")} onOpenClay={onOpenClay} />
              {answer.planError && <p className="text-[12.5px] text-[var(--warning)]">The plan could not be read: {answer.planError}</p>}
              {answer.modes.demo.ready && (
                <div className="flex items-center gap-2">
                  <span className="w-16 shrink-0 text-muted-foreground">From</span>
                  <IosSegmentedControl
                    size="sm"
                    value={mode}
                    onChange={(m) => {
                      modePicked.current = true;
                      setMode(m);
                    }}
                    options={[
                      { value: "live", label: "Live" },
                      { value: "demo", label: "Demo" },
                    ]}
                  />
                  {mode === "live" && !answer.modes.live.ready && (
                    <span className="text-[12px] text-muted-foreground">{answer.modes.live.aiark.why ?? answer.modes.live.clay.why}</span>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span className="w-16 shrink-0 text-muted-foreground">Size</span>
                {answer.settings.presets.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => pick(n)}
                    className={cn("rounded-full px-3 py-1 text-[12.5px] font-medium tabular-nums", shownSize === n ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-accent")}
                  >
                    {fmt(n)}
                  </button>
                ))}
                <Input
                  value={text}
                  inputMode="numeric"
                  aria-label="Pull size: Clay search results and AI Ark companies together"
                  onChange={(e) => {
                    setText(e.target.value);
                    setSize(parseSize(e.target.value) ?? -1);
                  }}
                  className="h-8 w-28 rounded-full text-[12.5px] tabular-nums"
                />
                <span className="text-[12px] text-muted-foreground">
                  Clay search results and AI Ark companies together, {fmt(answer.settings.min)} to {fmt(answer.settings.max)} (the setting&apos;s size is {fmt(answer.settings.size)})
                </span>
              </div>
              {shares && !sizeRefusal(shownSize, answer.settings) && <p className="text-[12px] tabular-nums text-muted-foreground">{splitLine(shares, answer.settings.split)}</p>}
              {box && <CostBoxView box={box} />}
            </>
          )}
          {why && !open && <p className={cn("text-[12.5px]", stale ? "text-muted-foreground" : "text-[var(--warning)]")}>{why}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {!open && (
              <Button size="sm" disabled={Boolean(why) || starting} onClick={start} title={why ?? undefined}>
                {starting ? <Loader2 className="animate-spin" /> : <Play />} Pull up to {fmt(shownSize !== null && shownSize > 0 ? shownSize : 0)}
              </Button>
            )}
            {maps && <MapsPullButton state={maps} busy={mapsPull.busy} onClick={mapsPull.click} />}
          </div>
          {maps && <MapsDetails state={maps} busy={mapsPull.busy === "cancel"} onCancel={mapsPull.cancel} />}
        </div>
      )}
    </Section>
  );
}
