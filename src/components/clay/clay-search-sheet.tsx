"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Loader2, Play, RefreshCw, Square, Table2, Unlock } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { IosSegmentedControl } from "@/components/ui/ios/ios-segmented-control";
import { Card, fmt } from "@/components/companies/pull-panel";
import { LinkedinSettingsCard } from "@/components/aiark/linkedin-settings-card";
import type { ClayKind, ClayMode, ClayQuotaView, ClayRunView, ClayRunsPoll, ClaySearchSetup } from "@/lib/clay/types";

// The Clay searches panel of a client on the Clay tab (migration 158): "Find
// Companies from LinkedIn (Clay)", into the client's Companies (pipeline)
// table, where the pipeline works each company as it works an AI Ark one, and
// "Find People from LinkedIn (Clay)", into its People (pipeline) table, where
// each person gets a company row, the database check and then the email
// finders. Clay counts results, not dollars, and can't count matches before a
// pull, so the panel shows the size to pull, the workspace's search results
// left, what Clay will be asked, the newest pulls with their progress, and
// Cancel. Below them, the client's own places and excluded keywords for this
// search, edited and saved here (the places and keywords card, as
// variant="clay": it was the AI Ark tab's LinkedIn (AI Ark data) card until
// that left the screens on 2026-12-14); a save reads the plan again.
// Read when it opens and polled only while it is open: every 5 s while a pull
// is going, else every 20 s; a hung request is given up after 30 s.

const ABOUT: Record<ClayKind, string> = {
  companies:
    "Companies from Clay's search, with their head office in the client's places, into its Companies table, where the pipeline finds their websites and general emails.",
  people:
    "People from Clay's search who live in the client's places, into its People table: each gets a company row and the database check, and the email finders look for the rest. Clay returns no emails.",
};

const STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-muted text-muted-foreground" },
  running: { label: "Pulling", cls: "bg-primary/12 text-primary" },
  done: { label: "Done", cls: "bg-[var(--success)]/15 text-[var(--success)]" },
  stopped: { label: "Stopped", cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  error: { label: "Failed", cls: "bg-destructive/12 text-destructive" },
  cancelled: { label: "Cancelled", cls: "bg-muted text-muted-foreground" },
};
const isOpen = (r: ClayRunView) => r.status === "queued" || r.status === "running";

/** A date for people, in UTC: "1 January 2027". */
const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "an unknown date";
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
}: {
  kind: ClayKind;
  tag: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A pull started or ended: the Clay tab reads its tables again. */
  onChanged: () => void;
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
        {open && <Body key={`${kind}|${tag}`} kind={kind} tag={tag} onChanged={onChanged} />}
      </SheetContent>
    </Sheet>
  );
}

function Body({ kind, tag, onChanged }: { kind: ClayKind; tag: string; onChanged: () => void }) {
  const [setup, setSetup] = useState<ClaySearchSetup | null>(null);
  const [runs, setRuns] = useState<ClayRunView[]>([]);
  const [quota, setQuota] = useState<ClaySearchSetup["quota"] | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  }, [q]);

  useEffect(() => {
    load();
  }, [load]);

  const going = runs.some(isOpen);
  const tick = useCallback(async () => {
    const r = await getJson<ClayRunsPoll>(`/api/clay/search/runs?${q}`);
    if (r.body) {
      setRuns(r.body.runs);
      setQuota(r.body.quota);
    }
  }, [q]);
  usePoll(setup !== null, going, tick);

  // A pull that ends: the Clay tab's tables and the plan (its held domains) are read again.
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !going) {
      onChanged();
      load();
    }
    was.current = going;
  }, [going, onChanged, load]);

  const cancel = async (run: ClayRunView) => {
    const what = run.kind === "people" ? "person" : "company";
    if (!window.confirm(`Cancel this Clay pull? Nothing more is asked of Clay. A page Clay already answered is still written, and every ${what} pulled so far stays in the client's table and is still worked.`)) return;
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

  return (
    <div className="flex flex-col gap-4 px-4 pb-8">
      <PullCard
        setup={setup}
        quota={quota ?? setup.quota}
        runs={runs}
        onStarted={(run) => {
          setRuns((rs) => [run, ...rs.filter((r) => r.id !== run.id)]);
          onChanged();
        }}
        onReload={load}
      />
      <RunsCard tag={tag} runs={runs} onCancel={cancel} />
      <PlanCard setup={setup} />
      {/* What the search's places and excluded keywords come from (client_linkedin_settings, through the one resolver). */}
      <LinkedinSettingsCard tag={tag} kind={kind} variant="clay" onSaved={() => load()} />
    </div>
  );
}

