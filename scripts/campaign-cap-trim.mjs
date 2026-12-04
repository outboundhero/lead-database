#!/usr/bin/env node
// campaign-cap-trim.mjs: the 50K cap, step 2. Takes the excess out of every
// campaign over the cap that can still send: contacts never emailed in that
// campaign, newest lead first, until the campaign is at the cap. Every contact
// taken out is recorded in campaign_cap_backlog (migration 145), for the refill
// (step 3) to put back first. A person runs it; nothing runs on its own.
//
//   node scripts/campaign-cap-trim.mjs --dry-run [--tag=ABC,XYZ] [--instance=app.outboundhero.co]
//                                                [--campaign=app.outboundhero.co#1234] [--sample-pages=2]
//   node scripts/campaign-cap-trim.mjs --confirm=<plan id> [--only=app.outboundhero.co#1234] [--max=100]
//                                                [--lanes=2] [--rps=4] [--per-call=100] [--watchdog=0]
//   node scripts/campaign-cap-trim.mjs --status=<plan id>
//
// --dry-run   The plan. Reads Bison's campaign lists (or the named campaigns)
//             and, for each campaign over the cap: planned with its excess
//             (total_leads minus the cap), or skipped with why (finished or
//             archived, Nurture: ReplyRouter's, no client, not on the client's
//             installs, trimmed in the last hour, the client's ReplyRouter hard
//             reset still running). It reads the newest contacts of each planned
//             campaign (two pages by default) and says how many of them would go.
//             Writes the plan and prints its id. Removes nothing. Works with the
//             cap's switch off (its limit is the switch's, else 50,000).
// --confirm   The real run, naming a plan: made in the last 24 hours (or already
//             started, for up to 7 days: run it again to carry on), the switch
//             ON with the plan's limit, and REPLYROUTER_URL + HARD_RESET_FEED_KEY
//             set. One real run at a time (a worker_locks lease). Per campaign:
//             the client's hard reset is read again (running = skipped), the
//             campaign is read again (finished, archived or renamed = skipped),
//             and it takes out at most the plan's excess and at most the live
//             excess. It walks the campaign's lead list newest first (Bison's
//             cursor, 15 a page) and removes the contacts that may go (see
//             scripts/lib/campaign-cap-trim.mjs) in calls of up to 100, within
//             seconds of reading them. Each contact's row is written as
//             'removing' before the call and 'waiting' once Bison says it is out;
//             a run cut off in between reads those contacts live next time.
//             After the first removal in a campaign it reads two removed contacts
//             live: if Bison still has them in the campaign, that campaign stops.
//             --max stops the run after that many contacts (a careful first
//             run); --only works only those campaigns of the plan.
// --status    The plan and where each campaign stands. Reads only.
//
// Bison 429s hard under sustained load: a 429 is an instruction to wait (its
// Retry-After, else 45 s), for every lane on that install. Each install is its
// own server; --rps is per install (default 4), --lanes campaigns at once per
// install (default 2). A first SIGINT/SIGTERM (or --watchdog=<minutes>) lets
// each campaign finish its current call, write it down and stop; run the same
// --confirm again to carry on.
//
// Env: DATABASE_URL, EMAILBISON_KEYS (install -> key), and for a real run
// REPLYROUTER_URL + HARD_RESET_FEED_KEY. No key, address or contact is printed.

import os from "node:os";
import pg from "pg";
import { randomUUID } from "node:crypto";
import dotenv from "dotenv";
import { campaignTotal, readCapSettings } from "./lib/campaign-cap.mjs";
import {
  FLUSH_AFTER_MS, PER_CALL_MAX, RECENT_MINUTES, TRIM_LEASE_KEY,
  campaignPlan, confirmRefusal, deletePositions, isNurtureName, leadCursor, openResets, pickVerdict,
  resetFeedConfig, standing, trimTarget,
} from "./lib/campaign-cap-trim.mjs";
import { campaignTag, FINISHED_CAMPAIGN_STATUSES } from "./lib/push-attach.mjs";
dotenv.config({ path: new URL("../.env.local", import.meta.url).pathname, quiet: true });

