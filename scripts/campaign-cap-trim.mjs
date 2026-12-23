#!/usr/bin/env node
// campaign-cap-trim.mjs: the 50K cap, step 2 (the trim) and step 2b (the swap).
//
// THE TRIM takes the excess out of every campaign over the cap that can still
// send: contacts never emailed in that campaign, newest lead first, until the
// campaign is at the cap. Every contact taken out is recorded in
// campaign_cap_backlog (migration 145), for the refill (step 3) to put back. A
// person runs it; nothing runs on its own.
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
//             scripts/lib/campaign-cap-trim.mjs; never a new lead by our records
//             and never a contact in a Nurture campaign, scripts/lib/campaign-swap.mjs
//             trimKeepWhy) in calls of up to 100, within 10 seconds of reading
//             them (a pick older than that is dropped and its page read again).
//             Each contact's row is written as 'removing' before the call and
//             'waiting' once Bison says it is out; a run cut off in between reads
//             those contacts live next time. After the first removal in a
//             campaign it reads two removed contacts live: if Bison still has them
//             in the campaign, that campaign stops. --max stops the run after that
//             many contacts (a careful first run); --only works only those
//             campaigns of the plan.
// --status    The plan and where each campaign stands. Reads only.
//
// THE SWAP (--swap: step 2b, migration 160, the rules in scripts/lib/campaign-swap.mjs)
// makes room for new leads waiting at the cap: per campaign where they wait, it
// takes out as many never-emailed reused contacts as there are new leads waiting
// (plus any excess over the cap), with the trim's walk and every swap rule,
// records each as 'swapped', and queues the waiting new leads into the room as
// ONE push batch (push_options.source 'swap'), under the client's lock.
//
//   node scripts/campaign-cap-trim.mjs --swap --auto                 the daily run (Railway cron "campaign-swap", 06:00 UTC)
//   node scripts/campaign-cap-trim.mjs --swap --dry-run [--tag=ABC,XYZ] [--sample-pages=2]
//   node scripts/campaign-cap-trim.mjs --swap --confirm=<plan id> [--only=<install>#<id>] [--max=100]
//   node scripts/campaign-cap-trim.mjs --swap --status[=<run id>]
//   node scripts/campaign-cap-trim.mjs --swap-undo=<run id>
//
// --swap --auto      Plan and carry out in one go, only with the switch ON
//                    (enrich_settings.campaign_swap) and within its limits:
//                    max_per_campaign (a bigger need is left for a person's
//                    plan: "needs the trim") and max_per_day (every swap of the
//                    UTC day counted). Off: one line, exit 0.
// --swap --dry-run   The plan: per campaign with new leads waiting, T (Bison's
//                    count), F (new leads on their way), W (waiting), need, or
//                    why it is left alone; and a look at its newest contacts.
//                    Writes its plan rows, removes nothing, works with the switch off.
// --swap --confirm   A person carries out a swap plan (made in the last 24 hours),
//                    with the switch on; may take out more than max_per_campaign.
// --swap --status    A swap run (the latest by default): each campaign and what
//                    its new leads' batch placed, held again or refused.
// --swap-undo        Cancels the run's swap batches still open, and queues the
//                    contacts it took out back as room allows (the refill's
//                    put-back shape; settled restored / dropped later). New leads
//                    already sent stay in. Works with the switch off.
//
// Every swap needs the cap ON (the same limit, read again per campaign) and
// REPLYROUTER_URL + HARD_RESET_FEED_KEY (it refuses without them); a client on
// the switch's leave_out list, or whose ReplyRouter hard reset is running, is
// left alone. Each waiting new lead, and each contact the undo puts back, goes
// to the campaign of its own ESP bucket on its install (the per-provider
// routing, TASK-5B Step 2: putBackTarget in scripts/lib/campaign-refill.mjs):
// a lead held for an old SEGs that a Proofpoint campaign now shadows waits for
// the Proofpoint one. A campaign renamed since the run read Bison's lists so
// that its name gives another bucket (or none) is left for the next run,
// before its walk: its waiting leads were matched to it by the old name. A
// swap holds the trim's lease and the refill's: the trim, the refill and the
// swap never size a campaign at once. With the overflow rule on for a client
// AND its "move_held_new" on (enrich_settings.campaign_overflow,
// scripts/lib/campaign-overflow.mjs), a waiting new lead whose bucket two
// campaigns receive waits for the rule's choice (a full "Google + Custom"'s
// "2" with room: nothing is taken out of the full one), unless the Bison
// mirror shows it in the campaign the rule passed over.
//
// Bison 429s hard under sustained load: a 429 is an instruction to wait (its
// Retry-After, else 45 s), for every lane on that install. Each install is its
// own server; --rps is per install (default 4), --lanes campaigns at once per
// install (default 2, the swap 1). A first SIGINT/SIGTERM (or --watchdog=<minutes>)
// lets each campaign finish its current call, write it down and stop; run the
// same --confirm again to carry on.
//
// Env: DATABASE_URL, EMAILBISON_KEYS (install -> key), and for a real run
// REPLYROUTER_URL + HARD_RESET_FEED_KEY. No key, address or contact is printed.

