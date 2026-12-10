#!/usr/bin/env node
// bounce-recovery-load.mjs — loads bounce-folder-scan output into
// bounce_recovery (migration 150): one row per (install, lead address) with the
// latest bounce there, its verdict and evidence, and the address's class
// across every install ('out' = a hard bounce anywhere, any date; otherwise
// 'recheck'). Writes nothing without --commit.
//
// Usage:
//   node --env-file=.env.local scripts/bounce-recovery-load.mjs <scanDir> [<scanDir> ...] [--commit]
//
// Verdicts: the scan sorted each bounce from its FULL text but saved only the
// first 6,000 characters. Every saved bounce is sorted again here with today's
// rules, so rule updates apply (e.g. Microsoft 5.7.237 -> sender), EXCEPT that
// a bounce the scan called 'hard' stays 'hard': on 2026-12-10, re-sorting the
// shorter copy with unchanged rules turned 103 of 324,393 hard bounces into
// 'group' (the NDR named the lead only past 6,000 characters). Hard always
// wins, so a dead address can't come back through this loader.
//
// Writes: one transaction per 2,000 rows (BEGIN; SET LOCAL statement_timeout),
// retried on transient errors. Safe to re-run and to load folders in any order:
//   - the latest-bounce fields move only to a NEWER bounce;
//   - bounces keeps the higher count seen;
//   - address_class only moves recheck -> out, never back;
//   - bounce_scan_state.last_reply_id (per install) is only ever raised.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import pg from "pg";
import { classifyBounce } from "./bounce-worker.mjs";

const argv = process.argv.slice(2);
const COMMIT = argv.includes("--commit");
const DIRS = argv.filter((a) => a !== "--commit");
const die = (m) => {
  console.error(`bounce-recovery-load: ${m}`);
  process.exit(1);
};
if (DIRS.length === 0 || DIRS.some((d) => d.startsWith("--"))) {
  die("usage: bounce-recovery-load.mjs <scanDir> [<scanDir> ...] [--commit]");
}
for (const d of DIRS) if (!fs.existsSync(path.join(d, "state.json"))) die(`${d} is not a bounce-folder-scan folder (no state.json)`);

const BATCH = 2000;
const EVIDENCE_MAX = 200;
const EMAIL_OK = /^[^\s@]+@[^\s@]+$/;
const VERDICTS = new Set(["sender", "gateway", "group", "policy", "hard", "unknown"]);
const inc = (o, k, n = 1) => (o[k] = (o[k] ?? 0) + n);

async function* rows() {
  for (const d of DIRS) {
    const files = fs.readdirSync(d).filter((f) => f.endsWith(".jsonl") || f.endsWith(".jsonl.gz")).sort();
    for (const f of files) {
      const raw = fs.createReadStream(path.join(d, f));
      const input = f.endsWith(".gz") ? raw.pipe(zlib.createGunzip()) : raw;
      const rl = readline.createInterface({ input, crlfDelay: Infinity });
      for await (const l of rl) if (l) yield JSON.parse(l);
    }
  }
}

// ─── Read: de-duplicate, sort with today's rules (hard wins), keep the latest ─
const seen = {}; // install -> Set(reply id)
const maxId = {}; // install -> highest reply id seen (any row)
const latest = new Map(); // "install|email" -> latest bounce
const hardEmails = new Set();
const stats = { rows: 0, duplicates: 0, noEmail: 0, badEmail: 0, noDate: 0, movedByTodaysRules: {}, hardKept: 0 };
for await (const r of rows()) {
  stats.rows++;
  const s = (seen[r.i] ??= new Set());
  if (s.has(r.id)) {
    stats.duplicates++;
    continue;
  }
  s.add(r.id);
  if (Number.isSafeInteger(r.id) && r.id > (maxId[r.i] ?? -1)) maxId[r.i] = r.id;
  const em = typeof r.em === "string" ? r.em.trim().toLowerCase() : "";
  if (!em) {
    stats.noEmail++;
    continue;
  }
  if (!EMAIL_OK.test(em)) {
    stats.badEmail++;
    continue;
  }
  const c = classifyBounce(r.ndr ?? "", em);
  let v = c.type;
  let m = c.matched ?? null;
  if (r.v === "hard" && v !== "hard") {
    v = "hard"; // the scan saw the full text: keep its hard verdict
    m = r.m ?? m;
    stats.hardKept++;
  } else if (v !== r.v) inc(stats.movedByTodaysRules, `${r.v} -> ${v}`);
  if (!VERDICTS.has(v)) die(`unexpected verdict ${v}`);
  if (v === "hard") hardEmails.add(em);
  const ms = Date.parse(r.d);
  if (!Number.isFinite(ms)) {
    stats.noDate++;
    continue;
  }
  const k = `${r.i}|${em}`;
  const L = latest.get(k);
  const row = { ms, id: r.id, v, m, lid: r.lid ?? null, cid: r.cid ?? null, sid: r.sid ?? null, ls: r.ls ?? null };
  if (!L) latest.set(k, { ...row, n: 1 });
  else {
    L.n++;
    if (ms > L.ms || (ms === L.ms && r.id > L.id)) Object.assign(L, row);
  }
}

