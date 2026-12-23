#!/usr/bin/env node
// The keep-out list (migration 173, scripts/lib/keep-out.mjs): every push path
// that could put a kept-out contact back into a client's campaign, checked
// against the local database and a made-up Bison.
//
// LOCAL DATABASE ONLY, 173 applied: made-up clients ZZK1 to ZZK9 (named
// "Made-up zzk ..."), made-up installs and addresses under ko.example.test,
// made-up push batches, holds, trim and backlog rows, bounce-recovery rows,
// Bison copies and keep-out rows, all removed at the end (and any a cut-off
// run left). The switches it touches (campaign_cap, campaign_refill) are put
// back as they were.
//
//   DATABASE_URL=<the local database> node scripts/test-client-keep-out.mjs
//   KO_PARTS=P,W node scripts/test-client-keep-out.mjs      only those parts (the mutation runs use it)
//
// Run it under the shared local-database lock, with no other push batch open
// (the push worker's housekeeping touches every batch).
//
// Nothing reaches a network. The push worker, the refill, the swap, the bounce
// re-push, queue-repush and the data script run as child processes; the
// Bison-reading ones with fetch replaced by a made-up Bison (campaign lists and
// reads, lead lookups and creates, attaches, every request logged) and, for the
// swap undo, a made-up ReplyRouter hard-reset feed at a made-up host. The push
// route runs in this process with the same made-up Bison. Every other address
// is refused and counted. No real key is read.
//
//   P. the pure rules (keepOutVerdict, campaign names "TAG: …" and "TAG …",
//      the reasons, the share settle's notes)
//   M. the migration: columns, keys, checks (white space too), RLS, the share
//      outcome, its guard (a widened or a second outcome check stops it), re-run
//      (in a transaction rolled back: the shared check is never rewritten)
//   W. the push worker end to end: a client's filtered and selected pushes,
//      includeAlreadyPushed, an untagged push and another client's push naming
//      the client's campaign ("TAG: …" or "TAG …"), an entry with no name or a
//      name of no client (Bison's name decides), a lead address in capitals,
//      scope campaign, ids repeating across installs, the cap (no hold for a
//      kept-out lead), a retry, a name Bison cannot give (a failure, 403),
//      another client's own campaign (no name read), the list unreadable
//      (nothing pushed, a client's batch back in the queue ungathered)
//   S. the selections' statements: HELD_SQL, TRIMMED_SQL, newLeadsSql,
//      WAITING_NEW_SQL, share decide (kept_out first) and the share settle,
//      CANDIDATES_SQL (an address in capitals with padding), the promotion and
//      client-run read, the read helpers
//   R. the refill's preview: held, trimmed and new leads (both lanes), scope
//      client and campaign
//   X. the swap's dry run (the waiting new leads, and the leads on their way:
//      F) and its undo
//   B. the bounce re-push's dry run: skipped for the client, held for its target
//   Q. queue-repush --dry
//   U. POST /api/bison/push
//   D. scripts/client-keep-out-add.mjs: dry run (also before 173), apply,
//      refusals
//   C. the source pins (gather, swap undo, promotion, client runs, labels, route)
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl, ROUTE_STUBS, routeLoader } from "./fixtures/test-support.mjs";
import {
  KEEP_OUT_REASON_RE, KEEP_OUT_ROWS_SQL, keepOutEmail, keepOutInstall, keepOutReason, keepOutTag, keepOutVerdict, keptOutForClient,
  keptOutLeadIds, keptOutSql, nameStartsWithTag, readKeepOut, readKeepOutByLead,
} from "./lib/keep-out.mjs";
import { CAP_REASON } from "./lib/campaign-cap.mjs";
import { BACKLOG_REASONS, HELD_SQL, RETRY_DAYS, TRIMMED_SQL, newLeadsSql } from "./lib/campaign-refill.mjs";
import { NEW_LEAD_SOURCES, WAITING_NEW_SQL } from "./lib/campaign-swap.mjs";
import { CANDIDATES_SQL } from "./lib/bounce-recovery-repush.mjs";
import { reasonsSql } from "./lib/share/decide.mjs";
import { BACKFILL_REASONS, backfillReasonsSql } from "./lib/backfill/decide.mjs";
import { permanentSkipNote, settleOutcome, SETTLE_ROWS_SQL } from "./lib/share/settle.mjs";
import { SHARE_OUTCOMES } from "./lib/overlap-topup.mjs";
import { itemOutcome } from "./lib/push-attach.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => [...a].sort();
const PARTS = process.env.KO_PARTS ? new Set(process.env.KO_PARTS.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)) : null;
const want = (p) => !PARTS || PARTS.has(p);

const RUN = randomUUID().slice(0, 8);
const BY = `zzk-test-${RUN}`;
const TAGS = ["ZZK1", "ZZK2", "ZZK3", "ZZK4", "ZZK5", "ZZK6", "ZZK7", "ZZK8", "ZZK9"];
const I1 = "one.ko.example.test";
const I2 = "two.ko.example.test";
const I3 = "three.ko.example.test";
const I4 = "data.ko.example.test";
const KEYS = { [I1]: "ko-made-up-key-one", [I2]: "ko-made-up-key-two", [I3]: "ko-made-up-key-three" };
const KEPT = (tag) => `kept out for ${tag} (client_keep_out)`;
const KEPT_C = (cid, tag) => `kept out of campaign #${cid} for ${tag} (client_keep_out)`;

// The test process never fetches, except the push route's part, which installs the made-up Bison.
let parentRefused = 0;
const refuse = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};
globalThis.fetch = refuse;

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison (child processes import it; part U imports it here) ────
// Plan from KO_PLAN ({ hosts: { host: { key, campaigns: { id: { name, status, total_leads, fail } } } }, feed }),
// every request appended to KO_LOG with the step KO_STEP. fail: true answers a campaign's read with 500, a number
// with that status. feed ({ host, key }): a made-up ReplyRouter hard-reset feed with no reset running (the swap
// undo reads it). KO_PG_FAIL=1 makes every statement that names client_keep_out fail as a missing table would
// (the list unreadable). One String.raw text: no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
const plan = JSON.parse(readFileSync(process.env.KO_PLAN, "utf8"));
const LOG = process.env.KO_LOG;
const stepNow = () => process.env.KO_STEP || "";
if (process.env.KO_PG_FAIL === "1") {
  const pg = createRequire(process.env.KO_PG_FROM)("pg");
  const query = pg.Pool.prototype.query;
  pg.Pool.prototype.query = function (text, ...rest) {
    const sql = typeof text === "string" ? text : (text && text.text) || "";
    if (sql.includes("client_keep_out")) {
      return Promise.reject(Object.assign(new Error("relation \"client_keep_out\" does not exist (made-up failure)"), { code: "42P01" }));
    }
    return query.call(this, text, ...rest);
  };
}
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const state = { next: Number(process.env.KO_ID_BASE || 70000), byId: {}, byEmail: {} };
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const entry = { step: stepNow(), method: method, host: u.hostname, path: u.pathname, query: u.search, body: body,
    auth: headers.Authorization || headers.authorization || null };
  const host = plan.hosts[u.hostname];
  const reply = (status, b) => { entry.status = status; appendFileSync(LOG, JSON.stringify(entry) + "\n"); return out(status, b); };
  if (plan.feed && u.hostname === plan.feed.host) {
    if (entry.auth !== "Bearer " + plan.feed.key) return reply(401, { error: "Unauthorized" });
    if (u.pathname !== "/api/hard-reset/status" || method !== "GET") return reply(404, { error: "not found" });
    return reply(200, { ok: true, resets: [], next_since: null, next_after_id: null });
  }
  if (!host) {
    entry.status = "refused";
    appendFileSync(LOG, JSON.stringify(entry) + "\n");
    throw Object.assign(new TypeError("fetch failed: no network in this test"), { cause: { code: "ECONNREFUSED" } });
  }
  if (entry.auth !== "Bearer " + host.key) return reply(401, { message: "made-up key refused" });
  const parts = u.pathname.split("/").filter(Boolean);
  const camps = host.campaigns || {};
  const view = (id) => ({ id: Number(id), name: camps[id].name, status: camps[id].status || "active",
    total_leads: camps[id].total_leads == null ? 10 : camps[id].total_leads });
  if (parts[0] === "api" && parts[1] === "campaigns" && parts.length === 2 && method === "GET") {
    return reply(200, { data: Object.keys(camps).map(view), meta: { current_page: 1, last_page: 1 } });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts.length === 3 && method === "GET") {
    const c = camps[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    if (c.fail) return reply(c.fail === true ? 500 : Number(c.fail), { message: "made-up failure" });
    return reply(200, { data: view(parts[2]) });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts[3] === "leads" && parts[4] === "attach-leads" && method === "POST") {
    if (!camps[parts[2]]) return reply(404, { message: "not found" });
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts[3] === "leads" && method === "GET") return reply(200, { data: [], meta: {} });
  if (parts[0] === "api" && parts[1] === "leads" && parts.length === 2 && method === "POST") {
    const id = state.next++;
    const lead = { id: id, email: body.email, status: "active", lead_campaign_data: [] };
    state.byId[String(id)] = lead;
    state.byEmail[u.hostname + "|" + lower(body.email)] = lead;
    entry.made = id;
    return reply(200, { data: { id: id } });
  }
  if (parts[0] === "api" && parts[1] === "leads" && parts.length === 3 && method === "GET") {
    const key = decodeURIComponent(parts[2]);
    const lead = /^[0-9]+$/.test(key) ? state.byId[key] : state.byEmail[u.hostname + "|" + lower(key)];
    return lead ? reply(200, { data: lead }) : reply(404, { data: { success: false, message: "Lead not found" } });
  }
  if (parts[0] === "api" && parts[1] === "leads" && parts.length === 3 && (method === "PUT" || method === "PATCH")) return reply(200, { data: {} });
  return reply(404, { message: "not found" });
};
`;
const PRELOAD_URL = `data:text/javascript,${encodeURIComponent(PRELOAD)}`;
const LOG_FILE = join(tmpdir(), `ko-bison-log-${RUN}.jsonl`);
const planFile = (name) => join(tmpdir(), `ko-bison-plan-${RUN}-${name}.json`);
const plans = new Set();
const writePlan = (name, hosts) => {
  const f = planFile(name);
  writeFileSync(f, JSON.stringify({ hosts }));
  plans.add(f);
  return f;
};
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const logOf = (step) => readLog().filter((e) => e.step === step);
const mentions = (entries, email) => entries.filter((e) => {
  const s = JSON.stringify(e).toLowerCase();
  return s.includes(email.toLowerCase()) || s.includes(encodeURIComponent(email).toLowerCase());
});
/** Bison ids the made-up Bison gave each address in these requests. */
const madeIds = (entries) => {
  const m = new Map();
  for (const e of entries) if (e.made != null && e.body?.email) m.set(String(e.made), String(e.body.email).toLowerCase());
  return m;
};
const attachedTo = (entries, cid) => entries.filter((e) => e.method === "POST" && e.path === `/api/campaigns/${cid}/leads/attach-leads` && e.status === 200)
  .flatMap((e) => (e.body?.lead_ids ?? []).map(String));
const campaignReads = (entries, cid) => entries.filter((e) => e.method === "GET" && e.path === `/api/campaigns/${cid}`).length;

const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const WORKER_URL = pathToFileURL(WORKER).href;
const script = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));
let idBase = 100_000;

/** A child process with the made-up Bison; args after node's own. */
function child(step, args, { plan, env = {}, strip = false, timeout = 240_000 } = {}) {
  idBase += 10_000;
  const r = spawnSync(process.execPath, [...(strip ? ["--experimental-strip-types", "--no-warnings"] : []), "--import", PRELOAD_URL, ...args], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), EMAILBISON_BASE_URL: I1,
      KO_PLAN: plan, KO_LOG: LOG_FILE, KO_STEP: step, KO_ID_BASE: String(idBase), KO_PG_FROM: WORKER_URL, ...env,
    },
    encoding: "utf8",
    timeout,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, stdout: r.stdout ?? "" };
}

// ── The made-up world ────────────────────────────────────────────────────────

const ids = new Map(); // lead name -> uuid
let leadN = 0;
const leadId = (name) => {
  if (!ids.has(name)) ids.set(name, `${RUN}-0000-4000-8000-${String(++leadN).padStart(12, "0")}`);
  return ids.get(name);
};
const domainOf = (part) => `${part}-${RUN}.leads.ko.example.test`;
const emailOf = (part, name) => `zzk-${name}@${domainOf(part)}`;
const names = new Map(); // lead name -> its address

async function client(tag, { b2b = I1, b2c = null, state = "RI" } = {}) {
  await pool.query(
    `INSERT INTO client_tags (tag, group_no, b2b_instance, b2c_instance, status, client_type, name, on_groups_tab, churn_cell_state, groups_tab_read_at)
     VALUES ($1, 2, $2, $3, 'Active', 'Cleaning', $4, true, 'empty', now())`, [tag, b2b, b2c, `Made-up zzk ${tag.toLowerCase()}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, require_location) VALUES ($1, ARRAY['US'], $2::jsonb, true)`,
    [tag, JSON.stringify([{ country: "US", state }])]);
}

/** A made-up lead of part `part`; returns its id. */
async function lead(part, name, { state = "RI", esp = "Google", source = "Made-up zzk", email = null } = {}) {
  const e = email ?? emailOf(part, name);
  names.set(name, e);
  const city = state === "HI" ? "Honolulu" : "Providence";
  await pool.query(
    `INSERT INTO leads (id, email, first_name, last_name, title, company, city, state, state_code, country_code, location_status, email_type,
                        validation_status, esp, source, domain)
     VALUES ($1, $2, 'Madeup', 'Zzk', 'Owner', 'Zzk Co ' || $3, $4, $5, $5, 'US', 'resolved', 'personal', 'valid', $6, $7, $8)`,
    [leadId(name), e, name, city, state, esp, source, domainOf(part)]);
  return leadId(name);
}
const L = (name) => leadId(name);
const E = (name) => names.get(name);

/** A keep-out row (scope client unless a campaign is given), with the address in the list's form (a lead's may be in capitals). */
async function keepOut(tag, name, { inst = null, cid = null, scope = null } = {}) {
  await pool.query(
    `INSERT INTO client_keep_out (client_tag, email, instance_url, campaign_id, scope, reason, note, created_by)
     VALUES ($1, $2, $3, $4, $5, 'made-up test row', 'test-client-keep-out', $6)`,
    [tag, keepOutEmail(E(name)), inst, cid == null ? null : String(cid), scope ?? (cid != null ? "campaign" : "client"), BY]);
}

const camp = (inst, id, name) => ({ id: String(id), ...(name === undefined ? {} : { name }), instance_url: inst });
async function batch(tag, campaigns, { status = "pending", selected = null, filters = null, options = null, hoursAgo = 0, total = null, sent = null } = {}) {
  return (await one(
    `INSERT INTO push_batches (campaigns, filters, selected_ids, client_tag, status, push_options, created_at, completed_at, total, sent)
     VALUES ($1::jsonb, $2::jsonb, $3::uuid[], $4, $5, $6::jsonb, now() - $7 * interval '1 hour',
             CASE WHEN $5 = 'complete' THEN now() - $7 * interval '1 hour' END, $8, coalesce($9::int, 0))
     RETURNING id::text AS id`,
    [JSON.stringify(campaigns), filters ? JSON.stringify(filters) : null, selected, tag, status, options ? JSON.stringify(options) : null,
      hoursAgo, total, sent])).id;
}
async function item(batchId, name, { status = "pending", error = null, targets = null, attached = [], attempts = 0 } = {}) {
  await pool.query(
    `INSERT INTO push_items (batch_id, lead_id, email, status, error, target_campaigns, attached_ids, attempts)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::text[], $8)`,
    [batchId, L(name), E(name), status, error, targets ? JSON.stringify(targets) : null, attached, attempts]);
}
const itemsOf = async (batchId) => all(
  `SELECT i.lead_id::text AS lead_id, i.status, i.error, i.attempts, i.attached_ids, i.target_campaigns FROM push_items i WHERE i.batch_id = $1`, [batchId]);
const itemOf = async (batchId, name) => (await itemsOf(batchId)).find((i) => i.lead_id === L(name)) ?? null;
const batchOf = async (id) => one(`SELECT status, error, total FROM push_batches WHERE id = $1`, [id]);

/** Runs the push worker until none of these batches is open (at most `max` runs). */
async function drain(step, batchIds, { plan, env = {}, max = 6 } = {}) {
  let outText = "";
  let status = 0;
  for (let i = 0; i < max; i++) {
    const open = await one(
      `SELECT count(*)::int AS n FROM push_batches b
        WHERE b.id = ANY ($1::uuid[])
          AND (b.status IN ('pending', 'gathering') OR (b.status = 'processing' AND EXISTS (
                SELECT 1 FROM push_items i WHERE i.batch_id = b.id AND i.status IN ('pending', 'pushing'))))`, [batchIds]);
    if (open.n === 0) break;
    const r = child(step, [WORKER], {
      plan, env: { PUSH_WORKER_ONCE: "1", PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200", PUSH_POLL_MS: "200", ...env },
    });
    outText += r.out;
    status = r.status;
    if (r.status !== 0) break;
  }
  return { status, out: outText };
}

let settingsBefore = new Map();
async function setSetting(key, value) {
  if (value === null || value === undefined) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [key]);
  else {
    await pool.query(`INSERT INTO enrich_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
}

