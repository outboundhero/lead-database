#!/usr/bin/env node
// The push worker's same-client guard (scripts/lib/push-attach.mjs
// sameClientGuard, wired in scripts/push-worker.mjs), end to end: a lead the
// target campaign's client already ran, or still holds, in another of its
// campaigns is never attached, whatever pushed it. The case it was built for:
// with the overflow rule on, a contact who finished a client's full "Google +
// Custom" campaign must never be attached to its "Google + Custom 2".
//
// LOCAL DATABASE ONLY: the made-up client ZGD1 ("Made-up zgd one") on a
// made-up install under gd.example.test, made-up leads there, made-up push
// batches; all removed at the end (and any a cut-off run left).
//
//   DATABASE_URL=<the local database> node scripts/test-push-guard.mjs
//
// Run it under the shared local-database lock, with no other push batch open
// (the push worker's housekeeping touches every batch).
//
// Nothing reaches a network. The push worker runs as a child process with
// fetch replaced by a made-up Bison (campaign reads, lead lookups and creates,
// attaches; every request logged) that already holds some of the leads, with
// their campaign entries. Every other address is refused and counted. No real
// key is read.
//
//   G. one push of the client to its "2": the lead that finished the full
//      campaign is skipped with the reason; the one that bounced in the full
//      campaign is attached (bounce re-push); the one that finished another
//      client's campaign is attached; the one sending_paused in the client's
//      paused campaign is skipped; one that finished in a campaign Bison no
//      longer has is skipped (fails closed); a lead Bison does not hold is
//      created and attached; Bison never hears an attach of a skipped lead
//   H. an untagged push naming the 2 by id alone: Bison's own name gives the
//      client, and the finished lead is skipped all the same
//   S. the share settle drops the guard's two reasons as permanent and holds
//      its "cannot confirm"
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { permanentSkipNote } from "./lib/share/settle.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const RUN = randomUUID().slice(0, 8);
const TAG = "ZGD1"; // the made-up client
const DOMAIN = "gd.example.test";
const INST = `b2b.${DOMAIN}`; // its made-up install
const KEYS = { [INST]: `gd-made-up-key-${RUN}` };
const STATE = "VT"; // every lead here
const FULL = 9201; // the client's full Google + Custom campaign
const TWO = 9203; // its "2": the target
const PAUSED = 9204; // the client's paused Outlook campaign
const OTHER = 9301; // another made-up client's finished campaign
const GONE = 9399; // a campaign Bison no longer has (404)
const CAMPAIGNS = {
  [FULL]: { name: `${TAG}: Google + Custom (Made-up)`, status: "active", total_leads: 53_120 },
  [TWO]: { name: `${TAG}: Google + Custom 2 (Made-up)`, status: "draft", total_leads: 0 },
  [PAUSED]: { name: `${TAG}: Outlook (Made-up)`, status: "paused", total_leads: 40 },
  [OTHER]: { name: "ZGE2: Google + Custom (Made-up)", status: "completed", total_leads: 900 },
};

let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison of the child process ───────────────────────────────────
// Plan from GD_PLAN ({ hosts: { host: { key, campaigns: { id: { name, status, total_leads } } } },
// seed: { "host|address": { id, status, lead_campaign_data } } }), every request appended to GD_LOG with the step
// GD_STEP. One String.raw text: no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.GD_PLAN, "utf8"));
const LOG = process.env.GD_LOG;
const STEP = process.env.GD_STEP || "";
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const state = { next: Number(process.env.GD_ID_BASE || 70000), byId: {}, byEmail: {} };
for (const k of Object.keys(plan.seed || {})) {
  const lead = plan.seed[k];
  state.byId[String(lead.id)] = lead;
  state.byEmail[k] = lead;
}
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
const LOG_FILE = join(tmpdir(), `gd-bison-log-${RUN}.jsonl`);
const PLAN_FILE = join(tmpdir(), `gd-bison-plan-${RUN}.json`);
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const logOf = (step) => readLog().filter((e) => e.step === step);
const attachedTo = (entries, cid) => entries.filter((e) => e.method === "POST" && e.path === `/api/campaigns/${cid}/leads/attach-leads` && e.status === 200)
  .flatMap((e) => (e.body?.lead_ids ?? []).map(String));
const anyAttach = (entries) => entries.filter((e) => e.method === "POST" && /\/leads\/attach-leads$/.test(e.path)).flatMap((e) => (e.body?.lead_ids ?? []).map(String));
const campaignReads = (entries, cid) => entries.filter((e) => e.method === "GET" && e.path === `/api/campaigns/${cid}`).length;

const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
let idBase = 400_000;

/** The push worker once, as a child process with the made-up Bison. */
function worker(step) {
  idBase += 10_000;
  const r = spawnSync(process.execPath, ["--import", PRELOAD_URL, WORKER], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), EMAILBISON_BASE_URL: INST,
      GD_PLAN: PLAN_FILE, GD_LOG: LOG_FILE, GD_STEP: step, GD_ID_BASE: String(idBase),
      PUSH_WORKER_ONCE: "1", PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
    },
    encoding: "utf8",
    timeout: 240_000,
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
    const r = worker(step);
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