// ─── Summary ─────────────────────────────────────────────────────────────────
const perInstall = {};
for (const [k, L] of latest) {
  const bar = k.indexOf("|");
  const p = (perInstall[k.slice(0, bar)] ??= { addresses: 0, out: 0, recheck: 0, verdict: {} });
  p.addresses++;
  p[hardEmails.has(k.slice(bar + 1)) ? "out" : "recheck"]++;
  inc(p.verdict, L.v);
}
console.log(JSON.stringify({ ...stats, addresses: latest.size, distinctEmails: new Set([...latest.keys()].map((k) => k.slice(k.indexOf("|") + 1))).size, outEmails: hardEmails.size, perInstall, maxReplyId: maxId }, null, 1));
if (!COMMIT) {
  console.log("dry run: nothing written (add --commit to write)");
  process.exit(0);
}

// ─── Write ───────────────────────────────────────────────────────────────────
if (!process.env.DATABASE_URL) die("DATABASE_URL is not set");
const target = new URL(process.env.DATABASE_URL);
console.log(`writing to ${target.hostname}:${target.port || 5432}${target.pathname}`);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
pool.on("error", () => {});
const TRANSIENT = /deadlock|serializ|statement timeout|terminat|ECONNRESET|Connection terminated|timeout/i;
async function tx(fn) {
  for (let attempt = 1; ; attempt++) {
    const cl = await pool.connect();
    try {
      await cl.query("BEGIN");
      await cl.query("SET LOCAL statement_timeout = '120s'");
      const out = await fn(cl);
      await cl.query("COMMIT");
      return out;
    } catch (e) {
      await cl.query("ROLLBACK").catch(() => {});
      if (attempt >= 3 || !TRANSIENT.test(String(e.message))) throw e;
      await new Promise((res) => setTimeout(res, 5000 * attempt));
    } finally {
      cl.release();
    }
  }
}
const [{ ok }] = (await pool.query("SELECT to_regclass('public.bounce_recovery') IS NOT NULL AND to_regclass('public.bounce_scan_state') IS NOT NULL AS ok")).rows;
if (!ok) die("bounce_recovery / bounce_scan_state are missing: apply migration 150 first");

const NEWER = "(EXCLUDED.last_bounced_at, EXCLUDED.last_reply_id) > (b.last_bounced_at, b.last_reply_id)";
const take = (col) => `${col} = CASE WHEN ${NEWER} THEN EXCLUDED.${col} ELSE b.${col} END`;
const UPSERT = `
  INSERT INTO bounce_recovery AS b (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, bounces,
                                    verdict, evidence, campaign_id, sender_email_id, bison_status, address_class)
  SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::bigint[], $5::timestamptz[], $6::int[],
                       $7::text[], $8::text[], $9::bigint[], $10::bigint[], $11::text[], $12::text[])
  ON CONFLICT (instance_url, email) DO UPDATE SET
    bison_lead_id = CASE WHEN ${NEWER} THEN COALESCE(EXCLUDED.bison_lead_id, b.bison_lead_id) ELSE b.bison_lead_id END,
    ${["verdict", "evidence", "campaign_id", "sender_email_id", "bison_status", "last_reply_id", "last_bounced_at"].map(take).join(",\n    ")},
    bounces = GREATEST(b.bounces, EXCLUDED.bounces),
    address_class = CASE WHEN b.address_class = 'out' OR EXCLUDED.address_class = 'out' THEN 'out' ELSE 'recheck' END,
    updated_at = now()`;

const all = [...latest.entries()];
let written = 0;
for (let i = 0; i < all.length; i += BATCH) {
  const cols = Array.from({ length: 12 }, () => []);
  for (const [k, L] of all.slice(i, i + BATCH)) {
    const bar = k.indexOf("|");
    const em = k.slice(bar + 1);
    const vals = [k.slice(0, bar), em, L.lid, L.id, new Date(L.ms).toISOString(), L.n, L.v,
      L.m ? String(L.m).slice(0, EVIDENCE_MAX) : null, L.cid, L.sid, L.ls, hardEmails.has(em) ? "out" : "recheck"];
    vals.forEach((v, j) => cols[j].push(v));
  }
  await tx((cl) => cl.query(UPSERT, cols));
  written += cols[0].length;
  if ((i / BATCH) % 50 === 49) console.log(`  ${written} of ${all.length} rows written`);
}
for (const [inst, id] of Object.entries(maxId)) {
  await tx((cl) =>
    cl.query(
      `INSERT INTO bounce_scan_state (instance_url, last_reply_id) VALUES ($1, $2)
       ON CONFLICT (instance_url) DO UPDATE SET last_reply_id = GREATEST(bounce_scan_state.last_reply_id, EXCLUDED.last_reply_id), updated_at = now()`,
      [inst, id]
    )
  );
}
await pool.end();
console.log(`done: ${written} address rows upserted, ${Object.keys(maxId).length} install watermark(s) raised`);
