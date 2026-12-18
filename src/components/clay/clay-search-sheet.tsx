"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Hash, Loader2, Play, RefreshCw, Square, Table2, Unlock } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { IosSegmentedControl } from "@/components/ui/ios/ios-segmented-control";
import { Card, fmt } from "@/components/companies/pull-panel";
import { LinkedinSettingsCard } from "@/components/aiark/linkedin-settings-card";
import {
  ADD_STOP_CONFIRM, addButtons, addConfirm, addLeftOf, addLiveWords, addRefusal, addResultWords, addWaitWords, atAskLines, atFreeCountWords, atSizeWords,
  COUNT_CANCEL_CONFIRM, COUNT_EXAMPLE_COLUMNS, COUNT_TITLE, countAddEstimateWords, countAgainWords, countAllowanceWords, countBySearchWords,
  countButtonWords, countCheckInWords, countConfirm, countContinueConfirm, countDroppedWords, countExamplesHead, countIntro, countLiveWords, countNext,
  countRefusal, countResultWords, countUsedWords, countWaitWords, day, isAddOpen, isAtCompanies, isCountOpen, isOpen, isRun2, jobTypeWords, largestPull,
  lastAtWords, pauseWords, qualifyWords, readToEnd, runChip, runLabel, runParts, runPct, runSizeWords, startBody, startConfirm, startRefusal, TITLE_MODE,
  WHO_CHOICES, WHO_DEFAULT, whoHint,
} from "@/lib/clay/sheet";
import type {
  ClayAddView, ClayAtCompaniesView, ClayCountView, ClayKind, ClayMode, ClayQuotaView, ClayRunView, ClayRunsPoll, ClaySearchSetup, ClayWho,
} from "@/lib/clay/types";

// The Clay searches panel of a client on the Clay tab (migration 158): "Find
// Companies from LinkedIn (Clay)", into the client's Companies (pipeline)
// table, where the pipeline works each company as it works an AI Ark one, and
// "Find People from LinkedIn (Clay)", into its People (pipeline) table, where
// each person gets a company row, the database check and then the email
// finders. Clay counts results, not dollars, and can't count before reading:
// a pull reads every match until Clay has no more, at most its size. So the
// panel shows the size to pull, the workspace's search results left and the
// largest pull now, what Clay will be asked, the newest pulls with how far
// each read (so far and whether Clay has more, every match read, or stopped at
// its size; a Find People pull's job types too), and Cancel. Below them, the
// client's own places and excluded keywords for this
// search, edited and saved here (the places and keywords card, as
// variant="clay": it was the AI Ark tab's LinkedIn (AI Ark data) card until
// that left the screens on 2026-12-14); a save reads the plan again.
// Find People has a choice of who to look for (src/lib/clay/sheet.ts): "People
// in the client's places" (run 1, today's pull and the default, unchanged) or
// "People at its companies with no good lead yet" (run 2, "Find People from
// LinkedIn (Clay): at its companies": the client's own companies that qualify
// now, why the others are left out, the size as the most Clay results it may
// use, what Clay will be asked and why it can't start). Both start from the
// same route under the same rules; the pulls list says which each one was,
// run 2's with its own counts.
// Above the Pull card, the count card, "How many match?" (C10 step 4,
// migration 166; its words in src/lib/clay/sheet.ts): Count matches reads
// every match into our own list and writes no row (POST
// /api/clay/search/count), with its progress while it goes (by search and job
// type), its result once it stops (exact or at least N, each record by where
// it landed), the results used and left, a few counted records read free from
// the list, the Add estimate (an estimate, for what is left in its list), Keep
// counting and Stop here at its check-in, Continue counting and Cancel.
// Refused, in words, until the counts' switch is on for the client and the
// worker's heartbeat lists clay_count. On Find People at its companies (run 2)
// the card is run 2's free count, read from the client's own tables.
// Add from the count (C10 step 5, under the newest count once it has stopped,
// and while an add goes whatever the count's state): Add all (and on Find
// Companies Add 1,000 now) writes the records still in its list as rows,
// asking Clay nothing (POST /api/clay/search/add), with the add's progress
// while it goes (added, through their first steps, those that reached the
// client's tables after the count), why it waits (its tables have no room
// yet, the disk line) or its last failed try, how it ended and Stop adding.
// Refused, in words, until the worker's heartbeat lists clay_add. What is left
// in the list is the setup's, used only for the count it was read for, and
// read again when an add ends.
// Read when it opens and polled only while it is open: every 5 s while a pull,
// a count or an add is going, else every 20 s; a hung request is given up
// after 30 s.

const ABOUT: Record<ClayKind, string> = {
  companies:
    "Companies from Clay's search, with their head office in the client's places, into its Companies table, where the pipeline finds their websites and general emails.",
  people:
    "People from Clay's search, into the client's People table: those who live in its places, or those at its own companies with no good lead yet. Each goes under a company row and gets the database check, and the email finders look for the rest. Clay returns no emails.",
};

const STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-muted text-muted-foreground" },
  running: { label: "Pulling", cls: "bg-primary/12 text-primary" },
  done: { label: "Done", cls: "bg-[var(--success)]/15 text-[var(--success)]" },
  stopped: { label: "Stopped", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  error: { label: "Failed", cls: "bg-destructive/12 text-destructive" },
  cancelled: { label: "Cancelled", cls: "bg-muted text-muted-foreground" },
};

/** How long ago, in plain words. */
function ago(iso: string | null | undefined) {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 90) return "just now";
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** One request that gives up after 30 s. */
async function getJson<T>(url: string): Promise<{ body: T | null; error: string | null }> {
  const ctl = new AbortController();
  const giveUp = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    const body = await res.json().catch(() => null);
    return { body: res.ok ? (body as T) : null, error: res.ok ? null : (body?.error ?? "The request failed") };
  } catch {
    return { body: null, error: "The request failed" };
  } finally {
    clearTimeout(giveUp);
  }
}

