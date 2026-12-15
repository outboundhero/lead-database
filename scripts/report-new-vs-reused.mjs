#!/usr/bin/env node
// report-new-vs-reused.mjs: A8 v1, the weekly new vs reused report. Within
// the same campaign, do leads new to the database get more replies (and fewer
// bounces) than leads already in it? READ-ONLY: our push records (every
// statement in a read-only transaction) and one Bison read per contact
// (GET /api/leads/{id}). It writes files only, outside the repo; you send
// them on. The rules are in scripts/lib/report-new-vs-reused.mjs.
//
//   node --env-file=.env.local scripts/report-new-vs-reused.mjs [--out <dir>] [--state <dir>] [--tag ABC,XYZ]
//        [--max-reads N] [--rps 2] [--no-bison] [--full-read]
//   node --env-file=.env.local scripts/report-new-vs-reused.mjs --explain
//
// --out        this run's folder (default ~/database-outboundhero-data/a8-report/<UTC date>).
//              Run it again with the same folder to carry on where it stopped:
//              contacts already read there are not read again.
// --state      what lasts between runs (default ~/database-outboundhero-data/a8-report/state):
//              sample.jsonl (the reused sample, drawn once per campaign and never
//              drawn again), seen.json (each placement's last-seen Bison entry)
//              and batch-scans.json (settled batches' new rows, never read again).
// --tag        only these clients (a first run on one client).
// --max-reads  stop the Bison reads after N (a careful first run); the report
//              is written from what was read.
// --rps        Bison reads a second per install (default 2, at most 4).
// --no-bison   our records only: the groups, the funnel, the sample draw; the
//              report uses the reads already in the state.
// --full-read  read every contact, even those whose sequence is over (they
//              are otherwise read again only every 4 weeks).
// --explain    EXPLAIN (GENERIC_PLAN, never ANALYZE) every statement, read nothing else.
//
// Both folders must be outside this public repo (refused otherwise): they
// hold lead ids, Bison ids and client tags. A first SIGINT finishes the reads
// in flight, writes the report from what was read and stops; run it again
// with the same --out to carry on.
//
// Env: DATABASE_URL, EMAILBISON_KEYS (install -> key; not needed with
// --no-bison or --explain). No key, address or contact is printed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { bisonClient, bisonKeys } from "./lib/bounce-recovery-bison.mjs";
import { normInstall } from "./lib/campaign-refill.mjs";
import {
  DEFAULT_RPS, EXCLUDED_SQL, LEAD_CHUNK, MAX_RPS, REMOVED_SQL, STATEMENTS,
  annotate, applyRead, batchMap, BATCHES_SQL, byCampaignCsv, campaignRows, campaignsToDraw, chunks, classify,
  collectCandidates, comparisons, drawSample, funnelCsv, funnelRows, isInside, newUnits, parseSamples, pooledCsv,
  readContacts, readCounts, readJobs, sampleLines, summaryMd, unitsCsv, writeWhole,
} from "./lib/report-new-vs-reused.mjs";

const argv = process.argv.slice(2);
const KNOWN = new Set(["out", "state", "tag", "max-reads", "rps", "no-bison", "full-read", "explain"]);
const BOOL = new Set(["no-bison", "full-read", "explain"]);
const opts = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (!m || !KNOWN.has(m[1])) die(`unknown option ${a}`);
  if (BOOL.has(m[1])) { opts[m[1]] = true; continue; }
  const v = m[2] ?? argv[++i];
  if (v === undefined || v.startsWith("--")) die(`--${m[1]} needs a value`);
  opts[m[1]] = v;
}
function die(msg) {
  console.error(`report-new-vs-reused: ${msg}`);
  process.exit(1);
}
const whole = (name, def, lo, hi) => {
  if (opts[name] === undefined) return def;
  const n = Number(opts[name]);
  if (!Number.isFinite(n) || n < lo || n > hi) die(`--${name} must be a number from ${lo} to ${hi}`);
  return n;
};

