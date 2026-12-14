"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw, Search, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { useHasPermission } from "@/lib/context/role-context";
import { ClientTargetingDialog } from "@/components/clients/client-targeting-dialog";
import { RulesSyncProvider, RulesSyncButton, RulesSyncPanel } from "@/components/clients/rules-sync-panel";
import { ChurnLine, GroupsTabMark, ReceiveCell } from "@/components/clients/receive-cells";
import { ReceiveNotice } from "@/components/clients/receive-notice";
import type { ClientRow } from "@/app/api/clients/route";
import { RunNowButton } from "@/components/client-runs/run-now";
import { RunStatusBadge } from "@/components/client-runs/run-parts";
import type { ClientRunSummary, RunsAnswer } from "@/lib/client-runs/types";
// Every client dropdown shows a cached copy of the client list: each change made here refreshes it at once.
import { refreshRoster } from "@/lib/clients/roster";

/** What a sync's answer says about the Groups tab's churn cells (scripts/lib/bison-groups.mjs churnReport). */
type GroupsTabAnswer = {
  read: boolean;
  unreadable: Array<{ tag: string; cell: string | null }>;
  duplicates: string[];
} | null | undefined;

/** Toasts for a sync's Groups tab answer: cells that block a client, tags listed twice, and what was not recorded. */
function groupsTabToasts(groupsTab: GroupsTabAnswer, warnings: string[] | undefined) {
  for (const w of warnings ?? []) toast.warning(w, { duration: 8000 });
  if (groupsTab?.read && groupsTab.unreadable.length) {
    const cells = groupsTab.unreadable.map((u) => `${u.tag} "${u.cell ?? ""}"`).join(", ");
    toast.warning(`Churn cells the sync cannot read (these clients cannot receive until fixed): ${cells}`, { duration: 10000 });
  }
  if (groupsTab?.duplicates.length) {
    toast.warning(`Listed twice on the Groups tab: ${groupsTab.duplicates.join(", ")}. The first group and the earliest churn date count.`, { duration: 10000 });
  }
}

type Filter = "all" | "active" | "churned" | "mapped" | "unmapped";

