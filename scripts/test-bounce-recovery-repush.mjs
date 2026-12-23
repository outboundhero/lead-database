#!/usr/bin/env node
// test-bounce-recovery-repush.mjs — the bounce-recovery put-back
// (scripts/bounce-recovery-repush.mjs, its rules in
// scripts/lib/bounce-recovery-repush.mjs, the bounce_recovery_repush
// migration), run end to end against a made-up Bison and a made-up ReplyRouter
// hard-reset feed, its batches pushed by the real push worker, its undo taken
// out by the real removal worker (--reason=bounce_repush).
//
// LOCAL DATABASE ONLY, with 150, 151 and 154 applied (it applies the
// bounce_recovery_repush migration, twice, and leaves it applied). Made-up
// clients RPQA to RPQK (named "Made-up rpq ..."), made-up installs
// (rpq-*.xxtest.example), made-up leads (rpq-<run>-<n>@rpq.xxtest.example, and
// rpq-<run>-<n>@ one freemail domain), all in North Dakota, which no other
// local lead may be in. Everything it writes is removed at the start and at the
// end, and the switches bounce_recovery, campaign_cap, question_variables and
// replyrouter_lists are put back as they were.
//
//   DATABASE_URL=<local database> node scripts/test-bounce-recovery-repush.mjs
//
// Run it under the shared local-database lock, with no other push batch open.
// The cap is 40 here.
//
// Nothing reaches a network. The put-back, the push worker and the removal
// worker run as child processes with fetch replaced by a made-up Bison (four
// installs, its state in a file: campaign lists, counts, contacts, attaches,
// removals) and a made-up ReplyRouter feed; every other address is refused and
// counted. The retry route runs in this process through a small TypeScript
// loader, inside a transaction that is rolled back. No real key is read.
//
//   A. the migration twice; the table, its two unique keys, the run kinds, the removal reason
//   P. the rules, one by one; the target and its batch's stamp by the per-provider routing
//      (TASK-5B Step 2): the design's re-push cases and DECISION 2's changeover states on B2B and
//      B2C, each contact also through the push worker's routing (campaignsForLead, routeLead)
//   D. the dry run (writes nothing), --check-live, --max, every refusal, the lease
//   M. a commit run: who is queued, skipped or waits, and why; the batches' shape; the log; --report
//   Q. the queue's transaction: a row that is no longer waiting rolls the client back; a target
//      without its routing covers is refused before anything is written
//   I. a second run queues nothing new; the same contact for the same client on a second install
//      is covered; a cancelled push goes back to waiting; repush_keep_free
//   E. end to end through the push worker, then the settle (placed after the read-back, refused,
//      left out, held at the cap, not added by Bison, 'out' since)
//   U. the undo: the wait, the inserted-row count and a clash, the removal worker's live reply
//      check, undone rows never queued again
//   C. the per-provider changeover end to end on B2B (the gateway drafts first, then the old SEGs
//      renamed Other SEGs), through the push worker: each batch's stamp, and a contact that waited
//      going to its own campaign once it exists
//   H. the refill's held leads leave a put-back's holds alone; what an undo counts as on its way
//   R. the Exports page's Retry leaves put-back batches alone
//   O. the overflow rule (scripts/lib/campaign-overflow.mjs): a full Google +
//      Custom campaign and its 2 as the two open candidates: the switch off
//      (waits), on (into the 2)
//   Z. nothing reached the network, everything removed
import pg from "pg";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { readSwitch } from "./lib/bounce-recovery.mjs";
import { undoRemovalVerdict } from "./lib/bison/fit-removal.mjs";
import { CAP_REASON } from "./lib/campaign-cap.mjs";
import { HELD_SQL } from "./lib/campaign-refill.mjs";
import {
  CANCELLABLE, OPEN_STATUSES, REMOVAL_REASON, REPUSH_LEASE_KEY, REPUSH_MAX, REPUSH_SOURCE, RUN_BATCHES_SQL, allocate, bucketOf, clientEntriesVerdict, clientOf, clip,
  copyVerdict, installRuleOf, isOpenMain, liveVerdict, ownerOf, queueClient, readBack, repushCampaign, repushPushOptions, repushSet, settleOutcome, targetFor, undoWait,
} from "./lib/bounce-recovery-repush.mjs";
import { STALE_SCRIPT_REASON, campaignsForLead, routeLead, staleScriptBatchReason } from "./lib/push-side.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const t = checker();
const { check, section } = t;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortObj = (v) => (Array.isArray(v) ? v.map(sortObj) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortObj(v[k])])) : v);
const sameJson = (a, b) => same(sortObj(a), sortObj(b));

const RUN = randomUUID().slice(0, 6);
const HOST = "rpq.xxtest.example";
const B2B = "rpq-b2b.xxtest.example";      // RPQA's saved B2B install
const B2C = "rpq-b2c.xxtest.example";      // RPQA's saved B2C install
const B2B2 = "rpq-b2b2.xxtest.example";    // another install, not saved for RPQA
const E2E = "rpq-e2e.xxtest.example";      // the end-to-end install (RPQG)
const RRH = "rpq-rr.xxtest.example";       // the made-up ReplyRouter
const RR_KEY = `rpq-made-up-feed-key-${RUN}`;
const KEYS = { [B2B]: `rpq-key-b2b-${RUN}`, [B2C]: `rpq-key-b2c-${RUN}`, [B2B2]: `rpq-key-b2b2-${RUN}`, [E2E]: `rpq-key-e2e-${RUN}` };
const LIMIT = 40;
const TAGS = ["RPQA", "RPQB", "RPQC", "RPQD", "RPQE", "RPQF", "RPQG", "RPQH", "RPQJ", "RPQK", "RPQL"];
const VAR_NAME = `rpq hook ${RUN}`;
const SETTING_KEYS = ["bounce_recovery", "campaign_cap", "question_variables", "replyrouter_lists", "campaign_overflow"];

