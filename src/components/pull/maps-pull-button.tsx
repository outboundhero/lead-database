"use client";

import { useCallback, useState } from "react";
import { Loader2, MapPin } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { MapsButtonState, MapsPreviewAnswer, MapsStartAnswer } from "@/lib/pull/types";
import { mapsButtonView, mapsCancelConfirm, mapsConfirmText, mapsPollMs, mapsStartOutcome } from "@/lib/pull/page";
import { getJson, postJson, usePoll } from "./use-poll";

// The Maps pull (C5, the contract v1 of 2026-12-15) beside the one pull's button on the Clay tab: this database asks
// the scraper app (gmaps-ui) to scrape ONE client in full, nothing picked here. Everything goes through this app's own
// routes (GET and POST /api/pull/maps, POST /api/pull/maps/cancel), which call the scraper app server to server: the
// browser never sees its address or its key. Without GMAPS_UI_URL and MAPS_RUN_KEY on the web service the button says
// "Not connected yet" and nothing is called; its own refusals still show (src/components/pull/pull-parts.tsx
// MapsDetails). A click reads the scraper app's dry run first and asks with what it says (its searches, whether its
// towns come from onboarding, the client's newest run there); the start follows only on yes, always a new request
// (contract section 12). While a run is open the button is off and the panel reads it every 60 s (every 30 s while its
// start waits for an answer: the read sends it again, the same request, which can never make a second run, for 15
// minutes after the click; after that it settles it from the scraper app's list), never more often, and stops once
// none is open. Managers and up.

/** What the panel does: a click (the preview, then the start on yes), a cancel, and how busy it is. */
export function useMapsPull(tag: string, state: MapsButtonState | null, onState: (s: MapsButtonState) => void) {
  const [busy, setBusy] = useState<"preview" | "start" | "cancel" | null>(null);

  const read = useCallback(async () => {
    const r = await getJson<MapsButtonState & { ready?: boolean }>(`/api/pull/maps?tag=${encodeURIComponent(tag)}`);
    if (r.body && r.body.ready !== false) onState(r.body);
  }, [tag, onState]);
  usePoll(mapsPollMs(state), read);

  const start = useCallback(async () => {
    setBusy("start");
    try {
      // The route's own checks, the dry run and the start take up to two minutes; its answer is kept either way.
      const r = await postJson<MapsStartAnswer>("/api/pull/maps", { tag }, 160_000);
      const out = mapsStartOutcome(r.status, r.body);
      toast[out.tone](r.status === 0 ? "No answer from this app in time: the Maps pull is read again below." : out.message, { duration: 10_000 });
    } finally {
      setBusy(null);
      await read();
    }
  }, [tag, read]);

  const click = useCallback(async () => {
    if (!state || busy) return;
    const view = mapsButtonView(state);
    if (view.disabled || !view.action) return;
    setBusy("preview");
    let ask: string | null = null;
    try {
      const pv = await postJson<MapsPreviewAnswer>("/api/pull/maps", { tag, dry_run: true }, 100_000);
      if (pv.status !== 200 || !pv.body?.preview) {
        // A run the scraper app holds open for the client (one this app did not know): it is followed here from now on.
        if (pv.body?.code === "run_open") toast.info(pv.body.error ?? "A Maps pull of this client's is already open: it is followed here.", { duration: 10_000 });
        else toast.error(pv.body?.error ?? "The scraper app's preview could not be read, so nothing was started.", { duration: 10_000 });
        return;
      }
      ask = mapsConfirmText(tag, pv.body);
      if (!ask) toast.error(pv.body.why ?? "The scraper app's preview says no start may follow now.", { duration: 10_000 });
    } finally {
      setBusy(null);
      if (!ask) await read();
    }
    if (ask && window.confirm(ask)) await start();
  }, [state, busy, tag, start, read]);

  const cancel = useCallback(async () => {
    const open = state?.open;
    if (!open?.canCancel || busy) return;
    if (!window.confirm(mapsCancelConfirm(tag))) return;
    setBusy("cancel");
    try {
      const r = await postJson<{ cancelled?: boolean }>("/api/pull/maps/cancel", { request_id: open.requestId }, 95_000);
      if (r.status === 200 && r.body?.cancelled) toast.success("Maps pull cancelled: the scraper app sends no further search of it.");
      else toast.error(r.body?.error ?? "Could not cancel the Maps pull.", { duration: 10_000 });
    } finally {
      setBusy(null);
      await read();
    }
  }, [state, busy, tag, read]);

  return { busy, click, cancel };
}

/** The Maps pull button, in its state's words: Not connected yet, Maps pull, or the run going ("Maps pull: scraping"). */
export function MapsPullButton({ state, busy, onClick }: { state: MapsButtonState; busy: "preview" | "start" | "cancel" | null; onClick: () => void }) {
  const view = mapsButtonView(state);
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={view.disabled || busy !== null}
      onClick={onClick}
      title={
        view.why ??
        "Ask the scraper app to scrape this client in full (every category, keyword and town it holds, less the excluded keywords). Its dry run shows first."
      }
      data-maps-button={state.state}
    >
      {busy === "preview" || busy === "start" ? <Loader2 className="animate-spin" /> : <MapPin />} {view.label}
    </Button>
  );
}