const bounceRuns = [];
/** The scratch schema part D runs the data script against as a database without 173 (views of two tables only). */
const ABSENT_SCHEMA = "zzk_keep_out_absent";
async function cleanup() {
  await pool.query(`DROP SCHEMA IF EXISTS ${ABSENT_SCHEMA} CASCADE`);
  // The swap undo's audit line names its made-up run and campaign (part X).
  await pool.query(`DELETE FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE '%the undo of 50K swap%' AND details LIKE '%ZZK5: Main one%'`);
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = ANY ($1) OR campaigns::text LIKE '%.ko.example.test%')`, [TAGS]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY ($1) OR campaigns::text LIKE '%.ko.example.test%'`, [TAGS]);
  await pool.query(`DELETE FROM campaign_cap_backlog WHERE client_tag = ANY ($1) OR instance_url LIKE '%.ko.example.test'`, [TAGS]);
  await pool.query(`DELETE FROM campaign_cap_trims WHERE client_tag = ANY ($1) OR instance_url LIKE '%.ko.example.test'
                       OR run_id IN (SELECT id FROM campaign_cap_trim_runs WHERE run_by = $2)`, [TAGS, BY]);
  await pool.query(`DELETE FROM campaign_cap_trim_runs WHERE run_by = $1`, [BY]);
  await pool.query(`DELETE FROM campaign_refill_lines WHERE run_id IN (SELECT id FROM campaign_refill_runs WHERE run_by = $1) OR client_tag = ANY ($2)`, [BY, TAGS]);
  await pool.query(`DELETE FROM campaign_refill_runs WHERE run_by = $1`, [BY]);
  await pool.query(`DELETE FROM bounce_recovery_repush WHERE instance_url LIKE '%.ko.example.test'`);
  await pool.query(`DELETE FROM bounce_recovery_bison WHERE instance_url LIKE '%.ko.example.test'`);
  await pool.query(`DELETE FROM bounce_recovery WHERE instance_url LIKE '%.ko.example.test'`);
  if (bounceRuns.length) await pool.query(`DELETE FROM bounce_recovery_runs WHERE id = ANY ($1::bigint[])`, [bounceRuns]);
  await pool.query(`DELETE FROM bison_leads WHERE instance_url LIKE '%.ko.example.test'`);
  await pool.query(`DELETE FROM client_keep_out WHERE email LIKE '%.ko.example.test' OR client_tag = ANY ($1)`, [TAGS]);
  await pool.query(`DELETE FROM leads WHERE email LIKE '%.ko.example.test'`);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = ANY ($1)`, [TAGS]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up zzk%'`, [TAGS]);
}

// ── P. The pure rules ────────────────────────────────────────────────────────

function partP() {
  section("P. The pure rules (scripts/lib/keep-out.mjs, the share settle)");
  check("the list's normal forms: a tag upper case and trimmed, an address lower case and trimmed, an install a bare domain",
    keepOutTag(" zzk1 ") === "ZZK1" && keepOutTag("") === null && keepOutEmail("  A.B@X.Example.TEST ") === "a.b@x.example.test" &&
      keepOutEmail(null) === null && keepOutInstall("https://One.KO.example.test/api/x") === I1 && keepOutInstall("") === null);
  const client1 = { client_tag: "ZZK1", email: "a@x.example.test", scope: "client", instance_url: I1, campaign_id: "7101" };
  const camp2 = { client_tag: "ZZK1", email: "a@x.example.test", scope: "campaign", instance_url: I1, campaign_id: "7102" };
  check("the reasons: 'kept out for <TAG> (client_keep_out)', and a campaign's names the campaign",
    keepOutReason(client1) === KEPT("ZZK1") && keepOutReason(camp2) === KEPT_C("7102", "ZZK1"));
  check("KEEP_OUT_REASON_RE matches both reasons alone, and nothing else",
    KEEP_OUT_REASON_RE.test(KEPT("ZZK1")) && KEEP_OUT_REASON_RE.test(KEPT_C("7102", "ZZK1")) && !KEEP_OUT_REASON_RE.test(`#7101: ${KEPT("ZZK1")}`) &&
      !KEEP_OUT_REASON_RE.test("kept out for ZZK1") && !KEEP_OUT_REASON_RE.test(CAP_REASON));
  const v = (rows, target, targetName, batchTag) => keepOutVerdict({ rows, target, targetName, batchTag })?.reason ?? null;
  check("scope client: the target campaign's name names the client (any case, spaces) -> blocked",
    v([client1], { id: "7101", instance_url: I1 }, "ZZK1: Main one", null) === KEPT("ZZK1") &&
      v([client1], { id: "9999", instance_url: I2 }, " zzk1 : another one", null) === KEPT("ZZK1"));
  check("scope client: another client's campaign is not blocked, even with the row's own campaign id (a record only)",
    v([client1], { id: "7101", instance_url: I1 }, "ZZK2: Other", null) === null && v([client1], { id: "7101", instance_url: I1 }, "ZZK2: Other", "ZZK2") === null);
  check("scope client: the batch's client blocks when the name names none (or is not known)",
    v([client1], { id: "1", instance_url: I1 }, null, " zzk1 ") === KEPT("ZZK1") && v([client1], { id: "1", instance_url: I1 }, "Generic list", "ZZK1") === KEPT("ZZK1") &&
      v([client1], { id: "1", instance_url: I1 }, "Generic list", null) === null);
  check("scope campaign: that install and id only, whatever the name or batch",
    v([camp2], { id: "7102", instance_url: I1 }, "ZZK2: Other", "ZZK3") === KEPT_C("7102", "ZZK1") &&
      v([camp2], { id: "7102", instance_url: "https://ONE.ko.example.test" }, null, null) === KEPT_C("7102", "ZZK1") &&
      v([camp2], { id: "7102", instance_url: I2 }, "ZZK1: Main", "ZZK1") === null && v([camp2], { id: "7101", instance_url: I1 }, "ZZK1: Main", "ZZK1") === null);
  check("with both rows, the campaign's reason comes first; no rows, no target or junk rows: not blocked",
    v([client1, camp2], { id: "7102", instance_url: I1 }, "ZZK1: Main two", null) === KEPT_C("7102", "ZZK1") &&
      v([], { id: "1", instance_url: I1 }, "ZZK1: X", "ZZK1") === null && v(undefined, { id: "1", instance_url: I1 }, "ZZK1: X", "ZZK1") === null &&
      v([client1], null, "ZZK1: X", "ZZK1") === null && v([null, "x", client1], { id: "1", instance_url: I1 }, "ZZK1: X", null) === KEPT("ZZK1"));
  check("nameStartsWithTag: the tag then a space, a colon or nothing, any case; never a longer tag, another client or no name",
    ["ZZK1: Main", "ZZK1 Main", "ZZK1 - Main", "ZZK1 - Google: v2", "ZZK1 Nurture: v1", " zzk1 main", "ZZK1", "ZZK1\tMain"].every((n) => nameStartsWithTag(n, " zzk1 ")) &&
      !["ZZK10: Main", "ZZK1X Main", "ZZK1-Main", "ZZK2 Main", "Main ZZK1", ""].some((n) => nameStartsWithTag(n, "ZZK1")) &&
      !nameStartsWithTag(null, "ZZK1") && !nameStartsWithTag("ZZK1 Main", null) && !nameStartsWithTag("ZZK1 Main", ""));
  check("scope client: a name the export popup reads as the client's without the 'TAG:' form ('TAG Main', 'TAG - X: y') blocks too, with no batch tag",
    ["ZZK1 Main", "ZZK1 - Main", "ZZK1 - Google: v2", "ZZK1 Nurture: v1", " zzk1 main "].every((n) => v([client1], { id: "1", instance_url: I1 }, n, null) === KEPT("ZZK1")) &&
      v([client1], { id: "1", instance_url: I1 }, "ZZK1 Main", "ZZK2") === KEPT("ZZK1"));
  check("... but never a longer tag's or another client's name, and a campaign's row is still only its campaign",
    v([client1], { id: "1", instance_url: I1 }, "ZZK10: Main", null) === null && v([client1], { id: "1", instance_url: I1 }, "ZZK1X Main", null) === null &&
      v([client1], { id: "1", instance_url: I1 }, "ZZK2 Main", "ZZK2") === null && v([camp2], { id: "7101", instance_url: I1 }, "ZZK1 Main", null) === null);
  check("keptOutForClient: a client's row for that client only; a campaign's row is not the whole client",
    keptOutForClient([client1], "zzk1")?.reason === KEPT("ZZK1") && keptOutForClient([client1], "ZZK2") === null && keptOutForClient([camp2], "ZZK1") === null &&
      keptOutForClient(null, "ZZK1") === null);
  check("keptOutSql: scope client, through (client_tag, email), both normalized",
    keptOutSql("$1", "l.email") === "EXISTS (SELECT 1 FROM client_keep_out ko WHERE ko.scope = 'client' AND ko.client_tag = upper(btrim($1)) AND ko.email = lower(btrim(l.email)))");
  const out1 = itemOutcome({ targets: [{ id: "7101" }], attached: new Set(), blocked: new Map([["7101", KEPT("ZZK1")]]) });
  const out2 = itemOutcome({ targets: [{ id: "7101" }, { id: "7111" }], attached: new Set(["7111"]), blocked: new Map([["7101", KEPT("ZZK1")]]) });
  check("the item's outcome: skipped with the reason alone; sent with the partial note when another target took it",
    out1.status === "skipped" && out1.error === KEPT("ZZK1") && out2.status === "sent" && out2.error === `partial: not added to #7101: ${KEPT("ZZK1")}`);
  check("the share settle: a keep-out skip is permanent, dropped 'kept_out' (one reason or one per campaign)",
    permanentSkipNote(KEPT("ZZK1")) === "kept_out" && permanentSkipNote(KEPT_C("7102", "ZZK1")) === "kept_out" &&
      permanentSkipNote(`#7101: ${KEPT("ZZK1")}; #7102: ${KEPT_C("7102", "ZZK1")}`) === "kept_out" &&
      permanentSkipNote(`#7101: ${KEPT("ZZK1")}; #7102: Bison: the lead is bounced in this workspace`) === "kept_out" &&
      permanentSkipNote(`#7101: ${KEPT("ZZK1")}; #7102: a made-up reason`) === null);
  check("... and the older reasons settle as before",
    permanentSkipNote("Bison refused it: x") === "bison_refused" && permanentSkipNote("already in sequence in this client's campaign \"A\" (#1)") === "in_campaign" &&
      permanentSkipNote("#1: already in sequence in this client's campaign \"A\" (#1); #2: Bison refused it: x") === "bison_refused" &&
      permanentSkipNote("ineligible per client targeting at push time") === "not_eligible" && permanentSkipNote("a made-up reason") === null);
  const ended = { status: "complete", error: null, gathered: true };
  const row = { undone: false, leadGone: false, sentElsewhere: false };
  check("the settle's outcome: left out by the gather for the keep-out list -> dropped 'kept_out', before 'already_sent' (else as before)",
    same(settleOutcome(ended, null, { ...row, keptOut: true }), { state: "dropped", note: "kept_out" }) &&
      same(settleOutcome(ended, null, { ...row, keptOut: true, sentElsewhere: true }), { state: "dropped", note: "kept_out" }) &&
      same(settleOutcome(ended, null, { ...row, sentElsewhere: true }), { state: "dropped", note: "already_sent" }) &&
      same(settleOutcome(ended, null, row), { state: "dropped", note: "not_eligible" }) &&
      same(settleOutcome(ended, null, { ...row, leadGone: true, keptOut: true }), { state: "dropped", note: "no_lead" }) &&
      same(settleOutcome(ended, { status: "skipped", error: KEPT("ZZK1") }, row), { state: "dropped", note: "kept_out" }));
  check("the share outcomes name kept_out", SHARE_OUTCOMES.includes("kept_out"));
}

