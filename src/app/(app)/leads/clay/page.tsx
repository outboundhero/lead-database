"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  KeyRound,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Store,
  Table2,
  Trash2,
  Upload,
  UserSearch,
  Webhook,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SearchSelect } from "@/components/ui/search-select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IosToggle } from "@/components/ui/ios/ios-toggle";
import { AccessDenied } from "@/components/layout/access-denied";
import { useHasPermission } from "@/lib/context/role-context";
import { ClayGrid, FILTER_LABELS, type GridFilter } from "@/components/clay/clay-grid";
import { CellPanel } from "@/components/clay/cell-panel";
import { notRunHere } from "@/components/clay/clay-cell";
import { ImportDialog } from "@/components/clay/import-dialog";
import { InboundStrip, InboundUrlsSheet } from "@/components/clay/inbound-urls";
import { ClientSetupSheet, isSetupTab, type SetupTab } from "@/components/clay/client-setup-sheet";
import { promptFocusOf, type PromptFocus } from "@/components/clay/prompts-tab";
import { UploadRowsStrip } from "@/components/clay/upload-rows";
import { ClaySearchSheet } from "@/components/clay/clay-search-sheet";
import { PullSectionSheet } from "@/components/pull/pull-section";
import type { ClayKind, ClayWho } from "@/lib/clay/types";
import { ROW_STATUSES, type EnrichColumn, type EnrichTableSummary, type RowsPage, type RowStatus, type WorkerState } from "@/lib/enrich/types";
import type { TableDetailView } from "@/app/api/enrich/table/route";
import type { AddState } from "@/lib/aiark/types";
import { aiArkHref, type AiArkSection } from "@/lib/aiark/sections";

// The Clay tab: a client's Clay tables, rebuilt inside the lead database.
// Columns are the client's own Clay columns (formulas and run conditions
// copied verbatim); the enrichment worker (npm run enrich-worker) fills the
// cells. Everything on screen is read from Postgres — nothing here calls a
// provider. Every AI Ark pull (people and companies) starts on the AI Ark tab
// (2026-12-12), and its rows land in these tables. LinkedIn (AI Ark data) is
// off the screens since 2026-12-14: Clay's own search below took its place.
// Clay's own search starts here (migration 158): "Find Companies from LinkedIn
// (Clay)" opens from a client's Companies table and "Find People from
// LinkedIn (Clay)" from its People table (and both from the "no tables yet"
// view and ?client=TAG&clay=companies|people); their rows land in those
// tables, and the worker asks Clay.
// The one pull (C2, the user 2026-12-17: "move it to the clay section") sits
// beside those two sheets: its section (src/components/pull/pull-section.tsx)
// opens from the Pull button at the top, from the no-tables views, and from
// ?client=TAG&clay=pull (pullHref, which the run page and the history link
// to). One size and one click for one client: AI Ark's company search and
// Clay's Find Companies side by side, then Clay's people in its places (run
// 1), then people at its companies with no good lead yet (run 2); the Maps
// pull beside the button; every pull of the client below. The two Find
// sheets stay as they are (each stage's "What it asks" opens them), and the
// AI Ark tab keeps its filters, its own pulls and its Count matches.

const KIND_TABS: { kind: EnrichTableSummary["kind"]; label: string }[] = [
  { kind: "companies", label: "Companies" },
  { kind: "people", label: "People" },
  { kind: "inboxes", label: "General" },
  { kind: "ai_ark", label: "AI Ark runs" },
];

const RUN_STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  running: "Pulling",
  done: "Done",
  stopped: "Stopped",
  error: "Failed",
  cancelled: "Cancelled",
};

/** Cancelled, but still reading the export it had already paid for (the server says, as on the AI Ark tab). */
const finishing = (r: NonNullable<EnrichTableSummary["run"]>) => r.finishing === true;

const GIVE_UP_MS = 30_000; // a grid request that hangs is dropped, so live updates carry on

/** One AI Ark run table, as the run picker shows it. */
function runLabel(t: EnrichTableSummary) {
  const r = t.run;
  if (!r) return t.name;
  const when = new Date(r.created_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const status = finishing(r) ? "Finishing" : RUN_STATUS_LABEL[r.status] ?? r.status;
  return `${when} · ${fmt(r.pulled)} of ${fmt(r.size)} · ${status}${r.mode === "demo" ? " · demo" : ""}`;
}

const STATUS_PILLS: { value: RowStatus | ""; label: string }[] = [
  { value: "", label: "All rows" },
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "done", label: "Done" },
  { value: "waiting", label: "Waiting on a key" },
  { value: "error", label: "Errors" },
  { value: "held", label: "Held" },
];

// Keys whose steps make a row wait until the key is on the worker. Only these get a "No <name> key" pill:
// a key a worker started from older code still reports, and no step needs any more, gets none.
const KEY_LABELS: Record<string, string> = { OPENAI_API_KEY: "OpenAI", ENRICH_REOON_API_KEY: "Reoon" };
// Keys of the pipeline's keyed steps (the email finders, Enrichley and AnyAPI, C8's Facebook steps): without one its
// steps are skipped ("Needs <KEY> (not held)") and read as empty, and no row waits for them. With one, each
// call takes one of the vendor's calls for the day (Companies settings); with no cap set, they wait.
const SKIPPED_KEY_LABELS: Record<string, string> = {
  FINDYMAIL_API_KEY: "Findymail",
  PROSPEO_API_KEY: "Prospeo",
  ANYMAIL_FINDER_API_KEY: "Anymail Finder",
  ENRICHLEY_API_KEY: "Enrichley",
  ANYAPI_API_KEY: "AnyAPI",
};

// A client's pipeline table (enrich_tables.template), by kind: where its rows come from.
const TEMPLATE_NOTE: Partial<Record<EnrichTableSummary["kind"], string>> = {
  companies:
    "Companies arrive from pulls on the AI Ark tab (Pull companies), from Clay's search (Find Companies from LinkedIn (Clay), the button above the table), from the one pull (Pull, at the top: both company searches together), and Google Maps places from the client's inbound URL (Inbound URLs, at the top), the Maps pull's too. The places wait, held, until the client is switched on.",
  people:
    "People arrive from people runs on the AI Ark tab (Find people): people at the client's companies, bought from AI Ark, or reused free when an earlier run already bought them. From Clay's search too (Find People from LinkedIn (Clay), the button above the table, and the one pull's two runs: Pull, at the top), held until the client is on People runs, each with a company row; Clay gives no emails, so the email finders look for them. With the AI searches switched on, the Companies table writes the people its searches find here too. The no-email rows of the client's uploads arrive here as well, held until the client is on People runs.",
  inboxes:
    "General inboxes arrive from the Companies table: each general email its steps find becomes a row here, up to the settings' number of inboxes per company, and is checked as the originals check it.",
};
const templateNote = (t: EnrichTableSummary) => TEMPLATE_NOTE[t.kind] ?? TEMPLATE_NOTE.companies!;

