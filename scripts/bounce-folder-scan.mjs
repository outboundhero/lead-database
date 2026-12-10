#!/usr/bin/env node
// bounce-folder-scan.mjs — READ-ONLY walk of every Bison install's bounced folder.
//
// Lists bounce replies newest -> oldest through
//   GET /api/replies?folder=bounced&pagination_type=cursor
// (15 rows a page, ~0.27 s; the cursor is base64 {"id":N,"_pointsToNextItems":true}
// and walks DOWN by reply id, so a crafted cursor starts a walk at any id — that
// is what makes the walk shardable, same as the leads mirror). Each bounce is
// classified with the bounce-worker's classifier and written as one JSON line.
//
// It never writes to the database or to Bison: GET requests only. The output
// holds lead emails and NDR text, so it must live OUTSIDE this public repo
// (refused otherwise).
//
// Usage:
//   node --env-file=.env.local scripts/bounce-folder-scan.mjs --out <dir>
//     [--days 92 | --since YYYY-MM-DD]   how far back (default 92 days)
//     [--below-scan <dir>]               instead: everything OLDER than an earlier
//                                        scan in <dir> — ids below its cutoff id,
//                                        down to the first bounce (no overlap)
//     [--installs a.com,b.com]           default: every install in EMAILBISON_KEYS
//     [--shards 24]                      id slices per install (work queue)
//     [--walkers 3]                      slices walked at once per install
//     [--pace 500]                       ms each walker waits between pages
//     [--max-pages N]                    per slice (samples / smoke tests)
//     [--resume]                         continue from <dir>/state.json
//
// Speed (measured 2026-12-10): pages near the newest bounces take ~0.5 s, but
// any page further back takes 4–9 s on Bison's side, with or without a
// campaign filter. Those slow pages DO run in parallel (4 at once: 8.9 s wall),
// hence several walkers. Bounces come in bursts (75k a day on Oct 27 vs ~5k a
// day now), so the range is cut into many small slices shared by the walkers
// instead of one slice per walker — otherwise the burst slice is the long pole.
// Request rate stays low (~0.4 req/s per install with 3 walkers), far under the
// ~10 req/s that once earned the leads mirror a blanket 429 — the push workers
// use the same tokens. A 429 here still waits 45 s (up to 12 times).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyBounce, ndrTextOf } from "./bounce-worker.mjs";

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);
const die = (msg) => {
  console.error(`bounce-folder-scan: ${msg}`);
  process.exit(1);
};
const intOpt = (name, def, min, max) => {
  const v = Number(opt(name, String(def)));
  if (!Number.isFinite(v) || v < min || v > max) die(`--${name} must be a number from ${min} to ${max}`);
  return Math.floor(v);
};

