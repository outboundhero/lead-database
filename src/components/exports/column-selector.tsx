"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isNurtureCampaign } from "@/lib/bison/campaigns";
import { autoPickCampaigns, isClientCampaign, leftOutText, type ClientInstalls } from "@/lib/bison/campaign-autopick";
import { sideCoverage } from "@/lib/bison/side-coverage";
import {
  byNewestCampaign, campaignLeadCount, campaignStatus, campaignStatusLabel,
  formatCampaignDate, isArchivedCampaign,
} from "@/lib/bison/campaign-meta";
import { Input } from "@/components/ui/input";
import { SearchSelect } from "@/components/ui/search-select";
import { LEAD_FIELDS } from "@/lib/uploads/constants";
import { useClientRoster } from "@/lib/clients/roster";
import { pushSelection } from "@/lib/exports/push-selection";
import { NO_QUESTION_CHOICE, QuestionVariableRow, type QuestionChoice } from "./question-variable-row";
import { toast } from "sonner";

export interface BisonCampaign {
  id: number | string;
  name?: string;
  instance_url?: string;
  workspace_name?: string;
  // Straight from Bison. Shown beside the name so two campaigns with the same
  // name (a client's March B2B set and its June B2C set) can be told apart.
  status?: string;
  created_at?: string;
  total_leads?: number;
}
export type ExportDestination = "csv" | "bison";

/** What the last read from Bison returned, for the Sync button to report. */
interface CampaignSync {
  fetchedAt: string;
  total: number;
  perInstance: Record<string, number>;
  /** Campaigns present now that were not in the previous list (only after a manual Sync). */
  added: number | null;
}

// Campaign ids can collide across Bison instances — selection keys must
// include the instance the campaign lives on.
function campaignKey(c: BisonCampaign): string {
  return `${c.instance_url ?? ""}#${c.id}`;
}

/** Fields visible in the leads table UI */
const VISIBLE_KEYS = new Set([
  "first_name",
  "last_name",
  "email",
  "email_type",
  "source",
  "title",
  "company",
  "city",
  "state",
  "esp",
  "category",
  "subcategory",
  "validation_status",
]);

/** Fields only visible on export */
const EXPORT_ONLY_KEYS = new Set([
  "domain",
  "address",
  "street",
  "postal_code",
  "company_phone",
  "google_maps_url",
  "person_linkedin",
  "company_linkedin",
  "question",
  "notes",
  "tags",
  "additional_category",
  "category_source",
  "category_confidence",
  "is_bounced",
  "workspace_name",
  "emails_sent",
  "opens",
  "replies",
  "bounces",
  "created_at",
  "updated_at",
]);

const VISIBLE_FIELDS = LEAD_FIELDS.filter((f) => VISIBLE_KEYS.has(f.key));
const EXPORT_ONLY_FIELDS = LEAD_FIELDS.filter((f) => EXPORT_ONLY_KEYS.has(f.key));
const OTHER_FIELDS = LEAD_FIELDS.filter(
  (f) => !VISIBLE_KEYS.has(f.key) && !EXPORT_ONLY_KEYS.has(f.key)
);

const DEFAULT_COLUMNS = [
  "email",
  "first_name",
  "last_name",
  "title",
  "company",
  "city",
  "state",
  "source",
  "esp",
  "email_type",
  "domain",
];

/** What a push sends besides its campaigns and leads (export-button.tsx puts it in the push-batch body). */
export interface PushExtras {
  clientTag: string | null;
  includeAlreadyPushed: boolean;
  /** The question variable to send (migration 139), only with clientTag; null = the default {QUESTION} only. */
  questionVariableId: string | null;
  /** Its copy form ({ACME-OS QUESTION}), for the queued message. */
  questionCopyTag: string | null;
  /**
   * When the server read the campaign list the ticks come from (its sync.fetchedAt), so the push route can tell
   * how old their total_leads and status are (the overflow rule reads them only while fresh).
   */
  campaignsReadAt?: string | null;
}

interface ColumnSelectorProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (
    columns: string[],
    limit: number | null,
    rangeFrom: number | undefined,
    rangeTo: number | undefined,
    destination: ExportDestination,
    campaigns: BisonCampaign[],
    pushExtras: PushExtras,
  ) => void;
  totalCount?: number;
  exportType?: "filtered" | "selected";
  // Client-tag values currently in the Tags filter — when one matches a known
  // client, the campaign list auto-scopes to it and per-tag push stats show.
  tagIncludes?: string[];
  /** The client picked in the top-bar selector. Takes precedence over
   *  tagIncludes for scoping the campaign list — it is an explicit choice. */
  clientTag?: string | null;
  statsFilters?: unknown;
  statsSelectedIds?: string[];
  /** Which leads a push covers, as export-button.tsx sends them: the ticked rows, else the filters. */
  pushBase?: { selectedIds: string[] | null; filters: unknown };
}