async function lead(part, name) {
  const email = `zgd-${name.replace(/_/g, "-")}@${domainOf(part)}`;
  names.set(name, email);
  await pool.query(
    `INSERT INTO leads (id, email, first_name, last_name, title, company, city, state, state_code, country_code, location_status, email_type,
                        validation_status, esp, source, domain)
     VALUES ($1, $2, 'Madeup', 'Zgd', 'Owner', 'Zgd Co ' || $3, 'Burlington', $4, $4, 'US', 'resolved', 'personal', 'valid', 'Google', 'Made-up zgd', $5)`,
    [L(name), email, name, STATE, domainOf(part)]);
}

async function client() {
  await pool.query(
    `INSERT INTO client_tags (tag, group_no, b2b_instance, b2c_instance, status, client_type, name, on_groups_tab, churn_cell_state, groups_tab_read_at)
     VALUES ($1, 2, $2, NULL, 'Active', 'Cleaning', 'Made-up zgd one', true, 'empty', now())`, [TAG, INST]);
  await pool.query(
    `INSERT INTO client_targeting (client_tag, countries, include_locations, require_location) VALUES ($1, ARRAY['US'], $2::jsonb, true)`,
    [TAG, JSON.stringify([{ country: "US", state: STATE }])]);
}

async function batch(tag, campaigns, selected) {
  return (await one(
    `INSERT INTO push_batches (campaigns, selected_ids, client_tag, status) VALUES ($1::jsonb, $2::uuid[], $3, 'pending') RETURNING id::text AS id`,
    [JSON.stringify(campaigns), selected, tag])).id;
}
const itemsOf = (batchId) => all(`SELECT lead_id::text AS lead_id, status, error, attached_ids FROM push_items WHERE batch_id = $1`, [batchId]);
const itemOf = async (batchId, name) => (await itemsOf(batchId)).find((i) => i.lead_id === L(name)) ?? null;
const sentTo = (it, cid) => it?.status === "sent" && same((it.attached_ids ?? []).map(String), [String(cid)]);

async function cleanup() {
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = $1 OR campaigns::text LIKE $2)`, [TAG, `%${DOMAIN}%`]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = $1 OR campaigns::text LIKE $2`, [TAG, `%${DOMAIN}%`]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`%.${DOMAIN}`]);
  await pool.query(`DELETE FROM client_targeting WHERE client_tag = $1`, [TAG]);
  await pool.query(`DELETE FROM client_tags WHERE tag = $1 AND name LIKE 'Made-up zgd%'`, [TAG]);
}

// Bison ids of the leads it already holds, with their campaign entries.
const BID = { g_done: 81001, g_bounce: 81002, g_other: 81003, g_paused: 81004, g_gone: 81005, h_done: 81011 };
const ENTRIES = {
  g_done: [{ campaign_id: FULL, status: "sequence_finished", emails_sent: 3, replies: 0, interested: false }],
  g_bounce: [{ campaign_id: FULL, status: "bounced", emails_sent: 1, replies: 0, interested: false }],
  g_other: [{ campaign_id: OTHER, status: "sequence_finished", emails_sent: 4, replies: 0, interested: false }],
  g_paused: [{ campaign_id: PAUSED, status: "sending_paused", emails_sent: 0, replies: 0, interested: false }],
  g_gone: [{ campaign_id: GONE, status: "sequence_finished", emails_sent: 2, replies: 0, interested: false }],
  h_done: [{ campaign_id: FULL, status: "completed", emails_sent: 4, replies: 0, interested: false }],
};