const OUT = opt("out", null);
if (!OUT) die("--out <dir> is required (a folder outside the repo)");
const SHARDS = intOpt("shards", 24, 1, 500);
const WALKERS = intOpt("walkers", 3, 1, 8);
const PACE = intOpt("pace", 500, 0, 60_000);
const MAX_PAGES = opt("max-pages", null) === null ? Infinity : intOpt("max-pages", 0, 1, 1e9);
const RESUME = flag("resume");
const NDR_MAX = 6000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Output folder: must not be inside this repo ────────────────────────────
// Decided by folder identity (device + inode), not path text: macOS reaches one
// folder by several spellings (letter case, /System/Volumes/Data/...).
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(OUT, { recursive: true });
function isInside(child, parent) {
  const p = fs.statSync(parent);
  let cur = fs.realpathSync(child);
  for (;;) {
    const s = fs.statSync(cur);
    if (s.dev === p.dev && s.ino === p.ino) return true;
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}
if (isInside(OUT, repoRoot)) die(`--out ${OUT} is inside the repo (public) — use a folder outside it`);

// ─── Bison keys (same map as bounce-worker / src/lib/bison/keys.ts) ─────────
const norm = (v) => v.replace(/^https?:\/\//, "").replace(/\/.*$/, "").trim().toLowerCase();
const KEYS = {};
try {
  for (const [d, k] of Object.entries(JSON.parse(process.env.EMAILBISON_KEYS || "{}"))) {
    if (typeof k === "string" && k.trim()) KEYS[norm(d)] = k.trim();
  }
} catch {
  die("EMAILBISON_KEYS is not valid JSON");
}
const wanted = opt("installs", null);
const INSTALLS = wanted ? wanted.split(",").map(norm).filter(Boolean) : Object.keys(KEYS);
for (const d of INSTALLS) if (!KEYS[d]) die(`no key for install ${d}`);
if (INSTALLS.length === 0) die("no installs (EMAILBISON_KEYS is empty)");

// ─── Range ──────────────────────────────────────────────────────────────────
// Default: bounces from a cutoff date (--days / --since) up to the newest one.
// --below-scan <dir>: everything OLDER than an earlier run of this script, down
// to the very first bounce. That run read every id >= its cutoff id (`lo` in
// its state.json, inclusive: see walk()); this one reads every id below it, so
// the two cover the folder once, with no overlap and no gap.
const BELOW_SCAN = opt("below-scan", null);
const sinceArg = opt("since", null);
let BELOW = null; // install -> exclusive upper reply id
if (BELOW_SCAN) {
  if (sinceArg || opt("days", null) !== null) die("--below-scan reads back to the first bounce: leave out --since / --days");
  const prevFile = path.join(BELOW_SCAN, "state.json");
  if (!fs.existsSync(prevFile)) die(`--below-scan: ${prevFile} does not exist`);
  const prev = JSON.parse(fs.readFileSync(prevFile, "utf8"));
  if (prev.mode === "below") die(`--below-scan: ${prevFile} is itself a --below-scan run (it already reached the first bounce)`);
  BELOW = {};
  for (const d of INSTALLS) {
    const p = prev.installs?.[d];
    if (!p) die(`--below-scan: ${d} is not in ${prevFile}`);
    if (p.empty) {
      BELOW[d] = 0; // that run found no bounces at all, so there is nothing older
      continue;
    }
    // Without a working crafted cursor that run walked ONE slice from the top
    // with no lower bound, so it has no boundary to continue below.
    if (p.craftedOk !== true || !Number.isInteger(p.lo) || p.lo < 0) die(`--below-scan: ${d} has no usable cutoff id in ${prevFile}`);
    BELOW[d] = p.lo; // 0 = that run already reached the first bounce
  }
}
let SINCE_MS = BELOW
  ? null
  : sinceArg
    ? Date.parse(`${sinceArg}T00:00:00Z`)
    : Date.now() - intOpt("days", 92, 1, 3650) * 86_400_000;
if (!BELOW && !Number.isFinite(SINCE_MS)) die("--since must be YYYY-MM-DD");
let SINCE_ISO = BELOW ? null : new Date(SINCE_MS).toISOString();

// ─── HTTP ───────────────────────────────────────────────────────────────────
const mkCursor = (id) => Buffer.from(JSON.stringify({ id, _pointsToNextItems: true })).toString("base64");
function nextCursorOf(json) {
  if (json?.meta?.next_cursor) return json.meta.next_cursor;
  const link = json?.links?.next;
  if (!link) return null;
  try {
    return new URL(link).searchParams.get("cursor");
  } catch {
    return null;
  }
}

async function getJson(dom, url, st) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${KEYS[dom]}`, Accept: "application/json" },
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      st.retries++;
      if (attempt >= 6) throw new Error(`network: ${e.message}`);
      await sleep(5000 * attempt);
      continue;
    }
    if (res.status === 429) {
      st.r429++;
      if (attempt >= 12) throw new Error("HTTP 429 twelve times in a row");
      await sleep(45_000);
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      const e = new Error(`auth failed (HTTP ${res.status})`);
      e.fatal = true;
      throw e;
    }
    if (res.status >= 500) {
      st.retries++;
      if (attempt >= 6) throw new Error(`HTTP ${res.status}`);
      await sleep(5000 * attempt);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
}

// Bison drops query parameters from its own links.next, so every hop rebuilds
// the URL from scratch and keeps only the cursor value.
async function page(dom, cursor, st) {
  const q = new URLSearchParams({ folder: "bounced", pagination_type: "cursor" });
  if (cursor) q.set("cursor", cursor);
  const t0 = Date.now();
  const json = await getJson(dom, `https://${dom}/api/replies?${q}`, st);
  st.pages++;
  st.ms += Date.now() - t0;
  return { rows: Array.isArray(json?.data) ? json.data : [], next: nextCursorOf(json) };
}

// ─── State (resume) ─────────────────────────────────────────────────────────
const STATE_FILE = path.join(OUT, "state.json");
let state;
if (RESUME) {
  if (!fs.existsSync(STATE_FILE)) die(`--resume but ${STATE_FILE} does not exist`);
  state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  const mode = state.mode ?? "since"; // runs from before --below-scan carry no mode
  if (mode !== (BELOW ? "below" : "since")) {
    die(mode === "below" ? "state.json is a --below-scan run: pass the same --below-scan" : "state.json is a --since run: leave out --below-scan");
  }
  if (BELOW) {
    for (const d of INSTALLS) {
      const had = state.installs[d]?.below;
      if (had !== undefined && had !== BELOW[d]) die(`state.json reads ${d} below id ${had}, not ${BELOW[d]}`);
    }
  } else if (sinceArg) {
    if (state.since !== SINCE_ISO) die(`state.json is for since=${state.since}, not ${SINCE_ISO}`);
  } else {
    // No --since given: keep the run's own cutoff (an install not planned yet
    // would otherwise be planned against "92 days before now").
    SINCE_ISO = state.since;
    SINCE_MS = Date.parse(SINCE_ISO);
  }
} else {
  if (fs.existsSync(STATE_FILE)) die(`${STATE_FILE} exists — pass --resume or use an empty folder`);
  state = {
    mode: BELOW ? "below" : "since",
    since: SINCE_ISO,
    belowScan: BELOW_SCAN ? path.resolve(BELOW_SCAN) : null,
    startedAt: new Date().toISOString(),
    installs: {},
  };
}
const saveState = () => {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, STATE_FILE);
};

