"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, Download, Gauge, Info, KeyRound, Loader2, MailCheck, RefreshCw, Search, Settings2, Store, UserSearch } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { AccessDenied } from "@/components/layout/access-denied";
import { useHasPermission } from "@/lib/context/role-context";
import { ClientSelector } from "@/components/filters/client-selector";
import { cr, fmt, isActive } from "@/components/companies/pull-panel";
import { CompaniesTable, CountsStrip } from "@/components/companies/companies-table";
import { isPeopleActive, KeysList, PipelinePills } from "@/components/companies/people-panel";
import { SettingsSheet } from "@/components/companies/settings-sheet";
import { FitPanel } from "@/components/companies/fit-panel";
import { LeadRunsCard } from "@/components/client-runs/lead-runs-card";
import type { CompaniesSetup, CompanyCounts, CompanyRun, CompanyWorker, PeopleRun, PeopleSetup } from "@/lib/companies/types";
import { aiArkHref } from "@/lib/aiark/sections";
import { pullHref } from "@/lib/pull/href";

// The Companies tab: pick a client and see its companies and people as the
// pipeline works them: the counts, the fit scoring and every company listed
// once it has a usable general email or a usable person email, held ones
// included. AI Ark pulls start on the AI Ark tab since 2026-12-12 (on the Clay
// tab from 2026-12-08): Pull companies brings companies (an AI Ark search) into
// the client's Companies table and Find people brings people into its People
// table, where the original Clay steps work each row (area, exclusions,
// website, the office's general emails, Reoon). This page links there. Clay's
// own searches (Find Companies and Find People from LinkedIn (Clay)) start on
// the Clay tab, from the client's tables; LinkedIn (AI Ark data) is off the
// screens since 2026-12-14. Nothing here writes leads. Its Lead runs card (P4) shows
// the client's lead run and has Run now: a preview first, then a live run that
// the enrichment worker carries out (src/components/client-runs/).

const KEY_LABELS: Record<string, string> = { OPENAI_API_KEY: "OpenAI", ENRICH_REOON_API_KEY: "Reoon" };

export default function CompaniesPage() {
  return (
    <Suspense fallback={null}>
      <CompaniesTab />
    </Suspense>
  );
}