// ── Start ───────────────────────────────────────────────────────────────────

/** The allowance in plain words. */
function QuotaLine({ quota, size }: { quota: ClayQuotaView | null; size: number }) {
  if (!quota?.known) {
    return (
      <p className="text-[12.5px] text-muted-foreground">
        Clay&apos;s search results left this period: not read yet. The first page of a pull asks for 25 to learn them, and a pull never takes the workspace under{" "}
        {quota?.reservePct ?? 15}% of the period&apos;s results.
      </p>
    );
  }
  const kept = Math.ceil(((quota.limit ?? 0) * quota.reservePct) / 100);
  return (
    <div className="space-y-0.5 text-[12.5px]">
      <p>
        <span className="font-semibold tabular-nums">{fmt(quota.remaining)}</span> of {fmt(quota.limit)} Clay search results left this period
        {quota.resetsAt ? ` (it resets on ${day(quota.resetsAt)})` : ""}, read {ago(quota.readAt)}.
      </p>
      <p className="text-muted-foreground">
        Shared with everything in this Clay workspace{quota.name ? ` (${quota.name})` : ""}. This pull uses up to {fmt(size)}. A pull stops before leaving under {quota.reservePct}% ({fmt(kept)}).
        {quota.largest != null && ` The largest pull now is ${fmt(quota.largest)}.`}
      </p>
    </div>
  );
}

