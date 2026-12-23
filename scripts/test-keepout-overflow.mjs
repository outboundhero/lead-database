#!/usr/bin/env node
// The keep-out list (migration 173, scripts/lib/keep-out.mjs) and the overflow
// rule (scripts/lib/campaign-overflow.mjs, enrich_settings.campaign_overflow)
// together: with the rule on for a made-up client whose full "Google + Custom"
// campaign has a "2" with room, a contact on the client's keep-out list (scope
// 'client') is never picked for the 2 and never pushed into it, by any path
// the rule sends to the 2. (The overflow build could not write this before the
// two were merged.)
//
// LOCAL DATABASE ONLY, 173 applied: the made-up client ZKV1 ("Made-up zkv
// one") on a made-up install, made-up addresses under kxv.example.test, every
// lead in North Dakota (no other local lead may be there: the refill's new
// leads are this test's), made-up push batches, share rows, promoted contacts,
// a client run, a refill run, a Bison copy and keep-out rows, all removed at
// the end (and any a cut-off run left). The switches it touches
// (campaign_overflow, campaign_cap, campaign_refill, overlap_sharing,
// promotion) are put back as they were.
//
//   DATABASE_URL=<the local database> node scripts/test-keepout-overflow.mjs
//   KXO_PARTS=P,U node scripts/test-keepout-overflow.mjs      only those parts
//
// Run it under the shared local-database lock, with no other push batch open
// (the push worker's housekeeping touches every batch).
//
// Nothing reaches a network. The refill and the push worker run as child
// processes with fetch replaced by a made-up Bison (the campaign list and
// reads, lead lookups and creates, attaches; every request logged) and a
// made-up ReplyRouter hard-reset feed with no reset running, both at made-up
// hosts. The share push, promotion's push, client runs' push and the push
// route run in this process, their campaign search answered by a stand-in for
// the made-up install. Every other address is refused and counted. No real key
// is read.
//
//   P. the two rules side by side: the rule picks the 2; a scope 'client' row
//      keeps the contact out of the 2 by the campaign's name alone; a row
//      scoped to the full campaign does not cover the 2 (why the rows must be
//      scope 'client')
//   R. the refill (scripts/campaign-refill.mjs), a live cycle: the 2 is the
//      Google + Custom slot; its new-lead lanes, 2 (new pulls) and 5 (the
//      other leads), leave out the kept-out contacts (scope 'client', and
//      scope 'campaign' for the 2) as they leave out the mirror's members of
//      the full one; the push worker sends the rest to the 2 alone
//   S. the share push (src/lib/sharing/push.ts): share decide gives a
//      kept-out contact 'kept_out' (never queued); a share queued before its
//      row was added goes into the batch naming the 2, and the push worker's
//      gather leaves it out: never an item, never sent to Bison
//   O. promotion's automatic push (src/lib/companies/promote-push.ts): one
//      batch naming Outlook and the 2, the kept-out contact dropped with its
//      reason, never in the batch; the worker sends the other to the 2
//   C. client runs' push (src/lib/client-runs/push.ts): the same
//   U. the push route (POST /api/bison/push-batch) with the full campaign and
//      the 2 both ticked: the 2 keeps google_custom, the full one covers
//      nothing; the worker leaves the kept-out contact out of the batch, and
//      skips a contact kept out of the 2 alone (scope 'campaign') rather than
//      sending it to the full one
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, inTx, localDatabaseUrl, ROUTE_STUBS, routeLoader } from "./fixtures/test-support.mjs";
import { keepOutVerdict } from "./lib/keep-out.mjs";
import { overflowChoice } from "./lib/campaign-overflow.mjs";
import { REFILL_LEASE_KEY } from "./lib/campaign-refill.mjs";
import { reasonsSql } from "./lib/share/decide.mjs";
import { createRun } from "./lib/aiark/runs.mjs";
import { ADD_COLUMN } from "./lib/aiark/add.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => [...a].map(String).sort();
const PARTS = process.env.KXO_PARTS ? new Set(process.env.KXO_PARTS.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)) : null;
const want = (p) => !PARTS || PARTS.has(p);

const RUN = randomUUID().slice(0, 8);
const BY = `zkv-test-${RUN}`;
const TAG = "ZKV1"; // the made-up client the overflow rule is on for
const ORIGIN = "ZKV0"; // the share rows' origin: a tag no client holds
const DOMAIN = "kxv.example.test";
const B2B = `b2b.${DOMAIN}`; // the client's made-up B2B install (no B2C install: every lead here is a business address)
const FEED_HOST = `feed.${DOMAIN}`; // the made-up ReplyRouter hard-reset feed the refill's live run must read
const KEYS = { [B2B]: `kxv-made-up-key-${RUN}` };
const FEED_KEY = `kxv-made-up-feed-key-${RUN}`;
const STATE = "ND"; // every lead here
const CYCLE = "2031-05-01"; // the refill's cycle day: a made-up one, far from any other run's
const FULL = 8101; // the client's full Google + Custom campaign
const OUTLOOK = 8102;
const TWO = 8103; // its "2", with room: the rule's choice
const CAMPAIGNS = {
  [FULL]: { name: `${TAG}: Google + Custom (Made-up)`, status: "active", total_leads: 53_120 },
  [OUTLOOK]: { name: `${TAG}: Outlook (Made-up)`, status: "active", total_leads: 3 },
  [TWO]: { name: `${TAG}: Google + Custom 2 (Made-up)`, status: "draft", total_leads: 0 },
};
const KEPT = `kept out for ${TAG} (client_keep_out)`;
const KEPT_TWO = `kept out of campaign #${TWO} for ${TAG} (client_keep_out)`;
const DROPPED = `on ${TAG}'s keep-out list (client_keep_out)`;
const LEFT_OUT = `${CAMPAIGNS[FULL].name} on ${B2B} (Google + Custom leads go to #${TWO}: under the 50,000 cap)`;
const USER = randomUUID();