// ── M. The migration ─────────────────────────────────────────────────────────

async function partM() {
  section("M. Migration 173");
  const cols = (await all(`SELECT column_name, is_nullable, data_type FROM information_schema.columns
                            WHERE table_schema = 'public' AND table_name = 'client_keep_out' ORDER BY ordinal_position`));
  check("the table's columns", same(cols.map((c) => c.column_name),
    ["id", "client_tag", "email", "instance_url", "campaign_id", "scope", "reason", "note", "created_at", "created_by"]) &&
    same(cols.filter((c) => c.is_nullable === "NO").map((c) => c.column_name), ["id", "client_tag", "email", "scope", "reason", "created_at"]), JSON.stringify(cols));
  const idx = (await all(`SELECT indexrelid::regclass::text AS n, pg_get_indexdef(indexrelid) AS d, indisunique AS u FROM pg_index
                           WHERE indrelid = 'public.client_keep_out'::regclass ORDER BY 1`));
  const d = (n) => idx.find((x) => x.n === n)?.d ?? "";
  check("the keys: (client_tag, email) for scope client, + (instance_url, campaign_id) for scope campaign; an index on email",
    /UNIQUE INDEX client_keep_out_client_key .*\(client_tag, email\) WHERE \(scope = 'client'::text\)/.test(d("client_keep_out_client_key")) &&
      /UNIQUE INDEX client_keep_out_campaign_key .*\(client_tag, email, instance_url, campaign_id\) WHERE \(scope = 'campaign'::text\)/.test(d("client_keep_out_campaign_key")) &&
      /INDEX client_keep_out_email_idx .*\(email\)$/.test(d("client_keep_out_email_idx")), JSON.stringify(idx));
  const sec = await one(`SELECT relrowsecurity AS rls,
                                has_table_privilege('anon', 'public.client_keep_out', 'SELECT,INSERT,UPDATE,DELETE') AS anon,
                                has_table_privilege('authenticated', 'public.client_keep_out', 'SELECT,INSERT,UPDATE,DELETE') AS authd
                           FROM pg_class WHERE oid = 'public.client_keep_out'::regclass`);
  check("server-only: RLS on, nothing for anon or authenticated", sec.rls === true && sec.anon === false && sec.authd === false, JSON.stringify(sec));
  const share = await one(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'lead_shares_outcome_check'`);
  const OUTCOMES_134 = ["shared", "own_topup", "filtered_inbox", "already_sent", "in_flight", "already_shared", "already_tagged", "same_install", "also_fits"];
  const outcomesOf = (def) => sorted([...new Set([...String(def ?? "").matchAll(/'([^']*)'/g)].map((m) => m[1]))]);
  check("lead_shares.outcome takes exactly 134's outcomes and kept_out, nothing else",
    same(outcomesOf(share?.d), sorted([...OUTCOMES_134, "kept_out"])), share?.d);
  const otherChecks = await all(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.lead_shares'::regclass AND contype = 'c'
                                    AND conname <> 'lead_shares_outcome_check' AND pg_get_constraintdef(oid) ~ '^CHECK \\(+outcome (= ANY|IN) '`);
  check("... and no other check lists the outcomes", otherChecks.length === 0, JSON.stringify(otherChecks));

  const c = await pool.connect();
  const code = async (sql, params) => {
    await c.query("SAVEPOINT k");
    try { await c.query(sql, params); await c.query("RELEASE SAVEPOINT k"); return "ok"; } catch (e) { await c.query("ROLLBACK TO SAVEPOINT k"); return e.code; }
  };
  const ins = (tag, email, { inst = null, cid = null, scope = "client", reason = "made-up", conflict = false } = {}) => code(
    `INSERT INTO client_keep_out (client_tag, email, instance_url, campaign_id, scope, reason) VALUES ($1, $2, $3, $4, $5, $6)${conflict ? " ON CONFLICT DO NOTHING" : ""}`,
    [tag, email, inst, cid, scope, reason]);
  try {
    await c.query("BEGIN");
    const e1 = `zzk-m1@${domainOf("m")}`;
    check("a client's row in the list's forms goes in", (await ins("ZZK1", e1, { inst: I1, cid: "7101" })) === "ok");
    check("... a second for the same client and address is refused (23505), and ON CONFLICT DO NOTHING skips it",
      (await ins("ZZK1", e1)) === "23505" && (await ins("ZZK1", e1, { conflict: true })) === "ok" &&
        Number((await c.query(`SELECT count(*) AS n FROM client_keep_out WHERE email = $1`, [e1])).rows[0].n) === 1);
    check("... another client's row for the same address goes in (per client)", (await ins("ZZK2", e1)) === "ok");
    check("a campaign's row goes in beside the client's; a second for that campaign is refused, ON CONFLICT skips it; another install's goes in",
      (await ins("ZZK1", e1, { scope: "campaign", inst: I1, cid: "7102" })) === "ok" &&
        (await ins("ZZK1", e1, { scope: "campaign", inst: I1, cid: "7102" })) === "23505" &&
        (await ins("ZZK1", e1, { scope: "campaign", inst: I1, cid: "7102", conflict: true })) === "ok" &&
        (await ins("ZZK1", e1, { scope: "campaign", inst: I2, cid: "7102" })) === "ok");
    const bad = [
      ["an address in capitals", ["ZZK1", `ZZK-M2@${domainOf("m")}`]],
      ["an address with spaces", ["ZZK1", ` zzk-m2@${domainOf("m")}`]],
      ["an empty address", ["ZZK1", ""]],
      ["a tag in lower case", ["zzk1", `zzk-m2@${domainOf("m")}`]],
      ["a tag with spaces", ["ZZK1 ", `zzk-m2@${domainOf("m")}`]],
      ["an install with its scheme", ["ZZK1", `zzk-m2@${domainOf("m")}`, { inst: `https://${I1}` }]],
      ["an install with a path", ["ZZK1", `zzk-m2@${domainOf("m")}`, { inst: `${I1}/x` }]],
      ["an install in capitals", ["ZZK1", `zzk-m2@${domainOf("m")}`, { inst: "ONE.ko.example.test" }]],
      ["a campaign id that is not a number", ["ZZK1", `zzk-m2@${domainOf("m")}`, { cid: "71a" }]],
      ["scope campaign with no campaign", ["ZZK1", `zzk-m2@${domainOf("m")}`, { scope: "campaign", inst: I1 }]],
      ["scope campaign with no install", ["ZZK1", `zzk-m2@${domainOf("m")}`, { scope: "campaign", cid: "7101" }]],
      ["another scope", ["ZZK1", `zzk-m2@${domainOf("m")}`, { scope: "everything" }]],
      ["an empty reason", ["ZZK1", `zzk-m2@${domainOf("m")}`, { reason: "  " }]],
    ];
    const got = [];
    for (const [label, args] of bad) got.push([label, await ins(...args)]);
    check("the checks refuse what is not in the list's forms (23514)", got.every(([, r]) => r === "23514"), JSON.stringify(got.filter(([, r]) => r !== "23514")));
    // White space PostgreSQL's btrim() leaves (it strips spaces only) but JavaScript's trim() strips: never stored, so
    // the push worker's lookup (keepOutEmail) and the statements' lower(btrim()) always agree on a row.
    const m3 = `zzk-m3@${domainOf("m")}`;
    const spaced = [
      ["a tab at the end", `${m3}\t`], ["a new line at the end", `${m3}\n`], ["a no-break space at the end", `${m3}\u00a0`],
      ["a byte-order mark first", `\ufeff${m3}`], ["an ideographic space at the end", `${m3}\u3000`], ["a space inside", m3.replace("@", " @")],
    ];
    const gotSpaced = [];
    for (const [label, email] of spaced) gotSpaced.push([label, await ins("ZZK1", email)]);
    for (const [label, tag] of [["a tag with a tab", "ZZK1\t"], ["a tag with a space inside", "ZZ K1"], ["a tag with a no-break space", "ZZK1\u00a0"]]) {
      gotSpaced.push([label, await ins(tag, m3)]);
    }
    check("... and white space anywhere, as JavaScript's \\s knows it (tab, new line, no-break, byte-order mark, ideographic), in the address or the tag (23514)",
      gotSpaced.every(([, r]) => r === "23514") && (await ins("ZZK1", m3)) === "ok", JSON.stringify(gotSpaced.filter(([, r]) => r !== "23514")));
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }

  // Re-running the file changes nothing. Run here inside a transaction that is rolled back (its own BEGIN, COMMIT
  // and NOTIFY lines left out), so the shared database's lead_shares check is never written by this test.
  const file = readFileSync(new URL("../supabase/migrations/173_client_keep_out.sql", import.meta.url), "utf8");
  const strip = [/^BEGIN;$/m, /^COMMIT;$/m, /^NOTIFY pgrst, 'reload schema';$/m];
  const body = strip.reduce((s, re) => s.replace(re, ""), file);
  check("(the file has one BEGIN; and one COMMIT; line and its NOTIFY, which this test leaves out)",
    strip.every((re) => re.test(file)) && !/^(BEGIN|COMMIT);$/m.test(body));
  const state = async (q) => (await q.query(
    `SELECT 'public.client_keep_out'::regclass::oid::text AS t, (SELECT count(*)::int FROM client_keep_out) AS n,
            (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'lead_shares_outcome_check') AS d`)).rows[0];
  /** The file's statements in a transaction rolled back, after `setup` (in the same transaction): the error, or null. */
  const inRollback = async (setup, after) => {
    const r = await pool.connect();
    try {
      await r.query("BEGIN");
      await r.query("SET LOCAL lock_timeout = '5s'");
      for (const s of setup) await r.query(s);
      try { await r.query(body); } catch (e) { return { error: e.message }; }
      return { error: null, ...(after ? await after(r) : {}) };
    } finally {
      await r.query("ROLLBACK").catch(() => {});
      r.release();
    }
  };
  const before = await state(pool);
  const again = await inRollback([], async (r) => ({ inside: await state(r) }));
  const afterAll = await state(pool);
  check("the file run a second time: no error, the same table, rows and share outcome check (and nothing left changed after the roll-back)",
    again.error === null && same(again.inside, before) && same(afterAll, before), again.error ?? JSON.stringify({ before, inside: again.inside, afterAll }));
  const list = (vals) => vals.map((o) => `'${o}'`).join(", ");
  const asIn134 = await inRollback([
    `ALTER TABLE lead_shares DROP CONSTRAINT lead_shares_outcome_check`,
    `ALTER TABLE lead_shares ADD CONSTRAINT lead_shares_outcome_check CHECK (outcome IN (${list(OUTCOMES_134)})) NOT VALID`,
  ], async (r) => ({ d: (await state(r)).d }));
  check("the guard: over 134's own check (production's) the file widens it to the ten",
    asIn134.error === null && same(outcomesOf(asIn134.d), sorted([...OUTCOMES_134, "kept_out"])), asIn134.error ?? asIn134.d);
  const widened = await inRollback([
    `ALTER TABLE lead_shares DROP CONSTRAINT lead_shares_outcome_check`,
    `ALTER TABLE lead_shares ADD CONSTRAINT lead_shares_outcome_check CHECK (outcome IN (${list([...OUTCOMES_134, "made_up_widened"])})) NOT VALID`,
  ]);
  const second = await inRollback([`ALTER TABLE lead_shares ADD CONSTRAINT zzk_outcome_check CHECK (outcome IN (${list(OUTCOMES_134)})) NOT VALID`]);
  check("the guard: a check another change widened stops the whole file (never narrowed), and so does a second check listing the outcomes",
    /^173: lead_shares_outcome_check is neither 134's nine outcomes nor 173's ten/.test(widened.error ?? "") &&
      /^173: another check lists lead_shares\.outcome \(zzk_outcome_check\)/.test(second.error ?? "") && same(await state(pool), before),
    JSON.stringify({ widened: widened.error, second: second.error }));
}

// ── W. The push worker ──────────────────────────────────────────────────────

const WPLAN = () => writePlan("worker", {
  [I1]: {
    key: KEYS[I1], campaigns: {
      7101: { name: "ZZK1: Main one" }, 7102: { name: "ZZK1: Main two" }, 7111: { name: "ZZK2: Other main" },
      7103: { name: "ZZK1 Main three" }, 7104: { name: "ZZK1 - Google: v2" }, 7112: { name: "ZZK2: Unreadable own", fail: true },
      7121: { name: "ZZK1: Hidden" }, 7122: { name: "ZZK1: Renamed" }, 7131: { name: "ZZK1: Unreadable", fail: true },
      7141: { name: "ZZK1: Full", total_leads: 50_000 }, 7151: { name: "ZZK1: Retry" }, 7161: { name: "ZZK1: Forbidden", fail: 403 },
    },
  },
  [I2]: { key: KEYS[I2], campaigns: { 7101: { name: "ZZK3: Main" } } },
});

