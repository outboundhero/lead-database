#!/usr/bin/env node
// The 50K cap, step 3: the refill (scripts/campaign-refill.mjs, its rules in
// scripts/lib/campaign-refill.mjs, migration 146), run end to end against a
// made-up Bison and a made-up ReplyRouter hard-reset feed, and its batches
// pushed by the real push worker.
//
// LOCAL DATABASE ONLY, with 145 and 146 applied: made-up clients XQ8A to XQ8G
// (named "Made-up xq8 ..."), made-up leads (xq8-…@xq8.xxtest.example and
// xq8-…@ one freemail domain), all in Wyoming, which no other local lead may
// be in; made-up pushes, trims and refill runs, all removed at the end (and
// any a cut-off run left). The switches campaign_cap, campaign_refill,
// question_variables and fit_gate are put back as they were.
//
//   node --env-file=.env.local scripts/test-campaign-refill.mjs
//
// Run it under the shared local-database lock, with no other push batch open.
// The cap is 40 here.
//
// Nothing reaches a network. The refill and the push worker run as child
// processes with fetch replaced by a made-up Bison (three installs, its state
// in a file: campaign lists, counts, leads, attaches) and a made-up ReplyRouter
// feed. Every other address is refused and counted. No real key is read.
//
//   P. the rules, one by one
//   G. the guards: off, the cap off, no feed, the lease
//   V. the preview: what it would queue, nothing queued
//   L. a live cycle: put-backs new first (held new leads, then trimmed and
//      swapped, then held reused leads), to the right campaign (an archived
//      one's to its replacement), by room (in-flight pushes counted), the
//      client's question variable, the fit gate, every line; the same day
//      again; the next day (a reset ended); a finished cycle. Before it: the
//      batch-by-batch HELD_SQL gives the old join's rows, and the backlog is
//      read by reason
//   N. the next cycle with new leads: what settled since (restored, waiting,
//      dropped), then new leads by side, bucket, rules, sent, retry window,
//      Mimecast, suppression and a per-campaign limit
//   E. end to end: the push worker takes a refill's batches (a trimmed contact
//      sent before goes back in; a bounced one is refused; one is held at the
//      cap again) and the next run settles each
//   R. --report
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { CAP_REASON } from "./lib/campaign-cap.mjs";
import { GATEWAY_BUCKETS, LEAD_BUCKETS, SEG_PATTERNS, espBucket, legacyEspBucket } from "./lib/esp-bucket.mjs";
import { copyTag } from "./lib/questions/names.mjs";
import {
  BACKLOG_REASONS, BATCH_MAX, DEFAULT_DAYS, DEFAULT_ESP_EXCLUDE, FINAL_LINE_STATUSES, HELD_SQL, NEW_PULL_DAYS, NEW_PULL_SQL, REFILL_LEASE_KEY,
  REFILL_SOURCE, RETRY_DAYS, TARGET_MARKET_COLUMNS, TRIMMED_SQL,
  batchCampaign, bucketSql, campaignSlots, chunks, cycleDate, heldIsNew, heldTargets, leadBucketSql, listInstallCampaigns, newLeadsSql, putBackTarget,
  queuedOutcome, refillPushOptions, refillSettings, roomOf, sidesOf,
} from "./lib/campaign-refill.mjs";
import { REPUSH_SOURCE } from "./lib/bounce-recovery-source.mjs";
import { ELIGIBLE } from "./lib/enrich/fit-push.mjs";

// HELD_SQL as it was before the batch-by-batch rewrite (2026-12-14): the plain
// join, kept here so the test shows the rewrite returns the same rows.
const OLD_HELD_SQL =
  `SELECT x.lead_id, x.batch_id, x.target_campaigns, x.error, x.created_at FROM (
     SELECT DISTINCT ON (i.lead_id) i.lead_id::text AS lead_id, i.batch_id::text AS batch_id, i.target_campaigns, i.error, b.created_at
       FROM push_batches b JOIN push_items i ON i.batch_id = b.id JOIN leads l ON l.id = i.lead_id
      WHERE b.client_tag = $1 AND i.status = 'skipped' AND strpos(coalesce(i.error, ''), $2) > 0 AND ${ELIGIBLE}
        AND coalesce(b.push_options->>'source', '') <> '${REPUSH_SOURCE}'
        AND NOT EXISTS (SELECT 1 FROM push_items i2 JOIN push_batches b2 ON b2.id = i2.batch_id
                         WHERE i2.lead_id = i.lead_id AND b2.client_tag = $1 AND b2.id <> b.id AND b2.created_at >= b.created_at)
      ORDER BY i.lead_id, b.created_at DESC
   ) x ORDER BY x.created_at, x.lead_id`;

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Same value with object keys in any order (jsonb keeps its own key order). */
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const sameJson = (a, b) => same(sorted(a), sorted(b));

const RUN = randomUUID().slice(0, 6);
const BY = `xq8-test-${RUN}`;
const HOST = "xq8.xxtest.example";
const B2B = "refill-b2b.xxtest.example";
const B2C = "refill-b2c.xxtest.example";
const E2E = "refill-e2e.xxtest.example";
const RRH = "rr-feed8.xxtest.example";
const RR_KEY = `xq8-made-up-feed-key-${RUN}`;
const KEYS = { [B2B]: `xq8-key-b2b-${RUN}`, [B2C]: `xq8-key-b2c-${RUN}`, [E2E]: `xq8-key-e2e-${RUN}` };
const LIMIT = 40;
const TAGS = ["XQ8A", "XQ8B", "XQ8C", "XQ8D", "XQ8E", "XQ8F", "XQ8G"];
const VAR_NAME = `xq8 hook ${RUN}`;