let parentRefused = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};
void realFetch;

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison and ReplyRouter (child process preload) ────────────────
// State in RPQ_STATE (read at start, written after every change), every request
// appended to RPQ_LOG with the step RPQ_STEP. One String.raw text: no backticks
// or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const STATE = process.env.RPQ_STATE;
const LOG = process.env.RPQ_LOG;
const STEP = process.env.RPQ_STEP || "";
const state = JSON.parse(readFileSync(STATE, "utf8"));
const save = () => writeFileSync(STATE, JSON.stringify(state));
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const camp = (id, c) => ({ id: Number(id), name: c.name, status: c.status, total_leads: c.total });
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const auth = headers.Authorization || headers.authorization || null;
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, query: u.search, body: body };
  const reply = (status, b) => { entry.status = status; appendFileSync(LOG, JSON.stringify(entry) + "\n"); return out(status, b); };
  if (u.hostname === state.rr.host) {
    if (auth !== "Bearer " + state.rr.key) return reply(401, { error: "Unauthorized" });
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
    const list = Object.keys(inst.campaigns).map(Number).sort((a, b) => a - b).map((id) => camp(id, inst.campaigns[String(id)]));
    const page = Number(u.searchParams.get("page") || 1);
    return reply(200, { data: list.slice((page - 1) * 15, page * 15), meta: { current_page: page, last_page: Math.max(1, Math.ceil(list.length / 15)), total: list.length } });
  }
  if (parts.length === 3 && parts[1] === "campaigns" && method === "GET") {
    const c = inst.campaigns[parts[2]];
    return c ? reply(200, { data: camp(parts[2], c) }) : reply(404, { message: "not found" });
  }
  if (parts.length === 5 && parts[1] === "campaigns" && parts[3] === "leads" && parts[4] === "attach-leads" && method === "POST") {
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    const ids = ((body && body.lead_ids) || []).map(String);
    if (ids.some((id) => (inst.refuse || []).includes(id))) {
      return reply(422, { message: "No leads were added because they are either in other sequences, have previously bounced, or unsubscribed" });
    }
    for (const k of ids) {
      if ((inst.silent || []).includes(k)) continue;
      if (c.members.includes(k)) continue;
      c.members.push(k);
      c.total++;
      const l = inst.leads[k];
      if (l) l.lead_campaign_data.push({ campaign_id: Number(parts[2]), status: "in_sequence", status_reason: null, emails_sent: 0, replies: 0, opens: 0, interested: false });
    }
    save();
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts.length === 4 && parts[1] === "campaigns" && parts[3] === "leads" && method === "DELETE") {
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    const ids = ((body && body.lead_ids) || []).map(String);
    const bad = ids.map((k, i) => (c.members.includes(k) ? -1 : i)).filter((i) => i >= 0);
    if (bad.length) return reply(422, { message: bad.map((i) => "The selected lead_ids." + i + " is invalid.").join(" ") });
    for (const k of ids) {
      c.members = c.members.filter((m) => m !== k);
      c.total--;
      const l = inst.leads[k];
      if (l) l.lead_campaign_data = l.lead_campaign_data.filter((e) => String(e.campaign_id) !== parts[2]);
    }
    save();
    return reply(200, { data: { success: true } });
  }
  if (parts.length === 2 && parts[1] === "leads" && method === "POST") {
    const id = inst.next++;
    const lead = { id: id, email: body.email, status: "unverified", lead_campaign_data: [], overall_stats: { replies: 0 } };
    inst.leads[String(id)] = lead;
    inst.byEmail[lower(body.email)] = String(id);
    save();
    return reply(200, { data: { id: id } });
  }
  if (parts.length === 3 && parts[1] === "leads" && method === "GET") {
    const key = decodeURIComponent(parts[2]);
    const id = /^[0-9]+$/.test(key) ? key : inst.byEmail[lower(key)];
    const lead = id ? inst.leads[id] : null;
    return lead ? reply(200, { data: lead }) : reply(404, { data: { success: false, message: "Lead not found" } });
  }
  return reply(404, { message: "not found" });
};
`;
const STATE_FILE = join(tmpdir(), `rpq-bison-state-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `rpq-bison-log-${RUN}.jsonl`);
const REPUSH = fileURLToPath(new URL("./bounce-recovery-repush.mjs", import.meta.url));
const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const REMOVER = fileURLToPath(new URL("./bison-campaign-removal-worker.mjs", import.meta.url));
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const logOf = (step) => readLog().filter((e) => e.step === step);
const readState = () => JSON.parse(readFileSync(STATE_FILE, "utf8"));
const editState = (fn) => { const s = readState(); fn(s); writeFileSync(STATE_FILE, JSON.stringify(s)); };
const preload = `data:text/javascript,${encodeURIComponent(PRELOAD)}`;
const baseEnv = (step, extra = {}) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS),
  RPQ_STATE: STATE_FILE, RPQ_LOG: LOG_FILE, RPQ_STEP: step, ...extra,
});
const lastJson = (out) => {
  const i = out.lastIndexOf("\n{\n");
  if (i < 0) return null;
  try { return JSON.parse(out.slice(i + 1)); } catch { return null; }
};
/** The put-back as a child process. */
function repush(step, args = [], { feed = true, keys = true } = {}) {
  const r = spawnSync(process.execPath, ["--import", preload, REPUSH, ...args], {
    env: baseEnv(step, { REPLYROUTER_URL: feed ? `https://${RRH}` : "", HARD_RESET_FEED_KEY: feed ? RR_KEY : "", ...(keys ? {} : { EMAILBISON_KEYS: "" }) }),
    encoding: "utf8", timeout: 180_000,
  });
  const out = r.stdout ?? "";
  return { status: r.status, out, err: r.stderr ?? "", all: `${out}${r.stderr ?? ""}`, json: lastJson(out) };
}
/** The push worker as a child process, on the end-to-end install only. */
function worker(step) {
  const r = spawnSync(process.execPath, ["--import", preload, WORKER], {
    env: baseEnv(step, {
      PUSH_WORKER_ONCE: "1", PUSH_INSTANCE: E2E, PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      REPLYROUTER_URL: "", HARD_RESET_FEED_KEY: "",
    }),
    encoding: "utf8", timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
/** The removal worker as a child process. */
function remover(step, args) {
  const r = spawnSync(process.execPath, ["--import", preload, REMOVER, ...args, "--pace=0", "--watchdog=0"], {
    env: baseEnv(step), encoding: "utf8", timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

let FREE = null;
let RESET_RUN = null;   // a finished bison_reset run
let OPEN_RUN = null;    // a bison_reset run still running (its contacts are never taken)
let LATE_RUN = null;    // a bison_reset run that finishes in part I
let UNDO_RUN = null;    // a bison_undo run (for an undone reset)
let firstRun = null;  // the highest run id before the test (0 when there was none)
const leadId = (n) => `${RUN}00-0000-4000-8000-${String(n).padStart(12, "0")}`;
const emailOf = (n, free = false) => `rpq-${RUN}-${n}@${free ? FREE : HOST}`;
const bidOf = (n, inst = B2B) => ({ [B2B]: 50_000, [B2C]: 60_000, [B2B2]: 70_000, [E2E]: 80_000 }[inst] + n);
const minAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

async function client(tag, { status = "Active", b2b = B2B, b2c = B2C } = {}) {
  await pool.query(
    `INSERT INTO client_tags (tag, group_no, b2b_instance, b2c_instance, status, client_type, name, on_groups_tab, churn_cell_state, groups_tab_read_at)
     VALUES ($1, 2, $2, $3, $4, 'Cleaning', $5, true, 'empty', now())`, [tag, b2b, b2c, status, `Made-up rpq ${tag.toLowerCase()}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, require_location) VALUES ($1, ARRAY['US'], $2::jsonb, true)`,
    [tag, JSON.stringify([{ country: "US", state: "ND" }])]);
}
async function lead(n, { free = false, esp = "Google", bounced = false, suppressed = false, replies = 0 } = {}) {
  await pool.query(
    `INSERT INTO leads (id, email, first_name, last_name, title, company, city, state, state_code, country_code, location_status, email_type,
                        validation_status, esp, is_bounced, is_suppressed, replies)
     VALUES ($1, $2, 'Madeup', 'Rpq', 'Owner', 'Rpq Co ' || $3, 'Fargo', 'ND', 'ND', 'US', 'resolved', 'personal', 'valid', $4, $5, $6, $7)`,
    [leadId(n), emailOf(n, free), String(n), esp, bounced, suppressed, replies]);
}
const entry = (cid, status = "bounced", extra = {}) => ({ campaign_id: cid, status, status_reason: null, emails_sent: 1, replies: 0, opens: 0, interested: false, ...extra });
/** A reset contact: its bounce, its reset row and (unless noBison) the contact in the made-up Bison. */
async function reset(n, {
  inst = B2B, x = 101, free = false, run = RESET_RUN, changedMin = 2000 - n, bouncedAfter = false, undone = false,
  bison = {}, noBison = false,
} = {}) {
  const email = emailOf(n, free);
  const bid = bidOf(n, inst);
  const changed = minAgo(changedMin);
  await pool.query(
    `INSERT INTO bounce_recovery (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, verdict, evidence, campaign_id, bison_status, address_class)
     VALUES ($1, $2, $3, $4, $5, 'sender', 'test', $6, 'bounced', 'recheck')`,
    [inst, email, bid, 1000 + n, bouncedAfter ? minAgo(1) : minAgo(changedMin + 1440), x]);
  const { rows: [b] } = await pool.query(
    `INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome, status_before, status_after, changed_at, undone_at, undo_run_id)
     VALUES ($1, $2, $3, $4, 'reset', 'bounced', 'unverified', $5, $6, $7) RETURNING id`,
    [run, inst, bid, email, changed, undone ? new Date().toISOString() : null, undone ? UNDO_RUN : null]);
  if (!noBison) {
    editState((s) => {
      const i = s.installs[inst];
      i.leads[String(bid)] = {
        id: bid, email: bison.email ?? email, status: bison.status ?? "unverified",
        lead_campaign_data: bison.entries ?? [entry(x)], overall_stats: bison.overall ?? { replies: 0, emails_sent: 1 },
      };
      i.byEmail[email] = String(bid);
    });
  }
  return b.id;
}
const camp = (inst, id, name, status = "active", total = 5) => (s) => { s.installs[inst].campaigns[String(id)] = { name, status, total, members: [] }; };
const rowOf = (n, inst = B2B, free = false) => one(`SELECT * FROM bounce_recovery_repush WHERE instance_url = $1 AND email = $2`, [inst, emailOf(n, free)]);
const repushBatches = () => all(`SELECT * FROM push_batches WHERE client_tag = ANY ($1) AND push_options->>'source' = $2 ORDER BY created_at, id`, [TAGS, REPUSH_SOURCE]);
const nOf = (id) => Number(String(id).slice(-12));
const nsOf = (b) => (b?.selected_ids ?? []).map(nOf).sort((a, b2) => a - b2);
let settingsBefore = new Map();
async function setSetting(key, value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [key]);
  else {
    await pool.query(`INSERT INTO enrich_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
}
const SWITCH = (extra = {}) => ({ ...(settingsBefore.get("bounce_recovery") ?? {}), enabled: true, repush: true, repush_keep_free: 1, ...extra });

async function cleanup() {
  const batches = (await all(`SELECT id FROM push_batches WHERE client_tag = ANY ($1)`, [TAGS])).map((r) => r.id);
  if (batches.length) {
    await pool.query(`DELETE FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE ANY ($1::text[])`,
      [batches.map((id) => `Queued Bison push batch ${id}%`)]);
  }
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = ANY ($1))`, [TAGS]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY ($1)`, [TAGS]);
  await pool.query(`DELETE FROM bounce_recovery_repush WHERE instance_url LIKE 'rpq-%.xxtest.example'`);
  await pool.query(`DELETE FROM bounce_recovery_bison WHERE instance_url LIKE 'rpq-%.xxtest.example'`);
  if (firstRun !== null) {
    await pool.query(`DELETE FROM bounce_recovery_repush WHERE run_id > $1 OR undo_run_id > $1`, [firstRun]);
    await pool.query(`DELETE FROM bounce_recovery_bison WHERE run_id > $1 OR undo_run_id > $1`, [firstRun]);
    await pool.query(`DELETE FROM bounce_recovery_changes WHERE run_id > $1`, [firstRun]);
    await pool.query(`DELETE FROM bounce_recovery_runs WHERE id > $1 AND undo_of IS NOT NULL`, [firstRun]);
    await pool.query(`DELETE FROM bounce_recovery_runs WHERE id > $1`, [firstRun]);
  }
  await pool.query(`DELETE FROM bounce_recovery WHERE instance_url LIKE 'rpq-%.xxtest.example'`);
  await pool.query(`DELETE FROM bison_campaign_removals WHERE instance_url LIKE 'rpq-%.xxtest.example'`);
  await pool.query(`DELETE FROM bison_leads WHERE instance_url LIKE 'rpq-%.xxtest.example'`);
  await pool.query(`DELETE FROM rr_exclusions WHERE email LIKE 'rpq-%'`);
  await pool.query(`DELETE FROM suppressed_emails WHERE email LIKE 'rpq-%'`);
  await pool.query(`DELETE FROM lead_question_values WHERE variable_id IN (SELECT id FROM question_variables WHERE name LIKE 'rpq hook %')`);
  await pool.query(`DELETE FROM client_question_settings WHERE client_tag = ANY ($1)`, [TAGS]);
  await pool.query(`DELETE FROM question_variables WHERE name LIKE 'rpq hook %'`);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = ANY ($1)`, [TAGS]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up rpq%'`, [TAGS]);
  await pool.query(`DELETE FROM leads WHERE email LIKE 'rpq-%' AND (email LIKE $1 OR email LIKE $2)`, [`%@${HOST}`, `%@${FREE ?? HOST}`]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [REPUSH_LEASE_KEY]);
}

// ── A. The migration ─────────────────────────────────────────────────────────

async function partA() {
  section("A. The migration");
  const dir = fileURLToPath(new URL("../supabase/migrations/", import.meta.url));
  const files = readdirSync(dir).filter((f) => /^\d+_bounce_recovery_repush\.sql$/.test(f));
  check("one bounce_recovery_repush migration file", files.length === 1, JSON.stringify(files));
  const sql = readFileSync(join(dir, files[0]), "utf8");
  await pool.query(sql);
  await pool.query(sql);
  const [tbl] = await all(`SELECT c.relrowsecurity AS rls, has_table_privilege('anon', c.oid, 'SELECT') AS anon,
                                  has_table_privilege('authenticated', c.oid, 'SELECT') AS auth,
                                  has_sequence_privilege('anon', 'public.bounce_recovery_repush_id_seq', 'USAGE') AS seq
                             FROM pg_class c WHERE c.oid = 'public.bounce_recovery_repush'::regclass`);
  check("it applies twice; the table is server-only (RLS on, nothing granted, the sequence too)",
    tbl?.rls === true && tbl.anon === false && tbl.auth === false && tbl.seq === false, JSON.stringify(tbl));
  const defs = Object.fromEntries((await all(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint
      WHERE conrelid IN ('public.bounce_recovery_runs'::regclass, 'public.bison_campaign_removals'::regclass, 'public.bounce_recovery_repush'::regclass)`))
    .map((r) => [r.conname, r.d]));
  check("the run kinds keep the five and add repush and repush_undo; an undo of any kind names its run",
    ["recheck", "apply", "undo", "bison_reset", "bison_undo", "repush", "repush_undo"].every((k) => defs.bounce_recovery_runs_kind_check?.includes(`'${k}'`)) &&
      ["undo", "bison_undo", "repush_undo"].every((k) => defs.bounce_recovery_runs_undo?.includes(`'${k}'`)), JSON.stringify(defs));
  check("the removal queue takes reason bounce_repush (still NOT VALID, the old reasons kept)",
    /'misroute'/.test(defs.bison_campaign_removals_reason_check) && /'fit'/.test(defs.bison_campaign_removals_reason_check) &&
      /'bounce_repush'/.test(defs.bison_campaign_removals_reason_check) && /NOT VALID/.test(defs.bison_campaign_removals_reason_check));
  check("status, why (300), the undone pair and one row per (install, address) are checked",
    /'waiting'.*'queued'.*'placed'.*'dropped'.*'skipped'/.test(defs.bounce_recovery_repush_status_check ?? "") && /300/.test(defs.bounce_recovery_repush_why_check ?? "") &&
      /undone_at IS NULL\) = \(undo_run_id IS NULL/.test(defs.bounce_recovery_repush_undone ?? "") && /UNIQUE \(instance_url, email\)/.test(defs.bounce_recovery_repush_contact ?? ""));
  let refused = null;
  try { await pool.query(`INSERT INTO bounce_recovery_runs (kind) VALUES ('repush_undo')`); } catch (e) { refused = e.code; }
  check("... a repush_undo run with no run to undo is refused", refused === "23514", String(refused));
  // The (client, lead) key: a second live row is refused, a skipped one is not.
  const run = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('repush', 'done') RETURNING id`)).id;
  const rb = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('bison_reset', 'done') RETURNING id`)).id;
  const r1 = (await one(`INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome) VALUES ($1, $2, 1, 'rpq-key-1@x.example', 'reset') RETURNING id`, [rb, B2B])).id;
  const r2 = (await one(`INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome) VALUES ($1, $2, 1, 'rpq-key-1@x.example', 'reset') RETURNING id`, [rb, B2C])).id;
  const r3 = (await one(`INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome) VALUES ($1, $2, 1, 'rpq-key-1@x.example', 'reset') RETURNING id`, [rb, B2B2])).id;
  const lid = randomUUID();
  const ins = (rid, inst, status) => pool.query(`INSERT INTO bounce_recovery_repush (reset_id, instance_url, email, lead_id, client_tag, status, run_id)
                                                   VALUES ($1, $2, 'rpq-key-1@x.example', $3, 'RPQA', $4, $5)`, [rid, inst, lid, status, run]);
  await ins(r1, B2B, "waiting");
  let dup = null;
  try { await ins(r2, B2C, "waiting"); } catch (e) { dup = e.code; }
  let skippedOk = true;
  try { await ins(r3, B2B2, "skipped"); } catch { skippedOk = false; }
  let sameContact = null;
  try { await pool.query(`INSERT INTO bounce_recovery_repush (reset_id, instance_url, email, status, run_id) VALUES ($1, $2, 'rpq-key-1@x.example', 'skipped', $3)`, [r1, B2B, run]); }
  catch (e) { sameContact = e.code; }
  let queuedBare = null;
  try { await pool.query(`INSERT INTO bounce_recovery_repush (reset_id, instance_url, email, status, run_id) VALUES ($1, 'rpq-x.xxtest.example', 'rpq-key-2@x.example', 'queued', $2)`, [r1, run]); }
  catch (e) { queuedBare = e.code; }
  check("one live row per (client, lead): a second one on another install is refused (23505); a skipped one does not hold the place",
    dup === "23505" && skippedOk, `${dup} ${skippedOk}`);
  check("one row per (install, address) (23505); a queued row must name its batch, target, client and lead (23514)",
    sameContact === "23505" && queuedBare === "23514", `${sameContact} ${queuedBare}`);
  await pool.query(`DELETE FROM bounce_recovery_repush WHERE run_id = $1`, [run]);
  await pool.query(`DELETE FROM bounce_recovery_bison WHERE run_id = $1`, [rb]);
  await pool.query(`DELETE FROM bounce_recovery_runs WHERE id = ANY ($1::bigint[])`, [[run, rb]]);
}

// ── P. The rules ─────────────────────────────────────────────────────────────

/** Freemail domains for the push worker's side split in the pure checks below (the database's own list is not read there). */
const PURE_FREEMAIL = new Set(["gmail.com", "googlemail.com", "yahoo.com", "aol.com", "hotmail.com", "hotmail.co.uk", "outlook.com"]);

/**
 * One contact through the re-push and then through the push worker's routing, without a database:
 * its bucket on the install's side (bucketOf), its target (targetFor), the batch's one campaign
 * (repushCampaign) and, as the worker reads that batch (campaignsForLead, then routeLead), the
 * campaigns it attaches the contact to. The client "tag" has b.example saved as B2B and c.example as B2C.
 */
function viaRepush({ campaigns, install, side, tag, bounced, esp = null, email }) {
  const bucket = bucketOf({ esp, email }, side);
  const t = targetFor({ install, tag, bounced, bucket, side, campaigns });
  if (!t.campaign) return { bucket, to: null, key: t.key, why: t.why };
  const batch = [repushCampaign(t.campaign, { side, bucket: t.role, covers: t.covers })];
  const w = workerOf(batch, tag, esp, email);
  return { bucket, to: t.campaign.id, role: t.role, covers: t.covers, batch, pushed: w.to, mode: w.mode };
}

/** The campaign ids the push worker attaches one lead of this batch to (campaignsForLead, then routeLead), and how it read the batch. */
function workerOf(batch, tag, esp, email) {
  const instanceSide = new Map([[`${tag}|b.example`, "b2b"], [`${tag}|c.example`, "b2c"]]);
  const pick = campaignsForLead({ campaigns: batch, email, clientTag: tag, freemailDomains: PURE_FREEMAIL, instanceSide });
  if (pick.refuse !== undefined) return { to: [], mode: "refused" };
  const r = routeLead({ campaigns: batch, sideTargets: pick.targets, esp, email, clientTag: tag, instanceSide, addressSide: pick.side, installSideOf: () => null });
  return { to: r.targets.map((c) => Number(c.id)), mode: r.mode };
}

async function partP() {
  section("P. The rules (scripts/lib/bounce-recovery-repush.mjs)");
  const sw = await readSwitch({ query: async () => ({ rows: [{ value: { enabled: true, repush: "true", repush_keep_free: -1 } }] }) });
  const sw2 = await readSwitch({ query: async () => ({ rows: [{ value: { repush: true, repush_keep_free: 250 } }] }) });
  const sw3 = await readSwitch({ query: async () => ({ rows: [] }) });
  check("readSwitch: repush only when exactly true; repush_keep_free a whole number of at least 0, default 0",
    sw.repush === false && sw.repushKeepFree === 0 && sw2.repush === true && sw2.repushKeepFree === 250 && sw3.repush === false && sw3.repushKeepFree === 0 &&
      (await readSwitch({ query: async () => ({ rows: [{ value: { repush_keep_free: 2.5 } }] }) })).repushKeepFree === 0);

  const cs = [
    { id: 1, name: "ABC: Google + Custom (Old)", status: "active", instance_url: "b.example" },
    { id: 2, name: "ABC: Google + Custom (New)", status: "draft", instance_url: "b.example" },
    { id: 3, name: "ABC: Outlook (Spring)", status: "paused", instance_url: "b.example" },
    { id: 4, name: "ABC: Outlook (June)", status: "active", instance_url: "b.example" },
    { id: 5, name: "ABC: SEGs A", status: "active", instance_url: "b.example" },
    { id: 6, name: "ABC: SEGs B", status: "launching", instance_url: "b.example" },
    { id: 7, name: "ABC: Golf Tournament Ask", status: "active", instance_url: "b.example" },
    { id: 8, name: "ABC: Gmail + Others (Nurture)", status: "active", instance_url: "b.example" },
    { id: 9, name: "ABC: Google + Custom", status: "active", instance_url: "c.example" },
    { id: 10, name: "XYZ: Google + Custom", status: "active", instance_url: "b.example" },
    { id: 11, name: "ABC: SEGs C", status: "archived", instance_url: "b.example" },
  ];
  const tf = (bounced, bucket, list = cs) => targetFor({ install: "b.example", tag: "ABC", bounced, bucket, side: "b2b", campaigns: list });
  const GATEWAYS = ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"];
  // The design's "Re-push target" cases (TASK-5B Step 2, §5), one by one.
  check("targetFor: tf(1, outlook) gives #4: the paused #3 and the active #4 both take Outlook, and only #4 is open",
    tf(1, "outlook").campaign?.id === 4);
  check("... a gateway contact bounced in the archived #11 gives #5: the old SEGs #5 (active) and #6 (launching) take every gateway, only #5 is open",
    GATEWAYS.every((b) => tf(11, b).campaign?.id === 5));
  check("... tf(4, outlook) waits: its one other Outlook campaign, #3, is paused (named in the reason)",
    tf(4, "outlook").campaign === undefined && tf(4, "outlook").key === "no other open campaign of its kind" &&
      /no other open ABC campaign of its kind \(Outlook\) on this install \(#3 paused\)/.test(tf(4, "outlook").why), tf(4, "outlook").why);
  check("... tf(99, google_custom) waits: two campaigns could take it (#1, #2)",
    tf(99, "google_custom").campaign === undefined && tf(99, "google_custom").key === "two campaigns could take it" &&
      /two campaigns could take it \(#1, #2\)/.test(tf(99, "google_custom").why));
  const no2 = tf(1, "google_custom", cs.filter((c) => c.id !== 2));
  check("... without #2, tf(1, google_custom) has no target: the bespoke #7 ('Golf Tournament Ask') never qualifies",
    no2.campaign === undefined && /no other open ABC campaign of its kind \(Google \+ Custom\) on this install$/.test(no2.why ?? ""), no2.why);
  check("... never the campaign it bounced in; only Active or Draft count (a paused or launching one never; isLiveMain alone would let them through)",
    tf(1, "google_custom").campaign?.id === 2 && tf(2, "google_custom").campaign?.id === 1 && /no other open ABC campaign of its kind \(Mimecast\) on this install \(#6 launching\)/.test(tf(5, "mimecast").why ?? "") &&
      isOpenMain(cs[2], "ABC") === false && OPEN_STATUSES.has("active") && OPEN_STATUSES.has("draft") && OPEN_STATUSES.size === 2);
  check("... S is the client's live main campaigns on the install whose name names a bucket: never Nurture, another install or client, archived, or bespoke",
    same(repushSet({ install: "b.example", tag: "ABC", side: "b2b", campaigns: cs }).map((c) => c.id), [1, 2, 3, 4, 5, 6]) &&
      targetFor({ install: "c.example", tag: "ABC", bounced: 1, bucket: "gmail", side: "b2c", campaigns: cs }).campaign?.id === 9);
  check("... with the target, its batch's stamp: its role and its covers over S (the old SEGs #5 the five gateways, Outlook #4 and Google + Custom #2 their own)",
    tf(11, "proofpoint").role === "seg" && same(tf(11, "proofpoint").covers, GATEWAYS) && tf(1, "outlook").role === "outlook" && same(tf(1, "outlook").covers, ["outlook"]) &&
      tf(1, "google_custom").role === "google_custom" && same(tf(1, "google_custom").covers, ["google_custom"]));
  check("... a bucket that is not a lead bucket of the side (an old catch-all's id) has no campaign: it waits",
    tf(1, "seg").campaign === undefined && tf(1, "default").campaign === undefined &&
      targetFor({ install: "b.example", tag: "ABC", bounced: 1, bucket: "gmail", side: "b2b", campaigns: cs }).campaign === undefined);
  check("bucketOf: on a B2B install from the ESP (Microsoft first, the four named gateways, every other gateway, else Google + Custom)",
    same(["Microsoft / Outlook", "Proofpoint", "Mimecast", "Barracuda", "Cisco IronPort", "Sophos", "Google", "Custom", null]
      .map((esp) => bucketOf({ esp, email: "a@gmail.com" }, "b2b")),
    ["outlook", "proofpoint", "mimecast", "barracuda", "cisco", "other_segs", "google_custom", "google_custom", "google_custom"]));
  check("... on a B2C install from the address, whatever the ESP (gmail and googlemail Gmail, the Outlook family Outlook, the rest Other); null is fine",
    same(["a@gmail.com", " A@GoogleMail.com ", "a@hotmail.co.uk", "a@outlook.com", "a@yahoo.com", "a@aol.com", null]
      .map((email) => bucketOf({ esp: "Proofpoint", email }, "b2c")), ["gmail", "gmail", "outlook", "outlook", "other", "other", "other"]) &&
      bucketOf(null, "b2b") === "google_custom" && bucketOf(undefined, "b2c") === "other");

  // DECISION 2's changeover (Reply Router's written plan), contact by contact: the target, its batch's stamp, and the
  // campaign the push worker then attaches the contact to. B2B: the four gateway drafts first, then "SEGs" is renamed
  // "Other SEGs". B2C: "SEGs" is renamed "Other (Legacy)" first, then "Google + Custom" is renamed "Gmail".
  const q = (id, name, status = "active", install = "b.example") => ({ id, name: `QQQ: ${name} (Cleaning Client)`, status, instance_url: install });
  const withStatus = (list, id, status) => list.map((c) => (c.id === id ? { ...c, status } : c));
  const b2bBefore = [q(21, "Google + Custom"), q(22, "Outlook"), q(23, "SEGs")];
  const b2bProofpoint = [...b2bBefore, q(24, "Proofpoint", "draft")];
  const b2bFour = [...b2bProofpoint, q(25, "Mimecast", "draft"), q(26, "Barracuda", "draft"), q(27, "Cisco", "draft")];
  const b2bAfter = b2bFour.map((c) => (c.id === 23 ? q(23, "Other SEGs") : c));
  const b2b = (campaigns, bounced, esp) => viaRepush({ campaigns, install: "b.example", side: "b2b", tag: "QQQ", bounced, esp, email: "a@qqq-co.example" });
  const pp = b2b(b2bProofpoint, 23, "Proofpoint");
  check("changeover, B2B old SEGs + a Proofpoint draft: a Proofpoint contact bounced in the old SEGs goes to the draft (stamp proofpoint, covers proofpoint), and the worker attaches it there",
    pp.to === 24 && pp.role === "proofpoint" && same(pp.covers, ["proofpoint"]) && same(pp.pushed, [24]) && pp.mode === "v2", JSON.stringify(pp));
  const mcSeg = b2b(b2bProofpoint, 23, "Mimecast");
  const mcGc = b2b(b2bProofpoint, 21, "Mimecast");
  check("... a Mimecast contact bounced in the old SEGs waits (nothing else takes Mimecast); bounced in Google + Custom it goes to the old SEGs, whose stamp leaves Proofpoint out",
    mcSeg.to === null && /no other open QQQ campaign of its kind \(Mimecast\) on this install$/.test(mcSeg.why ?? "") &&
      mcGc.to === 23 && mcGc.role === "seg" && same(mcGc.covers, ["mimecast", "barracuda", "cisco", "other_segs"]) && same(mcGc.pushed, [23]) &&
      same(workerOf(mcGc.batch, "QQQ", "Proofpoint", "a@qqq-co.example").to, []), JSON.stringify([mcSeg, mcGc]));
  const ppX = b2b(b2bProofpoint, 24, "Proofpoint");
  check("... a Proofpoint contact that bounced in the Proofpoint draft itself waits: that is its own campaign, so it never falls through to the open old SEGs",
    ppX.to === null && /no other open QQQ campaign of its kind \(Proofpoint\) on this install$/.test(ppX.why ?? ""), JSON.stringify(ppX));
  const held = b2b(withStatus(b2bProofpoint, 24, "paused"), 21, "Proofpoint");
  check("... the SEG hold: with the Proofpoint campaign paused, a Proofpoint contact waits (#24 paused), never the open old SEGs",
    held.to === null && held.key === "no other open campaign of its kind" && /\(Proofpoint\) on this install \(#24 paused\)/.test(held.why ?? ""), JSON.stringify(held));
  const four = [["Proofpoint", 24], ["Mimecast", 25], ["Barracuda", 26], ["Cisco IronPort", 27]].map(([esp, id]) => [b2b(b2bFour, 23, esp), id]);
  const sophosGc = b2b(b2bFour, 21, "Sophos");
  check("... all four drafts: a gateway contact bounced in the old SEGs goes to its own draft; a Sophos one waits there; from Google + Custom the old SEGs takes Sophos only",
    four.every(([r, id]) => r.to === id && same(r.covers, [r.role]) && same(r.pushed, [id])) && b2b(b2bFour, 23, "Sophos").to === null &&
      sophosGc.to === 23 && sophosGc.role === "seg" && same(sophosGc.covers, ["other_segs"]) && same(sophosGc.pushed, [23]) &&
      same(workerOf(sophosGc.batch, "QQQ", "Mimecast", "a@qqq-co.example").to, []), JSON.stringify(four.map(([r]) => r.to)));
  const ppAfter = b2b(b2bAfter, 23, "Proofpoint");
  const sophosAfter = b2b(b2bAfter, 21, "Sophos");
  check("changeover, B2B Other SEGs + the four: a gateway contact bounced in Other SEGs (the old SEGs renamed) goes to its own campaign; a Sophos one waits there; from Google + Custom it goes to Other SEGs (stamp other_segs)",
    ppAfter.to === 24 && same(ppAfter.pushed, [24]) && b2b(b2bAfter, 23, "Barracuda").to === 26 && b2b(b2bAfter, 23, "Sophos").to === null &&
      sophosAfter.to === 23 && sophosAfter.role === "other_segs" && same(sophosAfter.covers, ["other_segs"]) && same(sophosAfter.pushed, [23]),
    JSON.stringify([ppAfter, sophosAfter]));
  const gap = b2b([q(21, "Google + Custom"), q(22, "Outlook"), q(23, "Other SEGs")], 21, "Proofpoint");
  check("... the other order's gap (the old SEGs renamed Other SEGs before any gateway campaign exists): a Proofpoint contact waits, never Other SEGs",
    gap.to === null && /\(Proofpoint\) on this install$/.test(gap.why ?? ""), JSON.stringify(gap));

  const b2cBefore = [q(31, "Google + Custom", "active", "c.example"), q(32, "Outlook", "active", "c.example"), q(33, "SEGs", "active", "c.example")];
  const b2cMiddle = b2cBefore.map((c) => (c.id === 33 ? q(33, "Other (Legacy)", "active", "c.example") : c));
  const b2cAfter = b2cMiddle.map((c) => (c.id === 31 ? q(31, "Gmail", "active", "c.example") : c));
  const b2c = (campaigns, bounced, email) => viaRepush({ campaigns, install: "c.example", side: "b2c", tag: "QQQ", bounced, esp: "Proofpoint", email });
  const yBefore = b2c(b2cBefore, 32, "a@yahoo.com");
  check("changeover, B2C before (Google + Custom, Outlook, SEGs): the SEGs takes no B2C lead; a yahoo contact bounced in Outlook goes to Google + Custom (the old catch-all: gmail and other)",
    yBefore.to === 31 && yBefore.role === "default" && same(yBefore.covers, ["gmail", "other"]) && same(yBefore.pushed, [31]) &&
      b2c(b2cBefore, 31, "a@yahoo.com").to === null && b2c(b2cBefore, 31, "a@hotmail.co.uk").to === 32, JSON.stringify(yBefore));
  const yMid = b2c(b2cMiddle, 31, "a@yahoo.com");
  const gMid = b2c(b2cMiddle, 33, "a@gmail.com");
  check("changeover, B2C Google + Custom + Outlook + Other (Legacy): a yahoo contact bounced in Google + Custom goes to Other (Legacy); a gmail one waits; from Other (Legacy) a gmail one goes to Google + Custom, which now takes gmail only",
    yMid.to === 33 && yMid.role === "other" && same(yMid.covers, ["other"]) && same(yMid.pushed, [33]) && b2c(b2cMiddle, 31, "a@gmail.com").to === null &&
      gMid.to === 31 && gMid.role === "default" && same(gMid.covers, ["gmail"]) && same(gMid.pushed, [31]) &&
      same(workerOf(gMid.batch, "QQQ", null, "a@yahoo.com").to, []), JSON.stringify([yMid, gMid]));
  const yX = b2c(b2cMiddle, 33, "a@yahoo.com");
  check("... a yahoo contact that bounced in Other (Legacy) itself waits: never the open old catch-all Google + Custom",
    yX.to === null && /no other open QQQ campaign of its kind \(Other \(Legacy\)\) on this install$/.test(yX.why ?? ""), JSON.stringify(yX));
  const yHeld = b2c(withStatus(b2cMiddle, 33, "paused"), 32, "a@yahoo.com");
  check("... the hold: with Other (Legacy) paused, a yahoo contact waits (#33 paused), never the open old catch-all",
    yHeld.to === null && /\(Other \(Legacy\)\) on this install \(#33 paused\)/.test(yHeld.why ?? ""), JSON.stringify(yHeld));
  const gAfter = b2c(b2cAfter, 33, "a@gmail.com");
  const yAfter = b2c(b2cAfter, 31, "a@yahoo.com");
  check("changeover, B2C Gmail + Outlook + Other (Legacy): a gmail contact bounced in Other (Legacy) goes to Gmail; a yahoo one bounced in Gmail (the old catch-all renamed) goes to Other (Legacy); a gmail one bounced in Gmail waits",
    gAfter.to === 31 && gAfter.role === "gmail" && same(gAfter.covers, ["gmail"]) && same(gAfter.pushed, [31]) &&
      yAfter.to === 33 && yAfter.role === "other" && same(yAfter.pushed, [33]) && b2c(b2cAfter, 31, "a@gmail.com").to === null &&
      b2c(b2cAfter, 33, "a@googlemail.com").to === 31, JSON.stringify([gAfter, yAfter]));
  const ppBatch = { push_options: repushPushOptions(7), campaigns: pp.batch };
  check("the push worker's stale-script stop leaves a put-back batch with the routing mark alone, also when it names a per-provider campaign; without the mark it is cancelled",
    staleScriptBatchReason(ppBatch, () => null) === null &&
      staleScriptBatchReason({ ...ppBatch, push_options: { ...ppBatch.push_options, routing: undefined } }, () => null) === STALE_SCRIPT_REASON);

  const byKey = new Map(cs.map((c) => [`${c.instance_url}#${c.id}`, c]));
  const clients = new Map([["ABC", { tag: "ABC", b2b_instance: "b.example", b2c_instance: "c.example", block: null }], ["XYZ", { tag: "XYZ", b2b_instance: "b.example", b2c_instance: null, block: null }]]);
  const hist = new Map([["b.example#20", new Set(["ABC"])], ["b.example#10", new Set(["ABC"])], ["b.example#21", new Set(["ABC", "XYZ"])], ["b.example#22", new Set(["QQQ"])]]);
  const co = (id) => clientOf({ install: "b.example", campaignId: id, byKey, history: hist, clients });
  check("clientOf: the name's tag; else the client of our pushes; both and different, or two in our pushes: unclear; neither: unknown",
    co(1).tag === "ABC" && co(1).via === "name" && co(20).tag === "ABC" && co(20).via === "history" && co(10).key === "client unclear" &&
      co(21).key === "client unclear" && co(30).key === "client unknown" && /no client QQQ/.test(co(22).why));
  check("... the tag comes back as stored (the batch carries it exactly)", clientOf({ install: "B.EXAMPLE", campaignId: 1, byKey, history: hist,
    clients: new Map([["ABC", { tag: "ABC", b2b_instance: "b.example" }]]) }).tag === "ABC");
  const ir = (install, free, cl = clients.get("ABC")) => installRuleOf({ install, client: cl, freemail: free });
  check("installRuleOf: one of the client's saved installs, and the address side must be that install's side",
    ir("b.example", false).side === "b2b" && ir("c.example", true).side === "b2c" && ir("b.example", true).key === "address side is not the install's side" &&
      ir("c.example", false).key === "address side is not the install's side" && ir("z.example", false).key === "not one of the client's saved installs");
  check("... an install whose fixed role disagrees with the client's saved side is refused",
    installRuleOf({ install: "personal.outboundclean.com", client: { tag: "ABC", b2b_instance: "personal.outboundclean.com" }, freemail: false }).key === "saved installs name the install for the other side");

  const ow = (id) => ownerOf({ install: "b.example", campaignId: id, tag: "ABC", byKey, history: hist });
  check("ownerOf: the client's by name or by our pushes; another client's; unknown when neither shows it", ow(1) === "client" && ow(20) === "client" && ow(10) === "client" && ow(22) === "other" && ow(31) === "unknown");
  const ce = (entries, bounced = 1) => clientEntriesVerdict({ entries, install: "b.example", tag: "ABC", bounced, byKey, history: hist });
  check("the client already emailed it from another campaign: skipped; the campaign it bounced in does not count",
    ce([entry(1, "bounced", { emails_sent: 4 })]) === null && ce([entry(5, "sequence_finished", { emails_sent: 2 })])?.status === "skipped" &&
      ce([entry(20, "stopped", { emails_sent: 1 })])?.status === "skipped");
  check("... in sequence in the client's own campaign that can still send: skipped; in a finished one with nothing sent: no matter",
    ce([entry(2, "in_sequence", { emails_sent: 0 })])?.key === "in sequence in the client's own campaign" && ce([entry(11, "in_sequence", { emails_sent: 0 })]) === null);
  check("... another client's campaign never stands in the way; a campaign no one can name that emailed it: it waits (fails closed)",
    ce([entry(10 + 12, "in_sequence", { emails_sent: 9 })]) === null && ce([entry(31, "sequence_finished", { emails_sent: 2 })])?.status === "waiting" &&
      ce([entry(31, "never_contacted", { emails_sent: 0 })]) === null);
  check("... no emails-sent count on the client's campaign, an entry without a campaign id, or not an object: it waits",
    ce([{ campaign_id: 5, status: "stopped", replies: 0, interested: false }])?.status === "waiting" && ce([{ status: "x" }])?.status === "waiting" && ce([null])?.status === "waiting");

  const L = (extra = {}) => ({ data: { id: 7, email: "a@b.example", status: "unverified", lead_campaign_data: [entry(1)], overall_stats: { replies: 0 }, ...extra } });
  const lv = (json, http = 200, targetId = 2) => liveVerdict({ http, json, email: "A@B.example", install: "b.example", tag: "ABC", bounced: 1, targetId, byKey, history: hist });
  check("liveVerdict: the same address, unverified, no reply anywhere, nothing of the client's: it may go", lv(L()).status === "queue");
  check("... replied or interested in any campaign, or replies on the contact: skipped",
    lv(L({ lead_campaign_data: [entry(1), entry(10, "replied", { replies: 1 })] })).status === "skipped" &&
      lv(L({ lead_campaign_data: [entry(1, "bounced", { interested: true })] })).status === "skipped" && lv(L({ overall_stats: { replies: 2 } })).status === "skipped");
  check("... a reply field missing (entry or contact) or no campaign list: it waits (fails closed)",
    lv(L({ lead_campaign_data: [{ campaign_id: 1, status: "bounced", emails_sent: 1, interested: false }] })).status === "waiting" &&
      lv(L({ overall_stats: {} })).status === "waiting" && lv(L({ lead_campaign_data: null })).status === "waiting");
  check("... bounced, unsubscribed or inactive in Bison, another address, or no such contact: skipped; a failed read: waits",
    ["bounced", "unsubscribed", "inactive"].every((s) => lv(L({ status: s })).status === "skipped") && lv(L({ email: "z@b.example" })).key === "the Bison contact is another address" &&
      lv(null, 404).status === "skipped" && lv(null, 500).status === "waiting" && lv({ data: null }, 200).status === "waiting");
  check("... a row in the target already (nothing sent there): it waits; with emails sent there: skipped",
    lv(L({ lead_campaign_data: [entry(1), entry(2, "stopped", { emails_sent: 0 })] })).key === "it already has a row in the target" &&
      lv(L({ lead_campaign_data: [entry(1), entry(2, "stopped", { emails_sent: 1 })] })).status === "skipped");

  const cp = (copies) => copyVerdict({ copies, install: "b.example", tag: "ABC", byKey, history: hist });
  check("copyVerdict: a reply or interest in our copy of any install: skipped; the client's campaign on another install that emailed it: skipped",
    cp([{ instance_url: "b.example", replies: 1, campaigns: [] }])?.status === "skipped" && cp([{ instance_url: "c.example", replies: 0, campaigns: [entry(9, "replied", { replies: 1 })] }])?.status === "skipped" &&
      cp([{ instance_url: "c.example", replies: 0, campaigns: [entry(9, "sequence_finished", { emails_sent: 2 })] }])?.key === "the client already emailed it from another campaign" &&
      cp([{ instance_url: "b.example", replies: 0, campaigns: [entry(5, "sequence_finished", { emails_sent: 2 })] }]) === null);
  check("... no emails-sent count on the client's campaign elsewhere, or no campaign list: it waits; nothing there: no matter",
    cp([{ instance_url: "c.example", replies: 0, campaigns: [{ campaign_id: 9, status: "in_sequence", replies: 0, interested: false }] }])?.status === "waiting" &&
      cp([{ instance_url: "c.example", replies: 0, campaigns: "x" }])?.status === "waiting" && cp([]) === null && cp([{ instance_url: "c.example", replies: 0, campaigns: null }]) === null);

  const so = (batchStatus, item) => settleOutcome({ batchStatus, item });
  check("settleOutcome: sent = placed (to be read back), whatever happened to the batch after",
    so("complete", { status: "sent" }).status === "placed" && so("cancelled", { status: "sent" }).status === "placed" && so(null, { status: "sent" }).status === "placed");
  check("... held at the cap or a cancelled push: waiting; refused or failed: dropped with the reason; left out at gather: dropped",
    so("complete", { status: "skipped", error: CAP_REASON }).status === "waiting" && so("complete", { status: "skipped", error: `#9: ${CAP_REASON}` }).status === "waiting" &&
      so("cancelled", { status: "skipped", error: "batch cancelled" }).status === "waiting" && so("cancelled", null).status === "waiting" &&
      sameJson(so("complete", { status: "skipped", error: "Bison refused it: x" }), { status: "dropped", why: "Bison refused it: x" }) &&
      so("complete", { status: "failed", error: null }).why === "the push failed" && /left it out/.test(so("complete", null).why) && /left it out/.test(so("processing", null).why));
  check("... still on its way: no decision; an item stuck in an ended (error) push: waiting",
    so("processing", { status: "pending" }).status === null && so("pending", null).status === null && so("scoring", null).status === null &&
      so("cancelled", { status: "pushing" }).status === null && so("error", { status: "pending" }).status === "waiting" && so(null, null).status === "waiting");

  const gl = (map) => async (bid) => map[bid];
  const rb1 = await readBack({ rows: [{ id: "1", bisonId: "11" }, { id: "2", bisonId: "12" }, { id: "3", bisonId: "13" }], targetId: 5,
    getLead: gl({ 11: { lead_campaign_data: [{ campaign_id: 5 }] }, 12: { lead_campaign_data: [{ campaign_id: 5 }] } }) });
  const reads = [];
  const rb2 = await readBack({ rows: [{ id: "1", bisonId: "11" }, { id: "2", bisonId: "12" }, { id: "3", bisonId: "13" }], targetId: 5,
    getLead: async (b) => { reads.push(b); return b === "11" ? null : { lead_campaign_data: [{ campaign_id: 5 }] }; } });
  const rb3 = await readBack({ rows: [{ id: "1", bisonId: "11" }, { id: "2", bisonId: null }], targetId: 5, getLead: async () => undefined });
  check("readBack: two per batch; all three landed when both are in the target (the third not read)", rb1.landed.size === 3 && rb1.missing.size === 0);
  check("... one missing: every one read, the missing one dropped", same(reads, ["11", "12", "13"]) && same([...rb2.missing], ["1"]) && rb2.landed.size === 2);
  check("... unreadable: kept for the next run; no Bison id on record: missing", rb3.unreadable.has("1") && rb3.missing.has("2") && !rb3.landed.has("1"));

  const now = Date.parse("2026-12-12T12:00:00Z");
  const ago = (m) => new Date(now - m * 60_000).toISOString();
  const uw = (batches, rec = null) => undoWait({ batches, recordedQuietAt: rec, now });
  check("undoWait: items still pending or pushing, or a batch not gathered yet: not yet",
    uw([{ status: "processing", open: 2, completed_at: null }]).ready === false && uw([{ status: "pending", open: 0, completed_at: null }]).ready === false);
  check("... completed batches: from the latest completed_at, 10 minutes",
    uw([{ status: "complete", open: 0, completed_at: ago(11) }, { status: "complete", open: 0, completed_at: ago(12) }]).ready === true &&
      uw([{ status: "complete", open: 0, completed_at: ago(11) }, { status: "complete", open: 0, completed_at: ago(3) }]).ready === false);
  check("... a cancelled batch (its completed_at is stamped at the cancel): from the first undo that saw every item finished, 10 minutes",
    uw([{ status: "cancelled", open: 0, completed_at: ago(60) }]).record === true && uw([{ status: "cancelled", open: 0, completed_at: ago(60) }]).ready === false &&
      uw([{ status: "cancelled", open: 0, completed_at: ago(60) }], ago(4)).ready === false && uw([{ status: "cancelled", open: 0, completed_at: ago(60) }], ago(10)).ready === true);
  check("... a run with no batch: ready", uw([]).ready === true);

  const opts = repushPushOptions(42);
  check("the batch: one campaign with its bare install, side, role and routing stamp; push options with source, run and the routing mark 2, never skipAlreadySent",
    sameJson(opts, { includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false, source: "bounce_recovery", kind: "repush", run: 42, force: true, routing: 2 }) &&
      !("skipAlreadySent" in opts) &&
      sameJson(repushCampaign({ id: 5, name: "ABC: SEGs A", instance_url: "HTTPS://B.example/" }, { side: "b2b", bucket: "seg", covers: ["mimecast", "other_segs"] }),
        { id: "5", name: "ABC: SEGs A", instance_url: "b.example", side: "b2b", bucket: "seg", routing: { v: 2, side: "b2b", covers: ["mimecast", "other_segs"] } }));
  const thrown = (fn) => { try { fn(); return ""; } catch (e) { return String(e?.message ?? e); } };
  check("... a campaign without covers or without a side is refused (a bucket with no routing stamp would be routed by the legacy rules)",
    /the lead buckets its campaign takes/.test(thrown(() => repushCampaign({ id: 5, name: "ABC: SEGs A", instance_url: "b.example" }, { side: "b2b", bucket: "seg" }))) &&
      /the lead buckets its campaign takes/.test(thrown(() => repushCampaign({ id: 5, name: "ABC: SEGs A", instance_url: "b.example" }, { side: "b2b", bucket: "seg", covers: [] }))) &&
      /needs its campaign's side/.test(thrown(() => repushCampaign({ id: 5, name: "ABC: SEGs A", instance_url: "b.example" }, { side: null, bucket: "seg", covers: ["mimecast"] }))));
  const al = allocate([{ targetKey: "a", n: 1 }, { targetKey: "a", n: 2 }, { targetKey: "b", n: 3 }, { targetKey: "a", n: 4 }, { targetKey: "b", n: 5 }],
    new Map([["a", 2], ["b", 5]]), 3);
  check("allocate: oldest first into each target's room, at most --max in all",
    same(al.taken.map((x) => x.n), [1, 2, 3]) && same(al.full.map((x) => x.n), [4]) && same(al.overMax.map((x) => x.n), [5]));
  check("clip: reasons at most 300 characters", clip("x".repeat(400)).length === 300 && clip("short") === "short");
  check("the undo's removal check: removed only with no reply anywhere; not in the campaign = absent; replied or can't confirm = kept; a failed read = retried",
    undoRemovalVerdict({ ok: true, status: 200, json: L({ lead_campaign_data: [entry(1), entry(2, "in_sequence", { emails_sent: 0 })] }) }, 2).act === "remove" &&
      undoRemovalVerdict({ ok: true, status: 200, json: L() }, 2).act === "absent" &&
      undoRemovalVerdict({ ok: true, status: 200, json: L({ lead_campaign_data: [entry(2, "replied", { replies: 1 })] }) }, 2).act === "skip" &&
      undoRemovalVerdict({ ok: true, status: 200, json: L({ overall_stats: {} }) }, 2).act === "skip" &&
      undoRemovalVerdict({ ok: false, status: 404, json: null, why: "HTTP 404" }, 2).act === "absent" &&
      undoRemovalVerdict({ ok: false, status: 500, json: null, why: "HTTP 500" }, 2).act === "retry");
  check("the limits: at most 20,000 a run; the cancel flips only the statuses the Exports page's cancel does; removals use reason bounce_repush",
    REPUSH_MAX === 20_000 && same([...CANCELLABLE], ["pending", "gathering", "processing", "scoring"]) && REMOVAL_REASON === "bounce_repush" && REPUSH_SOURCE === "bounce_recovery");
}

// ── The made-up world ────────────────────────────────────────────────────────

async function seed() {
  const st = {
    installs: Object.fromEntries([B2B, B2C, B2B2, E2E].map((h) => [h, { key: KEYS[h], campaigns: {}, leads: {}, byEmail: {}, next: 900_000, refuse: [], silent: [] }])),
    rr: { host: RRH, key: RR_KEY, resets: { RPQD: [{ clientTag: "RPQD", resetId: 77, kind: "hard", state: "in-progress", step: "importing" }] } },
  };
  writeFileSync(STATE_FILE, JSON.stringify(st));
  editState((s) => {
    for (const add of [
      camp(B2B, 101, "RPQA: Google + Custom (Old)", "active", 10), camp(B2B, 102, "RPQA: Google + Custom (New)", "draft", 5),
      camp(B2B, 103, "RPQA: Outlook (Spring)", "paused"), camp(B2B, 104, "RPQA: Outlook (June)"),
      camp(B2B, 105, "RPQA: SEGs A"), camp(B2B, 106, "RPQA: SEGs B"), camp(B2B, 107, "RPQA: SEGs (Old)", "archived"),
      camp(B2B, 108, "RPQA: Golf Tournament Ask"), camp(B2B, 109, "RPQA: Gmail + Others (Nurture)"),
      camp(B2B, 112, "RPQB: Google + Custom"), camp(B2B, 113, "RPQB: Outlook"),
      camp(B2B, 121, "RPQC: Google + Custom (Old)"), camp(B2B, 122, "RPQC: Google + Custom (New)"),
      camp(B2B, 131, "RPQD: Google + Custom (Old)"), camp(B2B, 132, "RPQD: Google + Custom (New)"),
      camp(B2B, 141, "RPQE: Google + Custom (Old)", "active", 10), camp(B2B, 142, "RPQE: Google + Custom (New)", "active", 37),
      camp(B2B, 161, "RPQH: Google + Custom (Old)"), camp(B2B, 162, "RPQH: Google + Custom (New)"),
      camp(B2B, 171, "RPQJ: Google + Custom (Old)"), camp(B2B, 172, "RPQJ: Google + Custom (New)"),
      camp(B2B, 181, "RPQF: Google + Custom (Old)"), camp(B2B, 182, "RPQF: Google + Custom (New)"),
      camp(B2C, 201, "RPQA: Google + Custom (B2C)"), camp(B2C, 202, "RPQA: Google + Custom (B2C new)", "draft"),
      camp(B2B2, 301, "RPQA: Google + Custom (Other install)"), camp(B2B2, 302, "RPQA: Google + Custom (Other install, new)"),
      camp(B2B2, 371, "RPQJ: Google + Custom (B2B2)"), camp(B2B2, 372, "RPQJ: Google + Custom (B2B2, new)"),
    ]) add(s);
    for (let i = 0; i < 6; i++) camp(B2B, 190 + i, `Made-up filler ${i}`)(s); // a second page of campaigns
  });

  for (const tag of ["RPQA", "RPQB", "RPQD", "RPQE", "RPQF", "RPQH", "RPQJ"]) await client(tag);
  await client("RPQC", { status: "Churned" });
  RESET_RUN = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('bison_reset', 'done') RETURNING id`)).id;
  OPEN_RUN = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('bison_reset', 'running') RETURNING id`)).id;
  LATE_RUN = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('bison_reset', 'running') RETURNING id`)).id;
  UNDO_RUN = (await one(`INSERT INTO bounce_recovery_runs (kind, status, undo_of) VALUES ('bison_undo', 'done', $1) RETURNING id`, [RESET_RUN])).id;

  // RPQA on its B2B install.
  for (const n of [1, 2, 6, 9, 10, 17, 20, 32, 33, 34, 35, 36, 37, 21, 22, 23, 24, 7, 8, 11, 13, 14, 15, 16, 18, 19, 28, 29, 31]) await lead(n);
  await lead(3, { esp: "Microsoft / Outlook" });
  await lead(4, { esp: "Mimecast" });
  await lead(5, { free: true });
  await lead(12, { suppressed: true });
  await pool.query(`UPDATE leads SET is_bounced = true WHERE id = $1`, [leadId(31)]);
  await pool.query(`UPDATE leads SET replies = 1 WHERE id = $1`, [leadId(7)]);
  await reset(1);                                                   // -> #102
  await reset(2, { x: 102 });                                       // the other way: -> #101
  await reset(3, { x: 104 });                                       // Outlook: #103 is paused, so none
  await reset(4, { x: 107 });                                       // SEG: #105 and #106, so two
  await reset(5, { free: true });                                   // a freemail address on the B2B install
  await reset(6);                                                   // -> #102
  await reset(6, { inst: B2B2, x: 301 });                           // the same contact on an install RPQA has not saved
  await reset(7);                                                   // replied (our lead record)
  await reset(8);                                                   // replied (our copy of the B2C install)
  await reset(9, { bison: { entries: [entry(101), entry(112, "replied", { emails_sent: 2, replies: 1 })] } });   // replied (live)
  await reset(10, { bison: { entries: [{ campaign_id: 101, status: "bounced", emails_sent: 1, interested: false }] } }); // no reply count (live)
  await reset(11);                                                  // never contact (suppressed_emails)
  await reset(12);                                                  // never contact (is_suppressed)
  await reset(13);                                                  // 'out' on another install
  await reset(14, { bouncedAfter: true });                          // bounced again after the reset
  await reset(15);                                                  // on ReplyRouter's exclusion list
  await reset(16);                                                  // a person removed it as a bad fit
  await reset(17, { bison: { entries: [entry(101), entry(105, "sequence_finished", { emails_sent: 3 })] } }); // RPQA emailed it from #105
  await reset(18);                                                  // RPQA emailed it on its B2C install (our copy)
  await reset(19);                                                  // our copy can't tell (no emails-sent count)
  await reset(20, { bison: { entries: [entry(101), entry(106, "in_sequence", { emails_sent: 0 })] } });       // in sequence in RPQA's #106
  await reset(21);                                                  // already on its way in another push for RPQA
  await reset(22, { x: 110 });                                      // #110: in no list, no push of ours: client unknown
  await reset(23, { x: 111 });                                      // #111: in no list, our pushes say RPQA: two campaigns could take it
  await reset(24, { x: 113 });                                      // #113 is named RPQB, our pushes say RPQA: unclear
  await reset(28, { undone: true });                                // reset undone: never taken
  await reset(29, { run: OPEN_RUN });                               // its reset run is still running: never taken
  await reset(30);                                                  // no lead row
  await reset(31);                                                  // bounced in our database (the push's gate)
  await reset(32, { bison: { status: "unsubscribed" } });
  await reset(33, { bison: { email: `someone-else-${RUN}@${HOST}` } });
  await reset(34, { noBison: true });                               // Bison has no such contact now
  await reset(35, { bison: { entries: [entry(101), entry(999, "sequence_finished", { emails_sent: 2 })] } }); // a campaign no one can name emailed it
  await reset(36, { bison: { entries: [entry(101), entry(112, "in_sequence", { emails_sent: 3 })] } });       // another client's campaign: no matter
  await reset(37, { bison: { entries: [entry(101), entry(102, "stopped", { emails_sent: 0 })] } });           // a row in the target already
  await pool.query(`INSERT INTO suppressed_emails (email, reason) VALUES ($1, 'test-rpq')`, [emailOf(11)]);
  await pool.query(`INSERT INTO bounce_recovery (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, verdict, evidence, campaign_id, bison_status, address_class)
                    VALUES ($1, $2, $3, 1, now() - interval '30 days', 'hard', 'test', 201, 'bounced', 'out')`, [B2C, emailOf(13), bidOf(13, B2C)]);
  await pool.query(`INSERT INTO rr_exclusions (email, blocked, category, scope, own_tags, changed_at) VALUES ($1, true, 'opt-out', 'all', '{}', now())`, [emailOf(15)]);
  await pool.query(`INSERT INTO bison_campaign_removals (client_tag, instance_url, campaign_id, bison_lead_id, email, reason, status)
                    VALUES ('RPQA', $1, '101', $2, $3, 'fit', 'done')`, [B2B, bidOf(16), emailOf(16)]);
  const copy = (n, campaigns, replies = 0) => pool.query(
    `INSERT INTO bison_leads (instance_url, bison_id, email, status, campaigns, replies) VALUES ($1, $2, $3, 'unverified', $4::jsonb, $5)`,
    [B2C, bidOf(n, B2C), emailOf(n), JSON.stringify(campaigns), replies]);
  await copy(8, [entry(201, "replied", { replies: 1 })], 1);
  await copy(18, [entry(201, "sequence_finished", { emails_sent: 2 })]);
  await copy(19, [{ campaign_id: 201, status: "in_sequence", replies: 0, interested: false }]);
  await pool.query(`INSERT INTO push_batches (campaigns, client_tag, status, selected_ids, push_options)
                    VALUES ($1::jsonb, 'RPQA', 'pending', $2::uuid[], '{"source": "rpq-test"}'::jsonb)`,
    [JSON.stringify([{ id: "105", name: "RPQA: SEGs A", instance_url: B2B, side: "b2b" }]), [leadId(21)]]);
  await pool.query(`INSERT INTO push_batches (campaigns, client_tag, status, completed_at) VALUES ($1::jsonb, 'RPQA', 'complete', now() - interval '20 days')`,
    [JSON.stringify([{ id: "111", name: "old", instance_url: B2B }, { id: "113", name: "old", instance_url: B2B }])]);

  // Other clients.
  await lead(25); await reset(25, { x: 121 });                      // RPQC is churned: waits
  await lead(26); await reset(26, { x: 131 });                      // RPQD's hard reset is running: waits
  for (const n of [41, 42, 43]) { await lead(n); await reset(n, { x: 141 }); }   // RPQE: #142 has room for 2 (keep 1 free)
  for (const n of [51, 52]) { await lead(n); await reset(n, { x: 181 }); }       // RPQF sends a question variable: 51 has it written
  await lead(61); await reset(61, { x: 161 });                      // RPQH: a push to #162 is still being gathered
  await lead(71); await reset(71, { x: 171 });                      // RPQJ -> #172
  await reset(71, { inst: B2B2, x: 371, run: LATE_RUN });           // ... and on B2B2, from a reset run still running
  await pool.query(`INSERT INTO push_batches (campaigns, client_tag, status) VALUES ($1::jsonb, 'RPQH', 'scoring')`,
    [JSON.stringify([{ id: "162", name: "RPQH: Google + Custom (New)", instance_url: B2B, side: "b2b" }])]);
  const v = await one(`INSERT INTO question_variables (name, created_for_tag) VALUES ($1, 'RPQF') RETURNING id`, [VAR_NAME]);
  await pool.query(`INSERT INTO client_question_settings (client_tag, variable_id) VALUES ('RPQF', $1)`, [v.id]);
  await pool.query(`INSERT INTO lead_question_values (variable_id, lead_id, status, value, prompt_version) VALUES ($1, $2, 'done', 'a made-up hook', 1)`, [v.id, leadId(51)]);
  const qvBefore = settingsBefore.get("question_variables") ?? {};
  await setSetting("question_variables", { ...qvBefore, enabled: true, tags: [...new Set([...(qvBefore.tags ?? []), "RPQF"])] });
  await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
  await setSetting("replyrouter_lists", { enabled: false });
  return { varId: v.id };
}

// ── D. The dry run and the refusals ──────────────────────────────────────────

async function partD() {
  section("D. The dry run, --check-live, --max, the refusals, the lease");
  const snap = async () => one(
    `SELECT (SELECT count(*) FROM bounce_recovery_repush WHERE instance_url LIKE 'rpq-%')::int AS rows,
            (SELECT count(*) FROM push_batches WHERE client_tag = ANY ($1))::int AS batches,
            (SELECT count(*) FROM bounce_recovery_runs WHERE id > $2)::int AS runs,
            (SELECT count(*) FROM worker_locks WHERE key = $3)::int AS locks,
            (SELECT count(*) FROM audit_logs WHERE action = 'bison_push_batch_queued')::int AS audits,
            (SELECT count(*) FROM bison_campaign_removals WHERE instance_url LIKE 'rpq-%')::int AS removals`, [TAGS, firstRun, REPUSH_LEASE_KEY]);
  const before = await snap();
  await setSetting("bounce_recovery", { ...(settingsBefore.get("bounce_recovery") ?? {}), enabled: false });
  const d1 = repush("D1", ["--pace", "0"]);
  const runsBefore = await one(`SELECT count(*)::int AS n FROM bounce_recovery_runs WHERE id > $1`, [firstRun]);
  check("a dry run works with the switch off and writes nothing (rows, batches, runs, lease, audit, removals)",
    d1.status === 0 && /dry run: nothing written/.test(d1.out) && sameJson(await snap(), before) && runsBefore.n === before.runs, d1.all.slice(-1500));
  const d1log = logOf("D1");
  check("... it reads each install's campaign list (every page), and no contact",
    d1log.some((e) => e.path === "/api/campaigns" && e.query === "?page=2") && !d1log.some((e) => e.path.startsWith("/api/leads")) &&
      d1log.every((e) => e.method === "GET"), JSON.stringify(d1log.slice(0, 5)));
  check("... and counts what it would do: 18 contacts in 5 batches before the live read, the rest skipped or waiting with why",
    d1.json?.tallies?.queued === 18 && d1.json?.batches === 5, JSON.stringify(d1.json?.tallies));
  const d2 = repush("D2", ["--check-live", "1", "--pace", "0"]);
  const d2reads = logOf("D2").filter((e) => /^\/api\/leads\/\d+$/.test(e.path));
  check("--check-live 1: exactly one read-only contact lookup, its verdict counted", d2.status === 0 && d2reads.length === 1 && d2reads[0].method === "GET" && d2.json?.live?.read === 1,
    JSON.stringify(d2reads));
  const d3 = repush("D3", ["--max", "3", "--pace", "0"]);
  check("--max 3 in a dry run: 3 would be queued, the rest 'not taken this run (--max)'",
    d3.status === 0 && d3.json?.tallies?.queued === 3 && (d3.json?.tallies?.waiting?.["not taken this run (--max)"] ?? 0) === 15, JSON.stringify(d3.json?.tallies));

  const off = repush("D4", ["--commit", "--max", "5"]);
  check("--commit with the switch off is refused", off.status === 1 && /switch is off/.test(off.err), off.err);
  await setSetting("bounce_recovery", { ...(settingsBefore.get("bounce_recovery") ?? {}), enabled: true });
  const noKey = repush("D5", ["--commit", "--max", "5"]);
  check("--commit with the switch on but repush not true is refused", noKey.status === 1 && /repush key is not true/.test(noKey.err), noKey.err);
  await setSetting("bounce_recovery", SWITCH());
  const noMax = repush("D6", ["--commit"]);
  check("--commit without --max is refused (it names the canary)", noMax.status === 1 && /needs --max/.test(noMax.err) && /--max 20/.test(noMax.err), noMax.err);
  const tooMany = repush("D7", ["--commit", "--max", String(REPUSH_MAX + 1)]);
  check("--max above 20,000 is refused", tooMany.status !== 0 && /--max must be a whole number from 1 to 20000/.test(tooMany.all), tooMany.all);
  const unknown = repush("D8", ["--commit", "--max", "5", "--force"]);
  check("an unknown option is refused", unknown.status !== 0 && /unknown option --force/.test(unknown.all), unknown.all.slice(0, 300));
  const noFeed = repush("D9", ["--commit", "--max", "5"], { feed: false });
  check("--commit without ReplyRouter's hard-reset feed is refused", noFeed.status === 1 && /HARD_RESET_FEED_KEY/.test(noFeed.err), noFeed.err);
  const noKeys = repush("D10", ["--commit", "--max", "5"], { keys: false });
  check("--commit with no Bison keys is refused", noKeys.status === 1 && /EMAILBISON_KEYS is empty/.test(noKeys.err), noKeys.err);
  await pool.query(`INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '10 minutes')`, [REPUSH_LEASE_KEY, randomUUID()]);
  const leased = repush("D11", ["--commit", "--max", "5", "--pace", "0"]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [REPUSH_LEASE_KEY]);
  check("another run holding the lease: refused before anything is written", leased.status === 1 && /holds the lease/.test(leased.err), leased.err);
  check("the refusals wrote nothing and read nothing", sameJson(await snap(), before) &&
    ["D4", "D5", "D6", "D7", "D8", "D9", "D10", "D11"].every((s) => logOf(s).length === 0));
}

// ── M. A commit run ──────────────────────────────────────────────────────────

const MAIN_EXPECT = {
  queued: [1, 2, 6, 36, 41, 42, 51, 71],
  skipped: {
    5: "a B2C address on RPQA's B2B install", 7: "replied", 8: "replied", 9: "replied", 11: "never contact", 12: "never contact", 13: "out",
    14: "bounced again after the reset", 15: "ReplyRouter exclusion", 16: "bad fit", 17: "already emailed it from #105", 18: "already emailed it from #201",
    20: "in sequence in RPQA's campaign #106", 22: "client unknown", 24: "client unclear", 30: "not in the lead database", 31: "the push would leave it out",
    32: "unsubscribed", 33: "another address", 34: "no such contact",
  },
  waiting: {
    3: "no other open RPQA campaign of its kind (Outlook)", 4: "two campaigns could take it (#105, #106)", 10: "no replies count", 19: "has no emails-sent count",
    21: "already on its way", 23: "two campaigns could take it (#101, #102)", 25: "cannot receive leads now (status Churned)", 26: "hard reset running for RPQD (#77)",
    35: "cannot tell whose campaign #999 is", 37: "already has a row in the target #102 (stopped)", 43: "full: #142 has no room", 52: "not written yet",
    61: "busy: a push to #162 is still being gathered",
  },
};
let MAIN_RUN = null;

async function partM(ctx) {
  section("M. A commit run (fake Bison)");
  const m1 = repush("M1", ["--commit", "--max", "100", "--pace", "0"]);
  MAIN_RUN = m1.json?.runId ?? null;
  check("M1 runs (exit 0) and records a 'repush' run, done", m1.status === 0 && MAIN_RUN != null &&
    (await one(`SELECT kind, status FROM bounce_recovery_runs WHERE id = $1`, [MAIN_RUN]))?.status === "done", m1.all.slice(-2500));
  const rows = new Map((await all(`SELECT * FROM bounce_recovery_repush WHERE instance_url = $1`, [B2B])).map((r) => [Number(r.email.split("-")[2].split("@")[0]), r]));
  const bad = [];
  for (const n of MAIN_EXPECT.queued) if (rows.get(n)?.status !== "queued") bad.push(`${n}: ${rows.get(n)?.status} ${rows.get(n)?.why}`);
  for (const [n, why] of Object.entries(MAIN_EXPECT.skipped)) {
    const r = rows.get(Number(n)) ?? (Number(n) === 5 ? await rowOf(5, B2B, true) : null);
    if (r?.status !== "skipped" || !String(r.why).includes(why)) bad.push(`${n}: ${r?.status} ${r?.why}`);
  }
  for (const [n, why] of Object.entries(MAIN_EXPECT.waiting)) {
    const r = rows.get(Number(n));
    if (r?.status !== "waiting" || !String(r.why).includes(why)) bad.push(`${n}: ${r?.status} ${r?.why}`);
  }
  check("every contact is queued, skipped or waiting with the right reason (each rule, one contact)", bad.length === 0, bad.join(" | "));
  check("never taken: an undone reset, a reset from a run still running (no row at all)",
    !rows.has(28) && !rows.has(29) && !(await rowOf(71, B2B2)), JSON.stringify([rows.get(28)?.status, rows.get(29)?.status]));
  const other = await rowOf(6, B2B2);
  check("the same contact reset on an install RPQA has not saved: skipped there, queued once on RPQA's own (the skipped row holds no place)",
    other?.status === "skipped" && /not one of RPQA's saved installs/.test(other.why) && rows.get(6)?.status === "queued", JSON.stringify(other));
  check("the campaign it bounced in is kept as it was (bounced_campaign_id), and the client as stored",
    rows.get(1)?.bounced_campaign_id === "101" && rows.get(2)?.bounced_campaign_id === "102" && rows.get(1)?.client_tag === "RPQA" && rows.get(22)?.client_tag === null);

  const batches = (await repushBatches()).filter((b) => b.push_options?.run === MAIN_RUN);
  const byCampaign = new Map(batches.map((b) => [b.campaigns[0].id, b]));
  check("5 batches, one per client and target: RPQA #102 (1, 6, 36), RPQA #101 (2), RPQE #142 (41, 42), RPQF #182 (51), RPQJ #172 (71)",
    batches.length === 5 && same(nsOf(byCampaign.get("102")), [1, 6, 36]) && same(nsOf(byCampaign.get("101")), [2]) && same(nsOf(byCampaign.get("142")), [41, 42]) &&
      same(nsOf(byCampaign.get("182")), [51]) && same(nsOf(byCampaign.get("172")), [71]),
    JSON.stringify(batches.map((b) => [b.campaigns[0].id, nsOf(b)])));
  const xOf = new Map([...rows.values()].filter((r) => r.status === "queued").map((r) => [r.lead_id, r.bounced_campaign_id]));
  check("no batch names more than one campaign, and none names the campaign any of its contacts bounced in",
    batches.every((b) => b.campaigns.length === 1 && b.selected_ids.every((id) => xOf.get(id) !== b.campaigns[0].id)));
  const tm = await one(`SELECT countries, include_locations, exclude_locations, exclude_industries, exclude_keywords, require_location, allow_inferred_location, commercial_cleaning
                          FROM client_targeting WHERE client_tag = 'RPQA'`);
  const b102 = byCampaign.get("102");
  check("the shape: the bare install, the side, the target's role and routing stamp; source bounce_recovery with the run and the routing mark, no skipAlreadySent; the tag as stored; no side, filters or creator",
    sameJson(b102?.campaigns, [{ id: "102", name: "RPQA: Google + Custom (New)", instance_url: B2B, side: "b2b", bucket: "google_custom",
      routing: { v: 2, side: "b2b", covers: ["google_custom"] } }]) &&
      sameJson(b102?.push_options, repushPushOptions(MAIN_RUN)) && b102?.push_options?.routing === 2 && !("skipAlreadySent" in (b102?.push_options ?? {})) &&
      b102?.client_tag === "RPQA" && b102?.email_side === null && b102?.filters === null && b102?.created_by === null && b102?.status === "pending" &&
      sameJson(b102?.target_market, tm) && byCampaign.get("142")?.campaigns[0].bucket === "google_custom", JSON.stringify(b102));
  check("... every batch of the run carries a B2B routing stamp with its target's covers (each a Google + Custom campaign here: google_custom only) and the routing mark",
    batches.every((b) => b.campaigns[0].routing?.v === 2 && b.campaigns[0].routing.side === "b2b" && same(b.campaigns[0].routing.covers, ["google_custom"]) &&
      b.push_options?.routing === 2), JSON.stringify(batches.map((b) => b.campaigns)));
  const qb = byCampaign.get("182");
  check("RPQF sends its question variable: its batch names it, and only the lead with a written value went",
    qb?.question_variable_id === ctx.varId && qb?.question_variable_name === VAR_NAME && same(nsOf(qb), [51]));
  check("each queued row names its batch and target and was flipped by this run",
    MAIN_EXPECT.queued.every((n) => { const r = rows.get(n); return r?.batch_id && r.target_campaign_id === byCampaign.get(r.target_campaign_id)?.campaigns[0].id && Number(r.run_id) === MAIN_RUN && r.queued_at; }));
  const audits = await all(`SELECT details FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE ANY ($1::text[])`,
    [batches.map((b) => `Queued Bison push batch ${b.id}%`)]);
  check("one audit line per batch", audits.length === 5 && audits.every((a) => /bounce recovery put-back/.test(a.details)), JSON.stringify(audits));
  const reads = logOf("M1").filter((e) => /^\/api\/leads\/\d+$/.test(e.path));
  check("the live read: one GET per contact with a target and room (17), nothing written to Bison",
    reads.length === 17 && logOf("M1").every((e) => e.method === "GET") && !logOf("M1").some((e) => e.status === "refused"), String(reads.length));
  check("the lease is released, and the counts add up", (await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1`, [REPUSH_LEASE_KEY])).n === 0 &&
    m1.json?.tallies?.queued === 8 && m1.json?.batches === 5 && m1.json?.live?.read === 17, JSON.stringify(m1.json?.tallies));

  const rp = repush("M2", ["--report", String(MAIN_RUN)]);
  check("--report prints the run's rows by status and why, and its batches, reading only",
    rp.status === 0 && /queued/.test(rp.out) && /skipped/.test(rp.out) && batches.every((b) => rp.out.includes(b.id)) && logOf("M2").length === 0, rp.all.slice(0, 600));
}

// ── Q. The queue's transaction ───────────────────────────────────────────────

async function partQ() {
  section("Q. The queue's transaction");
  // Contact 2's row (queued) is handed to the queue as if it were still waiting: the client must roll back.
  const r2 = await rowOf(2);
  const before = (await all(`SELECT id FROM push_batches WHERE client_tag = 'RPQA'`)).length;
  const c = await pool.connect();
  let threw = null;
  try {
    await c.query("BEGIN");
    await queueClient(c, {
      tag: "RPQA", runId: MAIN_RUN, limit: LIMIT, keepFree: 0, status: "pending", qv: null,
      targets: [{
        campaign: { id: 105, name: "RPQA: SEGs A", instance_url: B2B }, side: "b2b", bucket: "seg",
        covers: ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"], total: 5,
        contacts: [{ reset_id: r2.reset_id, instance_url: B2B, email: emailOf(2), lead_id: leadId(2), bounced: "102" }],
      }],
    });
    await c.query("COMMIT");
  } catch (e) {
    threw = e.message;
    await c.query("ROLLBACK");
  } finally {
    c.release();
  }
  check("a contact no longer waiting: the queue throws and the client's transaction rolls back (no batch, the row unchanged)",
    /no longer waiting/.test(threw ?? "") && (await all(`SELECT id FROM push_batches WHERE client_tag = 'RPQA'`)).length === before &&
      (await rowOf(2))?.status === "queued", threw);

  // Contact 3 (waiting) handed to the queue with a target that has no routing covers: refused before anything is written.
  const r3 = await rowOf(3);
  const c2 = await pool.connect();
  let threw2 = null;
  let inside = null;
  try {
    await c2.query("BEGIN");
    try {
      await queueClient(c2, {
        tag: "RPQA", runId: MAIN_RUN, limit: LIMIT, keepFree: 0, status: "pending", qv: null,
        targets: [{
          campaign: { id: 104, name: "RPQA: Outlook (June)", instance_url: B2B }, side: "b2b", bucket: "outlook", total: 5,
          contacts: [{ reset_id: r3.reset_id, instance_url: B2B, email: emailOf(3), lead_id: leadId(3), bounced: "104" }],
        }],
      });
    } catch (e) {
      threw2 = e.message;
    }
    inside = (await c2.query(`SELECT (SELECT count(*) FROM push_batches WHERE client_tag = 'RPQA')::int AS batches,
                                     (SELECT status FROM bounce_recovery_repush WHERE id = $1) AS status`, [r3.id])).rows[0];
  } finally {
    await c2.query("ROLLBACK").catch(() => {});
    c2.release();
  }
  check("a target without its routing covers: the queue throws before it writes anything (inside its transaction: no batch, the row still waiting)",
    /the lead buckets its campaign takes/.test(threw2 ?? "") && inside?.batches === before && inside?.status === "waiting", JSON.stringify({ threw2, inside }));
}

// ── I. Again: idempotent, the second install, a cancel, keep free ────────────

async function partI() {
  section("I. A second run, the second install, a cancel, repush_keep_free");
  const batchesBefore = (await repushBatches()).length;
  // RPQJ moves its B2B install to B2B2, and 71's reset there finishes: the same contact for the same client.
  await pool.query(`UPDATE bounce_recovery_runs SET status = 'done' WHERE id = $1`, [LATE_RUN]);
  await pool.query(`UPDATE client_tags SET b2b_instance = $1 WHERE tag = 'RPQJ'`, [B2B2]);
  const i1 = repush("I1", ["--commit", "--max", "100", "--pace", "0"]);
  check("I1: a second run queues nothing new (queued rows stay queued, waiting ones stay waiting, nothing decided again)",
    i1.status === 0 && (await repushBatches()).length === batchesBefore && i1.json?.tallies?.queued === 0 && i1.json?.rows?.decidedAgain === 0 &&
      i1.json?.settle?.onTheirWay === 8 && (await rowOf(1))?.status === "queued" && (await rowOf(3))?.status === "waiting", i1.all.slice(-2000));
  check("... the same contact reset on RPQJ's new install is covered by its entry on the old one: not queued twice, no row",
    i1.json?.tallies?.covered === 1 && !(await rowOf(71, B2B2)), JSON.stringify(i1.json?.tallies));
  await pool.query(`UPDATE client_tags SET b2b_instance = $1 WHERE tag = 'RPQJ'`, [B2B]);

  // An operator cancels RPQE's batch on the Exports page; keep free goes to 0.
  const e = (await repushBatches()).find((b) => b.campaigns[0].id === "142");
  await pool.query(`UPDATE push_batches SET status = 'cancelled', completed_at = now() WHERE id = $1`, [e.id]);
  await setSetting("bounce_recovery", SWITCH({ repush_keep_free: 0 }));
  const i2 = repush("I2", ["--commit", "--max", "100", "--pace", "0"]);
  const e2 = (await repushBatches()).filter((b) => b.campaigns[0].id === "142" && b.id !== e.id);
  check("I2: a cancelled push sends its contacts back to waiting (settle), and the same run queues them again",
    i2.status === 0 && i2.json?.settle?.waiting === 2 && (i2.json?.settle?.why?.["waiting: its push was cancelled"] ?? 0) === 2 && e2.length === 1, i2.all.slice(-1500));
  check("... with repush_keep_free 0 the third RPQE contact fits too (#142: 40 - 37 = 3)", same(nsOf(e2[0]), [41, 42, 43]) && (await rowOf(43))?.status === "queued",
    JSON.stringify(nsOf(e2[0])));
}

// ── E. End to end through the push worker ────────────────────────────────────

let E2E_RUN = null;
async function partE() {
  section("E. End to end: the push worker takes the put-back's batches; the next run settles them");
  await client("RPQG", { b2b: E2E, b2c: null });
  editState((s) => {
    for (const add of [
      camp(E2E, 701, "RPQG: Google + Custom (Old)", "active", 10), camp(E2E, 702, "RPQG: Google + Custom (New)", "active", 10),
      camp(E2E, 703, "RPQG: Outlook (Old)", "active", 10), camp(E2E, 704, "RPQG: Outlook (New)", "active", 38),
      camp(E2E, 705, "RPQG: SEGs (Old)", "active", 10), camp(E2E, 706, "RPQG: SEGs (New)", "active", 10),
    ]) add(s);
  });
  // 84 is not added by Bison (it answers 2xx); 82 is refused; 83 is bounced in our database before the push.
  for (const n of [84, 81, 85, 82, 83]) { await lead(n); await reset(n, { inst: E2E, x: 701, changedMin: 1500 - (n === 84 ? 10 : n) }); }
  for (const n of [86, 87]) { await lead(n, { esp: "Microsoft / Outlook" }); await reset(n, { inst: E2E, x: 703 }); }
  for (const n of [88, 89, 90]) { await lead(n, { esp: "Proofpoint" }); await reset(n, { inst: E2E, x: 705 }); }
  editState((s) => {
    s.installs[E2E].silent = [String(bidOf(84, E2E))];
    s.installs[E2E].refuse = [String(bidOf(82, E2E))];
  });
  const e1 = repush("E1", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQG"]);
  E2E_RUN = e1.json?.runId ?? null;
  const eb = (await repushBatches()).filter((b) => b.client_tag === "RPQG");
  const of = (cid) => eb.find((b) => b.campaigns[0].id === cid);
  check("E1: three batches: #702 (81 to 85), #704 (86, 87: room 2), #706 (88 to 90)",
    e1.status === 0 && eb.length === 3 && same(nsOf(of("702")), [81, 82, 83, 84, 85]) && same(nsOf(of("704")), [86, 87]) && same(nsOf(of("706")), [88, 89, 90]),
    e1.all.slice(-1500));
  check("... each carries its target's stamp: #702 Google + Custom, #704 Outlook, #706 an old SEGs taking the five gateways (the Proofpoint contacts' bucket among them)",
    sameJson(of("702")?.campaigns[0].routing, { v: 2, side: "b2b", covers: ["google_custom"] }) && of("702")?.campaigns[0].bucket === "google_custom" &&
      sameJson(of("704")?.campaigns[0].routing, { v: 2, side: "b2b", covers: ["outlook"] }) && of("706")?.campaigns[0].bucket === "seg" &&
      sameJson(of("706")?.campaigns[0].routing, { v: 2, side: "b2b", covers: ["proofpoint", "mimecast", "barracuda", "cisco", "other_segs"] }),
    JSON.stringify(eb.map((b) => b.campaigns[0])));
  await pool.query(`UPDATE leads SET is_bounced = true WHERE id = $1`, [leadId(83)]);
  editState((s) => { s.installs[E2E].campaigns["704"].total = 39; });     // one more contact got into #704 meanwhile
  let w = { status: 0, out: "" };
  for (let i = 0; i < 5; i++) {
    const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE id = ANY ($1::uuid[]) AND status IN ('pending', 'gathering', 'processing')`, [eb.map((b) => b.id)]);
    if (!open.n) break;
    const r = worker("W1");
    w = { status: r.status, out: w.out + r.out };
    if (r.status !== 0) break;
  }
  const items = new Map((await all(`SELECT lead_id::text AS id, status, error FROM push_items WHERE batch_id = ANY ($1::uuid[])`, [eb.map((b) => b.id)]))
    .map((r) => [nOf(r.id), r]));
  const st = readState();
  const members = (cid) => st.installs[E2E].campaigns[cid].members.map((x) => Number(x) - 80_000).sort((a, b) => a - b);
  check("W1: the worker takes them: an unverified contact with a 'bounced' row in X goes into Y by its Bison id",
    w.status === 0 && items.get(81)?.status === "sent" && items.get(85)?.status === "sent" && same(members("702"), [81, 85]), w.out.slice(-1500));
  check("... X is never attached and keeps its contacts' 'bounced' rows",
    !readLog().some((e) => e.path === "/api/campaigns/701/leads/attach-leads" || e.path === "/api/campaigns/703/leads/attach-leads" || e.path === "/api/campaigns/705/leads/attach-leads") &&
      st.installs[E2E].leads[String(bidOf(81, E2E))].lead_campaign_data.some((x) => x.campaign_id === 701 && x.status === "bounced"));
  check("... Bison's refusal is recorded (skipped), the gather leaves out a contact bounced in our database, a 2xx that adds nothing reads 'sent'",
    items.get(82)?.status === "skipped" && /Bison refused it/.test(items.get(82)?.error ?? "") && !items.has(83) && items.get(84)?.status === "sent" && !members("702").includes(84));
  const held = [86, 87].filter((n) => items.get(n)?.status === "skipped" && items.get(n)?.error === CAP_REASON);
  check("... #704 had room for one by then: the cap guard holds the other", held.length === 1 && [86, 87].filter((n) => items.get(n)?.status === "sent").length === 1,
    JSON.stringify([...items]));
  check("... #706 takes all three", same(members("706"), [88, 89, 90]));

  // The next run settles: 10 minutes after the batches finished; 88 is 'out' since.
  const e2early = repush("E2a", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQG"]);
  check("E2a: under 10 minutes after the batches finished nothing is read back yet (still queued)",
    e2early.status === 0 && e2early.json?.settle?.readBackLater === 7 && (await rowOf(81, E2E))?.status === "queued" &&
      !logOf("E2a").some((e) => /^\/api\/leads\/\d+$/.test(e.path)), JSON.stringify(e2early.json?.settle));
  await pool.query(`UPDATE push_batches SET completed_at = now() - interval '11 minutes' WHERE id = ANY ($1::uuid[])`, [eb.map((b) => b.id)]);
  await pool.query(`INSERT INTO bounce_recovery (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, verdict, evidence, campaign_id, bison_status, address_class)
                    VALUES ($1, $2, 1, 1, now() - interval '1 day', 'hard', 'test', 9, 'bounced', 'out')`, [B2C, emailOf(88)]);
  const e2 = repush("E2", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQG"]);
  const r = async (n) => rowOf(n, E2E);
  const reads = logOf("E2").filter((e) => /^\/api\/leads\/\d+$/.test(e.path)).map((e) => Number(e.path.split("/").pop()) - 80_000);
  check("E2: sent and read back in the target = placed (81, 85, 88 to 90, the sent Outlook one)",
    e2.status === 0 && (await r(81))?.status === "placed" && (await r(85))?.status === "placed" &&
      (await r(89))?.status === "placed" && (await r(90))?.status === "placed", e2.all.slice(-2000));
  check("... 2xx but not in the target on the read-back = dropped 'Bison did not add it' (read first, then all of its batch read)",
    (await r(84))?.status === "dropped" && /Bison did not add it/.test((await r(84))?.why ?? "") && same(reads.filter((n) => n >= 81 && n <= 85), [84, 81, 85]), JSON.stringify(reads));
  check("... #706: two read back, all in: the third is not read", reads.filter((n) => n >= 88).length === 2, JSON.stringify(reads));
  check("... refused = dropped with Bison's reason; left out at the gather = dropped",
    (await r(82))?.status === "dropped" && /Bison refused it/.test((await r(82))?.why ?? "") && (await r(83))?.status === "dropped" && /left it out/.test((await r(83))?.why ?? ""));
  const heldN = held[0];
  check("... held at the cap = waiting again, and still no room in #704 (full)", (await r(heldN))?.status === "waiting" && /full/.test((await r(heldN))?.why ?? ""),
    JSON.stringify(await r(heldN)));
  check("... a placed contact that is 'out' since is reported (never acted on here)",
    e2.json?.settle?.outNow === 1 && /out now/.test((await r(88))?.why ?? "") && (await r(88))?.status === "placed" &&
      (e2.json?.settle?.outNowContacts ?? []).some((x) => x.includes(emailOf(88))), JSON.stringify(e2.json?.settle));
}

// ── U. The undo ──────────────────────────────────────────────────────────────

async function partU() {
  section("U. The undo");
  const g1Bid = bidOf(81, E2E);
  await pool.query(`INSERT INTO bison_campaign_removals (client_tag, instance_url, campaign_id, bison_lead_id, email, reason, status, completed_at)
                    VALUES ('RPQG', $1, '702', $2, $3, 'misroute', 'done', now())`, [E2E, g1Bid, emailOf(81)]);
  const ud = repush("U1", ["--undo", String(E2E_RUN)]);
  check("U1: a dry run counts (3 batches, 7 placed by their items, 1 already on the removal queue, ready) and changes nothing",
    ud.status === 0 && ud.json?.batches === 3 && ud.json?.placed === 7 && ud.json?.alreadyOnTheQueue === 1 && ud.json?.ready === true &&
      (await one(`SELECT count(*)::int AS n FROM bison_campaign_removals WHERE reason = 'bounce_repush' AND instance_url = $1`, [E2E])).n === 0, ud.all.slice(-1500));
  const wrong = repush("U2", ["--undo", String(RESET_RUN), "--commit"]);
  check("undoing a run that is not a put-back run is refused", wrong.status === 1 && /not a repush run/.test(wrong.err), wrong.err);
  const u3 = repush("U3", ["--undo", String(E2E_RUN), "--commit"]);
  const rem = await all(`SELECT campaign_id, bison_lead_id::text AS bid, status FROM bison_campaign_removals WHERE reason = 'bounce_repush' AND instance_url = $1`, [E2E]);
  check("U3: one removal row per placed contact, its target campaign only (never X), the clash with an older row counted and reported",
    u3.status === 0 && u3.json?.removalsQueued === 6 && u3.json?.clashes === 1 && rem.length === 6 && rem.every((x) => ["702", "704", "706"].includes(x.campaign_id)) &&
      !rem.some((x) => x.bid === String(g1Bid)) && /already misroute\/done/.test(JSON.stringify(u3.json?.clashRows)), u3.all.slice(-1500));
  const undone = await one(`SELECT count(*) FILTER (WHERE undone_at IS NOT NULL AND undo_run_id = $2)::int AS n, count(*)::int AS all
                              FROM bounce_recovery_repush WHERE batch_id = ANY ($1::uuid[])`,
    [(await repushBatches()).filter((b) => b.push_options?.run === E2E_RUN).map((b) => b.id), u3.json?.runId]);
  check("... the run's rows are marked undone by the undo run", undone.n === 10 && undone.all === 10, JSON.stringify(undone));

  // The removal worker: 89 replied in #706 since; 84 was never added.
  editState((s) => {
    const l = s.installs[E2E].leads[String(bidOf(89, E2E))];
    l.lead_campaign_data = l.lead_campaign_data.map((x) => (x.campaign_id === 706 ? { ...x, replies: 1, status: "replied" } : x));
  });
  const rd = remover("R1", ["--reason=bounce_repush", "--dry-run"]);
  check("the removal worker's dry run takes --reason=bounce_repush, reads each contact live, marks nothing",
    rd.status === 0 && /live check: 4 to remove, 1 no longer in the campaign, 1 kept/.test(rd.out) &&
      (await one(`SELECT count(*)::int AS n FROM bison_campaign_removals WHERE reason = 'bounce_repush' AND instance_url = $1 AND status = 'pending'`, [E2E])).n === 6 &&
      !logOf("R1").some((e) => e.method === "DELETE"), rd.out.slice(-1500));
  const rr = remover("R2", ["--reason=bounce_repush"]);
  const st = readState();
  const members = (cid) => st.installs[E2E].campaigns[cid].members.map((x) => Number(x) - 80_000).sort((a, b) => a - b);
  const after = new Map((await all(`SELECT bison_lead_id::text AS bid, status, last_error FROM bison_campaign_removals WHERE reason = 'bounce_repush' AND instance_url = $1`, [E2E]))
    .map((x) => [Number(x.bid) - 80_000, x]));
  check("its real run: never removes a contact who replied in the target (kept, skipped 'replied'); removes the rest from their target only",
    rr.status === 0 && after.get(89)?.status === "skipped" && /replied/.test(after.get(89)?.last_error ?? "") && members("706").includes(89) &&
      !members("706").includes(88) && !members("706").includes(90) && after.get(85)?.status === "done" && !members("702").includes(85), rr.out.slice(-1500));
  check("... a contact Bison never added is settled done (already not in the campaign); the clashing contact stays (not queued)",
    after.get(84)?.status === "done" && /not in this campaign/.test(after.get(84)?.last_error ?? "") && members("702").includes(81));
  check("... X is untouched by the removals", !readLog().some((e) => e.method === "DELETE" && /\/api\/campaigns\/(701|703|705)\//.test(e.path)));

  const again = repush("U4", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQG"]);
  check("undone rows are never queued again", again.status === 0 && (await repushBatches()).filter((b) => b.client_tag === "RPQG").length === 3 &&
    again.json?.tallies?.queued === 0, JSON.stringify(again.json?.tallies));

  // The main run: its batches never ran (another install). The undo cancels them, then waits.
  const mainBatches = (await repushBatches()).filter((b) => b.push_options?.run === MAIN_RUN);
  const open = mainBatches.filter((b) => b.status === "pending").length;
  const u5 = repush("U5", ["--undo", String(MAIN_RUN), "--commit"]);
  check("U5: the undo cancels the run's open batches (fenced) and, with a cancelled batch, waits 10 minutes from now (recorded)",
    u5.status === 0 && u5.json?.cancelled === open && open === 4 && /run the undo again in 10 minutes/.test(u5.out) && typeof u5.json?.quietAt === "string" &&
      (await one(`SELECT count(*)::int AS n FROM push_batches WHERE id = ANY ($1::uuid[]) AND status = 'cancelled'`, [mainBatches.map((b) => b.id)])).n === 5 &&
      (await one(`SELECT count(*)::int AS n FROM bounce_recovery_repush WHERE batch_id = ANY ($1::uuid[]) AND undone_at IS NOT NULL`, [mainBatches.map((b) => b.id)])).n === 0,
    u5.all.slice(-1500));
  const u6 = repush("U6", ["--undo", String(MAIN_RUN), "--commit"]);
  check("U6: again at once: not yet (Bison may still be adding contacts), nothing queued or marked",
    u6.status === 0 && /run the undo again after/.test(u6.out) && u6.json?.cancelled === 0 &&
      (await one(`SELECT count(*)::int AS n FROM bounce_recovery_repush WHERE batch_id = ANY ($1::uuid[]) AND undone_at IS NOT NULL`, [mainBatches.map((b) => b.id)])).n === 0);
  await pool.query(`UPDATE bounce_recovery_runs SET counts = jsonb_set(counts, '{quietAt}', to_jsonb((now() - interval '11 minutes')::text))
                     WHERE kind = 'repush_undo' AND undo_of = $1 AND counts ? 'quietAt'`, [MAIN_RUN]);
  const u7 = repush("U7", ["--undo", String(MAIN_RUN), "--commit"]);
  check("U7: 10 minutes later: nothing was pushed, so no removal; the run's rows are undone (6: those whose batch is still the run's)",
    u7.status === 0 && u7.json?.placed === 0 && u7.json?.removalsQueued === 0 && u7.json?.rowsUndone === 6, u7.all.slice(-1500));
  const u8 = repush("U8", ["--commit", "--max", "100", "--pace", "0"]);
  check("... and the next run does not queue them again", u8.status === 0 && (await rowOf(1))?.status === "queued" && (await rowOf(1))?.undone_at !== null &&
    u8.json?.tallies?.queued === 0, JSON.stringify(u8.json?.tallies));
}

// ── C. The per-provider changeover end to end (DECISION 2, B2B) ─────────────

/** Runs the push worker on the end-to-end install until none of these batches is open (at most five passes). */
async function drain(batches, step) {
  let w = { status: 0, out: "" };
  for (let i = 0; i < 5; i++) {
    const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE id = ANY ($1::uuid[]) AND status IN ('pending', 'gathering', 'processing')`,
      [batches.map((b) => b.id)]);
    if (!open.n) break;
    const r = worker(step);
    w = { status: r.status, out: w.out + r.out };
    if (r.status !== 0) break;
  }
  return w;
}

async function partC() {
  section("C. The changeover end to end (B2B): the gateway drafts first, then the old SEGs renamed Other SEGs; the worker reads each batch's stamp");
  await client("RPQK", { b2b: E2E, b2c: null });
  editState((s) => {
    for (const add of [
      camp(E2E, 801, "RPQK: Google + Custom"), camp(E2E, 802, "RPQK: Outlook"), camp(E2E, 803, "RPQK: SEGs"), camp(E2E, 804, "RPQK: Proofpoint", "draft"),
    ]) add(s);
  });
  // Bounced in the old SEGs #803: 111 (Proofpoint), 112 (Mimecast), 115 (Sophos). Bounced in Google + Custom #801: 113 (Mimecast), 114 (Sophos).
  for (const [n, esp, x] of [[111, "Proofpoint", 803], [112, "Mimecast", 803], [113, "Mimecast", 801], [114, "Sophos", 801], [115, "Sophos", 803]]) {
    await lead(n, { esp });
    await reset(n, { inst: E2E, x });
  }
  const kb = async () => (await repushBatches()).filter((b) => b.client_tag === "RPQK");
  const of = (list, cid) => list.find((b) => b.campaigns[0].id === cid);
  const r = async (n) => rowOf(n, E2E);
  const members = (cid) => readState().installs[E2E].campaigns[cid].members.map((x) => Number(x) - 80_000).sort((a, b) => a - b);

  const c1 = repush("C1", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQK"]);
  const b1 = await kb();
  check("C1, the old SEGs with a Proofpoint draft beside it: the Proofpoint contact goes to the draft #804 (stamp proofpoint); the Mimecast and Sophos ones from Google + Custom to the old SEGs #803",
    c1.status === 0 && b1.length === 2 && same(nsOf(of(b1, "804")), [111]) && same(nsOf(of(b1, "803")), [113, 114]) &&
      sameJson(of(b1, "804")?.campaigns, [{ id: "804", name: "RPQK: Proofpoint", instance_url: E2E, side: "b2b", bucket: "proofpoint",
        routing: { v: 2, side: "b2b", covers: ["proofpoint"] } }]) && b1.every((b) => b.push_options?.routing === 2), c1.all.slice(-1500));
  check("... the old SEGs' stamp leaves Proofpoint out: it has a campaign of its own now",
    of(b1, "803")?.campaigns[0].bucket === "seg" && sameJson(of(b1, "803")?.campaigns[0].routing, { v: 2, side: "b2b", covers: ["mimecast", "barracuda", "cisco", "other_segs"] }),
    JSON.stringify(of(b1, "803")?.campaigns));
  check("... the Mimecast and Sophos contacts that bounced in the old SEGs wait: no other campaign on the install takes them",
    (await r(112))?.status === "waiting" && /no other open RPQK campaign of its kind \(Mimecast\) on this install$/.test((await r(112))?.why ?? "") &&
      (await r(115))?.status === "waiting" && /no other open RPQK campaign of its kind \(Other SEGs\) on this install$/.test((await r(115))?.why ?? ""),
    JSON.stringify([(await r(112))?.why, (await r(115))?.why]));
  const w1 = await drain(b1, "C-W1");
  const items1 = new Map((await all(`SELECT lead_id::text AS id, status, error FROM push_items WHERE batch_id = ANY ($1::uuid[])`, [b1.map((b) => b.id)]))
    .map((x) => [nOf(x.id), x]));
  check("C-W1: the worker takes both batches (the routing mark: no stale-script cancel although #804 is named Proofpoint) and attaches by the stamps",
    w1.status === 0 && [111, 113, 114].every((n) => items1.get(n)?.status === "sent") && same(members("804"), [111]) && same(members("803"), [113, 114]) &&
      (await all(`SELECT status FROM push_batches WHERE id = ANY ($1::uuid[])`, [b1.map((b) => b.id)])).every((b) => b.status === "complete"),
    `${JSON.stringify([...items1])} ${w1.out.slice(-1500)}`);

  // Reply Router's next step: the other three gateway drafts, then the old SEGs renamed Other SEGs (the same campaign).
  editState((s) => {
    s.installs[E2E].campaigns["803"].name = "RPQK: Other SEGs";
    for (const add of [camp(E2E, 805, "RPQK: Mimecast", "draft"), camp(E2E, 806, "RPQK: Barracuda", "draft"), camp(E2E, 807, "RPQK: Cisco", "draft")]) add(s);
  });
  const c2 = repush("C2", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQK"]);
  const b2 = (await kb()).filter((b) => !b1.some((x) => x.id === b.id));
  check("C2, Other SEGs and the four: the waiting Mimecast contact goes to its own draft #805 (stamp mimecast); the Sophos one still waits (Other SEGs, where it bounced, is its only campaign)",
    c2.status === 0 && b2.length === 1 && same(nsOf(of(b2, "805")), [112]) &&
      sameJson(of(b2, "805")?.campaigns[0].routing, { v: 2, side: "b2b", covers: ["mimecast"] }) && of(b2, "805")?.campaigns[0].bucket === "mimecast" &&
      (await r(112))?.status === "queued" && (await r(115))?.status === "waiting" && c2.json?.tallies?.queued === 1, c2.all.slice(-1500));
  const w2 = await drain(b2, "C-W2");
  check("C-W2: the worker puts it into #805", w2.status === 0 && same(members("805"), [112]) && same(members("803"), [113, 114]), w2.out.slice(-1500));
}

// ── O. The overflow rule ─────────────────────────────────────────────────────

async function partO() {
  section("O. The overflow rule (scripts/lib/campaign-overflow.mjs): a full Google + Custom campaign and its 2 as the two open candidates");
  await client("RPQL");
  editState((s) => {
    for (const add of [
      camp(B2B, 451, "RPQL: Google + Custom (Cleaning Client)", "active", 45), camp(B2B, 452, "RPQL: Google + Custom 2 (Cleaning Client)", "draft", 0),
      camp(B2B, 453, "RPQL: Outlook (Cleaning Client)"), camp(B2B, 454, "RPQL: Google + Custom (Old)", "archived", 30),
    ]) add(s);
  });
  // 481 bounced in the archived old campaign: both open Google + Custom campaigns could take it. 482 bounced in the 2: the full one is the only other.
  await lead(481, { esp: "Google" });
  await reset(481, { inst: B2B, x: 454 });
  await lead(482, { esp: "Google" });
  await reset(482, { inst: B2B, x: 452 });
  await setSetting("bounce_recovery", SWITCH());
  await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
  await setSetting("campaign_overflow", null);
  const lb = async () => (await repushBatches()).filter((b) => b.client_tag === "RPQL");
  const o1 = repush("O1", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQL"]);
  check("O1, the switch off: the contact both open campaigns could take waits, as today; the one that bounced in the 2 waits for the full one's room",
    o1.status === 0 && (await lb()).length === 0 && (await rowOf(481))?.status === "waiting" && (await rowOf(481))?.why === "two campaigns could take it (#451, #452)" &&
      (await rowOf(482))?.status === "waiting" && /^full: #451 has no room now/.test((await rowOf(482))?.why ?? ""),
    JSON.stringify([await rowOf(481), await rowOf(482), o1.all.slice(-800)]));
  await setSetting("campaign_overflow", { enabled: true, tags: ["RPQL"] });
  const o2 = repush("O2", ["--commit", "--max", "100", "--pace", "0", "--client", "RPQL"]);
  const b2 = await lb();
  check("O2, the switch on: it goes into the 2 (the one under the cap), its batch stamped google_custom; the one that bounced in the 2 still waits for the full one",
    o2.status === 0 && b2.length === 1 && same(nsOf(b2[0]), [481]) && b2[0].campaigns[0].id === "452" && b2[0].campaigns[0].bucket === "google_custom" &&
      sameJson(b2[0].campaigns[0].routing, { v: 2, side: "b2b", covers: ["google_custom"] }) && (await rowOf(481))?.status === "queued" &&
      (await rowOf(482))?.status === "waiting",
    JSON.stringify([b2.map((b) => [b.campaigns, nsOf(b)]), await rowOf(481), await rowOf(482), o2.all.slice(-800)]));
  await setSetting("campaign_overflow", null);
}

// ── H. The refill's held leads ───────────────────────────────────────────────

async function partH() {
  section("H. The refill leaves a put-back's holds alone");
  const mk = async (source, daysAgo) => (await one(
    `INSERT INTO push_batches (campaigns, client_tag, status, push_options, created_at, completed_at)
     VALUES ($1::jsonb, 'RPQB', 'complete', $2::jsonb, now() - make_interval(days => $3), now()) RETURNING id`,
    [JSON.stringify([{ id: "112", name: "RPQB: Google + Custom", instance_url: B2B }]), source ? JSON.stringify({ source }) : null, daysAgo])).id;
  for (const n of [91, 92, 93]) await lead(n);
  const routine = await mk(null, 5);
  const put = await mk(REPUSH_SOURCE, 3);
  const item = (b, n) => pool.query(`INSERT INTO push_items (batch_id, lead_id, email, status, error, target_campaigns) VALUES ($1, $2, $3, 'skipped', $4, $5::jsonb)`,
    [b, leadId(n), emailOf(n), CAP_REASON, JSON.stringify([{ id: "112", instance_url: B2B }])]);
  await item(routine, 91);   // held by a routine push: the refill's
  await item(put, 92);       // held by a put-back: never the refill's
  await item(routine, 93);   // held by a routine push, then by a put-back later: never the refill's
  await item(put, 93);
  const held = (await all(HELD_SQL, ["RPQB", CAP_REASON])).map((r) => nOf(r.lead_id)).sort((a, b) => a - b);
  check("HELD_SQL takes a routine push's hold, never a put-back's (nor an older hold whose latest is a put-back's)", same(held, [91]), JSON.stringify(held));

  // What the undo counts as still on its way, per batch (in a transaction rolled back).
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const mk = async (status) => (await c.query(
      `INSERT INTO push_batches (campaigns, client_tag, status, push_options) VALUES ('[]'::jsonb, 'RPQB', $1, $2::jsonb) RETURNING id`,
      [status, JSON.stringify({ source: REPUSH_SOURCE, run: 987654321 })])).rows[0].id;
    const proc = await mk("processing");
    const err = await mk("error");
    const add = (b, n, status) => c.query(`INSERT INTO push_items (batch_id, lead_id, email, status) VALUES ($1, $2, 'x', $3)`, [b, leadId(n), status]);
    await add(proc, 91, "pending");
    await add(proc, 92, "pushing");
    await add(err, 91, "pending");
    await add(err, 93, "pushing");
    const open = new Map((await c.query(RUN_BATCHES_SQL, [987654321])).rows.map((r) => [r.id, r.open]));
    check("an undo counts as on their way the pending and pushing items, but in a push that ended in error only the pushing ones (its pending never move)",
      open.get(proc) === 2 && open.get(err) === 1, JSON.stringify([...open]));
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

// ── R. The Exports page's Retry ──────────────────────────────────────────────

async function partR() {
  section("R. The Exports page's Retry leaves put-back batches alone");
  const require = createRequire(import.meta.url);
  const SRC = new URL("../src/", import.meta.url).href;
  const STUBS = {
    "next/server": `export class NextRequest {}
export class NextResponse { static json(body, init = {}) { return { status: init.status ?? 200, body }; } }`,
    "@/lib/supabase/server": `export async function createClient() { return { auth: { getUser: async () => ({ data: { user: { id: "rpq-test-user" } } }) } }; }`,
    // The route's own transaction runs inside the test's (begin/commit/rollback become savepoints), which the test rolls back.
    "@/lib/db/pool": `export function getPool() {
  return { connect: async () => {
    const c = globalThis.__rpqRetry;
    return {
      query: (sql, params) => {
        const s = String(sql).trim().toLowerCase();
        if (s === "begin") return c.query("SAVEPOINT rpq_route");
        if (s === "commit") return c.query("RELEASE SAVEPOINT rpq_route");
        if (s === "rollback") return c.query("ROLLBACK TO SAVEPOINT rpq_route");
        return c.query(sql, params);
      },
      release: () => {},
    };
  } };
}`,
  };
  const HOOKS = `import { existsSync, readFileSync } from "node:fs";
let ts; let src; let stubs = {};
export async function initialize(data) { src = data.src; stubs = data.stubs; ts = (await import(data.typescript)).default; }
const TS_FILE = /\\.tsx?$/;
function find(base) { for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) { const u = new URL(base + ext); if (existsSync(u)) return u.href; } return null; }
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(stubs, specifier)) return { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  let hit = null;
  if (specifier.startsWith("@/")) hit = find(new URL(specifier.slice(2), src).href);
  return hit ? { url: hit, shortCircuit: true } : next(specifier, context);
}
export async function load(url, context, next) {
  if (url.startsWith("file:") && TS_FILE.test(url)) {
    const out = ts.transpileModule(readFileSync(new URL(url), "utf8"), { fileName: url, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: "module", source: out.outputText, shortCircuit: true };
  }
  return next(url, context);
}`;
  register(`data:text/javascript,${encodeURIComponent(HOOKS)}`, { data: { typescript: pathToFileURL(require.resolve("typescript")).href, src: SRC, stubs: STUBS } });
  const route = await import(new URL("app/api/bison/push-batches/retry/route.ts", SRC).href);
  const call = async (body) => { const res = await route.POST({ json: async () => body }); return { status: res.status, body: res.body }; };
  const c = await pool.connect();
  globalThis.__rpqRetry = c;
  try {
    await c.query("BEGIN");
    for (const n of [95, 96]) {
      await c.query(`INSERT INTO leads (id, email, validation_status) VALUES ($1, $2, 'valid')`, [leadId(n), emailOf(n)]);
    }
    const mk = async (source) => (await c.query(
      `INSERT INTO push_batches (campaigns, client_tag, status, push_options, completed_at) VALUES ('[]'::jsonb, 'RPQB', 'complete', $1::jsonb, now()) RETURNING id`,
      [source ? JSON.stringify({ source, run: 1 }) : null])).rows[0].id;
    const put = await mk(REPUSH_SOURCE);
    const routine = await mk(null);
    await c.query(`INSERT INTO push_items (batch_id, lead_id, email, status, error) VALUES ($1, $2, 'x', 'failed', 'made-up 500'), ($3, $4, 'y', 'failed', 'made-up 500')`,
      [put, leadId(95), routine, leadId(96)]);
    const one1 = await call({ batchId: put });
    const itemOf = async (b, n) => (await c.query(`SELECT status FROM push_items WHERE batch_id = $1 AND lead_id = $2`, [b, leadId(n)])).rows[0]?.status;
    const batchOf = async (b) => (await c.query(`SELECT status FROM push_batches WHERE id = $1`, [b])).rows[0]?.status;
    check("Retry of a put-back batch: 409 pointing at the put-back; its failed item and the batch left as they were",
      one1.status === 409 && /bounce recovery put-back/.test(one1.body?.error ?? "") && (await itemOf(put, 95)) === "failed" && (await batchOf(put)) === "complete",
      JSON.stringify(one1));
    const all1 = await call({ all: true });
    check("Retry all: a routine push's failed item requeued; the put-back's left failed and its batch closed",
      all1.status === 200 && (await itemOf(routine, 96)) === "pending" && (await batchOf(routine)) === "processing" && (await itemOf(put, 95)) === "failed" &&
        (await batchOf(put)) === "complete", JSON.stringify(all1));
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

// ── Run ──────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.bounce_recovery_bison') AS b, to_regclass('public.bounce_recovery_runs') AS r`);
  if (!reg?.b || !reg.r) { console.error("Refusing to run: migrations 150, 151 and 154 are not in the local database."); process.exit(1); }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY ($1) AND (name IS NULL OR name NOT LIKE 'Made-up rpq%')`, [TAGS]);
  const nd = await one(`SELECT count(*)::int AS n FROM leads WHERE state IN ('ND', 'North Dakota') AND email NOT LIKE 'rpq-%'`);
  const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE status IN ('pending', 'scoring', 'gathering', 'processing') AND (client_tag IS NULL OR NOT (client_tag = ANY ($1)))`, [TAGS]);
  const lease = await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1 AND locked_until > now()`, [REPUSH_LEASE_KEY]);
  if (clash.length || nd.n || open.n || lease.n) {
    console.error(`Refusing to run: ${clash.length ? "a test client tag exists and is not this test's; " : ""}${nd.n ? "other leads are in North Dakota; " : ""}` +
                  `${open.n ? "another push batch is open; " : ""}${lease.n ? "a put-back lease is held" : ""}`);
    process.exit(1);
  }
  FREE = (await one(`SELECT domain FROM freemail_domains ORDER BY domain LIMIT 1`))?.domain;
  if (!FREE) { console.error("Refusing to run: freemail_domains is empty."); process.exit(1); }
  for (const k of SETTING_KEYS) settingsBefore.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
  firstRun = Number((await one(`SELECT coalesce(max(id), 0)::bigint AS m FROM bounce_recovery_runs`)).m);
  let cleaned = false;
  try {
    await cleanup();
    await partA();
    await partP();
    const ctx = await seed();
    await partD();
    await partM(ctx);
    await partQ();
    await partI();
    await partE();
    await partU();
    await partC();
    await partH();
    await partR();
    await partO();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      for (const k of SETTING_KEYS) await setSetting(k, settingsBefore.get(k));
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up rpq%')::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE 'rpq-%')::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = ANY ($1))::int AS batches,
                (SELECT count(*) FROM bounce_recovery_repush WHERE instance_url LIKE 'rpq-%')::int AS rows,
                (SELECT count(*) FROM bounce_recovery_runs WHERE id > $2)::int AS runs,
                (SELECT count(*) FROM bison_campaign_removals WHERE instance_url LIKE 'rpq-%')::int AS removals,
                (SELECT count(*) FROM question_variables WHERE name LIKE 'rpq hook %')::int AS vars,
                (SELECT count(*) FROM worker_locks WHERE key = $3)::int AS locks`, [TAGS, firstRun, REPUSH_LEASE_KEY]);
      const now = new Map();
      for (const k of SETTING_KEYS) now.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
      cleaned = Object.values(left).every((n) => n === 0) && SETTING_KEYS.every((k) => same(now.get(k), settingsBefore.get(k)));
      section("Z. Nothing reached the network, everything removed");
      check("the test process made no network call", parentRefused === 0, String(parentRefused));
      check("the put-back and the workers reached no address but the made-up Bison and ReplyRouter",
        !readLog().some((e) => e.status === "refused"), JSON.stringify(readLog().filter((e) => e.status === "refused").slice(0, 5)));
      check("everything this test made is removed and the switches are as they were", cleaned, JSON.stringify(left));
    } catch (e) {
      console.error("cleanup failed:", e?.message ?? e);
    }
    for (const f of [STATE_FILE, LOG_FILE]) rmSync(f, { force: true });
    await pool.end().catch(() => {});
  }
  console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${t.passed} passed, ${t.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(t.failed === 0 && cleaned ? 0 : 1);
}

await main();