async function partW() {
  section("W. scripts/push-worker.mjs end to end");
  const others = await one(
    `SELECT count(*)::int AS n FROM push_batches WHERE status IN ('pending', 'gathering', 'processing', 'scoring')
        AND NOT (client_tag = ANY ($1) OR campaigns::text LIKE '%.ko.example.test%')`, [TAGS]);
  const pushing = await one(`SELECT count(*)::int AS n FROM push_items WHERE status = 'pushing'`);
  if (others.n + pushing.n > 0) {
    check("no other push batch is open in the local database (the worker's housekeeping touches every batch)", false, `${others.n} open, ${pushing.n} pushing`);
    return;
  }
  const plan = WPLAN();
  const c1 = (id = 7101, name = "ZZK1: Main one") => camp(I1, id, name);
  const sentTo = (it, ...cids) => it?.status === "sent" && same(sorted((it.attached_ids ?? []).map(String)), sorted(cids.map(String)));

  // W1: the client's filtered push.
  for (const n of ["w1ok", "w1ko"]) await lead("w1", n);
  await keepOut("ZZK1", "w1ko");
  const b1 = await batch("ZZK1", [c1()], { filters: { emailSuffix: { include: [`@${domainOf("w1")}`] }, applyClientTargeting: "ZZK1" },
    options: { includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false } });
  const r1 = await drain("w1", [b1], { plan });
  const i1 = await itemsOf(b1);
  check("the worker ran and says it checks the list", r1.status === 0 && /keep-out list: checked per target before any Bison call/.test(r1.out), r1.out.slice(-800));
  check("W1. a client's filtered push: the kept-out lead is never gathered; the other is sent",
    i1.length === 1 && sentTo(await itemOf(b1, "w1ok"), 7101), JSON.stringify(i1));
  check("W1. ... and Bison is never asked about the kept-out lead", mentions(logOf("w1"), E("w1ko")).length === 0);

  // W2: the client's selected-ids push (no skipAlreadySent).
  for (const n of ["w2ok", "w2ko"]) await lead("w2", n);
  await keepOut("ZZK1", "w2ko");
  const b2 = await batch("ZZK1", [c1()], { selected: [L("w2ok"), L("w2ko")] });
  await drain("w2", [b2], { plan });
  const i2 = await itemsOf(b2);
  check("W2. a client's selected-ids push: the kept-out lead is never gathered; the other is sent",
    i2.length === 1 && sentTo(await itemOf(b2, "w2ok"), 7101) && mentions(logOf("w2"), E("w2ko")).length === 0, JSON.stringify(i2));

  // W3: includeAlreadyPushed.
  for (const n of ["w3ok", "w3ko", "w3sent"]) await lead("w3", n);
  await keepOut("ZZK1", "w3ko");
  const old3 = await batch("ZZK1", [c1()], { status: "complete", hoursAgo: 48 });
  await item(old3, "w3sent", { status: "sent", targets: [{ id: "7101", instance_url: I1 }], attached: ["7101"] });
  await item(old3, "w3ko", { status: "sent", targets: [{ id: "7101", instance_url: I1 }], attached: ["7101"] });
  const b3 = await batch("ZZK1", [c1()], { filters: { emailSuffix: { include: [`@${domainOf("w3")}`] }, applyClientTargeting: "ZZK1" },
    options: { includeAlreadyPushed: true, onlyNewSinceLast: false, retryFailed: false } });
  await drain("w3", [b3], { plan });
  const i3 = await itemsOf(b3);
  check("W3. includeAlreadyPushed: a lead sent before is gathered again, the kept-out lead (sent before too) never",
    sorted(i3.map((x) => x.lead_id)) + "" === sorted([L("w3ok"), L("w3sent")]) + "" && mentions(logOf("w3"), E("w3ko")).length === 0, JSON.stringify(i3));

  // W4: a push with no client tag naming the client's campaign.
  for (const n of ["w4ok", "w4ko"]) await lead("w4", n);
  await keepOut("ZZK1", "w4ko");
  const b4 = await batch(null, [c1()], { selected: [L("w4ok"), L("w4ko")] });
  const r4 = await drain("w4", [b4], { plan });
  const k4 = await itemOf(b4, "w4ko");
  check("W4. an untagged push naming the client's campaign: the kept-out lead is skipped with the reason, before any Bison call for it",
    k4?.status === "skipped" && k4.error === KEPT("ZZK1") && mentions(logOf("w4"), E("w4ko")).length === 0, JSON.stringify(k4));
  check("W4. ... the other lead is sent; the cycle's log line counts the kept-out lead",
    sentTo(await itemOf(b4, "w4ok"), 7101) && /keep-out list: 1 lead\(s\) kept out of at least one target campaign/.test(r4.out), r4.out.slice(-600));
  check("W4. ... and the campaign's stored name sufficed: no campaign read", campaignReads(logOf("w4"), 7101) === 0);

  // W4b-d: names the export popup reads as the client's without "TAG:", and a lead address in capitals.
  for (const n of ["w4b_ok", "w4b_ko", "w4c_ko"]) await lead("w4b", n);
  await lead("w4b", "w4d_mx", { email: emailOf("w4b", "w4d_mx").replace(/^zzk-w4d_mx/, "ZZK-W4D_MX") });
  for (const n of ["w4b_ko", "w4c_ko", "w4d_mx"]) await keepOut("ZZK1", n);
  const b4b = await batch(null, [camp(I1, 7103, "ZZK1 Main three")], { selected: [L("w4b_ok"), L("w4b_ko")] });
  const b4c = await batch(null, [camp(I1, 7104)], { selected: [L("w4c_ko")] });
  const b4d = await batch(null, [c1()], { selected: [L("w4d_mx")] });
  await drain("w4b", [b4b, b4c, b4d], { plan });
  const k4b = await itemOf(b4b, "w4b_ko");
  const k4c = await itemOf(b4c, "w4c_ko");
  const k4d = await itemOf(b4d, "w4d_mx");
  check("W4b. an untagged push naming the client's campaign as 'TAG Main' (no colon, as the export popup still reads it): skipped with the reason, no campaign read",
    k4b?.status === "skipped" && k4b.error === KEPT("ZZK1") && campaignReads(logOf("w4b"), 7103) === 0 && mentions(logOf("w4b"), E("w4b_ko")).length === 0 &&
      sentTo(await itemOf(b4b, "w4b_ok"), 7103), JSON.stringify(k4b));
  check("W4c. an entry with no name whose Bison name is 'TAG - X: y' (its 'TAG:' form names no client): Bison's name blocks it",
    k4c?.status === "skipped" && k4c.error === KEPT("ZZK1") && campaignReads(logOf("w4b"), 7104) >= 1 && mentions(logOf("w4b"), E("w4c_ko")).length === 0, JSON.stringify(k4c));
  check("W4d. a lead whose address we hold in capitals, its row in the list's lower case: found by the worker's lookup and skipped with the reason",
    E("w4d_mx") !== keepOutEmail(E("w4d_mx")) && k4d?.status === "skipped" && k4d.error === KEPT("ZZK1") && mentions(logOf("w4b"), E("w4d_mx")).length === 0,
    JSON.stringify(k4d));

  // W5: another client's push naming the client's campaign and its own.
  for (const n of ["w5ok", "w5ko"]) await lead("w5", n);
  await keepOut("ZZK1", "w5ko");
  const b5 = await batch("ZZK2", [c1(), camp(I1, 7111, "ZZK2: Other main")], { selected: [L("w5ok"), L("w5ko")] });
  await drain("w5", [b5], { plan });
  const k5 = await itemOf(b5, "w5ko");
  const ids5 = madeIds(logOf("w5"));
  const koBid5 = [...ids5].find(([, e]) => e === E("w5ko"))?.[0];
  check("W5. another client's push: the kept-out lead goes only to that client's own campaign, with the partial note",
    sentTo(k5, 7111) && k5.error === `partial: not added to #7101: ${KEPT("ZZK1")}`, JSON.stringify(k5));
  check("W5. ... its Bison id is never in an attach to the client's campaign; the other lead goes to both",
    Boolean(koBid5) && !attachedTo(logOf("w5"), 7101).includes(koBid5) && attachedTo(logOf("w5"), 7111).includes(koBid5) &&
      sentTo(await itemOf(b5, "w5ok"), 7101, 7111), JSON.stringify({ koBid5, a7101: attachedTo(logOf("w5"), 7101) }));
  check("W5. ... and no campaign's name is read in Bison: both entries' names give their client",
    campaignReads(logOf("w5"), 7101) === 0 && campaignReads(logOf("w5"), 7111) === 0);

  // W15: a lead with a row for one client, in another client's push to that client's own campaign, whose name Bison
  // cannot give: no name is needed (the entry's names the client), so the push is never held up by Bison.
  await lead("w15", "w15ko");
  await keepOut("ZZK1", "w15ko");
  const b15 = await batch("ZZK2", [camp(I1, 7112, "ZZK2: Unreadable own")], { selected: [L("w15ko")] });
  await drain("w15", [b15], { plan });
  check("W15. another client's own campaign, its Bison name unreadable: the lead kept out for the first client goes in, no campaign read",
    sentTo(await itemOf(b15, "w15ko"), 7112) && campaignReads(logOf("w15"), 7112) === 0, JSON.stringify(await itemOf(b15, "w15ko")));

  // W6 and W7: the batch's entry has no name, or a name of no client: Bison's name decides.
  for (const n of ["w6ok", "w6ko", "w7ok", "w7ko"]) await lead("w6", n);
  await keepOut("ZZK1", "w6ko");
  await keepOut("ZZK1", "w7ko");
  const b6 = await batch(null, [camp(I1, 7121)], { selected: [L("w6ok"), L("w6ko")] });
  const b7 = await batch(null, [camp(I1, 7122, "Generic list")], { selected: [L("w7ok"), L("w7ko")] });
  await drain("w6", [b6, b7], { plan });
  const k6 = await itemOf(b6, "w6ko");
  const k7 = await itemOf(b7, "w7ko");
  check("W6. an entry with no name: Bison's name of the campaign ('ZZK1: …') blocks it, before any call for the lead",
    k6?.status === "skipped" && k6.error === KEPT("ZZK1") && campaignReads(logOf("w6"), 7121) >= 1 && mentions(logOf("w6"), E("w6ko")).length === 0, JSON.stringify(k6));
  check("W7. an entry whose name names no client: Bison's own name blocks it too",
    k7?.status === "skipped" && k7.error === KEPT("ZZK1") && campaignReads(logOf("w6"), 7122) >= 1 && mentions(logOf("w6"), E("w7ko")).length === 0, JSON.stringify(k7));
  check("W6/W7. ... the leads with no row are sent", sentTo(await itemOf(b6, "w6ok"), 7121) && sentTo(await itemOf(b7, "w7ok"), 7122));

  // W8: scope campaign.
  for (const n of ["w8ok", "w8kc"]) await lead("w8", n);
  await keepOut("ZZK1", "w8kc", { inst: I1, cid: 7102 });
  const b8 = await batch("ZZK1", [c1(), c1(7102, "ZZK1: Main two")], { selected: [L("w8ok"), L("w8kc")] });
  await drain("w8", [b8], { plan });
  const k8 = await itemOf(b8, "w8kc");
  check("W8. scope campaign: the lead is gathered and goes to the client's other campaign, never to the one it is kept out of",
    sentTo(k8, 7101) && k8.error === `partial: not added to #7102: ${KEPT_C("7102", "ZZK1")}`, JSON.stringify(k8));
  check("W8. ... the other lead goes to both", sentTo(await itemOf(b8, "w8ok"), 7101, 7102));

  // W9: campaign ids repeat across installs.
  await lead("w9", "w9kx");
  await lead("w9", "w9ok");
  await keepOut("ZZK1", "w9kx", { inst: I2, cid: 7101 });
  const b9a = await batch("ZZK1", [c1()], { selected: [L("w9kx")] });
  const b9b = await batch("ZZK3", [camp(I2, 7101, "ZZK3: Main")], { selected: [L("w9kx"), L("w9ok")] });
  await drain("w9", [b9a, b9b], { plan });
  const k9a = await itemOf(b9a, "w9kx");
  const k9b = await itemOf(b9b, "w9kx");
  check("W9. a row for #7101 on one install never blocks #7101 on another",
    sentTo(k9a, 7101) && k9a.error === null && k9b?.status === "skipped" && k9b.error === KEPT_C("7101", "ZZK1") && sentTo(await itemOf(b9b, "w9ok"), 7101),
    JSON.stringify({ k9a, k9b }));

  // W10: the cap: a kept-out lead is never held (no hold, so no refill or swap for it).
  for (const n of ["w10ok", "w10ko"]) await lead("w10", n);
  await keepOut("ZZK1", "w10ko");
  await setSetting("campaign_cap", { enabled: true, limit: 50_000 });
  const b10 = await batch("ZZK2", [c1(7141, "ZZK1: Full")], { selected: [L("w10ok"), L("w10ko")] });
  await drain("w10", [b10], { plan });
  await setSetting("campaign_cap", settingsBefore.get("campaign_cap"));
  const k10 = await itemOf(b10, "w10ko");
  const o10 = await itemOf(b10, "w10ok");
  check("W10. into a full campaign: the kept-out lead is skipped with the keep-out reason, never the cap's (no hold)",
    k10?.status === "skipped" && k10.error === KEPT("ZZK1") && o10?.status === "skipped" && o10.error === CAP_REASON &&
      attachedTo(logOf("w10"), 7141).length === 0, JSON.stringify({ k10, o10 }));

  // W11: a retry (targets decided by an earlier attempt), as a put-back or a re-push meets it.
  for (const n of ["w11ok", "w11ko"]) await lead("w11", n);
  await keepOut("ZZK1", "w11ko");
  const b11 = await batch(null, [c1(7151, "ZZK1: Retry")], { status: "processing", total: 2 });
  for (const n of ["w11ok", "w11ko"]) await item(b11, n, { targets: [{ id: "7151", instance_url: I1 }], attempts: 1 });
  await drain("w11", [b11], { plan });
  const k11 = await itemOf(b11, "w11ko");
  check("W11. an item tried again with its targets kept: skipped with the reason; the other sent",
    k11?.status === "skipped" && k11.error === KEPT("ZZK1") && sentTo(await itemOf(b11, "w11ok"), 7151) && mentions(logOf("w11"), E("w11ko")).length === 0,
    JSON.stringify(k11));

  // W12: Bison cannot give the campaign's name: the lead is tried again, never sent.
  for (const n of ["w12ok", "w12ko"]) await lead("w12", n);
  await keepOut("ZZK1", "w12ko");
  const b12 = await batch(null, [camp(I1, 7131)], { selected: [L("w12ok"), L("w12ko")] });
  await drain("w12", [b12], { plan });
  const k12 = await itemOf(b12, "w12ko");
  check("W12. a name Bison cannot give: the kept-out lead is never attached; it fails after the usual attempts, with the reason",
    k12?.status === "failed" && k12.attempts === 3 && /^keep-out check: could not read a target campaign's name in Bison/.test(k12.error ?? "") &&
      !mentions(logOf("w12"), E("w12ko")).some((e) => e.path.includes("attach-leads") || e.path === "/api/leads"), JSON.stringify(k12));
  check("W12. ... a lead with no row needs no name and is sent", sentTo(await itemOf(b12, "w12ok"), 7131));

  // W13: the list cannot be read: nothing is pushed.
  for (const n of ["w13ok", "w13ko"]) await lead("w13", n);
  await keepOut("ZZK1", "w13ko");
  const b13 = await batch("ZZK1", [c1()], { status: "processing", total: 2 });
  for (const n of ["w13ok", "w13ko"]) await item(b13, n);
  const f13 = child("w13f", [WORKER], { plan, env: { PUSH_WORKER_ONCE: "1", PUSH_RATE: "500", PUSH_SPOT_CHECK: "0", PUSH_POLL_MS: "200", KO_PG_FAIL: "1" } });
  const i13 = await itemsOf(b13);
  check("W13. the list unreadable (a missing table): every claimed lead goes back untouched, and Bison is never called",
    f13.status === 0 && i13.length === 2 && i13.every((x) => x.status === "pending" && x.attempts === 0) && logOf("w13f").length === 0 &&
      /keep-out list: could not be read/.test(f13.out), `${JSON.stringify(i13)} ${f13.out.slice(-500)}`);
  await lead("w13", "w13g");
  await lead("w13", "w13f");
  const failEnv = { PUSH_WORKER_ONCE: "1", PUSH_RATE: "500", PUSH_SPOT_CHECK: "0", PUSH_POLL_MS: "200", KO_PG_FAIL: "1" };
  // The oldest pending batch is gathered first: the selected-ids one alone, then a filtered one made older.
  const b13g = await batch("ZZK1", [c1()], { selected: [L("w13g")] });
  const g13 = child("w13g", [WORKER], { plan, env: failEnv });
  const bg = await batchOf(b13g);
  check("W13. ... a client's selected-ids batch is not gathered while the list cannot be read: back in the queue (pending), never failed, a warning",
    g13.status === 0 && bg?.status === "pending" && bg.error === null && (await itemsOf(b13g)).length === 0 && logOf("w13g").length === 0 &&
      /keep-out list: could not be read .*went back to the queue ungathered/.test(g13.out), `${JSON.stringify(bg)} ${g13.out.slice(-500)}`);
  const b13f = await batch("ZZK1", [c1()], { filters: { emailSuffix: { include: [`@${domainOf("w13")}`] }, applyClientTargeting: "ZZK1" },
    options: { includeAlreadyPushed: false, onlyNewSinceLast: false, retryFailed: false }, hoursAgo: 1 });
  const g13f = child("w13g2", [WORKER], { plan, env: failEnv });
  const bf = await batchOf(b13f);
  check("W13. ... and a filtered one the same (its gather's statement names the list): pending, no items, nothing pushed",
    g13f.status === 0 && bf?.status === "pending" && bf.error === null && (await itemsOf(b13f)).length === 0 && (await batchOf(b13g))?.status === "pending" &&
      logOf("w13g2").length === 0 && /went back to the queue ungathered/.test(g13f.out), `${JSON.stringify([bf, await batchOf(b13g)])} ${g13f.out.slice(-400)}`);
  await drain("w13", [b13, b13g, b13f], { plan });
  check("W13. ... once it can be read, the push goes on: the kept-out lead skipped, the other sent; the batches put back are gathered and pushed",
    (await itemOf(b13, "w13ko"))?.error === KEPT("ZZK1") && sentTo(await itemOf(b13, "w13ok"), 7101) && sentTo(await itemOf(b13g, "w13g"), 7101) &&
      sentTo(await itemOf(b13f, "w13f"), 7101) && (await itemOf(b13f, "w13ko")) === null, JSON.stringify(await itemsOf(b13f)));

  // W14: Bison refuses the campaign read (403) while a lead's row needs the campaign's name: fatal for the batch, as
  // every 401/403 is (the batch 'error', the item back untouched), and the lead is never created or attached.
  await lead("w14", "w14ko");
  await keepOut("ZZK1", "w14ko");
  const b14 = await batch(null, [camp(I1, 7161)], { selected: [L("w14ko")] });
  await drain("w14", [b14], { plan });
  const k14 = await itemOf(b14, "w14ko");
  const s14 = await batchOf(b14);
  check("W14. the campaign's name refused (403): the batch ends 'error', the item back untouched, nothing created or attached",
    s14?.status === "error" && /-> 403/.test(s14.error ?? "") && k14?.status === "pending" && k14.attempts === 0 && campaignReads(logOf("w14"), 7161) >= 1 &&
      !logOf("w14").some((e) => e.path === "/api/leads" || e.path.includes("attach-leads")), JSON.stringify({ s14, k14 }));

  const log = readLog().filter((e) => e.step.startsWith("w"));
  check("W. every call carried the install's made-up key, and nothing but the made-up installs was reached",
    log.length > 0 && log.every((e) => e.status !== "refused" && e.auth === `Bearer ${KEYS[e.host]}`), JSON.stringify(log.find((e) => e.status === "refused") ?? null));
}