// Where a template table's rows come from, as its picker label says.
const FROM_LABEL: Partial<Record<EnrichTableSummary["kind"], string>> = {
  companies: "from pulls and Google Maps",
  people: "from people runs and uploads",
  inboxes: "from the Companies table",
};

/** One of a client's tables of a kind (its pipeline table, or a hand-seeded copy), as the table picker shows it. */
const kindTableLabel = (t: EnrichTableSummary) => `${t.name} · ${fmt(t.row_count)} rows${t.template ? ` · ${FROM_LABEL[t.kind] ?? "pipeline"}` : ""}`;

// Filters a link can open the grid with (the Companies tab's counts and rows):
// ?q= fills the search box, ?status= picks a row status, ?f= holds column
// filters in the rows route's own col:state form, comma separated.
const FILTER_KEY = /^[a-z][a-z0-9_]*$/;
const FILTER_STATES = new Set([...Object.keys(FILTER_LABELS)]);

function filtersFromLink(raw: string): GridFilter[] {
  const out: GridFilter[] = [];
  for (const part of raw.split(",").filter(Boolean).slice(0, 8)) {
    const [col, state = ""] = part.split(":");
    if (FILTER_KEY.test(col ?? "") && (FILTER_STATES.has(state) || (state.startsWith("is.") && state.length > 3))) out.push({ col, state });
  }
  return out;
}

/** A filter chip's text: the grid's own labels, or the exact value an is. filter matches. */
function filterLabel(state: string) {
  if (state.startsWith("is.")) {
    try {
      return `“${decodeURIComponent(state.slice(3))}”`;
    } catch {
      return state.slice(3);
    }
  }
  return FILTER_LABELS[state] ?? state;
}

// Where an empty hand-seeded table's rows will come from: a CSV only. Google
// Maps places go to the client's Companies (pipeline) table through its
// inbound URL (migration 129).
const EMPTY_NOTE: Record<EnrichTableSummary["kind"], (tag: string) => string> = {
  companies: (tag) =>
    `Rows arrive from a CSV only, for example the client's Clay table exported as CSV, which also lets every cell be compared with Clay's own result. Google Maps places go to ${tag}'s Companies (pipeline) table, through its inbound URL.`,
  people: () =>
    "A copy of the client's own Clay People table, for reading its columns. The pipeline writes people into the client's People (pipeline) table, made by its first pull or people run on the AI Ark tab.",
  inboxes: () =>
    "A copy of the client's own Clay General table, for reading its columns. The pipeline writes general inboxes into the client's General (pipeline) table, made by its first pull on the AI Ark tab.",
  ai_ark: () =>
    "People appear here as the run pulls them from AI Ark, and each one's outcome is worked out as they land. A queued run starts as soon as the enrichment worker picks it up.",
};
const fmt = (n: number | undefined) => (n ?? 0).toLocaleString("en-US");

export default function ClayPage() {
  return (
    <Suspense fallback={null}>
      <ClayTab />
    </Suspense>
  );
}