import os from "node:os";
import pg from "pg";
import { randomUUID } from "node:crypto";
import dotenv from "dotenv";
import { CAP_REASON, campaignTotal, readCapSettings } from "./lib/campaign-cap.mjs";
import { overflowFor, readOverflowSettingsSafely } from "./lib/campaign-overflow.mjs";
import {
  FLUSH_AFTER_MS, PER_CALL_MAX, RECENT_MINUTES, TRIM_LEASE_KEY,
  campaignPlan, confirmRefusal, deletePositions, isNurtureName, leadCursor, openResets, pickVerdict,
  resetFeedConfig, standing, trimTarget,
} from "./lib/campaign-cap-trim.mjs";
import {
  BACKLOG_LEAD_COLUMNS, BACKLOG_LEAD_JOIN, BATCH_MAX, CLIENTS_SQL, IN_FLIGHT_SQL, REFILL_LEASE_KEY, TARGET_MARKET_COLUMNS, WRITTEN_SQL,
  batchCampaign, campaignKey, chunks, heldTargets, inCampaignsByMirror, insertBatchSql, normInstall, putBackLookup, putBackTarget,
  questionVariableOf, roomOf, settleQueued, sidesOf,
} from "./lib/campaign-refill.mjs";
import {
  ATTACHED_SINCE_SQL, BUSY_ONE_SQL, BUSY_SQL, IDLE_PAGES, LAST_REMOVAL_SQL, MAX_PAGES, NEW_LEAD_SOURCES, OPEN_LEADS_SQL,
  PUT_BACK_SOURCES, RECENT_WORK_SQL, RECOUNT_TRIES, REMOVED_TODAY_SQL, RESTORED_DAYS, SWAP_DEFAULTS, SWAP_SKIP_STATUSES,
  SWAP_BATCHES_SQL, WAITING_NEW_SQL,
  batchOutcome, countTrailing, inFlightTargets, ourRecordsSql, readSwapSettings, swapKeepWhy, swapNeed, swapPushOptions,
  trimKeepWhy, undoPushOptions,
} from "./lib/campaign-swap.mjs";
import { eligibilitySql, fitCheckOn, scoringStatusFor } from "./lib/enrich/fit-push.mjs";
import { suggestBucketFromName } from "./lib/esp-bucket.mjs";
import { keepOutVerdict, readKeepOutByLead } from "./lib/keep-out.mjs";
import { campaignTag, FINISHED_CAMPAIGN_STATUSES } from "./lib/push-attach.mjs";
import { copyTag } from "./lib/questions/names.mjs";
import { RR_GATE_SQL, readRrSettings, rrReadiness, rrSkipReason } from "./lib/replyrouter-lists.mjs";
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
const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? "" : "s"}`;
const lower = (v) => String(v ?? "").trim().toLowerCase();
const shortInst = (inst) => String(inst).split(".").slice(-2)[0];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAMPAIGN_RE = /^([a-z0-9.-]+)#(\d+)$/i;

const SWAP = flag("swap") === true;
const AUTO = flag("auto") === true;
const UNDO = typeof flag("swap-undo") === "string" ? flag("swap-undo").trim() : null;
const DRY = flag("dry-run") === true;
const CONFIRM = typeof flag("confirm") === "string" ? flag("confirm").trim() : null;
const STATUS_FLAG = flag("status");
const STATUS = typeof STATUS_FLAG === "string" ? STATUS_FLAG.trim() : STATUS_FLAG === true && SWAP ? "latest" : null;
if (UNDO !== null) {
  if (SWAP || AUTO || DRY || CONFIRM || STATUS_FLAG !== undefined) { console.error("--swap-undo=<run id> goes on its own"); process.exit(1); }
} else if (SWAP) {
  if ([DRY, !!CONFIRM, !!STATUS, AUTO].filter(Boolean).length !== 1) {
    console.error("With --swap, one of: --auto (the daily run), --dry-run (a plan), --confirm=<plan id> (carry it out), --status[=<run id>]");
    process.exit(1);
  }
} else if (AUTO) {
  console.error("--auto is the swap's daily run: --swap --auto");
  process.exit(1);
} else if ([DRY, !!CONFIRM, !!STATUS].filter(Boolean).length !== 1) {
  console.error("One of: --dry-run (make a plan), --confirm=<plan id> (carry it out), --status=<plan id> (where it stands); or --swap with one of them");
  process.exit(1);
}
const TAGS = [...new Set(list(flag("tag")).map((t) => t.toUpperCase()))];
const INSTANCE = typeof flag("instance") === "string" ? flag("instance").trim().toLowerCase() : null;
const CAMPAIGNS = list(flag("campaign"));
const ONLY = list(flag("only"));
for (const c of [...CAMPAIGNS, ...ONLY]) {
  if (!CAMPAIGN_RE.test(c)) { console.error(`"${c}" is not <install>#<campaign id>`); process.exit(1); }
}
if (!SWAP && !DRY && (TAGS.length || INSTANCE || CAMPAIGNS.length)) {
  console.error("--tag, --instance and --campaign shape a plan: use them with --dry-run (a real run takes --only)");
  process.exit(1);
}
if (SWAP && (INSTANCE || CAMPAIGNS.length || (TAGS.length && !DRY && !AUTO))) {
  console.error("A swap's plan takes --tag only (with --dry-run or --auto); a real run takes --only");
  process.exit(1);
}
const SAMPLE_PAGES = Math.max(0, Math.min(10, Math.floor(num(flag("sample-pages"), 2))));
const MAX = flag("max") !== undefined ? Math.max(0, Math.floor(num(flag("max"), 0))) : Number.POSITIVE_INFINITY;
const LANES = Math.max(1, Math.min(4, Math.floor(num(flag("lanes"), SWAP ? 1 : 2))));
const RPS = Math.max(0.5, Math.min(16, num(flag("rps"), 4)));
const PER_CALL = Math.max(15, Math.min(PER_CALL_MAX, Math.floor(num(flag("per-call"), PER_CALL_MAX))));
/** Minutes before a stop between calls; the cron's run (--swap --auto) stops after 180 by default, as the refill does. */
const WATCHDOG_MIN = Math.max(0, num(flag("watchdog"), AUTO ? 180 : 0));
/** Seconds between the live counts the swap reads after a walk, until the count shows the removals. */
const RECOUNT_GAP_MS = Math.max(0, num(flag("recount-gap"), 60)) * 1000;
/** The swap's page budget per campaign: pages in a row with nothing that may go, and pages in all. */
const IDLE = Math.max(1, Math.floor(num(flag("idle-pages"), IDLE_PAGES)));
const MAXP = Math.max(1, Math.floor(num(flag("max-pages"), MAX_PAGES)));
const BY = typeof flag("by") === "string" ? flag("by") : AUTO ? "campaign-swap" : os.userInfo().username;
/** A page of Bison's campaign lead list. */
const PAGE = 15;
/** Picks are sent once the oldest is this old (the window is FLUSH_AFTER_MS). */
const FLUSH_SOON_MS = FLUSH_AFTER_MS / 2;
/** A walk that has had to read its picks again this many times in a row stops (Bison keeps making it wait). */
const MAX_REWINDS = 12;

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
async function tx(fn, { readOnly = false, timeout = "60s" } = {}) {
  const c = await pool.connect();
  try {
    await c.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await c.query(`SET LOCAL statement_timeout = '${timeout}'`);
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
/** A read in its own read-only transaction. */
const read = (sql, params = [], timeout = "120s") => tx((c) => c.query(sql, params), { readOnly: true, timeout }).then((r) => r.rows);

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

/**
 * One call. Waits out 429s (every lane on the install waits), unless wait429
 * is false: then a 429 comes back at once with its wait in `waitMs`, and the
 * install's gate holds every lane that long. Never throws.
 */
async function bison(inst, method, path, body = null, timeoutMs = 45_000, { wait429 = true } = {}) {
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
    if (res.status === 429) {
      const ms = waitFor(res);
      stats.waits++;
      gateOf(inst).pause(ms);
      if (!wait429) return { status: 429, json: null, text, error: null, waitMs: ms };
      if (waits < 12) {
        log(`  429 from ${shortInst(inst)}: waiting ${Math.round(ms / 1000)}s`);
        await sleep(ms);
        continue;
      }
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
  learnCampaigns(inst, rows, !search);
  return rows;
}

// ── Campaign names (the Nurture rule) ────────────────────────────────────────
// Per install: every campaign whose name we know (from a list read, or one by
// one). A campaign a contact is in that the install does not know keeps the
// contact (fails closed).

const books = new Map();
const bookOf = (inst) => { if (!books.has(inst)) books.set(inst, { byId: new Map(), complete: false }); return books.get(inst); };
function learnCampaigns(inst, rows, complete) {
  const b = bookOf(inst);
  for (const c of rows) if (c && c.id != null) b.byId.set(String(c.id), { name: String(c.name ?? ""), status: String(c.status ?? "") });
  if (complete) b.complete = true;
}
/** Reads the names of the campaigns these rows are in that the install's book lacks (when its whole list was not read). */
async function knowCampaigns(inst, rows) {
  const b = bookOf(inst);
  if (b.complete) return;
  const ids = new Set();
  for (const r of rows) {
    for (const e of Array.isArray(r?.lead_campaign_data) ? r.lead_campaign_data : []) {
      const id = String(e?.campaign_id ?? "");
      if (/^\d+$/.test(id) && !b.byId.has(id)) ids.add(id);
    }
  }
  for (const id of ids) {
    const r = await bisonGet(inst, `/api/campaigns/${id}`);
    if (r.status === 404) { b.byId.set(id, null); continue; }        // not on the install: the contact stays
    if (!okJson(r)) { log(`  campaign #${id} on ${shortInst(inst)} could not be read (${describe(r)}): its contacts stay`); continue; }
    const c = r.json.data ?? r.json;
    b.byId.set(id, { name: String(c.name ?? ""), status: String(c.status ?? "") });
  }
}
const nameOfOn = (inst) => (id) => bookOf(inst).byId.get(String(id)) ?? null;

// ── Which contacts may go ────────────────────────────────────────────────────

const TRIM_RULES = { newDays: SWAP_DEFAULTS.new_days, placedDays: SWAP_DEFAULTS.placed_days };

/**
 * The verdict on every row of a page: pickVerdict, then for the rows it lets
 * through our records (one statement a page) and the trim's rules (never a new
 * lead, never a Nurture member) or every swap rule. [{ row, id, pick, why, lead_id }].
 */
async function verdicts(rows, { t, swap, rules }) {
  const out = rows.map((row) => {
    const v = pickVerdict(row, t.campaign_id);
    return { row, id: Number(row?.id), pick: v.pick, why: v.pick ? null : v.why, lead_id: null };
  });
  const cand = out.filter((o) => o.pick);
  if (!cand.length) return out;
  const params = [cand.map((o) => String(o.row.email).toLowerCase()), cand.map((o) => o.id), t.client_tag, [...NEW_LEAD_SOURCES], rules.newDays,
    t.instance_url, String(t.campaign_id)];
  if (swap) params.push(rules.placedDays, RESTORED_DAYS, [...PUT_BACK_SOURCES]);
  const recs = await read(ourRecordsSql({ swap }), params, "60s");
  const byK = new Map(recs.map((r) => [Number(r.k), r]));
  await knowCampaigns(t.instance_url, cand.map((o) => o.row));
  const nameOf = nameOfOn(t.instance_url);
  cand.forEach((o, i) => {
    const ours = byK.get(i + 1);
    const why = (swap ? swapKeepWhy : trimKeepWhy)(o.row, { ours, campaignId: t.campaign_id, nameOf });
    if (why) { o.pick = false; o.why = why; } else o.lead_id = ours?.lead_id ?? null;
  });
  return out;
}

/** A look at a campaign's newest contacts: how many would go, and why the rest stay. */
async function sample(t, { swap, rules }) {
  const s = { pages: 0, read: 0, would_go: 0, kept: {}, first_ids: [], error: null };
  let from = null;
  try {
    for (let p = 0; p < SAMPLE_PAGES; p++) {
      const res = await bisonGet(t.instance_url, `/api/campaigns/${t.campaign_id}/leads?pagination_type=cursor${from ? `&cursor=${leadCursor(from)}` : ""}`);
      if (!okJson(res) || !Array.isArray(res.json.data)) { s.error = describe(res); break; }
      s.pages++;
      for (const v of await verdicts(res.json.data, { t, swap, rules })) {
        s.read++;
        if (v.pick) { s.would_go++; if (s.first_ids.length < 5) s.first_ids.push(v.id); } else s.kept[v.why] = (s.kept[v.why] ?? 0) + 1;
      }
      const lastId = Number(res.json.data.at(-1)?.id);
      if (!res.json.meta?.next_cursor || !Number.isSafeInteger(lastId)) break;
      from = lastId;
    }
  } catch (e) {
    s.error = e instanceof Error ? e.message : String(e);
  }
  return s;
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
      const c = r.json.data ?? r.json;
      learnCampaigns(inst.toLowerCase(), [c], false);
      seen.push({ inst: inst.toLowerCase(), c });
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
    r.sample = await sample({ instance_url: r.inst, campaign_id: r.id, client_tag: r.tag }, { swap: false, rules: TRIM_RULES });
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

// ── The walk (the trim's and the swap's) ─────────────────────────────────────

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

/**
 * One DELETE call's worth of picks (at most PER_CALL), sent only within
 * FLUSH_AFTER_MS of the read that picked them. Never throws. { removed, gone,
 * failed, unsure, stale, why }: unsure = an answer was lost and the window
 * closed before the call could be sent again (read live by the caller); stale =
 * never sent, the window closed while Bison made it wait (read again).
 */
async function removeChunk(t, part) {
  const out = { removed: [], gone: [], failed: [], unsure: [], stale: [], why: null };
  const oldest = Math.min(...part.map((p) => p.readAt));
  const late = (aheadMs = 0) => Date.now() + aheadMs - oldest > FLUSH_AFTER_MS;
  let todo = part.slice();
  let uncertain = false;
  let failures = 0;
  while (todo.length) {
    if (late()) { (uncertain ? out.unsure : out.stale).push(...todo); return out; }
    const r = await bison(t.instance_url, "DELETE", `/api/campaigns/${t.campaign_id}/leads`, { lead_ids: todo.map((p) => p.id) }, 60_000, { wait429: false });
    if (r.status >= 200 && r.status < 300) { out.removed.push(...todo); return out; }
    if (r.status === 422) {
      // Bison checks the whole list: one lead not in the campaign refuses the
      // call and names its position. Listed seconds ago, so someone else took
      // it out (ReplyRouter's own removals) - unless an earlier try of this
      // same call got through without its answer: then it was us.
      const bad = deletePositions(r.text);
      const named = todo.filter((_, k) => bad.has(k));
      if (!named.length) { out.failed.push(...todo); out.why = `removal refused: ${describe(r)}`; return out; }
      (uncertain ? out.removed : out.gone).push(...named);
      todo = todo.filter((_, k) => !bad.has(k));
      continue;
    }
    if (r.status === 429) {
      // Every lane on the install waits (the gate). Past the window by then:
      // never sent late, read again.
      if (late(r.waitMs)) { (uncertain ? out.unsure : out.stale).push(...todo); return out; }
      log(`  429 from ${shortInst(t.instance_url)}: waiting ${Math.round(r.waitMs / 1000)}s`);
      await sleep(r.waitMs);
      continue;
    }
    if (r.status === 0 || r.status === 408 || r.status >= 500) {
      uncertain = true;                       // it may have gone through
      if (++failures >= 4) { out.unsure.push(...todo); out.why = `removal failed: ${describe(r)}`; return out; }
      const ms = 5000 * failures;
      if (late(ms)) { out.unsure.push(...todo); return out; }
      await sleep(ms);
      continue;
    }
    out.failed.push(...todo);
    out.why = `removal refused: ${describe(r)}`;
    return out;
  }
  return out;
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

/**
 * Walks a campaign's lead list newest first from where its row stands and
 * takes out the contacts that may go, until the row's removed count reaches
 * `goal`, the list ends, the run's budget, a stop, or (the swap) its page
 * budget. Each pick is removed within FLUSH_AFTER_MS of its read, or dropped
 * and read again; removals go in calls of at most PER_CALL. Persists the
 * cursor and tallies. { status: 'done' | 'short' | 'stopped' | 'failed', why, removedNow, goneNow }.
 */
async function walk(t, goal, { reason, swap, rules, liveNeed, pageBudget, label, budgetWhy = "--max reached: run again to carry on" }) {
  const inst = t.instance_url;
  const cid = t.campaign_id;
  const kept = { ...(t.kept ?? {}) };
  let readFrom = t.cursor_id == null ? null : Number(t.cursor_id);
  let safe = readFrom;
  let pages = t.pages;
  let read = t.read_leads;
  let removedNow = 0;
  let goneNow = 0;                              // listed, then taken out by someone else: the campaign shrank anyway
  /** @type {Array<{ id: number, email: string, lead_id: string | null, readAt: number }>} */
  let pending = [];
  let pendingSince = 0;
  let spotDone = false;
  let rechecked = false;
  let sincePersist = 0;
  let goalNow = goal;
  let idle = 0;
  let pagesNow = 0;
  let rewinds = 0;
  const readOnce = new Set();                   // ids counted in read_leads this run (a page read again counts once)
  const keptOnce = new Set();                   // ... and in kept
  const progressed = () => t.removed + goneNow;
  const progress = setInterval(() => log(`${label}: ${fmt(removedNow)} of ${fmt(goal - t.removed + removedNow)} out, ${fmt(pages)} pages`), 60_000);

  const persist = () => q(
    `UPDATE campaign_cap_trims SET cursor_id = $2, pages = $3, read_leads = $4, kept = $5::jsonb, updated_at = now() WHERE id = $1`,
    [t.id, safe, pages, read, JSON.stringify(kept)]);
  const result = async (status, why) => {
    await persist();
    return { status, why, removedNow, goneNow };
  };
  /** Picks to be read again: the cursor goes back above the newest of them. */
  const rewind = (ids) => {
    if (!ids.length) return;
    readFrom = Math.max(readFrom ?? 0, Math.max(...ids) + 1);
    safe = readFrom;
    rechecked = false;                          // the live count is read again: the campaign may have changed meanwhile
    rewinds++;
  };

  const flush = async () => {
    const picks = pending;
    pending = [];
    pendingSince = 0;
    let why = null;
    const again = [];
    for (const part of chunks(picks, PER_CALL)) {
      if (why) { budget.left += part.length; continue; }
      if (Date.now() - Math.min(...part.map((p) => p.readAt)) > FLUSH_AFTER_MS) {
        again.push(...part);
        budget.left += part.length;
        continue;
      }
      // Written down before Bison is asked: a run cut off after the call still knows.
      await tx(async (cl) => {
        let byEmail = new Map();
        if (!swap) {
          const { rows: ours } = await cl.query(`SELECT id, email FROM leads WHERE email = ANY($1::text[])`, [part.map((p) => p.email.toLowerCase())]);
          byEmail = new Map(ours.map((r) => [r.email, r.id]));
        }
        await cl.query(
          `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status, reason)
           SELECT $1, $2, $3, $4, x.bid, x.email, x.lead_id, 'removing', $6
             FROM jsonb_to_recordset($5::jsonb) AS x(bid bigint, email text, lead_id uuid)
           ON CONFLICT (instance_url, campaign_id, bison_lead_id) WHERE status IN ('removing', 'waiting') DO NOTHING`,
          [t.id, t.client_tag, inst, cid,
            JSON.stringify(part.map((p) => ({ bid: p.id, email: p.email, lead_id: swap ? p.lead_id : byEmail.get(p.email.toLowerCase()) ?? null }))),
            reason]);
      });
      const out = await removeChunk(t, part);
      // An answer lost past the window: read live (absent = out, by us; in = not removed, read again).
      const unsureOut = [];
      const unsureIn = [];
      let unsureOpen = 0;
      for (const p of out.unsure) {
        const r = await bisonGet(inst, `/api/leads/${p.id}`);
        const s = r.status === 404 ? "absent" : okJson(r) ? standing(r.json, cid) : "unreadable";
        if (s === "absent") unsureOut.push(p);
        else if (s === "unreadable") unsureOpen++;
        else unsureIn.push(p);
      }
      let checks = null;
      let partWhy = out.why;
      let counted = [...out.removed, ...unsureOut];
      if (!spotDone && counted.length) {
        spotDone = true;
        checks = await spotCheck(t, counted);
        if (checks.in_sequence) {
          partWhy = "Bison still has removed contacts in the campaign (in_sequence) after a removal it answered OK";
          counted = [];                          // left 'removing': the next run reads them live
        }
      }
      if (unsureOpen && !partWhy) partWhy = `${unsureOpen} contact(s) whose removal's answer was lost could not be read live: run again (they are read first)`;
      const drop = [...out.gone, ...out.failed, ...out.stale, ...unsureIn].map((p) => p.id);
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
      budget.left += out.stale.length + unsureIn.length + out.failed.length;
      again.push(...out.stale, ...unsureIn);
      if (partWhy) why = partWhy;
    }
    if (again.length && !why) {
      log(`${label}: ${plural(again.length, "pick")} not removed within ${FLUSH_AFTER_MS / 1000}s of being read: read again`);
      rewind(again.map((p) => p.id));
    }
    return { why, rewound: again.length > 0 && !why };
  };

  const totalNow = async () => {
    const r = await bisonGet(inst, `/api/campaigns/${cid}`);
    try { return campaignTotal(r.json, cid); } catch { return null; }
  };

  try {
    for (;;) {
      if (stopping) {
        const f = pending.length ? await flush() : { why: null };
        safe = readFrom;
        return result(f.why ? "failed" : "stopped", f.why ?? `stopped (${stopWhy}): run again to carry on`);
      }
      if (budget.left <= 0 && !pending.length) return result("stopped", budgetWhy);
      if (rewinds > MAX_REWINDS) return result("stopped", "Bison kept its removals waiting past the read window: run again later");
      // Near the end, the live count once more: if others took contacts out
      // meanwhile, fewer have to go (never more than first planned).
      if (!rechecked && goalNow - progressed() <= 2 * PER_CALL) {
        rechecked = true;
        const live = await totalNow();
        if (live != null) {
          goalNow = Math.min(goalNow, progressed() + liveNeed(live));
          const room = Math.max(0, goalNow - progressed());
          if (pending.length > room) budget.left += pending.splice(room).length;
        }
      }
      if (progressed() >= goalNow && !pending.length) break;
      const res = await bisonGet(inst, `/api/campaigns/${cid}/leads?pagination_type=cursor${readFrom != null ? `&cursor=${leadCursor(readFrom)}` : ""}`);
      // A read that took long (429 waits, retries) left the picks made before
      // it past the window: they are dropped and read again.
      if (pending.length && Date.now() - pendingSince > FLUSH_AFTER_MS) {
        const ids = pending.map((p) => p.id);
        budget.left += pending.length;
        pending = [];
        pendingSince = 0;
        log(`${label}: ${plural(ids.length, "pick")} older than ${FLUSH_AFTER_MS / 1000}s after a slow read: read again`);
        rewind(ids);
        continue;
      }
      if (!okJson(res) || !Array.isArray(res.json.data)) {
        const f = pending.length ? await flush() : { why: null };
        return result("failed", f.why ?? `the campaign's leads could not be read: ${describe(res)}`);
      }
      pages++;
      pagesNow++;
      const readAt = Date.now();
      const rows = res.json.data;
      const below = rows.filter((row) => {
        const id = Number(row?.id);
        return !(readFrom != null && Number.isFinite(id) && id >= readFrom);   // not below the cursor: never acted on
      });
      const vs = await verdicts(below, { t, swap, rules });
      let considered = null;
      let cut = false;                          // stopped reading this page part-way
      let picked = 0;
      for (const v of vs) {
        if (progressed() + pending.length >= goalNow || budget.left <= 0) { cut = true; break; }
        if (!readOnce.has(v.id)) { read++; readOnce.add(v.id); }
        if (Number.isSafeInteger(v.id)) considered = v.id;
        if (!v.pick) {
          if (!keptOnce.has(v.id)) { kept[v.why] = (kept[v.why] ?? 0) + 1; keptOnce.add(v.id); }
          continue;
        }
        pending.push({ id: v.id, email: v.row.email, lead_id: v.lead_id, readAt });
        picked++;
        budget.left--;
        if (!pendingSince) pendingSince = readAt;
      }
      if (rows.length && considered == null && !cut) {
        const f = pending.length ? await flush() : { why: null };
        return result("failed", f.why ?? "the walk did not move (Bison's list gave nothing below the cursor)");
      }
      if (considered != null) readFrom = considered;
      idle = picked ? 0 : idle + 1;
      const end = !cut && (rows.length === 0 || !res.json.meta?.next_cursor);
      const full = progressed() + pending.length >= goalNow;
      let rewound = false;
      // Just after a read again (Bison slow), picks go right after their own page.
      if (pending.length && (pending.length + PAGE > PER_CALL || full || end || budget.left <= 0 || stopping || rewinds > 0 ||
                             Date.now() - pendingSince >= FLUSH_SOON_MS)) {
        const f = await flush();
        if (f.why) return result("failed", f.why);
        rewound = f.rewound;
      }
      if (!pending.length && !rewound) safe = readFrom;
      if (++sincePersist >= 20) { sincePersist = 0; await persist(); }
      if (pending.length || rewound) continue;
      rewinds = 0;
      if (progressed() >= goalNow) break;
      if (budget.left <= 0) return result("stopped", budgetWhy);
      if (end) return result("short", `the list ended with ${t.removed} out of a planned ${t.planned}: the rest were emailed or kept`);
      if (pageBudget && idle >= pageBudget.idle) {
        return result("short", `nothing that may go in the last ${pageBudget.idle} pages (${fmt(pageBudget.idle * PAGE)} contacts): the rest were emailed or kept`);
      }
      if (pageBudget && pagesNow >= pageBudget.max) return result("short", `the page budget (${fmt(pageBudget.max)} pages) is spent: carry on next run`);
    }
    return result("done", null);
  } finally {
    clearInterval(progress);
  }
}

// ── The trim's real run ──────────────────────────────────────────────────────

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
  learnCampaigns(inst, [c], false);
  const cstatus = lower(c.status);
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
  const w = await walk(t, goal, {
    reason: "trimmed", swap: false, rules: TRIM_RULES, liveNeed: (live) => Math.max(0, live - LIMIT), pageBudget: null, label,
  });
  if (w.status === "done" || w.status === "short") {
    const r = await bisonGet(inst, `/api/campaigns/${cid}`);
    let totalAfter = null;
    try { totalAfter = campaignTotal(r.json, cid); } catch { /* unreadable */ }
    if (w.status === "done") {
      log(`${label}: done, ${fmt(w.removedNow)} out this run${w.goneNow ? ` (${fmt(w.goneNow)} taken out by someone else meanwhile)` : ""}; ` +
          `Bison now says ${totalAfter == null ? "?" : fmt(totalAfter)}`);
    } else {
      log(`${label}: the list ended with ${fmt(w.removedNow)} out this run (the rest may not go); Bison now says ${totalAfter == null ? "?" : fmt(totalAfter)}`);
    }
    return finish(t, w.status, w.why, { totalAfter });
  }
  return finish(t, w.status, w.why);
}

// ── Leases ───────────────────────────────────────────────────────────────────

const held = new Set();
let renewTimer = null;
async function takeLease(key) {
  const { rows } = await q(
    `INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '20 minutes')
     ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, locked_until = EXCLUDED.locked_until
       WHERE worker_locks.locked_until < now() RETURNING owner`, [key, LOCK_OWNER]);
  if (rows.length) held.add(key);
  return rows.length > 0;
}
function renewLeases() {
  renewTimer = setInterval(async () => {
    for (const key of held) {
      try {
        const { rowCount } = await q(`UPDATE worker_locks SET locked_until = now() + interval '20 minutes' WHERE key = $1 AND owner = $2`,
          [key, LOCK_OWNER]);
        if (!rowCount) stopNow("a lease was lost");
      } catch (e) { log("could not renew a lease:", e.message); }
    }
  }, 5 * 60_000);
}
async function releaseLeases() {
  if (renewTimer) clearInterval(renewTimer);
  for (const key of held) await q("DELETE FROM worker_locks WHERE key = $1 AND owner = $2", [key, LOCK_OWNER]).catch(() => {});
  held.clear();
}

async function realRun() {
  if (!UUID_RE.test(CONFIRM)) { console.error("--confirm must name a plan's id"); process.exitCode = 1; return; }
  if (!(await takeLease(TRIM_LEASE_KEY))) { log("another trim run holds the lease, so this run exits"); return; }
  renewLeases();
  try {
    const cap = await readCapSettings(pool);
    const refused = await tx(async (c) => {
      const { rows: [run] } = await c.query(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1 FOR UPDATE`, [CONFIRM]);
      const why = confirmRefusal(run ?? null, { now: Date.now(), enabled: cap.enabled, limit: cap.limit, feedOk: FEED.ok, kind: "trim" });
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
    const only = onlySet();
    const work = trims.filter((t) => !only.size || only.has(`${t.instance_url}#${t.campaign_id}`));
    if (only.size && work.length < only.size) log(`${only.size - work.length} campaign(s) in --only are not open in this plan`);
    if (!work.length) { log("nothing left to do in this plan"); }
    log(`plan ${CONFIRM}: ${work.length} campaign(s) to work, the cap ${fmt(LIMIT)}` +
        `${Number.isFinite(MAX) ? `, at most ${fmt(MAX)} contact(s) this run` : ""} (${LANES} lane(s) and ${RPS} req/s per install)`);
    const ends = await inLanes(work, trimCampaign);
    await closeRun(CONFIRM);
    const { rows: [sum] } = await q(
      `SELECT coalesce(sum(removed), 0)::int AS removed, coalesce(sum(planned), 0)::int AS planned, coalesce(sum(gone), 0)::int AS gone,
              count(*) FILTER (WHERE status IN ('planned', 'running', 'stopped', 'failed'))::int AS open
         FROM campaign_cap_trims WHERE run_id = $1`, [CONFIRM]);
    log(`this run: ${Object.entries(ends).map(([k, n]) => `${n} ${k}`).join(", ") || "no campaign worked"}; ` +
        `${stats.calls} Bison call(s)${stats.waits ? `, ${stats.waits} rate-limit wait(s)` : ""}`);
    log(`the plan: ${fmt(sum.removed)} of ${fmt(sum.planned)} out, ${fmt(sum.gone)} already gone when removed, ${sum.open} campaign(s) still open`);
    if (ends.failed) process.exitCode = 1;
  } finally {
    await releaseLeases();
  }
}

const onlySet = () => new Set(ONLY.map((s) => { const [, i, id] = CAMPAIGN_RE.exec(s); return `${i.toLowerCase()}#${id}`; }));

/** Works rows in lanes per install. { status: count }. stopOnBudget: no more rows once the run's budget is spent (the trim). */
async function inLanes(work, fn, { stopOnBudget = true } = {}) {
  const byInst = new Map();
  for (const t of work) { if (!byInst.has(t.instance_url)) byInst.set(t.instance_url, []); byInst.get(t.instance_url).push(t); }
  const ends = {};
  await Promise.all([...byInst].map(([, queue]) =>
    Promise.all(Array.from({ length: Math.min(LANES, queue.length) }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        if (stopping || (stopOnBudget && budget.left <= 0)) return;
        let end;
        try { end = await fn(t); } catch (e) {
          end = await finish(t, "failed", `error: ${e instanceof Error ? e.message : String(e)}`).catch(() => "failed");
        }
        ends[end] = (ends[end] ?? 0) + 1;
      }
    }))));
  return ends;
}

/** A run is finished once every one of its campaigns is done, short or skipped. */
async function closeRun(runId) {
  await q(`UPDATE campaign_cap_trim_runs SET finished_at = now()
            WHERE id = $1 AND finished_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM campaign_cap_trims WHERE run_id = $1 AND status NOT IN ('done', 'short', 'skipped'))`, [runId]);
}

// ── Status (the trim's) ──────────────────────────────────────────────────────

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

// ── The swap: what waits, what is on its way ─────────────────────────────────

/**
 * The swap's view of Bison and of who our clients are, read once a run: every
 * install's campaign list (names, status, total_leads), the freemail domains
 * and the clients' installs (as the push worker routes a lead).
 */
async function swapWorld() {
  const campaigns = [];
  for (const inst of Object.keys(KEYS)) {
    for (const c of await listCampaigns(inst)) campaigns.push({ ...c, instance_url: normInstall(inst) });
  }
  const byKey = new Map(campaigns.map((c) => [campaignKey(c.instance_url, c.id), c]));
  const byTag = new Map();
  for (const c of campaigns) {
    const t = campaignTag(c.name);
    if (!t) continue;
    if (!byTag.has(t)) byTag.set(t, []);
    byTag.get(t).push(c);
  }
  const clients = new Map((await read(CLIENTS_SQL, [TAGS.length ? TAGS : null])).map((r) => [r.tag, r]));
  const freemail = new Set((await read(`SELECT domain FROM freemail_domains`)).map((r) => String(r.domain).toLowerCase()));
  const instanceSide = new Map();
  for (const r of await read(`SELECT tag, b2b_instance, b2c_instance FROM client_tags WHERE tag IS NOT NULL`)) {
    if (r.b2b_instance) instanceSide.set(`${r.tag}|${r.b2b_instance}`, "b2b");
    if (r.b2c_instance) instanceSide.set(`${r.tag}|${r.b2c_instance}`, "b2c");
  }
  // The overflow rule's switch, read once a run (a failure reads as off: the waiting leads keep their own campaign).
  const overflow = await readOverflowSettingsSafely(pool, { label: "campaign-swap" });
  return { byKey, byTag, clients, freemail, instanceSide, rr: await readRrSettings(pool), overflow };
}

/**
 * Why this run leaves a campaign alone because it was renamed since the run
 * read Bison's lists so that its name gives another bucket on its install's
 * side, or none (the per-provider routing, TASK-5B Step 2): its waiting leads
 * were matched to it by the old name (putBackTarget, which also keeps a
 * bespoke campaign's own leads), so they wait for the next run. null when the
 * name gives the same, or the run did not know the campaign.
 */
function renamedWhy(world, cl, inst, campaign) {
  const was = world.byKey.get(campaignKey(inst, campaign.id));
  const side = sidesOf({ b2b: cl.b2b_instance, b2c: cl.b2c_instance }).get(normInstall(inst));
  if (!was || !side || String(was.name ?? "") === String(campaign.name ?? "")) return null;
  const before = suggestBucketFromName(was.name, side);
  const now = suggestBucketFromName(campaign.name, side);
  if (before === now) return null;
  return `the campaign was renamed since the run read Bison's lists ("${String(was.name ?? "").trim()}" is now "${String(campaign.name ?? "").trim()}", ` +
         `${before ?? "no bucket"} -> ${now ?? "no bucket"}): its new leads wait for the next run`;
}

/**
 * How many new leads each campaign already has on its way, per lead and per the campaign it will really go to.
 * keepOut: the keep-out list's rows of the open leads (readKeepOutByLead). A lead the list keeps out of a campaign
 * (scope 'client' for the client, or scope 'campaign' for that campaign: migration 173) is not on its way there: the
 * push worker skips it, so no contact is taken out to make room for it. It still counts as on its way for the
 * waiting set (waitingOf's flying set), which only keeps a lead from being counted twice.
 */
function inFlightByCampaign(open, tag, world, keepOut = new Map()) {
  const seen = new Set();
  const n = new Map();
  for (const r of open) {
    if (!NEW_LEAD_SOURCES.includes(r.src)) continue;
    const kept = keepOut.get(r.lead_id);
    for (const k of inFlightTargets({ batchCampaigns: r.campaigns, targetCampaigns: r.target_campaigns, email: r.email, esp: r.esp, tag,
      freemail: world.freemail, instanceSide: world.instanceSide })) {
      if (seen.has(`${r.lead_id}|${k}`)) continue;
      seen.add(`${r.lead_id}|${k}`);
      if (kept?.length) {
        const at = k.lastIndexOf("#");
        const target = { instance_url: k.slice(0, at), id: k.slice(at + 1) };
        const entry = (Array.isArray(r.campaigns) ? r.campaigns : []).find((c) => c && c.id != null && campaignKey(c.instance_url, c.id) === k);
        const targetName = world.byKey.get(k)?.name ?? entry?.name ?? null;
        if (keepOutVerdict({ rows: kept, target, targetName, batchTag: tag })) continue;
      }
      n.set(k, (n.get(k) ?? 0) + 1);
    }
  }
  return n;
}

/**
 * A client's new leads waiting at the cap, per campaign (campaignKey ->
 * { campaign, side, leads: [{ lead_id, held_at }] }), after every check a push
 * makes (filters false: the base gate only, for a client left alone), with
 * what is on its way and why the others wait. Each lead's campaign is the one
 * of its own ESP bucket (putBackTarget, by its esp and address).
 */
async function waitingOf(cl, world, { filters = true } = {}) {
  const tag = cl.tag;
  const why = {};
  const note = (k, n = 1) => { if (n > 0) why[k] = (why[k] ?? 0) + n; };
  let rows = await read(WAITING_NEW_SQL, [tag, CAP_REASON, [...NEW_LEAD_SOURCES]], "300s");
  const open = await read(OPEN_LEADS_SQL, [tag]);
  const flying = new Set(open.map((r) => r.lead_id));
  const before = rows.length;
  rows = rows.filter((r) => !flying.has(r.lead_id));
  note("already on its way in an open push", before - rows.length);
  let qv = null;
  let rrNotReady = null;
  if (filters && rows.length) {
    const keep = async (label, keepIds) => {
      const n0 = rows.length;
      rows = rows.filter((r) => keepIds.has(r.lead_id));
      note(label, n0 - rows.length);
    };
    // The client's rules and never-contact (the worker's per-client statement), and the fit gate's check while it applies.
    const { rows: [cond] } = await q(`SELECT fn_client_eligibility_conditions($1) AS conds`, [tag]);
    const where = Array.isArray(cond?.conds) && cond.conds.length ? cond.conds.join(" and ") : null;
    if (where) {
      const fitCheck = await fitCheckOn(pool, tag);
      const ok = new Set();
      for (const part of chunks(rows.map((r) => r.lead_id), 5_000)) {
        for (const r of await read(eligibilitySql(where, fitCheck), [part], "300s")) if (!r.fit) ok.add(r.id);
      }
      await keep("left out by the client's rules, never-contact or the fit gate", ok);
    }
    // ReplyRouter's lists, while their check is on (as the worker applies them).
    if (world.rr.enabled && rows.length) {
      const ready = await rrReadiness(pool, [tag]);
      if (!ready.exclusions) rrNotReady = "ReplyRouter's exclusion list is not copied yet (no push runs)";
      else {
        const ok = new Set();
        for (const part of chunks(rows.map((r) => r.lead_id), 5_000)) {
          for (const r of await read(RR_GATE_SQL, [part, tag], "300s")) if (!rrSkipReason(r)) ok.add(r.id);
        }
        await keep("on ReplyRouter's lists for the client", ok);
      }
    }
    // A written question value when the client's pushes send one.
    qv = await questionVariableOf(pool, tag);
    if (qv && rows.length) {
      const ok = new Set();
      for (const part of chunks(rows.map((r) => r.lead_id), 5_000)) for (const r of await read(WRITTEN_SQL, [qv.id, part])) ok.add(r.lead_id);
      await keep(`${copyTag(qv.name)} not written yet`, ok);
    }
  }
  const lookup = putBackLookup(world.byTag.get(tag) ?? [], world.byKey, { tag, b2b: cl.b2b_instance, b2c: cl.b2c_instance },
    overflowFor(world.overflow, tag));
  const sides = lookup.sides;
  // THE KEEP-OUT LIST (migration 173): WAITING_NEW_SQL already left out every
  // lead kept out for the client; a lead kept out of the campaign it would
  // wait for (scope 'campaign') is left out here, once that campaign is
  // chosen, so no contact is ever taken out to make room for it.
  const keepOut = rows.length ? await readKeepOutByLead({ query: async (s, p) => ({ rows: await read(s, p, "120s") }) }, rows.map((r) => r.lead_id)) : new Map();
  const byCampaign = new Map();
  // The overflow rule's moves (only with move_held_new): a lead the Bison mirror shows in a campaign the rule passed over stays.
  const placed = [];
  const byLosers = new Map();
  for (const r of rows) {
    const [first] = heldTargets(r);
    if (!first) { note("no campaign recorded"); continue; }
    const t = putBackTarget({ instance_url: first.instance_url, campaign_id: first.id }, { esp: r.esp, email: r.email }, lookup, { newLead: true });
    // A lead the rule could not decide for is placed by its own campaign's rule; only one that waits says why, once.
    if (t.why) { note(t.undecided ? `${t.why} (the overflow rule could not decide: ${t.undecided})` : t.why); continue; }
    if (keepOutVerdict({ rows: keepOut.get(r.lead_id), target: t.campaign, targetName: t.campaign.name, batchTag: tag })) {
      note("kept out of the campaign it waits for (client_keep_out)");
      continue;
    }
    placed.push([r, t]);
    if (!t.overflow || !t.instead) continue;
    const k = t.losers.map((x) => campaignKey(x.instance_url, x.id)).sort().join(",");
    if (!byLosers.has(k)) byLosers.set(k, { losers: t.losers, leads: [] });
    byLosers.get(k).leads.push(r.lead_id);
  }
  const passedOver = new Set();
  for (const g of byLosers.values()) for (const id of await inCampaignsByMirror(pool, g.leads, g.losers)) passedOver.add(id);
  for (const [r, t] of placed) {
    if (t.overflow && t.instead && passedOver.has(r.lead_id)) {
      note(`in ${t.losers.map((x) => `#${x.id}`).join(", ")} by the Bison mirror, so not moved to #${t.campaign.id}`);
      continue;
    }
    const k = campaignKey(t.campaign.instance_url, t.campaign.id);
    if (!byCampaign.has(k)) byCampaign.set(k, { campaign: t.campaign, side: t.side, leads: [] });
    byCampaign.get(k).leads.push({ lead_id: r.lead_id, held_at: r.created_at });
  }
  // THE KEEP-OUT LIST (migration 173): the open new-lead pushes' leads the list keeps out of their campaign are not
  // counted as on their way there (inFlightByCampaign), whenever their row was added.
  const openIds = [...new Set(open.filter((r) => NEW_LEAD_SOURCES.includes(r.src) && r.lead_id).map((r) => r.lead_id))];
  const openKeepOut = openIds.length ? await readKeepOutByLead({ query: async (s, p) => ({ rows: await read(s, p, "120s") }) }, openIds) : new Map();
  return { byCampaign, why, qv, rrNotReady, inFlight: inFlightByCampaign(open, tag, world, openKeepOut), sides };
}

/** The campaigns busy now (an open push of another kind names them). */
const busyKeys = async () => new Set((await read(BUSY_SQL, [[...NEW_LEAD_SOURCES]])).map((r) => campaignKey(r.install, r.campaign_id)));

/** Bison's count trails the last removal from this campaign? Its why, or null. */
async function trailingWhy(t, total, runId) {
  const [last] = await read(LAST_REMOVAL_SQL, [t.instance_url, String(t.campaign_id), runId]);
  if (!last) return null;
  const [a] = await read(ATTACHED_SINCE_SQL, [t.client_tag, last.at, String(t.campaign_id), t.instance_url], "300s");
  const attachedSince = Number(a?.n) || 0;
  if (!countTrailing({ total, last, attachedSince })) return null;
  return `Bison's count (${fmt(total)}) still trails the last removal (${fmt(last.total_before)} before, ${fmt(last.removed)} out, ` +
         `${fmt(attachedSince)} attached by our pushes since): left for the next run`;
}

const recentlyWorked = async (t, runId) =>
  (await read(RECENT_WORK_SQL, [t.instance_url, String(t.campaign_id), RECENT_MINUTES, runId]))[0]?.recent === true;

// ── The swap's plan ──────────────────────────────────────────────────────────

/**
 * Plans a swap run: per client that may receive, per campaign where new leads
 * wait, planned (need) or skipped (why). Writes the run and its rows; returns
 * the run's id and rows. auto: needs over max_per_campaign are skipped as
 * "needs the trim" (a person's --confirm takes them).
 */
async function swapPlan({ settings, cap, world, auto }) {
  const runId = randomUUID();
  const rows = [];
  const busy = await busyKeys();
  let resetFeed = FEED.ok;
  const clientNotes = [];
  for (const cl of world.clients.values()) {
    if (stopping) break;
    const tag = cl.tag;
    const leftAlone = cl.block ? `${tag} cannot receive leads now (${cl.block})`
      : settings.leaveOut.includes(tag) ? `${tag} is on the swap's leave_out list (a hard reset)`
      : null;
    let reset = null;
    if (!leftAlone && FEED.ok) {
      try {
        const open = await openResets(FEED, tag);
        if (open.length) reset = `ReplyRouter hard reset running for ${tag} (#${open.map((o) => o.resetId).join(", #")})`;
      } catch (e) {
        resetFeed = false;
        reset = `ReplyRouter's hard-reset status could not be read (${e.message})`;
      }
    }
    const skipAll = leftAlone ?? reset;
    const w = await waitingOf(cl, world, { filters: !skipAll });
    if (Object.keys(w.why).length) clientNotes.push(`${tag}: ${Object.entries(w.why).map(([k, n]) => `${fmt(n)} ${k}`).join("; ")}`);
    if (!w.byCampaign.size) continue;
    for (const [k, slot] of w.byCampaign) {
      const c = slot.campaign;
      const W = slot.leads.length;
      const F = w.inFlight.get(k) ?? 0;
      const total = Number(c.total_leads);
      const row = {
        inst: normInstall(c.instance_url), id: String(c.id), name: String(c.name ?? ""), status: String(c.status ?? ""), tag,
        total: Number.isSafeInteger(total) ? total : 0, emailed: Number.isFinite(Number(c.total_leads_contacted)) ? Number(c.total_leads_contacted) : null,
        waiting: W, inFlight: F, planned: 0, why: null, sample: null,
      };
      const t = { instance_url: row.inst, campaign_id: row.id, client_tag: tag };
      if (skipAll) row.why = skipAll;
      else if (w.rrNotReady) row.why = w.rrNotReady;
      else if (lower(c.status) === "paused") row.why = "the campaign is paused: none of its contacts may go";
      else if (!Number.isSafeInteger(total) || total < 0) row.why = "Bison gave no lead count for the campaign";
      else if (busy.has(k)) row.why = "busy: an open push of another kind names it (it would take the room first)";
      else if (await recentlyWorked(t, runId)) row.why = `the trim or the swap worked it in the last ${RECENT_MINUTES} minutes (Bison's count may trail it)`;
      else {
        const trail = await trailingWhy(t, total, runId);
        if (trail) row.why = trail;
        else {
          const need = swapNeed({ total, inFlight: F, waiting: W, limit: cap.limit });
          if (need > settings.maxPerCampaign) {
            if (auto) row.why = `needs the trim: ${fmt(need)} to take out is over the per-campaign limit (${fmt(settings.maxPerCampaign)}): make a plan with --swap --dry-run and confirm it by hand`;
            else { row.planned = need; row.why = `over the per-campaign limit (${fmt(settings.maxPerCampaign)}): only a person's --confirm takes it out`; }
          } else row.planned = need;
        }
      }
      row.go = !row.why || row.planned > 0;
      rows.push(row);
    }
  }
  return { runId, rows, resetFeed, clientNotes };
}

/** Writes a swap plan: the run (kind 'swap') and one row per campaign. */
async function writeSwapPlan({ runId, rows, resetFeed, cap, settings }) {
  const go = rows.filter((r) => r.go);
  await tx(async (c) => {
    await c.query(
      `INSERT INTO campaign_cap_trim_runs (id, kind, cap_limit, scope, planned, planned_leads, reset_feed, run_by, settings)
       VALUES ($1, 'swap', $2, $3::jsonb, $4, $5, $6, $7, $8::jsonb)`,
      [runId, cap.limit, JSON.stringify({ tags: TAGS }), go.length, go.reduce((n, r) => n + r.planned, 0), resetFeed, BY,
        JSON.stringify({ ...settings, why: undefined })]);
    if (rows.length) {
      await c.query(
        `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, campaign_name, campaign_status, client_tag,
                                         total_at_plan, emailed_at_plan, planned, status, why, sample, waiting_new, in_flight)
         SELECT $1, x.inst, x.id, x.name, x.status, x.tag, x.total, x.emailed, x.planned,
                CASE WHEN x.go THEN 'planned' ELSE 'skipped' END, x.why, x.sample, x.waiting, x."inFlight"
           FROM jsonb_to_recordset($2::jsonb) AS x(inst text, id text, name text, status text, tag text, total int, emailed int,
                                                     planned int, go boolean, why text, sample jsonb, waiting int, "inFlight" int)`,
        [runId, JSON.stringify(rows)]);
    }
  });
}

// ── The swap's real run, per campaign ────────────────────────────────────────

/**
 * Reads the count again after a walk until it shows the removals (expected or
 * below), at most RECOUNT_TRIES reads RECOUNT_GAP_MS apart; the last read
 * stands. null when it cannot be read.
 */
async function recount(inst, cid, expected) {
  let last = null;
  for (let i = 0; i < (stopping ? 1 : RECOUNT_TRIES); i++) {
    if (i) await sleep(RECOUNT_GAP_MS);
    const r = await bisonGet(inst, `/api/campaigns/${cid}`);
    try { last = campaignTotal(r.json, cid); } catch { continue; }
    if (last <= expected) return last;
  }
  return last;
}

/**
 * The waiting new leads into the room: ONE push batch, under the client's lock
 * (the refill's and the bounce-recovery put-back's), with what is busy, on its
 * way and in flight read again under it. Never an empty batch.
 */
async function queueSwap(t, { campaign, side, leads, qv, totalAfter, runId, world }) {
  const tag = t.client_tag;
  const key = campaignKey(t.instance_url, t.campaign_id);
  return tx(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('campaign-refill:' || $1))`, [tag]);
    const { rows: [b] } = await db.query(BUSY_ONE_SQL, [[...NEW_LEAD_SOURCES], t.instance_url, String(t.campaign_id)]);
    if (b?.busy) return { busy: true, queued: 0, batchIds: [], room: 0, inFlight: null };
    const { rows: open } = await db.query(OPEN_LEADS_SQL, [tag]);
    const flying = new Set(open.map((r) => r.lead_id));
    const inFlight = inFlightByCampaign(open, tag, world).get(key) ?? 0;
    const room = roomOf({ limit: LIMIT, total: totalAfter, inFlight });
    const ids = leads.map((l) => l.lead_id).filter((id) => !flying.has(id)).slice(0, Math.min(room, BATCH_MAX));
    if (!ids.length) return { busy: false, queued: 0, batchIds: [], room, inFlight };
    const status = await scoringStatusFor(db, tag);
    const { rows: [tm] } = await db.query(`SELECT ${TARGET_MARKET_COLUMNS} FROM client_targeting WHERE client_tag = $1`, [tag]);
    const { rows: [nb] } = await db.query(insertBatchSql({ withVar: Boolean(qv) }), [
      JSON.stringify([batchCampaign({ ...campaign, instance_url: t.instance_url }, { side })]), tm ? JSON.stringify(tm) : null, ids, tag,
      JSON.stringify(swapPushOptions({ runId, trimId: Number(t.id) })), status, ...(qv ? [qv.id, qv.name] : []),
    ]);
    if (!nb?.id) throw new Error("the push batch was not inserted");
    await db.query(`INSERT INTO audit_logs (action, performed_by, details) VALUES ('bison_push_batch_queued', NULL, $1)`, [
      `Queued Bison push batch ${nb.id} to ${campaign.name || `#${t.campaign_id}`} (#${t.campaign_id}): the 50K swap (run ${runId}), ` +
      `${plural(ids.length, "new lead")} held at the cap, into the room made by taking out never-emailed reused contacts` +
      `${status === "scoring" ? ", waiting for fit scoring" : ""}${qv ? `, sending ${copyTag(qv.name)}` : ""}`,
    ]);
    await db.query(`UPDATE campaign_cap_trims SET queued = queued + $2, batch_ids = batch_ids || $3::uuid[], updated_at = now() WHERE id = $1`,
      [t.id, ids.length, [nb.id]]);
    return { busy: false, queued: ids.length, batchIds: [nb.id], room, inFlight };
  });
}

/** One campaign of a swap run, from where it stands. Returns its final status for this run. */
async function swapCampaign(t, sw) {
  const inst = t.instance_url;
  const cid = String(t.campaign_id);
  const tag = t.client_tag;
  const key = campaignKey(inst, cid);
  const label = `${shortInst(inst)} #${cid} (${tag})`;
  if (!KEYS[inst]) return finish(t, "failed", `no API key for ${inst}`);
  // The switches are read again for every campaign: the swap switched off (or
  // made invalid), a client put on leave_out, the cap off or a new limit stop it.
  const settings = await readSwapSettings(pool);
  if (!settings.enabled) {
    stopNow(settings.why ? `the swap's switch is not valid: ${settings.why}` : "the swap was switched off");
    return finish(t, "stopped", `stopped (${stopWhy})`);
  }
  if (settings.leaveOut.includes(tag)) return finish(t, "skipped", `${tag} is on the swap's leave_out list (a hard reset)`);
  const capNow = await readCapSettings(pool);
  if (!capNow.enabled || capNow.limit !== LIMIT) {
    stopNow(capNow.enabled ? `the cap's limit changed to ${capNow.limit}` : "the cap was switched off");
    return finish(t, "stopped", `stopped (${stopWhy}): run again`);
  }

  await settleRemoving(t);
  ({ rows: [t] } = await q(`SELECT * FROM campaign_cap_trims WHERE id = $1`, [t.id]));

  const cl = sw.world.clients.get(tag);
  if (!cl) return finish(t, "skipped", `no client ${tag}`);
  const [blk] = await read(`SELECT public.fn_client_receive_block($1) AS block`, [tag]);
  if (blk?.block) return finish(t, "skipped", `${tag} cannot receive leads now (${blk.block})`);
  let open;
  try { open = await openResets(FEED, tag); } catch (e) {
    return finish(t, "stopped", `ReplyRouter's hard-reset status could not be read (${e.message}): run again`);
  }
  if (open.length) return finish(t, "skipped", `ReplyRouter hard reset running for ${tag} (#${open.map((o) => o.resetId).join(", #")})`);

  const cr = await bisonGet(inst, `/api/campaigns/${cid}`);
  if (cr.status === 404) return finish(t, "skipped", "the campaign is gone");
  if (!okJson(cr)) return finish(t, "failed", `the campaign could not be read: ${describe(cr)}`);
  const c = cr.json.data ?? cr.json;
  learnCampaigns(inst, [c], false);
  const cstatus = lower(c.status);
  if (SWAP_SKIP_STATUSES.has(cstatus)) {
    return finish(t, "skipped", cstatus === "paused" ? "the campaign is paused: none of its contacts may go" : `campaign is ${cstatus} now`);
  }
  if (isNurtureName(c.name) || campaignTag(c.name) !== tag) return finish(t, "skipped", "the campaign was renamed since the plan");
  // Renamed since the run read Bison's lists to a name of another bucket: left alone before its walk (its waiting leads were matched by the old name).
  const renamed = renamedWhy(sw.world, cl, inst, c);
  if (renamed) return finish(t, "skipped", renamed);
  let total;
  try { total = campaignTotal(cr.json, cid); } catch (e) { return finish(t, "failed", e.message); }
  if (await recentlyWorked(t, sw.runId)) {
    return finish(t, "skipped", `the trim or the swap worked it in the last ${RECENT_MINUTES} minutes (Bison's count may trail it)`);
  }
  const trail = await trailingWhy(t, total, sw.runId);
  if (trail) return finish(t, "skipped", trail);
  const [busyRow] = await read(BUSY_ONE_SQL, [[...NEW_LEAD_SOURCES], inst, cid]);
  if (busyRow?.busy) return finish(t, "skipped", "busy: an open push of another kind names it (it would take the room first)");

  // What waits for it and what is on its way, now.
  if (!sw.waiting.has(tag)) sw.waiting.set(tag, waitingOf(cl, sw.world));
  const w = await sw.waiting.get(tag);
  if (w.rrNotReady) return finish(t, "skipped", w.rrNotReady);
  const slot = w.byCampaign.get(key);
  const W = slot?.leads.length ?? 0;
  const F = w.inFlight.get(key) ?? 0;
  if (!W) {
    await q(`UPDATE campaign_cap_trims SET waiting_new = 0, in_flight = $2, updated_at = now() WHERE id = $1`, [t.id, F]);
    return finish(t, "skipped", "no new lead waits for it now");
  }
  const need = swapNeed({ total, inFlight: F, waiting: W, limit: LIMIT });
  const target = Math.max(0, Math.min(t.planned - t.removed, need));
  if (sw.auto && target > settings.maxPerCampaign) {
    return finish(t, "skipped", `needs the trim: ${fmt(target)} to take out is over the per-campaign limit (${fmt(settings.maxPerCampaign)})`);
  }
  await q(`UPDATE campaign_cap_trims SET status = 'running', why = NULL, started_at = coalesce(started_at, now()),
                  total_before = coalesce(total_before, $2), waiting_new = $3, in_flight = $4, updated_at = now() WHERE id = $1`,
    [t.id, total, W, F]);
  t.total_before = t.total_before ?? total;

  let walked = { status: "done", why: null, removedNow: 0, goneNow: 0 };
  if (target > 0) {
    log(`${label}: ${fmt(total)} in, ${fmt(W)} new lead(s) waiting, ${fmt(F)} on their way: taking out ${fmt(target)}`);
    walked = await walk(t, t.removed + target, {
      reason: "swapped", swap: true, rules: settings, liveNeed: (live) => Math.max(0, live + F + W - LIMIT),
      pageBudget: { idle: IDLE, max: MAXP }, label,
      budgetWhy: "the run's limit is reached (--max, or the day's max_per_day): the rest next run",
    });
  } else {
    log(`${label}: ${fmt(total)} in, ${fmt(W)} new lead(s) waiting, ${fmt(F)} on their way: room enough, nothing to take out`);
  }
  if (walked.status === "failed") return finish(t, "failed", walked.why);

  // The count again, then the new leads into the room.
  const totalAfter = await recount(inst, cid, total - walked.removedNow - walked.goneNow);
  if (totalAfter == null) return finish(t, "failed", "the campaign's count could not be read after the walk: its new leads go next run");
  const qd = await queueSwap(t, { campaign: c, side: slot.side, leads: slot.leads, qv: w.qv, totalAfter, runId: sw.runId, world: sw.world });
  const said = `${fmt(walked.removedNow)} out${walked.goneNow ? ` (${fmt(walked.goneNow)} taken out by someone else)` : ""}, ` +
               `Bison now says ${fmt(totalAfter)}; ${qd.busy ? "busy now (an open push of another kind names it): nothing queued" :
                 `${plural(qd.queued, "new lead")} queued (room ${fmt(qd.room)})`}`;
  log(`${label}: ${said}`);
  let why = walked.why;
  if (qd.busy) why = `${why ? `${why}; ` : ""}a push of another kind opened to it meanwhile: its new leads go next run`;
  else if (qd.queued < W) why = `${why ? `${why}; ` : ""}${fmt(W - qd.queued)} new lead(s) wait for room (the next run)`;
  if (qd.inFlight != null) await q(`UPDATE campaign_cap_trims SET in_flight = $2 WHERE id = $1`, [t.id, qd.inFlight]);
  return finish(t, walked.status, why, { totalAfter });
}

// ── The swap: settling earlier runs ──────────────────────────────────────────

async function settleSwaps() {
  // Contacts a cut-off swap left 'removing', wherever the next plan goes.
  const { rows: half } = await q(
    `SELECT DISTINCT b.instance_url, b.campaign_id
       FROM campaign_cap_trim_runs r JOIN campaign_cap_trims t ON t.run_id = r.id
       JOIN campaign_cap_backlog b ON b.trim_id = t.id AND b.status = 'removing'
      WHERE r.kind = 'swap'`);
  for (const h of half) if (KEYS[h.instance_url]) await settleRemoving(h);
  // What earlier swap batches did, once each is finished.
  const { rows } = await q(
    `SELECT t.id, t.batch_ids::text[] AS batch_ids FROM campaign_cap_trim_runs r JOIN campaign_cap_trims t ON t.run_id = r.id
      WHERE r.kind = 'swap' AND cardinality(t.batch_ids) > 0 AND t.placed IS NULL`);
  let settled = 0;
  const sum = { placed: 0, heldAgain: 0, refused: 0 };
  for (const r of rows) {
    const batches = await read(SWAP_BATCHES_SQL, [r.batch_ids, CAP_REASON], "120s");
    const outcomes = batches.map(batchOutcome);
    if (batches.length !== r.batch_ids.length || outcomes.some((o) => !o)) continue;
    const s = outcomes.reduce((a, o) => ({ placed: a.placed + o.placed, heldAgain: a.heldAgain + o.heldAgain, refused: a.refused + o.refused }),
      { placed: 0, heldAgain: 0, refused: 0 });
    await q(`UPDATE campaign_cap_trims SET placed = $2, held_again = $3, refused = $4, updated_at = now() WHERE id = $1 AND placed IS NULL`,
      [r.id, s.placed, s.heldAgain, s.refused]);
    settled++;
    sum.placed += s.placed; sum.heldAgain += s.heldAgain; sum.refused += s.refused;
  }
  if (settled) {
    log(`earlier swaps: ${plural(settled, "campaign")} settled: ${fmt(sum.placed)} new lead(s) placed, ${fmt(sum.heldAgain)} held again ` +
        `(they wait for the next swap), ${fmt(sum.refused)} refused`);
  }
  // Contacts an undo queued back.
  const back = await settleQueued(pool);
  if (back.restored + back.waiting + back.dropped) {
    log(`contacts queued back before: ${fmt(back.restored)} back in, ${fmt(back.waiting)} waiting again, ${fmt(back.dropped)} dropped`);
  }
}

// ── The swap: the runs ───────────────────────────────────────────────────────

/** The check every swap that removes makes first: the reset feed. A refusal's words, or null. */
function swapRefusal() {
  if (!FEED.ok) return `ReplyRouter's hard-reset status is not configured (${FEED.missing.join(", ")}): the swap leaves a client alone while its reset runs`;
  return null;
}

/** Takes the trim's and the refill's leases; false (both released) when either is held. */
async function swapLeases() {
  if (!(await takeLease(TRIM_LEASE_KEY))) { log("a trim or another swap holds the trim's lease, so this run exits"); return false; }
  if (!(await takeLease(REFILL_LEASE_KEY))) {
    await releaseLeases();
    log("the refill (or another swap) holds the refill's lease, so this run exits");
    return false;
  }
  renewLeases();
  return true;
}

/** Works a swap run's open campaigns. */
async function swapExecute(runId, { auto, settings, world }) {
  const removedToday = (await read(REMOVED_TODAY_SQL))[0]?.n ?? 0;
  budget.left = Math.min(MAX, Math.max(0, settings.maxPerDay - removedToday));
  const { rows: trims } = await q(
    `SELECT * FROM campaign_cap_trims WHERE run_id = $1 AND status IN ('planned', 'running', 'stopped', 'failed')
      ORDER BY planned - removed DESC, id`, [runId]);
  const only = onlySet();
  const work = trims.filter((t) => !only.size || only.has(`${t.instance_url}#${t.campaign_id}`));
  if (only.size && work.length < only.size) log(`${only.size - work.length} campaign(s) in --only are not open in this plan`);
  log(`swap ${runId}: ${plural(work.length, "campaign")} to work, the cap ${fmt(LIMIT)}, at most ${fmt(budget.left)} contact(s) out ` +
      `(${fmt(removedToday)} already out today, the day's limit ${fmt(settings.maxPerDay)}${Number.isFinite(MAX) ? `, --max ${fmt(MAX)}` : ""})`);
  const sw = { runId, auto, world, waiting: new Map() };
  if (budget.left <= 0 && work.length) log("the day's limit is reached: no contact is taken out (a campaign with room still gets its new leads next run)");
  // The day's limit spent: each campaign is still looked at, so one with room gets its new leads.
  const ends = await inLanes(work, (t) => swapCampaign(t, sw), { stopOnBudget: false });
  await closeRun(runId);
  const { rows: [sum] } = await q(
    `SELECT coalesce(sum(removed), 0)::int AS removed, coalesce(sum(queued), 0)::int AS queued, coalesce(sum(waiting_new), 0)::int AS waiting,
            count(*) FILTER (WHERE status IN ('planned', 'running', 'stopped', 'failed'))::int AS open
       FROM campaign_cap_trims WHERE run_id = $1`, [runId]);
  log(`this run: ${Object.entries(ends).map(([k, n]) => `${n} ${k}`).join(", ") || "no campaign worked"}; ` +
      `${fmt(sum.removed)} reused contact(s) out, ${fmt(sum.queued)} new lead(s) queued of ${fmt(sum.waiting)} waiting; ` +
      `${stats.calls} Bison call(s)${stats.waits ? `, ${stats.waits} rate-limit wait(s)` : ""}`);
  if (ends.failed) process.exitCode = 1;
}

/** The daily run: plan and carry out, within the switch's limits. */
async function swapAuto() {
  const settings = await readSwapSettings(pool);
  if (settings.why) { console.error(ts(), `refused: the swap's switch is not valid: ${settings.why}`); process.exitCode = 1; return; }
  if (!settings.enabled) { log("the swap is off (enrich_settings.campaign_swap)"); return; }
  const cap = await readCapSettings(pool);
  const refused = swapRefusal();
  if (refused) { console.error(ts(), `refused: ${refused}`); process.exitCode = 1; return; }
  if (!cap.enabled) { log("the 50K cap is off: nothing waits at it, so nothing is swapped"); return; }
  if (!(await swapLeases())) return;
  try {
    LIMIT = cap.limit;
    await settleSwaps();
    const world = await swapWorld();
    const plan = await swapPlan({ settings, cap, world, auto: true });
    await writeSwapPlan({ ...plan, cap, settings });
    for (const n of plan.clientNotes) log(`  waiting but not counted: ${n}`);
    await q(`UPDATE campaign_cap_trim_runs SET confirmed_at = now(), confirmed_by = $2 WHERE id = $1`, [plan.runId, BY]);
    const skipped = plan.rows.filter((r) => !r.go);
    log(`swap ${plan.runId} planned: ${plural(plan.rows.length - skipped.length, "campaign")} to work, ${skipped.length} left alone`);
    for (const r of skipped) log(`  ${shortInst(r.inst).padEnd(16)} #${r.id.padEnd(6)} ${String(r.tag).padEnd(8)} ${fmt(r.waiting)} waiting: ${r.why}`);
    await swapExecute(plan.runId, { auto: true, settings, world });
  } finally {
    await releaseLeases();
  }
}

/** --swap --dry-run: the plan, and a look at each planned campaign's newest contacts. Removes nothing; works with the switch off. */
async function swapDryRun() {
  const settings = await readSwapSettings(pool);
  const cap = await readCapSettings(pool);
  const world = await swapWorld();
  const plan = await swapPlan({ settings, cap, world, auto: false });
  for (const r of plan.rows.filter((x) => x.go)) {
    r.sample = await sample({ instance_url: r.inst, campaign_id: r.id, client_tag: r.tag }, { swap: true, rules: settings });
  }
  await writeSwapPlan({ ...plan, cap, settings });
  const go = plan.rows.filter((r) => r.go);
  log(`swap plan ${plan.runId}: the cap ${fmt(cap.limit)} (switch ${cap.enabled ? "ON" : "off"}), the swap's switch ${settings.enabled ? "ON" : "off"}` +
      `${settings.leaveOut.length ? `, ${plural(settings.leaveOut.length, "client")} left out` : ""}`);
  log(`${plural(go.length, "campaign")} planned, ${fmt(go.reduce((n, r) => n + r.planned, 0))} contact(s) to take out for ` +
      `${fmt(go.reduce((n, r) => n + r.waiting, 0))} waiting new lead(s)`);
  for (const r of plan.rows) {
    const s = r.sample;
    const look = s?.error ? ` · newest contacts unreadable (${s.error})` : s ? ` · newest ${s.read}: ${s.would_go} would go${
      Object.keys(s.kept).length ? ` (kept: ${Object.entries(s.kept).map(([k, n]) => `${n} ${k}`).join("; ")})` : ""}` : "";
    log(`  ${shortInst(r.inst).padEnd(16)} #${r.id.padEnd(6)} ${String(r.tag).padEnd(8)} T ${fmt(r.total)}, F ${fmt(r.inFlight)}, W ${fmt(r.waiting)}: ` +
        `${r.go ? `take out ${fmt(r.planned)}` : "left alone"}${r.why ? ` · ${r.why}` : ""}${look}`);
  }
  for (const n of plan.clientNotes) log(`  waiting but not counted: ${n}`);
  if (!FEED.ok) log(`ReplyRouter's hard-reset status was NOT read (${FEED.missing.join(", ")} not set): a real swap needs it`);
  if (!cap.enabled) log("The cap's switch is off: a real swap needs it on, with the same limit");
  if (!settings.enabled) log("The swap's switch is off: --swap --confirm needs it on");
  console.log(`plan id: ${plan.runId}`);
  if (go.length) console.log(`real run (within 24 hours): node scripts/campaign-cap-trim.mjs --swap --confirm=${plan.runId}`);
}

/** --swap --confirm: a person carries out a swap plan. */
async function swapConfirm() {
  if (!UUID_RE.test(CONFIRM)) { console.error("--confirm must name a plan's id"); process.exitCode = 1; return; }
  const settings = await readSwapSettings(pool);
  const cap = await readCapSettings(pool);
  if (!settings.enabled) {
    console.error(ts(), `refused: the swap is off${settings.why ? ` (its switch is not valid: ${settings.why})` : ""}: switch it on first (enrich_settings.campaign_swap)`);
    process.exitCode = 1;
    return;
  }
  if (!(await swapLeases())) return;
  try {
    const refused = await tx(async (c) => {
      const { rows: [run] } = await c.query(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1 FOR UPDATE`, [CONFIRM]);
      const why = confirmRefusal(run ?? null, { now: Date.now(), enabled: cap.enabled, limit: cap.limit, feedOk: FEED.ok, kind: "swap" });
      if (why) return why;
      await c.query(`UPDATE campaign_cap_trim_runs SET confirmed_at = coalesce(confirmed_at, now()), confirmed_by = coalesce(confirmed_by, $2)
                      WHERE id = $1`, [CONFIRM, BY]);
      return null;
    });
    if (refused) { console.error(ts(), `refused: ${refused}`); process.exitCode = 1; return; }
    LIMIT = cap.limit;
    await settleSwaps();
    const world = await swapWorld();
    await swapExecute(CONFIRM, { auto: false, settings, world });
  } finally {
    await releaseLeases();
  }
}

/** --swap --status[=<run id>]: a swap run (the latest by default). Reads only. */
async function swapStatus() {
  if (STATUS !== "latest" && !UUID_RE.test(STATUS)) { console.error("--swap --status takes a run's id, or none for the latest"); process.exitCode = 1; return; }
  const { rows: [run] } = STATUS === "latest"
    ? await q(`SELECT * FROM campaign_cap_trim_runs WHERE kind = 'swap' ORDER BY created_at DESC LIMIT 1`)
    : await q(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1`, [STATUS]);
  if (!run || run.kind !== "swap") { console.error(STATUS === "latest" ? "No swap has run yet" : "No such swap run"); process.exitCode = 1; return; }
  console.log(`swap ${run.id}: the cap ${fmt(run.cap_limit)}, made ${run.created_at.toISOString()} by ${run.run_by ?? "?"}` +
              `${run.confirmed_at ? `, run ${run.confirmed_at.toISOString()}` : ", not run (a plan)"}` +
              `${run.finished_at ? `, finished ${run.finished_at.toISOString()}` : ""}${run.undone_at ? `, undone ${run.undone_at.toISOString()}` : ""}`);
  const { rows } = await q(`SELECT * FROM campaign_cap_trims WHERE run_id = $1 ORDER BY planned DESC, id`, [run.id]);
  for (const t of rows) {
    const settled = t.placed == null ? (t.batch_ids?.length ? ", its batch not settled yet" : "")
      : `, placed ${fmt(t.placed)}, held again ${fmt(t.held_again)}, refused ${fmt(t.refused)}`;
    console.log(`  ${shortInst(t.instance_url).padEnd(16)} #${String(t.campaign_id).padEnd(6)} ${String(t.client_tag ?? "-").padEnd(8)} ` +
                `${t.status.padEnd(8)} W ${fmt(t.waiting_new)}, F ${fmt(t.in_flight)}, ${fmt(t.removed)} of ${fmt(t.planned)} out, ` +
                `${fmt(t.queued)} queued${settled}${t.total_after != null ? `, now ${fmt(t.total_after)}` : ""}${t.why ? ` · ${t.why}` : ""}`);
  }
  const { rows: bl } = await q(
    `SELECT b.status, count(*)::int AS n FROM campaign_cap_backlog b JOIN campaign_cap_trims t ON t.id = b.trim_id
      WHERE t.run_id = $1 GROUP BY 1 ORDER BY 1`, [run.id]);
  console.log(`contacts taken out: ${bl.map((r) => `${fmt(r.n)} ${r.status}`).join(", ") || "none"}`);
}

/**
 * --swap-undo=<run id>: cancels the run's swap batches still open (fenced on
 * status, as the Exports page's cancel), then queues the contacts it took out
 * back where room allows, in the refill's put-back shape (backlog 'queued';
 * settled restored / waiting / dropped by the next swap or refill). New leads
 * already sent stay in. Needs the cap on and the reset feed; not the switch.
 * Each contact goes back to the campaign of its own ESP bucket on its install
 * (putBackTarget, by its lead's esp and address), as the refill puts back.
 */
async function swapUndo() {
  if (!UUID_RE.test(UNDO)) { console.error("--swap-undo must name a swap run's id"); process.exitCode = 1; return; }
  const { rows: [run] } = await q(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1`, [UNDO]);
  if (!run || run.kind !== "swap") { console.error("No such swap run"); process.exitCode = 1; return; }
  const cap = await readCapSettings(pool);
  if (!FEED.ok) {
    console.error(ts(), `refused: ReplyRouter's hard-reset status is not configured (${FEED.missing.join(", ")}): a client in a reset must be left alone`);
    process.exitCode = 1;
    return;
  }
  if (!cap.enabled) { console.error(ts(), "refused: the 50K cap is off (a put-back is sized by the cap)"); process.exitCode = 1; return; }
  if (!(await swapLeases())) return;
  try {
    LIMIT = cap.limit;
    const { rows: trims } = await q(`SELECT * FROM campaign_cap_trims WHERE run_id = $1 ORDER BY id`, [UNDO]);
    const batchIds = [...new Set(trims.flatMap((t) => t.batch_ids ?? []))];
    const { rows: cancelled } = batchIds.length ? await q(
      `UPDATE push_batches SET status = 'cancelled', completed_at = now(), error = 'cancelled by the swap undo'
        WHERE id = ANY ($1::uuid[]) AND status IN ('pending', 'gathering', 'processing', 'scoring') RETURNING id`, [batchIds]) : { rows: [] };
    log(`undo of swap ${UNDO}: ${plural(cancelled.length, "push batch")} of new leads cancelled (of ${batchIds.length}); new leads already sent stay in`);
    await settleSwaps();
    const world = await swapWorld();
    // The contacts it took out, with their lead (by id, else by address): its esp and address route each one.
    const { rows: waiting } = await q(
      `SELECT b.id::text AS id, b.client_tag, b.instance_url, b.campaign_id, b.email, ${BACKLOG_LEAD_COLUMNS}
         FROM campaign_cap_backlog b JOIN campaign_cap_trims t ON t.id = b.trim_id
         ${BACKLOG_LEAD_JOIN}
        WHERE t.run_id = $1 AND b.reason = 'swapped' AND b.status = 'waiting'
        ORDER BY b.id`, [UNDO]);
    const sum = { queued: 0, waiting: 0, batches: 0, keptOut: 0 };
    const byTag = new Map();
    for (const r of waiting) { if (!byTag.has(r.client_tag)) byTag.set(r.client_tag, []); byTag.get(r.client_tag).push(r); }
    for (const [tag, rows] of byTag) {
      const cl = world.clients.get(tag) ?? (await read(CLIENTS_SQL, [[tag]]))[0];
      const leftAlone = !cl ? `no client ${tag}` : cl.block ? `${tag} cannot receive leads now (${cl.block})` : null;
      let reset = null;
      if (!leftAlone) {
        try {
          const open = await openResets(FEED, tag);
          if (open.length) reset = `ReplyRouter hard reset running for ${tag}`;
        } catch (e) { reset = `ReplyRouter's hard-reset status could not be read (${e.message})`; }
      }
      if (leftAlone ?? reset) { log(`  ${tag}: ${plural(rows.length, "contact")} stay waiting: ${leftAlone ?? reset}`); sum.waiting += rows.length; continue; }
      const lookup = putBackLookup(world.byTag.get(tag) ?? [], world.byKey, { tag, b2b: cl.b2b_instance, b2c: cl.b2c_instance });
      const qv = await questionVariableOf(pool, tag);
      const written = qv ? new Set((await read(WRITTEN_SQL, [qv.id, rows.filter((r) => r.lead_id).map((r) => r.lead_id)])).map((r) => r.lead_id)) : null;
      // THE KEEP-OUT LIST (migration 173): a contact kept out for the client, or out of the campaign it would go back
      // to, stays waiting (never queued back); the push worker would skip it anyway.
      const keepOut = await readKeepOutByLead({ query: async (s, p) => ({ rows: await read(s, p, "120s") }) }, rows.map((r) => r.lead_id).filter(Boolean));
      const targets = new Map();
      for (const r of rows) {
        if (!r.lead_id || (written && !written.has(r.lead_id))) { sum.waiting++; continue; }
        const t = putBackTarget(r, { esp: r.esp, email: r.lead_email ?? r.email }, lookup);
        if (t.why) { sum.waiting++; continue; }
        if (keepOutVerdict({ rows: keepOut.get(r.lead_id), target: t.campaign, targetName: t.campaign.name, batchTag: tag })) {
          sum.waiting++;
          sum.keptOut++;
          continue;
        }
        const k = campaignKey(t.campaign.instance_url, t.campaign.id);
        if (!targets.has(k)) targets.set(k, { campaign: t.campaign, side: t.side, rows: [] });
        targets.get(k).rows.push(r);
      }
      for (const t of targets.values()) {
        const out = await tx(async (db) => {
          await db.query(`SELECT pg_advisory_xact_lock(hashtext('campaign-refill:' || $1))`, [tag]);
          const { rows: [fl] } = await db.query(
            `SELECT coalesce(sum(f.n), 0)::int AS n, coalesce(bool_or(f.unknown), false) AS unknown FROM (${IN_FLIGHT_SQL}) f
              WHERE f.install = $1 AND f.campaign_id = $2`, [normInstall(t.campaign.instance_url), String(t.campaign.id)]);
          const total = Number(t.campaign.total_leads);
          const room = fl?.unknown || !Number.isSafeInteger(total) ? 0 : roomOf({ limit: LIMIT, total, inFlight: Number(fl?.n) || 0 });
          const go = t.rows.slice(0, Math.min(room, BATCH_MAX));
          if (!go.length) return { queued: 0 };
          const status = await scoringStatusFor(db, tag);
          const { rows: [tm] } = await db.query(`SELECT ${TARGET_MARKET_COLUMNS} FROM client_targeting WHERE client_tag = $1`, [tag]);
          const { rows: [nb] } = await db.query(insertBatchSql({ withVar: Boolean(qv) }), [
            JSON.stringify([batchCampaign(t.campaign, { side: t.side })]), tm ? JSON.stringify(tm) : null, [...new Set(go.map((r) => r.lead_id))], tag,
            JSON.stringify(undoPushOptions({ runId: UNDO })), status, ...(qv ? [qv.id, qv.name] : []),
          ]);
          if (!nb?.id) throw new Error("a push batch was not inserted");
          const { rowCount } = await db.query(
            `UPDATE campaign_cap_backlog b SET status = 'queued', refill_batch_id = $2::uuid, queued_at = now(), lead_id = x.lead
               FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, lead uuid)
              WHERE b.id = x.id AND b.status = 'waiting'`,
            [JSON.stringify(go.map((r) => ({ id: Number(r.id), lead: r.lead_id }))), nb.id]);
          if (rowCount !== go.length) throw new Error(`marking contacts queued changed ${rowCount} of ${go.length}`);
          await db.query(`INSERT INTO audit_logs (action, performed_by, details) VALUES ('bison_push_batch_queued', NULL, $1)`, [
            `Queued Bison push batch ${nb.id} to ${t.campaign.name || `#${t.campaign.id}`} (#${t.campaign.id}): the undo of 50K swap ${UNDO}, ` +
            `${plural(go.length, "contact")} the swap took out, put back${status === "scoring" ? ", waiting for fit scoring" : ""}` +
            `${qv ? `, sending ${copyTag(qv.name)}` : ""}`,
          ]);
          return { queued: go.length };
        });
        sum.queued += out.queued;
        sum.waiting += t.rows.length - out.queued;
        if (out.queued) sum.batches++;
      }
    }
    await q(`UPDATE campaign_cap_trim_runs SET undone_at = coalesce(undone_at, now()), undone_by = coalesce(undone_by, $2) WHERE id = $1`, [UNDO, BY]);
    log(`undo of swap ${UNDO}: ${fmt(sum.queued)} contact(s) queued back in ${plural(sum.batches, "push batch")}, ` +
        `${fmt(sum.waiting)} wait for room (the refill puts them back first among reused contacts)` +
        `${sum.keptOut ? `; ${fmt(sum.keptOut)} of those stay out: the keep-out list keeps them out (client_keep_out)` : ""}`);
  } finally {
    await releaseLeases();
  }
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
  if (UNDO !== null) await swapUndo();
  else if (SWAP && AUTO) await swapAuto();
  else if (SWAP && DRY) await swapDryRun();
  else if (SWAP && CONFIRM) await swapConfirm();
  else if (SWAP) await swapStatus();
  else if (DRY) await dryRun();
  else if (CONFIRM) await realRun();
  else await status();
} catch (e) {
  console.error(ts(), "ERROR", e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
process.exit(process.exitCode ?? 0);