// ── S. The selections' statements ───────────────────────────────────────────

async function partS() {
  section("S. The selections' statements");
  const c8 = (id = 8101) => camp(I1, id, "ZZK8: Main");
  // S1 HELD_SQL.
  for (const n of ["s1ok", "s1ko"]) await lead("s1", n);
  await keepOut("ZZK8", "s1ko");
  const h1 = await batch("ZZK8", [c8()], { status: "complete", hoursAgo: 2 });
  for (const n of ["s1ok", "s1ko"]) await item(h1, n, { status: "skipped", error: CAP_REASON, targets: [{ id: "8101", instance_url: I1 }] });
  const held = (await all(HELD_SQL, ["ZZK8", CAP_REASON])).map((r) => r.lead_id);
  check("HELD_SQL (the refill's held leads): a kept-out lead's hold is never read; the other's is", same(held, [L("s1ok")]), JSON.stringify(held));

  // S2 TRIMMED_SQL.
  for (const n of ["s2ok", "s2ko"]) await lead("s2", n);
  await keepOut("ZZK8", "s2ko");
  names.set("s2x", emailOf("s2", "s2x"));
  await keepOut("ZZK8", "s2x");
  const run = (await one(`INSERT INTO campaign_cap_trim_runs (cap_limit, run_by) VALUES (50000, $1) RETURNING id`, [BY])).id;
  const trim = (await one(
    `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, client_tag, total_at_plan, planned, status, removed)
     VALUES ($1, $2, '8101', 'ZZK8', 0, 3, 'done', 3) RETURNING id`, [run, I1])).id;
  const backlog = async (name, { email = null, leadIdOf = true, bid }) => pool.query(
    `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, reason, status, removed_at)
     VALUES ($1, 'ZZK8', $2, '8101', $3, $4, $5, 'trimmed', 'waiting', now())`, [trim, I1, bid, email ?? E(name), leadIdOf ? L(name) : null]);
  await backlog("s2ok", { bid: 81001 });
  await backlog("s2ko", { bid: 81002 });
  await backlog("s2x", { bid: 81003, email: `  ${E("s2x").toUpperCase()}`, leadIdOf: false });
  const trimmed = await all(TRIMMED_SQL, ["ZZK8", [...BACKLOG_REASONS]]);
  check("TRIMMED_SQL (contacts the trim or swap took out): a kept-out contact is never read, also one we don't hold, spelled by Bison in capitals",
    same(trimmed.map((r) => r.lead_id), [L("s2ok")]), JSON.stringify(trimmed.map((r) => r.lead_id)));

  // S3 newLeadsSql.
  for (const n of ["s3ok", "s3ko"]) await lead("s3", n, { esp: null });
  await keepOut("ZZK8", "s3ko");
  const conds = (await one(`SELECT fn_lead_filter_conditions($1::jsonb) AS c`,
    [JSON.stringify({ applyClientTargeting: "ZZK8", emailSide: "b2b", emailSuffix: { include: [`@${domainOf("s3")}`] } })])).c ?? [];
  const fresh = (await all(newLeadsSql(conds, { side: "b2b" }), ["ZZK8", ["google_custom"], RETRY_DAYS, CAP_REASON, null, 100])).map((r) => r.id);
  check("newLeadsSql (the refill's new leads): never a kept-out lead", same(fresh, [L("s3ok")]), JSON.stringify(fresh));

  // S4 WAITING_NEW_SQL.
  for (const n of ["s4ok", "s4ko"]) await lead("s4", n);
  await keepOut("ZZK8", "s4ko");
  const h4 = await batch("ZZK8", [c8(8102)], { status: "complete", hoursAgo: 1, options: { source: "promote" } });
  for (const n of ["s4ok", "s4ko"]) await item(h4, n, { status: "skipped", error: CAP_REASON, targets: [{ id: "8102", instance_url: I1 }] });
  const waiting = (await all(WAITING_NEW_SQL, ["ZZK8", CAP_REASON, [...NEW_LEAD_SOURCES]])).map((r) => r.lead_id);
  check("WAITING_NEW_SQL (the swap's waiting new leads): never a kept-out lead, so no contact is taken out for one (S1's held new lead waits too)",
    same(sorted(waiting), sorted([L("s1ok"), L("s4ok")])), JSON.stringify(waiting));

  // S5 share decide and settle.
  for (const n of ["s5ok", "s5ko"]) await lead("s5", n);
  await keepOut("ZZK8", "s5ko");
  const sent5 = await batch("ZZK8", [c8()], { status: "complete", hoursAgo: 3 });
  await item(sent5, "s5ko", { status: "sent", targets: [{ id: "8101", instance_url: I1 }], attached: ["8101"] });
  const reasons = new Map((await all(reasonsSql(false), [[L("s5ok"), L("s5ko")], "ZZK8", null, randomUUID(), true])).map((r) => [r.lead_id, r.reason]));
  check("share decide: a lead the receiver keeps out is 'kept_out', before any other reason (it was sent to the receiver too); the other has none",
    reasons.get(L("s5ko")) === "kept_out" && reasons.get(L("s5ok")) === null, JSON.stringify([...reasons]));
  check("... and for another receiver it is not kept out (per client)",
    (await all(reasonsSql(false), [[L("s5ko")], "ZZK9", null, randomUUID(), true]))[0]?.reason === null);
  const bf = new Map((await all(backfillReasonsSql(false), [[L("s5ok"), L("s5ko")], "ZZK8", null])).map((r) => [r.lead_id, r.reason]));
  check("the database backfill's decide: kept_out too, first, and counted among its reasons",
    bf.get(L("s5ko")) === "kept_out" && bf.get(L("s5ok")) === null && BACKFILL_REASONS[0] === "kept_out" &&
      (await all(backfillReasonsSql(false), [[L("s5ko")], "ZZK9", null]))[0]?.reason === null, JSON.stringify([...bf]));
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const { rows: [ub] } = await c.query(
      `INSERT INTO upload_batches (uploaded_by, filename, total_rows, status, duplicate_strategy, field_mapping, source_headers, batch_type)
       VALUES (NULL, $1, 2, 'complete', 'skip', '{}'::jsonb, '[]'::jsonb, 'leads') RETURNING id::text AS id`, [`made-up zzk ${RUN}`]);
    await c.query(`INSERT INTO share_jobs (batch_id, origin_tag, state, batch_done_at) VALUES ($1, 'ZZK9', 'applied', now())`, [ub.id]);
    const pb = (await c.query(
      `INSERT INTO push_batches (campaigns, selected_ids, client_tag, status, push_options, total, completed_at)
       VALUES ($1::jsonb, $2::uuid[], 'ZZK8', 'complete', '{"source":"share","skipAlreadySent":true}'::jsonb, 1, now()) RETURNING id::text AS id`,
      [JSON.stringify([c8()]), [L("s5ok"), L("s5ko")]])).rows[0].id;
    await c.query(`INSERT INTO push_items (batch_id, lead_id, email, status, attached_ids) VALUES ($1, $2, $3, 'sent', '{8101}')`, [pb, L("s5ok"), E("s5ok")]);
    for (const n of ["s5ok", "s5ko"]) {
      await c.query(
        `INSERT INTO lead_shares (batch_id, lead_id, origin_tag, receiver_tag, outcome, applied_at, push_state, push_batch_id, pushed_at)
         VALUES ($1, $2, 'ZZK9', 'ZZK8', 'shared', now(), 'pushed', $3, now())`, [ub.id, L(n), pb]);
    }
    await c.query("SAVEPOINT s");
    let keptRow = "ok";
    try {
      await c.query(`INSERT INTO lead_shares (batch_id, lead_id, origin_tag, receiver_tag, outcome) VALUES ($1, $2, 'ZZK9', 'ZZK7', 'kept_out')`, [ub.id, L("s5ko")]);
    } catch (e) { keptRow = e.code; await c.query("ROLLBACK TO SAVEPOINT s"); }
    await c.query("SAVEPOINT t");
    let badRow = "ok";
    try {
      await c.query(`INSERT INTO lead_shares (batch_id, lead_id, origin_tag, receiver_tag, outcome) VALUES ($1, $2, 'ZZK9', 'ZZK6', 'made_up')`, [ub.id, L("s5ko")]);
    } catch (e) { badRow = e.code; await c.query("ROLLBACK TO SAVEPOINT t"); }
    check("lead_shares stores the outcome kept_out (an outcome it does not know is still refused)", keptRow === "ok" && badRow === "23514", `${keptRow} ${badRow}`);
    const rows = (await c.query(SETTLE_ROWS_SQL, [pb, "ZZK8", true])).rows;
    const byLead = new Map(rows.map((r) => [r.lead_id, r]));
    const ko = byLead.get(L("s5ko"));
    const okR = byLead.get(L("s5ok"));
    const outKo = settleOutcome({ status: "complete", error: null, gathered: true }, null,
      { undone: false, leadGone: ko?.lead_gone === true, sentElsewhere: ko?.sent_elsewhere === true, keptOut: ko?.kept_out === true });
    check("the share settle: a share the gather left out for the keep-out list reads kept_out and is dropped 'kept_out', never retried",
      ko?.kept_out === true && ko.item_status === null && same(outKo, { state: "dropped", note: "kept_out" }) && okR?.item_status === "sent" && okR.kept_out === null,
      JSON.stringify(rows));
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }

  // S6 CANDIDATES_SQL (the bounce re-push's reset contacts); one kept-out contact as Bison may spell it, in capitals
  // with padding (bounce_recovery_bison holds Bison's spelling; bounce_recovery's check keeps its own lower case).
  for (const n of ["s6ok", "s6ko", "s6kx"]) await lead("s6", n);
  await keepOut("ZZK8", "s6ko");
  await keepOut("ZZK8", "s6kx");
  const rb = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('bison_reset', 'done') RETURNING id`)).id;
  bounceRuns.push(rb);
  for (const [i, n] of ["s6ok", "s6ko", "s6kx"].entries()) {
    await pool.query(
      `INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome, status_before, status_after, changed_at)
       VALUES ($1, $2, $3, $4, 'reset', 'bounced', 'unverified', now() - interval '1 day')`, [rb, I4, 86000 + i, n === "s6kx" ? ` ${E(n).toUpperCase()}  ` : E(n)]);
  }
  const cand = new Map((await all(CANDIDATES_SQL, [I4])).map((r) => [Number(r.bison_lead_id), r.kept_out]));
  check("CANDIDATES_SQL (the bounce re-push's contacts) reads each contact's keep-out rows, any client, also for an address Bison spells in capitals with padding",
    same(cand.get(86001)?.map((k) => [k.client_tag, k.scope]), [["ZZK8", "client"]]) && same(cand.get(86000), []) &&
      same(cand.get(86002)?.map((k) => [k.client_tag, k.scope]), [["ZZK8", "client"]]), JSON.stringify([...cand]));

  // S7 the promotion and client-run read, and the read helpers.
  for (const n of ["s7ok", "s7ko", "s7kc"]) await lead("s7", n);
  await keepOut("ZZK8", "s7ko");
  await keepOut("ZZK8", "s7kc", { inst: I1, cid: 8101 });
  const kept7 = await keptOutLeadIds(pool, " zzk8 ", [L("s7ok"), L("s7ko"), L("s7kc")]);
  check("keptOutLeadIds (promotion's and client runs' drop): the client's kept-out leads only (scope client), any case of the tag",
    same([...kept7], [L("s7ko")]) && (await keptOutLeadIds(pool, "ZZK9", [L("s7ko")])).size === 0);
  const byEmail = await readKeepOut(pool, [` ${E("s7ko").toUpperCase()} `, E("s7kc"), E("s7ok")]);
  const byLead = await readKeepOutByLead(pool, [L("s7ok"), L("s7ko"), L("s7kc")]);
  check("readKeepOut and readKeepOutByLead: every row of the addresses, any scope, by the list's address and by lead",
    byEmail.size === 2 && byEmail.get(E("s7ko"))?.[0]?.scope === "client" && byEmail.get(E("s7kc"))?.[0]?.campaign_id === "8101" &&
      byLead.size === 2 && !byLead.has(L("s7ok")) && byLead.get(L("s7kc"))?.[0]?.scope === "campaign");
  let threw = null;
  try { await readKeepOut({ query: async () => { throw Object.assign(new Error("made-up: no table"), { code: "42P01" }); } }, ["a@x.example.test"]); } catch (e) { threw = e.code; }
  check("... a failed read throws (a missing table is never read as no rows)", threw === "42P01");
  check("the statement the push worker reads per cycle", KEEP_OUT_ROWS_SQL.includes("WHERE email = ANY ($1::text[])"));
}

// ── R. The refill's preview ──────────────────────────────────────────────────

async function partR() {
  section("R. scripts/campaign-refill.mjs --preview");
  // Leads in Hawaii only: no other lead of this test (or any local one) fits ZZK4's rules, so its new leads are these.
  const others = await one(`SELECT count(*)::int AS n FROM leads WHERE state_code = 'HI' AND email NOT LIKE '%.ko.example.test'`);
  check("(no other local lead is in Hawaii, ZZK4's place)", others.n === 0, String(others.n));
  for (const n of ["r_ok", "r_kc", "r_ko", "t_ok", "t_kc", "t_ko", "n_ok", "n_kc", "n_ko"]) await lead("r", n, { state: "HI", esp: null });
  // The refill's last lane (other database leads, newLeads fresh false): not new pulls, as the Email Bison copy is not.
  for (const n of ["f_ok", "f_kc", "f_ko"]) await lead("r", n, { state: "HI", esp: null, source: "Email Bison" });
  for (const n of ["r_kc", "t_kc", "n_kc", "f_kc"]) await keepOut("ZZK4", n, { inst: I1, cid: 7401 });
  for (const n of ["r_ko", "t_ko", "n_ko", "f_ko"]) await keepOut("ZZK4", n);
  const h = await batch("ZZK4", [camp(I1, 7401, "ZZK4: Main one")], { status: "complete", hoursAgo: 1 });
  for (const n of ["r_ok", "r_kc", "r_ko"]) await item(h, n, { status: "skipped", error: CAP_REASON, targets: [{ id: "7401", instance_url: I1 }] });
  const run = (await one(`INSERT INTO campaign_cap_trim_runs (cap_limit, run_by) VALUES (50000, $1) RETURNING id`, [BY])).id;
  const trim = (await one(
    `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, client_tag, total_at_plan, planned, status, removed)
     VALUES ($1, $2, '7401', 'ZZK4', 0, 3, 'done', 3) RETURNING id`, [run, I1])).id;
  for (const [i, n] of ["t_ok", "t_kc", "t_ko"].entries()) {
    await pool.query(
      `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, reason, status, removed_at)
       VALUES ($1, 'ZZK4', $2, '7401', $3, $4, $5, 'trimmed', 'waiting', now())`, [trim, I1, 74000 + i, E(n), L(n)]);
  }
  await setSetting("campaign_refill", { enabled: false, new_leads: true });
  const plan = writePlan("refill", { [I1]: { key: KEYS[I1], campaigns: { 7401: { name: "ZZK4: Main one", total_leads: 100 } } } });
  const r = child("r", [script("campaign-refill.mjs"), "--preview", "--client=ZZK4", `--by=${BY}`], { plan, env: { EMAILBISON_KEYS: JSON.stringify({ [I1]: KEYS[I1] }) } });
  await setSetting("campaign_refill", settingsBefore.get("campaign_refill"));
  const lines = await all(`SELECT l.campaign_id, l.status, l.held, l.trimmed, l.new_leads, l.waiting FROM campaign_refill_lines l
                            JOIN campaign_refill_runs r ON r.id = l.run_id WHERE r.run_by = $1 AND l.client_tag = 'ZZK4'`, [BY]);
  const line = lines.find((l) => l.campaign_id === "7401");
  const clientLine = lines.find((l) => l.campaign_id === null);
  check("the preview ran", r.status === 0 && lines.length > 0, r.out.slice(-800));
  check("R. the campaign takes the held, trimmed and new leads with no row (a new pull and one of the other leads, both lanes), nothing kept out",
    line?.status === "queued" && line.held === 1 && line.trimmed === 1 && line.new_leads === 2, JSON.stringify(line));
  check("R. ... a held or trimmed contact kept out of that campaign (scope campaign) waits, with the reason; those kept out for the client are never read",
    clientLine?.waiting?.["held: kept out of its campaign (client_keep_out)"] === 1 && clientLine.waiting["trimmed: kept out of its campaign (client_keep_out)"] === 1 &&
      Object.keys(clientLine.waiting).length === 2, JSON.stringify(clientLine));
}

// ── X. The swap's dry run ────────────────────────────────────────────────────

async function partX() {
  section("X. scripts/campaign-cap-trim.mjs --swap --dry-run and --swap-undo");
  for (const n of ["x_ok", "x_kc", "x_ko", "x_fly_ok", "x_fly_ko", "x_fly_kc"]) await lead("x", n);
  await keepOut("ZZK5", "x_kc", { inst: I1, cid: 7501 });
  await keepOut("ZZK5", "x_ko");
  await keepOut("ZZK5", "x_fly_ko");
  await keepOut("ZZK5", "x_fly_kc", { inst: I1, cid: 7501 });
  const h = await batch("ZZK5", [camp(I1, 7501, "ZZK5: Main one")], { status: "complete", hoursAgo: 1, options: { source: "promote" } });
  for (const n of ["x_ok", "x_kc", "x_ko"]) await item(h, n, { status: "skipped", error: CAP_REASON, targets: [{ id: "7501", instance_url: I1 }] });
  // New leads on their way in an open promotion push (not gathered yet), two of them kept out (queued before their row).
  const fly = await batch("ZZK5", [camp(I1, 7501, "ZZK5: Main one")], { selected: [L("x_fly_ok"), L("x_fly_ko"), L("x_fly_kc")], options: { source: "promote" } });
  const plan = writePlan("swap", { [I1]: { key: KEYS[I1], campaigns: { 7501: { name: "ZZK5: Main one", total_leads: 100 } } } });
  const r = child("x", [script("campaign-cap-trim.mjs"), "--swap", "--dry-run", "--tag=ZZK5", "--sample-pages=0", `--by=${BY}`], {
    plan, env: { EMAILBISON_KEYS: JSON.stringify({ [I1]: KEYS[I1] }) },
  });
  await pool.query(`DELETE FROM push_batches WHERE id = $1`, [fly]);
  const planId = /plan id: ([0-9a-f-]{36})/.exec(r.out)?.[1] ?? null;
  const row = planId ? await one(`SELECT waiting_new, in_flight FROM campaign_cap_trims WHERE run_id = $1 AND campaign_id = '7501'`, [planId]) : null;
  check("the dry run ran", r.status === 0 && Boolean(planId), r.out.slice(-800));
  check("X. one new lead waits for the campaign: neither the one kept out of it nor the one kept out for the client counts",
    row?.waiting_new === 1 && /#7501\s+ZZK5\s+T 100, F 1, W 1:/.test(r.out), `${JSON.stringify(row)} ${r.out.slice(-600)}`);
  check("X. ... on its way (F): only the open push's lead with no row; those it keeps out (for the client, or of that campaign) make no room",
    row?.in_flight === 1, JSON.stringify(row));
  check("X. ... the one kept out of the campaign is named among the leads not counted",
    /waiting but not counted: ZZK5: 1 kept out of the campaign it waits for \(client_keep_out\)/.test(r.out), r.out.slice(-600));

  // The swap undo: contacts a swap took out go back, except those the list keeps out (for the client, or of the campaign).
  const elsewhere = await one(
    `SELECT count(*)::int AS n FROM campaign_cap_trim_runs r JOIN campaign_cap_trims t ON t.run_id = r.id
      WHERE r.kind = 'swap' AND r.run_by IS DISTINCT FROM $1
        AND ((cardinality(t.batch_ids) > 0 AND t.placed IS NULL)
             OR EXISTS (SELECT 1 FROM campaign_cap_backlog b WHERE b.trim_id = t.id AND b.status = 'removing'))`, [BY]);
  if (elsewhere.n > 0) {
    check("(the undo settles every swap run: none but this test's may be open in the local database)", false, String(elsewhere.n));
    return;
  }
  for (const n of ["xu_ok", "xu_ko", "xu_kc"]) await lead("xu", n);
  await keepOut("ZZK5", "xu_ko");
  await keepOut("ZZK5", "xu_kc", { inst: I1, cid: 7501 });
  const swapRun = (await one(`INSERT INTO campaign_cap_trim_runs (kind, cap_limit, run_by) VALUES ('swap', 50000, $1) RETURNING id::text AS id`, [BY])).id;
  const swapTrim = (await one(
    `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, client_tag, total_at_plan, planned, status, removed)
     VALUES ($1, $2, '7501', 'ZZK5', 100, 3, 'done', 3) RETURNING id`, [swapRun, I1])).id;
  for (const [i, n] of ["xu_ok", "xu_ko", "xu_kc"].entries()) {
    await pool.query(
      `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, reason, status, removed_at)
       VALUES ($1, 'ZZK5', $2, '7501', $3, $4, $5, 'swapped', 'waiting', now())`, [swapTrim, I1, 75000 + i, E(n), L(n)]);
  }
  await setSetting("campaign_cap", { enabled: true, limit: 50_000 });
  const feed = { host: "rr.ko.example.test", key: "ko-made-up-feed-key" };
  const undoPlan = writePlan("undo", { [I1]: { key: KEYS[I1], campaigns: { 7501: { name: "ZZK5: Main one", total_leads: 100 } } } });
  writeFileSync(undoPlan, JSON.stringify({ ...JSON.parse(readFileSync(undoPlan, "utf8")), feed }));
  const u = child("xu", [script("campaign-cap-trim.mjs"), `--swap-undo=${swapRun}`, `--by=${BY}`], {
    plan: undoPlan, env: { EMAILBISON_KEYS: JSON.stringify({ [I1]: KEYS[I1] }), REPLYROUTER_URL: `https://${feed.host}`, HARD_RESET_FEED_KEY: feed.key },
  });
  await setSetting("campaign_cap", settingsBefore.get("campaign_cap"));
  const back = await all(`SELECT b.lead_id::text AS lead_id, b.status FROM campaign_cap_backlog b WHERE b.trim_id = $1`, [swapTrim]);
  const stateOfLead = (n) => back.find((b) => b.lead_id === L(n))?.status ?? null;
  const put = await all(`SELECT selected_ids::text[] AS ids, push_options->>'source' AS src FROM push_batches WHERE client_tag = 'ZZK5' AND push_options->>'swap_undo' = $1`, [swapRun]);
  check("X. the undo ran (the made-up feed: no reset running)", u.status === 0 && /undo of swap/.test(u.out), u.out.slice(-800));
  check("X. ... the contact with no row is queued back (one put-back batch of it alone); the ones kept out for the client and out of the campaign stay waiting, counted",
    stateOfLead("xu_ok") === "queued" && stateOfLead("xu_ko") === "waiting" && stateOfLead("xu_kc") === "waiting" &&
      put.length === 1 && same(put[0].ids, [L("xu_ok")]) && put[0].src === "refill" &&
      /1 contact\(s\) queued back in 1 push batch, 2 wait for room .*; 2 of those stay out: the keep-out list keeps them out \(client_keep_out\)/.test(u.out),
    `${JSON.stringify({ back, put })} ${u.out.slice(-600)}`);
  check("X. ... and the undo asked Bison and the feed only to read (no write)", logOf("xu").length > 0 && logOf("xu").every((e) => e.method === "GET"),
    JSON.stringify(logOf("xu").filter((e) => e.method !== "GET")));
}

