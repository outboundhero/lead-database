"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";

// Two small parts the pull panels, the people panel, the AI Ark tab and the
// LinkedIn (AI Ark data) lists share (2026-12-12; the client: the filter summary
// "says 'and 7 more' without showing them", and too many terms on screen).
//   FullList  every value of a list as chips, with its count and where it comes
//             from. Nothing is cut: past `fold` values a long list opens with
//             "Show all N" and then scrolls in its own box, as the AI Ark tab's
//             long lists do.
//   Details   a closed <details>: the fine print under a figure or a run, out of
//             the way until it is opened. Blockers, stop reasons and errors are
//             never put in one.

const fmt = (n: number) => n.toLocaleString("en-US");
const LONG_LIST = "max-h-44 overflow-y-auto";

export function FullList({
  label,
  items,
  from,
  tone = "plain",
  fold = 24,
  empty,
}: {
  /** The list's name; its count is added after it. */
  label?: React.ReactNode;
  items: string[];
  /** Where the list comes from, in a few words. */
  from?: React.ReactNode;
  tone?: "plain" | "warn";
  /** Past this many values the list opens folded, with "Show all N". */
  fold?: number;
  /** What to say for an empty list; nothing is drawn without it. */
  empty?: string;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length && !empty) return null;
  const folded = items.length > fold && !open;
  const shown = folded ? items.slice(0, fold) : items;
  return (
    <div className="min-w-0">
      {(label || from) && (
        <p className="text-[12px] text-muted-foreground">
          {label && (
            <span className="font-medium">
              {label} ({fmt(items.length)})
            </span>
          )}
          {label && from ? ": " : ""}
          {from}
        </p>
      )}
      {items.length ? (
        <>
          <div className={cn("mt-1 flex flex-wrap gap-1", open && LONG_LIST)}>
            {shown.map((x, i) => (
              <span key={`${i}|${x}`} className={cn("rounded-full px-2 py-0.5 text-[12px]", tone === "warn" ? "bg-[var(--warning)]/15" : "bg-muted")}>
                {x}
              </span>
            ))}
          </div>
          {items.length > fold && (
            <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1 text-[12px] font-medium text-primary hover:underline">
              {open ? "Show fewer" : `Show all ${fmt(items.length)}`}
            </button>
          )}
        </>
      ) : (
        <p className="text-[12.5px] text-muted-foreground">{empty}</p>
      )}
    </div>
  );
}

/** The fine print, closed until opened. */
export function Details({ children, summary = "Details", className }: { children: React.ReactNode; summary?: string; className?: string }) {
  return (
    <details className={cn("text-[12px]", className)}>
      <summary className="cursor-pointer select-none font-medium text-muted-foreground">{summary}</summary>
      <div className="mt-1.5 space-y-1 leading-relaxed text-muted-foreground">{children}</div>
    </details>
  );
}