let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison and ReplyRouter (child process preload) ────────────────
// State in REFILL_STATE (read at start, written after every change), every
// request appended to REFILL_LOG with the step REFILL_STEP. One String.raw
// text: no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const STATE = process.env.REFILL_STATE;
const LOG = process.env.REFILL_LOG;
const STEP = process.env.REFILL_STEP || "";
const state = JSON.parse(readFileSync(STATE, "utf8"));
const save = () => writeFileSync(STATE, JSON.stringify(state));
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const camp = (id, c) => ({ id: Number(id), name: c.name, status: c.status, total_leads: c.total, total_leads_contacted: 0 });
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const auth = headers.Authorization || headers.authorization || null;
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, query: u.search };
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
    for (const id of (body && body.lead_ids) || []) {
      const k = String(id);
      if (c.members.includes(k)) continue;
      c.members.push(k);
      c.total++;
      const l = inst.leads[k];
      if (l) l.lead_campaign_data.push({ campaign_id: Number(parts[2]), status: "in_sequence", status_reason: null, emails_sent: 0, replies: 0, opens: 0, interested: false });
    }
    save();
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts.length === 2 && parts[1] === "leads" && method === "POST") {
    const id = inst.next++;
    const lead = { id: id, email: body.email, status: "unverified", lead_campaign_data: [] };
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
const STATE_FILE = join(tmpdir(), `xq8-bison-state-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `xq8-bison-log-${RUN}.jsonl`);
const REFILL = fileURLToPath(new URL("./campaign-refill.mjs", import.meta.url));
const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const logOf = (step) => readLog().filter((e) => e.step === step);
const readState = () => JSON.parse(readFileSync(STATE_FILE, "utf8"));
const editState = (fn) => { const s = readState(); fn(s); writeFileSync(STATE_FILE, JSON.stringify(s)); };
const env = (step, extra = {}) => ({
  ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS),
  REFILL_STATE: STATE_FILE, REFILL_LOG: LOG_FILE, REFILL_STEP: step, ...extra,
});
const preload = `data:text/javascript,${encodeURIComponent(PRELOAD)}`;

/** The refill as a child process. */
function refill(step, args = [], { feed = true } = {}) {
  const r = spawnSync(process.execPath, ["--import", preload, REFILL, ...args, `--by=${BY}`], {
    env: env(step, { REPLYROUTER_URL: feed ? `https://${RRH}` : "", HARD_RESET_FEED_KEY: feed ? RR_KEY : "" }),
    encoding: "utf8", timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
/** The push worker as a child process, on the end-to-end install only. */
function worker(step) {
  const r = spawnSync(process.execPath, ["--import", preload, WORKER], {
    env: env(step, {
      PUSH_WORKER_ONCE: "1", PUSH_INSTANCE: E2E, PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      REPLYROUTER_URL: "", HARD_RESET_FEED_KEY: "",
    }),
    encoding: "utf8", timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

let FREE = null;                     // a freemail domain from freemail_domains (B2C addresses)
const leadId = (n) => `${RUN}00-0000-4000-8000-${String(n).padStart(12, "0")}`;
const emailOf = (n, b2c = false) => `xq8-${RUN}-${n}@${b2c ? FREE : HOST}`;

async function client(tag, { status = "Active", b2b = B2B, b2c = B2C, type = "Cleaning", places = [{ country: "US", state: "WY" }] } = {}) {
  await pool.query(
    `INSERT INTO client_tags (tag, group_no, b2b_instance, b2c_instance, status, client_type, name, on_groups_tab, churn_cell_state, groups_tab_read_at)
     VALUES ($1, 2, $2, $3, $4, $5, $6, true, 'empty', now())`, [tag, b2b, b2c, status, type, `Made-up xq8 ${tag.toLowerCase()}`]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, require_location) VALUES ($1, ARRAY['US'], $2::jsonb, true)`,
    [tag, JSON.stringify(places)]);
}
/** A lead of ours, with a fixed id (so the order new leads are read in is known). */
async function lead(n, { b2c = false, esp = "Google", state = "WY", validation = "valid", locationStatus = "resolved", source = null } = {}) {
  await pool.query(
    `INSERT INTO leads (id, email, first_name, last_name, title, company, city, state, state_code, country_code, location_status, email_type,
                        validation_status, esp, source)
     VALUES ($1, $2, 'Madeup', 'Xq8', 'Owner', 'Xq8 Co ' || $3, 'Cheyenne', $4, $4, 'US', $5, 'personal', $6, $7, $8)`,
    [leadId(n), emailOf(n, b2c), String(n), state, locationStatus, validation, esp, source]);
  return leadId(n);
}
async function batch(tag, campaigns, { status = "complete", daysAgo = 3, options = null, selected = null } = {}) {
  return (await one(
    `INSERT INTO push_batches (campaigns, client_tag, status, push_options, selected_ids, created_at, completed_at)
     VALUES ($1::jsonb, $2, $3, $4::jsonb, $5::uuid[], now() - make_interval(days => $6), CASE WHEN $3 = 'complete' THEN now() END)
     RETURNING id`,
    [JSON.stringify(campaigns), tag, status, options ? JSON.stringify(options) : null, selected, daysAgo])).id;
}
async function item(batchId, n, { status = "sent", error = null, targets = null, b2c = false } = {}) {
  await pool.query(
    `INSERT INTO push_items (batch_id, lead_id, email, status, error, target_campaigns) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [batchId, leadId(n), emailOf(n, b2c), status, error, targets ? JSON.stringify(targets) : null]);
}
const camp = (inst, id, extra = {}) => ({ id: String(id), name: `made-up ${id}`, instance_url: inst, ...extra });
let TRIM_RUN = null;
const trimOf = new Map();
/** The trim row a backlog row hangs on (one per campaign). */
async function trimRow(tag, inst, cid) {
  const k = `${inst}#${cid}`;
  if (!trimOf.has(k)) {
    trimOf.set(k, (await one(
      `INSERT INTO campaign_cap_trims (run_id, instance_url, campaign_id, client_tag, total_at_plan, planned, status, removed)
       VALUES ($1, $2, $3, $4, 60, 20, 'done', 20) RETURNING id`, [TRIM_RUN, inst, String(cid), tag])).id);
  }
  return trimOf.get(k);
}
/** A trimmed contact waiting to go back. withLead false: the row has no lead id (found by address, or not at all). */
async function trimmed(tag, inst, cid, n, { bid = 90_000 + n, b2c = false, withLead = true } = {}) {
  return (await one(
    `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status, removed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'waiting', now() - interval '5 days') RETURNING id::text AS id`,
    [await trimRow(tag, inst, cid), tag, inst, String(cid), bid, emailOf(n, b2c), withLead ? leadId(n) : null])).id;
}
const backlog = async (n) => one(`SELECT * FROM campaign_cap_backlog WHERE email = $1 AND client_tag LIKE 'XQ8%' ORDER BY id DESC LIMIT 1`, [emailOf(n)])
  .then((r) => r ?? one(`SELECT * FROM campaign_cap_backlog WHERE email = $1 ORDER BY id DESC LIMIT 1`, [emailOf(n, true)]));
const refillBatches = (tag) => all(
  `SELECT * FROM push_batches WHERE client_tag = $1 AND push_options->>'source' = 'refill' ORDER BY created_at, id`, [tag]);
const idsOf = (b) => (b?.selected_ids ?? []).map(String);
const nsOf = (b) => idsOf(b).map((id) => Number(id.slice(-12)));
const runOf = (cycle) => one(`SELECT * FROM campaign_refill_runs WHERE cycle_date = $1 AND mode = 'live'`, [cycle]);
const linesOf = async (runId) => {
  const rows = await all(`SELECT * FROM campaign_refill_lines WHERE run_id = $1`, [runId]);
  return new Map(rows.map((r) => [`${r.client_tag}${r.campaign_id ? `#${r.campaign_id}` : ""}`, r]));
};

let settingsBefore = new Map();
const SETTING_KEYS = ["campaign_cap", "campaign_refill", "question_variables", "fit_gate"];
async function setSetting(key, value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [key]);
  else {
    await pool.query(`INSERT INTO enrich_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
}

async function cleanup() {
  const tags = TAGS;
  const batches = (await all(`SELECT id FROM push_batches WHERE client_tag = ANY ($1)`, [tags])).map((r) => r.id);
  if (batches.length) {
    await pool.query(`DELETE FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE ANY ($1::text[])`,
      [batches.map((id) => `Queued Bison push batch ${id}%`)]);
  }
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = ANY ($1))`, [tags]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM campaign_refill_lines WHERE run_id IN (SELECT id FROM campaign_refill_runs WHERE run_by LIKE 'xq8-test-%')`);
  await pool.query(`DELETE FROM campaign_refill_runs WHERE run_by LIKE 'xq8-test-%'`);
  await pool.query(`DELETE FROM campaign_cap_backlog WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM campaign_cap_trims WHERE run_id IN (SELECT id FROM campaign_cap_trim_runs WHERE run_by LIKE 'xq8-test-%')`);
  await pool.query(`DELETE FROM campaign_cap_trim_runs WHERE run_by LIKE 'xq8-test-%'`);
  await pool.query(`DELETE FROM client_question_settings WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM question_variables WHERE name LIKE 'xq8 hook %'`);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = ANY ($1)`, [tags]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up xq8%'`, [tags]);
  await pool.query(`DELETE FROM suppressed_emails WHERE email LIKE 'xq8-%'`);
  await pool.query(`DELETE FROM leads WHERE email LIKE 'xq8-%' AND (email LIKE $1 OR email LIKE $2)`, [`%@${HOST}`, `%@${FREE ?? HOST}`]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [REFILL_LEASE_KEY]);
}

// ── P. The rules ─────────────────────────────────────────────────────────────

async function partP() {
  section("P. scripts/lib/campaign-refill.mjs");
  check("refillSettings: off by default; on only with enabled true; new leads only with new_leads true; the 1st and 15th",
    same(refillSettings(null), { enabled: false, newLeads: false, days: [1, 15], maxNewPerCampaign: null }) &&
      same(refillSettings({ enabled: "true", new_leads: 1 }), { enabled: false, newLeads: false, days: [1, 15], maxNewPerCampaign: null }) &&
      same(refillSettings({ enabled: true, new_leads: true, days: [15, 1, 15, 31, 0, 2.5, "3"], max_new_per_campaign: 500 }),
        { enabled: true, newLeads: true, days: [1, 15], maxNewPerCampaign: 500 }) &&
      refillSettings({ days: [5] }).days.join() === "5" && refillSettings({ max_new_per_campaign: 0 }).maxNewPerCampaign === null &&
      same(DEFAULT_DAYS, [1, 15]));
  check("cycleDate: the latest cycle day on or before the day (UTC), across months and years",
    cycleDate("2026-12-01") === "2026-12-01" && cycleDate("2026-12-14") === "2026-12-01" && cycleDate("2026-12-15") === "2026-12-15" &&
      cycleDate("2026-12-31") === "2026-12-15" && cycleDate("2027-01-01") === "2027-01-01" && cycleDate("2027-03-10", [15]) === "2027-02-15" &&
      cycleDate("2027-01-03", [5, 20]) === "2026-12-20" && cycleDate(new Date("2026-12-16T23:59:00Z")) === "2026-12-15");

  const esps = [...new Set(["Google", "Custom", "Zoho", null, "", "Microsoft / Outlook", "Office 365", "Exchange Online", "Mimecast", "Proofpoint",
    "Barracuda", "Trend Micro Email", "Cisco IronPort", "mx layer", "Area 1 Security", "Something else", "O365",
    // Cisco and IronPort apart, values that name Microsoft and a gateway or two gateways, padding, a gateway word
    // inside another word, and every gateway word as written and in capitals.
    "Cisco", "IronPort", "Cisco Secure Email", "Yahoo", "Microsoft", "Office365", "Mimecast (Microsoft 365)", "Mimecast / Proofpoint",
    "Proofpoint + Barracuda", "Barracuda + Cisco", "Cisco + Sophos", "Sophos + Mimecast", " MIMECAST ", "Francisco Mail",
    ...SEG_PATTERNS, ...SEG_PATTERNS.map((s) => s.toUpperCase())])];
  const { rows } = await pool.query(`SELECT x.esp, ${bucketSql("x.esp")} AS bucket FROM unnest($1::text[]) WITH ORDINALITY AS x(esp, i) ORDER BY i`, [esps]);
  const bad = rows.filter((r) => r.bucket !== legacyEspBucket(r.esp));
  check("bucketSql: the database's bucket for an ESP value is exactly legacyEspBucket()'s (the rules every writer still uses)",
    rows.length === esps.length && bad.length === 0, JSON.stringify(bad));

  // leadBucketSql, the per-provider rules' SQL (TASK-5B Step 2), against espBucket(esp, side, email) on every ESP
  // value, address and side. B2C reads the address with the emailSide split's own expression, taken here from
  // the database's fn_lead_filter_conditions. That split trims nothing and lower-cases in the database, where
  // espBucket trims and lower-cases in JavaScript, so the two must read the same domain on every lead the split
  // calls B2C. Addresses padded with a tab, a newline or an NBSP, and a Turkish "İ" (JavaScript lower-cases it to
  // "i" plus a combining dot), pin that. Every freemail domain is an address too, as written and in capitals.
  const conds = (await one(`SELECT fn_lead_filter_conditions($1::jsonb) AS conds`, [JSON.stringify({ emailSide: "b2c" })]))?.conds ?? [];
  const sideConds = conds.filter((c) => String(c).includes("freemail_domains"));
  const split = /^(.+) IN \(SELECT domain FROM freemail_domains\)$/.exec(sideConds[0] ?? "")?.[1] ?? null;
  const b2cSql = leadBucketSql("b2c");
  check("leadBucketSql: B2C reads the address only through the emailSide split's own expression (fn_lead_filter_conditions), B2B only the ESP",
    sideConds.length === 1 && split !== null && b2cSql.includes(split) && !b2cSql.replaceAll(split, "").includes("l.email") &&
      !b2cSql.includes("l.esp") && leadBucketSql("b2b").includes("l.esp") && !leadBucketSql("b2b").includes("l.email"),
    JSON.stringify({ sideConds, b2cSql }));
  const NBSP = "\u00a0";
  // Freemail addresses where espBucket's trim or lower-casing could matter (b2c), and ones whose domain ends in
  // whitespace (notB2c).
  const edge = { b2c: ["\tx@gmail.com", "\nx@hotmail.co.uk", `${NBSP}x@googlemail.com`, "İx@msn.com", "X@Hotmail.Co.Uk", "x@gmail.com@ "],
    notB2c: [" x@GMAIL.com ", "x@gmail.com\t", "x@outlook.com\n", `x@gmail.com${NBSP}`, `x@live.com${NBSP}`] };
  const freemail = (await all(`SELECT domain FROM freemail_domains ORDER BY domain`)).map((r) => r.domain);
  const emails = [...new Set(["x@gmail.com", "x@googlemail.com", " GMAIL.com ", "x@outlook.com", "x@hotmail.co.uk", "x@live.com", "x@msn.com",
    "x@windowslive.com", "x@yahoo.com", "x@aol.com", "x@icloud.com", "x@acmecleaning.example", "no-at-sign", "", null, ...edge.b2c, ...edge.notB2c,
    "X@GMAİL.COM", "x@lİve.com", "x@b@gmail.com", ...freemail.flatMap((d) => [`x@${d}`, `X@${d.toUpperCase()}`])])];
  const sides = ["b2b", "b2c", null, undefined, "B2C", "x"];
  const pairs = esps.flatMap((esp) => emails.map((email) => ({ esp, email })));
  const { rows: lb } = await pool.query(
    `SELECT ${sides.map((s, k) => `${leadBucketSql(s)} AS s${k}`).join(", ")}, ${bucketSql("l.esp")} AS legacy,
            coalesce(${sideConds.length === 1 ? sideConds[0] : "false"}, false) AS b2c, ${split ?? "NULL::text"} AS domain
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS l(esp, email, i) ORDER BY l.i`,
    [pairs.map((p) => p.esp), pairs.map((p) => p.email)]);
  /** The address's domain as espBucket and sideOfEmail (scripts/lib/push-side.mjs) split it. */
  const jsDomain = (email) => String(email ?? "").toLowerCase().trim().split("@")[1] ?? "";
  const miss = { b2b: [], b2c: [], domain: [], bare: [], refine: [] };
  let b2cRows = 0;
  lb.forEach((r, i) => {
    const { esp, email } = pairs[i];
    if (r.b2c) b2cRows++;
    sides.forEach((side, k) => {
      const js = espBucket(esp, side, email);
      if (r[`s${k}`] === js) return;
      const row = { esp, email, side: side ?? String(side), sql: r[`s${k}`], js };
      if (side !== "b2c") miss.b2b.push(row);
      else if (r.b2c) miss.b2c.push(row);
      else if (email === null || email === email.trim()) miss.bare.push(row);
    });
    if (r.b2c && r.domain !== jsDomain(email)) miss.domain.push({ email, sql: r.domain, js: jsDomain(email) });
    const refines = r.legacy === "outlook" ? r.s0 === "outlook" : r.legacy === "seg" ? GATEWAY_BUCKETS.includes(r.s0) : r.s0 === "google_custom";
    if (!refines) miss.refine.push({ esp, legacy: r.legacy, b2b: r.s0 });
  });
  const b2cOf = new Map(emails.map((e, j) => [e, lb[j]?.b2c === true]));
  check("leadBucketSql(side) is espBucket(esp, side, email) on every ESP value and address, on B2B and on any side that is not \"b2c\"",
    lb.length === pairs.length && miss.b2b.length === 0, JSON.stringify(miss.b2b.slice(0, 5)));
  check("... and on B2C for every lead the emailSide split calls B2C: the same domain and the same bucket (padded and \"İ\" addresses included)",
    b2cRows > 0 && miss.b2c.length === 0 && miss.domain.length === 0, JSON.stringify([...miss.b2c, ...miss.domain].slice(0, 5)));
  check("... and on B2C for every address with nothing around it, whatever its side (a company domain, windowslive.com, no \"@\", empty, null, an \"İ\" in the domain)",
    miss.bare.length === 0, JSON.stringify(miss.bare.slice(0, 5)));
  check("the emailSide split calls B2C every freemail address, also padded at the start, in capitals, with an \"İ\" before the \"@\" or a third \"@\" part, and none whose domain ends in a space, tab, newline or NBSP (freemail_domains holds bare domains)",
    edge.b2c.every((e) => b2cOf.get(e)) && edge.notB2c.every((e) => b2cOf.get(e) === false) && freemail.every((d) => b2cOf.get(`x@${d}`) && b2cOf.get(`X@${d.toUpperCase()}`)),
    JSON.stringify([...b2cOf].filter(([e]) => [...edge.b2c, ...edge.notB2c].includes(e))));
  check("leadBucketSql(\"b2b\") refines bucketSql: outlook stays outlook, seg becomes one of the five gateway buckets, default becomes google_custom",
    miss.refine.length === 0, JSON.stringify(miss.refine.slice(0, 5)));
  check("... and these fixtures reach every lead bucket of both sides",
    LEAD_BUCKETS.b2b.every((b) => lb.some((r) => r.s0 === b)) && LEAD_BUCKETS.b2c.every((b) => lb.some((r) => r.b2c && r.s1 === b)));

  const cs = [
    { id: 1, name: "ABC: Google + Custom", status: "active", instance_url: "b.example" },
    { id: 2, name: "ABC: Outlook (x)", status: "paused", instance_url: "b.example" },
    { id: 3, name: "ABC: SEGs", status: "draft", instance_url: "b.example" },
    { id: 4, name: "ABC: SEGs (June)", status: "active", instance_url: "b.example" },
    { id: 5, name: "ABC: Gmail + Others (Nurture)", status: "active", instance_url: "b.example" },
    { id: 6, name: "ABC: Google + Custom", status: "archived", instance_url: "b.example" },
    { id: 7, name: "ABC: Bespoke ask", status: "active", instance_url: "c.example" },
    { id: 8, name: "ABC: Google", status: "active", instance_url: "z.example" },
    { id: 9, name: "ABCD: Google", status: "active", instance_url: "b.example" },
  ];
  const slots = campaignSlots(cs, { tag: "ABC", b2b: "https://b.example/", b2c: "c.example" });
  check("campaignSlots: one live main campaign per install and bucket; two = none (which one is the team's call); Nurture, archived, other installs and other clients are no slot",
    slots.get("b.example|default")?.campaign?.id === 1 && slots.get("b.example|outlook")?.campaign?.id === 2 &&
      slots.get("b.example|seg")?.campaign === null && same(slots.get("b.example|seg")?.ambiguous.map((x) => x.id), [3, 4]) &&
      slots.get("c.example|default")?.campaign?.id === 7 && slots.get("c.example|default")?.side === "b2c" && slots.size === 4);
  const byKey = new Map(cs.map((c) => [`${c.instance_url}#${c.id}`, c]));
  const ctx = { byKey, slots, sides: sidesOf({ b2b: "b.example", b2c: "c.example" }), tag: "ABC" };
  const pb = (instance_url, campaign_id) => putBackTarget({ instance_url, campaign_id }, ctx);
  check("putBackTarget: its own campaign while live; an archived one's place goes to the one live campaign of its install and bucket",
    pb("b.example", 2).campaign?.id === 2 && pb("b.example", 6).campaign?.id === 1 && pb("b.example", 6).instead === true &&
      pb("HTTPS://B.EXAMPLE/x", 1).campaign?.id === 1);
  check("... else it waits, with why: gone, two could take its place, not on the client's installs, not the client's main campaign",
    /no longer in Bison/.test(pb("b.example", 77).why) && /not on ABC's installs/.test(pb("z.example", 8).why) &&
      /not one of the client's main campaigns/.test(pb("b.example", 5).why) && /not one of the client's main campaigns/.test(pb("b.example", 9).why) &&
      /two campaigns could take its place \(#3, #4\)/.test(putBackTarget({ instance_url: "b.example", campaign_id: 30 },
        { ...ctx, byKey: new Map([...byKey, ["b.example#30", { id: 30, name: "ABC: SEGs old", status: "completed", instance_url: "b.example" }]]) }).why));
  check("heldTargets: every target for the cap reason; with several, only those the cap held; nothing without a recorded campaign",
    same(heldTargets({ error: CAP_REASON, target_campaigns: [{ id: 501, instance_url: "https://B.example" }] }), [{ id: "501", instance_url: "b.example" }]) &&
      same(heldTargets({ error: `#502: ${CAP_REASON}; #503: Bison: the lead is bounced in this workspace`,
        target_campaigns: [{ id: "502", instance_url: "b" }, { id: "503", instance_url: "b" }] }), [{ id: "502", instance_url: "b" }]) &&
      same(heldTargets({ error: CAP_REASON, target_campaigns: null }), []) && same(heldTargets({ error: "batch cancelled", target_campaigns: [{ id: 1 }] }), []) &&
      same(heldTargets({ error: CAP_REASON, target_campaigns: [{ id: "x" }, null, { id: 7, instance_url: "b" }] }), [{ id: "7", instance_url: "b" }]));
  check("roomOf: the cap minus the count minus what is on its way, never below 0",
    roomOf({ limit: 40, total: 30, inFlight: 2 }) === 8 && roomOf({ limit: 40, total: 45, inFlight: 0 }) === 0 && roomOf({ limit: 40, total: 39, inFlight: 5 }) === 0);
  const o = (batchStatus, item) => queuedOutcome({ batchStatus, item });
  check("queuedOutcome: sent = back in; held at the cap again, cancelled or a failed batch = waiting; refused = dropped with its reason; unfinished = wait",
    o("complete", { status: "sent" }).status === "restored" && o("processing", { status: "skipped", error: CAP_REASON }).status === "waiting" &&
      o("processing", { status: "skipped", error: `#9: ${CAP_REASON}` }).status === "waiting" && o("cancelled", null).status === "waiting" &&
      o("error", { status: "pending" }).status === "waiting" && o(null, null).status === "waiting" &&
      o("complete", { status: "skipped", error: "batch cancelled" }).status === "waiting" &&
      same(o("complete", { status: "skipped", error: "Bison: the lead is bounced in this workspace" }), { status: "dropped", why: "Bison: the lead is bounced in this workspace" }) &&
      o("complete", { status: "failed", error: null }).why === "the push failed" && o("processing", { status: "pending" }).status === null &&
      o("pending", null).status === null && o("scoring", null).status === null && /left it out/.test(o("processing", null).why));
  const pOpt = refillPushOptions({ kind: "putback", cycle: "2026-12-15", runId: "r" });
  const nOpt = refillPushOptions({ kind: "new", cycle: "2026-12-15", runId: "r" });
  check("a put-back batch never leaves out a lead sent to the client before; a new-leads batch does (skipAlreadySent)",
    pOpt.source === "refill" && !("skipAlreadySent" in pOpt) && nOpt.skipAlreadySent === true && pOpt.force === true && pOpt.kind === "putback" && nOpt.kind === "new");
  check("batchCampaign: the bare install, a side, and a bucket only for new leads (a put-back is never routed elsewhere by ESP)",
    same(batchCampaign({ id: 5, name: "X", instance_url: "HTTPS://A.example/" }, { side: "b2b" }), { id: "5", name: "X", instance_url: "a.example", side: "b2b" }) &&
      batchCampaign({ id: 5, instance_url: "a" }, { side: "b2c", bucket: "seg" }).bucket === "seg");
  check("heldIsNew: a hold marked new (A3), or in a promotion or swap push, is a new lead; any other is reused",
    heldIsNew({ origin: "new", src: "" }) && heldIsNew({ origin: "reused", src: "promote" }) && heldIsNew({ origin: null, src: "swap" }) &&
      !heldIsNew({ origin: "reused", src: "" }) && !heldIsNew({ origin: null, src: "refill" }) && !heldIsNew({ origin: null, src: "hard_reset" }) && !heldIsNew(null));
  check("the backlog's reasons put back are the trim's and the swap's; the refill's source is the shared label",
    same([...BACKLOG_REASONS], ["trimmed", "swapped"]) && REFILL_SOURCE === "refill" && NEW_PULL_DAYS === 30);
  check("newLeadsSql: the new-pull lane takes only A3's new pulls, the last lane only the rest, unset both (as before)",
    newLeadsSql([], { fresh: true }).includes(NEW_PULL_SQL) && newLeadsSql([], { fresh: false }).includes(`NOT coalesce(${NEW_PULL_SQL}, false)`) &&
      !newLeadsSql([]).includes(NEW_PULL_SQL) && /'email bison'/.test(NEW_PULL_SQL) && /event_type = 'created'/.test(NEW_PULL_SQL));
  check("chunks: batches of at most 25,000", BATCH_MAX === 25_000 && chunks(Array.from({ length: 50_001 }, (_, i) => i)).map((c) => c.length).join() === "25000,25000,1" && chunks([]).length === 0);
  const filtersTs = readFileSync(fileURLToPath(new URL("../src/types/filters.ts", import.meta.url)), "utf8");
  const coreTs = readFileSync(fileURLToPath(new URL("../src/lib/bison/push-batch-core.ts", import.meta.url)), "utf8");
  check("the copies match their sources: Mimecast left out by default (filters.ts), the rules kept on a batch (push-batch-core.ts)",
    filtersTs.includes(`DEFAULT_ESP_EXCLUDE: readonly string[] = ${JSON.stringify([...DEFAULT_ESP_EXCLUDE])};`) &&
      coreTs.includes(`"${TARGET_MARKET_COLUMNS}"`) && RETRY_DAYS === 30 && FINAL_LINE_STATUSES.has("queued") && !FINAL_LINE_STATUSES.has("busy"));

  const waits = [];
  const pages = { 1: { status: 429, retry: "2" }, 2: { status: 500 } };
  const calls = [];
  const fake = async (u) => {
    const page = Number(new URL(u).searchParams.get("page"));
    calls.push(page);
    const p = pages[page];
    if (p && !p.done) { p.done = true; return new Response("{}", { status: p.status, headers: p.retry ? { "retry-after": p.retry } : {} }); }
    const data = page === 1 ? Array.from({ length: 15 }, (_, i) => ({ id: i + 1 })) : page === 2 ? [{ id: 16 }] : [];
    return new Response(JSON.stringify({ data, meta: { last_page: 2 } }), { status: 200 });
  };
  const listed = await listInstallCampaigns("x.example", "k", { fetchFn: fake, gapMs: 0, sleep: async (ms) => { waits.push(ms); } });
  check("listInstallCampaigns: every page, a 429 waited out (Retry-After), a 5xx tried again, each row with its install",
    listed.length === 16 && listed.every((c) => c.instance_url === "x.example") && waits[0] === 2000 && same(calls, [1, 1, 2, 2]));
  let threw = null;
  try {
    await listInstallCampaigns("x.example", "k", { fetchFn: async () => new Response("{}", { status: 403 }), gapMs: 0, sleep: async () => {} });
  } catch (e) { threw = e.message; }
  check("... a page that cannot be read throws (a short list never passes as complete)", /campaigns page 1: HTTP 403/.test(threw ?? ""), threw);
}

// ── The made-up world ────────────────────────────────────────────────────────

async function seed() {
  const st = {
    installs: {
      [B2B]: { key: KEYS[B2B], campaigns: {}, leads: {}, byEmail: {}, next: 500_000 },
      [B2C]: { key: KEYS[B2C], campaigns: {}, leads: {}, byEmail: {}, next: 600_000 },
      [E2E]: { key: KEYS[E2E], campaigns: {}, leads: {}, byEmail: {}, next: 700_000 },
    },
    rr: { host: RRH, key: RR_KEY, resets: { XQ8B: [{ clientTag: "XQ8B", resetId: 81, kind: "hard", state: "in-progress", step: "importing" }] } },
  };
  const c = (inst, id, name, status, total) => { st.installs[inst].campaigns[String(id)] = { name, status, total, members: [] }; };
  c(B2B, 501, "XQ8A: Google + Custom (Made-up)", "active", 30);
  c(B2B, 502, "XQ8A: Outlook (Made-up)", "active", 36);
  c(B2B, 503, "XQ8A: SEGs (Made-up)", "active", 40);
  c(B2B, 504, "XQ8A: Old Google (Made-up)", "archived", 50);
  c(B2B, 505, "XQ8A: Gmail + Others (Nurture)", "active", 10);
  c(B2B, 511, "XQ8B: Google + Custom (Made-up)", "active", 40);
  c(B2B, 521, "XQ8D: Google + Custom (Made-up)", "active", 30);
  c(B2B, 531, "XQ8E: Google + Custom (March)", "active", 10);
  c(B2B, 532, "XQ8E: Google + Custom (June)", "draft", 5);
  c(B2B, 541, "XQ8G: Google + Custom (Made-up)", "active", 30);
  c(B2B, 551, "XQ8C: Google + Custom (Made-up)", "active", 30);
  for (let i = 0; i < 10; i++) c(B2B, 560 + i, `Made-up filler ${i}`, "active", 5);   // a second page of campaigns
  c(B2C, 601, "XQ8A: Google + Custom (Made-up B2C)", "active", 35);
  c(B2C, 602, "XQ8A: Outlook (Made-up B2C)", "active", 10);
  c(E2E, 701, "XQ8F: Google + Custom (Made-up)", "active", 30);
  c(E2E, 702, "XQ8F: Outlook (Made-up)", "active", 38);
  // Bison already holds the end-to-end trimmed contacts (out of their campaigns); one of them is bounced.
  for (const [n, status] of [[301, "unverified"], [302, "unverified"], [303, "bounced"], [305, "unverified"], [306, "unverified"]]) {
    const id = String(90_000 + n);
    st.installs[E2E].leads[id] = { id: Number(id), email: emailOf(n), status, lead_campaign_data: [] };
    st.installs[E2E].byEmail[emailOf(n)] = id;
  }
  writeFileSync(STATE_FILE, JSON.stringify(st));

  // XQ8A works Wyoming; the others Vermont, so their leads are never new leads for XQ8A.
  const VT = [{ country: "US", state: "VT" }];
  for (const tag of TAGS) {
    await client(tag, tag === "XQ8A" ? {} : tag === "XQ8C" ? { status: "Churned", places: VT } : tag === "XQ8F" ? { b2b: E2E, b2c: null, places: VT } : { places: VT });
  }
  TRIM_RUN = (await one(`INSERT INTO campaign_cap_trim_runs (cap_limit, run_by) VALUES (${LIMIT}, $1) RETURNING id`, [BY])).id;

  // XQ8A: trimmed contacts (each sent to the client before), held leads, leads already on their way.
  const old = await batch("XQ8A", [camp(B2B, 501)], { daysAgo: 60 });
  for (const n of [101, 102, 103, 104, 105, 106, 108, 109, 110]) { await lead(n, { esp: n >= 109 ? "Microsoft / Outlook" : "Google" }); await item(old, n); }
  for (const n of [101, 102, 103]) await trimmed("XQ8A", B2B, 501, n);
  for (const n of [104, 105]) await trimmed("XQ8A", B2B, 504, n);          // the archived campaign's: to 501
  await trimmed("XQ8A", B2B, 501, 106, { withLead: false });              // found by its address
  await trimmed("XQ8A", B2B, 501, 107, { withLead: false });              // not in the lead database
  await trimmed("XQ8A", B2B, 501, 108);                                    // already on its way (below)
  for (const n of [109, 110]) await trimmed("XQ8A", B2B, 502, n);
  for (const n of [121, 122, 123, 125, 126]) await lead(n, { esp: n === 123 ? "Microsoft / Outlook" : "Google" });
  await lead(127, { source: "Email Bison" });                              // the Email Bison copy: its hold is marked reused
  await lead(124, { b2c: true });
  const hb1 = await batch("XQ8A", [camp(B2B, 501), camp(B2B, 502), camp(B2B, 503), camp(B2B, 504)], { daysAgo: 3 });
  for (const n of [121, 122, 125]) await item(hb1, n, { status: "skipped", error: CAP_REASON, targets: [{ id: "501", instance_url: B2B }] });
  await item(hb1, 126, { status: "skipped", error: CAP_REASON, targets: [{ id: "504", instance_url: B2B }] });
  await item(hb1, 127, { status: "skipped", error: CAP_REASON, targets: [{ id: "501", instance_url: B2B }] });
  await item(hb1, 123, { status: "skipped", error: `#502: ${CAP_REASON}; #503: Bison: the lead is bounced in this workspace`,
    targets: [{ id: "502", instance_url: B2B }, { id: "503", instance_url: B2B }] });
  const rrb = await batch("XQ8A", [camp(B2C, 601)], { daysAgo: 2, options: { source: "hard_reset", reset_id: 9 } });
  await item(rrb, 124, { status: "skipped", error: CAP_REASON, targets: [{ id: "601", instance_url: B2C }], b2c: true });
  const later = await batch("XQ8A", [camp(B2B, 501)], { daysAgo: 1 });
  await item(later, 125);                                                  // held, then sent: no longer held
  const flying = await batch("XQ8A", [camp(B2B, 502)], { status: "processing", daysAgo: 0 });
  for (const n of [111, 112]) { await lead(n); await item(flying, n, { status: "pending" }); }   // 2 on their way to 502
  await batch("XQ8A", [camp(B2B, 503)], { status: "pending", daysAgo: 0, selected: [leadId(108)] });  // 108 on its way
  await batch("XQ8A", [camp(B2C, 602)], { status: "pending", daysAgo: 0 });                           // a filters push: 602 busy

  // XQ8C (churned) has a trimmed contact waiting; XQ8D sends a question variable; XQ8G is under the fit gate.
  await lead(141, { state: "VT" });
  await trimmed("XQ8C", B2B, 551, 141, { bid: 91_141 });
  for (const n of [131, 132, 151]) await lead(n, { state: "VT" });
  await trimmed("XQ8D", B2B, 521, 131);
  await trimmed("XQ8D", B2B, 521, 132);
  const v = await one(`INSERT INTO question_variables (name, created_for_tag) VALUES ($1, 'XQ8D') RETURNING id`, [VAR_NAME]);
  await pool.query(`INSERT INTO client_question_settings (client_tag, variable_id) VALUES ('XQ8D', $1)`, [v.id]);
  await pool.query(`INSERT INTO lead_question_values (variable_id, lead_id, status, value, prompt_version) VALUES ($1, $2, 'done', 'a made-up hook', 1)`,
    [v.id, leadId(131)]);
  await trimmed("XQ8G", B2B, 541, 151, { bid: 91_151 });
  await setSetting("question_variables", { ...(settingsBefore.get("question_variables") ?? {}), enabled: true, tags: ["XQ8D"] });
  const fit = settingsBefore.get("fit_gate") ?? {};
  await setSetting("fit_gate", { ...fit, enabled: true, tags: ["XQ8G"], client_types: [...new Set([...(fit.client_types ?? []), "Cleaning"])], require_scored: true });
  return { varId: v.id };
}

// ── G. The guards ────────────────────────────────────────────────────────────

async function partG() {
  section("G. The guards");
  await setSetting("campaign_refill", null);
  await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
  const g1 = refill("G1", ["--today=2026-12-15"]);
  const nRuns = async () => (await one(`SELECT count(*)::int AS n FROM campaign_refill_runs WHERE run_by = $1`, [BY])).n;
  check("G1: switched off (no row), the daily run settles what it queued before and does nothing more",
    g1.status === 0 && /the refill is off/.test(g1.out) && (await nRuns()) === 0 && logOf("G1").length === 0 && (await refillBatches("XQ8A")).length === 0, g1.out);
  await setSetting("campaign_refill", { enabled: true });
  await setSetting("campaign_cap", { enabled: false, limit: LIMIT });
  const g2 = refill("G2", ["--today=2026-12-15"]);
  check("G2: the cap off = nothing refilled (the push guard is what keeps a campaign at the cap)",
    g2.status === 0 && /the 50K cap is off/.test(g2.out) && (await nRuns()) === 0 && logOf("G2").length === 0, g2.out);
  await setSetting("campaign_cap", { enabled: true, limit: LIMIT });
  const g3 = refill("G3", ["--today=2026-12-15"], { feed: false });
  check("G3: no hard-reset feed = refused, a red run (exit 1), nothing read or queued",
    g3.status === 1 && /HARD_RESET_FEED_KEY/.test(g3.out) && (await nRuns()) === 0 && logOf("G3").length === 0, g3.out);
  await pool.query(`INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '10 minutes')`, [REFILL_LEASE_KEY, randomUUID()]);
  const g4 = refill("G4", ["--today=2026-12-15"]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [REFILL_LEASE_KEY]);
  check("G4: another run holding the lease = this one exits quietly", g4.status === 0 && /holds the lease/.test(g4.out) && (await nRuns()) === 0, g4.out);
}

// ── V. The preview ───────────────────────────────────────────────────────────

async function partV() {
  section("V. The preview");
  await setSetting("campaign_refill", null);   // a preview needs no switch
  const v = refill("V1", ["--preview", "--today=2026-12-15"]);
  const run = await one(`SELECT * FROM campaign_refill_runs WHERE run_by = $1 AND mode = 'preview'`, [BY]);
  const lines = run ? await linesOf(run.id) : new Map();
  check("V1: a preview with the switch off writes what it would queue, per campaign",
    v.status === 0 && run && run.finished_at && lines.get("XQ8A#501")?.status === "queued" && lines.get("XQ8A#501")?.trimmed === 6 &&
      lines.get("XQ8A#501")?.held === 4 && lines.get("XQ8A#503")?.status === "full" && /would queue/.test(v.out), v.out);
  check("... and queues nothing, marks nothing, takes no lease",
    (await all(`SELECT 1 FROM push_batches WHERE push_options->>'source' = 'refill' AND client_tag = ANY ($1)`, [TAGS])).length === 0 &&
      (await all(`SELECT 1 FROM campaign_cap_backlog WHERE client_tag = ANY ($1) AND status <> 'waiting'`, [TAGS])).length === 0 &&
      (await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1`, [REFILL_LEASE_KEY])).n === 0);
}

// ── H. The held leads and the backlog, as the refill reads them ──────────────

async function partH() {
  section("H. HELD_SQL batch by batch, and the backlog by reason");
  const strip = (rows) => rows.map((r) => ({ lead_id: r.lead_id, batch_id: r.batch_id, target_campaigns: r.target_campaigns, error: r.error,
    created_at: new Date(r.created_at).toISOString() }));
  let alike = true;
  const detail = [];
  for (const tag of TAGS) {
    const now = await all(HELD_SQL, [tag, CAP_REASON]);
    const was = await all(OLD_HELD_SQL, [tag, CAP_REASON]);
    if (!same(strip(now), strip(was))) { alike = false; detail.push([tag, strip(now).length, strip(was).length]); }
  }
  const a = await all(HELD_SQL, ["XQ8A", CAP_REASON]);
  check("the rewritten HELD_SQL returns the old join's rows, in the same order, for every client of the test",
    alike && a.length >= 6, JSON.stringify(detail));
  const marks = Object.fromEntries(a.map((r) => [Number(r.lead_id.slice(-12)), heldIsNew(r) ? "new" : "reused"]));
  check("... with each hold's A3 mark and its batch's source: a fresh pull's hold is new, the Email Bison copy's reused",
    marks[121] === "new" && marks[126] === "new" && marks[127] === "reused" && a.every((r) => "origin" in r && "src" in r), JSON.stringify(marks));
  const swapped = (await one(
    `INSERT INTO campaign_cap_backlog (trim_id, client_tag, instance_url, campaign_id, bison_lead_id, email, lead_id, status, reason, removed_at)
     VALUES ($1, 'XQ8A', $2, '501', 99999, $3, $4, 'waiting', 'swapped', now()) RETURNING id::text AS id`,
    [await trimRow("XQ8A", B2B, 501), B2B, emailOf(108), leadId(108)])).id;
  const both = (await all(TRIMMED_SQL, ["XQ8A", [...BACKLOG_REASONS]])).map((r) => r.id);
  const trimmedOnly = (await all(TRIMMED_SQL, ["XQ8A", ["trimmed"]])).map((r) => r.id);
  await pool.query(`DELETE FROM campaign_cap_backlog WHERE id = $1`, [swapped]);
  check("TRIMMED_SQL reads the backlog by reason: a swapped contact is put back with the trimmed ones, and only the reasons named",
    both.includes(swapped) && !trimmedOnly.includes(swapped) && both.length === trimmedOnly.length + 1);
}

// ── L. A live cycle ──────────────────────────────────────────────────────────

async function partL({ varId }) {
  section("L. A live cycle (the 15th)");
  await setSetting("campaign_refill", { enabled: true });
  const l1 = refill("L1", ["--today=2026-12-15"]);
  const run = await runOf("2026-12-15");
  const lines = run ? await linesOf(run.id) : new Map();
  const a = await refillBatches("XQ8A");
  const b501 = a.find((b) => b.campaigns[0].id === "501");
  check("L1: a live run for the cycle, open while some clients are busy (a reset, a push being gathered)",
    l1.status === 0 && run && run.finished_at === null && lines.get("XQ8B")?.status === "busy" && /hard reset running for XQ8B \(#81\)/.test(lines.get("XQ8B")?.why ?? "") &&
      lines.get("XQ8A#602")?.status === "busy" && /being gathered/.test(lines.get("XQ8A#602")?.why ?? ""), l1.out);
  check("#501: one put-back batch, new first: the held new leads (oldest first, an archived target's included), then the trimmed (oldest removal first, an archived campaign's included, one found by address), then the held reused lead",
    b501 && same(nsOf(b501), [121, 122, 126, 101, 102, 103, 104, 105, 106, 127]), JSON.stringify(nsOf(b501)));
  check("... left out: not in the lead database, already on its way, held then sent later",
    b501 && !nsOf(b501).some((n) => [107, 108, 125].includes(n)) &&
      sameJson(lines.get("XQ8A")?.waiting, { "trimmed: not in the lead database": 1, "trimmed: already on its way in another push": 1 }),
    JSON.stringify(lines.get("XQ8A")?.waiting));
  check("... the batch as a push names it: the campaign with its side and no bucket, no skipAlreadySent, pending, the client's rules kept, no creator",
    b501 && sameJson(b501.campaigns, [{ id: "501", name: "XQ8A: Google + Custom (Made-up)", instance_url: B2B, side: "b2b" }]) &&
      b501.push_options?.kind === "putback" && !("skipAlreadySent" in (b501.push_options ?? {})) && b501.push_options?.cycle === "2026-12-15" &&
      b501.push_options?.run === run?.id && b501.status === "pending" && b501.created_by === null && b501.filters === null &&
      Array.isArray(b501.target_market?.include_locations) && b501.question_variable_id === null,
    JSON.stringify(b501));
  const rows501 = await all(`SELECT email, status, refill_batch_id, lead_id FROM campaign_cap_backlog WHERE client_tag = 'XQ8A' AND email = ANY ($1)`,
    [[101, 102, 103, 104, 105, 106].map((n) => emailOf(n))]);
  check("... the trimmed contacts are 'queued' on that batch (the one found by address now carries its lead id)",
    rows501.length === 6 && rows501.every((r) => r.status === "queued" && r.refill_batch_id === b501?.id) &&
      rows501.find((r) => r.email === emailOf(106))?.lead_id === leadId(106));
  const b502 = a.find((b) => b.campaigns[0].id === "502");
  check("#502: room 40 - 36 - 2 on their way = 2: the held new lead first, then one trimmed; the other trimmed waits (no room this cycle)",
    b502 && same(nsOf(b502), [123, 109]) && lines.get("XQ8A#502")?.room === 2 && lines.get("XQ8A#502")?.in_flight === 2 &&
      same(lines.get("XQ8A#502")?.waiting, { "no room this cycle": 1 }) && lines.get("XQ8A#502")?.held === 1 && lines.get("XQ8A#502")?.trimmed === 1,
    JSON.stringify([nsOf(b502), lines.get("XQ8A#502")]));
  const b601 = a.find((b) => b.campaigns[0].id === "601");
  check("#601 (B2C): ReplyRouter's capped reset lead goes back, to its B2C campaign; #503 full; nothing for the Nurture or archived campaign",
    b601 && same(nsOf(b601), [124]) && b601.campaigns[0].side === "b2c" && lines.get("XQ8A#503")?.status === "full" &&
      !lines.has("XQ8A#505") && !lines.has("XQ8A#504") && a.length === 3, JSON.stringify(a.map((b) => [b.campaigns[0].id, nsOf(b)])));
  const d = await refillBatches("XQ8D");
  check("XQ8D sends a question variable: only the lead with a written value goes, the batch names the variable, the other waits",
    d.length === 1 && same(nsOf(d[0]), [131]) && d[0].question_variable_id === varId && d[0].question_variable_name === VAR_NAME &&
      same(lines.get("XQ8D#521")?.waiting, { [`${copyTag(VAR_NAME)} not written yet`]: 1 }), JSON.stringify(lines.get("XQ8D#521")));
  const g = await refillBatches("XQ8G");
  check("XQ8G is under the fit gate: its batch starts 'scoring', as any push of the client would",
    g.length === 1 && g[0].status === "scoring" && same(nsOf(g[0]), [151]));
  check("XQ8C cannot receive (churned): left alone, with what waits; XQ8E's two live Google campaigns: new leads go to neither",
    lines.get("XQ8C")?.status === "skipped" && /cannot receive leads now \(status Churned\)/.test(lines.get("XQ8C")?.why ?? "") &&
      (await refillBatches("XQ8C")).length === 0 && lines.get("XQ8E#531")?.status === "skipped" && lines.get("XQ8E#532")?.status === "skipped" &&
      /2 live default campaigns/.test(lines.get("XQ8E#531")?.why ?? ""));
  const audits = await all(`SELECT details FROM audit_logs WHERE action = 'bison_push_batch_queued' AND details LIKE ANY ($1::text[])`,
    [[...a, ...d, ...g].map((b) => `Queued Bison push batch ${b.id}%`)]);
  check("every batch has an audit line saying it is the refill's",
    audits.length === 5 && audits.every((x) => /the 2026-12-15 refill/.test(x.details)) && audits.some((x) => /sending \{XQ8 HOOK/.test(x.details)) &&
      audits.some((x) => /waiting for fit scoring/.test(x.details)), JSON.stringify(audits.map((x) => x.details)));
  check("the reset feed was read per client with the feed key, and no client's campaigns were read one by one",
    logOf("L1").some((e) => e.host === RRH) && !logOf("L1").some((e) => /^\/api\/campaigns\/\d+/.test(e.path)) &&
      logOf("L1").some((e) => e.path === "/api/campaigns" && /page=2/.test(e.query)));

  const before = (await all(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = ANY ($1) AND push_options->>'source' = 'refill'`, [TAGS]))[0].n;
  const l2 = refill("L2", ["--today=2026-12-15"]);
  const after = (await all(`SELECT count(*)::int AS n FROM push_batches WHERE client_tag = ANY ($1) AND push_options->>'source' = 'refill'`, [TAGS]))[0].n;
  check("L2: the same day again queues nothing twice (finished campaigns are not done again; the busy ones still are)",
    l2.status === 0 && after === before && (await linesOf(run.id)).get("XQ8B")?.status === "busy" && (await runOf("2026-12-15")).finished_at === null, l2.out);

  editState((s) => { s.rr.resets.XQ8B = [{ clientTag: "XQ8B", resetId: 81, state: "campaign-active" }]; });
  await pool.query(`UPDATE push_batches SET status = 'complete', completed_at = now() WHERE client_tag = 'XQ8A' AND selected_ids IS NULL AND status = 'pending'`);
  const l3 = refill("L3", ["--today=2026-12-16"]);
  const lines3 = await linesOf(run.id);
  check("L3: the next day (same cycle): the reset over, XQ8B is looked at (full) and its busy line settles; #602 had nothing; the cycle is finished",
    l3.status === 0 && lines3.get("XQ8B#511")?.status === "full" && lines3.get("XQ8B")?.status === "nothing" &&
      lines3.get("XQ8A#602")?.status === "nothing" && (await runOf("2026-12-15")).finished_at !== null, l3.out);
  const l4 = refill("L4", ["--today=2026-12-20"]);
  check("L4: a finished cycle is not run again", l4.status === 0 && /the 2026-12-15 refill is done/.test(l4.out) && logOf("L4").length === 0, l4.out);
}

// ── N. The next cycle, with new leads ────────────────────────────────────────

async function partN() {
  section("N. The next cycle: settling, then new leads");
  // What the push did with the 15th's batches, written as the worker would.
  const b501 = (await refillBatches("XQ8A")).find((b) => b.campaigns[0].id === "501");
  const b502 = (await refillBatches("XQ8A")).find((b) => b.campaigns[0].id === "502");
  await pool.query(`UPDATE push_batches SET status = 'processing', total = 8 WHERE id = $1`, [b501.id]);
  await item(b501.id, 101, { status: "sent" });
  await item(b501.id, 102, { status: "skipped", error: CAP_REASON });
  await item(b501.id, 103, { status: "skipped", error: "Bison: the lead is bounced in this workspace" });
  await item(b501.id, 104, { status: "pending" });
  // 105: no item (the gather left it out); 106: sent. The held ones: 121 sent, 122 still on its way, 126 held at the cap again.
  await item(b501.id, 106, { status: "sent" });
  await item(b501.id, 121, { status: "sent" });
  await item(b501.id, 122, { status: "pending" });
  await item(b501.id, 126, { status: "skipped", error: CAP_REASON, targets: [{ id: "501", instance_url: B2B }] });
  await item(b501.id, 127, { status: "sent" });
  await pool.query(`UPDATE push_batches SET status = 'cancelled' WHERE id = $1`, [b502.id]);

  // New leads for XQ8A, all in Wyoming; the ones that must NOT go have lower ids, so a wrong pick would be first.
  await lead(189);                                                                  // suppressed (below)
  await pool.query(`INSERT INTO suppressed_emails (email, reason) VALUES ($1, 'made-up xq8') ON CONFLICT DO NOTHING`, [emailOf(189)]);
  await pool.query(`UPDATE leads SET email = email WHERE id = $1`, [leadId(189)]);    // the trigger marks it suppressed
  await lead(190);                                                                  // sent to the client before
  await lead(191);                                                                  // tried 10 days ago
  await lead(192, { esp: "Mimecast" });                                             // left out by default
  await lead(193, { esp: "Proofpoint" });                                           // a gateway: #503's bucket
  await lead(195, { validation: "invalid" });
  await lead(196, { state: "TX" });                                                 // outside the client's places
  await lead(197, { b2c: true });                                                   // B2C: #601
  await lead(198, { esp: "Microsoft / Outlook" });                                  // #502's bucket: a new pull, ahead of #502's trimmed contacts
  await lead(199, { locationStatus: "unsupported" });
  for (const n of [201, 202, 203, 204]) await lead(n);
  await lead(205);                                                                  // tried 40 days ago: may go again
  const sentB = await batch("XQ8A", [camp(B2B, 501)], { daysAgo: 20 });
  await item(sentB, 190);
  const recent = await batch("XQ8A", [camp(B2B, 501)], { daysAgo: 10 });
  await item(recent, 191, { status: "skipped", error: "ineligible per client targeting at push time" });
  const oldTry = await batch("XQ8A", [camp(B2B, 501)], { daysAgo: 40 });
  await item(oldTry, 205, { status: "skipped", error: "Bison: in sequence in another campaign (X) and parallel sending is off" });
  editState((s) => { s.installs[B2B].campaigns["501"].total = 20; s.installs[B2B].campaigns["503"].total = 30; });

  await setSetting("campaign_refill", { enabled: true, new_leads: true, max_new_per_campaign: 3 });
  const n1 = refill("N1", ["--today=2027-01-01", "--client=XQ8A"]);
  const settled = new Map((await all(`SELECT email, status, dropped_why, refill_batch_id FROM campaign_cap_backlog WHERE client_tag = 'XQ8A'`)).map((r) => [r.email, r]));
  check("N1 first settles the 15th's: sent = back in; held at the cap again = waiting; refused = dropped (why); left out by the gather = dropped; unfinished = still queued; a cancelled push = waiting",
    settled.get(emailOf(101))?.status === "restored" && settled.get(emailOf(106))?.status === "restored" &&
      settled.get(emailOf(103))?.status === "dropped" && /bounced/.test(settled.get(emailOf(103))?.dropped_why ?? "") &&
      settled.get(emailOf(105))?.status === "dropped" && /left it out/.test(settled.get(emailOf(105))?.dropped_why ?? "") &&
      settled.get(emailOf(104))?.status === "queued" && settled.get(emailOf(109))?.status === "waiting" && settled.get(emailOf(110))?.status === "waiting" &&
      /1 back in|2 back in/.test(n1.out), n1.out);
  const run = await runOf("2027-01-01");
  const lines = run ? await linesOf(run.id) : new Map();
  const nb = (await refillBatches("XQ8A")).filter((b) => b.push_options?.cycle === "2027-01-01");
  const of = (cid, kind) => nb.find((b) => b.campaigns[0].id === cid && b.push_options?.kind === kind);
  check("N1: #501 (room 40 - 20 - 2 on their way = 18): new first: the held new lead held again, the new pulls (at most 3, by id, of those that may go), then the trimmed contact held at the cap again",
    same(nsOf(of("501", "putback")), [126, 102]) && same(nsOf(of("501", "new")), [201, 202, 203]) && lines.get("XQ8A#501")?.room === 18 &&
      lines.get("XQ8A#501")?.new_leads === 3 && lines.get("XQ8A#501")?.held === 1,
    JSON.stringify([lines.get("XQ8A#501"), nb.map((b) => [b.campaigns[0].id, b.push_options?.kind, nsOf(b)])]));
  check("... a held lead sent since, or still on its way, is not put back again",
    !nsOf(of("501", "putback")).includes(121) && !nsOf(of("501", "putback")).includes(122));
  check("... new leads left out: suppressed, sent before, tried in the last 30 days, Mimecast, not valid, outside the client's places, another bucket or side, an unsupported place; one tried 40 days ago may go",
    !nb.some((b) => nsOf(b).some((n) => [189, 190, 191, 192, 195, 196, 199].includes(n))) && !nsOf(of("501", "new")).includes(198) &&
      !nsOf(of("501", "new")).includes(197));
  check("... a new-leads batch names the slot's bucket and leaves out leads sent to the client (skipAlreadySent)",
    of("501", "new")?.campaigns[0].bucket === "default" && of("501", "new")?.push_options?.skipAlreadySent === true &&
      of("501", "new")?.campaigns[0].side === "b2b");
  check("#503 (now room 40 - 30 - 1 = 9): the gateway lead, not the Mimecast one; #601 (B2C): the B2C lead (not ReplyRouter's held one, still on its way)",
    same(nsOf(of("503", "new")), [193]) && of("503", "new")?.campaigns[0].bucket === "seg" && same(nsOf(of("601", "new")), [197]) &&
      of("601", "new")?.campaigns[0].side === "b2c" && !of("601", "putback"),
    JSON.stringify([nsOf(of("503", "new")), nsOf(of("601", "new")), nsOf(of("601", "putback"))]));
  const t110 = await backlog(110);
  const t109 = await backlog(109);
  check("... #502 (room 2) new first: its held new lead and a new pull (its Outlook bucket) take the room; the trimmed contacts its cancelled put-back left wait",
    lines.get("XQ8A#502")?.trimmed === 0 && lines.get("XQ8A#502")?.held === 1 && lines.get("XQ8A#502")?.new_leads === 1 &&
      same(lines.get("XQ8A#502")?.waiting, { "no room this cycle": 2 }) && t109?.status === "waiting" && t110?.status === "waiting" &&
      same(nsOf(of("502", "putback")), [123]) && same(nsOf(of("502", "new")), [198]),
    JSON.stringify([lines.get("XQ8A#502"), t109?.status, t110?.status, nsOf(of("502", "putback")), nsOf(of("502", "new"))]));
  check("the previous cycle's run stays finished; this one ran for XQ8A only (--client), so it does not finish the cycle for everyone",
    (await runOf("2026-12-15")).finished_at !== null && ![...lines.keys()].some((k) => !k.startsWith("XQ8A")) && run?.finished_at === null);
}

// ── E. End to end, through the push worker ───────────────────────────────────

async function partE() {
  section("E. End to end: the push worker takes the refill's batches");
  await setSetting("fit_gate", settingsBefore.get("fit_gate") ?? null);           // the gate off again before the worker runs
  await pool.query(`UPDATE push_batches SET status = 'cancelled' WHERE client_tag = 'XQ8G'`);
  const old = await batch("XQ8F", [camp(E2E, 701)], { daysAgo: 30 });
  for (const n of [301, 302, 303, 304, 305, 306]) await lead(n, { state: "VT" });
  for (const n of [301, 302, 303]) { await item(old, n); await trimmed("XQ8F", E2E, 701, n); }
  for (const n of [305, 306]) { await item(old, n); await trimmed("XQ8F", E2E, 702, n); }
  const hb = await batch("XQ8F", [camp(E2E, 701)], { daysAgo: 5 });
  await item(hb, 304, { status: "skipped", error: CAP_REASON, targets: [{ id: "701", instance_url: E2E }] });
  await setSetting("campaign_refill", { enabled: true });
  const e1 = refill("E1", ["--today=2027-01-15", "--client=XQ8F"]);
  const f = await refillBatches("XQ8F");
  const f701 = f.find((b) => b.campaigns[0].id === "701");
  const f702 = f.find((b) => b.campaigns[0].id === "702");
  check("E1: the refill queues #701's held new lead first, then its trimmed contacts (sent to the client before), and #702's two (room 2)",
    e1.status === 0 && same(nsOf(f701), [304, 301, 302, 303]) && same(nsOf(f702), [305, 306]) && (await runOf("2027-01-15"))?.finished_at === null, e1.out);
  editState((s) => { s.installs[E2E].campaigns["702"].total = 39; });            // one more contact got in meanwhile
  // The worker in once mode, until both batches are done (at most five runs).
  let w = { status: 0, out: "" };
  for (let i = 0; i < 5; i++) {
    const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE id = ANY ($1::uuid[]) AND status IN ('pending', 'gathering', 'processing')`,
      [[f701.id, f702.id]]);
    if (!open.n) break;
    const r = worker("W1");
    w = { status: r.status, out: w.out + r.out };
    if (r.status !== 0) break;
  }
  const items = new Map((await all(`SELECT lead_id::text AS id, status, error FROM push_items WHERE batch_id = ANY ($1::uuid[])`, [[f701.id, f702.id]]))
    .map((r) => [Number(r.id.slice(-12)), r]));
  const st = readState();
  const in701 = st.installs[E2E].campaigns["701"].members;
  check("W1: the worker takes them all (a lead sent to the client before is not left out of a put-back)",
    w.status === 0 && items.size === 6 && items.get(301)?.status === "sent" && items.get(302)?.status === "sent" && items.get(304)?.status === "sent", w.out.slice(-1500));
  check("... back in Bison's #701: the two trimmed contacts by their existing Bison ids, the held lead created and attached; the bounced one refused",
    in701.includes(String(90_301)) && in701.includes(String(90_302)) && in701.length === 3 && !in701.includes(String(90_303)) &&
      items.get(303)?.status === "skipped" && /bounced/.test(items.get(303)?.error ?? ""), JSON.stringify([in701, items.get(303)]));
  const held702 = [305, 306].filter((n) => items.get(n)?.status === "skipped" && items.get(n)?.error === CAP_REASON);
  const sent702 = [305, 306].filter((n) => items.get(n)?.status === "sent");
  check("... #702 had room for only one more by then: the cap guard holds the other at the cap",
    held702.length === 1 && sent702.length === 1 && st.installs[E2E].campaigns["702"].total === LIMIT, JSON.stringify([...items]));
  const e2 = refill("E2", ["--today=2027-01-16", "--client=XQ8F"]);
  const rows = new Map((await all(`SELECT email, status, dropped_why, restored_batch_id FROM campaign_cap_backlog WHERE client_tag = 'XQ8F'`)).map((r) => [r.email, r]));
  check("E2: the next run settles each: back in (with the batch), refused = dropped with Bison's reason, held at the cap again = waiting",
    rows.get(emailOf(301))?.status === "restored" && rows.get(emailOf(301))?.restored_batch_id === f701.id && rows.get(emailOf(302))?.status === "restored" &&
      rows.get(emailOf(303))?.status === "dropped" && /bounced/.test(rows.get(emailOf(303))?.dropped_why ?? "") &&
      rows.get(emailOf(sent702[0]))?.status === "restored" && rows.get(emailOf(held702[0]))?.status === "waiting" && /back in/.test(e2.out), e2.out);
}

// ── R. --report ──────────────────────────────────────────────────────────────

async function partR() {
  section("R. --report");
  const r = refill("R1", ["--report"]);
  check("--report prints the latest live run's lines and totals, reading only",
    r.status === 0 && /live refill for 2027-01-15/.test(r.out) && /XQ8F +#701 +queued/.test(r.out) && /total: \d+ trimmed/.test(r.out) && logOf("R1").length === 0, r.out);
  const p = await one(`SELECT id FROM campaign_refill_runs WHERE run_by = $1 AND mode = 'preview'`, [BY]);
  const r2 = refill("R2", [`--report=${p?.id}`]);
  check("--report=<id> prints that run (a preview says it queues nothing)", r2.status === 0 && /preview refill for 2026-12-15/.test(r2.out) && /queues nothing/.test(r2.out), r2.out);
}

// ── Run ──────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.campaign_refill_runs') AS r, to_regclass('public.campaign_cap_backlog') AS b,
                                to_regclass('public.lead_question_values') AS q,
                                EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'push_items' AND column_name = 'origin') AS o,
                                EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_cap_backlog_reason_check'
                                         AND pg_get_constraintdef(oid) LIKE '%swapped%') AS s`);
  if (!reg?.r || !reg.b || !reg.q || !reg.o || !reg.s) {
    console.error("Refusing to run: migrations 145/146 (or 139, 152, 160) are not in the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY ($1) AND (name IS NULL OR name NOT LIKE 'Made-up xq8%')`, [TAGS]);
  const wy = await one(`SELECT count(*)::int AS n FROM leads WHERE state IN ('WY', 'Wyoming', 'VT', 'Vermont') AND email NOT LIKE 'xq8-%'`);
  const open = await one(`SELECT count(*)::int AS n FROM push_batches WHERE status IN ('pending', 'scoring', 'gathering', 'processing') AND (client_tag IS NULL OR NOT (client_tag = ANY ($1)))`, [TAGS]);
  const lease = await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1 AND locked_until > now()`, [REFILL_LEASE_KEY]);
  if (clash.length || wy.n || open.n || lease.n) {
    console.error(`Refusing to run: ${clash.length ? "a test client tag exists and is not this test's; " : ""}${wy.n ? "other leads are in Wyoming; " : ""}` +
                  `${open.n ? "another push batch is open; " : ""}${lease.n ? "a refill lease is held" : ""}`);
    process.exit(1);
  }
  FREE = (await one(`SELECT domain FROM freemail_domains ORDER BY domain LIMIT 1`))?.domain;
  if (!FREE) { console.error("Refusing to run: freemail_domains is empty."); process.exit(1); }
  for (const k of SETTING_KEYS) settingsBefore.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
  let cleaned = false;
  try {
    await cleanup();
    await partP();
    const seeded = await seed();
    await partG();
    await partV();
    await partH();
    await partL(seeded);
    await partN();
    await partE();
    await partR();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      for (const k of SETTING_KEYS) await setSetting(k, settingsBefore.get(k));
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = ANY ($1) AND name LIKE 'Made-up xq8%')::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE 'xq8-%')::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = ANY ($1))::int AS batches,
                (SELECT count(*) FROM campaign_refill_runs WHERE run_by LIKE 'xq8-test-%')::int AS runs,
                (SELECT count(*) FROM campaign_cap_backlog WHERE client_tag = ANY ($1))::int AS backlog,
                (SELECT count(*) FROM question_variables WHERE name LIKE 'xq8 hook %')::int AS vars,
                (SELECT count(*) FROM worker_locks WHERE key = $2)::int AS locks`, [TAGS, REFILL_LEASE_KEY]);
      const now = new Map();
      for (const k of SETTING_KEYS) now.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
      cleaned = Object.values(left).every((n) => n === 0) && SETTING_KEYS.every((k) => same(now.get(k), settingsBefore.get(k)));
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call", parentRefused === 0, String(parentRefused));
      check("the refill and the worker reached no address but the made-up Bison and ReplyRouter",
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