// ── B. The bounce re-push's dry run ──────────────────────────────────────────

async function partB() {
  section("B. scripts/bounce-recovery-repush.mjs (dry run)");
  for (const n of ["b_ok", "b_ko", "b_kc"]) await lead("b", n);
  await keepOut("ZZK6", "b_ko");
  await keepOut("ZZK6", "b_kc", { inst: I3, cid: 7602 });
  const rb = (await one(`INSERT INTO bounce_recovery_runs (kind, status) VALUES ('bison_reset', 'done') RETURNING id`)).id;
  bounceRuns.push(rb);
  for (const [i, n] of ["b_ok", "b_ko", "b_kc"].entries()) {
    await pool.query(
      `INSERT INTO bounce_recovery (instance_url, email, bison_lead_id, last_reply_id, last_bounced_at, verdict, evidence, campaign_id, bison_status, address_class)
       VALUES ($1, $2, $3, $4, now() - interval '3 days', 'sender', 'test', 7601, 'bounced', 'recheck')`, [I3, E(n), 76000 + i, 76100 + i]);
    await pool.query(
      `INSERT INTO bounce_recovery_bison (run_id, instance_url, bison_lead_id, email, outcome, status_before, status_after, changed_at)
       VALUES ($1, $2, $3, $4, 'reset', 'bounced', 'unverified', now() - interval '1 day')`, [rb, I3, 76000 + i, E(n)]);
  }
  const plan = writePlan("bounce", {
    [I3]: { key: KEYS[I3], campaigns: { 7601: { name: "ZZK6: Google + Custom (Old)", total_leads: 10 }, 7602: { name: "ZZK6: Google + Custom (New)", status: "draft", total_leads: 5 } } },
  });
  const r = child("b", [script("bounce-recovery-repush.mjs"), "--install", I3, "--client", "ZZK6"], { plan, env: { EMAILBISON_KEYS: JSON.stringify({ [I3]: KEYS[I3] }) } });
  const at = r.stdout.lastIndexOf("\n{\n");
  let res = null;
  try { res = JSON.parse(r.stdout.slice(at + 1)); } catch { /* reported below */ }
  const t = res?.tallies ?? {};
  check("the dry run ran", r.status === 0 && res !== null, r.out.slice(-800));
  check("B. the contact with no row would be queued; the one kept out for the client is skipped with the reason; the one kept out of its target waits",
    t.queued === 1 && t.skipped?.["kept out for the client (client_keep_out)"] === 1 && t.waiting?.["kept out of its target campaign (client_keep_out)"] === 1 &&
      Object.keys(t.skipped ?? {}).length === 1 && Object.keys(t.waiting ?? {}).length === 1, JSON.stringify(t));
}