export function ColumnSelector({
  open,
  onClose,
  onConfirm,
  totalCount,
  exportType = "filtered",
  tagIncludes = [],
  clientTag = null,
  statsFilters,
  statsSelectedIds,
  pushBase,
}: ColumnSelectorProps) {
  const [selected, setSelected] = useState<Set<string>>(
    new Set(DEFAULT_COLUMNS)
  );
  const [rangeFromStr, setRangeFromStr] = useState("");
  const [rangeToStr, setRangeToStr] = useState("");
  const [destination, setDestination] = useState<ExportDestination>("bison");
  const [campaigns, setCampaigns] = useState<BisonCampaign[]>([]);
  const [campaignSearch, setCampaignSearch] = useState("");
  // Multi-select, keyed by `${instance_url}#${id}` (ids collide across instances)
  const [selectedCampaignKeys, setSelectedCampaignKeys] = useState<Set<string>>(new Set());
  const [campaignsLoading, setCampaignsLoading] = useState(false);
  const [campaignsError, setCampaignsError] = useState<string | null>(null);
  const [campaignsPartial, setCampaignsPartial] = useState<string[]>([]);
  // One fetch per dialog open — never auto-retry on error/empty (manual Retry instead)
  const [campaignsAttempted, setCampaignsAttempted] = useState(false);
  // Result of the last read from Bison, shown under the Sync button.
  const [campaignSync, setCampaignSync] = useState<CampaignSync | null>(null);
  // The last list loaded and the scope it was loaded for, so a Sync can say
  // what is new. A ref, because loadCampaigns is memoised with no dependencies.
  // overflowLimit: the overflow rule's limit the scoped read answered for that
  // client (null while enrich_settings.campaign_overflow is off for it), for
  // the pre-selection (campaign-autopick.ts).
  const lastLoadRef = useRef<{ term: string; list: BisonCampaign[]; at: number; overflowLimit: number | null }>({
    term: "", list: [], at: 0, overflowLimit: null,
  });
  // Archived campaigns cannot send, so they are hidden unless asked for.
  const [showArchived, setShowArchived] = useState(false);
  // Campaign-picker upgrades (client req #7)
  const [tagScope, setTagScope] = useState(""); // client-tag prefix filter ("" = all)
  const [presets, setPresets] = useState<{ id: string; name: string; campaign_keys: string[] }[]>([]);
  const [presetName, setPresetName] = useState("");
  // The client scope's options and each client's saved installs (for the campaign
  // pre-selection), from the shared, cached client list (src/lib/clients/roster.ts):
  // there at once when cached, refreshed in the background on each open. Installs
  // are null until the list has been read; a list that could not be read gives no
  // installs, and the pre-selection then requires one Bison group.
  const roster = useClientRoster();
  const rosterClients = roster.clients;
  const rosterFailed = rosterClients === null && roster.error !== null && !roster.loading;
  const refreshClients = roster.refresh;
  const clientTagOptions = useMemo(
    () => [...new Set((rosterClients ?? []).map((t) => t.tag))].sort(),
    [rosterClients],
  );
  const clientInstalls = useMemo<Map<string, ClientInstalls> | null>(() => {
    if (rosterClients) {
      return new Map(rosterClients.map((t) => [t.tag, { b2b_instance: t.b2b_instance ?? null, b2c_instance: t.b2c_instance ?? null }]));
    }
    return rosterFailed ? new Map() : null;
  }, [rosterClients, rosterFailed]);
  // The pre-selection runs once per opening, on a list loaded after the opening.
  const autoPickDoneRef = useRef(false);
  const openedAtRef = useRef(0);
  const [autoPickNote, setAutoPickNote] = useState<{ picked: boolean; text: string } | null>(null);
  // The Tags-filter value that matches a known client — drives auto-scoping,
  // per-tag push stats, and rides on the queued push for dedupe/eligibility.
  const scopeTouchedRef = useRef(false);
  const detectedTag = useMemo(() => {
    const known = new Map(clientTagOptions.map((t) => [t.toLowerCase(), t]));
    // The top-bar Client selector wins: it is a deliberate choice, whereas
    // tagIncludes is whatever happens to be in the Tags filter. Fall back to
    // the raw value if the roster has not loaded yet, so scoping still works.
    if (clientTag && clientTag.trim()) {
      return known.get(clientTag.trim().toLowerCase()) ?? clientTag.trim();
    }
    for (const t of tagIncludes) {
      const hit = known.get(String(t).trim().toLowerCase());
      if (hit) return hit;
    }
    return null;
  }, [clientTag, tagIncludes, clientTagOptions]);
  const [includeAlreadyPushed, setIncludeAlreadyPushed] = useState(false);
  const [pushStats, setPushStats] = useState<{
    matching: number; alreadyPushed: number; notPushed: number;
    everPushed?: number; everBatches?: number; lastPushCompletedAt?: string | null;
  } | null>(null);
  const [forecast, setForecast] = useState<{
    matching: number; alreadyInCampaigns: number; netNew: number;
    coverage: { known: string[]; unknown: string[]; complete: boolean };
  } | null>(null);
  const [forecastLoading, setForecastLoading] = useState(false);
  // The question variable this push sends (migration 139), as the Question
  // variable row decided it for the detected client (question-variable-row.tsx).
  const [questionChoice, setQuestionChoice] = useState<QuestionChoice>(NO_QUESTION_CHOICE);
  const detectedClientType = useMemo(
    () => (detectedTag ? (rosterClients ?? []).find((t) => t.tag === detectedTag)?.client_type ?? null : null),
    [rosterClients, detectedTag],
  );
  // The leads this push covers, exactly as export-button.tsx will send them
  // (minus campaigns, force and the question variable): what the question
  // row counts and writes for.
  const pushSelectionJson = useMemo(() => {
    const from = rangeFromStr ? parseInt(rangeFromStr, 10) : undefined;
    const to = rangeToStr ? parseInt(rangeToStr, 10) : undefined;
    return JSON.stringify(pushSelection({
      selectedIds: pushBase ? pushBase.selectedIds : statsSelectedIds ?? null,
      filters: pushBase ? pushBase.filters : statsFilters,
      clientTag: detectedTag,
      includeAlreadyPushed,
      rangeFrom: from,
      rangeTo: to,
    }));
  }, [pushBase, statsSelectedIds, statsFilters, detectedTag, includeAlreadyPushed, rangeFromStr, rangeToStr]);

  // force = true asks the server to bypass its cache (?fresh=1) and re-read the
  // Bison installs live. That is what the "Sync" button does: a campaign created
  // in Bison seconds ago is otherwise only picked up when the cache lapses.
  const loadCampaigns = useCallback((force = false, scope?: string) => {
    setCampaignsAttempted(true);
    setCampaignsLoading(true);
    setCampaignsError(null);
    setCampaignsPartial([]);
    // A client scope is sent to the server so each Bison install is queried by
    // NAME rather than enumerated. Bison caps pages at 15 rows and ignores
    // per_page, so enumerating a large install runs out of the per-instance
    // time budget and silently drops it from the picker — facilityreach's
    // CCGCT campaigns lived on page 17+ and never appeared. A scoped search
    // returns every match in one page.
    const term = (scope ?? "").trim();
    const url = term
      ? `/api/bison/campaigns?search=${encodeURIComponent(term)}${force ? "&fresh=1" : ""}`
      : force ? "/api/bison/campaigns?fresh=1" : "/api/bison/campaigns";
    fetch(url)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        const next: BisonCampaign[] = Array.isArray(d.campaigns) ? d.campaigns : [];
        // A manual Sync reports what it found that the previous list lacked —
        // the reason an operator presses it is a campaign just created in Bison.
        // Only comparable against a previous load of the SAME scope: a scoped
        // (one client) list and the full list differ by thousands.
        const prev = lastLoadRef.current;
        const before = new Set(prev.list.map(campaignKey));
        const added = force && prev.term === term && prev.list.length > 0
          ? next.filter((c) => !before.has(campaignKey(c))).length
          : null;
        const overflowLimit = typeof d.overflow_limit === "number" && Number.isSafeInteger(d.overflow_limit) && d.overflow_limit > 0
          ? d.overflow_limit : null;
        lastLoadRef.current = { term, list: next, at: Date.now(), overflowLimit };
        setCampaigns(next);
        const s = d.sync;
        setCampaignSync(
          s && typeof s === "object"
            ? { fetchedAt: String(s.fetchedAt ?? ""), total: Number(s.total ?? next.length), perInstance: s.perInstance ?? {}, added }
            : null
        );
        // Surface per-instance failures/truncation instead of quietly showing
        // an incomplete list.
        setCampaignsPartial(Array.isArray(d.errors) ? d.errors : []);
      })
      .catch((e) => setCampaignsError(e instanceof Error ? e.message : String(e)))
      .finally(() => setCampaignsLoading(false));
    // Best-effort side load: the picker works without it.
    fetch("/api/bison/campaign-presets")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setPresets(d.presets ?? []))
      .catch(() => {});
  }, []);

  // The component stays mounted across open/close (parent only toggles the
  // `open` prop), so reset per-export state on each open: a previous Bison
  // destination / campaign / range must not carry into the next export.
  // Column selection intentionally persists (same columns across chunked exports).
  useEffect(() => {
    if (!open) return;
    refreshClients(); // the client list: refreshed in the background when over a minute old
    setDestination("bison");
    setSelectedCampaignKeys(new Set());
    setRangeFromStr("");
    setRangeToStr("");
    setCampaignSearch("");
    setCampaignsError(null);
    setCampaignsAttempted(false);
    setShowArchived(false);
    setTagScope("");
    setPresetName("");
    scopeTouchedRef.current = false;
    autoPickDoneRef.current = false;
    openedAtRef.current = Date.now();
    setAutoPickNote(null);
    setIncludeAlreadyPushed(false);
    setPushStats(null);
  }, [open, refreshClients]);

  // Typing in the campaign box queries every Bison install by name rather than
  // filtering the cached list. The cache can be incomplete for a big install
  // (Bison pages 15 at a time), so client-side filtering alone can hide real
  // matches; a server search always sees all of them.
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!open || destination !== "bison" || !campaignsAttempted) return;
    const term = campaignSearch.trim();
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => {
      // Cleared -> fall back to the client scope (or the full list).
      loadCampaigns(false, term.length >= 2 ? term : tagScope);
    }, 400);
    return () => { if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignSearch, open, destination]);

  // Auto-scope the campaign list to the selected client (until the user picks
  // a different scope themselves).
  useEffect(() => {
    if (open && detectedTag && !scopeTouchedRef.current) {
      setTagScope(detectedTag);
      // Re-query by name so every install is covered — enumeration can drop one.
      loadCampaigns(false, detectedTag);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, detectedTag]);

  // Pre-select the client's campaigns (client request 2026-11-18: "have them
  // already selected so I just press the push button"). Once per opening, on
  // the client's own list loaded after the popup opened (the component stays
  // mounted, so an older list may still be in state), and only while nothing
  // is ticked. Every campaign that takes a lead, or none when two would take
  // the same leads, with the reason shown; the campaigns left unticked are
  // named with why: see campaign-autopick.ts.
  useEffect(() => {
    if (!open || destination !== "bison" || !detectedTag || autoPickDoneRef.current) return;
    if (campaignsLoading || campaignsError || clientInstalls === null || tagScope !== detectedTag) return;
    const load = lastLoadRef.current;
    if (load.term !== detectedTag || load.at < openedAtRef.current) return;
    autoPickDoneRef.current = true;
    if (selectedCampaignKeys.size > 0) return;
    const { picked, blocked, left } = autoPickCampaigns(load.list, detectedTag, clientInstalls.get(detectedTag),
      load.overflowLimit !== null ? { limit: load.overflowLimit } : null);
    if (picked.length > 0) {
      setSelectedCampaignKeys(new Set(picked.map(campaignKey)));
      const installs = new Set(picked.map((c) => c.instance_url)).size;
      setAutoPickNote({
        picked: true,
        text: `Pre-selected ${detectedTag}'s ${picked.length} campaign${picked.length === 1 ? "" : "s"}` +
          `${installs > 1 ? ` on ${installs} installs` : ""}. Untick any you don't want.` +
          (left.length > 0 ? ` Left out: ${leftOutText(left)}.` : ""),
      });
    } else {
      setAutoPickNote({ picked: false, text: `Not pre-selected: ${blocked}.` });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, destination, detectedTag, campaigns, campaignsLoading, campaignsError, clientInstalls, tagScope]);

  // Per-tag "already exported" stats for the confirm summary.
  useEffect(() => {
    if (!open || destination !== "bison" || !detectedTag || (!statsFilters && !statsSelectedIds)) return;
    setPushStats(null);
    fetch("/api/bison/push-stats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientTag: detectedTag, filters: statsFilters, selectedIds: statsSelectedIds }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setPushStats(d))
      .catch(() => {});
    // Primitives, not the objects themselves: the guard above bails when neither
    // input is present, and without these in the deps a late-arriving selection
    // never triggered a retry — the panel just sat on "Checking…". The objects
    // are deliberately NOT dependencies; the parent rebuilds them every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, destination, detectedTag, !!statsFilters, statsSelectedIds?.length ?? 0]);

  // NET NEW: how many of these leads are not already in the CHOSEN campaigns.
  // Re-runs when the campaign selection changes, because the answer depends on
  // which campaigns you picked, not just on the client.
  //
  // Costs nothing extra: the count over the client's eligible set is 4.4s on its
  // own and 4.3s with the membership check folded in — the planner does both in
  // one pass. Deliberately not awaited anywhere, so the dialog stays usable.
  const selectedCampaignList = useMemo(
    () => campaigns.filter((c) => selectedCampaignKeys.has(campaignKey(c)))
      .map((c) => ({ id: c.id, instance_url: c.instance_url })),
    [campaigns, selectedCampaignKeys]
  );
  // The campaigns the push will reach (archived ones are left out at confirm),
  // for the question row's copy check.
  const questionCampaigns = useMemo(
    () => campaigns.filter((c) => selectedCampaignKeys.has(campaignKey(c)) && !isArchivedCampaign(c))
      .map((c) => ({ id: c.id, name: c.name, instance_url: c.instance_url })),
    [campaigns, selectedCampaignKeys]
  );
  // Will this push reach both of the client's installs? The worker skips the
  // leads of a side with no ticked campaign (scripts/lib/push-side.mjs), so say
  // so here (src/lib/bison/side-coverage.ts). Only on the client's own full
  // list: a free-text search or another client's scope shows part of it, and
  // an incomplete read could hide a live campaign.
  const sideWarnings = useMemo(() => {
    if (destination !== "bison" || !detectedTag || !clientInstalls || campaignsLoading || campaignsError) return [];
    if (campaignsPartial.length > 0 || tagScope !== detectedTag || campaignSearch.trim().length >= 2) return [];
    const ticked = campaigns.filter((c) => selectedCampaignKeys.has(campaignKey(c)));
    return sideCoverage(campaigns, detectedTag, clientInstalls.get(detectedTag), ticked).warnings;
  }, [destination, detectedTag, clientInstalls, campaignsLoading, campaignsError, campaignsPartial, tagScope, campaignSearch, campaigns, selectedCampaignKeys]);
  // The choice counts only for the client it was made for, and only on a push.
  const questionFor = destination === "bison" && detectedTag !== null && questionChoice.tag === detectedTag;
  const questionSend = questionFor && questionChoice.send && questionChoice.variableId !== null;
  const questionBlocked = questionFor ? questionChoice.blocked : null;
  useEffect(() => {
    if (!open || destination !== "bison" || selectedCampaignList.length === 0 || (!statsFilters && !statsSelectedIds)) {
      setForecast(null);
      return;
    }
    setForecastLoading(true);
    const ctl = new AbortController();
    fetch("/api/bison/push-forecast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientTag: detectedTag ?? null,
        campaigns: selectedCampaignList,
        filters: statsFilters,
        selectedIds: statsSelectedIds,
      }),
      signal: ctl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && !d.error && setForecast(d))
      .catch(() => {})
      .finally(() => setForecastLoading(false));
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, destination, detectedTag, selectedCampaignList]);

  // Load live Bison campaigns when the Bison destination is chosen — refetched
  // each dialog open (the server route has a 30s cache) so new campaigns appear.
  useEffect(() => {
    if (!open || destination !== "bison" || campaignsAttempted || campaignsLoading) return;
    loadCampaigns();
  }, [open, destination, campaignsAttempted, campaignsLoading, loadCampaigns]);

  function toggleCampaign(key: string) {
    setSelectedCampaignKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function selectAll() {
    setSelected(new Set(LEAD_FIELDS.map((f) => f.key)));
  }

  function deselectAll() {
    setSelected(new Set());
  }

  function FieldGroup({ title, fields }: { title: string; fields: typeof LEAD_FIELDS }) {
    if (fields.length === 0) return null;
    return (
      <div>
        <p className="text-[10px] font-semibold uppercase text-muted-foreground mb-1 px-1">
          {title}
        </p>
        <div className="grid grid-cols-2 gap-1">
          {fields.map((field) => (
            <label
              key={field.key}
              className="flex items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted/50 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={selected.has(field.key)}
                onChange={() => toggle(field.key)}
                className="rounded"
              />
              {field.label}
            </label>
          ))}
        </div>
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Select Export Columns</DialogTitle>
        </DialogHeader>
        <p className="text-xs text-muted-foreground -mt-1">
          {exportType === "selected"
            ? `Exporting ${totalCount?.toLocaleString() ?? 0} selected leads`
            : `Exporting all ${totalCount?.toLocaleString() ?? 0} filtered leads`}
        </p>

        {/* Destination — download a CSV or push straight into a Bison campaign */}
        <div className="mb-1">
          <div className="inline-flex w-full rounded-lg bg-muted p-0.5">
            {(["csv", "bison"] as const).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDestination(d)}
                className={`flex-1 rounded-md px-3 py-1.5 text-xs font-medium transition-all ${
                  destination === d ? "bg-background shadow-sm" : "text-muted-foreground"
                }`}
              >
                {d === "csv" ? "Download CSV" : "Push to Bison campaign"}
              </button>
            ))}
          </div>
        </div>

        {destination === "bison" && (
          <div className="mb-2">
            <div className="mb-1 flex items-center gap-2">
              <label className="text-xs text-muted-foreground">
                Bison campaigns{selectedCampaignKeys.size > 0 ? ` (${selectedCampaignKeys.size} selected)` : ""}
              </label>
              <button
                type="button"
                onClick={() => loadCampaigns(true, tagScope)}
                disabled={campaignsLoading}
                className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
                title="Re-read the campaign list from Bison now, instead of waiting for the cached copy to lapse. Use this after creating a campaign."
              >
                <RefreshCw className={`size-3 ${campaignsLoading ? "animate-spin" : ""}`} />
                {campaignsLoading ? "Syncing…" : "Sync campaigns"}
              </button>
            </div>
            {campaignSync && !campaignsLoading && (
              <p className="mb-1 text-[10px] text-muted-foreground" title={Object.entries(campaignSync.perInstance).map(([i, n]) => `${i}: ${n}`).join("\n")}>
                Read from Bison {campaignSync.fetchedAt ? new Date(campaignSync.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "just now"}
                {" · "}{campaignSync.total.toLocaleString()} campaign{campaignSync.total === 1 ? "" : "s"} across {Object.keys(campaignSync.perInstance).length} install{Object.keys(campaignSync.perInstance).length === 1 ? "" : "s"}
                {campaignSync.added != null && (
                  <span className={campaignSync.added > 0 ? " font-medium text-foreground" : ""}>
                    {" · "}{campaignSync.added > 0 ? `${campaignSync.added} new since last sync` : "nothing new"}
                  </span>
                )}
              </p>
            )}
            {campaignsLoading ? (
              <p className="text-xs text-muted-foreground">Loading campaigns…</p>
            ) : campaignsError ? (
              <div className="flex items-center gap-2">
                <p className="flex-1 text-xs text-destructive">Couldn&apos;t load campaigns: {campaignsError}</p>
                <Button variant="outline" size="sm" className="h-7 text-xs shrink-0" onClick={() => loadCampaigns(true, tagScope)}>
                  Retry
                </Button>
              </div>
            ) : campaigns.length === 0 ? (
              <p className="text-xs text-muted-foreground">No campaigns found.</p>
            ) : (() => {
              const q = campaignSearch.trim().toLowerCase();
              // Nurture campaigns are ALWAYS excluded (client rule 2026-08-20:
              // the database only ever sends to main campaigns). This used to be
              // a default that a checkbox could switch off. Client-tag scope
              // matches the "TAG:" naming convention; search runs on what remains.
              const nurtureHidden = campaigns.filter((c) => isNurtureCampaign(c.name)).length;
              const inScope = campaigns.filter((c) => {
                const name = (c.name ?? "").toLowerCase();
                if (isNurtureCampaign(c.name)) return false;
                // "TAG: …" exactly. A bare prefix also listed other clients'
                // campaigns: JPC showed JPCA's, JPC&A's and five more, SI showed
                // SINY's, and "All" would have ticked them.
                if (tagScope && !isClientCampaign(c.name, tagScope)) return false;
                if (!q) return true;
                return (
                  name.includes(q) ||
                  (c.workspace_name ?? "").toLowerCase().includes(q) ||
                  (c.instance_url ?? "").toLowerCase().includes(q)
                );
              });
              // Archived campaigns cannot send. Hidden unless asked for, so the
              // list is the campaigns a push could actually reach.
              const archivedHidden = showArchived ? 0 : inScope.filter(isArchivedCampaign).length;
              const filtered = (showArchived ? inScope : inScope.filter((c) => !isArchivedCampaign(c)))
                .slice()
                .sort(byNewestCampaign);
              const filteredKeys = filtered.map(campaignKey);
              return (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Input
                    placeholder={`Search ${campaigns.length} campaigns…`}
                    value={campaignSearch}
                    onChange={(e) => setCampaignSearch(e.target.value)}
                    className="h-8 flex-1 text-xs"
                  />
                  <SearchSelect
                    value={tagScope}
                    onChange={(v) => { scopeTouchedRef.current = true; setTagScope(v); loadCampaigns(false, v); }}
                    noneOption={{ value: "", label: "All clients" }}
                    options={(clientTagOptions.includes(tagScope) || !tagScope
                      ? clientTagOptions
                      : [tagScope, ...clientTagOptions]
                    ).map((t) => ({ value: t, label: t }))}
                    searchPlaceholder={`Search ${clientTagOptions.length} client tags`}
                    emptyText="No client tag matches"
                    size="sm"
                    ariaLabel="Client tag"
                    title="Only show campaigns named for this client tag. Pre-set from the client you selected: change it to All clients, or pick another, at any time."
                    className="h-8 max-w-[130px] rounded-md border-border bg-transparent px-2 text-xs"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <Button
                    variant="outline" size="sm" className="h-6 px-2 text-[11px]"
                    onClick={() => setSelectedCampaignKeys((prev) => new Set([...prev, ...filteredKeys]))}
                  >
                    All ({filtered.length})
                  </Button>
                  <Button
                    variant="outline" size="sm" className="h-6 px-2 text-[11px]"
                    onClick={() => setSelectedCampaignKeys(new Set())}
                  >
                    None
                  </Button>
                  {nurtureHidden > 0 && (
                    <span className="text-muted-foreground" title="Leads are only ever pushed to main campaigns. Nurture campaigns are populated from replies inside Bison.">
                      {nurtureHidden} nurture campaign{nurtureHidden === 1 ? "" : "s"} not shown
                    </span>
                  )}
                  {(archivedHidden > 0 || showArchived) && (
                    <button
                      type="button"
                      onClick={() => setShowArchived((v) => !v)}
                      className="text-muted-foreground hover:underline"
                      title="Archived campaigns cannot send, so they are hidden by default."
                    >
                      {showArchived
                        ? "Hide archived"
                        : `${archivedHidden} archived not shown`}
                    </button>
                  )}
                </div>
                {autoPickNote && (autoPickNote.picked ? selectedCampaignKeys.size > 0 : selectedCampaignKeys.size === 0) && (
                  <p className={`text-[11px] ${autoPickNote.picked ? "text-muted-foreground" : "text-amber-600"}`}>
                    {autoPickNote.text}
                  </p>
                )}
                {sideWarnings.length > 0 && (
                  <div className="rounded-md bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-700">
                    {sideWarnings.map((w) => <p key={w}>{w}</p>)}
                  </div>
                )}
                {(presets.length > 0 || selectedCampaignKeys.size > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {presets.map((p) => (
                      <span key={p.id} className="inline-flex items-center overflow-hidden rounded-full bg-muted text-[11px]">
                        <button
                          type="button"
                          className="px-2 py-0.5 hover:bg-accent"
                          title={`Select this preset's ${p.campaign_keys.length} campaigns`}
                          onClick={() => setSelectedCampaignKeys(new Set(p.campaign_keys))}
                        >
                          {p.name} ({p.campaign_keys.length})
                        </button>
                        <button
                          type="button"
                          className="px-1 py-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          title="Delete preset"
                          onClick={async () => {
                            await fetch("/api/bison/campaign-presets", {
                              method: "DELETE",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ id: p.id }),
                            });
                            setPresets((prev) => prev.filter((x) => x.id !== p.id));
                          }}
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                    {selectedCampaignKeys.size > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Input
                          placeholder="Save selection as…"
                          value={presetName}
                          onChange={(e) => setPresetName(e.target.value)}
                          className="h-6 w-32 text-[11px]"
                        />
                        <Button
                          variant="outline" size="sm" className="h-6 px-2 text-[11px]"
                          disabled={!presetName.trim()}
                          onClick={async () => {
                            const res = await fetch("/api/bison/campaign-presets", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ name: presetName.trim(), campaignKeys: [...selectedCampaignKeys] }),
                            });
                            const d = await res.json().catch(() => ({}));
                            if (!res.ok) { toast.error(d.error ?? "Failed to save preset"); return; }
                            setPresets((prev) => [...prev.filter((x) => x.name !== d.preset.name), d.preset].sort((a, b) => a.name.localeCompare(b.name)));
                            setPresetName("");
                            toast.success(`Preset "${d.preset.name}" saved`);
                          }}
                        >
                          Save
                        </Button>
                      </span>
                    )}
                  </div>
                )}
                <div className="max-h-[40vh] space-y-2 overflow-y-auto rounded-md border p-2">
                {filtered.length === 0 ? (
                  // Say WHICH filter emptied the list. Scoping to a client hides
                  // every campaign whose name does not start with that tag, and
                  // blaming the (often empty) search box for that is misleading.
                  tagScope ? (
                    <p className="px-1 py-2 text-xs text-muted-foreground">
                      No campaigns named for <span className="font-medium text-foreground">{tagScope}</span>
                      {campaignSearch ? <> matching “{campaignSearch}”</> : null}.{" "}
                      <button
                        type="button"
                        onClick={() => { scopeTouchedRef.current = true; setTagScope(""); }}
                        className="font-medium text-primary hover:underline"
                      >
                        Show all clients
                      </button>
                    </p>
                  ) : (
                    <p className="px-1 py-2 text-xs text-muted-foreground">
                      {campaignSearch ? <>No campaigns match “{campaignSearch}”.</> : <>No campaigns found.</>}
                    </p>
                  )
                ) : Array.from(
                  filtered.reduce<Map<string, BisonCampaign[]>>((groups, c) => {
                    const group = c.workspace_name || c.instance_url || "Unknown workspace";
                    const list = groups.get(group);
                    if (list) list.push(c);
                    else groups.set(group, [c]);
                    return groups;
                  }, new Map())
                ).map(([workspace, group]) => (
                  <div key={workspace}>
                    <p className="text-[10px] font-semibold uppercase text-muted-foreground mb-1 px-1">
                      {workspace}
                    </p>
                    <div className="grid grid-cols-1 gap-1">
                      {group.map((c) => {
                        const key = campaignKey(c);
                        const status = campaignStatus(c);
                        const live = status === "active" || status === "launching";
                        const date = formatCampaignDate(c);
                        const leads = campaignLeadCount(c);
                        return (
                          <label
                            key={key}
                            className={`flex items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted/50 cursor-pointer ${live ? "" : "text-muted-foreground"}`}
                          >
                            <input
                              type="checkbox"
                              checked={selectedCampaignKeys.has(key)}
                              onChange={() => toggleCampaign(key)}
                              className="rounded"
                            />
                            <span className="min-w-0 flex-1 truncate">{c.name ?? `Campaign ${c.id}`}</span>
                            {/* Status, date and size — the three things that tell
                                two same-named campaigns apart. */}
                            <span className="flex shrink-0 items-center gap-2 text-[10px] tabular-nums">
                              {status !== "unknown" && (
                                <span
                                  className={`rounded-full px-1.5 py-px font-medium ${
                                    live
                                      ? "bg-emerald-500/15 text-emerald-700"
                                      : status === "draft"
                                      ? "bg-sky-500/15 text-sky-700"
                                      : status === "paused"
                                      ? "bg-amber-500/15 text-amber-700"
                                      : "bg-muted text-muted-foreground"
                                  }`}
                                >
                                  {campaignStatusLabel(c)}
                                </span>
                              )}
                              {date && <span title="Created in Bison">{date}</span>}
                              {leads != null && <span title="Leads in this campaign now">{leads.toLocaleString()} leads</span>}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
                </div>
              </div>
              );
            })()}
            {campaignsPartial.length > 0 && (
              <div className="mb-2 rounded-lg bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-700">
                Some Bison installs returned an incomplete list, so campaigns may be missing:{" "}
                {campaignsPartial.join("; ")}. Try Sync, or pick a client to query each install directly.
              </div>
            )}
            {detectedTag && (
              <div className="mt-2 rounded-lg bg-muted/50 p-2">
                {pushStats ? (
                  <p className="text-[11px]">
                    <span className="font-medium tabular-nums">{pushStats.alreadyPushed.toLocaleString()}</span> of{" "}
                    <span className="font-medium tabular-nums">{pushStats.matching.toLocaleString()}</span> selected leads
                    were already pushed to Bison for <span className="font-medium">{detectedTag}</span>
                    {" · "}
                    <span className="tabular-nums">{pushStats.notPushed.toLocaleString()}</span> not yet pushed.
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">Checking what&apos;s already been pushed for {detectedTag}…</p>
                )}
                {/* LIFETIME history. The line above only counts leads inside the
                    CURRENT selection, so it reads as "nothing has ever been
                    pushed" whenever today's filter does not overlap last week's
                    — which is how CCHS looked untouched despite 59,332 sent. */}
                {pushStats && (pushStats.everPushed ?? 0) > 0 && (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    All time for {detectedTag}:{" "}
                    <span className="font-medium tabular-nums text-foreground">
                      {(pushStats.everPushed ?? 0).toLocaleString()}
                    </span>{" "}
                    lead{pushStats.everPushed === 1 ? "" : "s"} pushed across {pushStats.everBatches} export
                    {pushStats.everBatches === 1 ? "" : "s"}
                    {pushStats.lastPushCompletedAt && (
                      <> · last {new Date(pushStats.lastPushCompletedAt).toLocaleDateString()}</>
                    )}
                  </p>
                )}
                {pushStats && (pushStats.everPushed ?? 0) === 0 && (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    All time for {detectedTag}: nothing has ever been pushed.
                  </p>
                )}
                {/* NET NEW. The line above is our own push history, which cannot
                    see a lead that reached a campaign any other way — a Clay
                    import, a manual upload, an older tool. This reads Bison's
                    own campaign membership, so it is what will actually land. */}
                {forecast && (
                  <p className="mt-1 border-t pt-1 text-[11px]">
                    <span className="font-semibold tabular-nums text-foreground">{forecast.netNew.toLocaleString()}</span>
                    {" net new to these campaigns · "}
                    <span className="tabular-nums">{forecast.alreadyInCampaigns.toLocaleString()}</span>
                    {" already in them"}
                    {!forecast.coverage.complete && (
                      <span className="text-muted-foreground">
                        {" "}(membership unknown for {forecast.coverage.unknown.join(", ")} — those may add fewer)
                      </span>
                    )}
                  </p>
                )}
                {forecastLoading && !forecast && (
                  <p className="mt-1 text-[11px] text-muted-foreground">Working out how many are net new…</p>
                )}
                <label className="mt-1 flex items-center gap-2 text-[11px]">
                  <input
                    type="checkbox"
                    checked={includeAlreadyPushed}
                    onChange={(e) => setIncludeAlreadyPushed(e.target.checked)}
                    className="rounded"
                  />
                  Also send the already-pushed leads (off = only leads never pushed for {detectedTag})
                </label>
                {/* Question variable (migration 139): every client, expanded for OS clients. */}
                <QuestionVariableRow
                  key={detectedTag}
                  tag={detectedTag}
                  clientType={detectedClientType}
                  selectionJson={pushSelectionJson}
                  campaigns={questionCampaigns}
                  onChange={setQuestionChoice}
                />
              </div>
            )}
            <p className="text-[10px] text-muted-foreground mt-1">
              Each lead goes to the ticked campaign for its side (business email to B2B, personal to B2C) and its mail provider. Leads are created in Bison, then attached — queued in the background, progress on the Exports page.
            </p>
          </div>
        )}
        {destination === "csv" && (
          <div className="flex gap-2 mb-2">
            <Button variant="outline" size="sm" className="text-xs" onClick={selectAll}>
              Select All
            </Button>
            <Button variant="outline" size="sm" className="text-xs" onClick={deselectAll}>
              Deselect All
            </Button>
          </div>
        )}
        <div className="mb-3">
          <label className="text-xs text-muted-foreground mb-1 block">
            Lead range to export
            {totalCount ? ` (${totalCount.toLocaleString()} available)` : ""}
          </label>
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={1}
              placeholder="From (e.g. 1)"
              value={rangeFromStr}
              onChange={(e) => setRangeFromStr(e.target.value)}
              className="h-8 text-xs w-32"
            />
            <span className="text-xs text-muted-foreground">to</span>
            <Input
              type="number"
              min={1}
              placeholder={`To (e.g. ${totalCount?.toLocaleString() ?? "20000"})`}
              value={rangeToStr}
              onChange={(e) => setRangeToStr(e.target.value)}
              className="h-8 text-xs w-32"
            />
          </div>
          <p className="text-[10px] text-muted-foreground mt-1">
            Leave blank to export all. Example: 1–20000, then 20001–40000.
          </p>
        </div>
        {destination === "csv" && (
          <div className="space-y-3 max-h-[50vh] overflow-y-auto">
            <FieldGroup title="Visible Fields" fields={VISIBLE_FIELDS} />
            <FieldGroup title="Additional Fields (export only)" fields={EXPORT_ONLY_FIELDS} />
            {OTHER_FIELDS.length > 0 && (
              <FieldGroup title="Other" fields={OTHER_FIELDS} />
            )}
          </div>
        )}
        {questionBlocked ? (
          <p className="text-xs text-destructive">{questionBlocked}.</p>
        ) : questionSend && questionChoice.copyTag ? (
          <p className="text-xs text-muted-foreground">
            Sends {questionChoice.copyTag} with each lead. Leads without {questionChoice.copyTag} are skipped.
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => {
              if (destination === "bison" && questionBlocked) {
                toast.error(questionBlocked);
                return;
              }
              const from = rangeFromStr ? parseInt(rangeFromStr, 10) : undefined;
              const to = rangeToStr ? parseInt(rangeToStr, 10) : undefined;
              const limit = from && to ? to - from + 1 : to ? to : null;
              // Archived campaigns cannot send and are hidden from the list, but
              // a preset saved before a campaign was archived still names it.
              // Never push to one: drop it here and say so.
              const picked = destination === "bison"
                ? campaigns.filter((c) => selectedCampaignKeys.has(campaignKey(c)))
                : [];
              const chosenCampaigns = picked.filter((c) => !isArchivedCampaign(c));
              const archivedPicked = picked.length - chosenCampaigns.length;
              if (destination === "bison" && chosenCampaigns.length === 0) {
                toast.error(archivedPicked > 0
                  ? `The selected campaign${archivedPicked === 1 ? " is" : "s are"} archived in Bison and cannot send — pick a live one`
                  : "Pick at least one Bison campaign first");
                return;
              }
              if (archivedPicked > 0) {
                toast.info(`${archivedPicked} archived campaign${archivedPicked === 1 ? "" : "s"} left out of this push (archived campaigns cannot send)`);
              }
              onConfirm(Array.from(selected), limit && limit > 0 ? limit : null, from, to, destination, chosenCampaigns, {
                clientTag: detectedTag,
                includeAlreadyPushed,
                questionVariableId: questionSend ? questionChoice.variableId : null,
                questionCopyTag: questionSend ? questionChoice.copyTag : null,
                campaignsReadAt: campaignSync?.fetchedAt || null,
              });
            }}
            disabled={destination === "csv" ? selected.size === 0 : selectedCampaignKeys.size === 0 || questionBlocked !== null}
            title={questionSend && questionChoice.copyTag ? `Leads without ${questionChoice.copyTag} are skipped` : undefined}
          >
            {destination === "csv"
              ? `Export (${selected.size} columns)`
              : `Push to ${selectedCampaignKeys.size} campaign${selectedCampaignKeys.size === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
