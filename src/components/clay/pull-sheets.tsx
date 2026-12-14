"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { FiltersCard, isActive, PlanCard, PullCard, PullsCard } from "@/components/companies/pull-panel";
import { PeoplePanel } from "@/components/companies/people-panel";
import type { CompaniesSetup, CompanyRun, PeopleRun, PeopleSetup } from "@/lib/companies/types";

// Pulls start from the Clay tab (2026-12-08): a client's Companies table pulls
// companies (AI Ark or LinkedIn, Clay's Find Companies) and its People table
// finds people (Clay's Find People), into those same tables. The panels are
// the ones the Companies tab used to hold, read when the sheet opens and
// polled only while it is open, on the Companies tab's rules: every 5 s while
// something is being worked, else every 20 s, a hung request given up after 30 s.

export type PullKind = "companies" | "people";

const TITLES: Record<PullKind, string> = { companies: "Pull companies", people: "Find people" };
const ABOUT: Record<PullKind, string> = {
  companies:
    "Companies from AI Ark or LinkedIn in the client's places, into this Companies table, where the pipeline finds their websites and general emails.",
  people:
    "People from LinkedIn in the client's places, or at the companies already in its Companies table, into its People table, where the email finders run.",
};

/** One request that gives up after 30 s, or null when it failed. */
async function getJson<T>(url: string): Promise<{ ok: boolean; body: T | null; error: string | null }> {
  const ctl = new AbortController();
  const giveUp = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    const body = await res.json().catch(() => null);
    return { ok: res.ok, body: res.ok ? (body as T) : null, error: res.ok ? null : (body?.error ?? "The request failed") };
  } catch {
    return { ok: false, body: null, error: "The request failed" };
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

/** The pull sheet of a client's Companies or People table on the Clay tab. */
export function PullSheet({
  kind,
  tag,
  open,
  onOpenChange,
  onChanged,
}: {
  kind: PullKind;
  tag: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A pull or run started or ended: the Clay tab reads its tables again. */
  onChanged: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-3xl">
        <SheetHeader>
          <SheetTitle>
            {TITLES[kind]} · {tag}
          </SheetTitle>
          <SheetDescription>{ABOUT[kind]}</SheetDescription>
        </SheetHeader>
        {/* keyed: what is shown belongs to one client and one kind, and is read afresh each time the sheet opens */}
        {open && <PullBody key={`${kind}|${tag}`} kind={kind} tag={tag} onChanged={onChanged} />}
      </SheetContent>
    </Sheet>
  );
}

function PullBody({ kind, tag, onChanged }: { kind: PullKind; tag: string; onChanged: () => void }) {
  const [setup, setSetup] = useState<CompaniesSetup | null>(null);
  const [runs, setRuns] = useState<CompanyRun[]>([]);
  const [people, setPeople] = useState<PeopleSetup | null>(null);
  const [peopleRuns, setPeopleRuns] = useState<PeopleRun[]>([]);
  const [error, setError] = useState<string | null>(null);
  const q = `tag=${encodeURIComponent(tag)}`;

  const load = useCallback(async () => {
    setError(null);
    const r = await getJson<CompaniesSetup>(`/api/companies/setup?${q}`);
    if (!r.body) {
      setError(r.error ?? "Could not load the pull");
      return;
    }
    setSetup(r.body);
    setRuns(r.body.runs);
  }, [q]);

  const loadPeople = useCallback(async () => {
    const r = await getJson<PeopleSetup>(`/api/companies/people/setup?${q}`);
    if (!r.body) {
      setError(r.error ?? "Could not load the people runs");
      return;
    }
    setPeople(r.body);
    setPeopleRuns(r.body.runs);
  }, [q]);

  useEffect(() => {
    load();
    if (kind === "people") loadPeople();
  }, [kind, load, loadPeople]);

  // Company pulls: their progress, and the Clay tab's tables when one ends.
  const pulling = runs.some(isActive);
  const tickRuns = useCallback(async () => {
    const r = await getJson<{ runs: CompanyRun[] }>(`/api/companies/runs?${q}`);
    if (r.body) setRuns(r.body.runs);
  }, [q]);
  usePoll(kind === "companies" && setup !== null, pulling, tickRuns);

  // People runs: the same, and the plan again when one ends (its companies are no longer eligible).
  const working = peopleRuns.some((r) => r.status === "queued" || r.status === "running");
  const tickPeople = useCallback(async () => {
    const r = await getJson<{ runs: PeopleRun[] }>(`/api/companies/people/runs?${q}`);
    if (r.body) setPeopleRuns(r.body.runs);
  }, [q]);
  usePoll(kind === "people" && people !== null, working, tickPeople);

  const was = useRef({ pulling: false, working: false });
  useEffect(() => {
    if ((was.current.pulling && !pulling) || (was.current.working && !working)) {
      onChanged();
      if (was.current.working && !working) loadPeople();
    }
    was.current = { pulling, working };
  }, [pulling, working, onChanged, loadPeople]);

  const cancel = async (run: CompanyRun) => {
    const ask = `Cancel this pull? Nothing new is bought. Every company pulled so far stays in the client's table and is still worked.${
      run.series ? " The parts still to come won't start." : ""
    }`;
    if (!window.confirm(ask)) return;
    try {
      const res = await fetch("/api/companies/runs/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: run.id }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? "Could not cancel the pull");
      toast.success("Pull cancelled");
      // A pull in parts is cancelled whole: every part the route stopped.
      const ids = new Set<string>(Array.isArray(j.ids) ? j.ids : [run.id]);
      setRuns((rs) => rs.map((r) => (ids.has(r.id) ? { ...r, status: "cancelled" } : r)));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not cancel the pull");
    }
  };

  if (error && !setup) {
    return (
      <div className="m-4 rounded-2xl bg-destructive/10 p-4 text-[13px] text-destructive">
        {error}{" "}
        <button type="button" className="font-semibold underline" onClick={() => (kind === "people" ? (load(), loadPeople()) : load())}>
          Try again
        </button>
      </div>
    );
  }
  if (!setup || (kind === "people" && !people)) {
    return (
      <div className="flex min-h-[200px] items-center justify-center text-muted-foreground">
        <Loader2 className="size-5 animate-spin" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 px-4 pb-8">
      {kind === "companies" ? (
        <>
          <PullCard
            tag={tag}
            setup={setup}
            runs={runs}
            onStarted={(run) => {
              setRuns((rs) => [run, ...rs.filter((r) => r.id !== run.id)]);
              onChanged();
            }}
            onReload={load}
          />
          <PullsCard tag={tag} runs={runs} onCancel={cancel} />
          <PlanCard tag={tag} setup={setup} />
          <FiltersCard tag={tag} setup={setup} />
        </>
      ) : (
        <PeoplePanel
          tag={tag}
          setup={setup}
          people={people}
          runs={peopleRuns}
          onStarted={(run) => {
            setPeopleRuns((rs) => [run, ...rs.filter((r) => r.id !== run.id)]);
            onChanged();
          }}
          onChanged={loadPeople}
          onReload={loadPeople}
        />
      )}
    </div>
  );
}