// ── Q. queue-repush ──────────────────────────────────────────────────────────

async function partQ() {
  section("Q. scripts/queue-repush.mts --dry");
  for (const n of ["q_ok", "q_ko"]) await lead("q", n);
  await keepOut("ZZK7", "q_ko");
  const wrong = await batch("ZZK7", [{ id: "7701", name: "ZZK7: Gmail", instance_url: I2, side: "b2c" }], { status: "complete", hoursAgo: 72, sent: 2 });
  for (const n of ["q_ok", "q_ko"]) await item(wrong, n, { status: "sent", targets: [{ id: "7701", instance_url: I2 }], attached: ["7701"] });
  await batch("ZZK7", [{ id: "7702", name: "ZZK7: Main", instance_url: I1, side: "b2b" }], { status: "complete", hoursAgo: 48 });
  const plan = writePlan("repush", { [I1]: { key: KEYS[I1], campaigns: { 7702: { name: "ZZK7: Main" } } } });
  const r = child("q", [script("queue-repush.mts"), "--tag=ZZK7", "--dry"], { plan, strip: true, env: { EMAILBISON_KEYS: JSON.stringify({ [I1]: KEYS[I1] }) } });
  check("Q. the misrouted lead with no row would be re-pushed; the kept-out one never",
    r.status === 0 && /ZZK7\/b2b: 1 lead\(s\) → 7702@one\.ko\.example\.test/.test(r.out) && /would queue 1 lead\(s\) for re-push/.test(r.out), r.out.slice(-800));
}

// ── U. The synchronous push route ────────────────────────────────────────────