export default function ClientsPage() {
  const canEdit = useHasPermission("admin");
  const canRefresh = useHasPermission("manager");
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [groupsTabReadAt, setGroupsTabReadAt] = useState<string | null>(null);
  const [missingFromTab, setMissingFromTab] = useState<string[]>([]);
  const [receiveRule, setReceiveRule] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncingGroups, setSyncingGroups] = useState(false);
  const [syncingSheet, setSyncingSheet] = useState(false);
  const [savingTag, setSavingTag] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [targetingTag, setTargetingTag] = useState<string | null>(null);
  // Each client's lead run going now (Run now on its row opens it instead of starting another): managers and up.
  const [openRuns, setOpenRuns] = useState<Record<string, ClientRunSummary>>({});

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch("/api/client-runs?limit=0", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as RunsAnswer;
      setOpenRuns(Object.fromEntries(data.open.map((r) => [r.tag, r])));
    } catch {
      /* the column keeps Run now; its confirm says why if a run can't start */
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/clients");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to load clients");
      setClients(data.clients ?? []);
      setRefreshedAt(data.refreshedAt ?? null);
      setGroupsTabReadAt(data.groupsTabReadAt ?? null);
      setMissingFromTab(data.missingFromTab ?? []);
      setReceiveRule(data.receiveRule === true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load clients");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (canRefresh) void loadRuns();
  }, [canRefresh, loadRuns]);

  async function refreshStats() {
    setRefreshing(true);
    const id = toast.loading("Recomputing client stats…");
    try {
      const res = await fetch("/api/clients/refresh", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Refresh failed");
      void refreshRoster({ force: true });
      toast.success("Stats refreshed", { id });
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Refresh failed", { id });
    } finally {
      setRefreshing(false);
    }
  }

  // On-demand Bison group re-sync from the tracker's "Groups" tab. Clients get
  // moved between groups there, but client_tags otherwise only catches up on the
  // 6-hourly cron. Groups and the tab's churn dates only: it never touches names,
  // statuses, or the roster.
  async function syncGroups() {
    setSyncingGroups(true);
    const id = toast.loading("Reading the Groups sheet…");
    try {
      const res = await fetch("/api/clients/sync-groups", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Group sync failed");
      void refreshRoster({ force: true });

      const gained: string[] = data.gained ?? [];
      const moved: Array<{ tag: string; from: number; to: number }> = data.moved ?? [];
      const parts: string[] = [];
      if (gained.length) parts.push(`${gained.length} now sendable (${gained.join(", ")})`);
      if (moved.length) parts.push(`${moved.length} moved (${moved.map((m) => `${m.tag}: ${m.from}→${m.to}`).join(", ")})`);
      if (data.notInDb?.length) parts.push(`${data.notInDb.length} not in the client list yet`);

      toast.success(
        parts.length ? `Groups synced — ${parts.join(" · ")}` : "Groups synced — nothing changed",
        { id, duration: parts.length ? 8000 : 4000 }
      );
      groupsTabToasts(data.groupsTab, data.warnings);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Group sync failed", { id });
    } finally {
      setSyncingGroups(false);
    }
  }

  // Full sheet sync — the same merge the 6-hourly cron runs (the onboarding
  // tab's clients, names, statuses and types; group mappings), on demand.
  async function syncSheet() {
    setSyncingSheet(true);
    const id = toast.loading("Syncing clients from the sheets…");
    try {
      const res = await fetch("/api/clients/sync-sheet", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Sheet sync failed");
      void refreshRoster({ force: true });

      const parts: string[] = [];
      if (data.added?.length) parts.push(`${data.added.length} new (${data.added.join(", ")})`);
      if (data.statusChanged?.length) parts.push(`${data.statusChanged.length} status change${data.statusChanged.length === 1 ? "" : "s"}`);
      if (data.namesChanged) parts.push(`${data.namesChanged} name${data.namesChanged === 1 ? "" : "s"} changed`);
      if (data.removed) parts.push(`${data.removed} removed${data.removedTags?.length ? ` (${data.removedTags.join(", ")})` : ""}`);
      toast.success(
        parts.length ? `Synced ${data.total} clients — ${parts.join(" · ")}` : `Synced ${data.total} clients — nothing changed`,
        { id, duration: parts.length ? 8000 : 4000 }
      );
      groupsTabToasts(data.groupsTab, data.warnings);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Sheet sync failed", { id });
    } finally {
      setSyncingSheet(false);
    }
  }

  async function patchClient(tag: string, body: Record<string, unknown>) {
    setSavingTag(tag);
    // Optimistic update.
    setClients((prev) => prev.map((c) => (c.tag === tag ? { ...c, ...deriveLocal(c, body) } : c)));
    try {
      const res = await fetch("/api/clients", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag, ...body }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Update failed");
      void refreshRoster({ force: true });
      load(); // the status decides whether the client can receive: read the reason again
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
      load(); // revert to server truth
    } finally {
      setSavingTag(null);
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return clients.filter((c) => {
      if (filter === "active" && c.churned) return false;
      if (filter === "churned" && !c.churned) return false;
      if (filter === "mapped" && !c.sendable) return false;
      if (filter === "unmapped" && c.sendable) return false;
      if (!q) return true;
      return c.tag.toLowerCase().includes(q) || (c.name ?? "").toLowerCase().includes(q) || (c.owner ?? "").toLowerCase().includes(q);
    });
  }, [clients, search, filter]);

  // The table's columns: Lead run is for managers and up (Run now is theirs).
  const columns = (receiveRule ? 12 : 11) + (canRefresh ? 1 : 0);

  const totals = useMemo(() => ({
    clients: clients.length,
    active: clients.filter((c) => !c.churned).length,
    leads: clients.reduce((n, c) => n + c.leads, 0),
    categorized: clients.reduce((n, c) => n + c.categorized, 0),
  }), [clients]);

  return (
    <RulesSyncProvider>
    <div className="max-w-7xl space-y-5">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-[28px] font-semibold tracking-tight">Clients</h1>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Per-client data breakdown, health, and Bison routing. {totals.clients} clients · {totals.active} active ·{" "}
            {totals.leads.toLocaleString()} tagged leads
            {refreshedAt && <> · stats {new Date(refreshedAt).toLocaleString()}</>}
            {receiveRule && (groupsTabReadAt
              ? <> · Groups tab read {new Date(groupsTabReadAt).toLocaleString()}</>
              : <> · Groups tab not read yet</>)}
          </p>
        </div>
        {canRefresh && (
          <div className="flex shrink-0 gap-2">
            <Button variant="outline" size="sm" onClick={syncSheet} disabled={syncingSheet || syncingGroups || refreshing} className="gap-2"
              title="Runs the full client sync from the sheets right now (same as the 6-hourly cron): new clients, names, active/churned statuses, client types, group mappings, and churn dates from the Groups tab.">
              <RefreshCw className={`h-4 w-4 ${syncingSheet ? "animate-spin" : ""}`} />
              {syncingSheet ? "Syncing…" : "Sync with sheet"}
            </Button>
            <Button variant="outline" size="sm" onClick={syncGroups} disabled={syncingSheet || syncingGroups || refreshing} className="gap-2"
              title="Re-reads the Groups tab of the Client Tracker sheet and applies Bison group changes and churn dates now, instead of waiting for the 6-hourly sync. It never changes names, statuses, or which clients exist, and never removes an existing mapping.">
              <Users className={`h-4 w-4 ${syncingGroups ? "animate-pulse" : ""}`} />
              {syncingGroups ? "Syncing…" : "Sync groups"}
            </Button>
            <RulesSyncButton canRun={canRefresh} />
            <Button variant="outline" size="sm" onClick={refreshStats} disabled={refreshing || syncingGroups || syncingSheet} className="gap-2"
              title="Recomputes each client's lead counts from the database (can take ~30s). Client names/statuses sync automatically from the Client Tracker sheet.">
              <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
              Refresh stats
            </Button>
          </div>
        )}
      </div>

      {/* Live progress for an in-flight rules sync. Runs server-side, so it
          survives a closed tab; dismissing a finished one is permanent. */}
      <RulesSyncPanel />

      {/* Active clients the Groups tab does not list get no shared leads or top-up pulls (migration 132). */}
      <ReceiveNotice receiveRule={receiveRule} groupsTabReadAt={groupsTabReadAt} missingFromTab={missingFromTab} />

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tag, name, owner…" className="h-8 w-64 pl-8 text-xs" />
        </div>
        <div className="inline-flex rounded-lg bg-muted p-0.5">
          {(["all", "active", "churned", "mapped", "unmapped"] as Filter[]).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-all ${filter === f ? "bg-background shadow-sm" : "text-muted-foreground"}`}
            >
              {f}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-xs">Client</TableHead>
              <TableHead className="text-xs">Owner</TableHead>
              <TableHead className="text-right text-xs">Leads</TableHead>
              <TableHead className="text-right text-xs">Categorized</TableHead>
              <TableHead className="text-right text-xs">Contactable</TableHead>
              <TableHead className="text-right text-xs">B2B / B2C</TableHead>
              <TableHead className="text-xs">Routing</TableHead>
              <TableHead className="text-xs">Targeting</TableHead>
              {receiveRule && <TableHead className="text-xs">Sharing</TableHead>}
              <TableHead className="text-right text-xs" title="Low and unknown places in the latest weekly top-up pass; a - when no finished pass covers this client.">
                Low places
              </TableHead>
              <TableHead className="text-right text-xs" title="Leads shared to this client from other clients' imports in the last 7 days (applied, not undone).">
                Shared in, last 7 days
              </TableHead>
              <TableHead className="text-xs">Status</TableHead>
              {canRefresh && (
                <TableHead className="text-xs" title="Run now: a preview of the client's lead run first, then a manager can start it live. A run going opens instead.">
                  Lead run
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={columns} className="py-8 text-center text-xs text-muted-foreground">Loading…</TableCell></TableRow>
            ) : filtered.length === 0 ? (
              <TableRow><TableCell colSpan={columns} className="py-8 text-center text-xs text-muted-foreground">No clients match.</TableCell></TableRow>
            ) : filtered.map((c) => {
              const pct = c.leads > 0 ? Math.round((c.categorized / c.leads) * 100) : 0;
              return (
                <TableRow key={c.tag} className={c.churned ? "opacity-60" : ""}>
                  <TableCell className="text-xs">
                    <div className="font-semibold">{c.tag}</div>
                    {c.name && <div className="text-[11px] text-muted-foreground">{c.name}</div>}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{c.owner ?? "—"}</TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{c.leads.toLocaleString()}</TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    {c.categorized.toLocaleString()}
                    <span className="ml-1 text-[10px] text-muted-foreground">{pct}%</span>
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">{c.contactable.toLocaleString()}</TableCell>
                  <TableCell className="text-right text-[11px] tabular-nums text-muted-foreground">
                    {c.business.toLocaleString()} / {c.personal.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-xs">
                    {c.sendable
                      ? <Badge variant="secondary" className="text-[10px]">grp {c.group_no ?? "?"}</Badge>
                      : <Badge variant="outline" className="text-[10px] text-muted-foreground">unmapped</Badge>}
                    {receiveRule && <GroupsTabMark c={c} />}
                  </TableCell>
                  <TableCell className="text-xs">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setTargetingTag(c.tag)}
                    >
                      Rules
                    </Button>
                  </TableCell>
                  {receiveRule && (
                    <TableCell className="text-xs">
                      <ReceiveCell c={c} />
                    </TableCell>
                  )}
                  <TableCell className="text-right text-xs tabular-nums">
                    {c.low_places === null
                      ? <span className="text-muted-foreground" title="No finished top-up pass covers this client.">-</span>
                      : <span className={c.low_places > 0 ? "font-medium text-[var(--warning)]" : "text-muted-foreground"}>{c.low_places.toLocaleString()}</span>}
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    <span className={c.shared_7d > 0 ? "font-medium" : "text-muted-foreground"}>{c.shared_7d.toLocaleString()}</span>
                  </TableCell>
                  <TableCell className="text-xs">
                    {canEdit ? (
                      <button
                        type="button"
                        disabled={savingTag === c.tag}
                        onClick={() => patchClient(c.tag, { churned: !c.churned })}
                        className="disabled:opacity-50"
                        title="Toggle active / churned"
                      >
                        <Badge variant={c.churned ? "destructive" : "default"} className="cursor-pointer text-[10px]">
                          {c.churned ? "Churned" : "Active"}
                        </Badge>
                      </button>
                    ) : (
                      <Badge variant={c.churned ? "destructive" : "default"} className="text-[10px]">
                        {c.churned ? "Churned" : "Active"}
                      </Badge>
                    )}
                    {receiveRule && <ChurnLine c={c} />}
                  </TableCell>
                  {canRefresh && (
                    <TableCell className="text-xs">
                      {openRuns[c.tag] ? (
                        <Link href={`/leads/runs/${openRuns[c.tag].id}`} className="inline-flex" title="Open the lead run going now">
                          <RunStatusBadge status={openRuns[c.tag].status} />
                        </Link>
                      ) : (
                        <RunNowButton tag={c.tag} size="xs" variant="outline" onClosed={loadRuns} />
                      )}
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <ClientTargetingDialog tag={targetingTag} onClose={() => setTargetingTag(null)} />
    </div>
    </RulesSyncProvider>
  );
}

// Reflect a PATCH body onto a local row for optimistic UI.
function deriveLocal(c: ClientRow, body: Record<string, unknown>): Partial<ClientRow> {
  const out: Partial<ClientRow> = {};
  if (typeof body.churned === "boolean") {
    out.churned = body.churned;
    out.status = body.churned ? "Confirmed Churn" : "Healthy";
  }
  return out;
}
