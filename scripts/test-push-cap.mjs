#!/usr/bin/env node
// The 50K campaign cap, step 1 (scripts/lib/campaign-cap.mjs and the push
// worker's guard): the pure module, the push worker driven against a made-up
// Bison, and the synchronous push route's switch.
//
// LOCAL DATABASE ONLY: a made-up client XQ5A (named "Made-up xq5 ..."), made-up
// leads at xq5.xxtest.example and made-up push batches, all removed at the end
// (and any left by a run that was cut off). The cap's switch
// (enrich_settings.campaign_cap) is put back as it was.
//
//   node --env-file=.env.local scripts/test-push-cap.mjs
//
// Run it under the shared local-database lock. No other push batch may be
// active in the local database (the worker's housekeeping touches every batch).
//
// Nothing reaches a network. The push worker runs as a child process
// (PUSH_WORKER_ONCE=1, PUSH_INSTANCE=one made-up install) with fetch replaced by
// a made-up Bison that keeps each campaign's lead count; a campaign marked "lag"
// does not count what is attached (as an active campaign can trail an attach);
// every other address is refused and counted. No paid key is read.
//
//   P. the pure module: the switch, the count, the tracker (the lag floor, no
//      double counting, the trust windows)
//   W. the push worker: off = exactly as before (no count is read); on = a
//      campaign gets exactly its room, with Bison's count trailing the attach or
//      not; a full campaign holds every lead before any Bison call; a count that
//      cannot be read attaches nothing and fails the leads after the usual
//      attempts; the switch's limit; a lead with an open and a full campaign is
//      sent with the partial note; off again = as before
//   R. the synchronous route's switch: capEnabled, and the route closes (410)
//      before any Bison work while the cap is on
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import {
  CAP_FULL_TRUST_MS, CAP_LAG_MS, CAP_READ_EVERY_MS, CAP_REASON, CAP_SETTINGS_SQL, CapTracker, DEFAULT_CAP_LIMIT,
  campaignTotal, capEnabled, capKey, capSettings, readCapSettings,
} from "./lib/campaign-cap.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "PUSH_INSTANCE", "PUSH_SPAN_ONLY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;

const RUN = randomUUID().slice(0, 6);
const HOST = "xq5.xxtest.example";
const I1 = "cap-one.xxtest.example";
const KEYS = { [I1]: "xq5-made-up-key-one" };
const TAG = "XQ5A";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The parent never fetches: anything that tries is refused and counted.
let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison the worker talks to (child process preload) ────────────
// Plan from XQ5_PLAN ({ host, firstId, campaigns: { id: { total, lag?, noCount? } } }),
// every request appended to XQ5_LOG with the step XQ5_STEP. One String.raw
// text: no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
const plan = JSON.parse(readFileSync(process.env.XQ5_PLAN, "utf8"));
const LOG = process.env.XQ5_LOG;
const STEP = process.env.XQ5_STEP || "";
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const state = { next: plan.firstId, byId: {}, byEmail: {}, camps: {} };
for (const id of Object.keys(plan.campaigns)) state.camps[id] = { total: plan.campaigns[id].total, members: {} };
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, body: body, auth: headers.Authorization || headers.authorization || null };
  if (u.hostname !== plan.host) {
    entry.status = "refused";
    appendFileSync(LOG, JSON.stringify(entry) + "\n");
    throw Object.assign(new TypeError("fetch failed: no network in this test"), { cause: { code: "ECONNREFUSED" } });
  }
  const reply = (status, b) => { entry.status = status; appendFileSync(LOG, JSON.stringify(entry) + "\n"); return out(status, b); };
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0] === "api" && parts[1] === "leads" && parts.length === 2 && method === "POST") {
    const id = state.next++;
    const lead = { id: id, email: body.email, status: "active", lead_campaign_data: [] };
    state.byId[String(id)] = lead;
    state.byEmail[lower(body.email)] = lead;
    return reply(200, { data: { id: id } });
  }
  if (parts[0] === "api" && parts[1] === "leads" && parts.length === 3 && method === "GET") {
    const key = decodeURIComponent(parts[2]);
    const lead = /^[0-9]+$/.test(key) ? state.byId[key] : state.byEmail[lower(key)];
    return lead ? reply(200, { data: lead }) : reply(404, { data: { success: false, message: "Lead not found" } });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts[3] === "leads" && parts[4] === "attach-leads" && method === "POST") {
    const c = state.camps[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    for (const id of (body && body.lead_ids) || []) {
      if (c.members[String(id)]) continue;
      c.members[String(id)] = true;
      if (!plan.campaigns[parts[2]].lag) c.total++;
    }
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts.length === 3 && method === "GET") {
    const p = plan.campaigns[parts[2]];
    if (!p) return reply(404, { message: "not found" });
    const d = { id: Number(parts[2]), name: "XQ5A: Made-up main " + parts[2], status: "active" };
    if (!p.noCount) d.total_leads = state.camps[parts[2]].total;
    return reply(200, { data: d });
  }
  return reply(404, { message: "not found" });
};
`;
const PLAN_FILE = join(tmpdir(), `xq5-bison-plan-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `xq5-bison-log-${RUN}.jsonl`);
const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function runWorker(step) {
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, WORKER], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), PUSH_WORKER_ONCE: "1", PUSH_INSTANCE: I1,
      PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      XQ5_PLAN: PLAN_FILE, XQ5_LOG: LOG_FILE, XQ5_STEP: step,
    },
    encoding: "utf8",
    timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Runs the worker until none of this test's batches is open (at most six runs); the worker output of every run. */