async function partU() {
  section("U. POST /api/bison/push");
  for (const n of ["u_ok", "u_ko", "u_kc", "u_other", "u_c2"]) await lead("u", n);
  await keepOut("ZZK9", "u_ko");
  await keepOut("ZZK1", "u_kc", { inst: I1, cid: 7901 });
  await keepOut("ZZK2", "u_other");
  await keepOut("ZZK9", "u_c2", { inst: I1, cid: 7902 });
  const plan = writePlan("route", { [I1]: { key: KEYS[I1], campaigns: { 7901: { name: "ZZK9: Main" }, 7902: { name: "ZZK9: Unreadable", fail: true } } } });
  ROUTE_STUBS["@/lib/supabase/server"] = `export async function createClient() {
  return { auth: { getUser: async () => ({ data: { user: { id: globalThis.__routeTest.userId } } }) } };
}`;
  ROUTE_STUBS["@supabase/supabase-js"] = `export function createClient() { return globalThis.__koAdmin; }`;
  ROUTE_STUBS["@/lib/db/pool"] = `export function getPool() { return globalThis.__koPool; }`;
  const { route, call } = routeLoader(randomUUID());
  const audits = [];
  globalThis.__koPool = pool;
  globalThis.__koAdmin = {
    from(table) {
      const q = { inIds: null };
      const run = async () => {
        if (table !== "leads") return { data: [], error: null };
        const { rows } = await pool.query(
          `SELECT id::text AS id, email, first_name, last_name, title, company, notes, bison_lead_id, category, subcategory, city, state
             FROM leads WHERE id = ANY ($1::uuid[]) AND is_bounced = false AND (validation_status IN ('valid', 'catch_all') OR validation_status IS NULL)`, [q.inIds ?? []]);
        return { data: rows, error: null };
      };
      const b = {
        select() { return b; },
        eq() { return b; },
        in(_col, vals) { q.inIds = vals; return b; },
        or() { return b; },
        async single() { return table === "user_profiles" ? { data: { role: "manager" }, error: null } : { data: null, error: null }; },
        insert(row) { audits.push({ table, row }); return Promise.resolve({ data: null, error: null }); },
        then(res, rej) { return run().then(res, rej); },
      };
      return b;
    },
  };
  process.env.EMAILBISON_KEYS = JSON.stringify({ [I1]: KEYS[I1] });
  process.env.KO_PLAN = plan;
  process.env.KO_LOG = LOG_FILE;
  process.env.KO_STEP = "u";
  process.env.KO_ID_BASE = "990000";
  await import(`${PRELOAD_URL}${encodeURIComponent(`\n// in this process ${RUN}`)}`);
  try {
    const { POST } = await route("bison/push");
    const r1 = await call(POST, { body: { campaignId: 7901, campaignInstanceUrl: I1, selectedIds: [L("u_ok"), L("u_ko"), L("u_kc"), L("u_other")] } });
    const log1 = logOf("u");
    check("U. the route leaves out the lead kept out for the campaign's client (read from its name) and the one kept out of that campaign",
      r1.status === 200 && r1.body.keptOut === 2 && r1.body.attached === 2 && r1.body.total === 2, JSON.stringify(r1.body));
    check("U. ... Bison is never asked about either; the lead another client keeps out, and the lead with no row, go in",
      mentions(log1, E("u_ko")).length === 0 && mentions(log1, E("u_kc")).length === 0 && mentions(log1, E("u_ok")).length > 0 &&
        mentions(log1, E("u_other")).length > 0 && campaignReads(log1, 7901) === 1, JSON.stringify(log1.map((e) => `${e.method} ${e.path}`)));
    process.env.KO_STEP = "u2";
    const r2 = await call(POST, { body: { campaignId: 7902, campaignInstanceUrl: I1, selectedIds: [L("u_ok"), L("u_ko")] } });
    check("U. the campaign's name unreadable while a lead has a row: nothing is pushed (500), no lead is created or attached",
      r2.status === 500 && /keep-out list/.test(r2.body.error ?? "") && !logOf("u2").some((e) => e.path === "/api/leads" || e.path.includes("attach-leads")), JSON.stringify(r2.body));
    process.env.KO_STEP = "u3";
    const r3 = await call(POST, { body: { campaignId: 7901, campaignInstanceUrl: I1, selectedIds: [L("u_ok")] } });
    check("U. no lead with a row: no campaign read, the push as before (keptOut 0)",
      r3.status === 200 && r3.body.keptOut === 0 && r3.body.attached === 1 && campaignReads(logOf("u3"), 7901) === 0, JSON.stringify(r3.body));
    process.env.KO_STEP = "u4";
    const r4 = await call(POST, { body: { campaignId: 7901, campaignInstanceUrl: I1, selectedIds: [L("u_ko")] } });
    check("U. every lead kept out: 400, nothing pushed", r4.status === 400 && r4.body.keptOut === 1 && !logOf("u4").some((e) => e.path === "/api/leads"), JSON.stringify(r4.body));
    process.env.KO_STEP = "u5";
    const r5 = await call(POST, { body: { campaignId: 7902, campaignInstanceUrl: I1, selectedIds: [L("u_ok"), L("u_c2")] } });
    check("U. only a scope campaign row (for this campaign): no name read, so a name Bison cannot give holds nothing up; that lead left out, the other pushed",
      r5.status === 200 && r5.body.keptOut === 1 && r5.body.attached === 1 && campaignReads(logOf("u5"), 7902) === 0 && mentions(logOf("u5"), E("u_c2")).length === 0,
      JSON.stringify(r5.body));
    process.env.KO_STEP = "u6";
    globalThis.__koPool = {
      query: (sql, params) => (String(typeof sql === "string" ? sql : sql?.text ?? "").includes("client_keep_out")
        ? Promise.reject(Object.assign(new Error("relation \"client_keep_out\" does not exist (made-up failure)"), { code: "42P01" }))
        : pool.query(sql, params)),
    };
    let r6;
    try {
      r6 = await call(POST, { body: { campaignId: 7901, campaignInstanceUrl: I1, selectedIds: [L("u_ok")] } });
    } finally {
      globalThis.__koPool = pool;
    }
    check("U. the list unreadable (a missing table): 500, nothing pushed (no lead created or attached, not even one with no row)",
      r6.status === 500 && /keep-out list/.test(r6.body.error ?? "") && !logOf("u6").some((e) => e.path === "/api/leads" || e.path.includes("attach-leads")),
      JSON.stringify(r6.body));
    check("U. the audit line counts the leads left out", audits.some((a) => /\(2 left out: the keep-out list\)/.test(a.row?.details ?? "") && a.row?.metadata?.keptOut === 2),
      JSON.stringify(audits.map((a) => a.row?.details)));
  } finally {
    globalThis.fetch = refuse;
    for (const k of ["EMAILBISON_KEYS", "KO_PLAN", "KO_LOG", "KO_STEP", "KO_ID_BASE"]) delete process.env[k];
  }
}

// ── D. The data script ───────────────────────────────────────────────────────

async function partD() {
  section("D. scripts/client-keep-out-add.mjs");
  const addr = (n) => `zzk-d${n}@${domainOf("d")}`;
  for (const [n, bid] of [[1, 9001], [2, 9002], [3, 9003], [4, 9004]]) {
    await pool.query(`INSERT INTO bison_leads (instance_url, bison_id, email, status) VALUES ($1, $2, $3, 'active')`, [I4, bid, addr(n)]);
  }
  await lead("d", "d1", { email: addr(1) });
  await lead("d", "d2", { email: addr(2) });
  const file = join(tmpdir(), `ko-removal-log-${RUN}.jsonl`);
  writeFileSync(file, [
    JSON.stringify({ id: 9001, removed_at: "2026-12-18T10:00:00Z" }),
    JSON.stringify({ id: "9002", removed_at: "2026-12-18T10:01:00Z" }),
    JSON.stringify({ id: 9003, removed_at: "2026-12-18T10:02:00Z" }),
    JSON.stringify({ id: 9003, removed_at: "2026-12-18T10:02:00Z" }),
    JSON.stringify({ id: 9999 }),
    "not json",
    "",
  ].join("\n"));
  const run = (args, env = {}) => {
    const r = spawnSync(process.execPath, [script("client-keep-out-add.mjs"), ...args], { env: { ...process.env, DATABASE_URL: url, ...env }, encoding: "utf8", timeout: 60_000 });
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    let json = null;
    const at = (r.stdout ?? "").indexOf("{");
    if (at >= 0) { try { json = JSON.parse((r.stdout ?? "").slice(at, (r.stdout ?? "").lastIndexOf("}") + 1)); } catch { /* reported */ } }
    return { status: r.status, text, json };
  };
  const rows = async () => all(`SELECT client_tag, email, scope, instance_url, campaign_id, reason, created_by FROM client_keep_out WHERE email LIKE $1 ORDER BY email, scope`,
    [`%@${domainOf("d")}`]);
  const base = ["--tag=zzk1", `--file=${file}`, `--instance=${I4.toUpperCase()}`, "--campaign=9100", `--by=${BY}`];
  const noAddress = (t) => !/zzk-d/i.test(t) && !t.toLowerCase().includes(domainOf("d"));

  const dry = run(base);
  check("D. the dry run counts: ids (duplicates once), mapped, distinct addresses, leads we hold, already kept out; nothing written",
    dry.status === 0 && dry.json?.ids === 4 && dry.json.mapped === 3 && dry.json.unmapped === 1 && dry.json.distinctEmails === 3 && dry.json.matchingLeads === 2 &&
      dry.json.alreadyKeptOut === 0 && dry.json.toAdd === 3 && dry.json.file.duplicateIds === 1 && dry.json.file.unreadable === 1 && dry.json.file.noRemovedAt === 1 &&
      dry.json.tag === "ZZK1" && dry.json.instance === I4 && (await rows()).length === 0, dry.text.slice(-800));
  check("D. ... and prints no address", noAddress(dry.text));
  const refuse1 = run([...base, "--apply"]);
  check("D. --apply refuses while an id is not in our copy of Bison: nothing written", refuse1.status === 1 && /not in our copy of Bison/.test(refuse1.text) && (await rows()).length === 0,
    refuse1.text.slice(-400));
  const refuse2 = run([...base, "--apply", "--allow-unmapped", "--expect=2"]);
  check("D. --expect that does not match: nothing written", refuse2.status === 1 && /not the 2 --expect names/.test(refuse2.text) && (await rows()).length === 0, refuse2.text.slice(-400));
  const apply = run([...base, "--apply", "--allow-unmapped", "--expect=3", "--reason=made_up_reason"]);
  const got = await rows();
  check("D. --apply writes one client row per address, in the list's forms, with the record of the campaign, the reason and who ran it",
    apply.status === 0 && apply.json?.inserted === 3 && apply.json.onTheListNow === 3 && got.length === 3 &&
      got.every((x) => x.client_tag === "ZZK1" && x.scope === "client" && x.instance_url === I4 && x.campaign_id === "9100" && x.reason === "made_up_reason" &&
        x.created_by === BY) && same(got.map((x) => x.email), [addr(1), addr(2), addr(3)]), apply.text.slice(-600));
  check("D. ... and prints counts only", noAddress(apply.text));
  const again = run([...base, "--apply", "--allow-unmapped"]);
  check("D. run again: nothing new (ON CONFLICT DO NOTHING), all three already on the list",
    again.status === 0 && again.json?.inserted === 0 && again.json.alreadyKeptOut === 3 && again.json.onTheListNow === 3 && (await rows()).length === 3, again.text.slice(-400));
  const scoped = run([...base, "--scope=campaign", "--apply", "--allow-unmapped"]);
  check("D. --scope=campaign writes the campaign's rows beside the client's",
    scoped.status === 0 && scoped.json?.inserted === 3 && (await rows()).filter((x) => x.scope === "campaign").length === 3, scoped.text.slice(-400));
  const noCampaign = run(["--tag=ZZK1", `--file=${file}`, `--instance=${I4}`, "--scope=campaign"]);
  // An address that is never routed (TEST-NET-1, RFC 5737): even a refusal that regressed would reach nothing.
  const remote = run(base, { DATABASE_URL: "postgresql://192.0.2.1:5432/postgres" });
  const withParam = (k, v) => { const u = new URL(url); u.searchParams.set(k, v); return u.toString(); };
  const hostParam = run(base, { DATABASE_URL: withParam("host", "192.0.2.1") });
  const hostaddrParam = run(base, { DATABASE_URL: withParam("hostaddr", "192.0.2.1") });
  const unknown = run([...base, "--made-up-flag"]);
  check("D. refusals before any read: scope campaign with no campaign, a database that is not local (no --production), an unknown argument",
    noCampaign.status === 1 && /--scope=campaign needs --campaign/.test(noCampaign.text) && remote.status === 1 && /not the local database: refused/.test(remote.text) &&
      unknown.status === 1 && /unknown argument/.test(unknown.text), `${noCampaign.text} | ${remote.text} | ${unknown.text}`);
  check("D. ... and a local address whose host= (or hostaddr=) parameter names another host, which pg would connect to instead: refused",
    hostParam.status === 1 && /not the local database: refused/.test(hostParam.text) && hostaddrParam.status === 1 && /not the local database: refused/.test(hostaddrParam.text),
    `${hostParam.text} | ${hostaddrParam.text}`);

  // Ids in our copy of Bison with no address the list can hold (none, or white space inside): --apply refuses them.
  await pool.query(`INSERT INTO bison_leads (instance_url, bison_id, email, status) VALUES ($1, 9005, NULL, 'active'), ($1, 9006, $2, 'active')`,
    [I4, `zzk-d6\t6@${domainOf("d")}`]);
  const file2 = join(tmpdir(), `ko-removal-log-${RUN}-2.jsonl`);
  writeFileSync(file2, [9004, 9005, 9006].map((id) => JSON.stringify({ id, removed_at: "2026-12-18T11:00:00Z" })).join("\n"));
  const base2 = ["--tag=ZZK2", `--file=${file2}`, `--instance=${I4}`, `--by=${BY}`];
  const dry2 = run(base2);
  const refuse3 = run([...base2, "--apply"]);
  check("D. an id whose copy has no address, or one with white space inside, is counted (mappedWithoutAddress), never written; --apply refuses without --allow-unmapped",
    dry2.status === 0 && dry2.json?.mapped === 3 && dry2.json.mappedWithoutAddress === 2 && dry2.json.distinctEmails === 1 && dry2.json.unmapped === 0 &&
      refuse3.status === 1 && /2 id\(s\) are in our copy of Bison with no address the list can hold/.test(refuse3.text) &&
      (await all(`SELECT 1 FROM client_keep_out WHERE client_tag = 'ZZK2' AND email LIKE $1`, [`%@${domainOf("d")}`])).length === 0 && noAddress(dry2.text + refuse3.text),
    `${dry2.text.slice(-500)} | ${refuse3.text.slice(-300)}`);
  rmSync(file2, { force: true });

  // Before migration 173: the dry run still maps and counts (alreadyKeptOut not read); --apply refuses. Run against a
  // scratch schema that holds views of bison_leads and leads only, as the search path (PGOPTIONS): no client_keep_out.
  await pool.query(`DROP SCHEMA IF EXISTS ${ABSENT_SCHEMA} CASCADE`);
  await pool.query(`CREATE SCHEMA ${ABSENT_SCHEMA}`);
  await pool.query(`CREATE VIEW ${ABSENT_SCHEMA}.bison_leads AS SELECT * FROM public.bison_leads`);
  await pool.query(`CREATE VIEW ${ABSENT_SCHEMA}.leads AS SELECT * FROM public.leads`);
  const absentEnv = { PGOPTIONS: `-c search_path=${ABSENT_SCHEMA}` };
  const dry3 = run(base, absentEnv);
  const apply3 = run([...base, "--apply", "--allow-unmapped"], absentEnv);
  await pool.query(`DROP SCHEMA IF EXISTS ${ABSENT_SCHEMA} CASCADE`);
  check("D. before 173 is applied: the dry run maps and counts the same (ids, mapped, distinct addresses, leads we hold), alreadyKeptOut null, and says why",
    dry3.status === 0 && dry3.json?.ids === 4 && dry3.json.mapped === 3 && dry3.json.distinctEmails === 3 && dry3.json.matchingLeads === 2 &&
      dry3.json.alreadyKeptOut === null && dry3.json.toAdd === null && /^n\/a: migration 173 not applied/.test(dry3.json.listTable ?? "") &&
      /once migration 173 is applied/.test(dry3.text) && noAddress(dry3.text), dry3.text.slice(-800));
  check("D. ... and --apply refuses (apply migration 173 first)", apply3.status === 1 && /apply migration 173 first/.test(apply3.text), apply3.text.slice(-300));
  rmSync(file, { force: true });
}

// ── C. Source pins ───────────────────────────────────────────────────────────

function partC() {
  section("C. Source pins");
  const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const pw = src("scripts/push-worker.mjs");
  const gather = /async function gatherCycle\(\) \{([\s\S]*?)\n\}/.exec(pw)?.[1] ?? "";
  check("the gather leaves out the batch client's kept-out leads on both paths, written with only the names it already uses",
    /where ko\.scope = 'client' and ko\.client_tag = upper\(btrim\(\$1\)\) and ko\.email = any\(\$2::text\[\]\)/.test(gather) &&
      /ko\.scope = 'client' and ko\.client_tag = upper\(btrim\(\$\{tagLit\}\)\) and ko\.email = lower\(btrim\(l\.email\)\)/.test(gather) &&
      !/keepOutVerdict|keepOutEmail|readKeepOut|keptOutSql/.test(gather) &&
      (gather.match(/keepOutLog/g) ?? []).length === 2 && gather.includes(`if (typeof keepOutLog === "function") keepOutLog(why);`));
  check("... and a failed read of the list puts the batch back in the queue (fenced on 'gathering'), never failBatch",
    /if \(\/client_keep_out\/\.test\(msg\)\) \{\s*await pool\.query\(`update push_batches set status = 'pending' where id = \$1 and status = 'gathering'`, \[batch\.id\]\);/.test(gather) &&
      gather.indexOf("/client_keep_out/.test(msg)") < gather.indexOf("await failBatch(batch.id, `gather failed: ${msg}`);"));
  const item = /const processItem = async \(item\) => \{([\s\S]*?)\n  \};/.exec(pw)?.[1] ?? "";
  const at = (s) => item.indexOf(s);
  check("processItem checks the list after the targets are known and before the cap and the first Bison call",
    at("keepOutVerdict({ rows: koRows") > at("if (targets.length === 0)") && at("keepOutVerdict({ rows: koRows") < at("capTracker.knownFull") &&
      at("keepOutVerdict({ rows: koRows") < at("findLeadByEmail(auth, lead.email, 1)") && at("if (keptOut.has(String(t.id))) continue; // kept out above: never attached") > 0);
  const trim = src("scripts/campaign-cap-trim.mjs");
  const undo = /async function swapUndo\(\) \{([\s\S]*?)\n\}/.exec(trim)?.[1] ?? "";
  check("the swap undo checks the list once each contact's campaign is chosen",
    undo.indexOf("keepOutVerdict({ rows: keepOut.get(r.lead_id), target: t.campaign") > undo.indexOf("const t = putBackTarget(r,") && undo.includes("readKeepOutByLead("));
  for (const f of ["src/lib/companies/promote-push.ts", "src/lib/client-runs/push.ts"]) {
    const s = src(f);
    check(`${f}: kept-out leads are dropped before the push list is built`,
      /const keptOut = await keptOutLeadIds\(c, tag, (ids|leadIds)\);/.test(s) && s.indexOf("keptOut.has(") > 0 &&
        s.indexOf("keptOut.has(") < s.indexOf("else if (taken.has(") && s.indexOf("keep-out list (client_keep_out)") > 0);
  }
  const labels = src("src/lib/sharing/labels.ts");
  const types = src("src/lib/sharing/types.ts");
  check("the Sharing page names kept_out (its label, its place in the list, its drop note) and the type knows it",
    /kept_out: "On the client's keep-out list"/.test(labels) && /"own_topup", "kept_out", "filtered_inbox"/.test(labels) &&
      /kept_out: "on this client's keep-out list \(client_keep_out\)"/.test(labels) && /\| "kept_out"/.test(types));
  const settle = src("scripts/lib/share/settle.mjs");
  const settleBatch = /async function settleBatch\(pool, id, log\) \{([\s\S]*?)\n\}/.exec(settle)?.[1] ?? "";
  check("the share settle hands each row's kept_out to settleOutcome",
    settleBatch.includes("keptOut: r.kept_out === true,") && settleBatch.indexOf("keptOut: r.kept_out === true,") < settleBatch.indexOf("if (\"keep\" in o)"));
  const route = src("src/app/api/bison/push/route.ts");
  check("POST /api/bison/push checks the list after the campaign's key and before any Bison work for the leads",
    route.indexOf("readKeepOut(getPool()") > route.indexOf("if (!campaignAuth)") && route.indexOf("readKeepOut(getPool()") < route.indexOf("pushLeadsToCampaign(leads.map"));
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.client_keep_out') AS k, to_regclass('public.push_items') AS p`);
  if (!reg?.k || !reg.p) {
    console.error("Refusing to run: client_keep_out (173) or push_items is not in the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY ($1) AND (name IS NULL OR name NOT LIKE 'Made-up zzk%')`, [TAGS]);
  if (clash.length) {
    console.error(`Refusing to run: client tag(s) ${clash.map((r) => r.tag).join(", ")} exist and are not this test's.`);
    process.exit(1);
  }
  for (const k of ["campaign_cap", "campaign_refill"]) settingsBefore.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
  let cleaned = false;
  try {
    await cleanup();
    await client("ZZK1");
    await client("ZZK2");
    await client("ZZK3", { b2b: I2 });
    await client("ZZK4", { state: "HI" });
    await client("ZZK5");
    await client("ZZK6", { b2b: I3 });
    await client("ZZK7", { b2b: I1, b2c: I2 });
    await client("ZZK8");
    await client("ZZK9");
    if (want("P")) partP();
    if (want("M")) await partM();
    if (want("W")) await partW();
    if (want("S")) await partS();
    if (want("R")) await partR();
    if (want("X")) await partX();
    if (want("B")) await partB();
    if (want("Q")) await partQ();
    if (want("U")) await partU();
    if (want("D")) await partD();
    if (want("C")) partC();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      for (const [k, v] of settingsBefore) await setSetting(k, v);
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = ANY ($1))::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE '%.ko.example.test')::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = ANY ($1) OR campaigns::text LIKE '%.ko.example.test%')::int AS batches,
                (SELECT count(*) FROM client_keep_out WHERE email LIKE '%.ko.example.test' OR client_tag = ANY ($1))::int AS kept,
                (SELECT count(*) FROM bison_leads WHERE instance_url LIKE '%.ko.example.test')::int AS copies,
                (SELECT count(*) FROM campaign_cap_trim_runs WHERE run_by = $2)::int AS trims,
                (SELECT count(*) FROM campaign_refill_runs WHERE run_by = $2)::int AS refills,
                (SELECT count(*) FROM bounce_recovery_bison WHERE instance_url LIKE '%.ko.example.test')::int AS resets`, [TAGS, BY]);
      const settingsNow = new Map();
      for (const k of settingsBefore.keys()) settingsNow.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
      cleaned = Object.values(left).every((n) => n === 0) && [...settingsBefore].every(([k, v]) => same(settingsNow.get(k), v));
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call of its own", parentRefused === 0, String(parentRefused));
      const refused = readLog().filter((e) => e.status === "refused");
      check("no child reached anything but the made-up installs", refused.length === 0, JSON.stringify(refused.slice(0, 3)));
      check("everything this test made is removed and the switches are as they were", cleaned, JSON.stringify(left));
    } catch (e) {
      console.error("cleanup failed:", e?.message ?? e);
    }
    for (const f of [LOG_FILE, ...plans]) rmSync(f, { force: true });
    await pool.end().catch(() => {});
  }
  console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(counts.failed === 0 && cleaned ? 0 : 1);
}

await main();
