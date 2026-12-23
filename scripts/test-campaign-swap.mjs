#!/usr/bin/env node
// The 50K cap, step 2b: the swap (scripts/campaign-cap-trim.mjs --swap, its
// rules in scripts/lib/campaign-swap.mjs, migration 160), run end to end
// against a made-up Bison and a made-up ReplyRouter hard-reset feed, its new
// leads' batches pushed by the real push worker; and the trim's two new rules
// (D9: never a new lead, never a Nurture member).
//
// LOCAL DATABASE ONLY, with 145, 146, 152, 155 and 160 applied: made-up
// clients SWQA to SWQH (named "Made-up swq ..."), made-up leads
// (swq-…@swq.example.test, and swq-… at two freemail domains read from
// freemail_domains: one of Gmail's and one of another provider's), all in West
// Virginia, which no other local lead may be in; made-up pushes, trims, swaps
// and bounce-recovery rows, all removed at the end (and any a cut-off run
// left). The switches campaign_cap, campaign_swap, replyrouter_lists and
// question_variables, and the state row of ReplyRouter's exclusion copy, are
// put back as they were.
//
//   DATABASE_URL=<the local database> node scripts/test-campaign-swap.mjs
//
// Run it under the shared local-database lock, with no other push batch open.
// The cap is 20 here.
//
// Nothing reaches a network. The tool and the push worker run as child
// processes with fetch replaced by a made-up Bison (three installs, its state
// in a file: campaign lists and counts, lead lists newest first by cursor,
// removals, leads, creates and attaches) and a made-up ReplyRouter feed. Bison
// can be told to answer a removal with a 429 longer than the read window, to
// let its count trail a removal, to rename a campaign as it is read, or to
// change the database (as another person or process would) at a given call.
// Every other address is refused and counted. No real key is read.
//
//   P. the rules, one by one, with the in-flight count by the push worker's
//      routing reader (TASK-5B Step 2, commit A: today's stamps as before,
//      routing stamps, a batch that names the per-provider campaigns without
//      one), and commit B's mark on the swap's batches (A's guard is gone)
//   D. the plan (--swap --dry-run): what waits per campaign after every check a
//      push makes, T F W and need, every reason a campaign is left alone, the
//      look at the newest contacts with every keep reason; the confirm refusals
//   G. the guards: switch off, an invalid leave_out, no feed, the cap off, the
//      trim's lease, the refill's lease
//   K. the daily run (--swap --auto): exactly need, newest first, the swap
//      rules, the write-ahead record, a 429 past the read window (read again,
//      never removed late), the batch of new leads under the client's lock,
//      leave_out added mid-run, the switch turned off mid-run, the page budget,
//      the day's limit, a person's --confirm above the per-campaign limit
//   S. --swap --status
//   U. --swap-undo
//   T. the trim keeps new leads and Nurture members (D9)
//   E. end to end through the real push worker: removed contacts out, new
//      leads in and marked new, a count that trails the removal (nothing
//      removed twice), a lead held again at the cap goes back in, a push of
//      another kind opening meanwhile (busy under the lock), the settle
//   H. the per-provider routing (TASK-5B Step 2, commit B), after Reply
//      Router's changeover: each waiting new lead waits for, and is queued
//      into, the campaign of its own bucket (B2B by its ESP: the renamed old
//      SEGs keeps only the gateways with no campaign of their own; B2C by its
//      address: the renamed old catch-all keeps only gmail), one with no
//      campaign of its bucket waits; the undo puts each contact back the same
//      way (one found by address too); a campaign renamed to a name of another
//      bucket while the run works is left alone before its walk, and the next
//      run routes by the new name; every batch carries commit B's mark
//   O. the overflow rule (scripts/lib/campaign-overflow.mjs) with move_held_new:
//      new leads held for a full campaign wait for its 2, unless the Bison
//      mirror shows them in the full one
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { CAP_REASON } from "./lib/campaign-cap.mjs";
import { PER_CALL_MAX, FLUSH_AFTER_MS, pickVerdict } from "./lib/campaign-cap-trim.mjs";
import { REFILL_LEASE_KEY } from "./lib/campaign-refill.mjs";
import { NEW_LEAD_SOURCES as SOURCES_PLAIN, REFILL_SOURCE, RR_HARD_RESET_SOURCE, SWAP_SOURCE } from "./lib/cap-push-sources.mjs";
import * as swapRules from "./lib/campaign-swap.mjs";
import {
  KEEP, NEW_LEAD_SOURCES, PUT_BACK_SOURCES, RESTORED_DAYS, SWAP_DEFAULTS, SWAP_SKIP_STATUSES, TRAIL_SLACK,
  batchOutcome, countTrailing, inFlightTargets, nurtureWhy, swapKeepWhy, swapNeed, swapPushOptions, swapSettings, trimKeepWhy,
  undoPushOptions,
} from "./lib/campaign-swap.mjs";
import { PROMOTE_PUSH_SOURCE } from "./lib/enrich/promote-push.mjs";
import { REPUSH_SOURCE } from "./lib/bounce-recovery-source.mjs";
import { espBucket } from "./lib/esp-bucket.mjs";
import { STALE_SCRIPT_REASON, staleScriptBatchReason } from "./lib/push-side.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const sameJson = (a, b) => same(sorted(a), sorted(b));

const RUN = randomUUID().slice(0, 6);
const BY = `swq-test-${RUN}`;
const HOST = "swq.example.test";
const I1 = "swap-one.example.test";
const I2 = "swap-two.example.test";
const I3 = "swap-e2e.example.test";
const RRH = "rr-feed.example.test";
const RR_KEY = `swq-made-up-feed-key-${RUN}`;
const KEYS = { [I1]: `swq-made-up-key-one-${RUN}`, [I2]: `swq-made-up-key-two-${RUN}`, [I3]: `swq-made-up-key-e2e-${RUN}` };
const LIMIT = 20;
const TAGS = ["SWQA", "SWQB", "SWQC", "SWQD", "SWQE", "SWQF", "SWQG", "SWQH"];
/** Part O's client (the overflow rule), made only there, after every other part, and removed with the others. */
const OVERFLOW_TAG = "SWQI";
const K_TAGS = "SWQA,SWQB,SWQC,SWQD,SWQF";
const VAR_NAME = `swq hook ${RUN}`;
const SWITCH_ON = { enabled: true, max_per_campaign: 15, max_per_day: 1000, leave_out: ["SWQB"], new_days: 30, placed_days: 14 };

let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison and ReplyRouter (child process preload) ────────────────
// State in SWAP_STATE (read at start, written after every change), every
// request appended to SWAP_LOG with the step SWAP_STEP and its time. A fault's
// SQL runs on the local database (as another process would change it). One
// String.raw text: no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const STATE = process.env.SWAP_STATE;
const LOG = process.env.SWAP_LOG;
const STEP = process.env.SWAP_STEP || "";
const state = JSON.parse(readFileSync(STATE, "utf8"));
const save = () => writeFileSync(STATE, JSON.stringify(state));
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body, headers) => new Response(JSON.stringify(body), { status: status, headers: Object.assign({ "content-type": "application/json" }, headers || {}) });
const enc = (id) => Buffer.from(JSON.stringify({ "leads.id": id, _pointsToNextItems: true })).toString("base64url");
const dec = (c) => { try { return Number(JSON.parse(Buffer.from(String(c), "base64url").toString("utf8"))["leads.id"]); } catch (e) { return NaN; } };
const total = (c) => c.members.length + (c.pad || 0);
const camp = (id, c, shown) => ({ id: Number(id), name: c.name, status: c.status, total_leads: shown == null ? total(c) : shown, total_leads_contacted: 0 });
async function runSql(f) {
  const mod = await import(process.env.SWAP_PG);
  const pg = mod.default || mod;
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { await client.query(f.sql, f.params || []); } finally { await client.end(); }
}
async function fire(key, on) {
  const f = state.faults[key];
  if (!f || !Array.isArray(f.sql)) return;
  for (const s of f.sql) {
    if (s.done || s.on !== on || (s.step && s.step !== STEP)) continue;
    if (on === "getAfterDelete" && !(state.counters[key + "|deleted"] > 0)) continue;
    s.done = true;
    save();
    await runSql(s);
  }
}
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const auth = headers.Authorization || headers.authorization || null;
  const entry = { step: STEP, t: Date.now(), method: method, host: u.hostname, path: u.pathname, query: u.search, ids: body && body.lead_ids ? body.lead_ids : null };
  const reply = (status, b, h) => { entry.status = status; appendFileSync(LOG, JSON.stringify(entry) + "\n"); return out(status, b, h); };
  if (u.hostname === state.rr.host) {
    if (auth !== "Bearer " + state.rr.key) return reply(401, { error: "Unauthorized" });
    if (u.pathname !== "/api/hard-reset/status" || method !== "GET") return reply(404, { error: "not found" });
    const tag = String(u.searchParams.get("tag") || "").toUpperCase();
    return reply(200, { ok: true, resets: state.rr.resets[tag] || [], next_since: null, next_after_id: null });
  }
  const inst = state.installs[u.hostname];
  if (!inst) {
    entry.status = "refused";
    appendFileSync(LOG, JSON.stringify(entry) + "\n");
    throw Object.assign(new TypeError("fetch failed: no network in this test"), { cause: { code: "ECONNREFUSED" } });
  }
  if (auth !== "Bearer " + inst.key) return reply(401, { message: "Unauthenticated." });
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0] !== "api") return reply(404, { message: "not found" });
  if (parts.length === 2 && parts[1] === "campaigns" && method === "GET") {
    const search = lower(u.searchParams.get("search"));
    const list = Object.keys(inst.campaigns).map(Number).sort((a, b) => a - b).map((id) => camp(id, inst.campaigns[String(id)]))
      .filter((c) => !search || lower(c.name).includes(search));
    const page = Number(u.searchParams.get("page") || 1);
    return reply(200, { data: list.slice((page - 1) * 15, page * 15), meta: { current_page: page, last_page: Math.max(1, Math.ceil(list.length / 15)), total: list.length } });
  }
  if (parts.length === 3 && parts[1] === "campaigns" && method === "GET") {
    const key = u.hostname + "#" + parts[2];
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    await fire(key, "get");
    await fire(key, "getAfterDelete");
    const f = state.faults[key] || {};
    let shown = null;
    if (f.lagReads > 0) { shown = f.lagTotal; f.lagReads--; save(); }
    if (f.renameOnGet && (!f.renameOnGet.step || f.renameOnGet.step === STEP)) { c.name = f.renameOnGet.name; delete f.renameOnGet; save(); }
    return reply(200, { data: camp(parts[2], c, shown) });
  }
  if (parts.length === 4 && parts[1] === "campaigns" && parts[3] === "leads" && method === "GET") {
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    const lkey = u.hostname + "#" + parts[2];
    const lf = (state.faults[lkey] || {}).list429;
    state.counters[lkey + "|reads|" + STEP] = (state.counters[lkey + "|reads|" + STEP] || 0) + 1;
    save();
    if (lf && lf.n > 0 && lf.step === STEP && state.counters[lkey + "|reads|" + STEP] > lf.after) {
      lf.n--;
      save();
      return reply(429, { message: "Too Many Attempts." }, { "retry-after": String(lf.retryAfter) });
    }
    let ids = c.members.slice().sort((a, b) => b - a);
    const cur = u.searchParams.get("cursor");
    if (cur) { const below = dec(cur); ids = ids.filter((x) => x < below); }
    const page = ids.slice(0, 15);
    const data = page.map((id) => JSON.parse(JSON.stringify(inst.leads[String(id)])));
    return reply(200, { data: data, meta: { path: u.pathname, per_page: 15, next_cursor: ids.length > 15 ? enc(page[page.length - 1]) : null, prev_cursor: null } });
  }
  if (parts.length === 4 && parts[1] === "campaigns" && parts[3] === "leads" && method === "DELETE") {
    const key = u.hostname + "#" + parts[2];
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    await fire(key, "delete");
    const f = state.faults[key] || {};
    if (f.delete429 > 0) { f.delete429--; save(); return reply(429, { message: "Too Many Attempts." }, { "retry-after": String(f.retryAfter || 1) }); }
    const ids = (body && body.lead_ids) || [];
    const bad = ids.map((id, k) => (c.members.includes(id) ? -1 : k)).filter((k) => k >= 0);
    if (bad.length) {
      const errors = {};
      for (const k of bad) errors["lead_ids." + k] = ["The selected lead_ids." + k + " is invalid."];
      return reply(422, { message: "The selected lead_ids." + bad[0] + " is invalid.", errors: errors });
    }
    const before = total(c);
    for (const id of ids) {
      c.members = c.members.filter((x) => x !== id);
      const l = inst.leads[String(id)];
      if (l) l.lead_campaign_data = l.lead_campaign_data.filter((e) => String(e.campaign_id) !== String(parts[2]));
    }
    state.counters[key + "|deleted"] = (state.counters[key + "|deleted"] || 0) + 1;
    if (f.lagAfterDelete > 0) { f.lagReads = f.lagAfterDelete; f.lagTotal = before; f.lagAfterDelete = 0; }
    save();
    return reply(200, { data: { success: true, message: "Leads removed from campaign" } });
  }
  if (parts.length === 5 && parts[1] === "campaigns" && parts[3] === "leads" && parts[4] === "attach-leads" && method === "POST") {
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    for (const raw of (body && body.lead_ids) || []) {
      const id = Number(raw);
      if (c.members.includes(id)) continue;
      c.members.push(id);
      const l = inst.leads[String(id)];
      if (l) l.lead_campaign_data.push({ campaign_id: Number(parts[2]), status: "in_sequence", status_reason: null, emails_sent: 0, replies: 0, opens: 0, interested: false });
    }
    save();
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts.length === 2 && parts[1] === "leads" && method === "POST") {
    const id = inst.next++;
    inst.leads[String(id)] = { id: id, email: body.email, status: "unverified", lead_campaign_data: [],
      overall_stats: { emails_sent: 0, opens: 0, replies: 0, unique_replies: 0, unique_opens: 0 } };
    inst.byEmail[lower(body.email)] = String(id);
    save();
    return reply(200, { data: { id: id } });
  }
  if (parts.length === 3 && parts[1] === "leads" && (method === "PUT" || method === "PATCH")) return reply(200, { data: { id: Number(parts[2]) } });
  if (parts.length === 3 && parts[1] === "leads" && method === "GET") {
    const k = decodeURIComponent(parts[2]);
    const id = /^[0-9]+$/.test(k) ? k : inst.byEmail[lower(k)];
    const lead = id ? inst.leads[id] : null;
    return lead ? reply(200, { data: lead }) : reply(404, { data: { success: false, message: "Lead not found" } });
  }
  return reply(404, { message: "not found" });
};
`;
const STATE_FILE = join(tmpdir(), `swq-bison-state-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `swq-bison-log-${RUN}.jsonl`);
const TOOL = fileURLToPath(new URL("./campaign-cap-trim.mjs", import.meta.url));
const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const PG_URL = pathToFileURL(createRequire(import.meta.url).resolve("pg")).href;
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const logOf = (step) => readLog().filter((e) => e.step === step);
const deletes = (entries) => entries.filter((e) => e.method === "DELETE");
const readState = () => JSON.parse(readFileSync(STATE_FILE, "utf8"));
const editState = (fn) => { const s = readState(); fn(s); writeFileSync(STATE_FILE, JSON.stringify(s)); };
const membersOf = (inst, cid) => readState().installs[inst].campaigns[String(cid)].members.slice().sort((a, b) => a - b);
const preload = `data:text/javascript,${encodeURIComponent(PRELOAD)}`;
const env = (step, extra = {}) => ({
  ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), SWAP_STATE: STATE_FILE, SWAP_LOG: LOG_FILE, SWAP_STEP: step, SWAP_PG: PG_URL, ...extra,
});