/** Repeats `tick` every 5 s while `busy`, else every 20 s, while the page is shown, and at once when it is shown again. */
function usePoll(on: boolean, busy: boolean, tick: () => Promise<void>) {
  useEffect(() => {
    if (!on) return;
    let going = false;
    const run = async () => {
      if (going || document.visibilityState !== "visible") return;
      going = true;
      try {
        await tick();
      } finally {
        going = false;
      }
    };
    const timer = setInterval(run, busy ? 5_000 : 20_000);
    const onShow = () => {
      if (document.visibilityState === "visible") run();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [on, busy, tick]);
}

/** The Clay searches sheet of a client, opened from its Companies or People table on the Clay tab. */
export function ClaySearchSheet({
  kind,
  tag,
  open,
  onOpenChange,
  onChanged,
  initialWho,
}: {
  kind: ClayKind;
  tag: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A pull started or ended: the Clay tab reads its tables again. */
  onChanged: () => void;
  /** Find People only: who the sheet opens at (the one pull's run 2 opens it at its companies); left out, WHO_DEFAULT. */
  initialWho?: ClayWho;
}) {
  const title = kind === "companies" ? "Find Companies from LinkedIn (Clay)" : "Find People from LinkedIn (Clay)";
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-3xl">
        <SheetHeader>
          <SheetTitle>
            {title} · {tag}
          </SheetTitle>
          <SheetDescription>{ABOUT[kind]}</SheetDescription>
        </SheetHeader>
        {/* keyed: what is shown belongs to one client and one kind, and is read afresh each time the sheet opens */}
        {open && <Body key={`${kind}|${tag}|${initialWho ?? WHO_DEFAULT}`} kind={kind} tag={tag} onChanged={onChanged} initialWho={initialWho} />}
      </SheetContent>
    </Sheet>
  );
}

function Body({ kind, tag, onChanged, initialWho }: { kind: ClayKind; tag: string; onChanged: () => void; initialWho?: ClayWho }) {
  const [setup, setSetup] = useState<ClaySearchSetup | null>(null);
  const [runs, setRuns] = useState<ClayRunView[]>([]);
  const [quota, setQuota] = useState<ClaySearchSetup["quota"] | null>(null);
  // The newest count of this kind (C10 step 4): the setup's has its examples once it has stopped; the poll's only its
  // numbers, so the examples read are kept while the poll says the same count is where it was.
  const [count, setCount] = useState<ClayCountView | null>(null);
  // The newest add of this kind (C10 step 5), from the setup and then the poll.
  const [add, setAdd] = useState<ClayAddView | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Find People only: who a pull looks for, today's pull unless a manager picks run 2 (each time the sheet opens), or
  // the view it was opened at (the one pull's run 2: at its companies).
  const [who, setWho] = useState<ClayWho>(initialWho ?? WHO_DEFAULT);
  const q = `tag=${encodeURIComponent(tag)}&kind=${kind}`;

  const load = useCallback(async () => {
    setError(null);
    const r = await getJson<ClaySearchSetup>(`/api/clay/search/setup?${q}`);
    if (!r.body) {
      setError(r.error ?? "Could not load the Clay search");
      return;
    }
    setSetup(r.body);
    setRuns(r.body.runs);
    setQuota(r.body.quota);
    setCount(r.body.count?.latest ?? null);
    setAdd(r.body.count?.add.latest ?? null);
  }, [q]);

  useEffect(() => {
    load();
  }, [load]);

  const going = runs.some(isOpen) || isCountOpen(count) || isAddOpen(add);
  const tick = useCallback(async () => {
    const r = await getJson<ClayRunsPoll>(`/api/clay/search/runs?${q}`);
    if (r.body) {
      const polled = r.body.count ?? null;
      setRuns(r.body.runs);
      setQuota(r.body.quota);
      setCount((prev) =>
        polled && prev && prev.id === polled.id && prev.status === polled.status && prev.finished_at === polled.finished_at
          ? { ...polled, examples: prev.examples, companies: prev.companies }
          : polled
      );
      setAdd(r.body.add ?? null);
    }
  }, [q]);
  usePoll(setup !== null, going, tick);

  // A pull, a count or an add that ends: the Clay tab's tables and the plan (its held domains) are read again, and a
  // count's examples and what is left in its list with it.
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !going) {
      onChanged();
      load();
    }
    was.current = going;
  }, [going, onChanged, load]);

  // An add that ends while something else still goes (a pull of its kind runs beside it): read again now, so the Add
  // buttons, their refusal, the confirm and the estimate never name what was left before the add. With nothing else
  // going the effect above reads it, once.
  const addOpen = isAddOpen(add);
  const wasAdding = useRef(false);
  useEffect(() => {
    if (wasAdding.current && !addOpen && going) {
      onChanged();
      load();
    }
    wasAdding.current = addOpen;
  }, [addOpen, going, onChanged, load]);

  const cancel = async (run: ClayRunView) => {
    const what = run.kind === "people" ? "person" : "company";
    const resume = isAtCompanies(run) ? " The companies it had not finished asking carry on in the next pull at its companies." : "";
    if (!window.confirm(`Cancel this Clay pull? Nothing more is asked of Clay. A page Clay already answered is still written, and every ${what} pulled so far stays in the client's table and is still worked.${resume}`)) return;
    try {
      const res = await fetch("/api/clay/search/runs/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: run.id }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? "Could not cancel the pull");
      toast.success("Pull cancelled");
      setRuns((rs) => rs.map((r) => (r.id === run.id ? { ...r, status: "cancelled" } : r)));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not cancel the pull");
    }
  };

  if (error && !setup) {
    return (
      <div className="m-4 rounded-2xl bg-destructive/10 p-4 text-[13px] text-destructive">
        {error}{" "}
        <button type="button" className="font-semibold underline" onClick={load}>
          Try again
        </button>
      </div>
    );
  }
  if (!setup) {
    return (
      <div className="flex min-h-[200px] items-center justify-center text-muted-foreground">
        <Loader2 className="size-5 animate-spin" />
      </div>
    );
  }
  if (!setup.built) {
    return (
      <div className="px-4 pb-8">
        <Card title="Not built yet">
          <p className="text-[13px] text-muted-foreground">{setup.label} is not built on this server yet.</p>
        </Card>
      </div>
    );
  }

  const run2 = isRun2(setup, who);
  return (
    <div className="flex flex-col gap-4 px-4 pb-8">
      {setup.kind === "people" && <WhoPicker tag={tag} who={who} onPick={setWho} />}
      {/* How many match? (C10 step 4): a count on Find Companies and Find People in its places; run 2's free count at its companies */}
      {run2 ? (
        <AtFreeCountCard setup={setup} />
      ) : (
        <CountCard
          setup={setup}
          quota={quota ?? setup.quota}
          runs={runs}
          count={count}
          add={add}
          onCount={setCount}
          onAdd={(a) => {
            setAdd(a);
            onChanged();
          }}
          onReload={load}
        />
      )}
      {/* keyed: each choice starts at its own size and mode */}
      <PullCard
        key={who}
        setup={setup}
        who={who}
        quota={quota ?? setup.quota}
        runs={runs}
        count={count}
        onStarted={(run) => {
          setRuns((rs) => [run, ...rs.filter((r) => r.id !== run.id)]);
          onChanged();
        }}
        onReload={load}
      />
      <RunsCard tag={tag} runs={runs} most={setup.sizes.max} onCancel={cancel} />
      {run2 ? <AtCompaniesCards setup={setup} /> : <PlanCard setup={setup} />}
      {/* What the search's places and excluded keywords come from (client_linkedin_settings, through the one resolver). */}
      <LinkedinSettingsCard tag={tag} kind={kind} variant="clay" onSaved={() => load()} />
    </div>
  );
}