const argv = process.argv.slice(2);
const flag = (n) => {
  const h = argv.find((a) => a === `--${n}` || a.startsWith(`--${n}=`));
  return h ? (h.includes("=") ? h.slice(h.indexOf("=") + 1) : true) : undefined;
};
const num = (v, d) => (v !== undefined && v !== true && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const list = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const ts = () => new Date().toISOString().slice(11, 19);
const log = (...m) => console.log(ts(), ...m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Number(n ?? 0).toLocaleString("en-US");
const shortInst = (inst) => String(inst).split(".").slice(-2)[0];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAMPAIGN_RE = /^([a-z0-9.-]+)#(\d+)$/i;

const DRY = flag("dry-run") === true;
const CONFIRM = typeof flag("confirm") === "string" ? flag("confirm").trim() : null;
const STATUS = typeof flag("status") === "string" ? flag("status").trim() : null;
if ([DRY, !!CONFIRM, !!STATUS].filter(Boolean).length !== 1) {
  console.error("One of: --dry-run (make a plan), --confirm=<plan id> (carry it out), --status=<plan id> (where it stands)");
  process.exit(1);
}
const TAGS = [...new Set(list(flag("tag")).map((t) => t.toUpperCase()))];
const INSTANCE = typeof flag("instance") === "string" ? flag("instance").trim().toLowerCase() : null;
const CAMPAIGNS = list(flag("campaign"));
const ONLY = list(flag("only"));
for (const c of [...CAMPAIGNS, ...ONLY]) {
  if (!CAMPAIGN_RE.test(c)) { console.error(`"${c}" is not <install>#<campaign id>`); process.exit(1); }
}
if (!DRY && (TAGS.length || INSTANCE || CAMPAIGNS.length)) {
  console.error("--tag, --instance and --campaign shape a plan: use them with --dry-run (a real run takes --only)");
  process.exit(1);
}
const SAMPLE_PAGES = Math.max(0, Math.min(10, Math.floor(num(flag("sample-pages"), 2))));
const MAX = flag("max") !== undefined ? Math.max(0, Math.floor(num(flag("max"), 0))) : Number.POSITIVE_INFINITY;
const LANES = Math.max(1, Math.min(4, Math.floor(num(flag("lanes"), 2))));
const RPS = Math.max(0.5, Math.min(16, num(flag("rps"), 4)));
const PER_CALL = Math.max(15, Math.min(PER_CALL_MAX, Math.floor(num(flag("per-call"), PER_CALL_MAX))));
const WATCHDOG_MIN = Math.max(0, num(flag("watchdog"), 0));
const BY = typeof flag("by") === "string" ? flag("by") : os.userInfo().username;

if (!process.env.DATABASE_URL) { console.error("DATABASE_URL is required"); process.exit(1); }
let KEYS = {};
try { KEYS = process.env.EMAILBISON_KEYS ? JSON.parse(process.env.EMAILBISON_KEYS) : {}; } catch { KEYS = {}; }
if (!STATUS && !Object.keys(KEYS).length) { console.error("EMAILBISON_KEYS is required"); process.exit(1); }
const FEED = resetFeedConfig(process.env);

const dbHost = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch { return ""; } })();
const LOCAL_DB = ["127.0.0.1", "localhost", "[::1]"].includes(dbHost);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6, ssl: LOCAL_DB ? false : { rejectUnauthorized: false } });
pool.on("error", (e) => log("database connection error:", e.message));
const q = (s, p = []) => pool.query(s, p);
/** One transaction, with its own statement timeout (never a session-level SET: the pooler). */
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL statement_timeout = '60s'");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ── Bison ────────────────────────────────────────────────────────────────────

const stats = { calls: 0, waits: 0 };
class Gate {
  constructor(rps) { this.gap = 1000 / rps; this.next = 0; this.pausedUntil = 0; }
  async take() {
    const now = Date.now();
    const t = Math.max(now, this.next, this.pausedUntil);
    this.next = t + this.gap;
    if (t > now) await sleep(t - now);
  }
  pause(ms) { this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms); }
}
const gates = new Map();
const gateOf = (inst) => { if (!gates.has(inst)) gates.set(inst, new Gate(RPS)); return gates.get(inst); };
const waitFor = (res) => {
  const ra = Number(res?.headers?.get?.("retry-after"));
  return Number.isFinite(ra) && ra > 0 ? Math.min(ra, 300) * 1000 : 45_000;
};