async function main() {
  let cleaned = false;
  try {
    await cleanup();
    const others = await one(
      `SELECT count(*)::int AS n FROM push_batches WHERE status IN ('pending', 'gathering', 'processing', 'scoring')
          AND NOT (client_tag = $1 OR campaigns::text LIKE $2)`, [TAG, `%${DOMAIN}%`]);
    const pushing = await one(`SELECT count(*)::int AS n FROM push_items WHERE status = 'pushing'`);
    if (others.n + pushing.n > 0) {
      check("no other push batch is open in the local database (the worker's housekeeping touches every batch)", false, `${others.n} open, ${pushing.n} pushing`);
      return;
    }
    await client();
    for (const n of ["g_done", "g_bounce", "g_other", "g_paused", "g_gone", "g_new"]) await lead("g", n);
    await lead("h", "h_done");
    const seed = {};
    for (const [n, entries] of Object.entries(ENTRIES)) {
      seed[`${INST}|${E(n).toLowerCase()}`] = { id: BID[n], email: E(n), status: "active", lead_campaign_data: entries };
    }
    writeFileSync(PLAN_FILE, JSON.stringify({ hosts: { [INST]: { key: KEYS[INST], campaigns: CAMPAIGNS } }, seed }));

    // ── G. The client's push to its 2 ──
    section("G. The client's push to its \"2\" (scripts/push-worker.mjs)");
    const g = await batch(TAG, [{ id: String(TWO), name: CAMPAIGNS[TWO].name, instance_url: INST }],
      ["g_done", "g_bounce", "g_other", "g_paused", "g_gone", "g_new"].map(L));
    const rg = await drain("g", [g]);
    const log = logOf("g");
    const toTwo = attachedTo(log, TWO);
    check("the worker ran and prints the guard's marker",
      rg.status === 0 && /same-client guard: a lead the client already ran or holds in another of its campaigns is never attached/.test(rg.out), rg.out.slice(-800));
    const done = await itemOf(g, "g_done");
    check("a lead that finished the full campaign is skipped for the 2, with the reason",
      done?.status === "skipped" && done.error === `already ran in this client's campaign "${CAMPAIGNS[FULL].name}" (#${FULL}): sequence_finished, 3 emails sent`,
      JSON.stringify(done));
    check("... and Bison never hears an attach of it", !anyAttach(log).includes(String(BID.g_done)));
    const bounce = await itemOf(g, "g_bounce");
    check("a lead that bounced in another of the client's campaigns (no reply, no interest) is attached to the 2 (bounce re-push)",
      sentTo(bounce, TWO) && toTwo.includes(String(BID.g_bounce)), JSON.stringify(bounce));
    const other = await itemOf(g, "g_other");
    check("a lead that finished another client's campaign is attached to the 2 (shared contacts are allowed)",
      sentTo(other, TWO) && toTwo.includes(String(BID.g_other)), JSON.stringify(other));
    const paused = await itemOf(g, "g_paused");
    check("a lead sending_paused in the client's paused campaign is skipped, with the reason",
      paused?.status === "skipped" && paused.error === `already in this client's campaign "${CAMPAIGNS[PAUSED].name}" (#${PAUSED}) (sending_paused)` &&
        !anyAttach(log).includes(String(BID.g_paused)), JSON.stringify(paused));
    const gone = await itemOf(g, "g_gone");
    check("a lead that finished in a campaign Bison no longer has (it might be the client's) is skipped: fails closed",
      gone?.status === "skipped" && /^cannot confirm this client's campaign #9399 \(Bison no longer has it; the entry shows sequence_finished, 2 emails sent\)$/.test(gone.error ?? "") &&
        !anyAttach(log).includes(String(BID.g_gone)), JSON.stringify(gone));
    const fresh = await itemOf(g, "g_new");
    const made = log.find((e) => e.made != null && String(e.body?.email ?? "").toLowerCase() === E("g_new").toLowerCase())?.made;
    check("a lead Bison does not hold is created and attached, as before", sentTo(fresh, TWO) && made != null && toTwo.includes(String(made)), JSON.stringify(fresh));
    check("nothing is attached to any campaign but the 2", anyAttach(log).length === toTwo.length && toTwo.length === 3, JSON.stringify(toTwo));
    check("the batch's stored name sufficed for the target: no read of the 2; the entries' campaigns were read",
      campaignReads(log, TWO) === 0 && campaignReads(log, FULL) >= 1 && campaignReads(log, PAUSED) >= 1 && campaignReads(log, OTHER) >= 1 && campaignReads(log, GONE) >= 1);

    // ── H. An untagged push naming the 2 by id alone ──
    section("H. An untagged push naming the 2 by id alone: Bison's name gives the client");
    const h = await batch(null, [{ id: String(TWO), instance_url: INST }], [L("h_done")]);
    const rh = await drain("h", [h]);
    const hd = await itemOf(h, "h_done");
    check("the finished lead is skipped all the same, with the reason",
      rh.status === 0 && hd?.status === "skipped" &&
        hd.error === `already ran in this client's campaign "${CAMPAIGNS[FULL].name}" (#${FULL}): completed, 4 emails sent`, JSON.stringify(hd));
    check("... Bison's name of the 2 was read, and no attach was made", campaignReads(logOf("h"), TWO) >= 1 && anyAttach(logOf("h")).length === 0);

    // ── S. The share settle ──
    section("S. The share settle (scripts/lib/share/settle.mjs permanentSkipNote)");
    check("the guard's two reasons are permanent: dropped 'in_campaign'",
      permanentSkipNote(done?.error) === "in_campaign" && permanentSkipNote(paused?.error) === "in_campaign" &&
        permanentSkipNote(`#1: ${done?.error}; #2: ${paused?.error}`) === "in_campaign");
    check("... its 'cannot confirm' is held (a later read may confirm it)", permanentSkipNote(gone?.error) === null);
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = $1)::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE $2)::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = $1 OR campaigns::text LIKE $3)::int AS batches`,
        [TAG, `%.${DOMAIN}`, `%${DOMAIN}%`]);
      cleaned = Object.values(left).every((n) => n === 0);
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call of its own", parentRefused === 0, String(parentRefused));
      const refused = readLog().filter((e) => e.status === "refused");
      check("the worker reached nothing but the made-up install", refused.length === 0, JSON.stringify(refused.slice(0, 3)));
      check("everything this test made is removed", cleaned, JSON.stringify(left));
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