// ── Who to look for (Find People only) ──────────────────────────────────────

/** The choice between today's pull (people in the client's places) and run 2 (people at its companies with no good lead yet). */
function WhoPicker({ tag, who, onPick }: { tag: string; who: ClayWho; onPick: (who: ClayWho) => void }) {
  return (
    <div role="radiogroup" aria-label="Who to look for" className="grid gap-2 sm:grid-cols-2">
      {WHO_CHOICES.map((c) => (
        <button
          key={c.who}
          type="button"
          role="radio"
          aria-checked={who === c.who}
          onClick={() => onPick(c.who)}
          className={cn(
            "rounded-2xl p-3 text-left transition-colors",
            who === c.who ? "bg-primary/10 ring-2 ring-primary" : "bg-card shadow-ios hover:bg-accent"
          )}
        >
          <span className="block text-[13.5px] font-semibold">{c.label}</span>
          <span className="mt-0.5 block text-[12px] text-muted-foreground">{whoHint(c.who, tag)}</span>
        </button>
      ))}
    </div>
  );
}

// ── Start ───────────────────────────────────────────────────────────────────

/** The allowance in plain words; the largest pull now is the smaller of the size limit (`max`) and the room above the reserve. */
function QuotaLine({ quota, size, max }: { quota: ClayQuotaView | null; size: number; max: number }) {
  if (!quota?.known) {
    return (
      <p className="text-[12.5px] text-muted-foreground">
        Clay&apos;s search results left this period: not read yet. The first page of a pull asks for 25 to learn them, and a pull never takes the workspace under{" "}
        {quota?.reservePct ?? 15}% of the period&apos;s results.
      </p>
    );
  }
  const kept = Math.ceil(((quota.limit ?? 0) * quota.reservePct) / 100);
  const largest = largestPull(quota, max);
  return (
    <div className="space-y-0.5 text-[12.5px]">
      <p>
        <span className="font-semibold tabular-nums">{fmt(quota.remaining)}</span> of {fmt(quota.limit)} Clay search results left this period
        {quota.resetsAt ? ` (it resets on ${day(quota.resetsAt)})` : ""}, read {ago(quota.readAt)}.
      </p>
      <p className="text-muted-foreground">
        Shared with everything in this Clay workspace{quota.name ? ` (${quota.name})` : ""}. This pull uses up to {fmt(size)}. A pull stops before leaving under {quota.reservePct}% ({fmt(kept)}).
        {largest != null && ` The largest pull now is ${fmt(largest)}.`}
      </p>
    </div>
  );
}