// ─── Plan one install: top id, approximate cutoff id, shard ranges ──────────
// Binary search on reply id for the cutoff date: the newest bounce below a
// crafted cursor tells how old the folder is there. ~20 probes an install.
// With --below-scan there is no date: the top is the newest bounce below the
// earlier run's cutoff id, and the bottom is the first bounce (lo = 0).
const fatalError = (msg) => Object.assign(new Error(msg), { fatal: true });
async function plan(dom, st) {
  const below = BELOW ? BELOW[dom] : undefined;
  const tag = BELOW ? { below } : {};
  if (below === 0) return { topId: 0, lo: 0, shards: [], empty: true, ...tag };
  const first = await page(dom, BELOW ? mkCursor(below) : null, st);
  if (first.rows.length === 0) return { topId: 0, lo: 0, shards: [], empty: true, ...tag };
  const topId = first.rows[0].id;
  // A cursor returns ids strictly below its own; anything else would re-read
  // the earlier run's rows.
  if (BELOW && topId >= below) throw fatalError(`a cursor at id ${below} returned id ${topId}, so the boundary would overlap the earlier scan`);
  // A crafted cursor must reproduce the uncrafted first page, or sharding is unsafe.
  await sleep(PACE);
  const crafted = await page(dom, mkCursor(topId + 1), st);
  const craftedOk = crafted.rows[0]?.id === topId;
  if (BELOW && !craftedOk) throw fatalError("crafted cursors do not reproduce Bison's pages, so a walk cannot start below the earlier scan");
  let lo = 0;
  let hi = topId + 1;
  if (craftedOk && !BELOW) {
    while (hi - lo > 2000) {
      const mid = Math.floor((lo + hi) / 2);
      await sleep(PACE);
      const r = (await page(dom, mkCursor(mid), st)).rows[0];
      if (!r || Date.parse(r.date_received) < SINCE_MS) lo = mid;
      else hi = mid;
    }
  }
  const n = craftedOk ? SHARDS : 1;
  const size = Math.ceil((topId - lo + 1) / n);
  const shards = [];
  for (let k = 0; k < n; k++) {
    const top = topId - k * size;
    const bottom = Math.max(lo, top - size + 1);
    if (top < bottom) break;
    shards.push({ k, top, bottom, cursor: mkCursor(top + 1), rows: 0, pages: 0, done: false, lastDate: null, error: null });
  }
  return { topId, lo, craftedOk, shards, ...tag };
}

// ─── Walk one shard ─────────────────────────────────────────────────────────
async function walk(dom, sh, st) {
  const file = path.join(OUT, `${dom}.s${sh.k}.jsonl`);
  let pagesThisRun = 0;
  while (!sh.done && pagesThisRun < MAX_PAGES) {
    const { rows, next } = await page(dom, sh.cursor, st);
    pagesThisRun++;
    sh.pages++;
    const lines = [];
    let crossed = false;
    for (const r of rows) {
      // Never expected (the slice starts at a cursor of top + 1 and walks down);
      // such a row belongs to the slice above, which reads it.
      if (r.id > sh.top) {
        st.above++;
        continue;
      }
      if (r.id < sh.bottom) {
        crossed = true;
        break;
      }
      const em = r.lead?.email ? String(r.lead.email).trim().toLowerCase() : null;
      const text = ndrTextOf(r);
      const c = classifyBounce(text, em);
      lines.push(
        JSON.stringify({
          i: dom,
          id: r.id,
          d: r.date_received ?? null,
          lid: r.lead_id ?? null,
          em,
          ls: r.lead?.status ?? null,
          cid: r.campaign_id ?? null,
          sid: r.sender_email_id ?? null,
          se: r.scheduled_email_id ?? null,
          t: r.type ?? null,
          v: c.type,
          m: c.matched ? String(c.matched).slice(0, 120) : null,
          ndr: text.slice(0, NDR_MAX),
        })
      );
      sh.lastDate = r.date_received ?? sh.lastDate;
    }
    if (lines.length) fs.appendFileSync(file, lines.join("\n") + "\n");
    sh.rows += lines.length;
    st.rows += lines.length;
    if (crossed || rows.length === 0 || !next) sh.done = true;
    else sh.cursor = next;
    if (!sh.done) await sleep(PACE);
  }
}