// ── This process's network: the made-up install's campaign search, nothing else ──
let parentRefused = 0;
const searches = [];
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (u.hostname === B2B && u.pathname === "/api/campaigns" && String(init.method ?? "GET").toUpperCase() === "GET") {
    const term = (u.searchParams.get("search") ?? "").toLowerCase();
    searches.push(term);
    const rows = Object.entries(CAMPAIGNS)
      .map(([id, c]) => ({ id: Number(id), name: c.name, status: c.status, created_at: "2026-12-01T00:00:00Z", total_leads: c.total_leads }))
      .filter((c) => c.name.toLowerCase().includes(term));
    return new Response(JSON.stringify({ data: rows, links: { next: null } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};
process.env.EMAILBISON_KEYS = JSON.stringify(KEYS);

const pool = new pg.Pool({ connectionString: url, max: 6 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison and feed of the child processes ────────────────────────
// Plan from KXO_PLAN ({ hosts: { host: { key, campaigns: { id: { name, status, total_leads } } } }, feed: { host, key } }),
// every request appended to KXO_LOG with the step KXO_STEP. The feed answers the hard-reset status with no reset
// running. One String.raw text: no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.KXO_PLAN, "utf8"));
const LOG = process.env.KXO_LOG;
const STEP = process.env.KXO_STEP || "";
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const state = { next: Number(process.env.KXO_ID_BASE || 70000), byId: {}, byEmail: {} };
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, query: u.search, body: body,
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
    return camps[parts[2]] ? reply(200, { data: view(parts[2]) }) : reply(404, { message: "not found" });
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
const LOG_FILE = join(tmpdir(), `kxo-bison-log-${RUN}.jsonl`);
const PLAN_FILE = join(tmpdir(), `kxo-bison-plan-${RUN}.json`);
writeFileSync(PLAN_FILE, JSON.stringify({ hosts: { [B2B]: { key: KEYS[B2B], campaigns: CAMPAIGNS } }, feed: { host: FEED_HOST, key: FEED_KEY } }));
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

const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const script = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));
let idBase = 300_000;

/** A child process with the made-up Bison and feed; args after node's own. */
function child(step, args, { env = {}, timeout = 240_000 } = {}) {
  idBase += 10_000;
  const r = spawnSync(process.execPath, ["--import", PRELOAD_URL, ...args], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), EMAILBISON_BASE_URL: B2B,
      KXO_PLAN: PLAN_FILE, KXO_LOG: LOG_FILE, KXO_STEP: step, KXO_ID_BASE: String(idBase), ...env,
    },
    encoding: "utf8",
    timeout,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Runs the push worker until none of these batches is open (at most `max` runs). */
async function drain(step, batchIds, { max = 6 } = {}) {
  let text = "";
  let status = 0;
  for (let i = 0; i < max; i++) {
    const open = await one(
      `SELECT count(*)::int AS n FROM push_batches b
        WHERE b.id = ANY ($1::uuid[])
          AND (b.status IN ('pending', 'gathering') OR (b.status = 'processing' AND EXISTS (
                SELECT 1 FROM push_items i WHERE i.batch_id = b.id AND i.status IN ('pending', 'pushing'))))`, [batchIds]);
    if (open.n === 0) break;
    const r = child(step, [WORKER], {
      env: { PUSH_WORKER_ONCE: "1", PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200" },
    });
    text += r.out;
    status = r.status;
    if (r.status !== 0) break;
  }
  return { status, out: text };
}

// ── The made-up world ────────────────────────────────────────────────────────

const ids = new Map(); // lead name -> uuid
const names = new Map(); // lead name -> its address
let leadN = 0;
const L = (name) => {
  if (!ids.has(name)) ids.set(name, `${RUN}-0000-4000-8000-${String(++leadN).padStart(12, "0")}`);
  return ids.get(name);
};
const E = (name) => names.get(name);
const domainOf = (part) => `${part}-${RUN}.leads.${DOMAIN}`;

/** A made-up lead of part `part`, placed in the client's state; returns its id. */
async function lead(part, name, { source = "Made-up zkv", esp = "Google" } = {}) {
  const email = `zkv-${name.replace(/_/g, "-")}@${domainOf(part)}`;
  names.set(name, email);
  await pool.query(
    `INSERT INTO leads (id, email, first_name, last_name, title, company, city, state, state_code, country_code, location_status, email_type,
                        validation_status, esp, source, domain)
     VALUES ($1, $2, 'Madeup', 'Zkv', 'Owner', 'Zkv Co ' || $3, 'Fargo', $4, $4, 'US', 'resolved', 'personal', 'valid', $5, $6, $7)`,
    [L(name), email, name, STATE, esp, source, domainOf(part)]);
  return L(name);
}

/** The client's keep-out row for a lead: scope 'client', or scope 'campaign' for one campaign of the install. */
async function keepOut(name, { cid = null } = {}) {
  await pool.query(
    `INSERT INTO client_keep_out (client_tag, email, instance_url, campaign_id, scope, reason, note, created_by)
     VALUES ($1, lower(btrim($2)), $3, $4, $5, 'made-up test row', 'test-keepout-overflow', $6)`,
    [TAG, E(name), cid == null ? null : B2B, cid == null ? null : String(cid), cid == null ? "client" : "campaign", BY]);
}

async function client() {
  await pool.query(
    `INSERT INTO client_tags (tag, group_no, b2b_instance, b2c_instance, status, client_type, name, on_groups_tab, churn_cell_state, groups_tab_read_at)
     VALUES ($1, 2, $2, NULL, 'Active', 'Cleaning', 'Made-up zkv one', true, 'empty', now())`, [TAG, B2B]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, require_location) VALUES ($1, ARRAY['US'], $2::jsonb, true)`,
    [TAG, JSON.stringify([{ country: "US", state: STATE }])]);
}

const BATCH_COLS = `id::text AS id, campaigns, selected_ids::text[] AS selected_ids, client_tag, push_options, status`;
const batchesOf = (source) => all(`SELECT ${BATCH_COLS} FROM push_batches WHERE client_tag = $1 AND push_options->>'source' = $2 ORDER BY created_at, id`,
  [TAG, source]);
const batchRow = (id) => one(`SELECT ${BATCH_COLS} FROM push_batches WHERE id = $1`, [id]);
const itemsOf = (batchId) => all(`SELECT lead_id::text AS lead_id, status, error, attached_ids FROM push_items WHERE batch_id = $1`, [batchId]);
const itemOf = async (batchId, name) => (await itemsOf(batchId)).find((i) => i.lead_id === L(name)) ?? null;
const sentTo = (it, ...cids) => it?.status === "sent" && same(sorted(it.attached_ids ?? []), sorted(cids));
/** A batch's campaigns as [id, the lead buckets its routing stamp gives it]. */
const routed = (b) => (b?.campaigns ?? []).map((c) => [Number(c.id), c.routing?.covers ?? null]);
/** This lead was created in Bison in this step and attached to the 2, and never to the full campaign. */
const onlyTwo = (step, name) => {
  const entries = logOf(step);
  const bid = [...madeIds(entries)].find(([, e]) => e === E(name).toLowerCase())?.[0] ?? null;
  return Boolean(bid) && attachedTo(entries, TWO).includes(bid) && !attachedTo(entries, FULL).includes(bid);
};
/** Bison never heard of this lead in this step. */
const unheard = (step, name) => mentions(logOf(step), E(name)).length === 0;

// The switches, put back as they were at the end (null: the row was absent).
const SETTING_KEYS = ["campaign_overflow", "campaign_cap", "campaign_refill", "overlap_sharing", "promotion"];
const settingsBefore = new Map();
async function setSetting(key, value) {
  if (value === null || value === undefined) await pool.query(`DELETE FROM enrich_settings WHERE key = $1`, [key]);
  else {
    await pool.query(`INSERT INTO enrich_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
}
async function switchesOn() {
  const was = (k) => settingsBefore.get(k) ?? {};
  const plus = (list) => [...new Set([...(Array.isArray(list) ? list : []), TAG])];
  // The rule on for the client only, as it would go live (move_held_new off).
  await setSetting("campaign_overflow", { enabled: true, tags: [TAG] });
  // The cap's limit is the rule's (50,000); the refill's live run needs the cap and the refill on.
  await setSetting("campaign_cap", { ...was("campaign_cap"), enabled: true, limit: 50_000 });
  await setSetting("campaign_refill", { ...was("campaign_refill"), enabled: true, new_leads: true });
  await setSetting("overlap_sharing", { ...was("overlap_sharing"), enabled: true, tags: plus(was("overlap_sharing").tags), push_tags: plus(was("overlap_sharing").push_tags) });
  await setSetting("promotion", { ...was("promotion"), promote_to_leads: true, auto_push: true, tags: plus(was("promotion").tags) });
}

// The push route's stand-ins: the session, its admin client (backed by the local database), and the pool.
const audits = [];
async function adminAnswer(op) {
  const eq = (k) => op.filters.find((f) => f[0] === "eq" && f[1] === k)?.[2];
  if (op.table === "user_profiles") return { data: { role: "manager" }, error: null };
  if (op.table === "client_tags" && op.action === "select") {
    return { data: await one(`SELECT tag, group_no, b2b_instance, b2c_instance FROM client_tags WHERE tag = $1`, [eq("tag")]), error: null };
  }
  if (op.table === "client_targeting") {
    return { data: await one(`SELECT countries, include_locations, require_location FROM client_targeting WHERE client_tag = $1`, [eq("client_tag")]), error: null };
  }
  if (op.table === "push_batches" && op.action === "insert") {
    const p = op.payload;
    const row = await one(
      `INSERT INTO push_batches (created_by, campaigns, filters, target_market, selected_ids, range_from, range_to, max_leads, client_tag, email_side, push_options, status)
       VALUES (NULL, $1::jsonb, $2::jsonb, $3::jsonb, $4::uuid[], $5, $6, $7, $8, $9, $10::jsonb, $11) RETURNING id::text AS id`,
      [JSON.stringify(p.campaigns), p.filters ? JSON.stringify(p.filters) : null, p.target_market ? JSON.stringify(p.target_market) : null,
        p.selected_ids, p.range_from, p.range_to, p.max_leads, p.client_tag, p.email_side, p.push_options ? JSON.stringify(p.push_options) : null, p.status]);
    return { data: row, error: null };
  }
  if (op.table === "audit_logs" && op.action === "insert") {
    audits.push(op.payload);
    return { data: null, error: null };
  }
  return { data: null, error: { message: `the test's admin client does not answer ${op.table} ${op.action}` } };
}
const adminClient = {
  from(table) {
    const op = { table, action: "select", payload: null, filters: [] };
    const b = {
      select() { return b; },
      insert(p) { op.action = "insert"; op.payload = p; return b; },
      update(p) { op.action = "update"; op.payload = p; return b; },
      eq(k, v) { op.filters.push(["eq", k, v]); return b; },
      in(k, v) { op.filters.push(["in", k, v]); return b; },
      order() { return b; },
      limit() { return b; },
      single() { return b; },
      maybeSingle() { return b; },
      then(ok, bad) { return Promise.resolve(adminAnswer(op)).then(ok, bad); },
    };
    return b;
  },
};
ROUTE_STUBS["@/lib/supabase/server"] = `export async function createClient() {
  return { auth: { getUser: async () => ({ data: { user: { id: globalThis.__routeTest.userId } } }) } };
}`;
ROUTE_STUBS["@/lib/supabase/admin"] = `export function createAdminClient() { return globalThis.__kxoAdmin; }`;
ROUTE_STUBS["@/lib/db/pool"] = `export function getPool() { return globalThis.__kxoPool; }`;
globalThis.__kxoAdmin = adminClient;
globalThis.__kxoPool = pool;

async function cleanup() {
  await pool.query(`DELETE FROM audit_logs WHERE strpos(details, $1) > 0`, [TAG]);
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = $1 OR campaigns::text LIKE $2)`, [TAG, `%${DOMAIN}%`]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = $1 OR campaigns::text LIKE $2`, [TAG, `%${DOMAIN}%`]);
  await pool.query(`DELETE FROM campaign_refill_lines WHERE client_tag = $1 OR run_id IN (SELECT id FROM campaign_refill_runs WHERE run_by LIKE 'zkv-test-%')`, [TAG]);
  await pool.query(`DELETE FROM campaign_refill_runs WHERE run_by LIKE 'zkv-test-%'`);
  // The refill's lease, in case a cut-off run left it (no other refill runs while the shared lock is held).
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [REFILL_LEASE_KEY]);
  await pool.query(`DELETE FROM lead_shares WHERE receiver_tag = $1 OR origin_tag = $2`, [TAG, ORIGIN]);
  await pool.query(`DELETE FROM upload_batches WHERE filename LIKE 'zkv-test-%'`); // the share job goes with its import
  await pool.query(`DELETE FROM client_runs WHERE client_tag = $1`, [TAG]); // its steps and issues go with it
  await pool.query(`DELETE FROM aiark_runs WHERE client_tag = $1`, [TAG]);
  await pool.query(`DELETE FROM enrich_tables WHERE client_tag = $1`, [TAG]); // rows, cells, contacts, columns and sources go with it
  await pool.query(`DELETE FROM bison_leads WHERE instance_url = $1`, [B2B]);
  await pool.query(`DELETE FROM client_keep_out WHERE client_tag = $1 OR email LIKE $2`, [TAG, `%.${DOMAIN}`]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%.${DOMAIN}`]);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = $1`, [TAG]);
  await pool.query(`DELETE FROM client_tags WHERE tag = $1 AND name LIKE 'Made-up zkv%'`, [TAG]);
}

// ── P. The two rules side by side ────────────────────────────────────────────

function partP() {
  section("P. The two rules side by side (pure)");
  const gc = [FULL, TWO].map((id) => ({ id, ...CAMPAIGNS[id], instance_url: B2B }));
  const choice = overflowChoice(gc, 50_000, "b2b");
  check("the overflow rule picks the 2 over the full campaign (under the 50,000 cap)",
    choice.winner !== null && gc[choice.winner].id === TWO && choice.why === "under the 50,000 cap", JSON.stringify(choice));
  const row = { client_tag: TAG, email: "zkv-p@p.kxv.example.test" };
  const client1 = [{ ...row, scope: "client" }];
  const onTwo = [{ ...row, scope: "campaign", instance_url: B2B, campaign_id: String(TWO) }];
  const onFull = [{ ...row, scope: "campaign", instance_url: B2B, campaign_id: String(FULL) }];
  const v = (rows, id, batchTag = null) => keepOutVerdict({ rows, target: { id: String(id), instance_url: B2B }, targetName: CAMPAIGNS[id].name, batchTag })?.reason ?? null;
  check("a scope 'client' row keeps the contact out of the 2 by the campaign's name alone (no batch tag needed), and out of the full one",
    v(client1, TWO) === KEPT && v(client1, FULL) === KEPT && v(client1, TWO, TAG) === KEPT);
  check("a row scoped to the 2 keeps it out of the 2 only", v(onTwo, TWO) === KEPT_TWO && v(onTwo, FULL) === null);
  check("(why the rows must be scope 'client') a row scoped to the full campaign alone does not cover the 2",
    v(onFull, FULL) === `kept out of campaign #${FULL} for ${TAG} (client_keep_out)` && v(onFull, TWO) === null);
}

// ── R. The refill's new-lead lanes for the 2 ─────────────────────────────────

async function partR() {
  section("R. scripts/campaign-refill.mjs, a live cycle with the rule on: the 2's new-lead lanes (2: new pulls, 5: the other leads)");
  const others = await one(`SELECT count(*)::int AS n FROM leads WHERE state_code = $1 AND email NOT LIKE $2`, [STATE, `%.${DOMAIN}`]);
  check(`(no other local lead is in ${STATE}, the client's place: its new leads are this part's)`, others.n === 0, String(others.n));
  // Lane 2: new pulls (every lead inserted here gets a 'created' history row, under NEW_PULL_DAYS old); lane 5: the
  // Email Bison copy, never a new pull.
  for (const n of ["r2_ok", "r2_ko", "r2_kc2", "r2_kc1", "r2_mirror"]) await lead("r", n);
  for (const n of ["r5_ok", "r5_ko"]) await lead("r", n, { source: "Email Bison" });
  await keepOut("r2_ko");
  await keepOut("r5_ko");
  await keepOut("r2_kc2", { cid: TWO });
  await keepOut("r2_kc1", { cid: FULL });
  // The overflow's own guard alongside: a lead the Bison mirror shows in the full campaign is no new lead for the 2.
  await pool.query(`INSERT INTO bison_leads (instance_url, bison_id, email, campaigns, campaign_ids) VALUES ($1, 981001, $2, $3::jsonb, $4::bigint[])`,
    [B2B, E("r2_mirror"), JSON.stringify([{ campaign_id: FULL }]), [FULL]]);
  const r = child("r", [script("campaign-refill.mjs"), `--today=${CYCLE}`, `--client=${TAG}`, `--by=${BY}`],
    { env: { REPLYROUTER_URL: `https://${FEED_HOST}`, HARD_RESET_FEED_KEY: FEED_KEY } });
  const run = await one(`SELECT id FROM campaign_refill_runs WHERE run_by = $1 AND mode = 'live' AND cycle_date = $2`, [BY, CYCLE]);
  const lines = run ? await all(`SELECT campaign_id, status, new_leads, why, waiting FROM campaign_refill_lines WHERE run_id = $1 AND client_tag = $2`, [run.id, TAG]) : [];
  const line = (cid) => lines.find((l) => l.campaign_id === String(cid)) ?? null;
  const batches = await batchesOf("refill");
  const toTwo = batches.filter((b) => b.campaigns.length === 1 && Number(b.campaigns[0].id) === TWO && b.push_options?.kind === "new");
  const picked = toTwo.flatMap((b) => b.selected_ids);
  check("the live run ran with the rule on for the client", r.status === 0 && Boolean(run) && r.out.includes(`the overflow rule is on for ${TAG}`), r.out.slice(-1500));
  check("the 2 is the Google + Custom slot: its new-lead batch names it alone (google_custom); no batch names the full campaign",
    toTwo.length > 0 && toTwo.every((b) => b.campaigns[0].bucket === "google_custom" && same(b.campaigns[0].routing?.covers, ["google_custom"])) &&
      !batches.some((b) => b.campaigns.some((c) => Number(c.id) === FULL)),
    JSON.stringify(batches.map((b) => [b.campaigns.map((c) => c.id), b.push_options?.kind, b.selected_ids.length])));
  check("lane 2 (a new pull) and lane 5 (the Email Bison copy) pick the contacts with no row for the 2",
    picked.includes(L("r2_ok")) && picked.includes(L("r5_ok")), JSON.stringify(picked));
  check("... never a contact the client keeps out (scope 'client'), in either lane, nor one kept out of the 2 (scope 'campaign')",
    ![L("r2_ko"), L("r5_ko"), L("r2_kc2")].some((id) => picked.includes(id)), JSON.stringify(picked));
  check("... nor the mirror's member of the full campaign (the overflow rule's own guard, as before)", !picked.includes(L("r2_mirror")), JSON.stringify(picked));
  check("(why the rows must be scope 'client') a contact kept out of the full campaign alone (scope 'campaign') is a new lead for the 2",
    picked.includes(L("r2_kc1")), JSON.stringify(picked));
  check("the 2's line counts exactly those three and names the rule's choice; the full campaign's line says where its new leads go",
    picked.length === 3 && line(TWO)?.status === "queued" && line(TWO)?.new_leads === 3 &&
      (line(TWO)?.why ?? "").includes(`the overflow rule's choice over #${FULL} (under the 50,000 cap)`) &&
      line(FULL)?.status === "skipped" && line(FULL)?.why === `new leads go to #${TWO}: under the 50,000 cap`, JSON.stringify(lines));
  const d = await drain("r-push", toTwo.map((b) => b.id));
  check("the push worker sends the three to the 2 alone; Bison never hears of the kept-out contacts or the mirror's member",
    d.status === 0 && ["r2_ok", "r5_ok", "r2_kc1"].every((n) => onlyTwo("r-push", n)) && ["r2_ko", "r5_ko", "r2_kc2", "r2_mirror"].every((n) => unheard("r-push", n)),
    d.out.slice(-1500));
}

// ── S. The share push ────────────────────────────────────────────────────────

async function shareJob() {
  const b = await one(
    `INSERT INTO upload_batches (filename, total_rows, inserted_rows, status, batch_type, field_mapping, add_tags, completed_at)
     VALUES ($1, 1, 1, 'complete', 'leads', '{}'::jsonb, ARRAY[$2], now()) RETURNING id`, [`${BY}-share.csv`, ORIGIN]);
  await pool.query(
    `INSERT INTO share_jobs (batch_id, origin_tag, origin_pool, state, topup, mode, batch_done_at, decided_at, applied_at, new_leads)
     VALUES ($1, $2, 'cleaning', 'applied', false, 'preview', now(), now(), now(), 1)`, [b.id, ORIGIN]);
  return b.id;
}
async function share(batch, name) {
  return (await one(
    `INSERT INTO lead_shares (batch_id, lead_id, origin_tag, receiver_tag, outcome, applied_at, push_state, matched_place)
     VALUES ($1, $2, $3, $4, 'shared', now(), 'queued', $5::jsonb) RETURNING id::text AS id`,
    [batch, L(name), ORIGIN, TAG, JSON.stringify({ country: "US", state: STATE, city: null, label: STATE })])).id;
}

async function partS(sharing) {
  section("S. The share push (src/lib/sharing/push.ts) with the rule on");
  for (const n of ["s_dok", "s_dko", "s_ok", "s_ko"]) await lead("s", n);
  await keepOut("s_dko");
  const reasons = new Map((await all(reasonsSql(false), [[L("s_dok"), L("s_dko")], TAG, null, randomUUID(), true])).map((r) => [r.lead_id, r.reason]));
  check("share decide: a contact the client keeps out is decided 'kept_out', so its share is never queued for a push; the other has no reason",
    reasons.get(L("s_dko")) === "kept_out" && reasons.get(L("s_dok")) === null, JSON.stringify([...reasons]));
  // Shares queued before the contact's row was added (the decision came first): the share push itself reads no list.
  const job = await shareJob();
  for (const n of ["s_ok", "s_ko"]) await share(job, n);
  await keepOut("s_ko");
  const out = await sharing.pushReceiverShares(pool, { receiver: TAG });
  const [b] = await batchesOf("share");
  check("the share push picks Outlook and the 2 (google_custom), never the full campaign",
    out.status === 200 && Boolean(b) && same(routed(b), [[OUTLOOK, ["outlook"]], [TWO, ["google_custom"]]]), JSON.stringify({ out: out.body, b }));
  check("... the share queued before its row goes into that batch (the push worker's gather is the list's check for it)",
    Boolean(b) && same(sorted(b.selected_ids), sorted([L("s_ok"), L("s_ko")])), JSON.stringify(b?.selected_ids));
  const d = await drain("s-push", b ? [b.id] : []);
  const items = b ? await itemsOf(b.id) : [];
  check("the worker's gather leaves the kept-out contact out of the client's share batch: never an item, Bison never hears of it",
    d.status === 0 && items.length === 1 && items[0].lead_id === L("s_ok") && unheard("s-push", "s_ko"), JSON.stringify({ items, out: d.out.slice(-800) }));
  check("... and the other goes to the 2 alone", sentTo(items[0], TWO) && onlyTwo("s-push", "s_ok"), JSON.stringify(items));
}

// ── O. Promotion's automatic push ────────────────────────────────────────────

/** Promoted contacts as promotion leaves them: added to the leads, queued for the automatic push, their round long finished. */
async function promoted(list) {
  const table = (await one(`INSERT INTO enrich_tables (client_tag, kind, name, source_note) VALUES ($1, 'inboxes', $2, 'test-keepout-overflow') RETURNING id`,
    [TAG, `zkv inboxes ${RUN}`])).id;
  const rowOf = async (key) => Number((await one(
    `INSERT INTO enrich_rows (table_id, row_key, run_status, finished_at) VALUES ($1, $2, 'done', now()) RETURNING id`, [table, key])).id);
  const company = await rowOf(`zkv-company-${RUN}`);
  const out = new Map();
  for (const n of list) {
    const row = await rowOf(`zkv-contact-${n}-${RUN}`);
    await pool.query(
      `INSERT INTO enrich_contacts (row_id, company_row_id, table_id, client_tag, kind, email, verdict, usable, held, has_question, outcome,
                                    promote_state, lead_id, auto_push_state, auto_push_at)
       VALUES ($1, $2, $3, $4, 'general', $5, 'approved', true, false, true, 'Approved', 'added', $6, 'queued', now() - interval '1 hour')`,
      [row, company, table, TAG, E(n), L(n)]);
    out.set(n, row);
  }
  return out;
}

async function partO(promote) {
  section("O. Promotion's automatic push (src/lib/companies/promote-push.ts) with the rule on");
  for (const n of ["a_ok", "a_ko"]) await lead("a", n);
  await keepOut("a_ko");
  const rowsOf = await promoted(["a_ok", "a_ko"]);
  const out = await promote.pushPromoted(pool, { tag: TAG });
  const b = out.body?.batch ? await batchRow(out.body.batch) : null;
  const st = (n) => one(`SELECT auto_push_state, auto_push_note FROM enrich_contacts WHERE row_id = $1`, [rowsOf.get(n)]);
  const ko = await st("a_ko");
  check("one batch naming Outlook and the 2 (google_custom); the full campaign left out, with why",
    out.status === 200 && Boolean(b) && same(routed(b), [[OUTLOOK, ["outlook"]], [TWO, ["google_custom"]]]) && out.body.left_out === LEFT_OUT,
    JSON.stringify({ out: out.body, b }));
  check("... the kept-out contact is dropped with its reason, never in the batch; the other is pushed",
    Boolean(b) && same(b.selected_ids, [L("a_ok")]) && out.body.pushed === 1 && out.body.dropped === 1 && ko?.auto_push_state === "dropped" &&
      ko.auto_push_note === DROPPED && (await st("a_ok"))?.auto_push_state === "pushed", JSON.stringify({ out: out.body, ko }));
  const d = await drain("a-push", b ? [b.id] : []);
  check("the push worker sends the other to the 2 alone; Bison never hears of the kept-out contact",
    d.status === 0 && onlyTwo("a-push", "a_ok") && unheard("a-push", "a_ko"), d.out.slice(-1200));
}

// ── C. Client runs' push ─────────────────────────────────────────────────────

async function partC(runs) {
  section("C. Client runs' push (src/lib/client-runs/push.ts) with the rule on");
  for (const n of ["c_ok", "c_ko"]) await lead("c", n, { source: "AI Ark" });
  await keepOut("c_ko");
  // A live run whose AI Ark people search added the two, its push step going.
  const run = await one(
    `INSERT INTO client_runs (client_tag, trigger, mode, status, requested_by, started_at) VALUES ($1, 'run_now', 'live', 'running', $2, now()) RETURNING id::text AS id`,
    [TAG, USER]);
  const pull = await inTx(pool, (c) => createRun(c, { tag: TAG, mode: "live", strategy: "single", size: 2, filters: { client_run: { id: run.id, step: "people_aiark" } }, requests: [{}] }));
  await pool.query(`UPDATE aiark_runs SET status = 'done', pulled = 2, finished_at = now() WHERE id = $1`, [pull.id]);
  const add = (await one(
    `INSERT INTO upload_batches (filename, total_rows, status, duplicate_strategy, batch_type, source_label, add_tags, aiark_run_id, completed_at)
     VALUES ($1, 2, 'complete', 'skip', 'leads', 'AI Ark', $2, $3, now()) RETURNING id::text AS id`, [`${BY}-add`, [TAG], pull.id])).id;
  for (const n of ["c_ok", "c_ko"]) {
    const { rows: [row] } = await pool.query(`INSERT INTO enrich_rows (table_id, row_key, run_status) VALUES ($1, $2, 'done') RETURNING id`, [pull.table_id, `zkv:${n}:${RUN}`]);
    await pool.query(
      `INSERT INTO enrich_cells (row_id, column_key, table_id, status, value, display)
       VALUES ($1, 'outcome', $2, 'done', '"Ready to add"', 'Ready to add'),
              ($1, $3, $2, 'done', jsonb_build_object('added', true, 'lead_id', $4::text, 'batch_id', $5::text), 'Added')`,
      [row.id, pull.table_id, ADD_COLUMN, L(n), add]);
  }
  await pool.query(
    `INSERT INTO client_run_steps (run_id, step, position, lane, status, engine, engine_ids, started_at, finished_at)
     VALUES ($1, 'people_aiark', 1, 1, 'done', 'aiark_runs', $2::jsonb, now(), now()), ($1, 'push', 8, 1, 'running', 'push_batches', '[]', now(), NULL)`,
    [run.id, JSON.stringify([pull.id])]);
  const out = await runs.pushRunLeads(pool, { runId: run.id });
  const b = out.body?.batch ? await batchRow(out.body.batch) : null;
  const step = (await one(`SELECT links FROM client_run_steps WHERE run_id = $1 AND step = 'push'`, [run.id]))?.links?.push ?? null;
  check("one batch naming Outlook and the 2 (google_custom); the full campaign left out, with why",
    out.status === 200 && Boolean(b) && same(routed(b), [[OUTLOOK, ["outlook"]], [TWO, ["google_custom"]]]) && (out.body.left_out ?? "").includes(LEFT_OUT),
    JSON.stringify({ out: out.body, b }));
  check("... the kept-out contact is dropped, never in the batch; the other is pushed; the push step counts the drop",
    Boolean(b) && same(b.selected_ids, [L("c_ok")]) && out.body.pushed === 1 && out.body.dropped === 1 && step?.dropped === 1 &&
      !Object.values(step?.samples ?? {}).flat().includes(L("c_ko")), JSON.stringify({ out: out.body, step }));
  await pool.query(`UPDATE client_runs SET status = 'done', finished_at = now() WHERE id = $1`, [run.id]);
  const d = await drain("c-push", b ? [b.id] : []);
  check("the push worker sends the other to the 2 alone; Bison never hears of the kept-out contact",
    d.status === 0 && onlyTwo("c-push", "c_ok") && unheard("c-push", "c_ko"), d.out.slice(-1200));
}

// ── U. The push route, both campaigns ticked ─────────────────────────────────

async function partU(loader) {
  section("U. POST /api/bison/push-batch with the full campaign and the 2 both ticked (the export popup's push)");
  for (const n of ["u_ok", "u_ko", "u_kc"]) await lead("u", n);
  await keepOut("u_ko");
  await keepOut("u_kc", { cid: TWO });
  const { POST } = await loader.route("bison/push-batch");
  // As the popup posts them: each campaign's status and total_leads from its list, read just now.
  const posted = [FULL, OUTLOOK, TWO].map((id) => ({ id, name: CAMPAIGNS[id].name, instance_url: B2B, status: CAMPAIGNS[id].status, total_leads: CAMPAIGNS[id].total_leads }));
  const a0 = audits.length;
  const r = await loader.call(POST, {
    body: { campaigns: posted, selectedIds: [L("u_ok"), L("u_ko"), L("u_kc")], clientTag: TAG, force: true, campaignsReadAt: new Date().toISOString() },
  });
  const b = r.status === 200 ? await batchRow(r.body.batchId) : null;
  const audit = audits.slice(a0).find((x) => x.action === "bison_push_batch_queued") ?? null;
  check("the rule decides the ticks: the 2 keeps google_custom, the full campaign covers nothing; the audit says so",
    r.status === 200 && same(routed(b), [[FULL, []], [OUTLOOK, ["outlook"]], [TWO, ["google_custom"]]]) &&
      same(audit?.metadata?.overflow, { decided: [{ install: B2B, side: "b2b", buckets: ["google_custom"], winner: String(TWO), losers: [String(FULL)], why: "under the 50,000 cap" }], undecided: [] }),
    JSON.stringify({ r: r.body, b, overflow: audit?.metadata?.overflow }));
  const d = await drain("u-push", b ? [b.id] : []);
  const items = b ? await itemsOf(b.id) : [];
  const kc = b ? await itemOf(b.id, "u_kc") : null;
  check("the worker never gathers the contact the client keeps out: no item, Bison never hears of it",
    d.status === 0 && Boolean(b) && !items.some((i) => i.lead_id === L("u_ko")) && unheard("u-push", "u_ko"), JSON.stringify({ items, out: d.out.slice(-800) }));
  check("... the other goes to the 2 alone, never the full campaign", sentTo(b ? await itemOf(b.id, "u_ok") : null, TWO) && onlyTwo("u-push", "u_ok"),
    JSON.stringify(items));
  check("... a contact kept out of the 2 alone (scope 'campaign') is skipped with that reason, never sent to the full campaign instead",
    kc?.status === "skipped" && kc.error === KEPT_TWO && (kc.attached_ids ?? []).length === 0 && unheard("u-push", "u_kc"), JSON.stringify(kc));
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.client_keep_out') AS k, to_regclass('public.push_items') AS p, to_regclass('public.campaign_refill_runs') AS r`);
  if (!reg?.k || !reg.p || !reg.r) {
    console.error("Refusing to run: client_keep_out (173), push_items or campaign_refill_runs is not in the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE upper(btrim(tag)) = ANY ($1) AND (name IS NULL OR name NOT LIKE 'Made-up zkv%')`, [[TAG, ORIGIN]]);
  if (clash.length) {
    console.error(`Refusing to run: client tag(s) ${clash.map((x) => x.tag).join(", ")} exist and are not this test's.`);
    process.exit(1);
  }
  const worker = await one(`SELECT count(*)::int AS n FROM enrich_worker_state WHERE last_seen > now() - interval '30 seconds' AND NOT coalesce((info->>'stopped')::boolean, false)`);
  if (worker.n) {
    console.error("Refusing to run: an enrichment worker's heartbeat is fresh (it would act on the switches this test turns on).");
    process.exit(1);
  }
  for (const k of SETTING_KEYS) settingsBefore.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
  const loader = routeLoader(USER);
  let cleaned = false;
  try {
    await cleanup();
    const busy = await one(
      `SELECT (SELECT count(*) FROM push_batches WHERE status IN ('pending', 'gathering', 'processing', 'scoring'))::int AS open,
              (SELECT count(*) FROM push_items WHERE status = 'pushing')::int AS pushing`);
    if (busy.open + busy.pushing > 0) {
      check("no other push batch is open in the local database (the worker's housekeeping touches every batch)", false, JSON.stringify(busy));
    } else {
      await client();
      await switchesOn();
      if (want("P")) partP();
      if (want("R")) await partR();
      if (want("S")) await partS(await loader.srcModule("lib/sharing/push.ts"));
      if (want("O")) await partO(await loader.srcModule("lib/companies/promote-push.ts"));
      if (want("C")) await partC(await loader.srcModule("lib/client-runs/push.ts"));
      if (want("U")) await partU(loader);
    }
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      for (const [k, v] of settingsBefore) await setSetting(k, v);
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = $1)::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE $2)::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = $1 OR campaigns::text LIKE $3)::int AS batches,
                (SELECT count(*) FROM client_keep_out WHERE client_tag = $1 OR email LIKE $2)::int AS kept,
                (SELECT count(*) FROM lead_shares WHERE receiver_tag = $1 OR origin_tag = $4)::int AS shares,
                (SELECT count(*) FROM upload_batches WHERE filename LIKE 'zkv-test-%')::int AS imports,
                (SELECT count(*) FROM enrich_tables WHERE client_tag = $1)::int AS tables,
                (SELECT count(*) FROM enrich_contacts WHERE client_tag = $1)::int AS contacts,
                (SELECT count(*) FROM client_runs WHERE client_tag = $1)::int AS runs,
                (SELECT count(*) FROM aiark_runs WHERE client_tag = $1)::int AS pulls,
                (SELECT count(*) FROM campaign_refill_runs WHERE run_by LIKE 'zkv-test-%')::int AS refills,
                (SELECT count(*) FROM bison_leads WHERE instance_url = $5)::int AS copies,
                (SELECT count(*) FROM audit_logs WHERE strpos(details, $1) > 0)::int AS audit_lines`,
        [TAG, `%.${DOMAIN}`, `%${DOMAIN}%`, ORIGIN, B2B]);
      const settingsNow = new Map();
      for (const k of settingsBefore.keys()) settingsNow.set(k, (await one(`SELECT value FROM enrich_settings WHERE key = $1`, [k]))?.value ?? null);
      cleaned = Object.values(left).every((n) => n === 0) && [...settingsBefore].every(([k, v]) => same(settingsNow.get(k), v));
      section("N. Nothing reached the network, everything removed");
      check("this process made no network call but the made-up install's campaign search", parentRefused === 0, String(parentRefused));
      const refused = readLog().filter((e) => e.status === "refused");
      check("no child reached anything but the made-up install and feed", refused.length === 0, JSON.stringify(refused.slice(0, 3)));
      check("everything this test made is removed and the switches are as they were", cleaned, JSON.stringify(left));
    } catch (e) {
      console.error("cleanup failed:", e?.message ?? e);
    }
    for (const f of [LOG_FILE, PLAN_FILE]) rmSync(f, { force: true });
    await pool.end().catch(() => {});
  }
  console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(counts.failed === 0 && cleaned ? 0 : 1);
}

await main();