function PullCard({
  setup,
  quota,
  runs,
  onStarted,
  onReload,
}: {
  setup: ClaySearchSetup;
  quota: ClaySearchSetup["quota"];
  runs: ClayRunView[];
  onStarted: (run: ClayRunView) => void;
  onReload: () => void;
}) {
  const modes = setup.modes;
  const [mode, setMode] = useState<ClayMode>(modes.live.ready || !modes.demo.ready ? "live" : "demo");
  const [size, setSize] = useState<number>(setup.sizes.default);
  const [custom, setCustom] = useState<string>(String(setup.sizes.default));
  const [starting, setStarting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const q = mode === "demo" ? quota.demo : quota.live;
  const open = runs.find(isOpen) ?? null;
  const last = runs.find((r) => !isOpen(r)) ?? null;
  const tooBig = q?.known && q.largest != null && size > q.largest;
  const why =
    setup.blocked?.error ??
    (!modes[mode].ready ? modes[mode].why : null) ??
    (q?.pause ? pauseWords(q.pause) : null) ??
    (setup.planError ? `The plan could not be read: ${setup.planError}` : null) ??
    (setup.plan?.blockers.length ? setup.plan.blockers.join(" ") : null) ??
    (open ? "A pull for this client is going. Cancel it or let it finish first." : null) ??
    (!Number.isInteger(size) || size < 1 || size > setup.sizes.max ? `The size is a whole number from 1 to ${fmt(setup.sizes.max)}.` : null) ??
    (tooBig ? `A pull of ${fmt(size)} would leave under ${q?.reservePct}% of Clay's search results for this period. The largest pull now is ${fmt(q?.largest)}.` : null);

  const start = async () => {
    const what = setup.kind === "companies" ? "companies" : "people";
    if (!window.confirm(`Pull up to ${fmt(size)} ${what} for ${setup.tag} from Clay${mode === "demo" ? " (made up)" : ""}? It uses up to ${fmt(size)} of Clay's search results, counted whether or not the client already has them.`)) return;
    setStarting(true);
    try {
      const res = await fetch("/api/clay/search/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tag: setup.tag, kind: setup.kind, mode, size, version: setup.plan?.version }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (j.changed) onReload();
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
        <p className="text-muted-foreground">
          Clay doesn&apos;t count matches before a pull. A pull reads results until it has your size or Clay has no more, and every result counts against
          the workspace&apos;s search results, even one the client already has (those are left out of the table).
          {setup.kind === "people" &&
            " Clay returns no emails: each new person goes through the database check, and the email finders look for the rest (paid per call)."}
        </p>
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
          <span className="text-[12px] text-muted-foreground">results (the settings&apos; size for lead runs is {fmt(setup.sizes.default)})</span>
        </div>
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
        <QuotaLine quota={q} size={size} />
        {last && (
          <p className="text-[12.5px] text-muted-foreground">
            Last pull ({day(last.finished_at ?? last.created_at)}): read {fmt(last.fetched)} of {fmt(last.size_requested)}, {fmt(last.written)} new,{" "}
            {fmt(last.already_held)} already in the table, {fmt(last.seen_before)} from an earlier Clay pull
            {last.over_room ? `, ${fmt(last.over_room)} past the people a company` : ""}.
            {last.stop_reason ? ` ${last.stop_reason}` : last.status === "done" && last.fetched + last.lost_results >= last.size_requested ? " Clay may have more." : ""}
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

function pauseWords(p: NonNullable<ClayQuotaView["pause"]>) {
  const when = p.until ? `until it resets on ${day(p.until)}` : "until a person clears the pause";
  return `Clay pulls are paused ${when}: Clay said a limit was reached (402).${p.message ? ` Clay's words: "${p.message}"` : ""}`;
}

// ── The pulls ───────────────────────────────────────────────────────────────

function RunsCard({ tag, runs, onCancel }: { tag: string; runs: ClayRunView[]; onCancel: (run: ClayRunView) => void }) {
  return (
    <Card title="Pulls" sub={`${tag}'s 10 newest Clay pulls.`}>
      {runs.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No Clay pulls for {tag} yet.</p>
      ) : (
        <div className="divide-y divide-border/60">
          {runs.map((r) => (
            <RunRow key={r.id} run={r} onCancel={() => onCancel(r)} />
          ))}
        </div>
      )}
    </Card>
  );
}

function RunRow({ run, onCancel }: { run: ClayRunView; onCancel: () => void }) {
  const st = STATUS[run.status] ?? { label: run.status, cls: "bg-muted text-muted-foreground" };
  const used = run.fetched + run.lost_results;
  const pct = run.size_requested ? Math.min(100, Math.round((used / run.size_requested) * 100)) : 0;
  const when = new Date(run.started_at ?? run.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const parts = [
    `${fmt(run.fetched)} of ${fmt(run.size_requested)} read`,
    `${fmt(run.written)} new`,
    run.already_held ? `${fmt(run.already_held)} already in the table` : "",
    run.seen_before ? `${fmt(run.seen_before)} from an earlier Clay pull` : "",
    run.over_room ? `${fmt(run.over_room)} past the people a company` : "",
    run.skipped ? `${fmt(run.skipped)} skipped` : "",
    run.lost_results ? `${fmt(run.lost_results)} possibly used by answers that were lost` : "",
    run.queries > 1 ? `query ${fmt(Math.min(run.query_at + 1, run.queries))} of ${fmt(run.queries)}` : "",
  ].filter(Boolean);
  return (
    <div className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-semibold", st.cls)}>
          {run.status === "running" && <Loader2 className="mr-1 inline size-3 animate-spin" />}
          {st.label}
        </span>
        <span className="text-[13px] font-medium">
          Up to {fmt(run.size_requested)}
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

const TITLE_MODE: Record<string, string> = {
  SMART: "matched by meaning (Clay's smart match)",
  WORD: "matched as whole words",
  STRICT: "matched exactly",
};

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
