"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { TRACK_LABELS, type Candidate, type CandidatesPage, type PeopleRunStatus } from "@/lib/companies/types";
import { personResult, type ResultTone } from "@/lib/companies/plain-words";

// The people a people run found, read in keyset pages of 100 from
// /api/companies/people/runs/candidates. One Result column (2026-12-12; the
// client saw one lead marked both "picked" and "bought before") says what
// happened to each person, from the free checks' verdict, the pick and the
// run's status (personResult in src/lib/companies/plain-words.ts); its hint
// shows on hover. A Preview's last name is masked by AI Ark ("Ba***e") and
// stays so until the person is bought with an email.

const TONE: Record<ResultTone, string> = {
  good: "bg-[var(--success)]/15 text-[var(--success)]",
  info: "bg-primary/12 text-primary",
  warn: "bg-[var(--warning)]/15 text-[var(--warning)]",
  bad: "bg-destructive/12 text-destructive",
  muted: "bg-muted text-muted-foreground",
};

const place = (c: Candidate) => [c.city, c.region].filter(Boolean).join(", ") || c.country || "";

export function CandidatesList({ runId, status }: { runId: string; status: PeopleRunStatus }) {
  const [rows, setRows] = useState<Candidate[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);

  const load = useCallback(
    async (after: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ id: runId, ...(after ? { after } : {}) });
        const res = await fetch(`/api/companies/people/runs/candidates?${qs}`);
        const j = await res.json();
        if (!res.ok) throw new Error(j.error ?? "Could not load the people found");
        const page = j as CandidatesPage;
        setRows((r) => (after ? [...r, ...page.rows] : page.rows));
        setNext(page.next);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not load the people found");
      } finally {
        setLoading(false);
        setStarted(true);
      }
    },
    [runId]
  );

  useEffect(() => {
    load(null);
  }, [load]);

  return (
    <div className="rounded-xl border border-border/60">
      {error && <p className="px-3 py-2 text-[12.5px] text-destructive">{error}</p>}
      {!started && loading ? (
        <div className="flex min-h-[80px] items-center justify-center text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
        </div>
      ) : rows.length === 0 ? (
        <p className="px-3 py-3 text-[12.5px] text-muted-foreground">Nobody found yet.</p>
      ) : (
        <div className="max-h-[360px] overflow-auto">
          <table className="w-full min-w-[640px] text-[12.5px]">
            <thead className="sticky top-0 bg-muted/80 text-left text-[12px] text-muted-foreground backdrop-blur">
              <tr>
                <th className="px-3 py-1.5 font-medium">Company</th>
                <th className="px-3 py-1.5 font-medium">Person</th>
                <th className="px-3 py-1.5 font-medium">Role</th>
                <th className="px-3 py-1.5 font-medium" title="What happened to the person. Point at a result for what it means.">
                  Result
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => {
                const r = personResult(c, status);
                return (
                  <tr key={c.person_id} className="border-t border-border/40 align-top">
                    <td className="px-3 py-1.5">
                      {c.company || (
                        <span className="text-muted-foreground">{c.company_row_id != null ? `row ${c.company_row_id}` : "not in the Companies table yet"}</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5">
                      <p className="font-medium">{[c.first_name, c.last_name].filter(Boolean).join(" ") || "(no name)"}</p>
                      <p className="text-[12px] text-muted-foreground">{[c.title, place(c)].filter(Boolean).join(" · ")}</p>
                    </td>
                    <td className="px-3 py-1.5">
                      {c.track ? `${TRACK_LABELS[c.track]}${c.rank != null ? ` #${c.rank + 1}` : ""}` : <span className="text-muted-foreground">none</span>}
                    </td>
                    <td className="px-3 py-1.5">
                      <span title={r.hint} className={cn("inline-block rounded-full px-2 py-0.5 text-[12px] font-medium", TONE[r.tone])}>
                        {r.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {next && (
        <div className="border-t border-border/40 px-3 py-2">
          <Button size="sm" variant="outline" onClick={() => load(next)} disabled={loading}>
            {loading ? <Loader2 className="animate-spin" /> : null} Load more
          </Button>
        </div>
      )}
    </div>
  );
}