function PullCard({
  setup,
  who,
  quota,
  runs,
  count,
  onStarted,
  onReload,
}: {
  setup: ClaySearchSetup;
  /** Find People's choice (Find Companies: always places). */
  who: ClayWho;
  quota: ClaySearchSetup["quota"];
  runs: ClayRunView[];
  /** The newest count of this kind: one going holds the client's one slot of the kind (C10 step 4). */
  count: ClayCountView | null;
  onStarted: (run: ClayRunView) => void;
  onReload: () => void;
}) {
  const modes = setup.modes;
  const run2 = isRun2(setup, who);
  const at = run2 ? setup.atCompanies : null;
  const sizes = at ? at.sizes : setup.sizes;
  const [mode, setMode] = useState<ClayMode>(modes.live.ready || !modes.demo.ready ? "live" : "demo");
  const [size, setSize] = useState<number>(sizes.default);
  const [custom, setCustom] = useState<string>(String(sizes.default));
  const [starting, setStarting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const q = mode === "demo" ? quota.demo : quota.live;
  // The last pull of the choice shown (Find Companies: its last pull, as before).
  const last = runs.find((r) => !isOpen(r) && isAtCompanies(r) === run2) ?? null;
  // The first reason a Start can't go, in plain words: the switches, the worker, Clay's pause and reserve for both
  // choices; run 1's plan blockers, or run 2's own (src/lib/clay/sheet.ts).
  const why = startRefusal({ setup, who, mode, size, quota: q, runs, count });
  // Run 2: what a pull of this size asks about and would likely use.
  const sizeWords = at ? atSizeWords(at, size) : null;

  const start = async () => {
    if (!window.confirm(startConfirm({ setup, who, mode, size }))) return;
    setStarting(true);
    try {
      const res = await fetch("/api/clay/search/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(startBody({ setup, who, mode, size })),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        // The plan changed, or (run 2) its companies did since the sheet read them: read the sheet again.
        if (j.changed || j.code === "companies_changed" || j.code === "no_companies") onReload();
        throw new Error(j.error ?? "Could not start the pull");
      }
      toast.success(`Pull of up to ${fmt(size)} queued`, { description: "The worker reads Clay a page at a time; the progress shows below." });
      onStarted(j.run);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start the pull");
    } finally {
      setStarting(false);
    }
  };

  const clearPause = async () => {
    if (!window.confirm("Clear the Clay pause? Read Clay's words first: if what it named is not sorted, the next page gets the same answer and pauses again.")) return;
    setClearing(true);
    try {
      const res = await fetch("/api/clay/search/pause/clear", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? "Could not clear the pause");
      toast.success("Pause cleared");
      onReload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not clear the pause");
    } finally {
      setClearing(false);
    }
  };

  return (
    <Card
      title="Pull"
      sub={
        setup.worker.workspace && mode === "live"
          ? `Uses the Clay workspace ${setup.worker.workspace.name ?? setup.worker.workspace.id}.`
          : mode === "demo"
            ? `Demo: made-up ${setup.kind === "people" ? "people" : "companies"}, nothing is asked of Clay.`
            : undefined
      }
      right={
        <Button size="icon-sm" variant="ghost" onClick={onReload} aria-label="Read again">
          <RefreshCw />
        </Button>
      }
    >
      <div className="space-y-3 text-[13px]">
        {run2 ? (
          <p className="text-muted-foreground">
            Clay is asked about {setup.tag}&apos;s own companies by their web address, one role at a time, for one person a company. The size is the most
            Clay results the pull may use: Clay counts a result only when it returns someone, so a company where it finds nobody costs nothing, and a pull
            asks about at most as many companies as its size. Measured on a pilot client, that came to about one result for every four companies asked.
            Each new person goes under the company asked about and through the database check, and the email finders look for the rest (paid per call).
          </p>
        ) : (
          <p className="text-muted-foreground">
            Clay can&apos;t count before reading. A pull reads every match until Clay has no more, at most {fmt(setup.sizes.max)}, and every result counts
            against the workspace&apos;s search results, even one the client already has (those are left out of the table).
            {setup.kind === "people" &&
              " Clay returns no emails: each new person goes through the database check, and the email finders look for the rest (paid per call)."}
          </p>
        )}
        {q?.pause && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--warning)]/12 px-3 py-2 text-[12.5px] text-[var(--warning)]">
            <span className="min-w-0 flex-1">{pauseWords(q.pause)}</span>
            {setup.canClearPause && (
              <Button size="xs" variant="outline" disabled={clearing} onClick={clearPause}>
                <Unlock /> Clear the pause
              </Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <span className="w-16 shrink-0 text-muted-foreground">Size</span>
          {setup.sizes.presets.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => {
                setSize(n);
                setCustom(String(n));
              }}
              className={cn(
                "rounded-full px-3 py-1 text-[12.5px] font-medium tabular-nums",
                size === n ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-accent"
              )}
            >
              {fmt(n)}
            </button>
          ))}
          <Input
            value={custom}
            inputMode="numeric"
            aria-label="Results to pull"
            onChange={(e) => {
              setCustom(e.target.value);
              const n = Number(e.target.value.replace(/[,\s]/g, ""));
              setSize(Number.isFinite(n) ? Math.floor(n) : 0);
            }}
            className="h-8 w-28 rounded-full text-[12.5px] tabular-nums"
          />
          {at ? (
            <span className="text-[12px] text-muted-foreground">Clay results at most (the settings&apos; size for run 2 is {fmt(at.sizes.default)})</span>
          ) : (
            <span className="text-[12px] text-muted-foreground">results (the settings&apos; size for lead runs is {fmt(setup.sizes.default)})</span>
          )}
        </div>
        {sizeWords && <p className="text-[12.5px] text-muted-foreground">{sizeWords}</p>}
        {modes.demo.ready && (
          <div className="flex items-center gap-2">
            <span className="w-16 shrink-0 text-muted-foreground">From</span>
            <IosSegmentedControl
              size="sm"
              value={mode}
              onChange={setMode}
              options={[
                { value: "live", label: "Clay" },
                { value: "demo", label: "Demo" },
              ]}
            />
          </div>
        )}
        <QuotaLine quota={q} size={size} max={sizes.max} />
        {last && isAtCompanies(last) && <p className="text-[12.5px] text-muted-foreground">{lastAtWords(last)}</p>}
        {last && !isAtCompanies(last) && (
          <p className="text-[12.5px] text-muted-foreground">
            Last pull ({day(last.finished_at ?? last.created_at)}): read {fmt(last.fetched)} of {fmt(last.size_requested)}, {fmt(last.written)} new,{" "}
            {fmt(last.already_held)} already in the table, {fmt(last.seen_before)} from an earlier Clay pull
            {last.over_room ? `, ${fmt(last.over_room)} past the people a company` : ""}.
            {/* At its size with no stop reason, Clay may have more: not when every search was read to its end (the last page reached the size as Clay ran out). */}
            {last.stop_reason
              ? ` ${last.stop_reason}`
              : last.status === "done" && last.fetched + last.lost_results >= last.size_requested && !readToEnd(last)
                ? " Clay may have more."
                : ""}
          </p>
        )}
        {why && <p className="text-[12.5px] text-[var(--warning)]">{why}</p>}
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={Boolean(why) || starting} onClick={start} title={why ?? undefined}>
            {starting ? <Loader2 className="animate-spin" /> : <Play />} Pull up to {fmt(size)}
          </Button>
          {setup.table && (
            <Link href={`/leads/clay?t=${setup.table}`} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <Table2 className="size-3.5" /> {setup.kind === "people" ? "People table" : "Companies table"}
            </Link>
          )}
        </div>
      </div>
    </Card>
  );
}

// ── How many match? (C10 step 4) ─────────────────────────────────────────────

