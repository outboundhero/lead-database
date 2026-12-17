"use client";

import { useState } from "react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ClientSelector } from "@/components/filters/client-selector";
import type { ClayKind, ClayWho } from "@/lib/clay/types";
import { OnePullCard } from "./pull-card";
import { PullHistory } from "./pull-history";

// The one section on the Clay tab (C2 stages 9a and 9b; the user, 2026-12-17: "move it to the clay section"): the
// Pull card (one size, the split, the cost box, one confirm, the Maps pull beside the button, an open pull's progress)
// and the client's pulls of every kind. It sits beside the tab's Find Companies (Clay) and Find People (Clay) sheets,
// which stay as they are (each stage's "What it asks" opens them), and opens from the tab's Pull button or the address
// ?client=TAG&clay=pull (src/lib/pull/href.ts: the run page and the history link here). The AI Ark tab keeps its
// filters and its own pulls, and AI Ark's Count matches.

export const PULL_ABOUT =
  "One pull per client: companies from AI Ark and Clay, then people from Clay by title in the client's places, then people at its companies with no good lead yet. Every person gets the database check first, then the email finders.";

export function PullSectionSheet({
  open,
  tag,
  onOpenChange,
  onTag,
  onOpenClay,
  onChanged,
  onFollow,
  missingFinders,
}: {
  open: boolean;
  /** The client, or null: the section asks for one. */
  tag: string | null;
  onOpenChange: (open: boolean) => void;
  /** Another client picked in the section. */
  onTag: (tag: string | null) => void;
  /** Opens the client's Find Companies (Clay) or Find People (Clay) sheet on the Clay tab, at the stage's own view (who). */
  onOpenClay: (kind: ClayKind, who: ClayWho) => void;
  /** A pull started or was cancelled: the Clay tab reads its tables again. */
  onChanged: () => void;
  /** A link in the section followed (a table opens on the Clay tab, under it): the section closes. */
  onFollow: () => void;
  /** The email finders the worker holds no key for, named in the cost box. */
  missingFinders: string[];
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-4xl">
        <SheetHeader>
          <SheetTitle>Pull{tag ? ` · ${tag}` : ""}</SheetTitle>
          <SheetDescription>{PULL_ABOUT}</SheetDescription>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <ClientSelector clientTag={tag} onChange={onTag} />
            <span className="text-[12px] text-muted-foreground">
              The Find sheets on this tab and the AI Ark tab keep their own pulls; every one of them shows in the pulls below.
            </span>
          </div>
        </SheetHeader>
        {/* keyed: what is shown belongs to one client, read afresh each time the section opens */}
        {open &&
          (tag ? (
            <PullSection key={tag} tag={tag} onOpenClay={onOpenClay} onChanged={onChanged} onFollow={onFollow} missingFinders={missingFinders} />
          ) : (
            <p className="px-4 pb-8 text-[13px] text-muted-foreground">Pick a client to start.</p>
          ))}
      </SheetContent>
    </Sheet>
  );
}

function PullSection({
  tag,
  onOpenClay,
  onChanged,
  onFollow,
  missingFinders,
}: {
  tag: string;
  onOpenClay: (kind: ClayKind, who: ClayWho) => void;
  onChanged: () => void;
  onFollow: () => void;
  missingFinders: string[];
}) {
  // Each side reads again when the other changed something: a click or a cancel on the card, a cancel or Buy below.
  const [planKey, setPlanKey] = useState(0);
  const [historyKey, setHistoryKey] = useState(0);
  return (
    <div className="flex flex-col gap-4 px-4 pb-8">
      <OnePullCard
        tag={tag}
        reloadKey={planKey}
        onOpenClay={onOpenClay}
        missingFinders={missingFinders}
        onFollow={onFollow}
        onChanged={() => {
          setHistoryKey((n) => n + 1);
          onChanged();
        }}
      />
      <PullHistory
        tag={tag}
        reloadKey={historyKey}
        onFollow={onFollow}
        onChanged={() => {
          setPlanKey((n) => n + 1);
          onChanged();
        }}
      />
    </div>
  );
}
