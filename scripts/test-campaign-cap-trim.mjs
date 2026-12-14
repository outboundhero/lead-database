#!/usr/bin/env node
// The 50K cap, step 2: the trim (scripts/campaign-cap-trim.mjs, its rules in
// scripts/lib/campaign-cap-trim.mjs, migration 145), run end to end against a
// made-up Bison and a made-up ReplyRouter hard-reset feed.
//
// LOCAL DATABASE ONLY, with 145 applied: made-up clients XQ7A, XQ7B and XQ7C
// (named "Made-up xq7 ..."), made-up leads at xq7.xxtest.example, plans made
// by "xq7-test-<run>", all removed at the end (and any a cut-off run left).
// The cap's switch (enrich_settings.campaign_cap) is put back as it was.
//
//   node --env-file=.env.local scripts/test-campaign-cap-trim.mjs
//
// Run it under the shared local-database lock. The cap is 20 here, so the
// made-up campaigns hold tens of contacts, not tens of thousands.
//
// Nothing reaches a network. The trim runs as a child process with fetch
// replaced by a made-up Bison (two installs) and a made-up ReplyRouter feed.
// Bison keeps its state in a file, so one run sees what the last one removed;
// it lists 15 a page newest first by cursor, refuses a removal naming a lead
// not in the campaign (422 with its position), and can be told to answer 429
// once, to lose an answer after removing, to die after removing, to answer OK
// and remove nothing, or to see a contact taken out by someone else as it is
// listed. Every other address is refused and counted. No real key is read.
//
//   P. the rules, one by one
//   D. the plan: what is planned and skipped and why, the newest contacts
//      looked at, the campaign lists paged, a tag search, one campaign, no
//      feed, a campaign trimmed in the last hour; never a removal
//   R. the real run: every refusal (switch off, no feed, another limit, a bad
//      id, an old plan), the lease, --max then carrying on (newest first,
//      exactly the excess, the record of each contact, calls of at most
//      --per-call), a campaign with too few that may go (short), a 429, a
//      contact someone else took out, a lost answer, a run that died after a
//      removal, Bison answering OK but keeping the contacts, a reset that
//      started, the watchdog; never an emailed or kept contact removed
//   S. --status
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import { CAP_SETTINGS_SQL } from "./lib/campaign-cap.mjs";
import {
  FLUSH_AFTER_MS, PER_CALL_MAX, PLAN_HOURS, RECENT_MINUTES, RESUME_DAYS, TRIM_LEASE_KEY,
  campaignPlan, confirmRefusal, deletePositions, isNurtureName, leadCursor, openResets, pickVerdict,
  resetFeedConfig, standing, trimTarget,
} from "./lib/campaign-cap-trim.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "REPLYROUTER_URL", "HARD_RESET_FEED_KEY",
  "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Same keys and values, in any key order (jsonb keeps its own order). */
const sameMap = (a, b) => {
  const norm = (o) => JSON.stringify(Object.keys(o ?? {}).sort().map((k) => [k, o[k]]));
  return a != null && b != null && norm(a) === norm(b);
};

const RUN = randomUUID().slice(0, 6);
const BY = `xq7-test-${RUN}`;
const HOST = "xq7.xxtest.example";
const I1 = "trim-one.xxtest.example";
const I2 = "trim-two.xxtest.example";
const RRH = "rr-feed.xxtest.example";
const RR_KEY = `xq7-made-up-feed-key-${RUN}`;
const KEYS = { [I1]: `xq7-made-up-key-one-${RUN}`, [I2]: `xq7-made-up-key-two-${RUN}` };
const LIMIT = 20;