async function drain(step) {
  let out = "";
  let status = 0;
  for (let i = 0; i < 6; i++) {
    const open = await one(
      `SELECT count(*)::int AS n FROM push_batches b
        WHERE b.client_tag = $1
          AND (b.status IN ('pending', 'gathering') OR (b.status = 'processing' AND EXISTS (
                SELECT 1 FROM push_items i WHERE i.batch_id = b.id AND i.status IN ('pending', 'pushing'))))`,
      [TAG]
    );
    if (open.n === 0) break;
    const r = runWorker(step);
    out += r.out;
    status = r.status;
    if (r.status !== 0) break;
  }
  return { status, out };
}

// ── The database ────────────────────────────────────────────────────────────

let settingBefore; // the campaign_cap row's value before the run, or null when there was none

async function cleanup() {
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = $1)`, [TAG]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = $1`, [TAG]);
  await pool.query(`DELETE FROM client_tags WHERE tag = $1 AND name LIKE 'Made-up xq5%'`, [TAG]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`xq5-%@${HOST}`]);
}

/** Sets the switch (null removes the row). */
async function setCap(value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = 'campaign_cap'`);
  else {
    await pool.query(
      `INSERT INTO enrich_settings (key, value, updated_at) VALUES ('campaign_cap', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(value)]
    );
  }
}

/** n made-up leads for one step: [{ id, email }]. */
async function leads(step, n) {
  return all(
    `INSERT INTO leads (email, first_name, last_name, title, company, city, state, domain,
                        country_code, location_status, email_type, validation_status)
     SELECT 'xq5-' || $1 || '-' || g || '-' || $2 || '@' || $3, 'First' || g, 'Madeup', 'Owner', 'Xq5 ' || $1 || ' Co ' || g,
            'Phoenix', 'AZ', $3, 'US', 'resolved', 'personal', 'valid'
       FROM generate_series(1, $4::int) g
     RETURNING id, email`,
    [step, RUN, HOST, n]
  );
}

async function batch(campaignIds, leadIds) {
  const campaigns = campaignIds.map((id) => ({ id: String(id), name: `${TAG}: Made-up main ${id}`, instance_url: I1 }));
  return (await one(
    `INSERT INTO push_batches (campaigns, selected_ids, client_tag, status) VALUES ($1::jsonb, $2::uuid[], $3, 'pending') RETURNING id`,
    [JSON.stringify(campaigns), leadIds, TAG]
  )).id;
}