const NOW = Date.now();
const DATE = new Date(NOW).toISOString().slice(0, 10);
const HOME_DIR = path.join(os.homedir(), "database-outboundhero-data", "a8-report");
const OUT = path.resolve(opts.out ?? path.join(HOME_DIR, DATE));
const STATE = path.resolve(opts.state ?? path.join(HOME_DIR, "state"));
const TAGS = opts.tag ? new Set(opts.tag.split(",").map((t) => t.trim().toUpperCase()).filter(Boolean)) : null;
const MAX_READS = whole("max-reads", Number.POSITIVE_INFINITY, 0, 10_000_000);
const RPS = whole("rps", DEFAULT_RPS, 0.2, MAX_RPS);
const NO_BISON = opts["no-bison"] === true;
const EXPLAIN = opts.explain === true;

if (!process.env.DATABASE_URL) die("DATABASE_URL is required");
let KEYS = {};
if (!NO_BISON && !EXPLAIN) {
  try { KEYS = bisonKeys(); } catch (e) { die(e.message); }
  if (!Object.keys(KEYS).length) die("EMAILBISON_KEYS is required (or --no-bison to read our records only)");
}

// ── The folders: outside this public repo ───────────────────────────────────
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!EXPLAIN) {
  for (const [name, dir] of [["--out", OUT], ["--state", STATE]]) {
    fs.mkdirSync(dir, { recursive: true });
    if (isInside(dir, repoRoot)) die(`${name} ${dir} is inside the repo (public): use a folder outside it`);
  }
}

// ── The database: one read-only transaction per statement ───────────────────
const dbHost = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch { return ""; } })();
const LOCAL_DB = ["127.0.0.1", "localhost", "[::1]"].includes(dbHost);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: LOCAL_DB ? false : { rejectUnauthorized: false } });
pool.on("error", () => {});
const db = {
  async query(sql, params = []) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN READ ONLY");
      await c.query("SET LOCAL statement_timeout = '60s'");
      const r = await c.query(sql, params);
      await c.query("COMMIT");
      return r;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  },
};

const ts = () => new Date().toISOString().slice(11, 19);
const log = (...m) => console.log(ts(), ...m);
const fmt = (n) => Number(n ?? 0).toLocaleString("en-US");
const readJson = (file, def) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : def);

let stopAsked = false;
process.on("SIGINT", () => {
  if (stopAsked) process.exit(130);
  stopAsked = true;
  log("stopping: finishing the reads in flight, then writing the report (SIGINT again to quit at once)");
});