// The parent never fetches: anything that tries is refused and counted.
let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 4 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up Bison and ReplyRouter (child process preload) ────────────────
// State in TRIM_STATE (read at start, written after every change), every
// request appended to TRIM_LOG with the step TRIM_STEP. One String.raw text:
// no backticks or template slots in here.
const PRELOAD = String.raw`
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const STATE = process.env.TRIM_STATE;
const LOG = process.env.TRIM_LOG;
const STEP = process.env.TRIM_STEP || "";
const state = JSON.parse(readFileSync(STATE, "utf8"));
const save = () => writeFileSync(STATE, JSON.stringify(state));
const out = (status, body, headers) => new Response(JSON.stringify(body), { status: status, headers: Object.assign({ "content-type": "application/json" }, headers || {}) });
const enc = (id) => Buffer.from(JSON.stringify({ "leads.id": id, _pointsToNextItems: true })).toString("base64url");
const dec = (c) => { try { return Number(JSON.parse(Buffer.from(String(c), "base64url").toString("utf8"))["leads.id"]); } catch (e) { return NaN; } };
const camp = (inst, id) => { const c = inst.campaigns[String(id)]; return { id: Number(id), name: c.name, status: c.status, total_leads: c.members.length, total_leads_contacted: c.contacted }; };
const removeFrom = (inst, cid, id) => {
  const c = inst.campaigns[String(cid)];
  c.members = c.members.filter((x) => x !== id);
  const l = inst.leads[String(id)];
  if (l) l.lead_campaign_data = l.lead_campaign_data.filter((e) => String(e.campaign_id) !== String(cid));
};
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const auth = headers.Authorization || headers.authorization || null;
  const entry = { step: STEP, method: method, host: u.hostname, path: u.pathname, query: u.search, ids: body && body.lead_ids ? body.lead_ids : null };
  const reply = (status, b, h) => { entry.status = status; appendFileSync(LOG, JSON.stringify(entry) + "\n"); return out(status, b, h); };
  if (u.hostname === state.rr.host) {
    if (auth !== "Bearer " + state.rr.key) return reply(401, { error: "Unauthorized" });
    if (u.pathname !== "/api/hard-reset/status" || method !== "GET") return reply(404, { error: "not found" });
    const tag = String(u.searchParams.get("tag") || "").toUpperCase();
    return reply(200, { ok: true, since: u.searchParams.get("since"), resets: state.rr.resets[tag] || [], next_since: null, next_after_id: null });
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
    const search = String(u.searchParams.get("search") || "").toLowerCase();
    const list = Object.keys(inst.campaigns).map(Number).sort((a, b) => a - b).map((id) => camp(inst, id))
      .filter((c) => !search || c.name.toLowerCase().includes(search));
    const page = Number(u.searchParams.get("page") || 1);
    return reply(200, { data: list.slice((page - 1) * 15, page * 15), meta: { current_page: page, last_page: Math.max(1, Math.ceil(list.length / 15)), total: list.length } });
  }
  if (parts.length === 3 && parts[1] === "campaigns" && method === "GET") {
    return inst.campaigns[parts[2]] ? reply(200, { data: camp(inst, parts[2]) }) : reply(404, { message: "not found" });
  }
  if (parts.length === 4 && parts[1] === "campaigns" && parts[3] === "leads" && method === "GET") {
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    let ids = c.members.slice().sort((a, b) => b - a);
    const cur = u.searchParams.get("cursor");
    if (cur) { const below = dec(cur); ids = ids.filter((x) => x < below); }
    const page = ids.slice(0, 15);
    const data = page.map((id) => JSON.parse(JSON.stringify(inst.leads[String(id)])));
    const f = state.faults[u.hostname + "#" + parts[2]] || {};
    if (f.goneOnList && f.goneOnList.length && (!f.goneStep || f.goneStep === STEP)) {
      const hit = page.filter((id) => f.goneOnList.includes(id));
      for (const id of hit) removeFrom(inst, parts[2], id);
      f.goneOnList = f.goneOnList.filter((id) => !hit.includes(id));
      if (hit.length) save();
    }
    return reply(200, { data: data, meta: { path: u.pathname, per_page: 15, next_cursor: ids.length > 15 ? enc(page[page.length - 1]) : null, prev_cursor: null } });
  }
  if (parts.length === 4 && parts[1] === "campaigns" && parts[3] === "leads" && method === "DELETE") {
    const key = u.hostname + "#" + parts[2];
    const c = inst.campaigns[parts[2]];
    if (!c) return reply(404, { message: "not found" });
    const f = state.faults[key] || {};
    state.counters[key] = (state.counters[key] || 0) + 1;
    save();
    if (f.delete429 > 0) { f.delete429--; save(); return reply(429, { message: "Too Many Attempts." }, { "retry-after": String(f.retryAfter || 1) }); }
    const ids = (body && body.lead_ids) || [];
    if (f.sticky) return reply(200, { data: { success: true, message: "Leads removed from campaign" } });
    const bad = ids.map((id, k) => (c.members.includes(id) ? -1 : k)).filter((k) => k >= 0);
    if (bad.length) {
      const errors = {};
      for (const k of bad) errors["lead_ids." + k] = ["The selected lead_ids." + k + " is invalid."];
      return reply(422, { message: "The selected lead_ids." + bad[0] + " is invalid.", errors: errors });
    }
    for (const id of ids) removeFrom(inst, parts[2], id);
    save();
    if (f.lostAnswer > 0) { f.lostAnswer--; save(); return reply(500, { message: "Server Error" }); }
    if (f.crashAfterDelete && state.counters[key] === f.crashAfterDelete) {
      entry.status = "died";
      appendFileSync(LOG, JSON.stringify(entry) + "\n");
      process.exit(9);
    }
    return reply(200, { data: { success: true, message: "Leads removed from campaign" } });
  }
  if (parts.length === 3 && parts[1] === "leads" && method === "GET") {
    const l = inst.leads[parts[2]];
    return l ? reply(200, { data: l }) : reply(404, { data: { success: false, message: "Lead not found" } });
  }
  return reply(404, { message: "not found" });
};
`;
const STATE_FILE = join(tmpdir(), `xq7-bison-state-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `xq7-bison-log-${RUN}.jsonl`);
const SCRIPT = fileURLToPath(new URL("./campaign-cap-trim.mjs", import.meta.url));
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const readState = () => JSON.parse(readFileSync(STATE_FILE, "utf8"));
const logOf = (step) => readLog().filter((e) => e.step === step);
const deletes = (entries) => entries.filter((e) => e.method === "DELETE");

/** The trim as a child process. env: feed on unless { feed: false }. */
function trim(step, args, { feed = true } = {}) {
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, SCRIPT, ...args, `--by=${BY}`], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS),
      REPLYROUTER_URL: feed ? `https://${RRH}` : "", HARD_RESET_FEED_KEY: feed ? RR_KEY : "",
      TRIM_STATE: STATE_FILE, TRIM_LOG: LOG_FILE, TRIM_STEP: step,
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
const planIdOf = (out) => /plan id: ([0-9a-f-]{36})/.exec(out)?.[1] ?? null;

// ── The made-up Bison's data ─────────────────────────────────────────────────

const emailOf = (id) => `xq7-${RUN}-${id}@${HOST}`;
const MIXED = 1051;                                  // Bison spells this one with capitals
const bisonEmail = (id) => (id === MIXED ? `XQ7-${RUN}-${id}@Xq7.xxtest.example` : emailOf(id));
const entry = (cid, { status = "in_sequence", sent = 0, replies = 0, interested = false } = {}) =>
  ({ campaign_id: Number(cid), status, status_reason: null, emails_sent: sent, replies, opens: 0, interested });

function buildState() {
  const st = {
    installs: { [I1]: { key: KEYS[I1], campaigns: {}, leads: {} }, [I2]: { key: KEYS[I2], campaigns: {}, leads: {} } },
    faults: {}, counters: {},
    rr: { host: RRH, key: RR_KEY, resets: { XQ7B: [{ clientTag: "XQ7B", resetId: 77, kind: "hard", state: "in-progress", step: "importing", leads: { status: "loading" } }] } },
  };
  const camp = (inst, id, name, status, contacted = 0) => { st.installs[inst].campaigns[String(id)] = { name, status, contacted, members: [] }; };
  const lead = (inst, cid, id, { entries = null, extra = [], status = "unverified", overall = null, ...e } = {}) => {
    const list = entries ?? [entry(cid, e), ...extra];
    const sent = list.reduce((n, x) => n + x.emails_sent, 0);
    const replies = list.reduce((n, x) => n + x.replies, 0);
    st.installs[inst].leads[String(id)] = {
      id, uuid: `xq7-${id}`, email: bisonEmail(id), first_name: "Madeup", last_name: "Xq7", status,
      lead_campaign_data: list,
      overall_stats: overall ?? { emails_sent: sent, opens: 0, replies, unique_replies: replies, unique_opens: 0 },
      created_at: "2026-12-01T00:00:00.000000Z", updated_at: "2026-12-01T00:00:00.000000Z",
    };
    st.installs[inst].campaigns[String(cid)].members.push(id);
  };
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

  // Install one.
  camp(I1, 101, "XQ7A: Google + Custom (Made-up)", "active", 13);
  for (const id of range(1001, 1012)) lead(I1, 101, id, { sent: 2 });
  for (const id of range(1013, 1052)) lead(I1, 101, id);
  lead(I1, 101, 1053, { entries: [entry(101), entry(101)] });                                   // listed twice
  lead(I1, 101, 1054, { overall: { emails_sent: 0, opens: 0 } });                               // no reply count
  lead(I1, 101, 1055, { status: "unverified", entries: [entry(101, { status: "stopped" })] });  // stopped, never emailed
  lead(I1, 101, 1056, { status: "bounced" });
  lead(I1, 101, 1057, { extra: [entry(9001, { interested: true })] });                          // interested elsewhere
  lead(I1, 101, 1058, { extra: [entry(9002, { status: "stopped", sent: 3, replies: 1 })] });   // replied elsewhere
  lead(I1, 101, 1059, { sent: 1 });                                                             // emailed here
  lead(I1, 101, 1060, { extra: [entry(9003, { status: "sequence_finished", sent: 4 })] });     // emailed elsewhere only: may go
  camp(I1, 102, "XQ7A: Outlook (Made-up)", "active", 24);
  for (const id of range(1101, 1124)) lead(I1, 102, id, { sent: 1 });
  for (const id of range(1125, 1130)) lead(I1, 102, id);
  camp(I1, 103, "XQ7A: Gmail + Others (Nurture)", "active");
  for (const id of range(1201, 1240)) lead(I1, 103, id);
  camp(I1, 104, "XQ7A: Old main (Made-up)", "archived");
  for (const id of range(1501, 1540)) lead(I1, 104, id);
  camp(I1, 105, "XQ7Z: Unknown client (Made-up)", "active");
  for (const id of range(1601, 1640)) lead(I1, 105, id);
  camp(I1, 106, "XQ7B: Google + Custom (Made-up)", "active");
  for (const id of range(1301, 1340)) lead(I1, 106, id);
  camp(I1, 107, "XQ7A: Small (Made-up)", "active");
  for (const id of range(1701, 1715)) lead(I1, 107, id);
  camp(I1, 108, "Made-up campaign without a tag", "active");
  for (const id of range(1801, 1840)) lead(I1, 108, id);
  // 1060's other campaign (sequence finished there): a campaign the install knows, not a Nurture one,
  // so the trim's Nurture rule (an unknown campaign keeps a contact) lets 1060 go.
  camp(I1, 9003, "XQ7A: Old sequence (Made-up)", "completed");
  camp(I1, 109, "XQ7A: Watchdog (Made-up)", "active");
  for (const id of range(1401, 1460)) lead(I1, 109, id);
  st.faults[`${I1}#109`] = { delete429: 1, retryAfter: 2 };
  for (const id of range(120, 139)) camp(I1, id, `XQ7A: Filler ${id} (Made-up)`, "draft");      // a second page of campaigns

  // Install two.
  camp(I2, 201, "XQ7C: Google + Custom (Made-up)", "active");
  for (const id of range(2001, 2030)) lead(I2, 201, id);
  st.faults[`${I2}#201`] = { delete429: 1, retryAfter: 1, goneOnList: [2028], goneStep: "R8" };
  camp(I2, 202, "XQ7A: Wrong install (Made-up)", "active");
  for (const id of range(2401, 2440)) lead(I2, 202, id);
  camp(I2, 203, "XQ7C: Outlook (Made-up)", "active");
  for (const id of range(2101, 2125)) lead(I2, 203, id);
  st.faults[`${I2}#203`] = { lostAnswer: 1 };
  camp(I2, 204, "XQ7C: SEGs (Made-up)", "active");
  for (const id of range(2201, 2225)) lead(I2, 204, id);
  st.faults[`${I2}#204`] = { crashAfterDelete: 1 };
  camp(I2, 205, "XQ7C: Sticky (Made-up)", "active");
  for (const id of range(2301, 2325)) lead(I2, 205, id);
  st.faults[`${I2}#205`] = { sticky: true };
  return st;
}
const membersOf = (inst, cid) => readState().installs[inst].campaigns[String(cid)].members.slice().sort((a, b) => a - b);

// ── The database ─────────────────────────────────────────────────────────────

let settingBefore;
const TAGS = ["XQ7A", "XQ7B", "XQ7C"];

async function cleanup() {
  await pool.query(`DELETE FROM campaign_cap_backlog WHERE trim_id IN (
                      SELECT t.id FROM campaign_cap_trims t JOIN campaign_cap_trim_runs r ON r.id = t.run_id WHERE r.run_by LIKE 'xq7-test-%')`);
  await pool.query(`DELETE FROM campaign_cap_trims WHERE run_id IN (SELECT id FROM campaign_cap_trim_runs WHERE run_by LIKE 'xq7-test-%')`);
  await pool.query(`DELETE FROM campaign_cap_trim_runs WHERE run_by LIKE 'xq7-test-%'`);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY($1) AND name LIKE 'Made-up xq7%'`, [TAGS]);
  await pool.query(`DELETE FROM leads WHERE email LIKE $1`, [`xq7-%@${HOST}`]);
}
async function setCap(value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = 'campaign_cap'`);
  else {
    await pool.query(
      `INSERT INTO enrich_settings (key, value, updated_at) VALUES ('campaign_cap', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(value)]);
  }
}
const trimsOf = async (runId) => {
  const rows = await all(`SELECT * FROM campaign_cap_trims WHERE run_id = $1 ORDER BY campaign_id`, [runId]);
  return new Map(rows.map((r) => [`${r.instance_url}#${r.campaign_id}`, r]));
};
const backlogOf = (inst, cid) =>
  all(`SELECT b.*, b.bison_lead_id::int AS bid FROM campaign_cap_backlog b WHERE instance_url = $1 AND campaign_id = $2 ORDER BY bison_lead_id DESC`,
    [inst, String(cid)]);

// ── P. The rules ─────────────────────────────────────────────────────────────

async function partP() {
  section("P. scripts/lib/campaign-cap-trim.mjs");
  const row = (over = {}) => ({
    id: 5, email: "a@b.example", status: "unverified",
    lead_campaign_data: [entry(7)], overall_stats: { emails_sent: 0, opens: 0, replies: 0 }, ...over,
  });
  check("pickVerdict: in sequence, never emailed in this campaign, no reply or interest anywhere = may go",
    same(pickVerdict(row(), 7), { pick: true }) && same(pickVerdict(row(), "7"), { pick: true }));
  check("... emailed by ANOTHER campaign but not this one may still go (a reply to it belongs to that campaign)",
    pickVerdict(row({ lead_campaign_data: [entry(7), entry(8, { status: "sequence_finished", sent: 3 })], overall_stats: { emails_sent: 3, replies: 0 } }), 7).pick === true);
  const why = (over, cid = 7) => pickVerdict(row(over), cid).why;
  check("emailed in this campaign = kept", why({ lead_campaign_data: [entry(7, { sent: 1 })] }) === "emailed in this campaign");
  check("a reply anywhere, an interest anywhere, the lead's own reply count = kept",
    why({ lead_campaign_data: [entry(7), entry(8, { replies: 1 })] }) === "replied" &&
      why({ lead_campaign_data: [entry(7), entry(8, { interested: true })] }) === "interested" &&
      why({ overall_stats: { replies: 2 } }) === "replied");
  check("bounced, unsubscribed or inactive in the workspace = kept",
    why({ status: "bounced" }) === "lead is bounced" && why({ status: "Unsubscribed" }) === "lead is unsubscribed" && why({ status: "inactive" }) === "lead is inactive");
  check("stopped (or any status but in_sequence) in this campaign = kept",
    why({ lead_campaign_data: [entry(7, { status: "stopped" })] }) === "stopped in this campaign" &&
      why({ lead_campaign_data: [{ ...entry(7), status: null }] }) === "no status in this campaign");
  const cannot = [
    ["not a lead", null], ["no lead id", { id: "5" }], ["no lead id", { id: 0 }], ["no address", { email: "nobody" }],
    ["no campaign list", { lead_campaign_data: null }], ["a campaign entry is not an object", { lead_campaign_data: [entry(7), 3] }],
    ["a campaign entry has no reply count", { lead_campaign_data: [entry(7), { ...entry(8), replies: null }] }],
    ["a campaign entry has no interested flag", { lead_campaign_data: [{ ...entry(7), interested: "false" }] }],
    ["not listed for this campaign", { lead_campaign_data: [entry(8)] }], ["listed twice for this campaign", { lead_campaign_data: [entry(7), entry(7)] }],
    ["no emails-sent count for this campaign", { lead_campaign_data: [{ ...entry(7), emails_sent: "0" }] }],
    ["no reply count for the lead", { overall_stats: { emails_sent: 0 } }], ["no reply count for the lead", { overall_stats: null }],
  ].filter(([want, over]) => (over === null ? pickVerdict(null, 7) : pickVerdict(row(over), 7)).why !== `cannot confirm: ${want}`);
  check("anything missing, null or of another type is 'cannot confirm' and kept (fails closed)", cannot.length === 0, JSON.stringify(cannot.map((c) => c[0])));

  const clients = new Map([["ABC", { b2b_instance: "one.example", b2c_instance: "two.example" }], ["NOI", { b2b_instance: null, b2c_instance: null }]]);
  const plan = (c, install = "one.example") => campaignPlan(c, { limit: 50_000, install, clients });
  const c = (over = {}) => ({ id: 9, name: "ABC: Google + Custom", status: "active", total_leads: 60_000, ...over });
  check("campaignPlan: over the cap and the client's = planned with its excess", same(plan(c()), { plan: true, tag: "ABC", excess: 10_000 }));
  check("... at or under the cap, or no count = nothing to plan",
    plan(c({ total_leads: 50_000 })) === null && plan(c({ total_leads: 12 })) === null && plan(c({ total_leads: null })) === null && plan(c({ total_leads: "x" })) === null);
  check("... a finished or archived campaign, a Nurture one, no tag, an unknown client, another install = skipped with why",
    plan(c({ status: "archived" })).why === "campaign is archived" && plan(c({ status: "Completed" })).why === "campaign is completed" &&
      plan(c({ name: "ABC: Gmail + Others (Nurture 2)" })).why === "a Nurture campaign (ReplyRouter's)" &&
      plan(c({ name: "No tag here" })).why === "its name names no client" && plan(c({ name: "XYZ: Outlook" })).why === "no client XYZ" &&
      plan(c(), "three.example").why === "not on ABC's installs" && plan(c(), "two.example").plan === true &&
      plan(c({ name: "NOI: Outlook" }), "any.example").plan === true);
  check("isNurtureName: 'nurture' anywhere, any case", isNurtureName("X: [NURTURE] y") && isNurtureName("nurture") && !isNurtureName("X: Google"));

  check("trimTarget: never past the plan, never past the live excess, never below 0",
    trimTarget({ planned: 100, removed: 0, total: 50_060, limit: 50_000 }) === 60 &&
      trimTarget({ planned: 100, removed: 30, total: 50_500, limit: 50_000 }) === 70 &&
      trimTarget({ planned: 100, removed: 0, total: 49_000, limit: 50_000 }) === 0 &&
      trimTarget({ planned: 100, removed: 100, total: 60_000, limit: 50_000 }) === 0);

  const now = Date.parse("2026-12-04T12:00:00Z");
  const run = (over = {}) => ({ cap_limit: 20, created_at: new Date(now - 3600_000), confirmed_at: null, finished_at: null, ...over });
  const ok = { now, enabled: true, limit: 20, feedOk: true };
  check("confirmRefusal: a fresh plan, the switch on with its limit, the feed set = may run", confirmRefusal(run(), ok) === null);
  check("... no plan, a finished plan, the switch off, another limit, no feed = refused, each with its reason",
    confirmRefusal(null, ok) === "No such plan" && /finished/.test(confirmRefusal(run({ finished_at: new Date() }), ok)) &&
      /The cap is off/.test(confirmRefusal(run(), { ...ok, enabled: false })) && /limit of 20.*now says 25/.test(confirmRefusal(run(), { ...ok, limit: 25 })) &&
      /HARD_RESET_FEED_KEY/.test(confirmRefusal(run(), { ...ok, feedOk: false })));
  check(`... a plan over ${PLAN_HOURS} hours old is refused, unless already started (then for ${RESUME_DAYS} days)`,
    /over 24 hours old/.test(confirmRefusal(run({ created_at: new Date(now - 25 * 3600_000) }), ok)) &&
      confirmRefusal(run({ created_at: new Date(now - 6 * 86400_000), confirmed_at: new Date(now - 5 * 86400_000) }), ok) === null &&
      /over 7 days ago/.test(confirmRefusal(run({ created_at: new Date(now - 9 * 86400_000), confirmed_at: new Date(now - 8 * 86400_000) }), ok)));

  check("deletePositions: the positions Bison's 422 names, and none otherwise",
    same([...deletePositions('{"message":"The selected lead_ids.22 is invalid.","errors":{"lead_ids.22":["x"],"lead_ids.3":["x"]}}')].sort((a, b) => a - b), [3, 22]) &&
      deletePositions("Server Error").size === 0 && deletePositions(null).size === 0);
  check("standing: absent, its status in the campaign, or unreadable",
    standing({ data: { lead_campaign_data: [entry(8)] } }, 7) === "absent" && standing({ data: { lead_campaign_data: [entry(7)] } }, "7") === "in_sequence" &&
      standing({ lead_campaign_data: [entry(7, { status: "stopped" })] }, 7) === "stopped" && standing({ data: {} }, 7) === "unreadable" &&
      standing(null, 7) === "unreadable");
  const lc = JSON.parse(Buffer.from(leadCursor(8_883_641), "base64url").toString("utf8"));
  check("leadCursor: base64url of {\"leads.id\": N, \"_pointsToNextItems\": true} (the form Bison's lead list takes)",
    same(lc, { "leads.id": 8_883_641, _pointsToNextItems: true }) && !/[+/=]/.test(leadCursor(123_456_789)));
  check("resetFeedConfig: both set = the address's origin; either missing = named",
    same(resetFeedConfig({ REPLYROUTER_URL: "replyrouter.example/x", HARD_RESET_FEED_KEY: " k " }), { ok: true, base: "https://replyrouter.example", key: "k" }) &&
      same(resetFeedConfig({}), { ok: false, missing: ["REPLYROUTER_URL", "HARD_RESET_FEED_KEY"] }) &&
      same(resetFeedConfig({ REPLYROUTER_URL: "http://[bad", HARD_RESET_FEED_KEY: "k" }), { ok: false, missing: ["REPLYROUTER_URL (not an address)"] }));
  check("the run's constants", PER_CALL_MAX === 100 && FLUSH_AFTER_MS === 10_000 && RECENT_MINUTES === 60 && TRIM_LEASE_KEY === "campaign-cap-trim");

  // openResets with a stubbed feed.
  const calls = [];
  const feed = (pages) => async (u, init) => {
    calls.push({ u: String(u), auth: init?.headers?.Authorization });
    const p = pages.shift();
    if (p instanceof Error) throw p;
    return new Response(JSON.stringify(p.body), { status: p.status ?? 200 });
  };
  const cfg = { base: "https://rr.example", key: "secret-feed-key" };
  const open = await openResets(cfg, "ABC", {
    now, fetchFn: feed([
      { body: { ok: true, resets: [{ resetId: 1, state: "campaign-active" }, { resetId: 2, state: "in-progress", step: "archiving" }], next_since: "2026-11-01T00:00:00Z", next_after_id: 2 } },
      { body: { ok: true, resets: [{ resetId: 3, state: "reset-complete", leads: { status: "loading" } }, { resetId: 4, state: "failed" }], next_since: null } },
    ]),
  });
  check("openResets: a reset in progress, or one whose lead import is still loading, is open; finished and failed are not; pages followed",
    same(open.map((o) => o.resetId), [2, 3]) && calls.length === 2 && /tag=ABC/.test(calls[0].u) && /after_id=2/.test(calls[1].u) &&
      /since=2026-11-01/.test(calls[1].u) && calls.every((x) => x.auth === "Bearer secret-feed-key"));
  const errs = [];
  for (const p of [{ status: 401, body: { error: "Unauthorized" } }, { body: { ok: true } }, new TypeError("fetch failed")]) {
    try { await openResets(cfg, "ABC", { now, fetchFn: feed([p]) }); errs.push("no throw"); } catch (e) { errs.push(e.message); }
  }
  check("... an unreadable feed throws (the campaign is not trimmed on a guess), never with the key in the message",
    errs.every((m) => m !== "no throw" && /hard-reset status/.test(m) && !m.includes("secret-feed-key")), JSON.stringify(errs));
}

// ── D. The plan ──────────────────────────────────────────────────────────────

let PLAN = null;      // D1's plan id
let PLAN_NOFEED = null;
let PLAN_ONE = null;

async function partD() {
  section("D. The plan (--dry-run)");
  await setCap({ enabled: false, limit: LIMIT });

  const d1 = trim("D1", ["--dry-run"]);
  PLAN = planIdOf(d1.out);
  check("D1: a dry run with the switch off prints a plan id and the real-run command", d1.status === 0 && PLAN != null &&
    d1.out.includes(`--confirm=${PLAN}`) && /switch off/.test(d1.out), d1.out);
  const run = PLAN ? await one(`SELECT * FROM campaign_cap_trim_runs WHERE id = $1`, [PLAN]) : null;
  check("the plan: the switch's limit, 7 campaigns and 115 contacts planned, the reset feed read, who made it",
    run && run.cap_limit === LIMIT && run.planned === 7 && run.planned_leads === 115 && run.reset_feed === true && run.run_by === BY &&
      run.confirmed_at === null, JSON.stringify(run));
  const t = PLAN ? await trimsOf(PLAN) : new Map();
  const planned = Object.fromEntries([...t].filter(([, r]) => r.status === "planned").map(([k, r]) => [k, r.planned]));
  check("planned: each campaign over the cap that may be trimmed, with its excess",
    same(planned, { [`${I1}#101`]: 40, [`${I1}#102`]: 10, [`${I1}#109`]: 40, [`${I2}#201`]: 10, [`${I2}#203`]: 5, [`${I2}#204`]: 5, [`${I2}#205`]: 5 }),
    JSON.stringify(planned));
  const skipped = Object.fromEntries([...t].filter(([, r]) => r.status === "skipped").map(([k, r]) => [k, r.why]));
  check("skipped, each with why: Nurture, archived, an unknown client, a client's reset running, no client in the name, another install",
    same(skipped, {
      [`${I1}#103`]: "a Nurture campaign (ReplyRouter's)", [`${I1}#104`]: "campaign is archived", [`${I1}#105`]: "no client XQ7Z",
      [`${I1}#106`]: "ReplyRouter hard reset running for XQ7B (#77)", [`${I1}#108`]: "its name names no client", [`${I2}#202`]: "not on XQ7A's installs",
    }), JSON.stringify(skipped));
  check("a campaign under the cap and the 20 fillers (a second page of campaigns) are not in the plan",
    !t.has(`${I1}#107`) && ![...t.keys()].some((k) => /#1[23]\d$/.test(k)) && logOf("D1").some((e) => e.path === "/api/campaigns" && /page=2/.test(e.query)));
  const s = t.get(`${I1}#101`)?.sample;
  check("the look at #101's newest 30: 23 would go, the 7 kept by why, the first five ids newest first",
    s && s.pages === 2 && s.read === 30 && s.would_go === 23 && same(s.first_ids, [1060, 1052, 1051, 1050, 1049]) &&
      sameMap(s.kept, {
        "emailed in this campaign": 1, "replied": 1, "interested": 1, "lead is bounced": 1, "stopped in this campaign": 1,
        "cannot confirm: no reply count for the lead": 1, "cannot confirm: listed twice for this campaign": 1,
      }), JSON.stringify(s));
  check("the plan row keeps the plan's counts (total and emailed at the plan)",
    t.get(`${I1}#101`)?.total_at_plan === 60 && t.get(`${I1}#101`)?.emailed_at_plan === 13 && t.get(`${I1}#101`)?.client_tag === "XQ7A");
  check("a dry run removes nothing and reads no single contact", deletes(logOf("D1")).length === 0 &&
    !logOf("D1").some((e) => /^\/api\/leads\//.test(e.path)) && membersOf(I1, 101).length === 60);

  const d2 = trim("D2", ["--dry-run", "--tag=xq7a", `--instance=${I1}`]);
  const t2 = await trimsOf(planIdOf(d2.out) ?? randomUUID());
  check("D2: --tag searches each install for the client's campaigns only (one search, no full list), --instance keeps to one install",
    d2.status === 0 && same([...t2.keys()].sort(), [`${I1}#101`, `${I1}#102`, `${I1}#103`, `${I1}#104`, `${I1}#109`]) &&
      logOf("D2").filter((e) => e.path === "/api/campaigns").every((e) => /search=XQ7A/.test(e.query)) &&
      !logOf("D2").some((e) => e.host === I2), d2.out);

  const d3 = trim("D3", ["--dry-run", `--campaign=${I1}#101`]);
  PLAN_ONE = planIdOf(d3.out);
  const t3 = PLAN_ONE ? await trimsOf(PLAN_ONE) : new Map();
  check("D3: --campaign plans just that campaign, read on its own", d3.status === 0 && t3.size === 1 && t3.get(`${I1}#101`)?.planned === 40 &&
    !logOf("D3").some((e) => e.path === "/api/campaigns"), d3.out);

  const d4 = trim("D4", ["--dry-run", `--instance=${I1}`], { feed: false });
  PLAN_NOFEED = planIdOf(d4.out);
  const r4 = PLAN_NOFEED ? await one(`SELECT reset_feed FROM campaign_cap_trim_runs WHERE id = $1`, [PLAN_NOFEED]) : null;
  const t4 = PLAN_NOFEED ? await trimsOf(PLAN_NOFEED) : new Map();
  check("D4: with no feed the plan says so, records reset_feed false, and plans #106 (the real run reads the feed again)",
    d4.status === 0 && r4?.reset_feed === false && t4.get(`${I1}#106`)?.status === "planned" && /NOT read/.test(d4.out) &&
      !logOf("D4").some((e) => e.host === RRH), d4.out);
}

// ── R. The real run ──────────────────────────────────────────────────────────

async function partR() {
  section("R. The real run (--confirm)");
  if (!PLAN) { check("a plan to run", false); return; }
  const kept = new Set([...Array.from({ length: 13 }, (_, i) => 1001 + i), 1053, 1054, 1055, 1056, 1057, 1058, 1059,
    ...Array.from({ length: 24 }, (_, i) => 1101 + i)]);

  const r1 = trim("R1", [`--confirm=${PLAN}`]);
  check("R1: refused while the switch is off (nothing read from Bison, the plan not marked run)",
    r1.status === 1 && /The cap is off/.test(r1.out) && logOf("R1").length === 0 &&
      (await one(`SELECT confirmed_at FROM campaign_cap_trim_runs WHERE id = $1`, [PLAN]))?.confirmed_at === null, r1.out);
  await setCap({ enabled: true, limit: LIMIT });
  const r2 = trim("R2", [`--confirm=${PLAN}`], { feed: false });
  check("R2: refused without ReplyRouter's hard-reset feed", r2.status === 1 && /HARD_RESET_FEED_KEY/.test(r2.out) && logOf("R2").length === 0, r2.out);
  await setCap({ enabled: true, limit: 25 });
  const r3 = trim("R3", [`--confirm=${PLAN}`]);
  check("R3: refused when the switch's limit is not the plan's", r3.status === 1 && /limit of 20/.test(r3.out) && logOf("R3").length === 0, r3.out);
  await setCap({ enabled: true, limit: LIMIT });
  const r4a = trim("R4a", ["--confirm=not-a-plan"]);
  const r4b = trim("R4b", [`--confirm=${randomUUID()}`]);
  check("R4: a malformed id and an unknown plan are refused", r4a.status === 1 && /must name a plan/.test(r4a.out) &&
    r4b.status === 1 && /No such plan/.test(r4b.out), r4a.out + r4b.out);
  await pool.query(`UPDATE campaign_cap_trim_runs SET created_at = now() - interval '25 hours' WHERE id = $1`, [PLAN_ONE]);
  const r5 = trim("R5", [`--confirm=${PLAN_ONE}`]);
  check("R5: a plan over 24 hours old, never started, is refused", r5.status === 1 && /over 24 hours old/.test(r5.out) && logOf("R5").length === 0, r5.out);

  await pool.query(`INSERT INTO worker_locks (key, owner, locked_until) VALUES ($1, $2, now() + interval '10 minutes')`, [TRIM_LEASE_KEY, randomUUID()]);
  const rL = trim("RL", [`--confirm=${PLAN}`]);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [TRIM_LEASE_KEY]);
  check("RL: another run holding the lease = this one exits quietly and does nothing",
    rL.status === 0 && /holds the lease/.test(rL.out) && logOf("RL").length === 0, rL.out);

  // --max, then carrying on.
  const r6 = trim("R6", [`--confirm=${PLAN}`, `--only=${I1}#101`, "--max=5"]);
  let t = await trimsOf(PLAN);
  let bl = await backlogOf(I1, 101);
  const d6 = deletes(logOf("R6"));
  check("R6: --max=5 takes out exactly the 5 newest that may go, in one call, and stops the campaign to carry on later",
    r6.status === 0 && t.get(`${I1}#101`)?.status === "stopped" && t.get(`${I1}#101`)?.removed === 5 && d6.length === 1 &&
      same(d6[0].ids, [1060, 1052, 1051, 1050, 1049]) && membersOf(I1, 101).length === 55, r6.out);
  check("... each contact recorded 'waiting' with its Bison id, its address as Bison spells it, our lead id where we hold it, the client",
    same(bl.map((b) => [b.bid, b.status, b.client_tag, b.reason]), [[1060, "waiting", "XQ7A", "trimmed"], [1052, "waiting", "XQ7A", "trimmed"],
      [1051, "waiting", "XQ7A", "trimmed"], [1050, "waiting", "XQ7A", "trimmed"], [1049, "waiting", "XQ7A", "trimmed"]]) &&
      bl.find((b) => b.bid === MIXED)?.email === bisonEmail(MIXED) && bl.find((b) => b.bid === MIXED)?.lead_id != null &&
      bl.find((b) => b.bid === 1060)?.lead_id != null && bl.find((b) => b.bid === 1050)?.lead_id === null && bl.every((b) => b.removed_at),
    JSON.stringify(bl.map((b) => [b.bid, b.status, b.lead_id, b.email])));
  check("... after the first removal two removed contacts are read live, and Bison no longer has them in the campaign",
    logOf("R6").filter((e) => /^\/api\/leads\/\d+$/.test(e.path)).length === 2 && same(t.get(`${I1}#101`)?.checks, { absent: 2 }));
  check("... the plan is marked run (confirmed), the other campaigns untouched, the lease released",
    (await one(`SELECT confirmed_at, confirmed_by FROM campaign_cap_trim_runs WHERE id = $1`, [PLAN]))?.confirmed_by === BY &&
      t.get(`${I1}#102`)?.status === "planned" && !logOf("R6").some((e) => e.path.startsWith("/api/campaigns/102")) &&
      (await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1`, [TRIM_LEASE_KEY])).n === 0);

  const r7 = trim("R7", [`--confirm=${PLAN}`, `--only=${I1}#101,${I1}#102`, "--per-call=20"]);
  t = await trimsOf(PLAN);
  bl = await backlogOf(I1, 101);
  const d7 = deletes(logOf("R7"));
  const gone101 = new Set([1060, ...Array.from({ length: 39 }, (_, i) => 1014 + i)]);
  check("R7: carrying on, #101 ends exactly at the cap: the 40 newest that may go are out (1060 and 1014-1052), 1013 and the kept stay",
    r7.status === 0 && t.get(`${I1}#101`)?.status === "done" && t.get(`${I1}#101`)?.removed === 40 && t.get(`${I1}#101`)?.total_after === LIMIT &&
      same(membersOf(I1, 101), [...Array.from({ length: 13 }, (_, i) => 1001 + i), 1053, 1054, 1055, 1056, 1057, 1058, 1059]) &&
      bl.length === 40 && bl.every((b) => gone101.has(b.bid) && b.status === "waiting"), r7.out);
  check("... it carried on below where it stopped (no contact read twice) and kept a tally of what it left in",
    t.get(`${I1}#101`)?.read_leads === 47 && sameMap(t.get(`${I1}#101`)?.kept, {
      "emailed in this campaign": 1, "replied": 1, "interested": 1, "lead is bounced": 1, "stopped in this campaign": 1,
      "cannot confirm: no reply count for the lead": 1, "cannot confirm: listed twice for this campaign": 1,
    }), JSON.stringify([t.get(`${I1}#101`)?.read_leads, t.get(`${I1}#101`)?.kept]));
  check("... no call carried more than --per-call=20 contacts", d7.length >= 3 && d7.every((e) => e.ids.length <= 20), JSON.stringify(d7.map((e) => e.ids.length)));
  check("R7: #102 has only 6 that may go: 'short', 6 out, the 24 emailed stay, Bison now 24",
    t.get(`${I1}#102`)?.status === "short" && t.get(`${I1}#102`)?.removed === 6 && t.get(`${I1}#102`)?.total_after === 24 &&
      membersOf(I1, 102).length === 24 && t.get(`${I1}#102`)?.kept?.["emailed in this campaign"] === 24 && /the list ended/.test(t.get(`${I1}#102`)?.why ?? ""));

  // Someone else (ReplyRouter's own removals) takes #201's oldest contact out
  // between the plan and the run, and 2028 while the run lists it.
  const st8 = readState();
  st8.installs[I2].campaigns["201"].members = st8.installs[I2].campaigns["201"].members.filter((x) => x !== 2001);
  st8.installs[I2].leads["2001"].lead_campaign_data = [];
  writeFileSync(STATE_FILE, JSON.stringify(st8));
  const r8 = trim("R8", [`--confirm=${PLAN}`, `--only=${I2}#201`]);
  t = await trimsOf(PLAN);
  const bl201 = await backlogOf(I2, 201);
  const l8 = logOf("R8");
  check("R8: the live count rules (one taken out by someone else since the plan = one fewer to take out)",
    /#201 \(XQ7C\): 29 in, taking out 9/.test(r8.out), r8.out);
  check("R8: a 429 is waited out; a contact someone else took out while it was listed is not recorded and counts toward the cap: Bison ends at exactly 20",
    r8.status === 0 && l8.some((e) => e.method === "DELETE" && e.status === 429) && l8.some((e) => e.method === "DELETE" && e.status === 422) &&
      t.get(`${I2}#201`)?.status === "done" && t.get(`${I2}#201`)?.removed === 8 && t.get(`${I2}#201`)?.gone === 1 &&
      t.get(`${I2}#201`)?.total_after === LIMIT && membersOf(I2, 201).length === LIMIT && bl201.length === 8 &&
      !bl201.some((b) => b.bid === 2028 || b.bid === 2001), r8.out);

  const r9 = trim("R9", [`--confirm=${PLAN}`, `--only=${I2}#203`]);
  t = await trimsOf(PLAN);
  const bl203 = await backlogOf(I2, 203);
  check("R9: an answer lost after Bison removed the contacts: the retry's 422 shows them out, and they are recorded as ours",
    r9.status === 0 && t.get(`${I2}#203`)?.status === "done" && t.get(`${I2}#203`)?.removed === 5 && t.get(`${I2}#203`)?.gone === 0 &&
      bl203.length === 5 && bl203.every((b) => b.status === "waiting") && membersOf(I2, 203).length === LIMIT &&
      logOf("R9").filter((e) => e.method === "DELETE").map((e) => e.status).join(",") === "500,422", r9.out);

  const r10 = trim("R10", [`--confirm=${PLAN}`, `--only=${I2}#204`]);
  const half = await backlogOf(I2, 204);
  const lease = await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1`, [TRIM_LEASE_KEY]);
  check("R10: a run that dies right after Bison removed the contacts leaves them recorded 'removing' (written before the call)",
    r10.status === 9 && half.length === 5 && half.every((b) => b.status === "removing") && membersOf(I2, 204).length === LIMIT &&
      (await trimsOf(PLAN)).get(`${I2}#204`)?.status === "running" && lease.n === 1, r10.out);
  await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [TRIM_LEASE_KEY]);        // as if its lease ran out
  const r10b = trim("R10b", [`--confirm=${PLAN}`, `--only=${I2}#204`]);
  t = await trimsOf(PLAN);
  const healed = await backlogOf(I2, 204);
  check("R10b: the next run reads them live, records them 'waiting', and takes out nothing more",
    r10b.status === 0 && healed.length === 5 && healed.every((b) => b.status === "waiting" && b.removed_at) && t.get(`${I2}#204`)?.status === "done" &&
      t.get(`${I2}#204`)?.removed === 5 && deletes(logOf("R10b")).length === 0 && logOf("R10b").filter((e) => /^\/api\/leads\//.test(e.path)).length === 5, r10b.out);

  const r11 = trim("R11", [`--confirm=${PLAN}`, `--only=${I2}#205`]);
  t = await trimsOf(PLAN);
  const bl205 = await backlogOf(I2, 205);
  check("R11: Bison answers OK but keeps the contacts: the live read catches it, the campaign stops 'failed', nothing recorded as out",
    r11.status === 1 && t.get(`${I2}#205`)?.status === "failed" && /still has removed contacts/.test(t.get(`${I2}#205`)?.why ?? "") &&
      t.get(`${I2}#205`)?.removed === 0 && bl205.every((b) => b.status === "removing") && membersOf(I2, 205).length === 25 &&
      same(t.get(`${I2}#205`)?.checks, { in_sequence: 2 }), r11.out);
  const r11b = trim("R11b", [`--confirm=${PLAN}`, `--only=${I2}#205`]);
  const bl205b = await backlogOf(I2, 205);
  check("R11b: run again, the half-recorded contacts read live are still in (rows removed), and it stops again: never 'waiting'",
    r11b.status === 1 && (await trimsOf(PLAN)).get(`${I2}#205`)?.status === "failed" && !bl205b.some((b) => b.status === "waiting") &&
      /5 still in/.test(r11b.out), r11b.out);

  const r13 = trim("R13", [`--confirm=${PLAN_NOFEED}`, `--only=${I1}#106`]);
  const t13 = await trimsOf(PLAN_NOFEED);
  check("R13: a plan made without the feed: the real run reads it per campaign, and a client's running reset leaves its campaign alone",
    r13.status === 0 && t13.get(`${I1}#106`)?.status === "skipped" && /hard reset running for XQ7B/.test(t13.get(`${I1}#106`)?.why ?? "") &&
      deletes(logOf("R13")).length === 0 && membersOf(I1, 106).length === 40, r13.out);

  const r15 = trim("R15", [`--confirm=${PLAN}`, `--only=${I1}#109`, "--per-call=15", "--watchdog=0.01"]);
  t = await trimsOf(PLAN);
  const w = t.get(`${I1}#109`);
  check("R15: the watchdog stops the run between calls; the campaign is left to carry on",
    r15.status === 0 && ["stopped", "planned"].includes(w?.status) && w.removed < 40 && /watchdog/.test(r15.out), JSON.stringify([w?.status, w?.removed]) + r15.out);
  const r15b = trim("R15b", [`--confirm=${PLAN}`, `--only=${I1}#109`, "--per-call=15"]);
  t = await trimsOf(PLAN);
  check("R15b: run again, it finishes at exactly the cap", r15b.status === 0 && t.get(`${I1}#109`)?.status === "done" &&
    t.get(`${I1}#109`)?.removed === 40 && membersOf(I1, 109).length === LIMIT && (await backlogOf(I1, 109)).length === 40, r15b.out);

  const removedIds = deletes(readLog()).filter((e) => e.host === I1 && /\/campaigns\/(101|102)\/leads$/.test(e.path)).flatMap((e) => e.ids);
  check("never an emailed, replied, interested, bounced, stopped or unconfirmed contact in any removal call",
    removedIds.length > 0 && !removedIds.some((id) => kept.has(id)), JSON.stringify(removedIds.filter((id) => kept.has(id))));
  const over = await all(`SELECT campaign_id, removed, planned FROM campaign_cap_trims WHERE removed > planned`);
  check("never more out than planned (and the database refuses it)", over.length === 0 &&
    (await one(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'campaign_cap_trims_within_plan'`)).n === 1);
  check("no Nurture, archived, other-client or other-install campaign was ever asked to remove anything",
    !deletes(readLog()).some((e) => /\/campaigns\/(103|104|105|106|107|108|202)\/leads$/.test(e.path)));

  const d5 = trim("D5", ["--dry-run", "--tag=XQ7A", `--instance=${I1}`]);
  const t5 = await trimsOf(/plan ([0-9a-f-]{36})/.exec(d5.out)?.[1] ?? randomUUID());
  check("D5: a new plan leaves alone a campaign the trim worked in the last hour (#102, still over the cap)",
    d5.status === 0 && t5.get(`${I1}#102`)?.status === "skipped" && /trimmed in the last 60 minutes/.test(t5.get(`${I1}#102`)?.why ?? "") &&
      !t5.has(`${I1}#101`), d5.out);
}

// ── S. --status ──────────────────────────────────────────────────────────────

async function partS() {
  section("S. --status");
  const s = trim("S1", [`--status=${PLAN}`]);
  check("--status prints the plan, each campaign with what is out, and the record's counts, reading only",
    s.status === 0 && /#101 +XQ7A +done +40 of 40 out/.test(s.out) && /#102 +XQ7A +short +6 of 10 out/.test(s.out) &&
      /#205 +XQ7C +failed/.test(s.out) && /recorded contacts: .*waiting/.test(s.out) && logOf("S1").length === 0, s.out);
}

// ── Run ──────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.campaign_cap_backlog') AS b, to_regclass('public.enrich_settings') AS s`);
  if (!reg?.b || !reg.s) {
    console.error("Refusing to run: migration 145 (campaign_cap_backlog) or enrich_settings is not in the local database.");
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY($1) AND (name IS NULL OR name NOT LIKE 'Made-up xq7%')`, [TAGS]);
  const held = await one(`SELECT count(*)::int AS n FROM worker_locks WHERE key = $1 AND locked_until > now()`, [TRIM_LEASE_KEY]);
  if (clash.length || held.n) {
    console.error(`Refusing to run: ${clash.length ? `client tag(s) ${clash.map((c) => c.tag).join(", ")} exist and are not this test's` : "a trim lease is held"}.`);
    process.exit(1);
  }
  settingBefore = (await one(CAP_SETTINGS_SQL))?.value ?? null;
  let cleaned = false;
  try {
    await cleanup();
    await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [TRIM_LEASE_KEY]);
    writeFileSync(STATE_FILE, JSON.stringify(buildState()));
    for (const [tag, inst] of [["XQ7A", I1], ["XQ7B", I1], ["XQ7C", I2]]) {
      await pool.query(`INSERT INTO client_tags (tag, b2b_instance, status, client_type, name) VALUES ($1, $2, 'Active', 'Cleaning', $3)`,
        [tag, inst, `Made-up xq7 client ${tag}`]);
    }
    // Ours, and reused by our records (the Email Bison copy): the trim never takes a new lead out (D9).
    for (const id of [1060, 1052, MIXED]) {
      await pool.query(
        `INSERT INTO leads (email, first_name, last_name, title, company, city, state, domain, country_code, location_status, email_type, validation_status, source)
         VALUES ($1, 'Madeup', 'Xq7', 'Owner', 'Xq7 Co', 'Phoenix', 'AZ', $2, 'US', 'resolved', 'personal', 'valid', 'Email Bison')`,
        [emailOf(id), HOST]);
    }
    await partP();
    await partD();
    await partR();
    await partS();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      await pool.query(`DELETE FROM worker_locks WHERE key = $1`, [TRIM_LEASE_KEY]);
      await setCap(settingBefore);
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = ANY($1) AND name LIKE 'Made-up xq7%')::int AS tags,
                (SELECT count(*) FROM leads WHERE email LIKE $2)::int AS leads,
                (SELECT count(*) FROM campaign_cap_trim_runs WHERE run_by LIKE 'xq7-test-%')::int AS runs,
                (SELECT count(*) FROM campaign_cap_backlog WHERE email ILIKE $2)::int AS backlog,
                (SELECT count(*) FROM worker_locks WHERE key = $3)::int AS locks,
                (${CAP_SETTINGS_SQL}) AS setting`,
        [TAGS, `xq7-%@${HOST}`, TRIM_LEASE_KEY]);
      cleaned = left.tags === 0 && left.leads === 0 && left.runs === 0 && left.backlog === 0 && left.locks === 0 && same(left.setting ?? null, settingBefore);
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call", parentRefused === 0, String(parentRefused));
      check("the trim reached no address but the made-up Bison and ReplyRouter", !readLog().some((e) => e.status === "refused"),
        JSON.stringify(readLog().filter((e) => e.status === "refused")));
      check("everything this test made is removed and the switch is as it was", cleaned, JSON.stringify(left));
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