/** One call, waiting out 429s (every lane on the install waits). Never throws. */
async function bison(inst, method, path, body = null, timeoutMs = 45_000) {
  const key = KEYS[inst];
  if (!key) return { status: 0, json: null, text: "", error: `no API key for ${inst}` };
  for (let waits = 0; ; waits++) {
    await gateOf(inst).take();
    let res;
    let text = "";
    try {
      res = await fetch(`https://${inst}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      stats.calls++;
      return { status: 0, json: null, text: "", error: e?.name === "TimeoutError" ? "timed out" : String(e?.cause?.code ?? e?.message ?? "network error") };
    }
    stats.calls++;
    if (res.status === 429 && waits < 12) {
      const ms = waitFor(res);
      stats.waits++;
      gateOf(inst).pause(ms);
      log(`  429 from ${shortInst(inst)}: waiting ${Math.round(ms / 1000)}s`);
      await sleep(ms);
      continue;
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, error: null };
  }
}
const okJson = (r) => r.status >= 200 && r.status < 300 && r.json && typeof r.json === "object";
const describe = (r) => (r.status ? `HTTP ${r.status}${r.text ? `: ${r.text.slice(0, 160).replace(/\s+/g, " ")}` : ""}` : r.error ?? "no answer");

/** A GET, tried again on a network error, a timeout or a 5xx (never on a 4xx). */
async function bisonGet(inst, path) {
  for (let a = 1; ; a++) {
    const r = await bison(inst, "GET", path);
    if (okJson(r) || (r.status >= 400 && r.status < 500 && r.status !== 408) || a >= 5) return r;
    await sleep(2000 * 2 ** (a - 1));
  }
}

/** Every campaign on an install (or the ones a search finds): all pages, or throws (a short list must never look complete). */
async function listCampaigns(inst, search = null) {
  const path = (p) => `/api/campaigns?page=${p}${search ? `&search=${encodeURIComponent(search)}` : ""}`;
  const first = await bisonGet(inst, path(1));
  if (!okJson(first) || !Array.isArray(first.json.data)) throw new Error(`${inst}: campaigns page 1: ${describe(first)}`);
  const last = Math.max(1, Number(first.json.meta?.last_page ?? 1) || 1);
  const rows = [...first.json.data];
  const pages = Array.from({ length: last - 1 }, (_, i) => i + 2);
  await Promise.all(Array.from({ length: Math.min(4, pages.length) }, async () => {
    for (let p = pages.shift(); p !== undefined; p = pages.shift()) {
      const r = await bisonGet(inst, path(p));
      if (!okJson(r) || !Array.isArray(r.json.data)) throw new Error(`${inst}: campaigns page ${p}: ${describe(r)}`);
      rows.push(...r.json.data);
    }
  }));
  return rows;
}

// ── The plan ─────────────────────────────────────────────────────────────────

async function dryRun() {
  const cap = await readCapSettings(pool);
  const limit = cap.limit;
  const clients = new Map((await q(
    `SELECT upper(btrim(tag)) AS tag, b2b_instance, b2c_instance FROM client_tags WHERE tag IS NOT NULL`)).rows.map((r) => [r.tag, r]));
  if (INSTANCE && !KEYS[INSTANCE]) { console.error(`No API key for ${INSTANCE}`); process.exitCode = 1; return; }
  const installs = Object.keys(KEYS).filter((i) => !INSTANCE || i === INSTANCE);

  // 1. The campaigns.
  /** @type {Array<{ inst: string, c: any }>} */
  const seen = [];
  if (CAMPAIGNS.length) {
    for (const spec of CAMPAIGNS) {
      const [, inst, id] = CAMPAIGN_RE.exec(spec);
      if (!KEYS[inst.toLowerCase()]) { console.error(`No API key for ${inst}`); process.exitCode = 1; return; }
      const r = await bisonGet(inst.toLowerCase(), `/api/campaigns/${id}`);
      if (!okJson(r)) { console.error(`${spec}: ${describe(r)}`); process.exitCode = 1; return; }
      seen.push({ inst: inst.toLowerCase(), c: r.json.data ?? r.json });
    }
  } else {
    await Promise.all(installs.map(async (inst) => {
      if (TAGS.length) {
        for (const tag of TAGS) {
          for (const c of await listCampaigns(inst, tag)) if (campaignTag(c?.name) === tag) seen.push({ inst, c });
        }
      } else {
        for (const c of await listCampaigns(inst)) seen.push({ inst, c });
      }
    }));
  }
  const byKey = new Map();
  for (const s of seen) byKey.set(`${s.inst}#${s.c?.id}`, s);

  // 2. Over the cap: planned or skipped.
  const rows = [];
  for (const [k, { inst, c }] of byKey) {
    const p = campaignPlan(c, { limit, install: inst, clients });
    if (!p) continue;
    rows.push({
      key: k, inst, id: String(c.id), name: String(c.name ?? ""), status: String(c.status ?? ""), tag: p.tag,
      total: Number(c.total_leads), emailed: Number.isFinite(Number(c.total_leads_contacted)) ? Number(c.total_leads_contacted) : null,
      planned: p.plan ? p.excess : 0, why: p.plan ? null : p.why, sample: null,
    });
  }
  const notOver = byKey.size - rows.length;

  // 3. Not a campaign the trim touched in the last hour (Bison's count may still trail it).
  const planned = () => rows.filter((r) => r.planned > 0);
  if (planned().length) {
    const recent = new Set((await q(
      `SELECT DISTINCT instance_url || '#' || campaign_id AS k FROM campaign_cap_trims
        WHERE updated_at > now() - make_interval(mins => $1) AND (status = 'running' OR removed > 0)`, [RECENT_MINUTES])).rows.map((r) => r.k));
    for (const r of planned()) if (recent.has(r.key)) Object.assign(r, { planned: 0, why: `trimmed in the last ${RECENT_MINUTES} minutes: plan it again later` });
  }

  // 4. No client whose ReplyRouter hard reset is still running.
  let resetFeed = false;
  if (FEED.ok) {
    resetFeed = true;
    for (const tag of [...new Set(planned().map((r) => r.tag))]) {
      let why = null;
      try {
        const open = await openResets(FEED, tag);
        if (open.length) why = `ReplyRouter hard reset running for ${tag} (#${open.map((o) => o.resetId).join(", #")})`;
      } catch (e) {
        resetFeed = false;
        why = `ReplyRouter's hard-reset status could not be read (${e.message})`;
      }
      if (why) for (const r of planned()) if (r.tag === tag) Object.assign(r, { planned: 0, why });
    }
  }

  // 5. A look at each planned campaign's newest contacts.
  for (const r of planned()) {
    const s = { pages: 0, read: 0, would_go: 0, kept: {}, first_ids: [], error: null };
    let from = null;
    for (let p = 0; p < SAMPLE_PAGES; p++) {
      const res = await bisonGet(r.inst, `/api/campaigns/${r.id}/leads?pagination_type=cursor${from ? `&cursor=${leadCursor(from)}` : ""}`);
      if (!okJson(res) || !Array.isArray(res.json.data)) { s.error = describe(res); break; }
      s.pages++;
      for (const row of res.json.data) {
        s.read++;
        const v = pickVerdict(row, r.id);
        if (v.pick) { s.would_go++; if (s.first_ids.length < 5) s.first_ids.push(row.id); } else s.kept[v.why] = (s.kept[v.why] ?? 0) + 1;
      }
      const lastId = Number(res.json.data.at(-1)?.id);
      if (!res.json.meta?.next_cursor || !Number.isSafeInteger(lastId)) break;
      from = lastId;
    }
    r.sample = s;
  }

  // 6. Write it.
  rows.sort((a, b) => b.planned - a.planned || b.total - a.total);
  const go = planned();
  const id = await tx(async (c) => {
    const { rows: [run] } = await c.query(
      `INSERT INTO campaign_cap_trim_runs (cap_limit, scope, planned, planned_leads, reset_feed, run_by)
       VALUES ($1, $2::jsonb, $3, $4, $5, $6) RETURNING id`,
      [limit, JSON.stringify({ tags: TAGS, instance: INSTANCE, campaigns: CAMPAIGNS }), go.length,
        go.reduce((n, r) => n + r.planned, 0), resetFeed, BY]);
    if (rows.length) {
      await c.query(
        `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, campaign_name, campaign_status, client_tag,
                                         total_at_plan, emailed_at_plan, planned, status, why, sample)
         SELECT $1, x.inst, x.id, x.name, x.status, x.tag, x.total, x.emailed, x.planned,
                CASE WHEN x.planned > 0 THEN 'planned' ELSE 'skipped' END, x.why, x.sample
           FROM jsonb_to_recordset($2::jsonb) AS x(inst text, id text, name text, status text, tag text, total int, emailed int,
                                                     planned int, why text, sample jsonb)`,
        [run.id, JSON.stringify(rows)]);
    }
    return run.id;
  });

  // 7. Say it.
  log(`plan ${id}: the cap is ${fmt(limit)} (switch ${cap.enabled ? "ON" : "off"}); ` +
      `${byKey.size} campaign(s) read, ${notOver} at or under the cap`);
  log(`${go.length} campaign(s) planned, ${fmt(go.reduce((n, r) => n + r.planned, 0))} contact(s) to take out`);
  for (const r of go) {
    const s = r.sample;
    const look = s?.error ? `newest contacts unreadable (${s.error})` : s ? `newest ${s.read}: ${s.would_go} would go` : "";
    log(`  ${shortInst(r.inst).padEnd(16)} #${r.id.padEnd(6)} ${String(r.tag).padEnd(8)} ${r.status.padEnd(8)} ` +
        `${fmt(r.total).padStart(9)} in, ${r.emailed == null ? "?" : fmt(r.emailed)} emailed, take out ${fmt(r.planned)} · ${look}`);
  }
  const skipped = rows.filter((r) => !(r.planned > 0));
  if (skipped.length) {
    log(`${skipped.length} campaign(s) over the cap left alone:`);
    for (const r of skipped) log(`  ${shortInst(r.inst).padEnd(16)} #${r.id.padEnd(6)} ${fmt(r.total).padStart(9)} in: ${r.why}`);
  }
  if (!FEED.ok) log(`ReplyRouter's hard-reset status was NOT read (${FEED.missing.join(", ")} not set): the real run needs it`);
  else if (!resetFeed) log("ReplyRouter's hard-reset status could not be read for every client (see above)");
  if (!cap.enabled) log("The cap's switch is off: the real run needs it on, with the same limit");
  if (go.length) {
    console.log(`plan id: ${id}`);
    console.log(`real run (within 24 hours): node scripts/campaign-cap-trim.mjs --confirm=${id}`);
  }
}

// ── The real run ─────────────────────────────────────────────────────────────

const LOCK_OWNER = randomUUID();
let stopping = false;
let stopWhy = null;
const stopNow = (why) => { if (!stopping) { stopping = true; stopWhy = why; log(`stopping (${why}): each campaign finishes its current call`); } };

/** Contacts a cut-off run left 'removing' in this campaign: read live and settled. */
async function settleRemoving(t) {
  const { rows } = await q(
    `SELECT id, trim_id, bison_lead_id FROM campaign_cap_backlog
      WHERE instance_url = $1 AND campaign_id = $2 AND status = 'removing' ORDER BY id`, [t.instance_url, t.campaign_id]);
  if (!rows.length) return { out: 0, in: 0, open: 0 };
  const out = [];
  const stillIn = [];
  const gone = [];
  let open = 0;
  for (const r of rows) {
    const res = await bisonGet(t.instance_url, `/api/leads/${r.bison_lead_id}`);
    if (res.status === 404) { gone.push(r); continue; }
    const s = okJson(res) ? standing(res.json, t.campaign_id) : "unreadable";
    if (s === "unreadable") open++;
    else if (s === "in_sequence") stillIn.push(r);
    else out.push(r);
  }
  await tx(async (c) => {
    if (out.length) {
      await c.query(`UPDATE campaign_cap_backlog SET status = 'waiting', removed_at = now() WHERE id = ANY($1::bigint[]) AND status = 'removing'`,
        [out.map((r) => r.id)]);
      const per = new Map();
      for (const r of out) per.set(String(r.trim_id), (per.get(String(r.trim_id)) ?? 0) + 1);
      await c.query(
        `UPDATE campaign_cap_trims t SET removed = t.removed + x.n, updated_at = now()
           FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, n int) WHERE t.id = x.id`,
        [JSON.stringify([...per].map(([id, n]) => ({ id: Number(id), n })))]);
    }
    if (stillIn.length) await c.query(`DELETE FROM campaign_cap_backlog WHERE id = ANY($1::bigint[]) AND status = 'removing'`, [stillIn.map((r) => r.id)]);
    if (gone.length) {
      await c.query(`UPDATE campaign_cap_backlog SET status = 'dropped', dropped_at = now(), dropped_why = 'no longer on the install'
                      WHERE id = ANY($1::bigint[]) AND status = 'removing'`, [gone.map((r) => r.id)]);
    }
  });
  log(`  #${t.campaign_id}: ${rows.length} contact(s) a cut-off run left half-recorded: ${out.length} out (recorded), ` +
      `${stillIn.length} still in (row removed), ${gone.length} no longer on the install${open ? `, ${open} unreadable (left for next time)` : ""}`);
  return { out: out.length, in: stillIn.length, open };
}

/** Removes picks from the campaign. { removed, gone, failed, unsure, why }: never throws. */
async function removeLeads(t, picks) {
  let todo = picks.slice();
  const removed = [];
  const gone = [];
  let uncertain = false;
  let failures = 0;
  while (todo.length) {
    const r = await bison(t.instance_url, "DELETE", `/api/campaigns/${t.campaign_id}/leads`, { lead_ids: todo.map((p) => p.id) }, 60_000);
    if (r.status >= 200 && r.status < 300) { removed.push(...todo); todo = []; break; }
    if (r.status === 422) {
      // Bison checks the whole list: one lead not in the campaign refuses the
      // call and names its position. Listed seconds ago, so someone else took
      // it out (ReplyRouter's own removals) - unless an earlier try of this
      // same call got through without its answer: then it was us.
      const bad = deletePositions(r.text);
      const named = todo.filter((_, k) => bad.has(k));
      if (!named.length) return { removed, gone, failed: todo, unsure: [], why: `removal refused: ${describe(r)}` };
      (uncertain ? removed : gone).push(...named);
      todo = todo.filter((_, k) => !bad.has(k));
      continue;
    }
    if (r.status === 0 || r.status === 408 || r.status >= 500) {
      uncertain = true;                       // it may have gone through
      if (++failures >= 4) return { removed, gone, failed: [], unsure: todo, why: `removal failed: ${describe(r)}` };
      await sleep(5000 * failures);
      continue;
    }
    return { removed, gone, failed: todo, unsure: [], why: `removal refused: ${describe(r)}` };
  }
  return { removed, gone, failed: [], unsure: [], why: null };
}

/** Two removed contacts read live: is Bison still holding them in the campaign? */
async function spotCheck(t, picks) {
  const seen = {};
  for (const p of picks.slice(0, 2)) {
    const r = await bisonGet(t.instance_url, `/api/leads/${p.id}`);
    const s = okJson(r) ? standing(r.json, t.campaign_id) : "unreadable";
    seen[s] = (seen[s] ?? 0) + 1;
  }
  return seen;
}

async function finish(t, status, why, extra = {}) {
  await q(
    `UPDATE campaign_cap_trims SET status = $2, why = $3,
            cursor_id = coalesce($4, cursor_id), pages = coalesce($5, pages), read_leads = coalesce($6, read_leads),
            kept = coalesce($7::jsonb, kept), total_after = coalesce($8, total_after),
            finished_at = CASE WHEN $2 IN ('done', 'short', 'skipped') THEN now() ELSE finished_at END, updated_at = now()
      WHERE id = $1`,
    [t.id, status, why, extra.cursor ?? null, extra.pages ?? null, extra.read ?? null,
      extra.kept ? JSON.stringify(extra.kept) : null, extra.totalAfter ?? null]);
  return status;
}

const budget = { left: MAX };
let LIMIT = 0;

/** One campaign of the plan, from where it stands. Returns its final status for this run. */
async function trimCampaign(t) {
  const inst = t.instance_url;
  const cid = t.campaign_id;
  const label = `${shortInst(inst)} #${cid} (${t.client_tag})`;
  if (!KEYS[inst]) return finish(t, "failed", `no API key for ${inst}`);
  // The switch is read again for every campaign: switched off (or a new
  // limit) stops the run, as pushes would no longer hold the campaign at the cap.
  const capNow = await readCapSettings(pool);
  if (!capNow.enabled || capNow.limit !== LIMIT) {
    stopNow(capNow.enabled ? `the cap's limit changed to ${capNow.limit}` : "the cap was switched off");
    return finish(t, "stopped", `stopped (${stopWhy}): run again to carry on`);
  }

  await settleRemoving(t);
  ({ rows: [t] } = await q(`SELECT * FROM campaign_cap_trims WHERE id = $1`, [t.id]));

  let open;
  try { open = await openResets(FEED, t.client_tag); } catch (e) {
    return finish(t, "stopped", `ReplyRouter's hard-reset status could not be read (${e.message}): run again`);
  }
  if (open.length) return finish(t, "skipped", `ReplyRouter hard reset running for ${t.client_tag} (#${open.map((o) => o.resetId).join(", #")})`);

  const cr = await bisonGet(inst, `/api/campaigns/${cid}`);
  if (cr.status === 404) return finish(t, "skipped", "the campaign is gone");
  if (!okJson(cr)) return finish(t, "failed", `the campaign could not be read: ${describe(cr)}`);
  const c = cr.json.data ?? cr.json;
  const cstatus = String(c.status ?? "").trim().toLowerCase();
  if (FINISHED_CAMPAIGN_STATUSES.has(cstatus)) return finish(t, "skipped", `campaign is ${cstatus} now`);
  if (isNurtureName(c.name) || campaignTag(c.name) !== t.client_tag) return finish(t, "skipped", "the campaign was renamed since the plan");
  let total;
  try { total = campaignTotal(cr.json, cid); } catch (e) { return finish(t, "failed", e.message); }
  const target = trimTarget({ planned: t.planned, removed: t.removed, total, limit: LIMIT });
  const goal = t.removed + target;              // the campaign's removed count when this run is done with it
  await q(`UPDATE campaign_cap_trims SET status = 'running', why = NULL, started_at = coalesce(started_at, now()),
                  total_before = coalesce(total_before, $2), updated_at = now() WHERE id = $1`, [t.id, total]);
  if (target <= 0) {
    log(`${label}: ${fmt(total)} in, nothing to take out${t.removed ? ` (${fmt(t.removed)} out already)` : ""}`);
    return finish(t, "done", total - LIMIT <= 0 ? null : "the plan's excess is out", { totalAfter: total });
  }
  log(`${label}: ${fmt(total)} in, taking out ${fmt(target)}${t.removed ? ` (${fmt(t.removed)} out already)` : ""}`);

  const kept = { ...(t.kept ?? {}) };
  let readFrom = t.cursor_id == null ? null : Number(t.cursor_id);
  let safe = readFrom;
  let pages = t.pages;
  let read = t.read_leads;
  let removedNow = 0;
  let goneNow = 0;                              // listed, then taken out by someone else: the campaign shrank anyway
  let pending = [];
  let pendingSince = 0;
  let spotDone = false;
  let rechecked = false;
  let sincePersist = 0;
  let goalNow = goal;
  const progressed = () => t.removed + goneNow;
  const progress = setInterval(() => log(`${label}: ${fmt(removedNow)} of ${fmt(target)} out, ${fmt(pages)} pages`), 60_000);

  const persist = () => q(
    `UPDATE campaign_cap_trims SET cursor_id = $2, pages = $3, read_leads = $4, kept = $5::jsonb, updated_at = now() WHERE id = $1`,
    [t.id, safe, pages, read, JSON.stringify(kept)]);

  const flush = async () => {
    const picks = pending;
    pending = [];
    pendingSince = 0;
    const lower = picks.map((p) => p.email.toLowerCase());
    // Written down before Bison is asked: a run cut off after the call still knows.
    await tx(async (cl) => {
      const { rows: ours } = await cl.query(`SELECT id, email FROM leads WHERE email = ANY($1::text[])`, [lower]);
      const byEmail = new Map(ours.map((r) => [r.email, r.id]));
      await cl.query(
        `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status)
         SELECT $1, $2, $3, $4, x.bid, x.email, x.lead_id, 'removing'
           FROM jsonb_to_recordset($5::jsonb) AS x(bid bigint, email text, lead_id uuid)
         ON CONFLICT (instance_url, campaign_id, bison_lead_id) WHERE status IN ('removing', 'waiting') DO NOTHING`,
        [t.id, t.client_tag, inst, cid,
          JSON.stringify(picks.map((p) => ({ bid: p.id, email: p.email, lead_id: byEmail.get(p.email.toLowerCase()) ?? null })))]);
    });
    const out = await removeLeads(t, picks);
    let checks = null;
    let why = out.why;
    let counted = out.removed;
    if (!spotDone && out.removed.length) {
      spotDone = true;
      checks = await spotCheck(t, out.removed);
      if (checks.in_sequence) {
        why = "Bison still has removed contacts in the campaign (in_sequence) after a removal it answered OK";
        counted = [];                          // left 'removing': the next run reads them live
      }
    }
    const drop = [...out.gone, ...out.failed].map((p) => p.id);
    await tx(async (cl) => {
      if (counted.length) {
        await cl.query(`UPDATE campaign_cap_backlog SET status = 'waiting', removed_at = now()
                         WHERE trim_id = $1 AND status = 'removing' AND bison_lead_id = ANY($2::bigint[])`, [t.id, counted.map((p) => p.id)]);
      }
      if (drop.length) {
        await cl.query(`DELETE FROM campaign_cap_backlog WHERE trim_id = $1 AND status = 'removing' AND bison_lead_id = ANY($2::bigint[])`,
          [t.id, drop]);
      }
      await cl.query(`UPDATE campaign_cap_trims SET removed = removed + $2, gone = gone + $3, checks = coalesce($4::jsonb, checks), updated_at = now()
                       WHERE id = $1`, [t.id, counted.length, out.gone.length, checks ? JSON.stringify(checks) : null]);
    });
    t.removed += counted.length;
    removedNow += counted.length;
    goneNow += out.gone.length;
    return why;
  };

  const totalNow = async () => {
    const r = await bisonGet(inst, `/api/campaigns/${cid}`);
    try { return campaignTotal(r.json, cid); } catch { return null; }
  };

  try {
    for (;;) {
      if (stopping) {
        const why = pending.length ? await flush() : null;
        if (!why) safe = readFrom;
        await persist();
        return finish(t, why ? "failed" : "stopped", why ?? `stopped (${stopWhy}): run again to carry on`);
      }
      if (budget.left <= 0 && !pending.length) { await persist(); return finish(t, "stopped", "--max reached: run again to carry on"); }
      // Near the end, the live count once more: if others took contacts out
      // meanwhile, fewer have to go (never more than first planned).
      if (!rechecked && goalNow - progressed() <= 2 * PER_CALL) {
        rechecked = true;
        const live = await totalNow();
        if (live != null) {
          goalNow = Math.min(goalNow, progressed() + Math.max(0, live - LIMIT));
          const room = Math.max(0, goalNow - progressed());
          if (pending.length > room) budget.left += pending.splice(room).length;
        }
      }
      if (progressed() >= goalNow && !pending.length) break;
      const res = await bisonGet(inst, `/api/campaigns/${cid}/leads?pagination_type=cursor${readFrom != null ? `&cursor=${leadCursor(readFrom)}` : ""}`);
      if (!okJson(res) || !Array.isArray(res.json.data)) {
        const why = pending.length ? await flush() : null;
        await persist();
        return finish(t, "failed", why ?? `the campaign's leads could not be read: ${describe(res)}`);
      }
      pages++;
      const rows = res.json.data;
      let considered = null;
      let cut = false;                          // stopped reading this page part-way
      for (const row of rows) {
        const id = Number(row?.id);
        if (readFrom != null && Number.isFinite(id) && id >= readFrom) continue;   // not below the cursor: never acted on
        if (progressed() + pending.length >= goalNow || budget.left <= 0) { cut = true; break; }
        read++;
        const v = pickVerdict(row, cid);
        if (Number.isSafeInteger(id)) considered = id;
        if (!v.pick) { kept[v.why] = (kept[v.why] ?? 0) + 1; continue; }
        pending.push({ id, email: row.email });
        budget.left--;
        if (!pendingSince) pendingSince = Date.now();
      }
      if (rows.length && considered == null && !cut) {
        const why = pending.length ? await flush() : null;
        await persist();
        return finish(t, "failed", why ?? "the walk did not move (Bison's list gave nothing below the cursor)");
      }
      if (considered != null) readFrom = considered;
      const end = !cut && (rows.length === 0 || !res.json.meta?.next_cursor);
      const full = progressed() + pending.length >= goalNow;
      if (pending.length && (pending.length + 15 > PER_CALL || full || end || budget.left <= 0 || stopping ||
                             Date.now() - pendingSince >= FLUSH_AFTER_MS)) {
        const why = await flush();
        if (why) { await persist(); return finish(t, "failed", why); }
      }
      if (!pending.length) safe = readFrom;
      if (++sincePersist >= 20) { sincePersist = 0; await persist(); }
      if (pending.length) continue;
      if (progressed() >= goalNow) break;
      if (budget.left <= 0) { await persist(); return finish(t, "stopped", "--max reached: run again to carry on"); }
      if (end) {
        await persist();
        const totalAfter = await totalNow();
        log(`${label}: the list ended with ${fmt(removedNow)} out this run (the rest may not go); Bison now says ${totalAfter == null ? "?" : fmt(totalAfter)}`);
        return finish(t, "short", `the list ended with ${t.removed} out of a planned ${t.planned}: the rest were emailed or kept`, { totalAfter });
      }
    }
    await persist();
    const totalAfter = await totalNow();
    log(`${label}: done, ${fmt(removedNow)} out this run${goneNow ? ` (${fmt(goneNow)} taken out by someone else meanwhile)` : ""}; ` +
        `Bison now says ${totalAfter == null ? "?" : fmt(totalAfter)}`);
    return finish(t, "done", null, { totalAfter });
  } finally {
    clearInterval(progress);
  }
}

async function realRun() {
  if (!UUID_RE.test(CONFIRM)) { console.error("--confirm must name a plan's id"); process.exitCode = 1; return; }
  const { rows: lock } = await q(
    `INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '20 minutes')
     ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until
       WHERE worker_locks.locked_until < now() RETURNING owner`, [TRIM_LEASE_KEY, LOCK_OWNER]);
  if (!lock.length) { log("another trim run holds the lease, so this run exits"); return; }
  const renew = setInterval(async () => {
    try {
      const { rowCount } = await q(`UPDATE worker_locks SET locked_until = now() + interval '20 minutes' WHERE key = $1 AND owner = $2`,
        [TRIM_LEASE_KEY, LOCK_OWNER]);
      if (!rowCount) stopNow("the lease was lost");
    } catch (e) { log("could not renew the lease:", e.message); }
  }, 5 * 60_000);
  try {
    const cap = await readCapSettings(pool);
    const refused = await tx(async (c) => {
      const { rows: [run] } = await c.query(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1 FOR UPDATE`, [CONFIRM]);
      const why = confirmRefusal(run ?? null, { now: Date.now(), enabled: cap.enabled, limit: cap.limit, feedOk: FEED.ok });
      if (why) return why;
      await c.query(`UPDATE campaign_cap_trim_runs SET confirmed_at = coalesce(confirmed_at, now()), confirmed_by = coalesce(confirmed_by, $2)
                      WHERE id = $1`, [CONFIRM, BY]);
      return null;
    });
    if (refused) { console.error(ts(), `refused: ${refused}`); process.exitCode = 1; return; }
    LIMIT = cap.limit;
    const { rows: trims } = await q(
      `SELECT * FROM campaign_cap_trims WHERE run_id = $1 AND status IN ('planned', 'running', 'stopped', 'failed')
        ORDER BY planned - removed DESC, id`, [CONFIRM]);
    const only = new Set(ONLY.map((s) => { const [, i, id] = CAMPAIGN_RE.exec(s); return `${i.toLowerCase()}#${id}`; }));
    const work = trims.filter((t) => !only.size || only.has(`${t.instance_url}#${t.campaign_id}`));
    if (only.size && work.length < only.size) log(`${only.size - work.length} campaign(s) in --only are not open in this plan`);
    if (!work.length) { log("nothing left to do in this plan"); }
    log(`plan ${CONFIRM}: ${work.length} campaign(s) to work, the cap ${fmt(LIMIT)}` +
        `${Number.isFinite(MAX) ? `, at most ${fmt(MAX)} contact(s) this run` : ""} (${LANES} lane(s) and ${RPS} req/s per install)`);
    const byInst = new Map();
    for (const t of work) { if (!byInst.has(t.instance_url)) byInst.set(t.instance_url, []); byInst.get(t.instance_url).push(t); }
    const ends = {};
    await Promise.all([...byInst].map(([, queue]) =>
      Promise.all(Array.from({ length: Math.min(LANES, queue.length) }, async () => {
        for (let t = queue.shift(); t; t = queue.shift()) {
          if (stopping || budget.left <= 0) return;
          let end;
          try { end = await trimCampaign(t); } catch (e) {
            end = await finish(t, "failed", `error: ${e instanceof Error ? e.message : String(e)}`).catch(() => "failed");
          }
          ends[end] = (ends[end] ?? 0) + 1;
        }
      }))));
    await q(`UPDATE campaign_cap_trim_runs SET finished_at = now()
              WHERE id = $1 AND finished_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM campaign_cap_trims WHERE run_id = $1 AND status NOT IN ('done', 'short', 'skipped'))`, [CONFIRM]);
    const { rows: [sum] } = await q(
      `SELECT coalesce(sum(removed), 0)::int AS removed, coalesce(sum(planned), 0)::int AS planned, coalesce(sum(gone), 0)::int AS gone,
              count(*) FILTER (WHERE status IN ('planned', 'running', 'stopped', 'failed'))::int AS open
         FROM campaign_cap_trims WHERE run_id = $1`, [CONFIRM]);
    log(`this run: ${Object.entries(ends).map(([k, n]) => `${n} ${k}`).join(", ") || "no campaign worked"}; ` +
        `${stats.calls} Bison call(s)${stats.waits ? `, ${stats.waits} rate-limit wait(s)` : ""}`);
    log(`the plan: ${fmt(sum.removed)} of ${fmt(sum.planned)} out, ${fmt(sum.gone)} already gone when removed, ${sum.open} campaign(s) still open`);
    if (ends.failed) process.exitCode = 1;
  } finally {
    clearInterval(renew);
    await q("DELETE FROM worker_locks WHERE key = $1 AND owner = $2", [TRIM_LEASE_KEY, LOCK_OWNER]).catch(() => {});
  }
}

// ── Status ───────────────────────────────────────────────────────────────────

async function status() {
  if (!UUID_RE.test(STATUS)) { console.error("--status must name a plan's id"); process.exitCode = 1; return; }
  const { rows: [run] } = await q(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1`, [STATUS]);
  if (!run) { console.error("No such plan"); process.exitCode = 1; return; }
  console.log(`plan ${run.id}: the cap ${fmt(run.cap_limit)}, made ${run.created_at.toISOString()} by ${run.run_by ?? "?"}` +
              `${run.confirmed_at ? `, first run ${run.confirmed_at.toISOString()}` : ", not run yet"}${run.finished_at ? `, finished ${run.finished_at.toISOString()}` : ""}`);
  const { rows } = await q(`SELECT * FROM campaign_cap_trims WHERE run_id = $1 ORDER BY planned DESC, id`, [STATUS]);
  for (const t of rows) {
    console.log(`  ${shortInst(t.instance_url).padEnd(16)} #${String(t.campaign_id).padEnd(6)} ${String(t.client_tag ?? "-").padEnd(8)} ` +
                `${t.status.padEnd(8)} ${fmt(t.removed)} of ${fmt(t.planned)} out, ${fmt(t.pages)} pages` +
                `${t.gone ? `, ${fmt(t.gone)} gone` : ""}${t.total_after != null ? `, now ${fmt(t.total_after)}` : ""}${t.why ? ` · ${t.why}` : ""}`);
  }
  const { rows: bl } = await q(
    `SELECT b.status, count(*)::int AS n FROM campaign_cap_backlog b JOIN campaign_cap_trims t ON t.id = b.trim_id
      WHERE t.run_id = $1 GROUP BY 1 ORDER BY 1`, [STATUS]);
  console.log(`recorded contacts: ${bl.map((r) => `${fmt(r.n)} ${r.status}`).join(", ") || "none"}`);
}

// ── Run ──────────────────────────────────────────────────────────────────────

if (WATCHDOG_MIN > 0) {
  setTimeout(() => {
    stopNow(`the ${WATCHDOG_MIN}-minute watchdog`);
    setTimeout(() => { console.error("WATCHDOG: still running 5 minutes after the stop: exiting"); process.exit(1); }, 5 * 60_000).unref();
  }, WATCHDOG_MIN * 60_000).unref();
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (stopping) { console.error(`${sig} again: exiting now (a contact mid-removal is read live next run)`); process.exit(130); }
    stopNow(sig);
  });
}

try {
  if (DRY) await dryRun();
  else if (CONFIRM) await realRun();
  else await status();
} catch (e) {
  console.error(ts(), "ERROR", e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(process.exitCode ?? 0);