function ClayTab() {
  const canView = useHasPermission("manager");
  const router = useRouter();
  const params = useSearchParams();
  const tableId = params.get("t");
  const link = { q: params.get("q") ?? "", status: params.get("status") ?? "", f: params.get("f") ?? "" };
  const [tables, setTables] = useState<EnrichTableSummary[] | null>(null);
  const [tablesError, setTablesError] = useState(false);
  const [worker, setWorker] = useState<WorkerState | null>(null);
  const [inboundOpen, setInboundOpen] = useState(false);
  // Bumped by every change in the Inbound URLs sheet, so a table's strip reads its URL again.
  const [inboundTick, setInboundTick] = useState(0);
  // The Client setup sheet: opened by its button, a column's "Edit prompt", or the address
  // (?setup=TAG&tab=prompts|location|question, which the export popup links to).
  const [setup, setSetup] = useState<{ open: boolean; tag: string | null; tab: SetupTab; focus: PromptFocus | null }>(() => {
    const tag = params.get("setup")?.trim().toUpperCase() || null;
    const tab = params.get("tab");
    return { open: Boolean(tag), tag, tab: isSetupTab(tab) ? tab : "prompts", focus: null };
  });
  // Bumped after the sheet saved something, so the open table reads its columns again.
  const [setupTick, setSetupTick] = useState(0);
  const linkClient = params.get("client")?.trim().toUpperCase() || null;
  const linkKind = params.get("kind") === "people" ? "people" : "companies";
  // The Clay searches sheet (158): opened from a client's Companies or People table, its "no tables yet" view, the
  // address (?client=TAG&clay=companies|people), or a Clay stage of the one pull's section (who: Find People at the
  // stage's own view, run 1 in the client's places or run 2 at its companies; else the sheet's default).
  const [claySheet, setClaySheet] = useState<{ open: boolean; tag: string | null; kind: ClayKind; who?: ClayWho }>(() => {
    const kind = params.get("clay");
    return { open: Boolean(linkClient) && (kind === "companies" || kind === "people"), tag: linkClient, kind: kind === "people" ? "people" : "companies" };
  });
  // The one pull's section (C2): opened by the Pull button, the "no tables yet" views, or the address
  // (?client=TAG&clay=pull, pullHref); with no client it asks for one.
  const [onePull, setOnePull] = useState<{ open: boolean; tag: string | null }>(() => ({ open: params.get("clay") === "pull", tag: linkClient }));
  // Pulls left this tab for the AI Ark tab (2026-12-12). An old link that opened a pull here
  // (?client=TAG&kind=…&pull=companies|people, the Companies tab's until then) opens the same
  // section there, for the same client; with no ?client=, the AI Ark tab asks for one.
  const oldPull = params.get("pull");
  const pullSection: AiArkSection | null = oldPull === "companies" ? "pull-companies" : oldPull === "people" ? "find-people" : null;
  useEffect(() => {
    if (pullSection) router.replace(aiArkHref(linkClient, pullSection));
  }, [pullSection, linkClient, router]);

  // A failed refresh keeps the tables already on screen; only a first load that
  // fails says so, rather than reading as "No Clay tables yet".
  const loadTables = useCallback(() => {
    fetch("/api/enrich/tables")
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load the Clay tables");
        return j;
      })
      .then((j) => {
        setTables(j.tables ?? []);
        setWorker(j.worker ?? null);
        setTablesError(false);
      })
      .catch(() => setTablesError(true));
  }, []);

  useEffect(() => {
    if (canView && !pullSection) loadTables();
  }, [canView, loadTables, pullSection]);

  // With no table in the address, the first client's Companies table opens (the linked client's: ?client= with
  // ?kind=, or ?setup=). A linked client never lands on another client's table (2026-12-08): with tables of
  // another kind only, its own open; with none at all, it stays on its own "no tables yet" view (bareTag),
  // which points to the AI Ark tab, where its first pull makes them. Nothing opens while an old ?pull= link
  // is on its way to the AI Ark tab, so two replace() calls never race.
  const linkTag = setup.tag;
  useEffect(() => {
    if (pullSection || !tables?.length || (tableId && tables.some((t) => t.id === tableId))) return;
    if (linkClient && !tables.some((t) => t.client_tag === linkClient)) return;
    const byClient = linkClient
      ? tables.find((t) => t.client_tag === linkClient && t.kind === linkKind && t.template) ??
        tables.find((t) => t.client_tag === linkClient && t.kind === linkKind) ??
        tables.find((t) => t.client_tag === linkClient && t.template) ??
        tables.find((t) => t.client_tag === linkClient)
      : undefined;
    const linked = byClient ?? (linkTag ? tables.find((t) => t.client_tag === linkTag && t.kind === "companies") : undefined);
    const first = linked ?? tables.find((t) => t.kind === "companies") ?? tables[0];
    router.replace(`/leads/clay?t=${first.id}`);
  }, [pullSection, tables, tableId, router, linkTag, linkClient, linkKind]);

  /** Closes the Client setup sheet, and takes ?setup= and ?tab= out of the address so a reload doesn't open it again. */
  const closeSetup = () => {
    setSetup((s) => ({ ...s, open: false, focus: null }));
    if (params.get("setup") !== null || params.get("tab") !== null) {
      const sp = new URLSearchParams(params.toString());
      sp.delete("setup");
      sp.delete("tab");
      const qs = sp.toString();
      router.replace(`/leads/clay${qs ? `?${qs}` : ""}`);
    }
  };

  const table = tables?.find((t) => t.id === tableId) ?? null;
  // A linked client (?client=) with no Clay tables yet: its own view, not another client's.
  const bareTag = tables && linkClient && !tableId && !tables.some((t) => t.client_tag === linkClient) ? linkClient : null;

  // While the open AI Ark run is still pulling, keep its progress in the run picker current.
  const pulling = table?.run && (table.run.status === "queued" || table.run.status === "running" || finishing(table.run));
  useEffect(() => {
    if (!pulling) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") loadTables();
    }, 4_000);
    return () => clearInterval(t);
  }, [pulling, loadTables]);
  const clients = useMemo(() => {
    const seen = new Map<string, EnrichTableSummary>();
    for (const t of tables ?? []) if (!seen.has(t.client_tag)) seen.set(t.client_tag, t);
    return [...seen.values()];
  }, [tables]);
  // The client's AI Ark run tables, newest first (the route's order).
  const runTables = useMemo(
    () => (tables ?? []).filter((t) => t.kind === "ai_ark" && t.client_tag === table?.client_tag),
    [tables, table?.client_tag]
  );
  // The client's tables of the open kind (Companies, People or General): its pipeline table
  // first, then a hand-seeded copy (the route's order).
  const kindTables = useMemo(
    () => (tables ?? []).filter((t) => t.kind !== "ai_ark" && t.kind === table?.kind && t.client_tag === table?.client_tag),
    [tables, table?.kind, table?.client_tag]
  );

  if (!canView) return <AccessDenied />;
  if (pullSection) return null; // on its way to the AI Ark tab

  const missingKeys = Object.entries(worker?.info.keys ?? {})
    .filter(([k, set]) => !set && k in KEY_LABELS)
    .map(([k]) => KEY_LABELS[k]);
  const skippedKeys = Object.entries(worker?.info.keys ?? {})
    .filter(([k, set]) => !set && k in SKIPPED_KEY_LABELS)
    .map(([k]) => ({ key: k, label: SKIPPED_KEY_LABELS[k] }));

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-2xl bg-primary/12 text-primary">
            <Table2 className="size-5" strokeWidth={1.75} />
          </div>
          <div>
            <h1 className="text-[22px] font-semibold tracking-tight">Clay</h1>
            <p className="text-[12.5px] text-muted-foreground">Clay&apos;s enrichment steps, run inside the lead database</p>
          </div>
        </div>
        {clients.length > 0 && (
          <SearchSelect
            value={table?.client_tag ?? ""}
            onChange={(tag) => {
              const t = tables?.find((x) => x.client_tag === tag && x.kind === "companies") ?? tables?.find((x) => x.client_tag === tag);
              if (t) router.replace(`/leads/clay?t=${t.id}`);
            }}
            options={clients.map((t) => ({ value: t.client_tag, label: t.client_tag, hint: t.client_name }))}
            placeholder="Choose a client"
            searchPlaceholder={`Search ${clients.length} clients by tag or name`}
            emptyText="No client matches"
            ariaLabel="Client"
            className="ml-2 h-9 w-[260px] rounded-full"
          />
        )}
        <div className="ml-auto flex items-center gap-2">
          <Button
            size="sm"
            onClick={() => setOnePull({ open: true, tag: table?.client_tag ?? bareTag ?? onePull.tag })}
            title="The one pull for this client: AI Ark's and Clay's company searches, then Clay's people in its places, then people at its companies with no good lead yet; the Maps pull beside it; every pull of the client"
          >
            <Download /> Pull
          </Button>
          <Button size="sm" variant="outline" onClick={() => setInboundOpen(true)}>
            <Webhook /> Inbound URLs
          </Button>
          <Button size="sm" variant="outline" onClick={() => setSetup({ open: true, tag: table?.client_tag ?? null, tab: "prompts", focus: null })}>
            <SlidersHorizontal /> Client setup
          </Button>
          <WorkerPill worker={worker} />
          {worker?.online &&
            missingKeys.map((k) => (
              <span
                key={k}
                title={`The worker has no ${k} key, so the ${k} columns show "Needs key" and their rows wait. Add the key to the worker's environment, then use Run → rows waiting on a key.`}
                className="flex items-center gap-1 rounded-full bg-[var(--warning)]/15 px-2.5 py-1 text-[11.5px] font-medium text-[var(--warning)]"
              >
                <KeyRound className="size-3" /> No {k} key
              </span>
            ))}
          {worker?.online && skippedKeys.length > 0 && (
            <span
              title={`The worker holds no ${skippedKeys.map((k) => k.key).join(", ")}, so those steps (the email finders, Enrichley) show "Needs <KEY> (not held)", are read as empty, and no row waits for them. Once a key is on the worker, the rows those steps skipped are queued again, and each call then counts against that vendor's daily cap in the Companies tab's settings: with no cap set (0), those steps wait.`}
              className="flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-[11.5px] font-medium text-muted-foreground"
            >
              <KeyRound className="size-3" /> Skipped without a key: {skippedKeys.map((k) => k.label).join(", ")}
            </span>
          )}
        </div>
      </div>

      {tablesError && (
        <div className="rounded-2xl bg-destructive/10 p-4 text-[13px] text-destructive">
          Could not load the Clay tables{tables ? " just now; what is on screen may be out of date" : ""}.{" "}
          <button type="button" className="font-semibold underline" onClick={loadTables}>
            Try again
          </button>
        </div>
      )}

      {bareTag && (
        <div className="rounded-2xl bg-card p-10 text-center shadow-ios">
          <p className="text-[15px] font-semibold">{bareTag} has no Clay tables yet</p>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Its first pull here, its first Clay search here, or its first company pull or people run on the AI Ark tab makes its Companies, People and General tables.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button size="sm" onClick={() => setOnePull({ open: true, tag: bareTag })}>
              <Download /> Pull
            </Button>
            <Button size="sm" variant="outline" onClick={() => router.push(aiArkHref(bareTag, "pull-companies"))}>
              <UserSearch /> Open the AI Ark tab
            </Button>
            <Button size="sm" variant="outline" onClick={() => setClaySheet({ open: true, tag: bareTag, kind: "companies" })}>
              <Search /> Find companies (Clay)
            </Button>
            <Button size="sm" variant="outline" onClick={() => setClaySheet({ open: true, tag: bareTag, kind: "people" })}>
              <Search /> Find people (Clay)
            </Button>
            <Button size="sm" variant="outline" onClick={() => router.push(`/leads/companies?client=${encodeURIComponent(bareTag)}`)}>
              <Store /> Companies tab
            </Button>
          </div>
        </div>
      )}

      {tables && tables.length === 0 && !bareTag && (
        <div className="rounded-2xl bg-card p-10 text-center shadow-ios">
          <p className="text-[15px] font-semibold">No Clay tables yet</p>
          <p className="mt-1 text-[13px] text-muted-foreground">
            A client&apos;s Companies, People and General tables are made by its first pull, here or on the AI Ark tab.
          </p>
          <p className="mt-1 text-[13px] text-muted-foreground">
            A copy of a client&apos;s own Clay table is loaded from its Clay columns with <code>node scripts/enrich-seed-table.mjs &lt;spec.json&gt;</code>.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button size="sm" onClick={() => setOnePull({ open: true, tag: null })}>
              <Download /> Pull for a client
            </Button>
            <Button size="sm" variant="outline" onClick={() => router.push(aiArkHref(null))}>
              <UserSearch /> Open the AI Ark tab
            </Button>
          </div>
        </div>
      )}

      {table && (
        <>
          <div className="flex items-center gap-1 border-b border-border/60">
            {KIND_TABS.map(({ kind, label }) => {
              // AI Ark: one table per run, newest first — the tab opens the newest.
              // Companies: the pulls' table first when the client has two (the picker shows both).
              const runs = kind === "ai_ark" ? runTables : null;
              const first = runs ? runs[0] : tables?.find((x) => x.client_tag === table.client_tag && x.kind === kind);
              const active = table.kind === kind;
              const t = active && !runs ? table : first;
              return (
                <button
                  key={kind}
                  type="button"
                  disabled={!t}
                  onClick={() => t && !active && router.replace(`/leads/clay?t=${t.id}`)}
                  title={t ? undefined : runs ? "No AI Ark runs yet: start one on the AI Ark tab" : "This client's table hasn't been set up yet"}
                  className={cn(
                    "-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13.5px] font-medium transition-colors",
                    active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                    !t && "cursor-not-allowed opacity-50 hover:text-muted-foreground"
                  )}
                >
                  {label}
                  {runs ? (
                    <span className="rounded-full bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">{runs.length ? fmt(runs.length) : "none"}</span>
                  ) : t ? (
                    <span className="rounded-full bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">{fmt(t.row_count)}</span>
                  ) : (
                    <span className="rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground">not set up</span>
                  )}
                </button>
              );
            })}
            {table.kind === "ai_ark" && (
              <div className="mb-1 ml-auto flex items-center gap-2">
                <Select value={table.id} onValueChange={(id) => router.replace(`/leads/clay?t=${id}`)}>
                  <SelectTrigger className="h-8 w-[340px] rounded-full text-[12.5px]" aria-label="AI Ark run">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {runTables.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        {runLabel(t)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button size="sm" variant="outline" onClick={() => router.push(`/leads/ai-ark?client=${encodeURIComponent(table.client_tag)}`)}>
                  <UserSearch /> AI Ark tab
                </Button>
              </div>
            )}
            {table.kind !== "ai_ark" && (kindTables.length > 1 || table.template) && (
              <div className="mb-1 ml-auto flex items-center gap-2">
                {kindTables.length > 1 && (
                  <Select value={table.id} onValueChange={(id) => router.replace(`/leads/clay?t=${id}`)}>
                    <SelectTrigger className="h-8 w-[340px] rounded-full text-[12.5px]" aria-label={`${KIND_TABS.find((k) => k.kind === table.kind)?.label ?? "Companies"} table`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {kindTables.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {kindTableLabel(t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {table.template && (
                  <Button size="sm" variant="outline" onClick={() => router.push(`/leads/companies?client=${encodeURIComponent(table.client_tag)}`)}>
                    <Store /> Companies tab
                  </Button>
                )}
              </div>
            )}
          </div>
          {table.run && (table.run.stop_reason || table.run.last_error || finishing(table.run)) && (
            <p className={cn("text-[12.5px]", table.run.status === "error" ? "text-destructive" : "text-muted-foreground")}>
              {finishing(table.run)
                ? "Cancelled: nothing new is bought. The export AI Ark was already paid for is still being read in."
                : [table.run.stop_reason, table.run.last_error].filter(Boolean).join(" · ")}
            </p>
          )}
          {/* keyed: switching tables, or following a link with its own filters, starts every filter, page and selection afresh */}
          <TableView
            key={`${table.id}|${link.q}|${link.status}|${link.f}`}
            table={table}
            link={link}
            onWorker={setWorker}
            onRowsChanged={loadTables}
            inboundTick={inboundTick}
            onOpenInbound={() => setInboundOpen(true)}
            setupTick={setupTick}
            onEditPrompt={(focus) => setSetup({ open: true, tag: table.client_tag, tab: "prompts", focus })}
            onOpenClay={(kind) => setClaySheet({ open: true, tag: table.client_tag, kind })}
          />
        </>
      )}
      {claySheet.tag && (
        <ClaySearchSheet
          kind={claySheet.kind}
          tag={claySheet.tag}
          initialWho={claySheet.who}
          open={claySheet.open}
          onOpenChange={(o) => {
            setClaySheet((s) => ({ ...s, open: o }));
            // Closed: ?clay= leaves the address, so a reload doesn't open it again.
            if (!o && params.get("clay") !== null) {
              const sp = new URLSearchParams(params.toString());
              sp.delete("clay");
              const qs = sp.toString();
              router.replace(`/leads/clay${qs ? `?${qs}` : ""}`);
            }
          }}
          onChanged={loadTables}
        />
      )}
      <PullSectionSheet
        open={onePull.open}
        tag={onePull.tag}
        onOpenChange={(o) => {
          setOnePull((s) => ({ ...s, open: o }));
          // Closed: ?clay= leaves the address, so a reload doesn't open it again.
          if (!o && params.get("clay") !== null) {
            const sp = new URLSearchParams(params.toString());
            sp.delete("clay");
            const qs = sp.toString();
            router.replace(`/leads/clay${qs ? `?${qs}` : ""}`);
          }
        }}
        onTag={(tag) => setOnePull({ open: true, tag })}
        onOpenClay={(kind, who) => {
          // "What it asks" of a Clay stage: the client's Find sheet at the stage's own view, in place of the section.
          setOnePull((s) => ({ ...s, open: false }));
          if (onePull.tag) setClaySheet({ open: true, tag: onePull.tag, kind, who });
        }}
        onChanged={loadTables}
        onFollow={() => setOnePull((s) => ({ ...s, open: false }))}
        missingFinders={worker?.online ? skippedKeys.map((k) => k.label) : []}
      />
      <InboundUrlsSheet
        open={inboundOpen}
        onOpenChange={setInboundOpen}
        onChanged={() => {
          setInboundTick((n) => n + 1);
          loadTables();
        }}
      />
      <ClientSetupSheet
        open={setup.open}
        onOpenChange={(o) => (o ? setSetup((s) => ({ ...s, open: true })) : closeSetup())}
        initialTag={setup.tag}
        initialTab={setup.tab}
        focus={setup.focus}
        onSaved={() => {
          loadTables();
          setSetupTick((n) => n + 1);
        }}
      />
    </div>
  );
}

/**
 * "Add to the database" for a live AI Ark run's table: the people marked Ready
 * to add become leads (POST /api/aiark/add), and this bar follows the add. Each
 * person's result lands in the table's "Add to the database" column. With
 * automatic adding on, the worker does this when a pull finishes; the button
 * stays for a cancelled pull and for anyone an add could not store.
 */
function AddToDatabase({ table, onAdded }: { table: EnrichTableSummary; onAdded: () => void }) {
  const run = table.run!;
  const [state, setState] = useState<AddState | null>(null);
  const [starting, setStarting] = useState(false);

  const load = useCallback(() => {
    fetch(`/api/aiark/add?run=${run.id}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error);
        setState(j);
      })
      .catch(() => {});
  }, [run.id]);

  // Outcomes land while the run pulls: read again whenever it moves on.
  useEffect(() => {
    load();
  }, [load, run.status, run.pulled]);

  // While an add is under way, follow it; when it ends, the grid shows each person's result.
  const adding = (state?.adding ?? 0) > 0;
  const wasAdding = useRef(false);
  useEffect(() => {
    if (!adding) {
      if (wasAdding.current) onAdded();
      wasAdding.current = false;
      return;
    }
    wasAdding.current = true;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 3_000);
    return () => clearInterval(t);
  }, [adding, load, onAdded]);

  if (run.mode === "demo" || !state) return null;

  const add = async () => {
    const who = `${fmt(state.ready)} ${state.ready === 1 ? "person" : "people"}`;
    if (!window.confirm(`Add ${who} marked "Ready to add" to the lead database, tagged ${table.client_tag}? Anyone who has reached the database since is skipped.`)) return;
    setStarting(true);
    try {
      const res = await fetch("/api/aiark/add", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ run: run.id }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? "Could not start adding");
      const skipped = j.skipped ? `${fmt(j.skipped)} skipped: they reached the database since their outcome was worked out.` : undefined;
      toast.success(j.adding ? `Adding ${fmt(j.adding)} to the lead database. The Uploads page shows the batch.` : "Nobody new to add", { description: skipped });
      onAdded();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start adding");
    } finally {
      setStarting(false);
      load();
    }
  };

  const done = [
    state.added ? `${fmt(state.added)} added` : "",
    state.skipped ? `${fmt(state.skipped)} skipped` : "",
    state.failed ? `${fmt(state.failed)} not stored` : "",
    state.pipeline ? `${fmt(state.pipeline)} no email${state.sent ? ` (${fmt(state.sent)} sent to the People table)` : ", not sent yet"}` : "",
  ].filter(Boolean);
  const why = !state.run.finished
    ? "Add its people once the pull has finished"
    : adding
      ? "Adding now"
      : state.ready === 0
        ? "Nobody here is ready to add"
        : undefined;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-card px-4 py-2.5 shadow-ios">
      <Database className="size-4 text-primary" />
      <p className="text-[13px]">
        <span className="font-semibold">{fmt(state.ready)} ready to add</span>
        {done.length > 0 && <span className="text-muted-foreground"> · {done.join(" · ")}</span>}
        {adding && (
          <span className="ml-2 inline-flex items-center gap-1 text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> adding {fmt(state.adding)}…
          </span>
        )}
      </p>
      <Button size="sm" className="ml-auto" disabled={Boolean(why) || starting} title={why} onClick={add}>
        <Database /> Add to the database
      </Button>
    </div>
  );
}

function TableView({
  table,
  link,
  onWorker,
  onRowsChanged,
  inboundTick,
  onOpenInbound,
  setupTick,
  onEditPrompt,
  onOpenClay,
}: {
  table: EnrichTableSummary;
  /** Filters from the page's address (?q=, ?status=, ?f=), applied when the table opens. */
  link: { q: string; status: string; f: string };
  onWorker: (w: WorkerState | null) => void;
  onRowsChanged: () => void;
  /** Changes when the Inbound URLs sheet changed something. */
  inboundTick: number;
  onOpenInbound: () => void;
  /** Changes when the Client setup sheet saved something (a prompt edit recompiles the columns). */
  setupTick: number;
  /** Opens the Client setup sheet on a personalisation step's prompt. */
  onEditPrompt: (focus: PromptFocus) => void;
  /** Opens the client's Clay searches sheet (Find Companies or Find People from LinkedIn (Clay)). */
  onOpenClay: (kind: ClayKind) => void;
}) {
  const canDelete = useHasPermission("admin");
  // An AI Ark run's table: its rows come from AI Ark, never from a CSV.
  const isRun = table.kind === "ai_ark";
  // A template table (filled by the AI Ark tab's pulls) takes no CSV either.
  const takesCsv = !isRun && !table.template;
  // A hand-seeded copy of the client's own Clay table (122): kept for reading and
  // comparing with Clay; its later columns never run in it.
  const isCopy = !isRun && !table.template;
  // A People or General (pipeline) table: its personalisation AI steps take "Edit prompt".
  const promptTable = table.template === "people_v1" || table.template === "inboxes_v1";
  const editPrompt = (col: EnrichColumn) => {
    const focus = promptFocusOf(table.template, col.key);
    if (focus) onEditPrompt(focus);
  };
  const [detail, setDetail] = useState<TableDetailView | null>(null);
  const [page, setPage] = useState<RowsPage | null>(null);
  const [shownQuery, setShownQuery] = useState<string | null>(null);
  const [pageNo, setPageNo] = useState(1);
  const [size, setSize] = useState(50);
  const [q, setQ] = useState(link.q);
  const [dq, setDq] = useState(link.q.trim());
  const [status, setStatus] = useState<RowStatus | "">(() =>
    ROW_STATUSES.includes(link.status as RowStatus) ? (link.status as RowStatus) : ""
  );
  const [filters, setFilters] = useState<GridFilter[]>(() => filtersFromLink(link.f));
  const [sort, setSort] = useState<{ col: string; dir: "asc" | "desc" } | null>(null);
  const [showLater, setShowLater] = useState(true);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [openCell, setOpenCell] = useState<{ row: number; col: string } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [tick, setTick] = useState(0);
  // The detail and rows requests on their way, if any (see the live updates below).
  const detailReq = useRef<AbortController | null>(null);
  const rowsReq = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setDq(q.trim());
      setPageNo(1);
    }, 300);
    return () => clearTimeout(t);
  }, [q]);

  // Columns, header counts, row totals and the worker's heartbeat.
  useEffect(() => {
    const ctl = new AbortController();
    detailReq.current = ctl;
    const giveUp = setTimeout(() => ctl.abort(), GIVE_UP_MS);
    fetch(`/api/enrich/table?id=${table.id}`, { signal: ctl.signal })
      .then((r) => r.json())
      .then((j: TableDetailView & { error?: string }) => {
        if (j.error) throw new Error(j.error);
        setDetail(j);
        onWorker(j.worker);
      })
      .catch((e) => {
        if (e.name !== "AbortError") toast.error(e.message ?? "Could not load the table");
      })
      .finally(() => {
        clearTimeout(giveUp);
        if (detailReq.current === ctl) detailReq.current = null;
      });
    return () => ctl.abort();
  }, [table.id, onWorker, tick, setupTick]);

  // One page of rows, filtered, searched and sorted by the server.
  const query = useMemo(() => {
    const sp = new URLSearchParams({ table: table.id, page: String(pageNo), size: String(size) });
    if (dq) sp.set("q", dq);
    if (status) sp.set("status", status);
    if (filters.length) sp.set("f", filters.map((f) => `${f.col}:${f.state}`).join(","));
    if (sort) sp.set("sort", `${sort.col}:${sort.dir}`);
    return sp.toString();
  }, [table.id, pageNo, size, dq, status, filters, sort]);

  useEffect(() => {
    const ctl = new AbortController();
    rowsReq.current = ctl;
    const giveUp = setTimeout(() => ctl.abort(), GIVE_UP_MS);
    fetch(`/api/enrich/rows?${query}`, { signal: ctl.signal })
      .then((r) => r.json())
      .then((j: RowsPage & { error?: string }) => {
        if (j.error) throw new Error(j.error);
        setPage(j);
        setShownQuery(query);
      })
      .catch((e) => {
        if (e.name !== "AbortError") toast.error(e.message ?? "Could not load rows");
      })
      .finally(() => {
        clearTimeout(giveUp);
        if (rowsReq.current === ctl) rowsReq.current = null;
      });
    return () => ctl.abort();
  }, [query, tick, setupTick]);

  // Live updates: every 2.5 s while rows are queued or running, else every 10 s.
  // A tick while the page is hidden is skipped, not the timer, so updates resume
  // when it is shown again. A tick also waits while a request is still on its
  // way: it would cut that request off, and an answer slower than the tick would
  // never land. A new table, page or filter still replaces a request at once.
  const busy = (detail?.statuses.queued ?? 0) + (detail?.statuses.running ?? 0) > 0;
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible" && !detailReq.current && !rowsReq.current) setTick((n) => n + 1);
    }, busy ? 2_500 : 10_000);
    return () => clearInterval(t);
  }, [busy]);

  const refresh = useCallback(() => setTick((n) => n + 1), []);

  const run = useCallback(
    async (body: Record<string, unknown>, success?: (queued: number) => string) => {
      const res = await fetch("/api/enrich/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ table: table.id, ...body }),
      });
      const j = await res.json();
      if (!res.ok) {
        toast.error(j.error ?? "Could not queue the rows");
        return;
      }
      toast.success(
        (success?.(j.queued) ?? `${fmt(j.queued)} row${j.queued === 1 ? "" : "s"} queued`) +
          (j.skippedRunning ? ` (${fmt(j.skippedRunning)} running now were left alone)` : "") +
          (j.skippedHeld ? ` (${fmt(j.skippedHeld)} held were left alone: they start once the client is switched on)` : "")
      );
      refresh();
    },
    [table.id, refresh]
  );

  const removeSelected = async () => {
    if (!selected.size) return;
    if (!window.confirm(`Delete ${selected.size} row${selected.size === 1 ? "" : "s"} from this table? Their cells go too.`)) return;
    const res = await fetch("/api/enrich/rows", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ table: table.id, ids: [...selected] }),
    });
    const j = await res.json();
    if (!res.ok) return toast.error(j.error ?? "Delete failed");
    toast.success(`${fmt(j.deleted)} rows deleted`);
    setSelected(new Set());
    onRowsChanged();
    refresh();
  };

  const visible = (detail?.columns ?? []).filter((c) => !c.hidden);
  const laterCount = visible.filter((c) => notRunHere(c, { run: isRun })).length;
  // A table that runs none of its columns always shows them: hiding them would leave nothing.
  const canHideLater = laterCount > 0 && laterCount < visible.length;
  const columns: EnrichColumn[] = visible.filter((c) => showLater || !canHideLater || !notRunHere(c, { run: isRun }));
  const rowCount = detail?.table.row_count ?? table.row_count;
  const total = page?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / size));
  const nameOf = (key: string) => detail?.columns.find((c) => c.key === key)?.name ?? key;
  const loadingRows = shownQuery !== query;

  return (
    <>
      {isRun && table.run && <AddToDatabase table={table} onAdded={refresh} />}
      {table.template === "companies_v2" && detail && (
        <InboundStrip
          tag={table.client_tag}
          held={detail.statuses.held ?? 0}
          deliveries={detail.deliveries ?? []}
          refreshKey={inboundTick}
          onOpenUrls={onOpenInbound}
        />
      )}
      {table.template === "people_v1" && detail && (
        <UploadRowsStrip
          tag={table.client_tag}
          held={detail.statuses.held ?? 0}
          uploads={detail.uploads ?? []}
          switchedOn={detail.people_switch === true}
          worker={detail.worker}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={
              isRun || (table.template && table.kind === "people")
                ? "Search name, title, company, email…"
                : table.template && table.kind === "inboxes"
                  ? "Search email, company, domain, city…"
                  : table.template
                    ? "Search company, website, email, city…"
                    : "Search name, address, website…"
            }
            className="h-9 rounded-full pl-8 text-[13px]"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {STATUS_PILLS.map((p) => {
            const n = p.value ? detail?.statuses[p.value] ?? 0 : rowCount;
            if (p.value && !n && status !== p.value) return null;
            return (
              <button
                key={p.value || "all"}
                type="button"
                onClick={() => {
                  setStatus(p.value);
                  setPageNo(1);
                }}
                className={cn(
                  "flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-medium transition-colors",
                  status === p.value ? "bg-primary text-primary-foreground" : "bg-card text-foreground shadow-ios hover:bg-muted"
                )}
              >
                {p.value === "running" && n > 0 && <Loader2 className="size-3 animate-spin" />}
                {p.label}
                <span className={cn("tabular-nums", status === p.value ? "opacity-80" : "text-muted-foreground")}>{fmt(n)}</span>
              </button>
            );
          })}
        </div>
        {filters.map((f) => (
          <span key={`${f.col}:${f.state}`} className="flex items-center gap-1 rounded-full bg-primary/12 py-1 pl-3 pr-1.5 text-[12px] font-medium text-primary">
            {nameOf(f.col)}: {filterLabel(f.state)}
            <button
              type="button"
              aria-label="Remove filter"
              onClick={() => {
                setFilters((fs) => fs.filter((x) => x !== f));
                setPageNo(1);
              }}
              className="rounded-full p-0.5 hover:bg-primary/15"
            >
              <X className="size-3" />
            </button>
          </span>
        ))}

        <div className="ml-auto flex items-center gap-2">
          {canHideLater && (
            <label className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
              <IosToggle size="sm" checked={showLater} onCheckedChange={setShowLater} aria-label="Show the columns this table does not run" />
              Not run here ({laterCount})
            </label>
          )}
          <Button size="sm" variant="outline" onClick={refresh} aria-label="Refresh">
            <RefreshCw />
          </Button>
          {table.template === "companies_v2" && (
            <Button size="sm" variant="outline" onClick={() => onOpenClay("companies")} title="Find Companies from LinkedIn (Clay): companies from Clay's search into this table">
              <Search /> Find companies (Clay)
            </Button>
          )}
          {table.template === "people_v1" && (
            <Button size="sm" variant="outline" onClick={() => onOpenClay("people")} title="Find People from LinkedIn (Clay): people from Clay's search into this table">
              <Search /> Find people (Clay)
            </Button>
          )}
          {takesCsv && (
            <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}>
              <Upload /> Import CSV
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm">
                <Play /> Run
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">
                Rows go back to the worker. Paid answers are reused when their inputs have not changed.
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!selected.size} onClick={() => run({ scope: "rows", rows: [...selected] })}>
                <Play className="size-3.5" /> Run selected rows ({fmt(selected.size)})
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!detail?.statuses.error} onClick={() => run({ scope: "errors" })}>
                <RotateCcw className="size-3.5" /> Retry rows with errors ({fmt(detail?.statuses.error)})
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!detail?.statuses.waiting} onClick={() => run({ scope: "waiting" })}>
                <KeyRound className="size-3.5" /> Run rows waiting on a key ({fmt(detail?.statuses.waiting)})
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!rowCount}
                onClick={() => {
                  const held = detail?.statuses.held ?? 0;
                  const heldNote = held ? ` The ${fmt(held)} held rows are left alone: they start once the client is switched on.` : "";
                  if (window.confirm(`Re-run all ${fmt(rowCount)} rows? Formulas are recomputed; paid answers whose inputs are unchanged are reused.${heldNote}`)) {
                    run({ scope: "all" });
                  }
                }}
              >
                <RefreshCw className="size-3.5" /> Re-run the whole table
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {canDelete && selected.size > 0 && (
            <Button size="sm" variant="outline" className="text-destructive" onClick={removeSelected}>
              <Trash2 /> Delete {fmt(selected.size)}
            </Button>
          )}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-auto rounded-2xl bg-card shadow-ios">
        {!detail || !page ? (
          <div className="flex h-full min-h-[300px] items-center justify-center text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
          </div>
        ) : (
          <>
            <ClayGrid
              columns={columns}
              rows={page.rows}
              counts={detail.counts}
              rowCount={rowCount}
              firstRowNumber={(page.page - 1) * page.size + 1}
              selected={selected}
              onToggleRow={(id, on) =>
                setSelected((s) => {
                  const n = new Set(s);
                  if (on) n.add(id);
                  else n.delete(id);
                  return n;
                })
              }
              onToggleAll={(on) =>
                setSelected((s) => {
                  const n = new Set(s);
                  for (const r of page.rows) {
                    if (on) n.add(r.id);
                    else n.delete(r.id);
                  }
                  return n;
                })
              }
              activeCell={openCell}
              onCellClick={(row, col) => setOpenCell({ row, col })}
              copy={isCopy}
              run={isRun}
              sort={sort}
              onSort={(s) => {
                setSort(s);
                setPageNo(1);
              }}
              filters={filters}
              onFilter={(f) => {
                setFilters((fs) => [...fs.filter((x) => x.col !== f.col), f]);
                setPageNo(1);
              }}
              onRunColumn={(col, only) =>
                run(
                  { scope: "column", column: col.key, only },
                  (n) => `${col.name}: ${fmt(n)} row${n === 1 ? "" : "s"} queued${only ? " (errors only)" : ""}`
                )
              }
              canRun
              loading={loadingRows}
              onEditPrompt={promptTable ? editPrompt : undefined}
            />
            {page.rows.length === 0 && rowCount > 0 && (
              <div className="p-10 text-center text-[13px] text-muted-foreground">No rows match these filters.</div>
            )}
            {rowCount === 0 && (
              <div className="sticky left-0 flex max-w-[calc(100vw-22rem)] flex-col items-center gap-3 p-10 text-center">
                <p className="text-[15px] font-semibold">No rows yet</p>
                <p className="max-w-lg text-[13px] leading-relaxed text-muted-foreground">
                  {table.template ? templateNote(table) : EMPTY_NOTE[table.kind](table.client_tag)}
                </p>
                {takesCsv && (
                  <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}>
                    <Upload /> Import CSV
                  </Button>
                )}
                {table.template && (
                  <Button size="sm" variant="outline" asChild>
                    <Link href={aiArkHref(table.client_tag, table.kind === "people" ? "find-people" : "pull-companies")}>
                      <UserSearch /> Open the AI Ark tab
                    </Link>
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {page && rowCount > 0 && (
        <div className="flex items-center gap-3 text-[12.5px] text-muted-foreground">
          <span>
            {total ? `${fmt((page.page - 1) * page.size + 1)}–${fmt(Math.min(total, page.page * page.size))} of ${fmt(total)}` : "0"} rows
            {total !== rowCount && ` (${fmt(rowCount)} in the table)`}
          </span>
          <Select
            value={String(size)}
            onValueChange={(v) => {
              setSize(Number(v));
              setPageNo(1);
            }}
          >
            <SelectTrigger className="h-8 w-[140px] rounded-full text-[12.5px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {[50, 100, 200].map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n} per page
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="ml-auto flex items-center gap-1">
            <Button size="icon-xs" variant="outline" disabled={pageNo <= 1} onClick={() => setPageNo((p) => p - 1)} aria-label="Previous page">
              <ChevronLeft />
            </Button>
            <span className="px-2 tabular-nums">
              Page {fmt(pageNo)} of {fmt(pages)}
            </span>
            <Button size="icon-xs" variant="outline" disabled={pageNo >= pages} onClick={() => setPageNo((p) => p + 1)} aria-label="Next page">
              <ChevronRight />
            </Button>
          </div>
        </div>
      )}

      <CellPanel
        target={openCell}
        onClose={() => setOpenCell(null)}
        copy={isCopy}
        run={isRun}
        canRun
        onRun={(rowId, column) =>
          run({ scope: "rows", rows: [rowId], column, force: true }, () =>
            column ? `${nameOf(column)} queued for this row` : "Row queued — every step runs again"
          )
        }
        onEditPrompt={
          promptTable
            ? (col) => {
                setOpenCell(null);
                editPrompt(col);
              }
            : undefined
        }
      />
      {detail && (
        <ImportDialog
          open={importOpen}
          onOpenChange={setImportOpen}
          tableId={table.id}
          tableLabel={`${table.client_tag} · ${table.name}`}
          columns={detail.columns}
          onDone={() => {
            onRowsChanged();
            refresh();
          }}
        />
      )}
    </>
  );
}

function WorkerPill({ worker }: { worker: WorkerState | null }) {
  if (!worker) {
    return (
      <span
        title="No enrichment worker has run yet. Start one with: npm run enrich-worker"
        className="flex items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-[12px] font-medium shadow-ios"
      >
        <span className="size-2 rounded-full bg-muted-foreground/50" /> Worker never started
      </span>
    );
  }
  const info = worker.info;
  return (
    <span
      title={
        worker.online
          ? `Last heartbeat ${worker.seconds_ago}s ago · ${info.processed ?? 0} rows done · ${info.calls ?? 0} provider calls since it started`
          : `No heartbeat for ${worker.seconds_ago}s. Start it with: npm run enrich-worker`
      }
      className="flex items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-[12px] font-medium shadow-ios"
    >
      <span className={cn("size-2 rounded-full", worker.online ? "bg-[var(--success)]" : "bg-destructive")} />
      {worker.online ? `Worker running${info.in_flight ? ` · ${info.in_flight} in flight` : ""}` : "Worker offline"}
    </span>
  );
}