/** The tool as a child process. feed false: no reset feed. */
function tool(step, args, { feed = true } = {}) {
  const r = spawnSync(process.execPath, ["--import", preload, TOOL, ...args, `--by=${BY}`, "--recount-gap=0"], {
    env: env(step, { REPLYROUTER_URL: feed ? `https://${RRH}` : "", HARD_RESET_FEED_KEY: feed ? RR_KEY : "" }),
    encoding: "utf8", timeout: 240_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
/** The push worker as a child process, on the end-to-end install only. */
function worker(step) {
  const r = spawnSync(process.execPath, ["--import", preload, WORKER], {
    env: env(step, {
      PUSH_WORKER_ONCE: "1", PUSH_INSTANCE: I3, PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      REPLYROUTER_URL: "", HARD_RESET_FEED_KEY: "",
    }),
    encoding: "utf8", timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const planIdOf = (out) => /plan id: ([0-9a-f-]{36})/.exec(out)?.[1] ?? /swap ([0-9a-f-]{36}) planned/.exec(out)?.[1] ?? null;

// ── The made-up world ────────────────────────────────────────────────────────

let FREE = null;                                     // a freemail domain of the B2C "other" bucket
let GMAIL_FREE = null;                               // ... and one of Gmail's
const ids = new Map();                              // a lead's name -> its uuid
const leadId = (name) => {
  if (!ids.has(name)) ids.set(name, `${RUN}00-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`);
  return ids.get(name);
};
const emailOf = (name, b2c = false) => `swq-${RUN}-${name.toLowerCase()}@${b2c ? FREE : HOST}`;
/** A made-up address at a Gmail domain (part H). */
const gmailOf = (name) => `swq-${RUN}-${name.toLowerCase()}@${GMAIL_FREE}`;
const MIXED = 1112;                                  // Bison spells this one with capitals
const bisonEmail = (bid, b2c = false) => {
  const e = emailOf(`b${bid}`, b2c);
  return bid === MIXED ? e.toUpperCase().replace(/@.*$/, "") + "@Swq.Example.Test" : e;
};

async function client(tag, { status = "Active", b2b = I1, b2c = null } = {}) {
  await pool.query(
    `INSERT INTO client_tags (tag, group_no, b2b_instance, b2c_instance, status, client_type, name, on_groups_tab, churn_cell_state, groups_tab_read_at)
     VALUES ($1, 2, $2, $3, $4, 'Cleaning', $5, true, 'empty', now())`, [tag, b2b, b2c, status, `Made-up swq ${tag.toLowerCase()}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, require_location) VALUES ($1, ARRAY['US'], $2::jsonb, true)`,
    [tag, JSON.stringify([{ country: "US", state: "WV" }])]);
}
/** A lead of ours. source 'Email Bison' = reused by A3's rule; none = a fresh pull. */
async function lead(name, { b2c = false, esp = "Google", state = "WV", source = null, email = null } = {}) {
  await pool.query(
    `INSERT INTO leads (id, email, first_name, last_name, title, company, city, state, state_code, country_code, location_status, email_type,
                        validation_status, esp, source)
     VALUES ($1, $2, 'Madeup', 'Swq', 'Owner', 'Swq Co ' || $3, 'Charleston', $4, $4, 'US', 'resolved', 'personal', 'valid', $5, $6)`,
    [leadId(name), email ?? emailOf(name, b2c), name, state, esp, source]);
  return leadId(name);
}
async function batch(tag, campaigns, { status = "complete", hoursAgo = 72, source = null, selected = null } = {}) {
  return (await one(
    `INSERT INTO push_batches (campaigns, client_tag, status, push_options, selected_ids, created_at, completed_at)
     VALUES ($1::jsonb, $2, $3, $4::jsonb, $5::uuid[], now() - $6 * interval '1 hour', CASE WHEN $3 = 'complete' THEN now() END)
     RETURNING id::text AS id`,
    [JSON.stringify(campaigns), tag, status, source ? JSON.stringify({ source, kind: "made-up" }) : null, selected, hoursAgo])).id;
}
async function item(batchId, name, { status = "sent", error = null, targets = null, attached = [], b2c = false, email = null } = {}) {
  await pool.query(
    `INSERT INTO push_items (batch_id, lead_id, email, status, error, target_campaigns, attached_ids) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::text[])`,
    [batchId, leadId(name), email ?? emailOf(name, b2c), status, error, targets ? JSON.stringify(targets) : null, attached]);
}
const camp = (inst, id, extra = {}) => ({ id: String(id), name: `made-up ${id}`, instance_url: inst, side: "b2b", ...extra });
const hold = (inst, cid) => ({ status: "skipped", error: CAP_REASON, targets: [{ id: String(cid), instance_url: inst }] });

const entry = (cid, { status = "in_sequence", sent = 0, replies = 0, interested = false } = {}) =>
  ({ campaign_id: Number(cid), status, status_reason: null, emails_sent: sent, replies, opens: 0, interested });

let FIX_RUN = null;                                   // a made-up earlier trim run, for the backlog and the history rows
const fixRow = new Map();
async function trimRow(inst, cid, { tag, status = "done", removed = 0, totalBefore = null, hoursAgo = 0 } = {}) {
  const r = await one(
    `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, client_tag, total_at_plan, planned, status, removed, total_before,
                                     started_at, updated_at)
     VALUES ($1, $2, $3, $4, 0, $5, $6, $5, $7, now() - $8 * interval '1 hour', now() - $8 * interval '1 hour') RETURNING id`,
    [FIX_RUN, inst, String(cid), tag, removed, status, totalBefore, hoursAgo]);
  fixRow.set(`${inst}#${cid}`, r.id);
  return r.id;
}

function buildBison() {
  const st = {
    installs: {
      [I1]: { key: KEYS[I1], campaigns: {}, leads: {}, byEmail: {}, next: 900_000 },
      [I2]: { key: KEYS[I2], campaigns: {}, leads: {}, byEmail: {}, next: 910_000 },
      [I3]: { key: KEYS[I3], campaigns: {}, leads: {}, byEmail: {}, next: 920_000 },
    },
    faults: {}, counters: {},
    rr: { host: RRH, key: RR_KEY, resets: { SWQC: [{ clientTag: "SWQC", resetId: 99, kind: "hard", state: "in-progress", step: "importing" }] } },
  };
  const c = (inst, id, name, status, pad = 0) => { st.installs[inst].campaigns[String(id)] = { name, status, members: [], pad }; };
  const member = (inst, cid, bid, { entries = null, status = "unverified", b2c = false, replies = null } = {}) => {
    const list = entries ?? [entry(cid)];
    const email = bisonEmail(bid, b2c);
    st.installs[inst].leads[String(bid)] = {
      id: bid, email, status, lead_campaign_data: list,
      overall_stats: { emails_sent: list.reduce((n, e) => n + e.emails_sent, 0), opens: 0,
        replies: replies ?? list.reduce((n, e) => n + e.replies, 0), unique_replies: 0, unique_opens: 0 },
    };
    st.installs[inst].byEmail[email.toLowerCase()] = String(bid);
    st.installs[inst].campaigns[String(cid)].members.push(bid);
  };
  // Install one: SWQA's B2B campaigns, and SWQB, SWQC, SWQD, SWQF, SWQG.
  c(I1, 101, "SWQA: Google + Custom (Made-up)", "active");
  for (let b = 1101; b <= 1112; b++) member(I1, 101, b);                                          // may go (newest first)
  member(I1, 101, 1113, { entries: [entry(101), entry(102, { status: "stopped", sent: 2, replies: 1 })] });   // replied elsewhere
  member(I1, 101, 1114, { entries: [entry(101, { sent: 1 })] });                                  // emailed here
  member(I1, 101, 1115);                                                                          // placed 3 days ago
  member(I1, 101, 1116);                                                                          // put back 5 days ago
  member(I1, 101, 1117);                                                                          // a bounce-recovery put-back
  member(I1, 101, 1118, { entries: [entry(101), entry(9999)] });                                  // a campaign the install does not know
  member(I1, 101, 1119, { entries: [entry(101), entry(105)] });                                   // in a Nurture campaign
  member(I1, 101, 1120);                                                                          // no sent push into 101
  member(I1, 101, 1121);                                                                          // not in our database
  member(I1, 101, 1122);                                                                          // entered our database lately
  member(I1, 101, 1123);                                                                          // marked new
  member(I1, 101, 1124);                                                                          // pushed by promotion
  member(I1, 101, 1125);                                                                          // already recorded as taken out
  member(I1, 101, 1126, { entries: [entry(101, { status: "stopped" })] });                         // stopped here, never emailed
  c(I1, 102, "SWQA: Outlook (Made-up)", "active", 25);                                            // busy
  c(I1, 103, "SWQA: SEGs (Made-up)", "paused", 25);                                               // paused
  c(I1, 104, "SWQA: Old Google (Made-up)", "archived", 40);                                       // its place: 101
  c(I1, 105, "SWQA: Gmail + Others (Nurture)", "active", 5);
  c(I1, 111, "SWQB: Google + Custom (Made-up)", "active", 25);                                    // SWQB: leave_out
  c(I1, 121, "SWQC: Google + Custom (Made-up)", "active", 25);                                    // SWQC: a reset running
  c(I1, 131, "SWQD: Google + Custom (Made-up)", "active", 25);                                    // SWQD: churned
  c(I1, 141, "SWQF: Google + Custom (Made-up)", "active", 500);                                   // its count trails a removal
  c(I1, 142, "SWQF: Outlook (Made-up)", "active", 25);                                            // worked 10 minutes ago
  c(I1, 143, "SWQF: SEGs (Made-up)", "active", 2);                                                // nothing may go
  for (let b = 1431; b <= 1450; b++) member(I1, 143, b, { entries: [entry(143, { sent: 1 })] });
  c(I1, 151, "SWQG: Google + Custom (Made-up)", "active");                                        // the trim (D9)
  for (let b = 1501; b <= 1523; b++) member(I1, 151, b);
  member(I1, 151, 1524, { entries: [entry(151), entry(152)] });                                   // in a Nurture campaign
  member(I1, 151, 1525);                                                                          // a new lead
  c(I1, 152, "SWQG: Gmail + Others (Nurture)", "active", 5);
  for (let i = 0; i < 5; i++) c(I1, 160 + i, `Made-up filler ${i}`, "draft");                    // a second page of campaigns
  // Install two: SWQA's B2C campaign, far over the cap.
  c(I2, 201, "SWQA: Google + Custom (Made-up B2C)", "active", 30);
  for (let b = 2001; b <= 2010; b++) member(I2, 201, b, { b2c: true });
  // Install three: SWQE, end to end.
  c(I3, 301, "SWQE: Google + Custom (Made-up)", "active");
  for (let b = 3001; b <= 3020; b++) member(I3, 301, b);
  return st;
}

async function seed() {
  writeFileSync(STATE_FILE, JSON.stringify(buildBison()));
  for (const tag of TAGS) {
    await client(tag, tag === "SWQA" || tag === "SWQH" ? { b2c: I2 } : tag === "SWQD" ? { status: "Churned" } : tag === "SWQE" ? { b2b: I3 } : {});
  }
  FIX_RUN = (await one(`INSERT INTO campaign_cap_trim_runs (cap_limit, run_by, kind) VALUES ($1, $2, 'trim') RETURNING id`, [LIMIT, BY])).id;
  const c101 = camp(I1, 101, { bucket: "default" });

  // SWQA's contacts in #101, as our records hold them.
  for (let b = 1101; b <= 1126; b++) {
    if (b === 1121) continue;                                                     // not ours
    const fresh = [1122, 1123].includes(b);
    await lead(`b${b}`, { source: fresh ? null : "Email Bison", email: bisonEmail(b).toLowerCase() });
  }
  const old = await batch("SWQA", [c101], { hoursAgo: 60 * 24 });
  for (let b = 1101; b <= 1126; b++) {
    if ([1115, 1120, 1121, 1122, 1123, 1124].includes(b)) continue;
    await item(old, `b${b}`, { attached: ["101"], email: bisonEmail(b).toLowerCase() });
  }
  const recent = await batch("SWQA", [c101], { hoursAgo: 72 });                   // 1115: placed 3 days ago
  await item(recent, "b1115", { attached: ["101"], email: bisonEmail(1115).toLowerCase() });
  const to102 = await batch("SWQA", [camp(I1, 102, { bucket: "outlook" })], { hoursAgo: 60 * 24 });
  await item(to102, "b1120", { attached: ["102"], email: bisonEmail(1120).toLowerCase() });   // sent, but never into 101
  const toB = await batch("SWQB", [camp(I1, 111)], { hoursAgo: 20 * 24 });                   // 1122 first went to SWQB...
  await item(toB, "b1122", { attached: ["111"], email: bisonEmail(1122).toLowerCase() });
  const ui = await batch("SWQA", [c101], { hoursAgo: 10 * 24 });                               // ... then to SWQA: reused there
  await item(ui, "b1122", { attached: ["101"], email: bisonEmail(1122).toLowerCase() });
  await item(ui, "b1123", { attached: ["101"], email: bisonEmail(1123).toLowerCase() });       // a fresh lead's first push: new
  const promo = await batch("SWQA", [c101], { hoursAgo: 10 * 24, source: "promote" });
  await item(promo, "b1124", { attached: ["101"], email: bisonEmail(1124).toLowerCase() });    // the Email Bison copy, by promotion
  // 1116 was put back into 101 five days ago; 1125 is already recorded as taken out (re-added by someone else).
  const fr101 = await trimRow(I1, 101, { tag: "SWQA" });
  await pool.query(
    `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status, restored_at)
     VALUES ($1, 'SWQA', $2, '101', 1116, $3, $4, 'restored', now() - interval '5 days'),
            ($1, 'SWQA', $2, '101', 1125, $5, $6, 'waiting', NULL)`,
    [fr101, I1, bisonEmail(1116), leadId("b1116"), bisonEmail(1125), leadId("b1125")]);
  // 1117 was put back by bounce recovery.
  const brRun = (await one(`INSERT INTO bounce_recovery_runs (kind, status, settings) VALUES ('bison_reset', 'done', $1::jsonb) RETURNING id`,
    [JSON.stringify({ made_up: BY })])).id;
  const reset = (await one(
    `INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome) VALUES ($1, $2, 1117, $3, 'reset') RETURNING id`,
    [brRun, I1, bisonEmail(1117)])).id;
  await pool.query(
    `INSERT INTO bounce_recovery_repush (reset_id, instance_url, email, lead_id, client_tag, bounced_campaign_id, target_campaign_id, batch_id, status, run_id)
     VALUES ($1, $2, $3, $4, 'SWQA', '777', '101', $5, 'placed', $6)`, [reset, I1, bisonEmail(1117), leadId("b1117"), old, brRun]);

  // The new leads held at the cap, each in its own push (oldest first: N1, N2, N3, N11).
  const fresh = async (name, extra = {}) => lead(name, extra);
  for (const n of ["N2", "N3", "N4", "N5", "N6", "N7", "N8", "N11", "N14", "N15"]) await fresh(n);
  // A lead waits for the campaign of its own ESP bucket (TASK-5B Step 2): N12 is held for the Outlook campaign, N13 for the SEGs one.
  await fresh("N12", { esp: "Microsoft / Outlook" });
  await fresh("N13", { esp: "Proofpoint" });
  await fresh("N1", { source: "Email Bison" });                                    // reused by A3's rule, but held in a promotion push
  await fresh("N9", { state: "TX" });                                              // outside the client's places
  await fresh("N10", { source: "Email Bison" });                                   // a reused lead held by an export
  await fresh("N16", { b2c: true });
  const held = async (name, cid, { inst = I1, hoursAgo, source = "promote", tag = "SWQA", b2c = false, c = null } = {}) => {
    const b = await batch(tag, [c ?? camp(inst, cid)], { hoursAgo, source });
    await item(b, name, { ...hold(inst, cid), b2c });
    return b;
  };
  await held("N1", 101, { hoursAgo: 120 });
  await held("N2", 101, { hoursAgo: 96, source: null });                           // an export: marked new by A3
  await held("N3", 101, { hoursAgo: 72 });
  const cancelled = await batch("SWQA", [camp(I1, 101)], { status: "cancelled", hoursAgo: 48, source: "swap" });
  await item(cancelled, "N3", { status: "skipped", error: "batch cancelled" });     // a cancelled swap: N3 still waits
  await held("N11", 104, { hoursAgo: 60 });                                         // its campaign archived: to 101
  await held("N4", 101, { hoursAgo: 140 });
  const later = await batch("SWQA", [camp(I1, 101)], { hoursAgo: 30 });
  await item(later, "N4", { attached: ["101"] });                                   // held, then sent: no longer waiting
  const partial = await batch("SWQA", [camp(I1, 101), camp(I1, 102)], { hoursAgo: 90, source: "promote" });
  await item(partial, "N5", { status: "sent", error: `partial: not added to #101: ${CAP_REASON}`, attached: ["102"],
    targets: [{ id: "101", instance_url: I1 }, { id: "102", instance_url: I1 }] });
  await held("N6", 101, { hoursAgo: 90, source: REPUSH_SOURCE });                  // a bounce-recovery hold: never the swap's
  await held("N7", 101, { hoursAgo: 90 });
  await batch("SWQA", [camp(I1, 101, { bucket: "default" }), camp(I1, 102, { bucket: "outlook" })],
    { status: "pending", hoursAgo: 0, source: "promote", selected: [leadId("N7")] });  // N7 on its way again: in flight, to 101 only
  await held("N8", 101, { hoursAgo: 90 });
  await pool.query(`INSERT INTO suppressed_emails (email, reason) VALUES ($1, 'made-up swq') ON CONFLICT DO NOTHING`, [emailOf("N8")]);
  await pool.query(`UPDATE leads SET email = email WHERE id = $1`, [leadId("N8")]);  // the trigger marks it never-contact
  await held("N9", 101, { hoursAgo: 90 });
  await held("N10", 101, { hoursAgo: 90, source: null });
  await held("N12", 102, { hoursAgo: 90 });
  await batch("SWQA", [camp(I1, 102)], { status: "pending", hoursAgo: 0, selected: [leadId("N10")] });   // an export to 102: busy
  await held("N13", 103, { hoursAgo: 90 });
  await held("N14", 101, { hoursAgo: 90 });
  await held("N15", 101, { hoursAgo: 90 });
  await held("N16", 201, { inst: I2, hoursAgo: 90, b2c: true, c: camp(I2, 201, { side: "b2c" }) });
  // #201's contacts (B2C), sent to SWQA long ago.
  const old201 = await batch("SWQA", [camp(I2, 201, { side: "b2c" })], { hoursAgo: 60 * 24 });
  for (let b = 2001; b <= 2010; b++) {
    await lead(`b${b}`, { b2c: true, source: "Email Bison", email: bisonEmail(b, true) });
    await item(old201, `b${b}`, { attached: ["201"], email: bisonEmail(b, true) });
  }
  // SWQA sends a question variable: N15 has no written value.
  const v = await one(`INSERT INTO question_variables (name, created_for_tag) VALUES ($1, 'SWQA') RETURNING id`, [VAR_NAME]);
  await pool.query(`INSERT INTO client_question_settings (client_tag, variable_id) VALUES ('SWQA', $1)`, [v.id]);
  // ... and every other lead of SWQA's here has one (so the undo may put the swapped contacts back, as the refill would).
  for (const n of ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "N10", "N11", "N12", "N13", "N14", "N16",
    ...Array.from({ length: 12 }, (_, i) => `b${1101 + i}`)]) {
    await pool.query(`INSERT INTO lead_question_values (variable_id, lead_id, status, value, prompt_version) VALUES ($1, $2, 'done', 'a made-up hook', 1)`,
      [v.id, leadId(n)]);
  }
  // N14 is on ReplyRouter's exclusion list.
  await pool.query(`INSERT INTO rr_exclusions (email, blocked, category, scope, changed_at) VALUES ($1, true, 'Wrong Person', 'all', now())
                    ON CONFLICT (email) DO UPDATE SET blocked = true`, [emailOf("N14")]);

  // SWQB (left out), SWQC (a reset running), SWQD (churned), SWQF (trailing, recent, nothing may go).
  const espOf = { NF2: "Microsoft / Outlook", NF3: "Barracuda" };                  // held for SWQF's Outlook and SEGs campaigns
  for (const [tag, name, cid] of [["SWQB", "NB1", 111], ["SWQC", "NC1", 121], ["SWQD", "ND1", 131], ["SWQF", "NF1", 141], ["SWQF", "NF2", 142], ["SWQF", "NF3", 143]]) {
    await fresh(name, espOf[name] ? { esp: espOf[name] } : {});
    await held(name, cid, { tag, hoursAgo: 90 });
  }
  await trimRow(I1, 141, { tag: "SWQF", removed: 200, totalBefore: 500, hoursAgo: 3 });      // took 200 out 3 hours ago; Bison still says 500
  await trimRow(I1, 142, { tag: "SWQF", removed: 5, totalBefore: 30, hoursAgo: 1 / 6 });     // worked 10 minutes ago

  // SWQG: the trim's campaign: 1525 is a new lead of ours, 1524 is ours and in a Nurture campaign, the rest are not ours.
  await lead("b1525", { email: bisonEmail(1525) });
  await lead("b1524", { source: "Email Bison", email: bisonEmail(1524) });
  const g = await batch("SWQG", [camp(I1, 151)], { hoursAgo: 20 * 24 });
  await item(g, "b1525", { attached: ["151"], email: bisonEmail(1525) });
  await item(g, "b1524", { attached: ["151"], email: bisonEmail(1524) });

  // SWQE: #301's contacts (sent long ago) and three new leads held at the cap.
  const old301 = await batch("SWQE", [camp(I3, 301)], { hoursAgo: 60 * 24 });
  for (let b = 3001; b <= 3020; b++) {
    await lead(`b${b}`, { source: "Email Bison", email: bisonEmail(b) });
    await item(old301, `b${b}`, { attached: ["301"], email: bisonEmail(b) });
  }
  const e = await batch("SWQE", [camp(I3, 301)], { hoursAgo: 100, source: "promote" });
  for (const n of ["E1", "E2", "E3"]) { await fresh(n); await item(e, n, hold(I3, 301)); }
  return { varId: v.id, cancelled };
}

// ── Settings and cleanup ─────────────────────────────────────────────────────

const SETTING_KEYS = ["campaign_cap", "campaign_swap", "replyrouter_lists", "question_variables", "campaign_overflow"];
const settingsBefore = new Map();
let rrStateBefore = null;
async function setSetting(key, value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [key]);
  else {
    await pool.query(`INSERT INTO enrich_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
}
const swapRuns = () => all(`SELECT * FROM campaign_cap_trim_runs WHERE run_by = $1 AND kind = 'swap' ORDER BY created_at`, [BY]);
const rowsOf = async (runId) => new Map((await all(`SELECT * FROM campaign_cap_trims WHERE run_id = $1`, [runId])).map((r) => [`${r.instance_url}#${r.campaign_id}`, r]));
const swapBatches = (tag) => all(
  `SELECT * FROM push_batches WHERE client_tag = $1 AND push_options->>'source' = 'swap' AND push_options->>'run' IS NOT NULL ORDER BY created_at, id`, [tag]);
const nameOfId = (id) => [...ids].find(([, v]) => v === id)?.[0] ?? id;
const backlogOf = (inst, cid) => all(
  `SELECT b.*, b.bison_lead_id::int AS bid FROM campaign_cap_backlog b WHERE instance_url = $1 AND campaign_id = $2 AND reason = 'swapped' ORDER BY id`,
  [inst, String(cid)]);

async function cleanup() {
  const tags = [...TAGS, OVERFLOW_TAG];
  await pool.query(`DELETE FROM bison_leads WHERE email LIKE 'swq-%'`);
  const batches = (await all(`SELECT id FROM push_batches WHERE client_tag = ANY ($1)`, [tags])).map((r) => r.id);
  if (batches.length) {
    await pool.query(`DELETE FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE ANY ($1::text[])`,
      [batches.map((id) => `Queued Bison push batch ${id}%`)]);
  }
  await pool.query(`DELETE FROM bounce_recovery_repush WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM bounce_recovery_bison WHERE run_id IN (SELECT id FROM bounce_recovery_runs WHERE settings->>'made_up' LIKE 'swq-test-%')`);
  await pool.query(`DELETE FROM bounce_recovery_runs WHERE settings->>'made_up' LIKE 'swq-test-%'`);
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = ANY ($1))`, [tags]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM campaign_cap_backlog WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM campaign_cap_trims WHERE run_id IN (SELECT id FROM campaign_cap_trim_runs WHERE run_by LIKE 'swq-test-%')`);
  await pool.query(`DELETE FROM campaign_cap_trim_runs WHERE run_by LIKE 'swq-test-%'`);
  await pool.query(`DELETE FROM client_question_settings WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM lead_question_values WHERE variable_id IN (SELECT id FROM question_variables WHERE name LIKE 'swq hook %')`);
  await pool.query(`DELETE FROM question_variables WHERE name LIKE 'swq hook %'`);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up swq%'`, [tags]);
  await pool.query(`DELETE FROM rr_exclusions WHERE email LIKE 'swq-%'`);
  await pool.query(`DELETE FROM suppressed_emails WHERE email LIKE 'swq-%'`);
  await pool.query(`DELETE FROM leads WHERE email LIKE 'swq-%' AND split_part(email, '@', 2) = ANY ($1::text[])`,
    [[HOST, FREE, GMAIL_FREE].filter(Boolean)]);
  await pool.query(`DELETE FROM worker_locks WHERE key IN ('campaign-cap-trim', $1)`, [REFILL_LEASE_KEY]);
}

// ── P. The rules ─────────────────────────────────────────────────────────────

function partP() {
  section("P. scripts/lib/campaign-swap.mjs");
  const s0 = swapSettings(null);
  check("swapSettings: off by default, with the limits D4 names (5,000 a campaign, 20,000 a day), new_days 30 and placed_days 14",
    s0.enabled === false && s0.maxPerCampaign === 5000 && s0.maxPerDay === 20000 && s0.newDays === 30 && s0.placedDays === 14 &&
      same(s0.leaveOut, []) && s0.why === null && SWAP_DEFAULTS.max_per_campaign === 5000 && SWAP_DEFAULTS.max_per_day === 20000);
  const s1 = swapSettings({ enabled: true, max_per_campaign: 100, max_per_day: 0, leave_out: [" swqb ", "SWQC", "SWQB"], placed_days: "7" });
  check("... on only with enabled exactly true; leave_out upper-cased once each; a limit that is not a whole number of at least 1 is its default",
    s1.enabled && s1.maxPerCampaign === 100 && s1.maxPerDay === 20000 && same(s1.leaveOut, ["SWQB", "SWQC"]) && s1.placedDays === 14 &&
      swapSettings({ enabled: "true" }).enabled === false);
  const bad = [swapSettings({ enabled: true, leave_out: "SWQB" }), swapSettings({ enabled: true, leave_out: ["SWQB", 3] }), swapSettings({ enabled: true, leave_out: [""] })];
  check("... a leave_out that is there but not a list of tags turns the swap off, with why (a hard reset is never swapped by a typo)",
    bad.every((s) => s.enabled === false && /leave_out/.test(s.why ?? "")));
  check("swapNeed: the live count, what is on its way and what waits, over the cap (the excess over it included); never below 0",
    swapNeed({ total: 50_000, inFlight: 0, waiting: 100, limit: 50_000 }) === 100 && swapNeed({ total: 50_200, inFlight: 10, waiting: 100, limit: 50_000 }) === 310 &&
      swapNeed({ total: 49_000, inFlight: 0, waiting: 100, limit: 50_000 }) === 0);
  check("countTrailing: the count above what the last removal should have left by more than the slack; no earlier removal = never",
    countTrailing({ total: 500, last: { total_before: 500, removed: 200 }, attachedSince: 0 }) === true &&
      countTrailing({ total: 300, last: { total_before: 500, removed: 200 }, attachedSince: 0 }) === false &&
      countTrailing({ total: 450, last: { total_before: 500, removed: 200 }, attachedSince: 100 }) === false &&
      countTrailing({ total: 17, last: { total_before: 20, removed: 3 }, attachedSince: 0 }) === false &&
      countTrailing({ total: 900, last: null, attachedSince: 0 }) === false && TRAIL_SLACK === 100);

  const row = (entries = [entry(7)]) => ({ id: 5, email: "a@b.example", status: "unverified", lead_campaign_data: entries, overall_stats: { replies: 0 } });
  const names = new Map([["7", { name: "ABC: Google" }], ["8", { name: "ABC: Outlook" }], ["9", { name: "ABC: Gmail + Others (Nurture)" }]]);
  const nameOf = (id) => names.get(String(id)) ?? null;
  const ok = { lead_id: "x", marked_new: false, new_source: false, entered_recently: false, open_row: false, sent_here: true, placed_recently: false,
    repush: false, put_back: false };
  const why = (over, r = row()) => swapKeepWhy(r, { ours: over === undefined ? undefined : { ...ok, ...over }, campaignId: 7, nameOf });
  check("swapKeepWhy: ours, reused, in no Nurture or unknown campaign, sent into this campaign, and none of the rest = may go",
    why({}) === null && why({}, row([entry(7), entry(8, { status: "sequence_finished", sent: 3 })])) === null);
  check("... each rule keeps it, with its reason",
    why(undefined) === KEEP.notOurs && why({ lead_id: null }) === KEEP.notOurs && why({ marked_new: true }) === KEEP.markedNew &&
      why({ new_source: true }) === KEEP.newSource && why({ entered_recently: true }) === KEEP.enteredRecently &&
      why({}, row([entry(7), entry(9)])) === KEEP.nurture && why({}, row([entry(7), entry(44)])) === KEEP.unknownCampaign &&
      why({ sent_here: false }) === KEEP.noSent && why({ repush: true }) === KEEP.repush && why({ put_back: true }) === KEEP.putBack &&
      why({ placed_recently: true }) === KEEP.placed && why({ open_row: true }) === KEEP.openRow);
  check("... and fails closed: a flag missing or not a boolean keeps it",
    why({ sent_here: undefined }) === KEEP.noSent && why({ repush: null }) === KEEP.repush && why({ put_back: undefined }) === KEEP.putBack &&
      why({ placed_recently: "false" }) === KEEP.placed && why({ open_row: undefined }) === KEEP.openRow);
  const tw = (ours, r = row()) => trimKeepWhy(r, { ours, campaignId: 7, nameOf });
  check("trimKeepWhy (D9): a new lead of ours or a Nurture member stays; a contact we don't hold may still go, as it always could",
    tw({ ...ok, marked_new: true }) === KEEP.markedNew && tw({ ...ok, entered_recently: true }) === KEEP.enteredRecently &&
      tw({ ...ok }, row([entry(7), entry(9)])) === KEEP.nurture && tw(undefined) === null && tw({ lead_id: null, open_row: false }) === null &&
      tw({ ...ok, sent_here: false }) === null && tw({ ...ok, open_row: true }) === KEEP.openRow);
  check("nurtureWhy: 'nurture' in any other campaign's name, or a campaign the install does not know; never the campaign itself",
    nurtureWhy(row([entry(7), entry(9)]), 7, nameOf) === KEEP.nurture && nurtureWhy(row([entry(7), entry(1234)]), 7, nameOf) === KEEP.unknownCampaign &&
      nurtureWhy(row([entry(9)]), 9, nameOf) === null && nurtureWhy(row([entry(7), entry(8)]), 7, nameOf) === null);

  const side = new Map([["ABC|one.example", "b2b"], ["ABC|two.example", "b2c"]]);
  const free = new Set(["freemail.example.test"]);
  const cs = [{ id: "1", instance_url: "one.example", side: "b2b", bucket: "default" }, { id: "2", instance_url: "one.example", side: "b2b", bucket: "outlook" },
    { id: "3", instance_url: "two.example", side: "b2c", bucket: "default" }];
  const tg = (email, esp, targets = null) => inFlightTargets({ batchCampaigns: cs, targetCampaigns: targets, email, esp, tag: "ABC", freemail: free, instanceSide: side });
  check("inFlightTargets: one lead counts only for the campaign it will really go to (its side, its ESP bucket), not every campaign its batch names",
    same(tg("a@co.example", "Google"), ["one.example#1"]) && same(tg("a@co.example", "Microsoft / Outlook"), ["one.example#2"]) &&
      same(tg("a@freemail.example.test", "Google"), ["two.example#3"]) && same(tg("a@co.example", "x", [{ id: 2, instance_url: "https://ONE.example/" }]), ["one.example#2"]) &&
      same(tg(null, "Google"), []));

  // The count follows the push worker's routing reader (routeLead, TASK-5B Step 2, commit A) for every stamp a batch can carry.
  const free2 = new Set(["freemail.example.test", "gmail.com"]);
  const fly = (batchCampaigns, email, esp) =>
    inFlightTargets({ batchCampaigns, targetCampaigns: null, email, esp, tag: "ABC", freemail: free2, instanceSide: side });
  const stamped = (id, inst, s, name, bucket, covers) => ({ id: String(id), name, instance_url: inst, side: s, bucket, routing: { v: 2, side: s, covers } });
  // Commit B's stamps: the covers worked out over each install's campaigns, so the old SEGs keeps only the gateways with no campaign of their own.
  const v2 = [
    stamped(11, "one.example", "b2b", "ABC: Google + Custom (Made-up)", "google_custom", ["google_custom"]),
    stamped(12, "one.example", "b2b", "ABC: Outlook (Made-up)", "outlook", ["outlook"]),
    stamped(13, "one.example", "b2b", "ABC: Proofpoint (Made-up)", "proofpoint", ["proofpoint"]),
    stamped(14, "one.example", "b2b", "ABC: SEGs (Made-up)", "seg", ["mimecast", "barracuda", "cisco", "other_segs"]),
    stamped(21, "two.example", "b2c", "ABC: Gmail (Made-up)", "gmail", ["gmail"]),
    stamped(22, "two.example", "b2c", "ABC: Outlook (Made-up)", "outlook", ["outlook"]),
    stamped(23, "two.example", "b2c", "ABC: Other (Legacy) (Made-up)", "other", ["other"]),
  ];
  check("... a batch with routing stamps (commit B): the campaign whose covers hold the lead's bucket, by its esp on B2B and by its address on B2C",
    same(fly(v2, "a@co.example", "Proofpoint"), ["one.example#13"]) && same(fly(v2, "a@co.example", "Mimecast"), ["one.example#14"]) &&
      same(fly(v2, "a@co.example", "Google"), ["one.example#11"]) && same(fly(v2, "a@co.example", "Microsoft / Outlook"), ["one.example#12"]) &&
      same(fly(v2, "a@gmail.com", "Microsoft / Outlook"), ["two.example#21"]) && same(fly(v2, "a@freemail.example.test", "Google"), ["two.example#23"]),
    JSON.stringify([fly(v2, "a@co.example", "Proofpoint"), fly(v2, "a@gmail.com", "Microsoft / Outlook"), fly(v2, "a@freemail.example.test", "Google")]));
  const share = v2.filter((c) => c.id !== "13");                       // a paused Proofpoint left out of a share's batch
  check("... the hold: with the Proofpoint campaign left out of the batch, a Proofpoint lead counts for no campaign (the worker skips it), never the old SEGs",
    same(fly(share, "a@co.example", "Proofpoint"), []) && same(fly(share, "a@co.example", "Mimecast"), ["one.example#14"]));
  // No routing stamp, but names of the per-provider set (a reverted commit B, a script run from an old checkout):
  // today's stamps read no bucket in "Mimecast", so today's rule took it for default.
  const named = [
    { id: "31", name: "ABC: Google + Custom (Made-up)", instance_url: "one.example", side: "b2b", bucket: "default" },
    { id: "32", name: "ABC: Mimecast (Made-up)", instance_url: "one.example", side: "b2b" },
    { id: "33", name: "ABC: SEGs (Made-up)", instance_url: "one.example", side: "b2b", bucket: "seg" },
  ];
  check("... a batch naming the per-provider campaigns without stamps goes by their names: a Google lead never counts for the Mimecast campaign",
    same(fly(named, "a@co.example", "Google"), ["one.example#31"]) && same(fly(named, "a@co.example", "Mimecast"), ["one.example#32"]) &&
      same(fly(named, "a@co.example", "Proofpoint"), ["one.example#33"]), JSON.stringify(fly(named, "a@co.example", "Google")));
  check("... a batch with no bucket and no stamp (a swap's, a refill's) still counts every lead of its side for its campaign, whatever its name",
    same(fly([named[1]], "a@co.example", "Google"), ["one.example#32"]) && same(fly([named[1]], "a@freemail.example.test", "Google"), []));

  // Commit A's swap guard (newSetWhy: the swap left alone a client with a campaign named for the per-provider routing) is gone in commit B.
  check("commit B: the swap no longer has commit A's guard (it routes each lead by its own bucket instead)", !("newSetWhy" in swapRules));
  check("batchOutcome: a finished batch's placed, held again (cap holds, a cancel's leftovers) and refused; null while it runs",
    sameJson(batchOutcome({ status: "complete", selected: 5, items: 4, sent: 2, held: 1, pending: 0, pushing: 0 }), { placed: 2, heldAgain: 1, refused: 2 }) &&
      sameJson(batchOutcome({ status: "cancelled", selected: 5, items: 2, sent: 1, held: 0, pending: 1, pushing: 0 }), { placed: 1, heldAgain: 4, refused: 0 }) &&
      batchOutcome({ status: "processing", selected: 5, items: 5, sent: 1, held: 0, pending: 4, pushing: 0 }) === null &&
      batchOutcome({ status: "cancelled", selected: 5, items: 5, sent: 1, held: 0, pending: 0, pushing: 1 }) === null);
  const o = swapPushOptions({ runId: "r", trimId: 9 });
  const u = undoPushOptions({ runId: "r" });
  check("a swap batch is forced, new leads only, never a lead already sent to the client; the undo's put-back is the refill's shape; both carry commit B's mark (routing 2)",
    o.source === "swap" && o.kind === "new" && o.force === true && o.skipAlreadySent === true && o.run === "r" && o.trim_id === 9 &&
      u.source === "refill" && u.kind === "putback" && u.swap_undo === "r" && !("skipAlreadySent" in u) && u.force === true &&
      o.routing === 2 && u.routing === 2);
  check("... so the worker's stop for scripts from older checkouts lets them through, also naming a campaign of the per-provider set; " +
      "without the mark it would cancel such a batch (a swap from a checkout older than commit B)",
    staleScriptBatchReason({ push_options: o, campaigns: [named[1]] }) === null && staleScriptBatchReason({ push_options: u, campaigns: [named[1]] }) === null &&
      staleScriptBatchReason({ push_options: { ...o, routing: undefined }, campaigns: [named[1]] }) === STALE_SCRIPT_REASON &&
      staleScriptBatchReason({ push_options: { ...u, routing: undefined }, campaigns: [named[1]] }) === STALE_SCRIPT_REASON &&
      staleScriptBatchReason({ push_options: { ...o, routing: undefined }, campaigns: [named[0]] }) === null);
  check("the new-lead sources are promotion's (the client runs' push uses it too) and the swap's; the plain module matches",
    same([...NEW_LEAD_SOURCES], [PROMOTE_PUSH_SOURCE, "swap"]) && same([...SOURCES_PLAIN], [...NEW_LEAD_SOURCES]) && SWAP_SOURCE === "swap" &&
      REFILL_SOURCE === "refill" && RR_HARD_RESET_SOURCE === "reply-router-hard-reset" && same([...PUT_BACK_SOURCES], ["refill", REPUSH_SOURCE]) &&
      RESTORED_DAYS === 30 && SWAP_SKIP_STATUSES.has("paused") && SWAP_SKIP_STATUSES.has("archived") && PER_CALL_MAX === 100 && FLUSH_AFTER_MS === 10_000);
  check("pickVerdict is the trim's, unchanged (a contact emailed elsewhere only may go)",
    pickVerdict({ ...row([entry(7), entry(8, { status: "sequence_finished", sent: 3 })]), overall_stats: { replies: 0 } }, 7).pick === true &&
      pickVerdict(row([entry(7, { sent: 1 })]), 7).why === "emailed in this campaign");
}

// ── D. The plan ──────────────────────────────────────────────────────────────

let PLAN = null;

async function partD() {
  section("D. The plan (--swap --dry-run)");
  const d1 = tool("D1", ["--swap", "--dry-run", `--tag=${K_TAGS}`]);
  PLAN = planIdOf(d1.out);
  const run = PLAN ? await one(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1`, [PLAN]) : null;
  check("D1: a dry run with the swap's switch off writes a swap plan (kind swap, the switch as read, who made it) and prints its id",
    d1.status === 0 && run?.kind === "swap" && run.confirmed_at === null && run.settings?.enabled === false && run.run_by === BY && run.cap_limit === LIMIT &&
      run.reset_feed === true && /swap's switch off/.test(d1.out), d1.out.slice(-2500));
  const r = PLAN ? await rowsOf(PLAN) : new Map();
  const a = r.get(`${I1}#101`);
  check("#101: T 26, F 1 (a new lead on its way to it), W 4 (N1 by its promotion push, N2 marked new, N3 after a cancelled swap, N11 from the archived campaign), need 26+1+4-20 = 11",
    a?.status === "planned" && a.total_at_plan === 26 && a.in_flight === 1 && a.waiting_new === 4 && a.planned === 11, JSON.stringify(a));
  const s = a?.sample;
  check("... the look at its newest 26: 12 would go (1112 to 1101), each kept one with its reason",
    s && s.read === 26 && s.would_go === 12 && same(s.first_ids, [1112, 1111, 1110, 1109, 1108]) && sameJson(s.kept, {
      [KEEP.openRow]: 1, [KEEP.newSource]: 1, [KEEP.markedNew]: 1, [KEEP.enteredRecently]: 1, [KEEP.notOurs]: 1, [KEEP.noSent]: 1,
      [KEEP.nurture]: 1, [KEEP.unknownCampaign]: 1, [KEEP.repush]: 1, [KEEP.putBack]: 1, [KEEP.placed]: 1,
      "emailed in this campaign": 1, "replied": 1, "stopped in this campaign": 1,
    }), JSON.stringify(s));
  const skipped = Object.fromEntries([...r].filter(([, x]) => x.status === "skipped").map(([k, x]) => [k, x.why]));
  const want = {
    [`${I1}#102`]: /busy: an open push of another kind/, [`${I1}#103`]: /paused/, [`${I1}#111`]: /SWQB is on the swap's leave_out list/,
    [`${I1}#121`]: /ReplyRouter hard reset running for SWQC \(#99\)/, [`${I1}#131`]: /SWQD cannot receive leads now/,
    [`${I1}#141`]: /Bison's count \(500\) still trails the last removal/, [`${I1}#142`]: /worked it in the last 60 minutes/,
  };
  check("left alone, each with why: busy, paused, on leave_out, a reset running, cannot receive, a count that trails, worked in the last hour",
    Object.keys(want).every((k) => want[k].test(skipped[k] ?? "")) && Object.keys(skipped).length === Object.keys(want).length, JSON.stringify(skipped));
  const b2c = r.get(`${I2}#201`);
  check("#201 (B2C, 40 in): need 21 is over the per-campaign limit: planned, but only a person's --confirm takes it out",
    b2c?.status === "planned" && b2c.planned === 21 && /only a person's --confirm/.test(b2c.why ?? ""), JSON.stringify(b2c));
  check("#143: nothing waits but NF3: planned 3; the others' new leads that cannot go are named, not counted",
    r.get(`${I1}#143`)?.planned === 3 && r.get(`${I1}#143`)?.waiting_new === 1 && /already on its way in an open push/.test(d1.out) &&
      /left out by the client's rules, never-contact or the fit gate/.test(d1.out) && /on ReplyRouter's lists/.test(d1.out) &&
      /not written yet/.test(d1.out), d1.out.slice(-1500));
  check("a dry run removes nothing and holds no lease", deletes(logOf("D1")).length === 0 &&
    (await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key IN ('campaign-cap-trim', $1)`, [REFILL_LEASE_KEY])).n === 0);

  const d2 = tool("D2", ["--swap", `--confirm=${PLAN}`]);
  const d3 = tool("D3", [`--confirm=${PLAN}`]);
  check("D2: --swap --confirm with the swap's switch off is refused; D3: the trim's --confirm refuses a swap's plan",
    d2.status === 1 && /the swap is off/.test(d2.out) && d3.status === 1 && /That plan is a swap's/.test(d3.out) &&
      deletes(logOf("D2")).length === 0 && deletes(logOf("D3")).length === 0, d2.out + d3.out);
}

// ── G. The guards ────────────────────────────────────────────────────────────

async function partG() {
  section("G. The guards (--swap --auto)");
  const nRuns = async () => (await swapRuns()).length;
  const before = await nRuns();
  const g1 = tool("G1", ["--swap", "--auto", `--tag=${K_TAGS}`]);
  check("G1: the switch off (as seeded): one line, exit 0, nothing read from Bison, no run",
    g1.status === 0 && /the swap is off/.test(g1.out) && logOf("G1").length === 0 && (await nRuns()) === before, g1.out);
  await setSetting("campaign_swap", { ...SWITCH_ON, leave_out: "SWQB" });
  const g2 = tool("G2", ["--swap", "--auto", `--tag=${K_TAGS}`]);
  check("G2: a leave_out that is not a list: refused (exit 1), nothing read", g2.status === 1 && /leave_out is not a list/.test(g2.out) && logOf("G2").length === 0, g2.out);
  await setSetting("campaign_swap", SWITCH_ON);
  const g3 = tool("G3", ["--swap", "--auto", `--tag=${K_TAGS}`], { feed: false });
  check("G3: no hard-reset feed: refused (exit 1), nothing read", g3.status === 1 && /HARD_RESET_FEED_KEY/.test(g3.out) && logOf("G3").length === 0, g3.out);
  await setSetting("campaign_cap", { enabled: false, limit: LIMIT });
  const g4 = tool("G4", ["--swap", "--auto", `--tag=${K_TAGS}`]);
  check("G4: the cap off: nothing waits at it, nothing swapped (exit 0)", g4.status === 0 && /the 50K cap is off/.test(g4.out) && logOf("G4").length === 0, g4.out);
  await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
  const other = randomUUID();
  await pool.query(`INSERT INTO worker_locks (key, owner, locked_until) VALUES ('campaign-cap-trim', $1, now() + interval '10 minutes')`, [other]);
  const g5 = tool("G5", ["--swap", "--auto", `--tag=${K_TAGS}`]);
  const trimLease = await one(`SELECT owner FROM worker_locks WHERE key = 'campaign-cap-trim'`);
  await pool.query(`DELETE FROM worker_locks WHERE key = 'campaign-cap-trim'`);
  check("G5: a trim (or another swap) holding the trim's lease: this run exits quietly, the other's lease untouched",
    g5.status === 0 && /holds the trim's lease/.test(g5.out) && logOf("G5").length === 0 && trimLease?.owner === other, g5.out);
  await pool.query(`INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '10 minutes')`, [REFILL_LEASE_KEY, other]);
  const g6 = tool("G6", ["--swap", "--auto", `--tag=${K_TAGS}`]);
  const left = await all(`SELECT key, owner FROM worker_locks WHERE key IN ('campaign-cap-trim', $1)`, [REFILL_LEASE_KEY]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [REFILL_LEASE_KEY]);
  check("G6: the refill holding its lease: the swap exits quietly (they never size a campaign at once) and gives the trim's lease back",
    g6.status === 0 && /the refill .*holds the refill's lease/.test(g6.out) && logOf("G6").length === 0 &&
      same(left.map((l) => [l.key, l.owner]), [[REFILL_LEASE_KEY, other]]) && (await nRuns()) === before, g6.out + JSON.stringify(left));
}

// ── K. The daily run ─────────────────────────────────────────────────────────

let K1 = null;

async function partK({ varId }) {
  section("K. The daily run (--swap --auto)");
  // Bison makes the second page read of #101 wait longer than the read window
  // (a pick from the first page is pending then), and the first removal too;
  // and a person puts SWQF on leave_out the moment that removal is asked for.
  editState((s) => {
    s.faults[`${I1}#101`] = { delete429: 1, retryAfter: 11, list429: { n: 1, after: 1, retryAfter: 11, step: "K1" }, sql: [{ on: "delete",
      sql: `UPDATE enrich_settings SET value = jsonb_set(value, '{leave_out}', (value->'leave_out') || '["SWQF"]'::jsonb) WHERE key = 'campaign_swap'` }] };
  });
  const k1 = tool("K1", ["--swap", "--auto", `--tag=${K_TAGS}`]);
  K1 = (await swapRuns()).at(-1);
  const r = K1 ? await rowsOf(K1.id) : new Map();
  const a = r.get(`${I1}#101`);
  check("K1: a swap run, confirmed by the cron's name, finished",
    k1.status === 0 && K1?.confirmed_by === BY && K1?.finished_at !== null && K1?.settings?.enabled === true, k1.out.slice(-3000));
  const d = deletes(logOf("K1")).filter((e) => e.path === "/api/campaigns/101/leads");
  const ok = d.filter((e) => e.status === 200);
  const outIds = ok.flatMap((e) => e.ids);
  check("#101: exactly need (11) out, newest first among those that may go (1112 to 1102); 1101 and every kept contact stay",
    a?.status === "done" && a.removed === 11 && same(outIds, [1112, 1111, 1110, 1109, 1108, 1107, 1106, 1105, 1104, 1103, 1102]) &&
      same(membersOf(I1, 101), [1101, ...Array.from({ length: 14 }, (_, i) => 1113 + i)]) && a.total_before === 26 && a.total_after === 15,
    JSON.stringify([a?.status, a?.removed, outIds, a?.why]));
  const first = d[0];
  const reread = logOf("K1").filter((e) => e.path === "/api/campaigns/101/leads" && e.method === "GET" && first && e.t > first.t);
  const lastRead = reread.filter((e) => ok[0] && e.t < ok[0].t).at(-1);
  check("... a removal Bison made wait 11 s (past the 10 s window) was never sent late: the picks were dropped, their page read again, then removed within the window",
    first?.status === 429 && ok.length === 1 && lastRead && ok[0].t - lastRead.t <= FLUSH_AFTER_MS && ok[0].t - first.t >= 11_000 &&
      same([...first.ids].sort(), [...ok[0].ids].sort()), JSON.stringify(d.map((e) => [e.status, e.t, e.ids?.length])));
  const lists = logOf("K1").filter((e) => e.path === "/api/campaigns/101/leads" && e.method === "GET");
  check("... a page read Bison made wait 11 s left the pick made before it past the window: dropped and read again, never sent",
    lists[1]?.status === 429 && /1 pick older than 10s after a slow read: read again/.test(k1.out) && d[0] && d[0].t > lists[2]?.t,
    JSON.stringify(lists.map((e) => [e.status, e.query])));
  const bl = await backlogOf(I1, 101);
  check("... each recorded 'swapped' ('removing' before the call, 'waiting' after), with its Bison id, the address as Bison spells it, our lead id",
    bl.length === 11 && bl.every((b) => b.status === "waiting" && b.removed_at && b.lead_id === leadId(`b${b.bid}`) && b.client_tag === "SWQA" &&
      b.trim_id === a?.id) && bl.find((b) => b.bid === MIXED)?.email === bisonEmail(MIXED), JSON.stringify(bl.map((b) => [b.bid, b.status, b.email])));
  const kept = new Set([1113, 1114, 1115, 1116, 1117, 1118, 1119, 1120, 1121, 1122, 1123, 1124, 1125, 1126]);
  check("never an emailed, finished, replied, new, Nurture, unknown, unsent, put-back, recently placed or recorded contact in any removal call",
    !deletes(readLog()).flatMap((e) => e.ids ?? []).some((id) => kept.has(id)));
  const [sb] = await swapBatches("SWQA");
  check("... then ONE push batch of the waiting new leads (oldest hold first) into the room (20 - 15 - 1 on its way = 4)",
    sb && same((sb.selected_ids ?? []).map(nameOfId), ["N1", "N2", "N3", "N11"]) && a?.queued === 4 && same(a?.batch_ids, [sb.id]),
    JSON.stringify([sb?.selected_ids?.map(nameOfId), a?.queued]));
  check("... the batch as a push names it: #101 with its side and no bucket, source swap, new leads only, forced, the client's rules and question variable, pending",
    sb && sameJson(sb.campaigns, [{ id: "101", name: "SWQA: Google + Custom (Made-up)", instance_url: I1, side: "b2b" }]) &&
      sb.push_options?.source === "swap" && sb.push_options?.kind === "new" && sb.push_options?.skipAlreadySent === true && sb.push_options?.force === true &&
      sb.push_options?.run === K1?.id && Number(sb.push_options?.trim_id) === Number(a?.id) && sb.status === "pending" && sb.created_by === null &&
      sb.email_side === null && Array.isArray(sb.target_market?.include_locations) && sb.question_variable_id === varId &&
      sb.question_variable_name === VAR_NAME, JSON.stringify(sb));
  const audit = sb ? await one(`SELECT details FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE $1`, [`Queued Bison push batch ${sb.id}%`]) : null;
  check("... with one audit line saying it is the swap's", /the 50K swap \(run .*4 new leads held at the cap/.test(audit?.details ?? ""), audit?.details);
  const f = r.get(`${I1}#143`);
  check("SWQF put on leave_out mid-run (read again before every campaign): #143 is left alone",
    f?.status === "skipped" && /SWQF is on the swap's leave_out list/.test(f.why ?? "") && deletes(logOf("K1")).every((e) => !e.path.includes("/143/")), JSON.stringify(f));
  check("the busy, paused, left-out, reset, churned, trailing and recent campaigns and the one over the limit were never walked",
    !logOf("K1").some((e) => /\/campaigns\/(102|103|111|121|131|141|142)\/leads/.test(e.path)) && !logOf("K1").some((e) => e.host === I2 && /\/leads/.test(e.path)) &&
      /needs the trim: 21 to take out is over the per-campaign limit/.test(r.get(`${I2}#201`)?.why ?? ""), JSON.stringify(r.get(`${I2}#201`)));
  check("the leases are given back", (await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key IN ('campaign-cap-trim', $1)`, [REFILL_LEASE_KEY])).n === 0);

  // K2: SWQF off leave_out again; #142 no longer "recent"; the switch is turned off while #142 is worked.
  await setSetting("campaign_swap", SWITCH_ON);
  await pool.query(`UPDATE campaign_cap_trims SET updated_at = now() - interval '2 hours' WHERE id = $1`, [fixRow.get(`${I1}#142`)]);
  editState((s) => {
    s.faults[`${I1}#142`] = { sql: [{ on: "get", step: "K2",
      sql: `UPDATE enrich_settings SET value = jsonb_set(value, '{enabled}', 'false'::jsonb) WHERE key = 'campaign_swap'` }] };
  });
  const k2 = tool("K2", ["--swap", "--auto", "--tag=SWQF"]);
  const r2 = await rowsOf((await swapRuns()).at(-1).id);
  check("K2: the switch turned off while #142 is worked: #142 ends (nothing of it may go: short), #143 is not started (stopped: switched off)",
    k2.status === 0 && r2.get(`${I1}#142`)?.status === "short" && r2.get(`${I1}#143`)?.status === "stopped" &&
      /switched off/.test(r2.get(`${I1}#143`)?.why ?? "") && r2.get(`${I1}#141`)?.status === "skipped", k2.out.slice(-2000));

  await setSetting("campaign_swap", SWITCH_ON);
  const k3 = tool("K3", ["--swap", "--auto", "--tag=SWQF", "--idle-pages=1"]);
  const r3 = await rowsOf((await swapRuns()).at(-1).id);
  const t143 = r3.get(`${I1}#143`);
  check("K3: the page budget: a campaign with nothing that may go stops after the idle pages ('short'), not walked end to end",
    k3.status === 0 && t143?.status === "short" && /nothing that may go in the last 1 pages/.test(t143.why ?? "") && t143.pages === 1 &&
      logOf("K3").filter((e) => e.path === "/api/campaigns/143/leads").length === 1 && t143.removed === 0, JSON.stringify(t143) + k3.out.slice(-1500));

  const today = (await one(`SELECT coalesce(sum(t.removed), 0)::int AS n FROM campaign_cap_trims t JOIN campaign_cap_trim_runs r ON r.id = t.run_id
                              WHERE r.kind = 'swap' AND r.run_by = $1`, [BY])).n;
  await setSetting("campaign_swap", { ...SWITCH_ON, max_per_day: today });
  const k4 = tool("K4", ["--swap", "--auto", "--tag=SWQF"]);
  const t4 = (await rowsOf((await swapRuns()).at(-1).id)).get(`${I1}#143`);
  check("K4: the day's limit spent (every swap of the UTC day counted): nothing more is taken out",
    k4.status === 0 && t4?.status === "stopped" && /the day's max_per_day/.test(t4.why ?? "") && deletes(logOf("K4")).length === 0 &&
      /11 already out today/.test(k4.out), JSON.stringify(t4) + k4.out.slice(-1200));
  await setSetting("campaign_swap", SWITCH_ON);

  // A person's --confirm of the dry run's plan, for the campaign over the per-campaign limit.
  const k5 = tool("K5", ["--swap", `--confirm=${PLAN}`, `--only=${I2}#201`, "--max=5"]);
  const p201 = (await rowsOf(PLAN)).get(`${I2}#201`);
  check("K5: a person may confirm a need over max_per_campaign; --max still bounds the run (5 out, newest first; no room yet: nothing queued)",
    k5.status === 0 && p201?.removed === 5 && p201.status === "stopped" && same(deletes(logOf("K5")).filter((e) => e.status === 200).flatMap((e) => e.ids),
      [2010, 2009, 2008, 2007, 2006]) && p201.queued === 0 && (await one(`SELECT confirmed_by FROM campaign_cap_trim_runs WHERE id = $1`, [PLAN]))?.confirmed_by === BY,
    JSON.stringify(p201) + k5.out.slice(-1500));
}

// ── S. --swap --status ───────────────────────────────────────────────────────

async function partS() {
  section("S. --swap --status");
  const s1 = tool("S1", ["--swap", `--status=${K1?.id}`]);
  check("--swap --status=<run> prints each campaign with W, F, what is out and queued, reading only",
    s1.status === 0 && /#101 +SWQA +done +W 4, F 1, 11 of 11 out, 4 queued, its batch not settled yet/.test(s1.out) &&
      /contacts taken out: 11 waiting/.test(s1.out) && logOf("S1").length === 0, s1.out);
  const s2 = tool("S2", ["--swap", "--status"]);
  check("--swap --status (no id) prints the latest swap", s2.status === 0 && /^swap [0-9a-f-]{36}/m.test(s2.out), s2.out);
}

// ── U. --swap-undo ───────────────────────────────────────────────────────────

async function partU() {
  section("U. --swap-undo");
  const [sb] = await swapBatches("SWQA");
  const u1 = tool("U1", [`--swap-undo=${K1?.id}`]);
  const back = await all(`SELECT * FROM push_batches WHERE client_tag = 'SWQA' AND push_options->>'swap_undo' = $1`, [K1?.id]);
  const bl = await backlogOf(I1, 101);
  const queued = bl.filter((b) => b.status === "queued");
  check("U1: the swap's batch of new leads, still open, is cancelled (fenced on status)",
    u1.status === 0 && (await one(`SELECT status FROM push_batches WHERE id = $1`, [sb?.id]))?.status === "cancelled", u1.out.slice(-1500));
  check("... the contacts it took out go back as room allows (20 - 15 - 1 on its way = 4), oldest removal first, in the refill's put-back shape",
    back.length === 1 && queued.length === 4 && same(queued.map((b) => b.bid), [1112, 1111, 1110, 1109]) &&
      queued.every((b) => b.refill_batch_id === back[0].id) && back[0].push_options?.source === "refill" && back[0].push_options?.kind === "putback" &&
      !("skipAlreadySent" in (back[0].push_options ?? {})) && sameJson(back[0].campaigns, [{ id: "101", name: "SWQA: Google + Custom (Made-up)", instance_url: I1, side: "b2b" }]) &&
      bl.filter((b) => b.status === "waiting").length === 7, JSON.stringify([back.length, queued.map((b) => b.bid)]));
  check("... and the run is marked undone; no Bison call removes or adds anything (the push worker does the rest)",
    (await one(`SELECT undone_at, undone_by FROM campaign_cap_trim_runs WHERE id = $1`, [K1?.id]))?.undone_by === BY &&
      !logOf("U1").some((e) => e.method !== "GET"), JSON.stringify(logOf("U1").filter((e) => e.method !== "GET")));
  const u2 = tool("U2", [`--swap-undo=${K1?.id}`]);
  check("U2: run again, nothing more (no room: the put-back is on its way)", u2.status === 0 &&
    (await all(`SELECT 1 FROM push_batches WHERE client_tag = 'SWQA' AND push_options->>'swap_undo' = $1`, [K1?.id])).length === 1 &&
    (await backlogOf(I1, 101)).filter((b) => b.status === "queued").length === 4, u2.out.slice(-800));
}

// ── T. The trim (D9) ─────────────────────────────────────────────────────────

async function partT() {
  section("T. The trim keeps new leads and Nurture members (D9)");
  const t1 = tool("T1", ["--dry-run", `--campaign=${I1}#151`]);
  const plan = planIdOf(t1.out);
  const row = plan ? (await rowsOf(plan)).get(`${I1}#151`) : null;
  check("T1: the trim's plan for #151 (25 in): 5 to take out; its look keeps the new lead and the Nurture member",
    t1.status === 0 && row?.planned === 5 && row.sample?.kept?.[KEEP.markedNew] === 1 && row.sample?.kept?.[KEEP.nurture] === 1, JSON.stringify(row));
  const t2 = tool("T2", [`--confirm=${plan}`]);
  const out = deletes(logOf("T2")).filter((e) => e.status === 200).flatMap((e) => e.ids);
  const t = (await rowsOf(plan)).get(`${I1}#151`);
  check("T2: the real run takes out the 5 newest that may go: never the new lead (1525) or the Nurture member (1524); contacts we don't hold may go, as before",
    t2.status === 0 && t?.status === "done" && same(out, [1523, 1522, 1521, 1520, 1519]) && membersOf(I1, 151).includes(1524) && membersOf(I1, 151).includes(1525) &&
      t.kept?.[KEEP.markedNew] === 1 && t.kept?.[KEEP.nurture] === 1, JSON.stringify([out, t?.kept]) + t2.out.slice(-800));
  const rows = await all(`SELECT reason FROM campaign_cap_backlog WHERE instance_url = $1 AND campaign_id = '151'`, [I1]);
  check("... recorded with reason 'trimmed'", rows.length === 5 && rows.every((x) => x.reason === "trimmed"));
}

// ── E. End to end, through the push worker ───────────────────────────────────

async function runWorker(step, batchIds) {
  let w = { status: 0, out: "" };
  for (let i = 0; i < 5; i++) {
    const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE id = ANY ($1::uuid[]) AND status IN ('pending', 'gathering', 'processing')`, [batchIds]);
    if (!open.n) break;
    const r = worker(step);
    w = { status: r.status, out: w.out + r.out };
    if (r.status !== 0) break;
  }
  return w;
}
const backdate = (runId) => pool.query(
  `UPDATE campaign_cap_trims SET updated_at = now() - interval '2 hours', started_at = now() - interval '2 hours' WHERE run_id = $1`, [runId]);

async function partE() {
  section("E. End to end: removals, the new leads' batch, the push worker");
  await setSetting("replyrouter_lists", { enabled: false });
  editState((s) => { s.faults[`${I3}#301`] = { lagAfterDelete: 3 }; });
  const e1 = tool("E1", ["--swap", "--auto", "--tag=SWQE"]);
  const run1 = (await swapRuns()).at(-1);
  const x1 = (await rowsOf(run1.id)).get(`${I3}#301`);
  check("E1: #301 full (20), 3 new leads waiting: the 3 newest reused contacts out; Bison's count trails the removal, so no room shows yet: nothing queued, they wait",
    e1.status === 0 && x1?.status === "done" && x1.removed === 3 && x1.queued === 0 && membersOf(I3, 301).length === 17 &&
      same(deletes(logOf("E1")).filter((e) => e.status === 200).flatMap((e) => e.ids), [3020, 3019, 3018]) && /3 new lead\(s\) wait for room/.test(x1.why ?? ""),
    JSON.stringify(x1) + e1.out.slice(-1500));
  const e2 = tool("E2", ["--swap", "--auto", "--tag=SWQE"]);
  const x2 = (await rowsOf((await swapRuns()).at(-1).id)).get(`${I3}#301`);
  check("E2: run again at once: worked in the last hour, left alone (its count may still trail): nothing removed twice",
    e2.status === 0 && x2?.status === "skipped" && /last 60 minutes/.test(x2.why ?? "") && deletes(logOf("E2")).length === 0, JSON.stringify(x2));
  await backdate(run1.id);
  const e3 = tool("E3", ["--swap", "--auto", "--tag=SWQE"]);
  const run3 = (await swapRuns()).at(-1);
  const x3 = (await rowsOf(run3.id)).get(`${I3}#301`);
  const [eb] = await swapBatches("SWQE");
  check("E3: the count caught up (17): room for the 3 with no extra removal: they are queued",
    e3.status === 0 && x3?.queued === 3 && x3.removed === 0 && deletes(logOf("E3")).length === 0 && eb && same(eb.selected_ids.map(nameOfId), ["E1", "E2", "E3"]),
    JSON.stringify(x3) + e3.out.slice(-1200));
  editState((s) => {                                                       // someone else adds a contact meanwhile
    const inst = s.installs[I3];
    inst.leads["3999"] = { id: 3999, email: `someone-else-${RUN}@${HOST}`, status: "unverified", lead_campaign_data: [entry(301)],
      overall_stats: { emails_sent: 0, opens: 0, replies: 0, unique_replies: 0, unique_opens: 0 } };
    inst.campaigns["301"].members.push(3999);
  });
  const w1 = await runWorker("W1", [eb?.id]);
  const items = await all(`SELECT lead_id::text AS id, status, error, origin FROM push_items WHERE batch_id = $1`, [eb?.id]);
  const sent = items.filter((i) => i.status === "sent");
  const heldAgain = items.filter((i) => i.status === "skipped" && i.error === CAP_REASON);
  check("W1: the push worker takes the swap's batch: 2 new leads in (marked 'new' by A3), 1 held at the cap again (someone else took a place)",
    w1.status === 0 && sent.length === 2 && heldAgain.length === 1 && sent.every((i) => i.origin === "new") && membersOf(I3, 301).length === LIMIT,
    JSON.stringify(items) + w1.out.slice(-1500));
  await backdate(run3.id);
  // A push of another kind opens to #301 right after the next removal (as an operator's export would).
  const anyLead = leadId("b3001");
  editState((s) => {
    s.counters[`${I3}#301|deleted`] = 0;                                   // only a removal from now on counts
    s.faults[`${I3}#301`] = { sql: [{ on: "getAfterDelete",
      sql: `INSERT INTO push_batches (campaigns, client_tag, status, selected_ids) VALUES ($1::jsonb, 'SWQE', 'pending', $2::uuid[])`,
      params: [JSON.stringify([{ id: "301", name: "SWQE: Google + Custom (Made-up)", instance_url: I3 }]), [anyLead]] }] };
  });
  const e4 = tool("E4", ["--swap", "--auto", "--tag=SWQE"]);
  const run4 = (await swapRuns()).at(-1);
  const x4 = (await rowsOf(run4.id)).get(`${I3}#301`);
  const settled = await one(`SELECT placed, held_again, refused FROM campaign_cap_trims WHERE id = $1`, [x3?.id]);
  check("E4 first settles E3's batch: 2 placed, 1 held again, 0 refused",
    settled?.placed === 2 && settled.held_again === 1 && settled.refused === 0, JSON.stringify(settled));
  check("E4: the held lead waits again (its swap push makes it a new lead); #301 is full, so 1 out; then busy under the lock (an export opened meanwhile): nothing queued",
    e4.status === 0 && x4?.waiting_new === 1 && x4.removed === 1 && x4.queued === 0 && /opened to it meanwhile/.test(x4.why ?? "") &&
      (await swapBatches("SWQE")).length === 1, JSON.stringify(x4) + e4.out.slice(-1500));
  await pool.query(`DELETE FROM push_batches WHERE client_tag = 'SWQE' AND status = 'pending' AND push_options IS NULL`);
  await backdate(run4.id);
  const e5 = tool("E5", ["--swap", "--auto", "--tag=SWQE"]);
  const x5 = (await rowsOf((await swapRuns()).at(-1).id)).get(`${I3}#301`);
  const all2 = await swapBatches("SWQE");
  check("E5: the room is there now: the held lead is queued with no removal", e5.status === 0 && x5?.queued === 1 && x5.removed === 0 &&
    deletes(logOf("E5")).length === 0 && all2.length === 2, JSON.stringify(x5) + e5.out.slice(-1200));
  const w2 = await runWorker("W2", [all2.at(-1)?.id]);
  const last = await all(`SELECT status, origin FROM push_items WHERE batch_id = $1`, [all2.at(-1)?.id]);
  check("W2: ... and the worker puts it in: all three new leads are in #301, at exactly the cap",
    w2.status === 0 && last.length === 1 && last[0].status === "sent" && membersOf(I3, 301).length === LIMIT &&
      (await one(`SELECT count(*)::int AS n FROM push_items i JOIN push_batches b ON b.id = i.batch_id
                   WHERE b.client_tag = 'SWQE' AND b.push_options->>'source' = 'swap' AND i.status = 'sent'`)).n === 3, JSON.stringify(last) + w2.out.slice(-1000));
}

// ── H. The per-provider routing (TASK-5B Step 2, commit B) ───────────────────

async function partH() {
  section("H. The per-provider routing: each waiting new lead, and each contact the undo puts back, to the campaign of its own bucket (TASK-5B Step 2, commit B)");
  // SWQH after Reply Router's changeover. Install one (B2B): its old SEGs renamed Other SEGs (#171, 19 in) next to a
  // Proofpoint draft (#172), no Mimecast campaign. Install two (B2C): its old catch-all renamed Gmail (#271) and its old
  // SEGs renamed Other (Legacy) (#272), 10 in each. Each lead was held at the cap for the old campaign (#171 or #271).
  const OTHER_SEGS = "SWQH: Other SEGs (Made-up)";
  const PP = "SWQH: Proofpoint (Made-up)";
  const GM = "SWQH: Gmail (Made-up)";
  const OL = "SWQH: Other (Legacy) (Made-up)";
  editState((s) => {
    s.installs[I1].campaigns["171"] = { name: OTHER_SEGS, status: "active", members: [], pad: 19 };
    s.installs[I1].campaigns["172"] = { name: PP, status: "draft", members: [], pad: 0 };
    s.installs[I2].campaigns["271"] = { name: GM, status: "active", members: [], pad: 10 };
    s.installs[I2].campaigns["272"] = { name: OL, status: "active", members: [], pad: 10 };
  });
  await lead("NH1", { esp: "Proofpoint" });                                        // its own campaign: the Proofpoint draft
  await lead("NH2", { esp: "Sophos" });                                            // a gateway with no campaign of its own: Other SEGs
  await lead("NH3", { esp: "Mimecast" });                                          // no Mimecast campaign, no SEGs catch-all: waits
  await lead("NH4", { b2c: true, email: gmailOf("NH4") });                         // gmail: Gmail (the renamed old catch-all)
  await lead("NH5", { b2c: true, esp: "Microsoft / Outlook" });                    // another freemail address: Other (Legacy) (its ESP is not read)
  const hb = await batch("SWQH", [camp(I1, 171)], { hoursAgo: 90, source: "promote" });
  for (const n of ["NH1", "NH2", "NH3"]) await item(hb, n, hold(I1, 171));
  const hc = await batch("SWQH", [camp(I2, 271, { side: "b2c" })], { hoursAgo: 80, source: "promote" });
  await item(hc, "NH4", { ...hold(I2, 271), email: gmailOf("NH4") });
  await item(hc, "NH5", { ...hold(I2, 271), b2c: true });
  const K171 = `${I1}#171`;
  const NH3_WHY = "its campaign takes no Mimecast lead now, and SWQH has no live Mimecast campaign on that install";

  const h1 = tool("H1", ["--swap", "--dry-run", "--tag=SWQH"]);
  const r1 = planIdOf(h1.out) ? await rowsOf(planIdOf(h1.out)) : new Map();
  const w1 = (k) => r1.get(k)?.waiting_new ?? null;
  check("H1: the plan counts each waiting lead for the campaign of its own bucket: Proofpoint for the Proofpoint draft, the other gateway for Other SEGs, " +
      "gmail for Gmail, another address for Other (Legacy); the Mimecast lead is named, not counted (no campaign takes it)",
    h1.status === 0 && w1(K171) === 1 && w1(`${I1}#172`) === 1 && w1(`${I2}#271`) === 1 && w1(`${I2}#272`) === 1 && r1.size === 4 &&
      [...r1.values()].every((r) => r.status === "planned" && r.planned === 0) && h1.out.includes(`SWQH: 1 ${NH3_WHY}`),
    JSON.stringify([...r1].map(([k, r]) => [k, r.status, r.waiting_new, r.planned, r.why])) + h1.out.slice(-1200));

  const h2 = tool("H2", ["--swap", "--auto", "--tag=SWQH"]);
  const sb = await swapBatches("SWQH");
  const into = (cid) => sb.filter((b) => b.campaigns[0]?.id === String(cid)).map((b) => (b.selected_ids ?? []).map(nameOfId));
  check("H2: the daily run queues each lead into the campaign of its own bucket (room enough: nothing taken out); the Mimecast lead waits",
    h2.status === 0 && sb.length === 4 && same(into(171), [["NH2"]]) && same(into(172), [["NH1"]]) && same(into(271), [["NH4"]]) && same(into(272), [["NH5"]]) &&
      !sb.some((b) => (b.selected_ids ?? []).map(nameOfId).includes("NH3")) && deletes(logOf("H2")).length === 0,
    JSON.stringify(sb.map((b) => [b.campaigns[0]?.id, (b.selected_ids ?? []).map(nameOfId)])) + h2.out.slice(-1500));
  check("... each batch names its one campaign with its side and no bucket or routing stamp, and carries commit B's mark (routing 2), which the worker lets through",
    sb.length === 4 && sb.every((b) => b.campaigns.length === 1 && !("bucket" in b.campaigns[0]) && !("routing" in b.campaigns[0]) &&
      b.campaigns[0].side === (b.campaigns[0].instance_url === I2 ? "b2c" : "b2b") && b.push_options?.routing === 2 && b.push_options?.source === "swap" &&
      staleScriptBatchReason(b, () => null) === null) && sameJson(sb.find((b) => b.campaigns[0].id === "172")?.campaigns, [{ id: "172", name: PP, instance_url: I1, side: "b2b" }]),
    JSON.stringify(sb.map((b) => [b.campaigns, b.push_options])));

  // The undo of a swap that took four of SWQH's contacts out (the run made up as a swap leaves it): out of Other SEGs a
  // Proofpoint one, a Sophos one and a Proofpoint one whose row has no lead id (found by address); out of Gmail another address.
  const undoRun = (await one(`INSERT INTO campaign_cap_trim_runs (kind, cap_limit, run_by, confirmed_at, finished_at)
                               VALUES ('swap', $1, $2, now(), now()) RETURNING id::text AS id`, [LIMIT, BY])).id;
  const trimOf = async (inst, cid, name) => (await one(
    `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, campaign_name, client_tag, total_at_plan, planned, status, removed, started_at, updated_at)
     VALUES ($1, $2, $3, $4, 'SWQH', 20, 1, 'done', 1, now() - interval '3 hours', now() - interval '3 hours') RETURNING id`, [undoRun, inst, String(cid), name])).id;
  const t171 = await trimOf(I1, 171, OTHER_SEGS);
  const t271 = await trimOf(I2, 271, GM);
  const out = [[t171, I1, 171, 1701, "bH1", { esp: "Proofpoint" }, true], [t171, I1, 171, 1702, "bH2", { esp: "Sophos" }, true],
    [t271, I2, 271, 2701, "bH3", { b2c: true, esp: "Microsoft / Outlook" }, true], [t171, I1, 171, 1704, "bH4", { esp: "Proofpoint" }, false]];
  for (const [trim, inst, cid, bid, name, extra, withLead] of out) {
    const email = bisonEmail(bid, extra.b2c === true);
    await lead(name, { source: "Email Bison", ...extra, email });
    await pool.query(
      `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status, reason, removed_at)
       VALUES ($1, 'SWQH', $2, $3, $4, $5, $6, 'waiting', 'swapped', now() - interval '3 hours')`,
      [trim, inst, String(cid), bid, email, withLead ? leadId(name) : null]);
  }
  const h3 = tool("H3", [`--swap-undo=${undoRun}`]);
  const back = await all(`SELECT * FROM push_batches WHERE client_tag = 'SWQH' AND push_options->>'swap_undo' = $1 ORDER BY created_at, id`, [undoRun]);
  const backInto = (cid) => back.filter((b) => b.campaigns[0]?.id === String(cid)).map((b) => (b.selected_ids ?? []).map(nameOfId));
  const rowsH = new Map((await all(`SELECT bison_lead_id::int AS bid, status, refill_batch_id::text AS batch, lead_id::text AS lead
                                      FROM campaign_cap_backlog WHERE client_tag = 'SWQH'`)).map((r) => [r.bid, r]));
  check("H3: the undo puts each contact back by its own bucket: the Proofpoint ones (one found by address) into the Proofpoint campaign, not Other SEGs; " +
      "the other address into Other (Legacy), not Gmail; the Sophos one waits (Other SEGs has no room: 20 - 19 - 1 on its way)",
    h3.status === 0 && back.length === 2 && same(backInto(172), [["bH1", "bH4"]]) && same(backInto(272), [["bH3"]]) &&
      rowsH.get(1701)?.status === "queued" && rowsH.get(1704)?.status === "queued" && rowsH.get(1704)?.lead === leadId("bH4") &&
      rowsH.get(2701)?.status === "queued" && rowsH.get(1702)?.status === "waiting" && /3 contact\(s\) queued back in 2 push batch\w*, 1 wait/.test(h3.out),
    h3.out.slice(-400) + JSON.stringify([back.map((b) => [b.campaigns[0]?.id, (b.selected_ids ?? []).map(nameOfId)]), [...rowsH]]));
  check("... in the refill's put-back shape: one campaign, its side, no bucket or routing stamp; commit B's mark",
    back.length === 2 && back.every((b) => b.push_options?.source === "refill" && b.push_options?.kind === "putback" && b.push_options?.routing === 2 &&
      !("skipAlreadySent" in (b.push_options ?? {})) && b.campaigns.length === 1 && !("bucket" in b.campaigns[0]) && !("routing" in b.campaigns[0])) &&
      sameJson(back.find((b) => b.campaigns[0].id === "272")?.campaigns, [{ id: "272", name: OL, instance_url: I2, side: "b2c" }]) &&
      !logOf("H3").some((e) => e.method !== "GET"), JSON.stringify(back.map((b) => [b.campaigns, b.push_options])));

  // Other SEGs renamed back to an old SEGs name while a run works it: its name's bucket changes (other_segs -> seg), so
  // the run leaves it alone before its walk; the next run routes by the new name: the catch-all now takes the Mimecast lead too.
  await lead("NH6", { esp: "Sophos" });
  const hd = await batch("SWQH", [camp(I1, 171)], { hoursAgo: 10, source: "promote" });
  await item(hd, "NH6", hold(I1, 171));
  editState((s) => { s.faults[K171] = { renameOnGet: { step: "H4", name: "SWQH: SEGs (Made-up)" } }; });
  const h4 = tool("H4", ["--swap", "--auto", "--tag=SWQH"]);
  const r4 = (await rowsOf((await swapRuns()).at(-1).id)).get(K171);
  check("H4: renamed to a name of another bucket as the run reads it (the run read Bison's lists before): left alone before its walk, nothing taken out or queued",
    h4.status === 0 && r4?.status === "skipped" && r4.removed === 0 && r4.queued === 0 &&
      r4.why === `the campaign was renamed since the run read Bison's lists ("${OTHER_SEGS}" is now "SWQH: SEGs (Made-up)", other_segs -> seg): ` +
        "its new leads wait for the next run" &&
      !logOf("H4").some((e) => e.path.startsWith("/api/campaigns/171/leads")) && deletes(logOf("H4")).length === 0 && (await swapBatches("SWQH")).length === 4,
    JSON.stringify(r4) + h4.out.slice(-1500));
  editState((s) => { s.installs[I1].campaigns["171"].pad = 10; });               // room for both
  const h5 = tool("H5", ["--swap", "--auto", "--tag=SWQH"]);
  const sb5 = (await swapBatches("SWQH")).slice(4);
  check("H5: the next run reads the new name: the old SEGs catch-all takes the gateways with no campaign of their own, the Mimecast lead included; " +
      "the Proofpoint draft keeps Proofpoint",
    h5.status === 0 && sb5.length === 1 && sb5[0].campaigns[0].id === "171" && same((sb5[0].selected_ids ?? []).map(nameOfId), ["NH3", "NH6"]) &&
      sb5[0].push_options?.routing === 2, JSON.stringify(sb5.map((b) => [b.campaigns, (b.selected_ids ?? []).map(nameOfId)])) + h5.out.slice(-1500));
}

// ── O. The overflow rule ─────────────────────────────────────────────────────

async function partO() {
  section("O. The overflow rule (scripts/lib/campaign-overflow.mjs) with move_held_new: new leads waiting at the cap for a full campaign wait for its 2");
  const J = OVERFLOW_TAG;
  const taken = await one(`SELECT count(*)::int AS n FROM client_tags WHERE tag = $1 AND (name IS NULL OR name NOT LIKE 'Made-up swq%')`, [J]);
  if (taken.n) { check(`${J} is free for this part`, false, "a client with this tag exists and is not this test's"); return; }
  await client(J);
  editState((st) => {
    st.installs[I1].campaigns["181"] = { name: `${J}: Google + Custom (Made-up)`, status: "active", members: [], pad: 22 };
    st.installs[I1].campaigns["182"] = { name: `${J}: Google + Custom 2 (Made-up)`, status: "draft", members: [], pad: 0 };
    st.installs[I1].campaigns["183"] = { name: `${J}: Outlook (Made-up)`, status: "active", members: [], pad: 1 };
  });
  // Two new leads held at the cap for the full campaign #181; the Bison mirror shows the second one in it already.
  await lead("NO1");
  await lead("NO2");
  await pool.query(`INSERT INTO bison_leads (instance_url, bison_id, email, campaigns) VALUES ($1, 99000182, $2, '[{"campaign_id": 181}]'::jsonb)`, [I1, emailOf("NO2")]);
  const hb = await batch(J, [camp(I1, 181)], { hoursAgo: 60, source: "promote" });
  for (const n of ["NO1", "NO2"]) await item(hb, n, hold(I1, 181));
  await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
  await setSetting("campaign_swap", { ...SWITCH_ON, leave_out: [] });
  const K181 = `${I1}#181`;
  const K182 = `${I1}#182`;
  await setSetting("campaign_overflow", { enabled: true, tags: [J] });
  const o1 = tool("O1", ["--swap", "--dry-run", `--tag=${J}`]);
  const r1 = planIdOf(o1.out) ? await rowsOf(planIdOf(o1.out)) : new Map();
  check("O1, the overflow rule on but move_held_new off: both new leads still wait for the full campaign (as today)",
    o1.status === 0 && r1.get(K181)?.waiting_new === 2 && !r1.has(K182), JSON.stringify([...r1].map(([k, r]) => [k, r.status, r.waiting_new, r.why])) + o1.out.slice(-800));
  await setSetting("campaign_overflow", { enabled: true, tags: [J], move_held_new: true });
  const o2 = tool("O2", ["--swap", "--dry-run", `--tag=${J}`]);
  const r2 = planIdOf(o2.out) ? await rowsOf(planIdOf(o2.out)) : new Map();
  check("O2, move_held_new on: the plan counts the first for the 2 (nothing to take out); the one in the full campaign by the mirror is named, not moved",
    o2.status === 0 && r2.get(K182)?.waiting_new === 1 && r2.get(K182)?.planned === 0 && !r2.has(K181) &&
      o2.out.includes(`${J}: 1 in #181 by the Bison mirror, so not moved to #182`),
    JSON.stringify([...r2].map(([k, r]) => [k, r.status, r.waiting_new, r.planned, r.why])) + o2.out.slice(-1200));
  const o3 = tool("O3", ["--swap", "--auto", `--tag=${J}`]);
  const sb = await swapBatches(J);
  check("O3, the daily run: the first new lead is queued into the 2; nothing is taken out of the full campaign",
    o3.status === 0 && sb.length === 1 && sb[0].campaigns[0]?.id === "182" && same((sb[0].selected_ids ?? []).map(nameOfId), ["NO1"]) &&
      deletes(logOf("O3")).length === 0, JSON.stringify(sb.map((b) => [b.campaigns, (b.selected_ids ?? []).map(nameOfId)])) + o3.out.slice(-1500));
  // The 2 in a status the rule does not know: it cannot decide, so the waiting lead is placed by its own campaign's rule
  // (#181), counted there once, and not also listed as waiting.
  editState((st) => { st.installs[I1].campaigns["182"].status = "sending"; });
  const o4 = tool("O4", ["--swap", "--dry-run", `--tag=${J}`]);
  const r4 = planIdOf(o4.out) ? await rowsOf(planIdOf(o4.out)) : new Map();
  editState((st) => { st.installs[I1].campaigns["182"].status = "draft"; });
  check("O4, the rule undecided (the 2's status not known): the lead the mirror shows in #181 waits for #181 by its own rule, and no 'could not decide' note counts it again",
    o4.status === 0 && r4.get(K181)?.waiting_new === 1 && !r4.has(K182) && !o4.out.includes("could not decide"),
    JSON.stringify([...r4].map(([k, r]) => [k, r.status, r.waiting_new, r.why])) + o4.out.slice(-1200));
  await setSetting("campaign_overflow", null);
}

// ── Run ──────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.campaign_cap_backlog') AS b, to_regclass('public.campaign_refill_runs') AS r,
                                to_regclass('public.bounce_recovery_repush') AS rp, to_regclass('public.rr_exclusions') AS rr,
                                EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'campaign_cap_trim_runs' AND column_name = 'kind') AS k,
                                EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_push_item_origin') AS o`);
  if (!reg?.b || !reg.r || !reg.rp || !reg.rr || !reg.k || !reg.o) {
    console.error("Refusing to run: migrations 144, 145, 146, 152, 155 and 160 must be in the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY ($1) AND (name IS NULL OR name NOT LIKE 'Made-up swq%')`, [TAGS]);
  const wv = await one(`SELECT count(*)::int AS n FROM leads WHERE state IN ('WV', 'West Virginia') AND email NOT LIKE 'swq-%'`);
  const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE status IN ('pending', 'scoring', 'gathering', 'processing') AND (client_tag IS NULL OR NOT (client_tag = ANY ($1)))`, [TAGS]);
  const lease = await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key IN ('campaign-cap-trim', $1) AND locked_until > now()`, [REFILL_LEASE_KEY]);
  if (clash.length || wv.n || open.n || lease.n) {
    console.error(`Refusing to run: ${clash.length ? "a test client tag exists and is not this test's; " : ""}${wv.n ? "other leads are in West Virginia; " : ""}` +
                  `${open.n ? "another push batch is open; " : ""}${lease.n ? "a trim or refill lease is held" : ""}`);
    process.exit(1);
  }
  // The B2C addresses: a freemail domain of the "other" bucket (espBucket reads the domain on B2C), and one of Gmail's.
  const freemail = (await all(`SELECT domain FROM freemail_domains ORDER BY domain`)).map((r) => String(r.domain));
  FREE = freemail.find((d) => espBucket(null, "b2c", `x@${d}`) === "other") ?? null;
  GMAIL_FREE = freemail.find((d) => espBucket(null, "b2c", `x@${d}`) === "gmail") ?? null;
  if (!FREE || !GMAIL_FREE) { console.error("Refusing to run: freemail_domains needs one of Gmail's domains and one of another provider's."); process.exit(1); }
  for (const k of SETTING_KEYS) settingsBefore.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
  rrStateBefore = await one(`SELECT * FROM rr_sync_state WHERE feed = 'exclusions' AND client_tag = ''`);
  let cleaned = false;
  try {
    await cleanup();
    partP();
    const seeded = await seed();
    await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
    await setSetting("campaign_swap", { ...SWITCH_ON, enabled: false });
    await setSetting("question_variables", { ...(settingsBefore.get("question_variables") ?? {}), enabled: true, tags: ["SWQA"] });
    await setSetting("replyrouter_lists", { enabled: true });
    await pool.query(`INSERT INTO rr_sync_state (feed, client_tag, complete_at, ok_at) VALUES ('exclusions', '', now(), now())
                      ON CONFLICT (feed, client_tag) DO UPDATE SET complete_at = coalesce(rr_sync_state.complete_at, now()), ok_at = now()`);
    await partD();
    await partG();
    await partK(seeded);
    await partS();
    await partU();
    await partT();
    await partE();
    await partH();
    await partO();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      for (const k of SETTING_KEYS) await setSetting(k, settingsBefore.get(k));
      if (rrStateBefore) {
        await pool.query(`UPDATE rr_sync_state SET complete_at = $1, ok_at = $2 WHERE feed = 'exclusions' AND client_tag = ''`,
          [rrStateBefore.complete_at, rrStateBefore.ok_at]);
      } else {
        await pool.query(`DELETE FROM rr_sync_state WHERE feed = 'exclusions' AND client_tag = ''`);
      }
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up swq%')::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE 'swq-%')::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = ANY ($1))::int AS batches,
                (SELECT count(*) FROM campaign_cap_trim_runs WHERE run_by LIKE 'swq-test-%')::int AS runs,
                (SELECT count(*) FROM campaign_cap_backlog WHERE client_tag = ANY ($1))::int AS backlog,
                (SELECT count(*) FROM bounce_recovery_repush WHERE client_tag = ANY ($1))::int AS repush,
                (SELECT count(*) FROM question_variables WHERE name LIKE 'swq hook %')::int AS vars,
                (SELECT count(*) FROM rr_exclusions WHERE email LIKE 'swq-%')::int AS rr,
                (SELECT count(*) FROM worker_locks WHERE key IN ('campaign-cap-trim', $2))::int AS locks`, [TAGS, REFILL_LEASE_KEY]);
      const now = new Map();
      for (const k of SETTING_KEYS) now.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
      const rrNow = await one(`SELECT complete_at, ok_at FROM rr_sync_state WHERE feed = 'exclusions' AND client_tag = ''`);
      cleaned = Object.values(left).every((n) => n === 0) && SETTING_KEYS.every((k) => same(now.get(k), settingsBefore.get(k))) &&
        (rrStateBefore ? String(rrNow?.complete_at) === String(rrStateBefore.complete_at) : rrNow === null);
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call", parentRefused === 0, String(parentRefused));
      check("the tool and the worker reached no address but the made-up Bison and ReplyRouter",
        !readLog().some((e) => e.status === "refused"), JSON.stringify(readLog().filter((e) => e.status === "refused").slice(0, 5)));
      check("everything this test made is removed and the switches are as they were", cleaned, JSON.stringify(left));
    } catch (e) {
      console.error("cleanup failed:", e?.message ?? e);
    }
    for (const f of [STATE_FILE, LOG_FILE]) rmSync(f, { force: true });
    await pool.end().catch(() => {});
  }
  console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(counts.failed === 0 && cleaned ? 0 : 1);
}

await main();