try {
  if (EXPLAIN) await explain();
  else await report();
} catch (e) {
  console.error(`report-new-vs-reused: ${e?.message ?? e}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

async function explain() {
  for (const [name, sql] of Object.entries(STATEMENTS)) {
    const { rows } = await db.query(`EXPLAIN (GENERIC_PLAN) ${sql}`);
    console.log(`\n== ${name}\n${rows.map((r) => r["QUERY PLAN"]).join("\n")}`);
  }
}

async function report() {
  log(`new vs reused report: ${TAGS ? `clients ${[...TAGS].join(", ")}` : "all clients"}; out ${OUT}`);
  const runFile = path.join(OUT, "run.json");
  const run = readJson(runFile, null) ?? { started_at: new Date(NOW).toISOString() };
  writeWhole(runFile, JSON.stringify({ ...run, last_attempt_at: new Date(NOW).toISOString() }, null, 1) + "\n");
  const runStart = Date.parse(run.started_at);

  // 1. Our records: the batches, the leads that may be new, and their groups.
  const batches = batchMap((await db.query(BATCHES_SQL)).rows);
  log(`batches: ${fmt(batches.size)}`);
  const scansFile = path.join(STATE, "batch-scans.json");
  const cache = readJson(scansFile, {});
  const { candidates, scans, read: scanned } = await collectCandidates(db, batches, { tags: TAGS, cache, now: NOW });
  writeWhole(scansFile, JSON.stringify({ ...cache, ...scans }) + "\n");
  log(`leads that may be new: ${fmt(candidates.size)} (${fmt(scanned)} batch(es) read for marked rows; the rest from the cache)`);

  const newList = [];
  const recs = [];
  const ids = [...candidates.keys()];
  for (const part of chunks(ids, 5 * LEAD_CHUNK)) {
    const { byLead, leads } = await classify(db, part, { batches, tagsOf: (id) => candidates.get(id) });
    for (const id of part) {
      for (const rec of byLead.get(id) ?? []) {
        if (rec.group !== "new") continue;
        recs.push(rec);
        for (const u of newUnits(id, rec, leads.get(id) ?? null, batches)) newList.push(u);
      }
    }
  }
  log(`new: ${fmt(recs.length)} lead(s) for a client, ${fmt(newList.filter((u) => u.state === "placed").length)} placement(s), ${fmt(newList.filter((u) => u.state === "waiting").length)} waiting at the cap`);

  // 2. The reused sample: drawn once per campaign with a new lead placed or waiting, recorded, never drawn again.
  const sampleFile = path.join(STATE, "sample.jsonl");
  const samples = parseSamples(fs.existsSync(sampleFile) ? fs.readFileSync(sampleFile, "utf8") : "");
  for (const { campaign, tag } of campaignsToDraw(newList, samples)) {
    const drawn = await drawSample(db, { tag, campaign, batches, now: NOW });
    fs.appendFileSync(sampleFile, sampleLines(drawn));
    samples.set(campaign, drawn);
    log(`sample drawn for ${tag} ${campaign}: ${fmt(drawn.members.length)} reused contact(s) of ${fmt(drawn.header.frame_leads)} in its batches`);
  }
  const campaignsInScope = new Set(newList.map((u) => u.campaign));
  const samplesInScope = new Map([...samples].filter(([, s]) => campaignsInScope.has(s.header.campaign) && (!TAGS || TAGS.has(s.header.tag))));
  const sampleList = [...samplesInScope.values()].flatMap((s) => s.members);
  const units = [...newList, ...sampleList];

  // 3. Bison: one read per contact and install; resumable from this folder's reads.
  const seenFile = path.join(STATE, "seen.json");
  const seen = readJson(seenFile, {});
  const readsFile = path.join(OUT, "reads.jsonl");
  const priorReads = fs.existsSync(readsFile)
    ? fs.readFileSync(readsFile, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];
  const done = new Set(priorReads.filter(readCounts).map((r) => `${r.inst}#${r.id}`));
  const jobs = readJobs(units, seen, { now: NOW, full: opts["full-read"] === true });
  if (NO_BISON) {
    log(`Bison: not read (--no-bison); ${fmt(jobs.length)} contact(s) would be read`);
  } else {
    const client = bisonClient({ keys: KEYS });
    const missing = [...new Set(jobs.map((j) => j.inst))].filter((i) => !KEYS[i]);
    if (missing.length) log(`no Bison key for ${missing.join(", ")}: those contacts can't be read`);
    if (done.size) log(`resuming: ${fmt(jobs.filter((j) => done.has(j.key)).length)} contact(s) already read in this folder`);
    log(`Bison: ${fmt(jobs.filter((j) => !done.has(j.key)).length)} contact(s) to read at ${RPS} a second per install`);
    const fd = fs.openSync(readsFile, "a");
    let n = 0;
    const stats = await readContacts(jobs, {
      client, rps: RPS, maxReads: MAX_READS, done, shouldStop: () => stopAsked,
      onRead: (r) => {
        fs.writeSync(fd, JSON.stringify(r) + "\n");
        if (++n % 500 === 0) log(`  read ${fmt(n)}`);
      },
    });
    fs.closeSync(fd);
    log(`Bison: read ${fmt(stats.read)} (${fmt(stats.ok)} found, ${fmt(stats.gone)} no such contact, ${fmt(stats.failed)} failed)${stats.stopped ? "; stopped before the end: run again with the same --out to carry on" : ""}`);
    if (stats.refused.length) log(`Bison refused the key of ${stats.refused.join(", ")}: those reads stopped`);
  }

  // 4. Every read of this folder, applied to each placement's record (a read older than the record changes nothing).
  const reads = fs.existsSync(readsFile)
    ? fs.readFileSync(readsFile, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];
  const unitsByJob = new Map();
  for (const u of units) {
    if (u.state !== "placed" || !u.bison_id) continue;
    const k = `${u.inst}#${u.bison_id}`;
    if (!unitsByJob.has(k)) unitsByJob.set(k, []);
    unitsByJob.get(k).push(u);
  }
  for (const r of reads) for (const u of unitsByJob.get(`${r.inst}#${r.id}`) ?? []) seen[u.key] = applyRead(seen[u.key], r, u.cid);
  writeWhole(seenFile, JSON.stringify(seen) + "\n");

  // 5. For the contacts Bison no longer lists: the trim's or the swap's removals, and ReplyRouter's exclusions.
  const goneUnits = units.filter((u) => seen[u.key]?.ever && !seen[u.key]?.in_now);
  const removals = new Map();
  const excluded = new Map();
  if (goneUnits.length) {
    const insts = [...new Set(goneUnits.map((u) => u.inst))];
    const cids = [...new Set(goneUnits.map((u) => u.cid))];
    const wanted = new Set(goneUnits.map((u) => u.campaign));
    for (const r of (await db.query(REMOVED_SQL, [insts, cids])).rows) {
      const key = `${normInstall(r.instance_url)}#${r.campaign_id}`;
      if (!wanted.has(key)) continue;
      const k = `${key}#${r.bison_lead_id}`;
      if (!removals.has(k)) removals.set(k, []);
      removals.get(k).push({ reason: r.reason, at: new Date(r.created_at).toISOString() });
    }
    for (const part of chunks([...new Set(goneUnits.map((u) => u.email).filter(Boolean))], LEAD_CHUNK)) {
      for (const r of (await db.query(EXCLUDED_SQL, [part])).rows) excluded.set(String(r.email).toLowerCase(), { blocked: r.blocked, changed_at: new Date(r.changed_at).toISOString() });
    }
  }

  // 6. The report.
  const annotated = annotate(units, seen, { removals, excluded, runStart });
  const pooled = comparisons(annotated);
  const rows = campaignRows(annotated);
  const funnel = funnelRows(recs);
  const scope = TAGS ? `clients ${[...TAGS].join(", ")}` : "all clients";
  const runInfo = { date: DATE, scope, started_at: run.started_at, written_at: new Date().toISOString() };
  writeWhole(path.join(OUT, "by-campaign.csv"), byCampaignCsv(rows));
  writeWhole(path.join(OUT, "pooled.csv"), pooledCsv(pooled));
  writeWhole(path.join(OUT, "funnel.csv"), funnelCsv(funnel));
  writeWhole(path.join(OUT, "units.csv"), unitsCsv(annotated));
  writeWhole(path.join(OUT, "summary.md"), summaryMd({ run: runInfo, pooled, units: annotated, samples: samplesInScope }));
  writeWhole(path.join(OUT, "summary.json"), JSON.stringify({
    run: runInfo,
    totals: {
      new_units: newList.length, sample_units: sampleList.length, reads_in_folder: reads.length,
      campaigns: campaignsInScope.size, sampled_campaigns: sampleList.length ? new Set(sampleList.map((u) => u.campaign)).size : 0,
    },
    pooled, by_campaign: rows, funnel,
    samples: [...samplesInScope.values()].map((s) => s.header),
  }, null, 1) + "\n");
  if (fs.existsSync(sampleFile)) fs.copyFileSync(sampleFile, path.join(OUT, "sample.jsonl"));
  writeWhole(path.join(OUT, "snapshot.jsonl"), Object.entries(seen).map(([key, v]) => JSON.stringify({ key, ...v })).join("\n") + "\n");
  log(`written: ${OUT} (summary.md, by-campaign.csv, pooled.csv, funnel.csv, units.csv, summary.json, sample.jsonl, snapshot.jsonl, reads.jsonl)`);
}