function CompaniesTab() {
  const canView = useHasPermission("manager");
  const isAdmin = useHasPermission("admin");
  const router = useRouter();
  const tag = useSearchParams().get("client")?.toUpperCase() ?? null;
  const [setup, setSetup] = useState<CompaniesSetup | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [runs, setRuns] = useState<CompanyRun[]>([]);
  const [counts, setCounts] = useState<CompanyCounts | null>(null);
  const [people, setPeople] = useState<PeopleSetup | null>(null);
  const [peopleRuns, setPeopleRuns] = useState<PeopleRun[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Settings saves so far: the fit panel is keyed on it, so it reads promotion's switch again after one. */
  const [settingsSaves, setSettingsSaves] = useState(0);
  // A response is used only if it still belongs to the client on screen.
  const loadSeq = useRef(0);
  const tagRef = useRef(tag);
  useEffect(() => {
    tagRef.current = tag;
  }, [tag]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoadError(null);
    try {
      const res = await fetch(`/api/companies/setup${tag ? `?tag=${encodeURIComponent(tag)}` : ""}`);
      const j = await res.json();
      if (seq !== loadSeq.current) return;
      if (!res.ok) throw new Error(j.error ?? "Could not load the Companies tab");
      const s = j as CompaniesSetup;
      setSetup(s);
      setRuns(s.runs);
      setCounts(s.counts);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setLoadError(e instanceof Error ? e.message : "Could not load the Companies tab");
    }
  }, [tag]);

  /** The balance, the worker, the settings and the LinkedIn search only: the pulls and counts are the poll's. */
  const refreshQuietly = useCallback(async () => {
    try {
      const res = await fetch(`/api/companies/setup${tag ? `?tag=${encodeURIComponent(tag)}` : ""}`);
      if (!res.ok) return;
      const s = (await res.json()) as CompaniesSetup;
      if (tag !== tagRef.current) return;
      setSetup((prev) => (prev ? { ...prev, credits: s.credits, worker: s.worker, modes: s.modes, pipeline: s.pipeline, settings: s.settings, linkedin: s.linkedin } : prev));
    } catch {
      /* the next poll tries again */
    }
  }, [tag]);

  /** The people panel: its plan, runs, the originals, today's spend and the keyed steps. */
  const loadPeople = useCallback(async () => {
    if (!tag) return;
    try {
      const res = await fetch(`/api/companies/people/setup?tag=${encodeURIComponent(tag)}`);
      const j = await res.json();
      if (!res.ok || tag !== tagRef.current) return;
      const p = j as PeopleSetup;
      setPeople(p);
      setPeopleRuns(p.runs);
    } catch {
      /* the panel says it is loading; Reload tries again */
    }
  }, [tag]);

  useEffect(() => {
    if (!canView) return;
    setSetup(null);
    setRuns([]);
    setCounts(null);
    setPeople(null);
    setPeopleRuns([]);
    load();
    loadPeople();
  }, [canView, load, loadPeople]);

  // Pulls, counts, the worker and the switch: every 5 s while a pull or its
  // rows are being worked, else every 20 s, and at once when the page is shown
  // again. A hidden page skips a tick but keeps the timer; a tick also skips
  // while the last request is on its way, and one that hangs is given up after 30 s.
  const working = (counts?.rows.queued ?? 0) + (counts?.rows.running ?? 0) > 0;
  const busy = runs.some(isActive) || working;
  const loaded = setup !== null;
  useEffect(() => {
    if (!loaded || !tag) return;
    let ctl: AbortController | null = null;
    const tick = async () => {
      if (ctl || document.visibilityState !== "visible") return;
      const mine = new AbortController();
      ctl = mine;
      const giveUp = setTimeout(() => mine.abort(), 30_000);
      try {
        const res = await fetch(`/api/companies/runs?tag=${encodeURIComponent(tag)}`, { signal: mine.signal });
        const j = await res.json();
        if (!res.ok || mine.signal.aborted || tag !== tagRef.current) return;
        setRuns(j.runs);
        setCounts(j.counts);
        setSetup((s) => (s ? { ...s, worker: j.worker, pipeline: j.pipeline } : s));
      } catch {
        /* aborted, or the next tick tries again */
      } finally {
        clearTimeout(giveUp);
        if (ctl === mine) ctl = null;
      }
    };
    const timer = setInterval(tick, busy ? 5_000 : 20_000);
    const onShow = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
      ctl?.abort();
    };
  }, [loaded, tag, busy]);

  // When a pull ends, the balance is read again.
  const anyActive = runs.some(isActive);
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !anyActive) refreshQuietly();
    wasActive.current = anyActive;
  }, [anyActive, refreshQuietly]);

  // People runs: every 5 s while one is being worked, else every 20 s, and at
  // once when the page is shown again; the same rules as the pulls' poll.
  const peopleWorking = peopleRuns.some((r) => r.status === "queued" || r.status === "running");
  const peopleLoaded = people !== null;
  useEffect(() => {
    if (!peopleLoaded || !tag) return;
    let ctl: AbortController | null = null;
    const tick = async () => {
      if (ctl || document.visibilityState !== "visible") return;
      const mine = new AbortController();
      ctl = mine;
      const giveUp = setTimeout(() => mine.abort(), 30_000);
      try {
        const res = await fetch(`/api/companies/people/runs?tag=${encodeURIComponent(tag)}`, { signal: mine.signal });
        const j = await res.json();
        if (!res.ok || mine.signal.aborted || tag !== tagRef.current) return;
        setPeopleRuns(j.runs);
        setCounts(j.counts);
      } catch {
        /* aborted, or the next tick tries again */
      } finally {
        clearTimeout(giveUp);
        if (ctl === mine) ctl = null;
      }
    };
    const timer = setInterval(tick, peopleWorking ? 5_000 : 20_000);
    const onShow = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
      ctl?.abort();
    };
  }, [peopleLoaded, tag, peopleWorking]);

  // When a people run ends, or stops to wait for Buy, the plan is read again: its companies are no longer eligible.
  const peopleActive = peopleRuns.some(isPeopleActive);
  const wasPeopleActive = useRef(false);
  useEffect(() => {
    if (wasPeopleActive.current && !peopleWorking) loadPeople();
    wasPeopleActive.current = peopleWorking;
  }, [peopleWorking, loadPeople]);

  if (!canView) return <AccessDenied />;

  return (
    <div className="flex flex-col gap-4 pb-10">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-2xl bg-primary/12 text-primary">
            <Store className="size-5" strokeWidth={1.75} />
          </div>
          <div>
            <h1 className="text-[22px] font-semibold tracking-tight">Companies</h1>
            <p className="text-[12.5px] text-muted-foreground">Companies and their people from AI Ark for each client, listed once a usable email is found</p>
          </div>
        </div>
        <div className="ml-2">
          <ClientSelector
            clientTag={tag}
            onChange={(t) => router.replace(t ? `/leads/companies?client=${encodeURIComponent(t)}` : "/leads/companies")}
          />
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {setup && <BalancePill setup={setup} />}
          {setup && <WorkerPills worker={setup.worker} />}
          {setup && tag && <PipelinePills people={people} />}
          <Button size="sm" variant="outline" asChild>
            <Link href={tag ? `/leads/companies/review?client=${encodeURIComponent(tag)}` : "/leads/companies/review"}>
              <Gauge /> Fit review
            </Link>
          </Button>
          {isAdmin && (
            <Button size="sm" variant="outline" onClick={() => setSettingsOpen(true)}>
              <Settings2 /> Settings
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              load();
              loadPeople();
            }}
            aria-label="Reload"
          >
            <RefreshCw />
          </Button>
        </div>
      </div>

      {setup && !setup.pipeline.enabled && (
        <div className="flex gap-3 rounded-2xl bg-[var(--warning)]/12 p-4 text-[13px] leading-relaxed">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
          <p>
            <span className="font-semibold">Company pulls are off.</span> Nothing can be counted or pulled for any client until they are switched on
            {isAdmin ? " in Settings." : " by an admin."}
          </p>
        </div>
      )}

      {setup && !setup.modes.live.ready && setup.modes.demo.ready && (
        <div className="flex gap-3 rounded-2xl bg-primary/8 p-4 text-[13px] leading-relaxed">
          <Info className="mt-0.5 size-4 shrink-0 text-primary" />
          <p>
            <span className="font-semibold">Demo mode.</span> AI Ark isn&apos;t connected yet (no <code>AIARK_API_KEY</code>), so counts and pulls use
            made-up companies from a stand-in that never leaves this machine. Every web address ends in <code>.example</code> and nothing is bought.
          </p>
        </div>
      )}

      {loadError && (
        <div className="rounded-2xl bg-destructive/10 p-4 text-[13px] text-destructive">
          {loadError}{" "}
          <button type="button" className="font-semibold underline" onClick={load}>
            Try again
          </button>
        </div>
      )}

      {!setup && !loadError && (
        <div className="flex min-h-[200px] items-center justify-center text-muted-foreground">
          <Loader2 className="size-5 animate-spin" />
        </div>
      )}

      {setup && !tag && (
        <div className="rounded-2xl bg-card p-10 text-center shadow-ios">
          <p className="text-[15px] font-semibold">Pick a client to start</p>
          <p className="mx-auto mt-1 max-w-lg text-[13px] text-muted-foreground">
            A pull asks AI Ark for companies in the client&apos;s places, leaving out its exclusions (both from its rules), at the company size and
            industries of its People filters on the AI Ark tab (the standard ones for a cleaning client with nothing saved). Each company is then
            checked and its general emails looked for; a people run then finds one person per role at each company. Only companies with a usable
            general email or person email are listed.
          </p>
        </div>
      )}

      {setup && tag && (
        <>
          <CountsStrip counts={counts} />
          <KeysList people={people} />
          <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-card p-4 text-[13px] shadow-ios">
            <p className="min-w-0 flex-1 leading-relaxed">
              <span className="font-semibold">The one pull is on the Clay tab:</span> one size and one click for AI Ark&apos;s and Clay&apos;s company
              searches, then Clay&apos;s people in {tag}&apos;s places and at its companies. AI Ark&apos;s own pulls stay on the AI Ark tab (Pull companies
              into {tag}&apos;s Companies table, Find people for its People table), and Clay&apos;s own searches (Find Companies and Find People from
              LinkedIn (Clay)) on the Clay tab, from the client&apos;s tables.
            </p>
            <Button size="sm" asChild>
              <Link href={pullHref(tag)}>
                <Download /> The one pull
              </Link>
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link href={aiArkHref(tag, "pull-companies")}>
                <Search /> Pull companies
              </Link>
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link href={aiArkHref(tag, "find-people")}>
                <UserSearch /> Find people
              </Link>
            </Button>
          </div>
          {/* keyed: one client's runs, read again for another client */}
          <LeadRunsCard key={`runs-${tag}`} tag={tag} />
          {/* keyed: the fit panel shows one client's promotion and gate, read again after a settings save (promotion's switch is there) */}
          <FitPanel key={`fit-${tag}-${settingsSaves}`} tag={tag} />
          <CompaniesTable key={tag} tag={tag} live={busy || peopleActive} listedTotal={counts?.listed.total ?? 0} />
        </>
      )}

      {isAdmin && (
        <SettingsSheet
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          onSaved={() => {
            refreshQuietly();
            loadPeople(); // the people panel's switches, LinkedIn's included
            setSettingsSaves((n) => n + 1); // the fit panel's promotion line
          }}
        />
      )}
    </div>
  );
}

