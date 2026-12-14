"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronDown, Loader2, Play, ShoppingCart, Square, Table2, Users } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { IosSegmentedControl } from "@/components/ui/ios/ios-segmented-control";
import type { RunMode } from "@/lib/aiark/types";
import { ACTIVE_PEOPLE_RUN_STATUSES, type CompaniesSetup, type PeopleRun, type PeopleRunStatus, type PeopleSetup } from "@/lib/companies/types";
import { PEOPLE_STATUS_WORDS, peopleRunDetails, peopleRunSummary } from "@/lib/companies/plain-words";
import { LINKEDIN_ON_SCREENS, LINKEDIN_SHOWN, type PullSource } from "@/lib/linkedin/types";
import { Card, type EditTarget, fmt, LinkedinPlanBox, linkedinWhyNot, Row, SourcePicker } from "./pull-panel";
import { CandidatesList } from "./candidates-list";
import { Details, FullList } from "./list-parts";

// The AI Ark tab's Find people (src/components/aiark/pull-panels.tsx; phase 2):
// people for the client's People table, from AI Ark. At its companies, a run
// searches first (People Preview by company id, 1 credit a page; the "Look" of
// the code), checks everyone for free (the database, their own place, the
// client's exclusions, the role) and chooses one person a role at each company;
// then, on a first run, it waits for a manager's Buy (Export Single per person
// chosen, 1 credit with an email). The roles and their title words come from
// the Clay templates' role steps, the same for every client; the titles left
// out are the People filters'. A LinkedIn (AI Ark data) people run (migration
// 128) searches the client's own places instead, chooses up to its people a
// company, and brings each bought person's company into the client's table: off
// the screens since 2026-12-14 (LINKEDIN_ON_SCREENS), so its source picker and
// box are not drawn, and the runs made with it keep their LINKEDIN_SHOWN badge.
// People in the client's places come from Clay's own search on the Clay tab
// (Find People from LinkedIn (Clay)) now.
// Plain words on screen (2026-12-12, src/lib/companies/plain-words.ts): the
// fine print is under a closed Details; blockers, stop reasons and errors stay
// in view.

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const PEOPLE_RUN_STATUS: Record<PeopleRunStatus, { label: string; cls: string }> = {
  queued: { label: PEOPLE_STATUS_WORDS.queued, cls: "bg-muted text-muted-foreground" },
  running: { label: PEOPLE_STATUS_WORDS.running, cls: "bg-primary/12 text-primary" },
  looked: { label: PEOPLE_STATUS_WORDS.looked, cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  done: { label: PEOPLE_STATUS_WORDS.done, cls: "bg-[var(--success)]/15 text-[var(--success)]" },
  stopped: { label: PEOPLE_STATUS_WORDS.stopped, cls: "bg-[var(--warning)]/15 text-[var(--warning)]" },
  error: { label: PEOPLE_STATUS_WORDS.error, cls: "bg-destructive/12 text-destructive" },
  cancelled: { label: PEOPLE_STATUS_WORDS.cancelled, cls: "bg-muted text-muted-foreground" },
};

export const isPeopleActive = (r: PeopleRun) => ACTIVE_PEOPLE_RUN_STATUSES.includes(r.status);
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** A run's fine print (peopleRunDetails), closed until opened. */
function RunDetails({ run }: { run: PeopleRun }) {
  const lines = peopleRunDetails(run);
  if (!lines.length) return null;
  return (
    <Details>
      {lines.map((n) => (
        <p key={n}>{n}</p>
      ))}
    </Details>
  );
}

/** A run's stop reason and error, always in view. */
function RunStop({ run }: { run: PeopleRun }) {
  if (!run.stop_reason && !run.last_error) return null;
  return (
    <p className={cn("text-[12px]", run.status === "error" ? "text-destructive" : "text-muted-foreground")}>
      {[run.stop_reason, run.last_error].filter(Boolean).join(" · ")}
    </p>
  );
}

/** The AI Ark source of a people run, as Find people names it: people at the client's own companies. */
const AT_ITS_COMPANIES = {
  label: "At its companies (AI Ark)",
  title: "People at the companies in the client's Companies table, from AI Ark.",
};

export function PeoplePanel({
  tag,
  setup,
  people,
  runs,
  onStarted,
  onChanged,
  onReload,
  onEdit,
}: {
  tag: string;
  setup: CompaniesSetup;
  people: PeopleSetup | null;
  runs: PeopleRun[];
  onStarted: (run: PeopleRun) => void;
  /** A run changed on the server (Buy, Cancel): read the runs again. */
  onChanged: () => void;
  onReload: () => void;
  /** The edit links: the titles left out (People filters) and the LinkedIn (AI Ark data) box. */
  onEdit: (to: EditTarget) => void;
}) {
  const { modes, worker } = setup;
  const [mode, setMode] = useState<RunMode>(() => (modes.demo.ready ? "demo" : "live"));
  const [source, setSource] = useState<PullSource>(() =>
    LINKEDIN_ON_SCREENS && people && !linkedinWhyNot(people.linkedin ?? null, tag, worker) ? "linkedin" : "ai_ark"
  );
  const [maxPeople, setMaxPeople] = useState<number>(() => Math.min(30, people?.plan.settings.max_people_per_run ?? 30));
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [showCandidates, setShowCandidates] = useState<string | null>(null);

  useEffect(() => {
    setMode((m) => (modes[m].ready ? m : modes.demo.ready ? "demo" : "live"));
  }, [modes]);

  // LinkedIn is the default once it can be used for this client (2026-12-08), unless the
  // manager picked a source themselves; back to AI Ark when LinkedIn can't be used any more.
  // While the people setup loads, liWhy is null but nothing is known yet: liReady waits for it.
  const li = LINKEDIN_ON_SCREENS ? (people?.linkedin ?? null) : null;
  const liWhy = people ? linkedinWhyNot(li, tag, worker) : null;
  const liReady = Boolean(people) && liWhy === null;
  const picked = useRef(false);
  useEffect(() => {
    if (liWhy) setSource("ai_ark");
    else if (liReady && !picked.current) setSource("linkedin");
  }, [liWhy, liReady]);
  const pickSource = (v: PullSource) => {
    picked.current = true;
    setSource(v);
  };

  if (!people) {
    return (
      <Card title="Find people">
        <div className="flex min-h-[80px] items-center justify-center text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
        </div>
      </Card>
    );
  }
  const plan = people.plan;
  const e = plan.estimate;
  const current = runs.find((r) => r.client_tag === tag && isPeopleActive(r)) ?? null;
  const max = plan.settings.max_people_per_run;
  const linkedin = source === "linkedin" && li ? li : null;
  // A LinkedIn search: each search to its page cap at most (split by role, within the unsplit search's pages); buying: the run's people, at most people a company at one company.
  const liPages = linkedin ? linkedin.pagesPerSearch ?? plan.settings.pages_per_search : 0;
  const liSearch = linkedin ? { min: linkedin.searches, max: linkedin.searches * liPages } : null;
  const startWhyNot =
    (linkedin ? (liWhy ?? linkedin.blockers[0]) : plan.blockers[0]) ??
    (!modes[mode].ready ? modes[mode].why ?? "Not available" :
    !worker?.online ? "The service that runs people runs is off" :
    !worker.peopleRuns ? "The worker that is running doesn't do people runs yet" :
    current ? "This client already has a people run going" :
    !Number.isInteger(maxPeople) || maxPeople < 1 || maxPeople > max ? `Buy between 1 and ${fmt(max)} people` :
    null);

  const start = async () => {
    const which = linkedin ? `${LINKEDIN_SHOWN} ` : "";
    const search = liSearch ?? { min: e.lookMin, max: e.lookMax };
    const what =
      mode === "demo"
        ? `a DEMO ${which}people run for ${tag}? The people are made up, and nothing is bought from AI Ark.`
        : `a LIVE ${which}people run for ${tag}? The search costs at least ${fmt(search.min)} and at most ${fmt(search.max)} AI Ark credits. ${
            plan.autoBuy
              ? `Auto-buy is on, so the people it chooses are bought straight away, with no Buy click: up to ${fmt(maxPeople)} people, 1 credit for each email found.`
              : "Nothing is bought until you click Buy."
          }`;
    if (!window.confirm(`Start ${what}`)) return;
    setStarting(true);
    try {
      const res = await fetch("/api/companies/people/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          linkedin ? { tag, mode, source: "linkedin", maxPeople, linkedinVersion: linkedin.version } : { tag, mode, source: "ai_ark", maxPeople }
        ),
      });
      const j = await res.json();
      if (!res.ok) {
        onReload();
        throw new Error(j.error ?? "Could not start the people run");
      }
      onStarted(j.run);
      toast.success("People run queued. The search starts in a few seconds.");
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const act = async (run: PeopleRun, what: "buy" | "cancel") => {
    const chosen = Math.min(run.picked, run.max_people);
    const ask =
      what === "buy"
        ? `Buy the people this run chose? ${fmt(chosen)} chosen: at most ${fmt(chosen)} credits, 1 for each email found. A person with no email, or one already bought in an earlier pull, costs nothing.`
        : "Cancel this people run? Nothing new is bought. Everyone bought or reused so far stays in the client's People table and is still worked.";
    if (!window.confirm(ask)) return;
    setBusy(run.id);
    try {
      const res = await fetch(`/api/companies/people/runs/${what}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: run.id }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? `Could not ${what === "buy" ? "approve buying" : "cancel the run"}`);
      toast.success(what === "buy" ? "Buying approved. The chosen people are bought next." : "People run cancelled");
      onChanged();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const tables = plan.tables;
  const titlesOut = plan.excludedTitles;
  const companies = plan.companies;
  return (
    <Card
      title="Find people"
      sub={
        linkedin
          ? `${LINKEDIN_SHOWN}: people in the client's places, by role, up to ${fmt(linkedin.switch.peoplePerCompany)} at a company. Each email is checked the way Clay checked it.`
          : "One person per role at each company in the client's Companies table, from AI Ark: operations, then facility and office, then CEO or owner. Each email is checked the way Clay checked it."
      }
      right={
        <span className={cn("rounded-full px-2.5 py-1 text-[12px] font-medium", plan.on ? "bg-[var(--success)]/15 text-[var(--success)]" : "bg-muted text-muted-foreground")}>
          {plan.on ? "On for this client" : !plan.switchOn ? "People runs off" : "Not on the list"}
        </span>
      }
    >
      <div className="space-y-4 text-[13px]">
        {LINKEDIN_ON_SCREENS && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="w-20 text-[12.5px] text-muted-foreground">Search</span>
            <SourcePicker value={source} onChange={pickSource} linkedinWhy={liWhy} aiArk={AT_ITS_COMPANIES} />
          </div>
        )}
        {linkedin && <LinkedinPlanBox tag={tag} plan={linkedin} onEdit={onEdit} />}
        {!linkedin && plan.blockers.length > 0 && (
          <ul className="space-y-1 rounded-xl bg-[var(--warning)]/12 px-3 py-2 text-[12.5px]">
            {plan.blockers.map((b) => (
              <li key={b} className="flex gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-[var(--warning)]" /> {b}
              </li>
            ))}
          </ul>
        )}

        {!linkedin && (
          <div className="space-y-2">
            <Row label="Companies">
              <b>{fmt(companies.eligible)}</b> ready for a people search
              <Details className="mt-1">
                <p>
                  {[
                    `${fmt(companies.passing)} pass the client's rules`,
                    `${fmt(companies.held)} skipped: we already have a usable contact there`,
                    companies.looked ? `${fmt(companies.looked)} searched in the last ${fmt(plan.settings.recheck_days)} days` : "",
                    companies.notChecked ? `${fmt(companies.notChecked)} not checked against the database yet` : "",
                    companies.noId ? `${fmt(companies.noId)} with no AI Ark id` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  .
                </p>
              </Details>
            </Row>
            <Row label="Roles">
              {plan.tracks ? (
                <span className="flex flex-col gap-1.5">
                  {plan.tracks.map((t) => (
                    <span key={t.track} className="block" title={t.from.length ? `From the Clay templates: ${t.from.join(", ")}` : undefined}>
                      <FullList label={t.label} items={t.phrases} fold={8} />
                    </span>
                  ))}
                  <span className="text-[12px] text-muted-foreground">
                    Read only: these title words come from the Clay templates&apos; role steps, the same for every client. A job title that holds one, as
                    whole words, belongs to that role.
                  </span>
                </span>
              ) : (
                <span className="text-[var(--warning)]">Not loaded yet: the seed copies them from the Clay templates&apos; role steps.</span>
              )}
            </Row>
            <Row label="Titles left out">
              <span className="flex flex-col gap-1">
                {titlesOut.titles.length ? (
                  <FullList
                    label={titlesOut.from === "cleaning" ? "The standard list for cleaning clients" : "Saved for this client in the People filters"}
                    items={titlesOut.titles}
                  />
                ) : (
                  <span className="text-muted-foreground">None</span>
                )}
                <button type="button" className="self-start font-medium text-primary hover:underline" onClick={() => onEdit("filters")}>
                  Edit the People filters
                </button>
              </span>
            </Row>
          </div>
        )}

        {linkedin && liSearch ? (
          <div className="space-y-1 rounded-xl bg-muted/60 px-3 py-2 text-[12.5px] leading-relaxed">
            <p>
              <b>Search:</b> at least {fmt(liSearch.min)} {plural(liSearch.min, "credit", "credits")}, at most {fmt(liSearch.max)}.
            </p>
            <p>
              <b>Buying:</b> up to {fmt(maxPeople || 0)} people, up to {fmt(linkedin.switch.peoplePerCompany)} at one company. 1 credit for each email
              found; no email, no charge.
            </p>
            <Details>
              <p>
                The search: {fmt(linkedin.searches)} {plural(linkedin.searches, "search", "searches")} of the client&apos;s places, one page of up to 100
                people each at least, and each to {fmt(liPages)} {plural(liPages, "page", "pages")} at most. People outside the client&apos;s sending rules
                or matching its keywords, and people already in the database (by name and company), are left out for free. AI Ark&apos;s search gives no
                company email domain, so a lead filed under another spelling of the company is caught by its address once bought.
              </p>
              <p>
                Buying: facility and office people first, then operations, then owners and CEOs (none at a company under 11 staff), then the
                client&apos;s other titles. Each bought person&apos;s company is brought into the client&apos;s Companies table.
              </p>
            </Details>
          </div>
        ) : (
          <div className="space-y-1 rounded-xl bg-muted/60 px-3 py-2 text-[12.5px] leading-relaxed">
            <p>
              <b>Search:</b> at least {fmt(e.lookMin)} {plural(e.lookMin, "credit", "credits")}, at most {fmt(e.lookMax)}.
            </p>
            <p>
              <b>Buying:</b> up to {fmt(Math.min(e.buyMax, maxPeople || 0))} people (one per role, 3 per company). 1 credit for each email found; no
              email, no charge.
            </p>
            {plan.aiSearches && (
              <p>
                <b>AI searches:</b> on, at most about {usd(e.aiSearchUsd)} of OpenAI for these companies, against today&apos;s cap of {usd(people.spend.openaiPipeline.cap)} ({usd(people.spend.openaiPipeline.used)} used).
              </p>
            )}
            <Details>
              <p>
                The search: {fmt(e.searches)} {plural(e.searches, "search", "searches")} of up to {fmt(plan.settings.ids_per_search)} companies, one page of
                up to 100 people each at least, and each to {fmt(plan.settings.pages_per_search)} pages at most.
              </p>
            </Details>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <IosSegmentedControl
            size="sm"
            className="w-[200px]"
            value={mode}
            onChange={setMode}
            options={[{ value: "live", label: "AI Ark" }, ...(modes.demo.ready ? [{ value: "demo" as RunMode, label: "Demo" }] : [])]}
          />
          <label className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
            Buy up to
            <Input
              type="number"
              min={1}
              max={max}
              value={Number.isFinite(maxPeople) ? maxPeople : ""}
              onChange={(ev) => setMaxPeople(Math.floor(Number(ev.target.value)))}
              className="h-9 w-24 rounded-full text-[13px] tabular-nums"
              aria-label="People to buy, at most"
            />
            people
          </label>
          <Button onClick={start} disabled={!!startWhyNot || starting} title={startWhyNot ?? undefined}>
            {starting ? <Loader2 className="animate-spin" /> : <Play />} {mode === "demo" ? "Start demo search" : "Start people search"}
            {linkedin ? `: ${LINKEDIN_SHOWN}` : ""}
          </Button>
        </div>
        {startWhyNot && <p className="-mt-2 text-[12px] text-muted-foreground">{startWhyNot}.</p>}

        {current && (
          <div className="space-y-2 rounded-xl border border-border/70 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-medium", PEOPLE_RUN_STATUS[current.status].cls)}>{PEOPLE_RUN_STATUS[current.status].label}</span>
              {current.source === "linkedin" && <span className="rounded-full bg-primary/12 px-2 py-0.5 text-[12px] font-medium text-primary">{LINKEDIN_SHOWN}</span>}
              <span className="text-[12.5px]">{peopleRunSummary(current)}</span>
              {current.mode === "demo" && <span className="text-[12px] text-muted-foreground">demo</span>}
            </div>
            {current.status === "looked" && (
              <p className="text-[12.5px]">
                Buying the {fmt(Math.min(current.picked, current.max_people))} people chosen costs at most <b>{fmt(Math.min(current.picked, current.max_people))}</b>{" "}
                credits: 1 for each email found, nothing when there is no email.
                {current.copied
                  ? ` ${fmt(current.copied)} ${plural(current.copied, "was", "were")} already bought in an earlier pull and ${plural(current.copied, "was", "were")} reused free.`
                  : ""}
              </p>
            )}
            {current.status !== "looked" && current.bought > 0 && (
              <p className="text-[12.5px] text-muted-foreground">
                {fmt(current.settled)} of {fmt(current.companies)} companies done.
              </p>
            )}
            <RunStop run={current} />
            <RunDetails run={current} />
            <div className="flex flex-wrap gap-2">
              {current.status === "looked" && (
                <Button size="sm" onClick={() => act(current, "buy")} disabled={busy === current.id}>
                  {busy === current.id ? <Loader2 className="animate-spin" /> : <ShoppingCart />} Buy
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => act(current, "cancel")} disabled={busy === current.id}>
                <Square /> Cancel
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setShowCandidates((s) => (s === current.id ? null : current.id))}>
                <Users /> {showCandidates === current.id ? "Hide people found" : "People found"}{" "}
                <ChevronDown className={cn("transition-transform", showCandidates === current.id && "rotate-180")} />
              </Button>
              {tables.people && (
                <Link href={`/leads/clay?t=${tables.people}`} className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[12px] font-medium hover:bg-accent">
                  <Table2 className="size-3.5" /> People table
                </Link>
              )}
            </div>
            {showCandidates === current.id && <CandidatesList runId={current.id} status={current.status} />}
          </div>
        )}

        <PeopleRunsList runs={runs.filter((r) => r.id !== current?.id)} onShow={(id) => setShowCandidates((s) => (s === id ? null : id))} shown={showCandidates} />
      </div>
    </Card>
  );
}

const PILL_OK = "flex items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-[12px] font-medium shadow-ios";
const PILL_WARN = "flex items-center gap-1.5 rounded-full bg-[var(--warning)]/15 px-3 py-1.5 text-[12px] font-medium text-[var(--warning)]";
const dollars = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

/**
 * The pipeline's state for the client on screen: the Clay originals loaded,
 * the people runs' switch for this client, and today's spend against the
 * daily caps (UTC day).
 */
export function PipelinePills({ people }: { people: PeopleSetup | null }) {
  if (!people) return null;
  const o = people.originals;
  const plan = people.plan;
  const s = people.spend;
  const own = o.client?.complete ? ` (its own: ${fmt(o.client.total)})` : "";
  return (
    <>
      <span
        className={o.default.complete ? PILL_OK : PILL_WARN}
        title={
          o.default.complete
            ? `The pipeline's templates compile from these.${o.client ? ` This client's own export: ${fmt(o.client.total)} columns${o.client.complete ? "" : " (incomplete, so the shared set is used)"}.` : " This client has no export of its own, so the shared set is used."}`
            : "Pulls and people runs are refused until the Clay originals are loaded (scripts/enrich-seed-originals.mjs)."
        }
      >
        <Table2 className="size-3.5" /> Clay originals loaded: {fmt(o.default.total)}
        {own}
      </span>
      <span
        className={plan.on ? PILL_OK : PILL_WARN}
        title={plan.on ? "People runs are on for this client." : !plan.switchOn ? "People runs are off for every client." : "People runs are on, but this client is not on their list."}
      >
        <Users className="size-3.5" /> People runs {plan.on ? "on" : !plan.switchOn ? "off" : "not on for this client"}
      </span>
      <span
        className={s.reoon.used >= s.reoon.cap || s.openaiPipeline.used >= s.openaiPipeline.cap ? PILL_WARN : PILL_OK}
        title={`Today (UTC): ${fmt(s.reoon.used)} of the pipeline's ${fmt(s.reoon.cap)} Reoon checks; ${dollars(s.openaiPipeline.used)} of ${dollars(s.openaiPipeline.cap)} of OpenAI for the pipeline's AI steps; ${dollars(s.openaiFit.used)} of ${dollars(s.openaiFit.cap)} for fit scoring. Past a cap, those steps wait for the next day.`}
      >
        Today: {fmt(s.reoon.used)}/{fmt(s.reoon.cap)} Reoon · {dollars(s.openaiPipeline.used)}/{dollars(s.openaiPipeline.cap)} OpenAI
      </span>
    </>
  );
}

/**
 * The steps that wait for a key: each vendor, the original columns it holds
 * back, and whether the worker holds its key. A keyed step without its key is
 * skipped ("Needs <KEY> (not held)") and never makes a row wait. With its key,
 * each call counts against the vendor's daily cap (migration 129), and with no
 * cap set (0) the step waits.
 */
export function KeysList({ people }: { people: PeopleSetup | null }) {
  if (!people) return null;
  const waiting = people.keys.filter((k) => k.held !== true);
  if (!waiting.length) return null;
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 rounded-2xl bg-card px-4 py-3 text-[12.5px] shadow-ios">
      <span className="font-medium">Steps waiting for keys:</span>
      {waiting.map((k) => (
        <span
          key={k.key}
          className="flex items-center gap-1 text-muted-foreground"
          title={
            k.built
              ? `${k.key} on the enrichment worker turns these on. Until then they show "Needs ${k.key} (not held)", are read as empty, and rows don't wait for them. With the key, each call counts against ${k.vendor}'s daily cap in the settings: with no cap set (0), these steps wait.${k.held === null ? " The worker does not say whether it holds this key." : ""}`
              : `Not built: no key for ${k.vendor} is held, and its place is filled another way.`
          }
        >
          <span className="font-medium text-foreground">{k.vendor}</span> ({k.holds}){k.built ? "" : ", not built"}
        </span>
      ))}
    </div>
  );
}

function PeopleRunsList({ runs, onShow, shown }: { runs: PeopleRun[]; onShow: (id: string) => void; shown: string | null }) {
  if (!runs.length) return null;
  return (
    <div>
      <p className="mb-1 text-[12px] font-medium text-muted-foreground">Earlier people runs</p>
      <ul className="divide-y divide-border/50 rounded-xl border border-border/60">
        {runs.map((r) => (
          <li key={r.id} className="space-y-1 px-3 py-2 text-[12.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn("rounded-full px-2 py-0.5 text-[12px] font-medium", PEOPLE_RUN_STATUS[r.status].cls)}>{PEOPLE_RUN_STATUS[r.status].label}</span>
              {r.source === "linkedin" && <span className="rounded-full bg-primary/12 px-2 py-0.5 text-[12px] font-medium text-primary">{LINKEDIN_SHOWN}</span>}
              <span>{when(r.created_at)}</span>
              <span className="text-muted-foreground">
                {peopleRunSummary(r)}
                {r.mode === "demo" ? " (demo)" : ""}
              </span>
              <button type="button" onClick={() => onShow(r.id)} className="ml-auto text-[12px] font-medium text-primary hover:underline">
                {shown === r.id ? "Hide people found" : "People found"}
              </button>
            </div>
            <RunStop run={r} />
            <RunDetails run={r} />
            {shown === r.id && <CandidatesList runId={r.id} status={r.status} />}
          </li>
        ))}
      </ul>
    </div>
  );
}