// ─── Run ────────────────────────────────────────────────────────────────────
const stats = Object.fromEntries(INSTALLS.map((d) => [d, { pages: 0, rows: 0, r429: 0, retries: 0, errors: 0, ms: 0, above: 0 }]));
let stopping = false;
process.on("SIGINT", () => {
  if (stopping) process.exit(130);
  stopping = true;
  console.log("\nSIGINT — saving state; run again with --resume to continue");
  saveState();
  process.exit(130);
});

const started = Date.now();
const timer = setInterval(() => {
  saveState();
  const mins = ((Date.now() - started) / 60_000).toFixed(1);
  const parts = INSTALLS.map((d) => {
    const s = stats[d];
    const inst = state.installs[d];
    const sh = inst?.shards ?? [];
    const avg = s.pages ? Math.round(s.ms / s.pages) : 0;
    return `${d}: ${s.rows} rows, ${s.pages} pages (~${avg} ms), slices ${sh.filter((x) => x.done).length}/${sh.length || "?"}, 429s ${s.r429}, retries ${s.retries}, errors ${s.errors}`;
  });
  console.log(`[${mins} min] ${parts.join(" | ")}`);
}, 60_000);

const rangeText = BELOW
  ? `older than ${BELOW_SCAN}, installs ${INSTALLS.map((d) => `${d} (ids < ${BELOW[d]})`).join(", ")}`
  : `since ${SINCE_ISO}, installs ${INSTALLS.join(", ")}`;
console.log(`bounce-folder-scan: ${rangeText}, ${SHARDS} slices x ${WALKERS} walkers, pace ${PACE} ms${MAX_PAGES < Infinity ? `, max ${MAX_PAGES} pages a slice` : ""}${RESUME ? " (resume)" : ""}`);

await Promise.all(
  INSTALLS.map(async (dom) => {
    const st = stats[dom];
    try {
      if (!state.installs[dom]) {
        state.installs[dom] = await plan(dom, st);
        saveState();
        const p = state.installs[dom];
        if (p.empty) console.log(`${dom}: no bounces ${BELOW ? `below id ${p.below}` : "at all"}`);
        else if (BELOW) console.log(`${dom}: ids below ${p.below}: top id ${p.topId}, down to the first bounce, ${p.shards.length} slice(s)`);
        else console.log(`${dom}: top id ${p.topId}, cutoff id ~${p.lo}, crafted cursor ${p.craftedOk ? "ok" : "NOT ok — one slice"}, ${p.shards.length} slice(s)`);
      }
      // Work queue: each walker takes the next unfinished slice. A slice that
      // fails keeps its cursor (not done) for --resume; the walker moves on.
      const queue = state.installs[dom].shards.filter((x) => !x.done);
      let fatal = null;
      await Promise.all(
        Array.from({ length: Math.min(WALKERS, queue.length) }, async () => {
          while (queue.length && !fatal && !stopping) {
            const sh = queue.shift();
            try {
              await walk(dom, sh, st);
              sh.error = null;
            } catch (e) {
              st.errors++;
              sh.error = e.message;
              console.error(`${dom} slice ${sh.k}: ${e.message} (state kept; --resume continues it)`);
              if (e.fatal) fatal = e;
            }
          }
        })
      );
      if (fatal) throw fatal;
    } catch (e) {
      st.errors++;
      console.error(`${dom}: ${e.message}`);
    }
  })
);
clearInterval(timer);
state.finishedAt = new Date().toISOString();
saveState();

for (const d of INSTALLS) {
  const s = stats[d];
  const inst = state.installs[d];
  const left = inst?.shards?.filter((x) => !x.done).length ?? 0;
  console.log(`${d}: ${s.rows} bounces, ${s.pages} pages, 429s ${s.r429}, retries ${s.retries}, errors ${s.errors}, slices not finished ${left}${s.above ? `, rows above their slice skipped ${s.above}` : ""}`);
}
console.log(`files: ${OUT}`);
