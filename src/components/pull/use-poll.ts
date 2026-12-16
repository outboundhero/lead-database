"use client";

import { useEffect, useRef } from "react";

// The one section's requests and its pace (C2 stage 9): each request gives up after 30 s, so a hung one never holds
// the section; a poll runs only while the page is shown, waits for the tick before it, and reads at once when the page
// is shown again (as the Clay sheet and the AI Ark tab's panels poll).

/** One GET that gives up after 30 s: its body when it answered 2xx, else its error in words. */
export async function getJson<T>(url: string): Promise<{ status: number; body: T | null; error: string | null }> {
  const ctl = new AbortController();
  const giveUp = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: "no-store" });
    const body = await res.json().catch(() => null);
    return { status: res.status, body: res.ok ? (body as T) : null, error: res.ok ? null : ((body as { error?: string } | null)?.error ?? "The request failed") };
  } catch {
    return { status: 0, body: null, error: "The request failed" };
  } finally {
    clearTimeout(giveUp);
  }
}

/**
 * One POST of a JSON body that gives up after `ms` (a Maps start may take a minute: the scraper app has 60 s to
 * answer it): the status and the body whatever the status (a refusal's words and code are in it); status 0 when it
 * never answered.
 */
export async function postJson<T>(url: string, body: unknown, ms = 30_000): Promise<{ status: number; body: (T & { error?: string; code?: string }) | null }> {
  const ctl = new AbortController();
  const giveUp = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { method: "POST", signal: ctl.signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as (T & { error?: string; code?: string }) | null };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(giveUp);
  }
}

/** Runs `tick` every `ms` while `ms` is set and the page is shown, and at once when it is shown again; never two at once. */
export function usePoll(ms: number | null, tick: () => Promise<unknown> | void) {
  const latest = useRef(tick);
  useEffect(() => {
    latest.current = tick;
  }, [tick]);
  useEffect(() => {
    if (!ms) return;
    let going = false;
    const run = async () => {
      if (going || document.visibilityState !== "visible") return;
      going = true;
      try {
        await latest.current();
      } finally {
        going = false;
      }
    };
    const timer = setInterval(run, ms);
    const onShow = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [ms]);
}