function BalancePill({ setup }: { setup: CompaniesSetup }) {
  const live = setup.credits.live;
  if (setup.modes.live.ready) {
    return (
      <span
        title={live?.error ?? "AI Ark credits left (read when the page loaded or the last pull ended)"}
        className="flex items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-[12px] font-medium shadow-ios"
      >
        <span className={cn("size-2 rounded-full", live?.error ? "bg-destructive" : "bg-[var(--success)]")} />
        {live?.error ? "AI Ark not answering" : `AI Ark · ${cr(live?.credits)} credits`}
      </span>
    );
  }
  return (
    <span title={setup.modes.live.why ?? undefined} className="flex items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-[12px] font-medium shadow-ios">
      <span className="size-2 rounded-full bg-muted-foreground/50" />
      {setup.modes.demo.ready ? `Demo mode · ${cr(setup.credits.demo?.credits)} demo credits` : "AI Ark needs a key"}
    </span>
  );
}

const ago = (iso: string | null) => {
  if (!iso) return "";
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return min < 1 ? "just now" : min < 90 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
};

/** The worker, the keys it is missing, and the Reoon checks it can still make today. */
function WorkerPills({ worker }: { worker: CompanyWorker | null }) {
  const warn = "flex items-center gap-1.5 rounded-full bg-[var(--warning)]/15 px-3 py-1.5 text-[12px] font-medium text-[var(--warning)]";
  const plain = "flex items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-[12px] font-medium shadow-ios";
  if (!worker) {
    return (
      <span title="No enrichment worker has run yet. Start one with: npm run enrich-worker" className={warn}>
        <AlertTriangle className="size-3.5" /> Worker never started
      </span>
    );
  }
  if (!worker.online) {
    return (
      <span title={`No heartbeat for ${fmt(worker.secondsAgo)} s. Pulls and enrichment are worked by the enrichment worker.`} className={warn}>
        <AlertTriangle className="size-3.5" /> Worker not running
      </span>
    );
  }
  const missing = Object.keys(KEY_LABELS).filter((k) => worker.keys[k] === false);
  const reoon = worker.reoon;
  return (
    <>
      {!worker.companyRuns && (
        <span title="The worker running now is older than company pulls. Deploy the latest worker." className={warn}>
          <AlertTriangle className="size-3.5" /> Worker doesn&apos;t do company pulls yet
        </span>
      )}
      {worker.companyRuns && !worker.peopleRuns && (
        <span title="The worker running now is older than people runs. Deploy the latest worker." className={warn}>
          <AlertTriangle className="size-3.5" /> Worker doesn&apos;t do people runs yet
        </span>
      )}
      {missing.map((k) => (
        <span
          key={k}
          title={`The worker has no ${KEY_LABELS[k]} key, so those steps wait as "Needs key" and their companies are not listed until it is added.`}
          className={warn}
        >
          <KeyRound className="size-3" /> No {KEY_LABELS[k]} key
        </span>
      ))}
      {reoon && reoon.instant != null && reoon.instant !== 0 ? (
        <span
          title="The pipeline's Reoon account may spend daily credits only. While it holds instant credits, email checks wait."
          className={warn}
        >
          <MailCheck className="size-3.5" /> Reoon holds instant credits: checks wait
        </span>
      ) : reoon && reoon.daily != null ? (
        <span title={`Reoon balance read by the worker ${ago(reoon.readAt)}`} className={plain}>
          <MailCheck className="size-3.5 text-muted-foreground" /> {fmt(reoon.daily)} Reoon checks left today
        </span>
      ) : null}
    </>
  );
}
