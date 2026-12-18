#!/usr/bin/env node
// client-sync-cron.mjs — one firing of the client-sync cron (Railway, `0 */6 * * *`), as one command:
//
//   npm run client-sync-cron
//
// The steps, in order, each a child process (node and the step's script, as its npm script runs it; its
// output passed straight through to the logs):
//   1. sync-taxonomy          the "Category:" families of the taxonomy sheet into lead_categories
//                             (scripts/sync-taxonomy-from-sheet.mjs). First, so a client parsed again in
//                             the same firing sees the newest families. Killed when still running after
//                             5 minutes. Its failure never stops the rest: the last good read stands, and
//                             the firing still ends red.
//   2. sync-clients           as the start command chained them with &&: a step that fails stops the
//   3. sync-targeting         ones after it (the roster before the rules, the rules before the coverage).
//   4. coverage-refresh
//   5. filter-cache-refresh
// One summary line at the end, and exit 1 when any step failed, was killed or did not run: the red cron
// card is the only alarm. A SIGTERM or SIGINT stops the running step (SIGTERM, then SIGKILL after 10 s)
// and runs nothing after it.
//
// It replaces the start command `npm run sync-clients && npm run sync-targeting && npm run coverage-refresh
// && npm run filter-cache-refresh`: compare the live one before switching (CLAUDE.md's table lists three
// steps; scripts/refresh-filter-cache.mjs says it runs last). The service keeps its build command override
// and its env vars; the taxonomy step needs TAXONOMY_SHEET_ID there too (without it that step says
// "taxonomy sync skipped" and the firing exits 1).
// scripts/test-taxonomy-sync.mjs part C runs runSteps() with made-up steps (no database, no network).

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The taxonomy step is killed when still running after this long. */
export const TAXONOMY_KILL_MS = 5 * 60_000;

/**
 * The firing's steps: name (the npm script's), argv (after node), chained (a failure stops the chained steps
 * after it; the taxonomy step is not chained), killAfterMs (killed when still running then).
 */
export const STEPS = Object.freeze([
  { name: "sync-taxonomy", argv: [path.join(HERE, "sync-taxonomy-from-sheet.mjs")], chained: false, killAfterMs: TAXONOMY_KILL_MS },
  { name: "sync-clients", argv: [path.join(HERE, "sync-clients-from-sheet.mjs")], chained: true },
  { name: "sync-targeting", argv: [path.join(HERE, "sync-client-targeting-from-sheet.mjs")], chained: true },
  { name: "coverage-refresh", argv: [path.join(HERE, "refresh-location-coverage.mjs")], chained: true },
  { name: "filter-cache-refresh", argv: [path.join(HERE, "refresh-filter-cache.mjs")], chained: true },
]);

const secs = (ms) => `${Math.round(ms / 1000)} s`;

/** One step's result in words, for its own line and the summary. */
function said(r) {
  if (r.state === "ok") return `${r.name} ok (${secs(r.ms)})`;
  if (r.state === "not run") return `${r.name} not run`;
  if (r.state === "killed") return `${r.name} killed after ${secs(r.ms)} (still running at ${secs(r.killAfterMs)})`;
  if (r.state === "stopped") return `${r.name} stopped by ${r.stoppedBy} after ${secs(r.ms)}`;
  return `${r.name} FAILED (${r.error ?? (r.signal ? `signal ${r.signal}` : `exit ${r.code}`)}, ${secs(r.ms)})`;
}

/**
 * Runs one step as a child process. A step still running at its killAfterMs, or when `signal` aborts, gets
 * SIGTERM, then SIGKILL after graceMs.
 * @returns {Promise<{ name: string, state: "ok" | "failed" | "killed" | "stopped", code: number | null, signal: string | null, error?: string, ms: number, killAfterMs?: number, stoppedBy?: string }>}
 */
function runStep(step, { env, graceMs, signal, stdio }) {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let why = null; // "killed" (its time ran out) or "stopped" (the firing was stopped)
    let hard = null;
    const child = spawn(process.execPath, step.argv, { env, stdio });
    const stop = (reason) => {
      if (why || settled) return;
      why = reason;
      child.kill("SIGTERM");
      hard = setTimeout(() => child.kill("SIGKILL"), graceMs);
    };
    const timer = step.killAfterMs ? setTimeout(() => stop("killed"), step.killAfterMs) : null;
    const onAbort = () => stop("stopped");
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hard);
      signal?.removeEventListener("abort", onAbort);
      resolve({ name: step.name, ms: Date.now() - started, killAfterMs: step.killAfterMs, ...r });
    };
    child.on("error", (e) => finish({ state: "failed", code: null, signal: null, error: `could not start: ${e.message}` }));
    child.on("close", (code, sig) => {
      if (why === "killed") finish({ state: "killed", code, signal: sig });
      else if (why === "stopped") finish({ state: "stopped", code, signal: sig, stoppedBy: typeof signal?.reason === "string" ? signal.reason : "a stop" });
      else finish({ state: code === 0 ? "ok" : "failed", code, signal: sig });
    });
    if (signal?.aborted) onAbort();
  });
}

/**
 * The firing: each step in order; a chained step that does not succeed stops the chained steps after it,
 * a step that is not chained never does. Returns ok (every step ran and succeeded), each step's result and
 * the summary line (also logged).
 *
 * @param {{ name: string, argv: string[], chained?: boolean, killAfterMs?: number }[]} [steps]
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void, graceMs?: number, signal?: AbortSignal | null, stdio?: import("node:child_process").StdioOptions }} [opts]
 */
export async function runSteps(steps = STEPS, { env = process.env, log = console.log, graceMs = 10_000, signal = null, stdio = ["ignore", "inherit", "inherit"] } = {}) {
  const started = Date.now();
  const results = [];
  let broken = null; // the chained step that failed
  for (const [i, step] of steps.entries()) {
    if (signal?.aborted || (step.chained !== false && broken)) {
      results.push({ name: step.name, state: "not run" });
      continue;
    }
    log(`client-sync-cron: step ${i + 1}/${steps.length} ${step.name}${step.killAfterMs ? ` (killed if still running after ${secs(step.killAfterMs)})` : ""}`);
    const r = await runStep(step, { env, graceMs, signal, stdio });
    results.push(r);
    log(`client-sync-cron: ${said(r)}${r.state !== "ok" && step.chained !== false ? "; the chained steps after it do not run" : ""}`);
    if (r.state !== "ok" && step.chained !== false) broken = step.name;
  }
  const ok = results.every((r) => r.state === "ok");
  const summary = `client-sync-cron: ${ok ? "ok" : "FAILED (exit 1)"}, ${results.length} steps in ${secs(Date.now() - started)}: ${results.map(said).join(", ")}`;
  log(summary);
  return { ok, results, summary };
}

// Only when run as a script (npm run client-sync-cron): the test imports runSteps() and runs made-up steps.
const IS_MAIN = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (IS_MAIN) {
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, () => {
      console.log(`client-sync-cron: ${sig}: stopping the running step; nothing after it runs`);
      stop.abort(sig);
    });
  }
  const { ok } = await runSteps(STEPS, { signal: stop.signal });
  process.exitCode = ok ? 0 : 1;
}