/** A count's state on its chip. */
const COUNT_STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-muted text-muted-foreground" },
  running: { label: "Counting", cls: "bg-primary/12 text-primary" },
  done: { label: "Done", cls: "bg-[var(--success)]/15 text-[var(--success)]" },
  check_in: { label: "Asks you", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  stopped: { label: "Stopped", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  error: { label: "Failed", cls: "bg-destructive/12 text-destructive" },
  cancelled: { label: "Cancelled", cls: "bg-muted text-muted-foreground" },
};

/**
 * The count card: Count matches (a count reads every match into our own list and writes no row), and the newest count
 * of this kind: its progress while it goes, its result once it stops, the results used and left, its examples, the Add
 * estimate, and what it offers next (Keep counting / Stop here at its check-in, Continue counting, Cancel).
 */
function CountCard({
  setup,
  quota,
  runs,
  count,
  add,
  onCount,
  onAdd,
  onReload,
}: {
  setup: ClaySearchSetup;
  quota: ClaySearchSetup["quota"];
  runs: ClayRunView[];
  count: ClayCountView | null;
  /** The newest add of this kind (C10 step 5). */
  add: ClayAddView | null;
  /** A count started, stopped, continued or cancelled: the card shows it as the route answered. */
  onCount: (count: ClayCountView) => void;
  /** An add started (C10 step 5): the card shows it as the route answered. */
  onAdd: (add: ClayAddView) => void;
  onReload: () => void;
}) {
  const c = setup.count;
  const [mode, setMode] = useState<ClayMode>(c?.modes.live.ready || !c?.modes.demo.ready ? "live" : "demo");
  const [busy, setBusy] = useState<string | null>(null);
  const q = mode === "demo" ? quota.demo : quota.live;
  const why = countRefusal({ setup, mode, quota: q, runs, count });
  // What is left in the count's list, only as read for the count shown (the poll may show a newer one): Add's buttons,
  // its confirm and the estimate.
  const left = addLeftOf(setup, count);

  const post = async (what: string, url: string, body: Record<string, unknown>, done: string) => {
    setBusy(what);
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        // The plan changed since the sheet read it: read the sheet again.
        if (j.changed) onReload();
        throw new Error(j.error ?? `Could not ${what}`);
      }
      toast.success(done);
      if (j.count) onCount(j.count as ClayCountView);
      else if (j.add) onAdd(j.add as ClayAddView);
      else onReload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `Could not ${what}`);
    } finally {
      setBusy(null);
    }
  };

  if (!c) {
    return (
      <Card title={COUNT_TITLE}>
        <p className="text-[13px] text-muted-foreground">{setup.countError ? `The count could not be read: ${setup.countError}` : "Not read yet."}</p>
      </Card>
    );
  }

  const start = () => {
    if (!window.confirm(countConfirm({ tag: setup.tag, kind: setup.kind, mode, numbers: c.numbers }))) return;
    post("count", "/api/clay/search/count", { tag: setup.tag, kind: setup.kind, mode, version: setup.plan?.version }, "Count queued: the worker reads Clay a page at a time.");
  };

  return (
    <Card
      title={COUNT_TITLE}
      sub={mode === "demo" ? `Demo: made-up ${setup.kind === "people" ? "people" : "companies"}, nothing is asked of Clay.` : undefined}
    >
      <div className="space-y-3 text-[13px]">
        <p className="text-muted-foreground">{countIntro(setup.tag)}</p>
        {count && (
          <CountNow
            tag={setup.tag}
            count={count}
            quota={count.mode === "demo" ? quota.demo : quota.live}
            ceiling={c.numbers.ceiling}
            left={left}
            busy={busy}
            onCancel={() => {
              if (window.confirm(COUNT_CANCEL_CONFIRM)) post("cancel the count", "/api/clay/search/runs/cancel", { id: count.id }, "Count cancelled");
            }}
            onKeep={() => {
              if (window.confirm(countContinueConfirm(count, { keep: true, ceiling: c.numbers.ceiling }))) {
                post("keep counting", "/api/clay/search/runs/continue", { id: count.id, keep: true }, "Counting goes on");
              }
            }}
            onStop={() => post("stop here", "/api/clay/search/count/stop", { id: count.id }, "Stopped here: what was counted stays in the list")}
            onContinue={() => {
              if (window.confirm(countContinueConfirm(count, { keep: false, ceiling: c.numbers.ceiling }))) {
                post("continue counting", "/api/clay/search/runs/continue", { id: count.id }, "Counting goes on");
              }
            }}
          />
        )}
        {/* Under a count that has stopped, and while an add goes whatever the count's state: a count can go again
            beside it (Keep counting, Continue, a new count), and its progress and Stop adding stay in view */}
        {count && (!isCountOpen(count) || isAddOpen(add)) && (
          <AddNow
            setup={setup}
            count={count}
            add={add}
            left={left}
            busy={busy}
            onAdd={(size) => {
              if (!window.confirm(addConfirm({ tag: setup.tag, kind: setup.kind, size, left: left ?? 0 }))) return;
              post("add", "/api/clay/search/add", { id: count.id, size: size ?? "all" }, "Adding: the worker writes the counted records as rows, 500 at a time.");
            }}
            onStop={(a) => {
              if (window.confirm(ADD_STOP_CONFIRM)) post("stop adding", "/api/clay/search/runs/cancel", { id: a.id }, "Adding stopped: the rest stays counted");
            }}
          />
        )}
        {c.modes.demo.ready && (
          <div className="flex items-center gap-2">
            <span className="w-16 shrink-0 text-muted-foreground">From</span>
            <IosSegmentedControl
              size="sm"
              value={mode}
              onChange={setMode}
              options={[
                { value: "live", label: "Clay" },
                { value: "demo", label: "Demo" },
              ]}
            />
          </div>
        )}
        <p className="text-[12.5px] text-muted-foreground">{countAllowanceWords(q, c.numbers)}</p>
        {why && <p className="text-[12.5px] text-[var(--warning)]">{why}</p>}
        <Button size="sm" disabled={Boolean(why) || busy !== null} onClick={start} title={why ?? undefined}>
          {busy === "count" ? <Loader2 className="animate-spin" /> : <Hash />} {countButtonWords(c.numbers)}
        </Button>
      </div>
    </Card>
  );
}

/**
 * The newest count: its state, progress or result, waits, what came back twice, a search Clay dropped, its use, its
 * examples and the Add estimate (for what is left in its list: `left`, read for this count, else every record it found
 * new; none once nothing is left).
 */