const itemsOf = async (batchId) =>
  all(`SELECT lead_id, email, status, error, attempts FROM push_items WHERE batch_id = $1`, [batchId]);
const tally = (items) => items.reduce((m, i) => ({ ...m, [i.status]: (m[i.status] ?? 0) + 1 }), {});
const attachedTo = (log, id) => log.filter((e) => e.method === "POST" && e.path === `/api/campaigns/${id}/leads/attach-leads` && e.status === 200)
  .reduce((n, e) => n + (e.body?.lead_ids?.length ?? 0), 0);
const sizeReads = (log, id) => log.filter((e) => e.method === "GET" && e.path === `/api/campaigns/${id}`).length;
const leadCalls = (log, email) => log.filter((e) => JSON.stringify(e).toLowerCase().includes(email.toLowerCase()) ||
  JSON.stringify(e).toLowerCase().includes(encodeURIComponent(email).toLowerCase())).length;

// ── P. The pure module ──────────────────────────────────────────────────────

function partP() {
  section("P. scripts/lib/campaign-cap.mjs");
  check("capSettings: no row, or anything but enabled: true, is off with the default limit",
    [null, undefined, {}, { enabled: false }, { enabled: "true" }, { enabled: 1 }, [], "on", 7].every((v) => same(capSettings(v), { enabled: false, limit: DEFAULT_CAP_LIMIT })) &&
      DEFAULT_CAP_LIMIT === 50_000);
  check("capSettings: on, with the switch's whole-number limit, else the default",
    same(capSettings({ enabled: true }), { enabled: true, limit: 50_000 }) && same(capSettings({ enabled: true, limit: 49_960 }), { enabled: true, limit: 49_960 }) &&
      [0, -5, 1.5, "50000", null, Number.NaN, Number.POSITIVE_INFINITY].every((limit) => capSettings({ enabled: true, limit }).limit === 50_000));
  check("CAP_REASON is the text the refill and ReplyRouter were given", CAP_REASON === "campaign at the 50K cap");
  check("the switch's statement reads one row", /^SELECT value FROM enrich_settings WHERE key = 'campaign_cap'$/.test(CAP_SETTINGS_SQL));

  check("campaignTotal: { data: { total_leads } }, the bare campaign, a numeric string",
    campaignTotal({ data: { total_leads: 49_950 } }, 1) === 49_950 && campaignTotal({ total_leads: 0 }, 1) === 0 && campaignTotal({ data: { total_leads: " 12 " } }, 1) === 12);
  const bad = [null, {}, { data: {} }, { data: { total_leads: null } }, { data: { total_leads: -1 } }, { data: { total_leads: 1.5 } }, { data: { total_leads: "12a" } }, "x"]
    .filter((j) => { try { campaignTotal(j, 77); return true; } catch (e) { return !/campaign #77/.test(e.message); } });
  check("campaignTotal: no count, or not a whole count, throws (a lead is never attached on a guess)", bad.length === 0, JSON.stringify(bad));

  let clock = 1_000_000;
  const tr = new CapTracker({ now: () => clock });
  const k = capKey("i.example", "9");
  check("capKey: install and id", k === "i.example|9");
  check("CapTracker: nothing known before a read (room null, a read is needed, not full)",
    tr.room(k, 50_000) === null && tr.estimate(k) === null && tr.needsRead(k, 50_000, 0) && !tr.knownFull(k, 50_000));
  tr.noteAdded(k, 5);
  check("... an attach with no reading adds nothing", tr.estimate(k) === null);
  tr.noteRead(k, 49_850);
  check("after a read: its count, room = limit - count", tr.estimate(k) === 49_850 && tr.room(k, 50_000) === 150);
  check("needsRead: fresh and roomy = no; under the low-room mark = yes", !tr.needsRead(k, 50_000, 100) && tr.needsRead(k, 50_000, 200));
  tr.noteAdded(k, 100);
  check("noteAdded counts this process's attaches", tr.room(k, 50_000) === 50);
  clock += 1_000;
  tr.noteRead(k, 49_850);
  check("THE LAG FLOOR: a read that does not show this process's own recent attach never lowers the estimate",
    tr.estimate(k) === 49_950 && tr.room(k, 50_000) === 50);
  tr.noteRead(k, 49_950);
  check("NO DOUBLE COUNT: a read that does show them counts each once", tr.estimate(k) === 49_950);
  tr.noteRead(k, 49_980);
  check("a read above the floor (someone else attached) is taken", tr.estimate(k) === 49_980 && tr.room(k, 50_000) === 20);
  tr.noteAdded(k, 20);
  check("knownFull: a fresh reading at the limit", tr.knownFull(k, 50_000) && tr.room(k, 50_000) === 0 && !tr.knownFull(k, 50_001));
  clock += CAP_FULL_TRUST_MS + 1;
  check("knownFull: not after the trust window (the count is read again first)", !tr.knownFull(k, 50_000) && tr.needsRead(k, 50_000, 0));
  clock += CAP_LAG_MS;
  tr.noteRead(k, 49_900);
  check("after the lag window with no attach from here, a read is taken as it is (trimmed or dropped leads stop counting)",
    tr.estimate(k) === 49_900 && tr.room(k, 50_000) === 100);
  check("needsRead: older than the read interval = yes", (() => { clock += CAP_READ_EVERY_MS + 1; return tr.needsRead(k, 50_000, 0); })());
  const t2 = new CapTracker({ now: () => clock });
  t2.noteRead("a|1", 60_000);
  check("a campaign over the limit has negative room and is full", t2.room("a|1", 50_000) === -10_000 && t2.knownFull("a|1", 50_000));
  check("each campaign has its own count", t2.estimate("a|2") === null && t2.estimate("b|1") === null);
}

// ── W. The push worker against a made-up Bison ──────────────────────────────

async function partW() {
  section("W. scripts/push-worker.mjs against a made-up Bison");
  const others = await one(
    `SELECT count(*)::int AS n FROM push_batches
      WHERE coalesce(client_tag, '') <> $1 AND status IN ('pending', 'gathering', 'processing', 'scoring', 'cancelled')`, [TAG]
  );
  const pushing = await one(
    `SELECT count(*)::int AS n FROM push_items i JOIN push_batches b ON b.id = i.batch_id WHERE i.status = 'pushing' AND coalesce(b.client_tag, '') <> $1`, [TAG]
  );
  if (others.n + pushing.n > 0) {
    check("no other push batch is active in the local database (the worker's housekeeping touches every batch)", false,
      `${others.n} active batch(es), ${pushing.n} item(s) pushing: not running the worker`);
    return;
  }

  const L = {
    w0: await leads("w0", 120), w1: await leads("w1", 300), w2: await leads("w2", 300), w3: await leads("w3", 30),
    w4: await leads("w4", 10), w5: await leads("w5", 30), w6: await leads("w6", 20), w7: await leads("w7", 20),
  };
  const ids = Object.values(L).flat().map((l) => l.id);
  const conds = (await one(`SELECT fn_client_eligibility_conditions($1) AS c`, [TAG])).c ?? [];
  const eligible = (await all(`SELECT l.id FROM leads l WHERE l.id = ANY($1::uuid[])${conds.length ? ` AND ${conds.join(" AND ")}` : ""}`, [ids])).length;
  check("(the made-up leads pass the made-up client's push-time conditions)", eligible === ids.length, `${eligible} of ${ids.length}`);

  writeFileSync(PLAN_FILE, JSON.stringify({
    host: I1,
    firstId: 50_001,
    campaigns: {
      951: { total: 49_950, lag: true }, // W0: cap off
      952: { total: 49_850, lag: true }, // W1: room 150, Bison's count trails the attach
      956: { total: 49_850 }, //            W2: room 150, Bison counts at once
      953: { total: 50_000 }, //            W3, W6: full
      954: { total: 10, noCount: true }, // W4: no count in the answer
      955: { total: 49_950 }, //            W5: the switch's own limit
      957: { total: 100 }, //               W6: plenty of room
      958: { total: 60_000 }, //            W7: cap off again
    },
  }));
  const byStep = (step) => readLog().filter((e) => e.step === step);
  const status = async (id) => (await one(`SELECT status FROM push_batches WHERE id = $1`, [id]))?.status;

  // ── W0: cap off (no row): exactly as before ──
  await setCap(null);
  const B0 = await batch([951], L.w0.map((l) => l.id));
  const r0 = await drain("w0");
  const log0 = byStep("w0");
  const it0 = tally(await itemsOf(B0));
  check("the worker ran with the cap off and exited cleanly", r0.status === 0, r0.out.slice(-600));
  check("W0. off: a campaign at 49,950 takes all 120 (no cap)", same(it0, { sent: 120 }) && attachedTo(log0, 951) === 120, JSON.stringify(it0));
  check("W0. off: no campaign count is read at all", sizeReads(log0, 951) === 0, String(sizeReads(log0, 951)));
  check("W0. the worker says the cap is off", /campaign cap off/.test(r0.out));

  // ── switch on ──
  await setCap({ enabled: true, limit: 50_000 });

  // ── W1: room 150, Bison's count trails the attach ──
  const B1 = await batch([952], L.w1.map((l) => l.id));
  const r1 = await drain("w1");
  const log1 = byStep("w1");
  const i1 = await itemsOf(B1);
  const t1 = tally(i1);
  check("the worker ran with the cap on and exited cleanly", r1.status === 0, r1.out.slice(-600));
  check("W1. the worker says the cap is on, with its limit", /campaign cap on: no campaign gets more than 50000 leads/.test(r1.out));
  check("W1. a campaign with room for 150 gets exactly 150, though Bison's count never showed them (the lag floor)",
    t1.sent === 150 && attachedTo(log1, 952) === 150, JSON.stringify(t1));
  check("W1. the other 150 are skipped with the cap's reason", t1.skipped === 150 && i1.filter((i) => i.status === "skipped").every((i) => i.error === CAP_REASON),
    JSON.stringify(i1.find((i) => i.status === "skipped" && i.error !== CAP_REASON) ?? null));
  const untouched1 = i1.filter((i) => i.status === "skipped" && leadCalls(log1, i.email) === 0).length;
  check("W1. leads of a later cycle, once the campaign is known full, are held before any Bison call for them",
    untouched1 >= 100, `${untouched1} held lead(s) with no call`);
  check("W1. the count was read (and read again near the cap)", sizeReads(log1, 952) >= 2, String(sizeReads(log1, 952)));
  check("W1. the worker logs what the cap held", /campaign cap: held \d+ lead\(s\) for the refill: cap-one\.xxtest\.example #952 \(\d+\)/.test(r1.out));
  check("W1. the batch completed", (await status(B1)) === "complete");

  // ── W2: room 150, Bison counts at once ──
  const B2 = await batch([956], L.w2.map((l) => l.id));
  const r2 = await drain("w2");
  const log2 = byStep("w2");
  const t2 = tally(await itemsOf(B2));
  check("W2. a campaign with room for 150 whose count shows each attach gets exactly 150 (never counted twice)",
    r2.status === 0 && t2.sent === 150 && t2.skipped === 150 && attachedTo(log2, 956) === 150, JSON.stringify(t2));

  // ── W3: a full campaign ──
  const B3 = await batch([953], L.w3.map((l) => l.id));
  const r3 = await drain("w3");
  const log3 = byStep("w3");
  const i3 = await itemsOf(B3);
  check("W3. a campaign at 50,000 gets nothing: every lead skipped with the cap's reason",
    r3.status === 0 && i3.length === 30 && i3.every((i) => i.status === "skipped" && i.error === CAP_REASON), JSON.stringify(tally(i3)));
  check("W3. ... and Bison was never asked about any of its leads (no lookup, no create, no attach)",
    L.w3.every((l) => leadCalls(log3, l.email) === 0) && attachedTo(log3, 953) === 0 &&
      !log3.some((e) => e.path === "/api/leads" || e.path.startsWith("/api/leads/") || e.path.includes("attach-leads")),
    JSON.stringify(log3.map((e) => `${e.method} ${e.path}`).slice(0, 8)));
  check("W3. its count was read once", sizeReads(log3, 953) === 1, String(sizeReads(log3, 953)));

  // ── W4: no count in Bison's answer ──
  const B4 = await batch([954], L.w4.map((l) => l.id));
  const r4 = await drain("w4");
  const log4 = byStep("w4");
  const i4 = await itemsOf(B4);
  check("W4. a count that cannot be read attaches nothing", r4.status === 0 && attachedTo(log4, 954) === 0 &&
    !log4.some((e) => e.path.includes("/campaigns/954/leads")), JSON.stringify(tally(i4)));
  check("W4. ... its leads are tried again and fail after the usual attempts, with the reason",
    i4.length === 10 && i4.every((i) => i.status === "failed" && i.attempts === 3 && /could not read campaign #954's lead count for the 50K cap: Bison gave no lead count/.test(i.error ?? "")),
    JSON.stringify(i4[0]));
  check("W4. the worker warned it could not read the count before the cycle", /campaign cap: could not read cap-one\.xxtest\.example #954 before the cycle/.test(r4.out));

  // ── W5: the switch's own limit ──
  await setCap({ enabled: true, limit: 49_960 });
  const B5 = await batch([955], L.w5.map((l) => l.id));
  const r5 = await drain("w5");
  const t5 = tally(await itemsOf(B5));
  check("W5. the switch's limit applies: 49,950 of 49,960 takes 10 of 30", r5.status === 0 && t5.sent === 10 && t5.skipped === 20 &&
    attachedTo(byStep("w5"), 955) === 10 && /no campaign gets more than 49960 leads/.test(r5.out), JSON.stringify(t5));
  await setCap({ enabled: true, limit: 50_000 });

  // ── W6: one lead, an open campaign and a full one ──
  const B6 = await batch([957, 953], L.w6.map((l) => l.id));
  const r6 = await drain("w6");
  const log6 = byStep("w6");
  const i6 = await itemsOf(B6);
  check("W6. a lead bound for an open and a full campaign is sent to the open one, with the partial note naming the full one",
    r6.status === 0 && i6.length === 20 && i6.every((i) => i.status === "sent" && i.error === `partial: not added to #953: ${CAP_REASON}`) &&
      attachedTo(log6, 957) === 20 && attachedTo(log6, 953) === 0, JSON.stringify(i6[0]));
  const tc = await one(`SELECT target_campaigns, attached_ids FROM push_items WHERE batch_id = $1 LIMIT 1`, [B6]);
  check("W6. ... its targets are both campaigns, attached only to the open one",
    same((tc?.target_campaigns ?? []).map((t) => String(t.id)).sort(), ["953", "957"]) && same((tc?.attached_ids ?? []).map(String), ["957"]), JSON.stringify(tc));

  // ── W7: off again ──
  await setCap({ enabled: false, limit: 50_000 });
  const B7 = await batch([958], L.w7.map((l) => l.id));
  const r7 = await drain("w7");
  const log7 = byStep("w7");
  const t7 = tally(await itemsOf(B7));
  check("W7. switched off again: a campaign at 60,000 takes all 20, and no count is read",
    r7.status === 0 && same(t7, { sent: 20 }) && attachedTo(log7, 958) === 20 && sizeReads(log7, 958) === 0, JSON.stringify(t7));

  const log = readLog();
  check("W. every call carried the install's made-up key", log.every((e) => e.status === "refused" || e.auth === `Bearer ${KEYS[I1]}`));
  const refused = log.filter((e) => e.status === "refused");
  check("W. the worker reached nothing but the made-up install", refused.length === 0, JSON.stringify(refused.slice(0, 3)));
}

// ── R. The synchronous push route's switch ──────────────────────────────────

async function partR() {
  section("R. POST /api/bison/push closes while the cap is on");
  await setCap(null);
  const off1 = await capEnabled(pool);
  await setCap({ enabled: "true" });
  const off2 = await capEnabled(pool);
  await setCap({ enabled: true });
  const on = await capEnabled(pool);
  const read = await readCapSettings(pool);
  check("capEnabled: no row, or enabled not exactly true, is off; enabled true is on", off1 === false && off2 === false && on === true && same(read, { enabled: true, limit: 50_000 }));
  const missing = await readCapSettings({ query: async () => { throw Object.assign(new Error("relation \"enrich_settings\" does not exist"), { code: "42P01" }); } });
  check("readCapSettings: a database without enrich_settings is off", same(missing, { enabled: false, limit: 50_000 }));
  let threw = null;
  try { await readCapSettings({ query: async () => { throw Object.assign(new Error("made-up connection failure"), { code: "08006" }); } }); } catch (e) { threw = e; }
  check("readCapSettings: any other failure throws (never read as off)", threw?.code === "08006");

  const src = readFileSync(new URL("../src/app/api/bison/push/route.ts", import.meta.url), "utf8");
  const at = (s) => src.indexOf(s);
  check("the route reads the switch after the role check and before any Bison work, and answers 410 while it is on",
    at("capEnabled(getPool())") > at("Only owners, admins, and managers") && at("capEnabled(getPool())") < at("bisonAuthFor(undefined)") &&
      at("capEnabled(getPool())") > 0 && /closed while the 50K campaign cap is on[\s\S]{0,200}status: 410/.test(src));
  check("the route imports the switch from the cap module", /import \{ capEnabled \} from "\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/scripts\/lib\/campaign-cap\.mjs";/.test(src));
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.enrich_settings') AS s, to_regclass('public.push_items') AS p`);
  if (!reg?.s || !reg.p) {
    console.error("Refusing to run: enrich_settings (124) or push_items is not in the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = $1 AND (name IS NULL OR name NOT LIKE 'Made-up xq5%')`, [TAG]);
  if (clash.length) {
    console.error(`Refusing to run: client tag ${TAG} exists and is not this test's.`);
    process.exit(1);
  }
  settingBefore = (await one(CAP_SETTINGS_SQL))?.value ?? null;
  let cleaned = false;
  try {
    await cleanup();
    await pool.query(
      `INSERT INTO client_tags (tag, b2b_instance, status, client_type, name) VALUES ($1, $2, 'Active', 'Cleaning', $3)`,
      [TAG, I1, "Made-up xq5 client"]
    );
    partP();
    await partW();
    await partR();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      await setCap(settingBefore);
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = $1)::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE $2)::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = $1)::int AS batches,
                (${CAP_SETTINGS_SQL}) AS setting`,
        [TAG, `xq5-%@${HOST}`]
      );
      cleaned = left.tags === 0 && left.leads === 0 && left.batches === 0 && same(left.setting ?? null, settingBefore);
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call", parentRefused === 0, String(parentRefused));
      check("everything this test made is removed and the switch is as it was", cleaned, JSON.stringify(left));
    } catch (e) {
      console.error("cleanup failed:", e?.message ?? e);
    }
    for (const f of [PLAN_FILE, LOG_FILE]) rmSync(f, { force: true });
    await pool.end().catch(() => {});
  }
  console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(counts.failed === 0 && cleaned ? 0 : 1);
}

await main();