function CountNow({
  tag,
  count: v,
  quota,
  ceiling,
  left,
  busy,
  onCancel,
  onKeep,
  onStop,
  onContinue,
}: {
  tag: string;
  count: ClayCountView;
  quota: ClayQuotaView | null;
  ceiling: number;
  /** What is left in its list (addLeftOf), or null when not read for it. */
  left: number | null;
  busy: string | null;
  onCancel: () => void;
  onKeep: () => void;
  onStop: () => void;
  onContinue: () => void;
}) {
  const open = isCountOpen(v);
  const checkIn = v.status === "stopped" && v.card.stop_code === "check_in";
  const st = COUNT_STATUS[checkIn ? "check_in" : v.status] ?? { label: v.status, cls: "bg-muted text-muted-foreground" };
  const when = new Date(v.started_at ?? v.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const byJob = countBySearchWords(v);
  const wait = countWaitWords(v);
  const again = countAgainWords(v);
  const next = countNext(v, ceiling);
  const examples = countExamplesHead(v);
  const estimate = open ? null : countAddEstimateWords(v, tag, left);
  const cols = COUNT_EXAMPLE_COLUMNS[v.kind];
  return (
    <div className="space-y-1.5 rounded-xl bg-muted/50 p-3 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-semibold", st.cls)}>
          {v.status === "running" && <Loader2 className="mr-1 inline size-3 animate-spin" />}
          {st.label}
        </span>
        {v.mode === "demo" && <span className="rounded-full bg-muted px-1.5 text-[12px] text-muted-foreground">demo</span>}
        <span className="text-[12px] text-muted-foreground">
          {v.started_at ? "Started" : "Queued"} {when}
          {v.created_by_name ? ` by ${v.created_by_name}` : ""}
        </span>
        {open && (
          <Button size="xs" variant="outline" className="ml-auto text-destructive" disabled={busy !== null} onClick={onCancel}>
            <Square className="size-3" /> Cancel
          </Button>
        )}
      </div>
      <p className={cn("tabular-nums", open ? "font-medium" : "text-[13px] font-semibold")}>{open ? countLiveWords(v, tag) : countResultWords(v, tag)}</p>
      {byJob && <p className="tabular-nums text-muted-foreground">{byJob}</p>}
      {wait && <p className="text-[var(--warning)]">{wait}</p>}
      {!open && !checkIn && v.stop_reason && <p className="text-muted-foreground">{v.stop_reason}</p>}
      {v.status === "error" && v.last_error && <p className="text-destructive">{v.last_error}</p>}
      {again && <p className="text-muted-foreground">{again}</p>}
      {countDroppedWords(v).map((d) => (
        <p key={d} className="text-muted-foreground">
          {d}
        </p>
      ))}
      <p className="text-muted-foreground">{countUsedWords(v, quota)}</p>
      {next.keep && (
        <div className="space-y-2 rounded-xl bg-[var(--warning)]/10 p-2.5">
          <p>{countCheckInWords(v, ceiling)}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" disabled={busy !== null} onClick={onKeep}>
              {busy === "keep counting" ? <Loader2 className="animate-spin" /> : <Play />} Keep counting
            </Button>
            <Button size="xs" variant="outline" disabled={busy !== null} onClick={onStop}>
              <Square className="size-3" /> Stop here
            </Button>
          </div>
        </div>
      )}
      {next.cont && (
        <Button size="xs" variant="outline" disabled={busy !== null} onClick={onContinue}>
          {busy === "continue counting" ? <Loader2 className="animate-spin" /> : <Play />} {next.cont}
        </Button>
      )}
      {examples && v.examples && (
        <div className="space-y-1 pt-1">
          <p className="text-muted-foreground">{examples}</p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12px]">
              <thead>
                <tr className="text-muted-foreground">
                  {cols.map((col) => (
                    <th key={col.key} className="py-0.5 pr-3 font-medium">
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {v.examples.map((x, i) => (
                  <tr key={i} className="align-top">
                    {cols.map((col) => (
                      <td key={col.key} className="max-w-[220px] truncate py-0.5 pr-3">
                        {(x as unknown as Record<string, string>)[col.key] || "-"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {estimate && <p className="pt-1 text-muted-foreground">{estimate}</p>}
    </div>
  );
}

/** An add's state on its chip (C10 step 5): waiting while it waits for room or the disk, else its status. */
const ADD_STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-muted text-muted-foreground" },
  running: { label: "Adding", cls: "bg-primary/12 text-primary" },
  waiting: { label: "Waiting", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  done: { label: "Added", cls: "bg-[var(--success)]/15 text-[var(--success)]" },
  stopped: { label: "Stopped", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  cancelled: { label: "Stopped by you", cls: "bg-muted text-muted-foreground" },
  error: { label: "Failed", cls: "bg-destructive/12 text-destructive" },
};

/**
 * Add from the count (C10 step 5), under the newest count once it has stopped, and while an add goes whatever the
 * count's state: the newest add of this kind while it goes (its progress, why it waits or its last failed try, Stop
 * adding) or how this count's last add ended; then Add all (and on Find Companies Add 1,000 now) for what is still in
 * the count's list, refused in words until the worker adds.
 */
function AddNow({
  setup,
  count,
  add,
  left,
  busy,
  onAdd,
  onStop,
}: {
  setup: ClaySearchSetup;
  count: ClayCountView;
  add: ClayAddView | null;
  /** What is left in the count's list (addLeftOf), or null when not read for this count. */
  left: number | null;
  busy: string | null;
  onAdd: (size: number | null) => void;
  onStop: (add: ClayAddView) => void;
}) {
  // The button pressed: both post as "add", so the spinner shows on the one that was.
  const [pressed, setPressed] = useState<string | null>(null);
  const c = setup.count;
  if (!c) return null;
  const open = isAddOpen(add);
  // The add shown: one going (whatever count it takes from), else the last one of this count.
  const shown = add && (open || add.card.count_id === count.id) ? add : null;
  const why = addRefusal({ setup, count, add });
  const buttons = open ? [] : addButtons(count.kind, left, c.add.some);
  const wait = shown ? addWaitWords(shown) : null;
  // Nothing to show: no add of this count, and nothing (new) left in its list.
  if (!shown && (count.card.counted < 1 || left === 0)) return null;
  if (!shown && !buttons.length && !why) return null;
  const st = shown ? (ADD_STATUS[open && shown.waiting?.why ? "waiting" : shown.status] ?? { label: shown.status, cls: "bg-muted text-muted-foreground" }) : null;
  return (
    <div className="space-y-2 rounded-xl bg-muted/50 p-3 text-[12.5px]">
      {shown && st && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-semibold", st.cls)}>
              {shown.status === "running" && !shown.waiting?.why && <Loader2 className="mr-1 inline size-3 animate-spin" />}
              {st.label}
            </span>
            <span className="text-[12px] text-muted-foreground">
              {shown.all ? "Add all" : `Add ${fmt(shown.size_requested)}`}, {shown.started_at ? "started" : "queued"}{" "}
              {new Date(shown.started_at ?? shown.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
              {shown.created_by_name ? ` by ${shown.created_by_name}` : ""}
            </span>
            {open && (
              <Button size="xs" variant="outline" className="ml-auto text-destructive" disabled={busy !== null} onClick={() => onStop(shown)}>
                <Square className="size-3" /> Stop adding
              </Button>
            )}
          </div>
          <p className={cn("tabular-nums", open ? "font-medium" : "text-muted-foreground")}>{open ? addLiveWords(shown, setup.tag) : addResultWords(shown)}</p>
          {wait && <p className="text-[var(--warning)]">{wait}</p>}
        </div>
      )}
      {!open && (
        <div className="space-y-1.5">
          {why && <p className="text-[var(--warning)]">{why}</p>}
          {buttons.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {buttons.map((b, i) => (
                <Button
                  key={b.label}
                  size="xs"
                  variant={i === 0 ? "default" : "outline"}
                  disabled={Boolean(why) || busy !== null}
                  title={why ?? undefined}
                  onClick={() => {
                    setPressed(b.label);
                    onAdd(b.size);
                  }}
                >
                  {busy === "add" && pressed === b.label ? <Loader2 className="animate-spin" /> : <Play />} {b.label}
                </Button>
              ))}
            </div>
          )}
          {buttons.length > 0 && <p className="text-muted-foreground">Uses no more Clay search results. What you don&apos;t add stays counted, and Add takes it later.</p>}
        </div>
      )}
    </div>
  );
}

/** Run 2's free count on the count card (Find People at its companies): read from the client's own tables, no Clay search result used. */
function AtFreeCountCard({ setup }: { setup: ClaySearchSetup }) {
  const at = setup.atCompanies;
  const words = at ? atFreeCountWords(at, setup.tag) : null;
  return (
    <Card title={COUNT_TITLE}>
      <p className="text-[13px]">{words ?? (setup.atCompaniesError ? `Its companies could not be read: ${setup.atCompaniesError}` : "Not counted in time. Read again in a minute.")}</p>
    </Card>
  );
}

// ── The pulls ───────────────────────────────────────────────────────────────

function RunsCard({ tag, runs, most, onCancel }: { tag: string; runs: ClayRunView[]; most: number; onCancel: (run: ClayRunView) => void }) {
  return (
    <Card title="Pulls" sub={`${tag}'s 10 newest Clay pulls.`}>
      {runs.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No Clay pulls for {tag} yet.</p>
      ) : (
        <div className="divide-y divide-border/60">
          {runs.map((r) => (
            <RunRow key={r.id} run={r} most={most} onCancel={() => onCancel(r)} />
          ))}
        </div>
      )}
    </Card>
  );
}

/**
 * One pull: its status, size, who it looked for (Find People: in its places or at its companies, its own label on
 * hover), when and by whom, its progress and its counts (how far it read and whether Clay has more; run 2's own: the
 * companies asked, the people found, those written, those at another company), a Find People pull's job types, and
 * Cancel while it is open. `most`: the size limit, so a pull that reached it says so.
 */
function RunRow({ run, most, onCancel }: { run: ClayRunView; most: number; onCancel: () => void }) {
  const st = STATUS[run.status] ?? { label: run.status, cls: "bg-muted text-muted-foreground" };
  const pct = runPct(run);
  const when = new Date(run.started_at ?? run.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const parts = runParts(run, most);
  const byJob = jobTypeWords(run);
  const chip = runChip(run);
  return (
    <div className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-semibold", st.cls)}>
          {run.status === "running" && <Loader2 className="mr-1 inline size-3 animate-spin" />}
          {st.label}
        </span>
        <span className="text-[13px] font-medium">
          {runSizeWords(run)}
          {chip && (
            <span
              title={runLabel(run)}
              className={cn(
                "ml-1 rounded-full px-1.5 text-[12px]",
                isAtCompanies(run) ? "bg-primary/12 text-primary" : "bg-muted text-muted-foreground"
              )}
            >
              {chip}
            </span>
          )}
          {run.mode === "demo" && <span className="ml-1 rounded-full bg-muted px-1.5 text-[12px] text-muted-foreground">demo</span>}
        </span>
        <span className="text-[12px] text-muted-foreground">
          {run.started_at ? "Started" : "Queued"} {when}
          {run.created_by_name ? ` by ${run.created_by_name}` : ""}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {run.table_id && (
            <Link href={`/leads/clay?t=${run.table_id}`} className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
              <Table2 className="size-3.5" /> Open table
            </Link>
          )}
          {isOpen(run) && (
            <Button size="xs" variant="outline" className="text-destructive" onClick={onCancel}>
              <Square className="size-3" /> Cancel
            </Button>
          )}
        </div>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full transition-all", run.status === "error" ? "bg-destructive" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1.5 text-[12px] tabular-nums text-muted-foreground">{parts.join(" · ")}</p>
      {byJob && <p className="mt-1 text-[12px] tabular-nums text-muted-foreground">{byJob}</p>}
      {isOpen(run) && run.waiting?.why && <p className="mt-1 text-[12px] text-[var(--warning)]">Waiting: {run.waiting.why}</p>}
      {(run.stop_reason || run.last_error) && (
        <p className={cn("mt-1 text-[12px]", run.status === "error" ? "text-destructive" : "text-muted-foreground")}>
          {[run.stop_reason, run.last_error].filter(Boolean).join(" · ")}
        </p>
      )}
    </div>
  );
}

// ── What Clay will be asked ─────────────────────────────────────────────────

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="w-36 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

const listWords = (xs: string[], none = "none") => (xs.length ? xs.join(", ") : none);

function PlanCard({ setup }: { setup: ClaySearchSetup }) {
  const [shown, setShown] = useState<number | null>(null);
  const p = setup.plan;
  if (!p) {
    return (
      <Card title="What Clay will be asked">
        <p className="text-[13px] text-muted-foreground">{setup.planError ?? "Not read yet."}</p>
      </Card>
    );
  }
  const people = setup.kind === "people" ? p.people : null;
  const kindWords = setup.kind === "people" ? "people" : "companies";
  const sizes = [
    ...p.sent.sizes.buckets.map((b) => `${b} employees`),
    ...p.sent.sizes.ranges.map((r) => (r.end === null ? `${fmt(r.start)} or more employees` : `${fmt(r.start)} to ${fmt(r.end)} employees`)),
  ];
  const roleOf = (role: string | undefined) => people?.roles.find((r) => r.role === role)?.label ?? null;
  return (
    <Card
      title="What Clay will be asked"
      sub={
        p.listsFrom === "clay"
          ? `${setup.tag}'s own Clay search lists for ${kindWords} (not the AI Ark tab's saved filters).`
          : `The standard lists: ${setup.tag} has no Clay search lists of its own for ${kindWords}.`
      }
    >
      <div className="space-y-1.5 text-[12.5px]">
        <Line label={people ? "Living in" : "Head office in"}>{listWords(p.sent.places)}</Line>
        {p.sent.placesOut.length > 0 && <Line label="Left out">{listWords(p.sent.placesOut)}</Line>}
        {p.notSearched.length > 0 && (
          <Line label="Not searched">{p.notSearched.map((x) => `${x.place} (${x.why})`).join("; ")}</Line>
        )}
        {people && (
          <>
            {people.roles.map((r) => (
              <Line key={r.role} label={people.roles.length > 1 ? `Titles: ${r.label}` : "Titles"}>
                {listWords(r.titles)} ({TITLE_MODE[people.titleMode] ?? people.titleMode})
              </Line>
            ))}
            {people.roles.length === 0 && <Line label="Titles">none</Line>}
            {people.excludeTitles.length > 0 && <Line label="Titles left out">{listWords(people.excludeTitles)}</Line>}
            {people.seniority.length > 0 && <Line label="Seniority">{listWords(people.seniority)}</Line>}
            <Line label="People a company">
              At most {fmt(people.perCompany)}, less the people {setup.tag}&apos;s People table holds there (with a usable email, or still being worked)
            </Line>
          </>
        )}
        <Line label={people ? "Employer's industries" : "Industries"}>{listWords(p.sent.industries, "any")}</Line>
        {p.sent.excludeIndustries.length > 0 && <Line label="Industries left out">{listWords(p.sent.excludeIndustries)}</Line>}
        <Line label={people ? "Employer's size" : "Sizes"}>{sizes.length ? `${sizes.join(", ")}${p.sent.sizeUnknown ? ", or size not known" : ""}` : "any"}</Line>
        <Line label="Company types left out">{listWords(p.sent.typesOut)}</Line>
        {p.sent.keywordsToFind.length > 0 && <Line label="Keywords to find">{listWords(p.sent.keywordsToFind)}</Line>}
        <Line label="Excluded keywords">
          {fmt(p.keywords.union)} in all: {fmt(p.keywords.inEveryQuery.length)} in the query
          {p.keywords.cut.length ? `, ${fmt(p.keywords.cut.length)} checked after the pull only (no room in the query)` : ""}. Every one is checked after the pull.
        </Line>
        <Line label={people ? "Held people left out" : "Held domains left out"}>
          {p.queries.length
            ? `${fmt(Math.min(...p.queries.map((x) => x.held)))} of the ${fmt(p.heldOffered)} newest ${people ? "LinkedIn addresses" : "domains"} the client holds`
            : "none"}
        </Line>
        {p.notSent.length > 0 && (
          <Line label="Not sent">
            {p.notSent
              .slice(0, 40)
              .map((n) => `${n.value} (${n.why})`)
              .join("; ")}
            {p.notSent.length > 40 ? `; and ${fmt(p.notSent.length - 40)} more` : ""}
          </Line>
        )}
        {p.blockers.map((b) => (
          <p key={b} className="text-[var(--warning)]">
            {b}
          </p>
        ))}
        {p.notes.map((n) => (
          <p key={n} className="text-muted-foreground">
            {n}
          </p>
        ))}
        {p.queries.map((query, i) => (
          <div key={i} className="pt-1">
            <button type="button" className="flex items-center gap-1 text-[12.5px] font-medium text-primary" onClick={() => setShown(shown === i ? null : i)}>
              {shown === i ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              Show the query{p.queries.length > 1 ? ` ${i + 1} of ${p.queries.length}` : ""}
              {roleOf(query.role) && people && people.roles.length > 1 ? `, ${roleOf(query.role)}` : ""} ({fmt(query.chars)} of {fmt(p.queryChars)} characters)
            </button>
            {shown === i && (
              <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-muted p-3 font-mono text-[11.5px]">{query.text}</pre>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

// ── Run 2: its companies, and what Clay will be asked ───────────────────────

/** Run 2's cards (who "companies"): the client's companies that qualify now and why the others are left out, then what Clay will be asked. */
function AtCompaniesCards({ setup }: { setup: ClaySearchSetup }) {
  const at = setup.atCompanies;
  if (!at) {
    return (
      <Card title="What Clay will be asked">
        <p className="text-[13px] text-muted-foreground">{setup.atCompaniesError ?? setup.planError ?? "Not read yet."}</p>
      </Card>
    );
  }
  return (
    <>
      <QualifyCard tag={setup.tag} at={at} />
      <AtPlanCard setup={setup} at={at} />
    </>
  );
}

/** How many of the client's companies qualify now (companies.mjs), and the main reasons the others are left out. */
function QualifyCard({ tag, at }: { tag: string; at: ClayAtCompaniesView }) {
  const q = qualifyWords(at, tag);
  return (
    <Card title="Its companies" sub={`${tag}'s companies that pass its rules with their office inside its area, as read when the sheet loaded.`}>
      {q ? (
        <div className="space-y-1.5 text-[12.5px]">
          <p className="text-[13px]">{q.head}</p>
          {q.leftOut.length > 0 && <Line label="Left out">{q.leftOut.join("; ")}</Line>}
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">Not counted in time. Read again in a minute.</p>
      )}
    </Card>
  );
}

/** What Clay will be asked for run 2: the roles in order, each query (100 companies), where the people live (the state guard), the first query. */
function AtPlanCard({ setup, at }: { setup: ClaySearchSetup; at: ClayAtCompaniesView }) {
  const [shown, setShown] = useState(false);
  const roleOf = (role: string) => at.roles.find((r) => r.role === role)?.label ?? role;
  const s = at.sample;
  return (
    <Card
      title="What Clay will be asked"
      sub={
        setup.plan?.listsFrom === "standard"
          ? `People at ${setup.tag}'s companies, by the standard lists: ${setup.tag} has no Clay search lists of its own for people.`
          : `People at ${setup.tag}'s companies, by its own Clay search lists for people (not the AI Ark tab's saved filters).`
      }
    >
      <div className="space-y-1.5 text-[12.5px]">
        {atAskLines(at).map((l, i) => (
          <Line key={i} label={l.label}>
            {l.text}
          </Line>
        ))}
        {at.notSent.length > 0 && (
          <Line label="Not sent">
            {at.notSent
              .slice(0, 40)
              .map((n) => `${n.value} (${n.why})`)
              .join("; ")}
            {at.notSent.length > 40 ? `; and ${fmt(at.notSent.length - 40)} more` : ""}
          </Line>
        )}
        {at.blockers.map((b) => (
          <p key={b} className="text-[var(--warning)]">
            {b}
          </p>
        ))}
        {at.notes.map((n) => (
          <p key={n} className="text-muted-foreground">
            {n}
          </p>
        ))}
        {s && (
          <div className="pt-1">
            <button type="button" className="flex items-center gap-1 text-[12.5px] font-medium text-primary" onClick={() => setShown(!shown)}>
              {shown ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              Show the first query ({roleOf(s.role)}, {fmt(s.companies)} {s.companies === 1 ? "company" : "companies"}, {fmt(s.chars)} of {fmt(at.queryChars)} characters)
            </button>
            {shown && <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-muted p-3 font-mono text-[11.5px]">{s.text}</pre>}
          </div>
        )}
      </div>
    </Card>
  );
}
