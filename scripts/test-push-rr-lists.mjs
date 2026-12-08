#!/usr/bin/env node
// ReplyRouter's exclusion list and service-area removals on every push
// (migration 144, scripts/lib/replyrouter-lists.mjs, the push worker's check):
// the pure module, the copy (sync) against a made-up ReplyRouter, the check's
// statement, the push worker end to end, and the synchronous route's switch.
//
// LOCAL DATABASE ONLY, migration 144 applied: made-up clients XQ6A to XQ6C
// (named "Made-up xq6 ..."), made-up leads at xq6.xxtest.example, made-up push
// batches, and rows in the four rr_* tables; all removed at the end (and any
// left by a run that was cut off). It refuses to run while the rr_* tables hold
// anything that is not its own. The switch (enrich_settings.replyrouter_lists)
// is put back as it was.
//
//   node --env-file=.env.local scripts/test-push-rr-lists.mjs
//
// Run it under the shared local-database lock. No other push batch may be
// active locally (the worker's housekeeping touches every batch).
//
// Nothing reaches a network. The made-up ReplyRouter pages and filters exactly
// as ReplyRouter's code does (lib/exclusions/store.ts exclusionsChangedSince,
// lib/service-area-changes/suppression.ts suppressionsSince and the two routes,
// at 2ac16ff), with tiny pages so the paging is exercised; the made-up Bison
// is the one of test-push-cap.mjs. Made-up keys only.
//
//   P. the pure module: the switch, the config, the rows, the places, the reasons
//   S. the copy: the exclusion list read page by page, then only its changes;
//      not due / leases / failures; a client's list in full, then its changes;
//      removed places replaced on every read; readiness
//   G. the check's statement on crafted leads: every exclusion scope, a
//      client's contacts, ZIP / city+state / state places, removal dates,
//      US only, other clients unaffected, untagged batches
//   W. the push worker: off = every lead sent (the copy still runs); on = the
//      reasons recorded and no Bison call for a skipped lead; a client never
//      read waits untouched; one whose read failed goes with the exclusion list
//      only, then its removals apply once a read works; no exclusion copy =
//      nothing claimed; untagged
//   R. the synchronous route closes while the check is on
//   N. nothing reached the network, everything removed

import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checker, dropPaidKeys, localDatabaseUrl } from "./fixtures/test-support.mjs";
import {
  RR_GATE_SQL, RR_SETTINGS_SQL, exclusionRows, normCity, placeRows, readRrSettings, rrConfig, rrEnabled, rrGet,
  rrReadiness, rrSettings, rrSkipReason, serviceAreaRows, syncExclusions, syncPass, syncServiceArea,
} from "./lib/replyrouter-lists.mjs";

const url = localDatabaseUrl();
dropPaidKeys();
for (const k of ["EMAILBISON_API_KEY", "EMAILBISON_BASE_URL", "EMAILBISON_KEYS", "PUSH_INSTANCE", "PUSH_SPAN_ONLY",
  "REPLYROUTER_URL", "EXCLUSIONS_API_KEY", "SERVICE_AREA_API_KEY"]) delete process.env[k];

const t0 = Date.now();
const counts = checker();
const { check, section } = counts;

const RUN = randomUUID().slice(0, 6);
const HOST = "xq6.xxtest.example";
const I1 = "rr-bison.xxtest.example";
const RRH = "rr-router.xxtest.example";
const KEYS = { [I1]: "xq6-made-up-bison-key" };
const EXK = "xq6-made-up-exclusions-key";
const SAK = "xq6-made-up-service-area-key";
const A = "XQ6A", B = "XQ6B", C = "XQ6C";
const TAGS = [A, B, C];
const email = (who) => `xq6-${who}-${RUN}@${HOST}`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86_400_000;
const today = new Date().toISOString().slice(0, 10);
const dayOffset = (d) => new Date(Date.now() + d * DAY).toISOString().slice(0, 10);

// The parent never fetches on its own: anything that tries is refused and counted.
let parentRefused = 0;
globalThis.fetch = async () => {
  parentRefused++;
  throw Object.assign(new TypeError("fetch failed: this test allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const pool = new pg.Pool({ connectionString: url, max: 6 });
const all = async (sql, p = []) => (await pool.query(sql, p)).rows;
const one = async (sql, p = []) => (await pool.query(sql, p)).rows[0] ?? null;

// ── The made-up ReplyRouter (one text: the parent imports it, the worker's preload too) ──
const RR_FAKE = String.raw`
export function makeRR(plan, log) {
  const lc = (s) => String(s == null ? "" : s).toLowerCase();
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return async function rr(u, method, headers) {
    headers = headers || {};
    const auth = String(headers.Authorization || headers.authorization || "");
    log({ method: method, path: u.pathname, since: u.searchParams.get("since"), after: u.searchParams.get("after"), tag: u.searchParams.get("tag"), auth: auth });
    if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
    if (method !== "GET") return { status: 405, body: { error: "method" } };
    if (u.pathname === "/api/exclusions/blocked") {
      if (auth !== "Bearer " + plan.keys.exclusions) return { status: 401, body: { error: "Unauthorized" } };
      if (plan.exFail) return { status: 500, body: { error: "made-up failure" } };
      const raw = u.searchParams.get("since");
      if (raw && Number.isNaN(Date.parse(raw))) return { status: 400, body: { error: "since must be a date-time (ISO 8601)" } };
      const since = raw ? new Date(raw).toISOString() : "1970-01-01T00:00:00.000Z";
      const after = lc(u.searchParams.get("after"));
      const rows = plan.exclusions.slice()
        .sort((a, b) => cmp(a.updated_at, b.updated_at) || cmp(lc(a.email), lc(b.email)))
        .filter((x) => x.updated_at > since || (x.updated_at === since && lc(x.email) > after))
        .slice(0, plan.exPage);
      const last = rows[rows.length - 1];
      return { status: 200, body: { ok: true, since: since, generated_at: new Date().toISOString(),
        blocked: rows.map((x) => ({ email: x.email, blocked: !x.lifted, category: x.category, scope: x.scope, own_tags: x.own_tags, changed_at: x.updated_at })),
        next_since: rows.length === plan.exPage ? last.updated_at : null,
        next_after: rows.length === plan.exPage ? last.email : null } };
    }
    if (u.pathname === "/api/service-area/blocked") {
      if (auth !== "Bearer " + plan.keys.serviceArea) return { status: 401, body: { error: "Unauthorized" } };
      const tag = String(u.searchParams.get("tag") || "").trim().toUpperCase();
      if (!tag) return { status: 400, body: { error: "tag required" } };
      const sa = plan.serviceArea[tag] || { rows: [], places: [] };
      if (sa.fail) return { status: 500, body: { error: "made-up failure" } };
      const sinceRaw = u.searchParams.get("since");
      const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw).toISOString() : null;
      const after = lc(String(u.searchParams.get("after") || "").trim());
      const readAt = Date.now();
      const page = sa.rows.slice().sort((a, b) => cmp(a.email, b.email))
        .filter((r) => r.email > after && (since === null || r.created_at > since || (r.lifted_at && r.lifted_at > since)))
        .slice(0, plan.saPage)
        .map((r) => ({ email: r.email, blocked: !r.lifted_at, changed_at: r.lifted_at || r.created_at, change_id: r.change_id }));
      return { status: 200, body: { ok: true, tag: tag, generated_at: new Date(readAt).toISOString(), next_since: new Date(readAt - 60000).toISOString(),
        blocked: page.filter((b) => since || b.blocked),
        next_after: page.length === plan.saPage ? page[page.length - 1].email : null,
        removed_places: sa.places } };
    }
    return { status: 404, body: { error: "not found" } };
  };
}
`;
const RR_FAKE_FILE = join(tmpdir(), `xq6-rr-fake-${RUN}.mjs`);
writeFileSync(RR_FAKE_FILE, RR_FAKE);
const { makeRR } = await import(pathToFileURL(RR_FAKE_FILE).href);

// ── The worker's preload: the made-up ReplyRouter and Bison ──────────────────
const PRELOAD = String.raw`
import { readFileSync, appendFileSync } from "node:fs";
import { makeRR } from "__RR_FAKE__";
const plan = JSON.parse(readFileSync(process.env.XQ6_PLAN, "utf8"));
const LOG = process.env.XQ6_LOG;
const STEP = process.env.XQ6_STEP || "";
const append = (e) => appendFileSync(LOG, JSON.stringify(e) + "\n");
const rr = makeRR(plan.rr, (e) => append(Object.assign({ step: STEP, host: plan.rrHost, kind: "rr" }, e)));
const lower = (s) => String(s == null ? "" : s).trim().toLowerCase();
const out = (status, body) => new Response(JSON.stringify(body), { status: status, headers: { "content-type": "application/json" } });
const state = { next: 70001, byId: {}, byEmail: {} };
globalThis.fetch = async (input, init) => {
  init = init || {};
  const u = new URL(typeof input === "string" ? input : (input.url || String(input)));
  const method = String(init.method || "GET").toUpperCase();
  if (u.hostname === plan.rrHost) {
    const r = await rr(u, method, init.headers || {});
    return out(r.status, r.body);
  }
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch (e) { body = String(init.body); }
  const headers = init.headers || {};
  const entry = { step: STEP, kind: "bison", method: method, host: u.hostname, path: u.pathname, body: body, auth: headers.Authorization || headers.authorization || null };
  if (u.hostname !== plan.bisonHost) {
    entry.status = "refused";
    append(entry);
    throw Object.assign(new TypeError("fetch failed: no network in this test"), { cause: { code: "ECONNREFUSED" } });
  }
  const reply = (status, b) => { entry.status = status; append(entry); return out(status, b); };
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
    return reply(200, { data: { message: "Leads successfully added" } });
  }
  if (parts[0] === "api" && parts[1] === "campaigns" && parts.length === 3 && method === "GET") {
    return reply(200, { data: { id: Number(parts[2]), name: "XQ6: Made-up main " + parts[2], status: "active", total_leads: 10 } });
  }
  return reply(404, { message: "not found" });
};
`.replace("__RR_FAKE__", pathToFileURL(RR_FAKE_FILE).href);
const PLAN_FILE = join(tmpdir(), `xq6-plan-${RUN}.json`);
const LOG_FILE = join(tmpdir(), `xq6-log-${RUN}.jsonl`);
const WORKER = fileURLToPath(new URL("./push-worker.mjs", import.meta.url));
const readLog = () => (existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// rr false = a worker without ReplyRouter's variables: it checks against the
// copies but never copies anything itself.
function runWorker(step, { rr = true } = {}) {
  const rrEnv = rr ? { REPLYROUTER_URL: `https://${RRH}`, EXCLUSIONS_API_KEY: EXK, SERVICE_AREA_API_KEY: SAK } : {};
  const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(PRELOAD)}`, WORKER], {
    env: {
      ...process.env, DATABASE_URL: url, EMAILBISON_KEYS: JSON.stringify(KEYS), PUSH_WORKER_ONCE: "1", PUSH_INSTANCE: I1,
      PUSH_RATE: "500", PUSH_CONCURRENCY: "8", PUSH_SPOT_CHECK: "0", PUSH_CLAIM_BATCH: "200",
      ...rrEnv,
      XQ6_PLAN: PLAN_FILE, XQ6_LOG: LOG_FILE, XQ6_STEP: step,
    },
    encoding: "utf8",
    timeout: 180_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// ── The database ────────────────────────────────────────────────────────────

let settingBefore;

async function cleanup() {
  await pool.query(`DELETE FROM push_items WHERE batch_id IN (SELECT id FROM push_batches WHERE client_tag = ANY($1::text[]) OR (client_tag IS NULL AND campaigns->0->>'instance_url' = $2))`, [TAGS, I1]);
  await pool.query(`DELETE FROM push_batches WHERE client_tag = ANY($1::text[]) OR (client_tag IS NULL AND campaigns->0->>'instance_url' = $2)`, [TAGS, I1]);
  await pool.query(`DELETE FROM client_tags WHERE tag = ANY($1::text[]) AND name LIKE 'Made-up xq6%'`, [TAGS]);
  await pool.query(`DELETE FROM leads WHERE email ILIKE $1`, [`xq6-%@${HOST}`]);
  await pool.query(`DELETE FROM rr_exclusions WHERE email LIKE $1`, [`%@${HOST}`]);
  await pool.query(`DELETE FROM rr_service_area_blocks WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM rr_service_area_places WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM rr_sync_state WHERE (feed = 'exclusions' AND client_tag = '') OR client_tag = ANY($1::text[])`, [TAGS]);
}

async function setSwitch(value) {
  if (value === null) await pool.query(`DELETE FROM enrich_settings WHERE key = 'replyrouter_lists'`);
  else {
    await pool.query(
      `INSERT INTO enrich_settings (key, value, updated_at) VALUES ('replyrouter_lists', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(value)]);
  }
}

const LEAD_COLS = ["email", "first_name", "last_name", "company", "city", "state", "state_code", "postal_code", "country_code"];
async function lead(who, fields = {}) {
  const row = { email: email(who), first_name: `First${who}`, last_name: "Madeup", company: `Xq6 ${who} Co`, city: "Phoenix", state: "Arizona",
    state_code: "AZ", postal_code: "85001", country_code: "US", ...fields };
  const cols = LEAD_COLS.filter((c) => row[c] !== undefined);
  return one(
    `INSERT INTO leads (${cols.join(", ")}, location_status, email_type, validation_status)
     VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}, 'resolved', 'personal', 'valid') RETURNING id, email`,
    cols.map((c) => row[c])
  );
}

async function batch(tag, leadIds, campaignId) {
  return (await one(
    `INSERT INTO push_batches (campaigns, selected_ids, client_tag, status) VALUES ($1::jsonb, $2::uuid[], $3, 'pending') RETURNING id`,
    [JSON.stringify([{ id: String(campaignId), name: `${tag ?? "XQ6"}: Made-up main ${campaignId}`, instance_url: I1 }]), leadIds, tag]
  )).id;
}
const itemsByLead = async (batchId) =>
  Object.fromEntries((await all(`SELECT lead_id, status, error, attempts, claimed_at FROM push_items WHERE batch_id = $1`, [batchId])).map((r) => [r.lead_id, r]));

// ── P. The pure module ──────────────────────────────────────────────────────

async function partP() {
  section("P. scripts/lib/replyrouter-lists.mjs");
  check("rrSettings: on only when enabled is exactly true",
    !rrSettings(null).enabled && !rrSettings({ enabled: "true" }).enabled && !rrSettings([]).enabled && rrSettings({ enabled: true }).enabled);
  check("the switch's statement reads one row", /^SELECT value FROM enrich_settings WHERE key = 'replyrouter_lists'$/.test(RR_SETTINGS_SQL));
  const cMissing = rrConfig({ REPLYROUTER_URL: " ", EXCLUSIONS_API_KEY: "k", SERVICE_AREA_API_KEY: "" });
  check("rrConfig: names every missing variable", cMissing.ok === false && same(cMissing.missing, ["REPLYROUTER_URL", "SERVICE_AREA_API_KEY"]));
  const c1 = rrConfig({ REPLYROUTER_URL: `${RRH}/some/path/`, EXCLUSIONS_API_KEY: ` ${EXK} `, SERVICE_AREA_API_KEY: SAK });
  check("rrConfig: a bare host becomes https://host (path dropped), keys trimmed",
    c1.ok === true && c1.base === `https://${RRH}` && c1.exclusionsKey === EXK && c1.serviceAreaKey === SAK);
  check("rrConfig: an address that is not one", rrConfig({ REPLYROUTER_URL: "http://", EXCLUSIONS_API_KEY: "a", SERVICE_AREA_API_KEY: "b" }).ok === false);

  const ex = exclusionRows([
    { email: "  Mixed@X.Example ", blocked: true, category: " Wrong Person ", scope: "all", own_tags: [], changed_at: "2026-12-01T00:00:00Z" },
    { email: "mixed@x.example", blocked: false, category: "Wrong Person", scope: "all", own_tags: [], changed_at: "2026-12-02T00:00:00Z" },
    { email: "o@x.example", scope: "others", own_tags: [" xq6a ", "XQ6A", ""], changed_at: "bad" },
    { email: "", blocked: true },
    { email: "w@x.example", blocked: "no", scope: "weird", category: "" },
  ]);
  const byE = Object.fromEntries(ex.map((r) => [r.email, r]));
  check("exclusionRows: one row per lower-cased address, the latest change wins",
    ex.length === 3 && byE["mixed@x.example"].blocked === false && byE["mixed@x.example"].changed_at === "2026-12-02T00:00:00.000Z");
  check("exclusionRows: blocked unless exactly false; scope 'others' only when said, else 'all'; own_tags upper-cased, unique",
    byE["o@x.example"].blocked === true && byE["o@x.example"].scope === "others" && same(byE["o@x.example"].own_tags, ["XQ6A"]) &&
      byE["w@x.example"].blocked === true && byE["w@x.example"].scope === "all" && byE["w@x.example"].category === null && byE["o@x.example"].changed_at === null);
  const sa = serviceAreaRows([{ email: "A@x.example", blocked: true, changed_at: "2026-12-01T00:00:00Z", change_id: 7 },
    { email: "a@x.example", blocked: false, changed_at: "2026-12-03T00:00:00Z", change_id: "8" }, { email: null }]);
  check("serviceAreaRows: lower-cased, latest change wins, change_id a number", sa.length === 1 && sa[0].blocked === false && sa[0].change_id === 8);
  const pl = placeRows([
    { type: "zip", label: "60187", state: "il", zip: "60187", removal_date: "2026-12-10" },
    { type: "zip", label: "Zip 75201-1234", removal_date: "2026-12-10T05:00:00Z" },
    { type: "city", label: "Wheaton, IL", state: "IL", city: "  Wheaton  ", removal_date: "2026-12-11", change_id: 3 },
    { type: "city", label: "Nowhere", city: "Nowhere", removal_date: "2026-12-11" },
    { type: "state", label: "Illinois", state: "IL", removal_date: "not a date" },
    { type: "county", label: "Cook County, IL", state: "IL" },
    { type: "zip", label: "no zip here" },
  ], "2026-12-04");
  check("placeRows: a ZIP from zip or label (5 digits), a city with its state, a state; the rest left out and counted",
    pl.rows.length === 4 && pl.dropped === 3 && pl.rows[0].zip === "60187" && pl.rows[0].state === "IL" && pl.rows[1].zip === "75201" &&
      pl.rows[2].city_key === "wheaton" && pl.rows[2].state === "IL" && pl.rows[2].change_id === 3 && pl.rows[3].place_type === "state",
    JSON.stringify(pl));
  check("placeRows: the removal date as given; a date-time cut to its day; not a date = from today",
    pl.rows[0].removal_date === "2026-12-10" && pl.rows[1].removal_date === "2026-12-10" && pl.rows[3].removal_date === "2026-12-04");
  check("normCity: lower case, single spaces, trimmed; empty = null", normCity("  St.   Charles ") === "st. charles" && normCity("  ") === null && normCity(null) === null);
  check("rrSkipReason: exclusion first, then the client's contact, then a place; nothing = null",
    rrSkipReason({ exclusion: "Wrong Person", service_area_contact: true, service_area_place: "x" }) === "ReplyRouter exclusion: Wrong Person" &&
      rrSkipReason({ exclusion: null, service_area_contact: true, service_area_place: "x" }) === "ReplyRouter service-area removal: contact taken out for this client" &&
      rrSkipReason({ service_area_place: "Wheaton, IL" }) === "ReplyRouter service-area removal: Wheaton, IL" &&
      rrSkipReason({}) === null && rrSkipReason(null) === null);
  let msg = "";
  try {
    await rrGet(c1, `/api/exclusions/blocked?since=x&after=${encodeURIComponent("secret@x.example")}`, EXK,
      async () => new Response(JSON.stringify({ error: "made-up" }), { status: 500 }));
  } catch (e) { msg = e.message; }
  check("rrGet: a failure names the path and status, never the key or the query", /ReplyRouter GET \/api\/exclusions\/blocked -> 500: made-up/.test(msg) &&
    !msg.includes(EXK) && !msg.includes("secret") && !msg.includes("since"), msg);
}

// ── S. The copy against a made-up ReplyRouter ───────────────────────────────

const rrPlan = {
  keys: { exclusions: EXK, serviceArea: SAK }, exPage: 3, saPage: 2, exFail: false, delayMs: 0,
  exclusions: [], serviceArea: {},
};
const rrLog = [];
const rrFake = makeRR(rrPlan, (e) => rrLog.push(e));
const fetchRR = async (u, init) => {
  const x = new URL(u);
  if (x.hostname !== RRH) throw new Error("not the made-up ReplyRouter");
  const r = await rrFake(x, String(init?.method ?? "GET"), init?.headers ?? {});
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
};
const cfg = rrConfig({ REPLYROUTER_URL: `https://${RRH}`, EXCLUSIONS_API_KEY: EXK, SERVICE_AREA_API_KEY: SAK });
const owner = randomUUID();

async function partS() {
  section("S. the copy (sync) against a made-up ReplyRouter");
  const exTimes = Array.from({ length: 7 }, (_, k) => iso((100 - k) * 60_000)); // fixed once: older first
  const exAt = (k) => exTimes[k];
  rrPlan.exclusions = Array.from({ length: 7 }, (_, k) => ({
    email: k === 2 ? `XQ6-Ex${k}@${HOST.toUpperCase()}` : `xq6-ex${k}@${HOST}`, updated_at: exAt(k < 6 ? k : 5), category: "Wrong Person",
    scope: k === 4 ? "others" : "all", own_tags: k === 4 ? [A] : [], lifted: false,
  }));
  const s1 = await syncExclusions(pool, cfg, { owner, fetchFn: fetchRR });
  const req1 = rrLog.splice(0);
  check("S1. the first copy reads the whole exclusion list, page by page (7 rows, pages of 3 = 3 calls), with its own key",
    s1.status === "ok" && s1.pages === 3 && s1.rows === 7 && req1.length === 3 && req1.every((r) => r.auth === `Bearer ${EXK}`), JSON.stringify(s1));
  check("S1. ... the first call with no since; each next one with since and after of the page before (ReplyRouter's rule)",
    req1[0].since === null && req1[0].after === null && req1[1].since === exAt(2) && req1[1].after?.toLowerCase() === `xq6-ex2@${HOST}` &&
      req1[2].after === `xq6-ex5@${HOST}`, JSON.stringify(req1.map((r) => [r.since, r.after])));
  const stored = await all(`SELECT email, blocked, scope, own_tags FROM rr_exclusions WHERE email LIKE $1 ORDER BY email`, [`%@${HOST}`]);
  check("S1. stored lower-cased, one row each, scope and own tags kept", stored.length === 7 && stored.every((r) => r.email === r.email.toLowerCase()) &&
    stored.find((r) => r.email === `xq6-ex4@${HOST}`)?.scope === "others" && same(stored.find((r) => r.email === `xq6-ex4@${HOST}`)?.own_tags, [A]));
  const st1 = await one(`SELECT cursor_since, cursor_after, complete_at IS NOT NULL AS complete, ok_at IS NOT NULL AS ok, lease_owner FROM rr_sync_state WHERE feed = 'exclusions' AND client_tag = ''`);
  check("S1. read to the end: complete, its place kept (the last row), the lease given back",
    st1.complete && st1.ok && st1.cursor_since === exAt(5) && st1.cursor_after === `xq6-ex6@${HOST}` && st1.lease_owner === null, JSON.stringify(st1));

  const s2 = await syncExclusions(pool, cfg, { owner, fetchFn: fetchRR });
  check("S2. copied a moment ago: not due, no call", s2.status === "not_due" && rrLog.splice(0).length === 0);

  rrPlan.exclusions[0] = { ...rrPlan.exclusions[0], lifted: true, updated_at: iso(30_000) };
  rrPlan.exclusions.push({ email: `xq6-ex7@${HOST}`, updated_at: iso(20_000), category: "Do Not Contact", scope: "all", own_tags: [], lifted: false });
  const s3 = await syncExclusions(pool, cfg, { owner, fetchFn: fetchRR, force: true });
  const req3 = rrLog.splice(0);
  check("S3. the next copy reads only the changes: one call from where the last one ended",
    s3.status === "ok" && s3.rows === 2 && req3.length === 1 && req3[0].since === exAt(5) && req3[0].after === `xq6-ex6@${HOST}`, JSON.stringify({ s3, req3 }));
  const lifted = await one(`SELECT blocked FROM rr_exclusions WHERE email = $1`, [`xq6-ex0@${HOST}`]);
  const added = await one(`SELECT blocked, category FROM rr_exclusions WHERE email = $1`, [`xq6-ex7@${HOST}`]);
  check("S3. ... a lifted exclusion lets the contact back in; a new one is added", lifted?.blocked === false && added?.blocked === true && added.category === "Do Not Contact");

  rrPlan.delayMs = 150;
  rrPlan.exclusions.push({ email: `xq6-ex8@${HOST}`, updated_at: iso(10_000), category: "Wrong Person", scope: "all", own_tags: [], lifted: false });
  const [l1, l2] = await Promise.all([
    syncExclusions(pool, cfg, { owner: randomUUID(), fetchFn: fetchRR, force: true }),
    syncExclusions(pool, cfg, { owner: randomUUID(), fetchFn: fetchRR, force: true }),
  ]);
  rrPlan.delayMs = 0;
  const req4 = rrLog.splice(0);
  check("S4. two workers at once: one copies, the other finds the lease taken (one call)",
    [l1.status, l2.status].sort().join(",") === "not_due,ok" && req4.length === 1, JSON.stringify([l1.status, l2.status, req4.length]));

  rrPlan.exFail = true;
  const s5 = await syncExclusions(pool, cfg, { owner, fetchFn: fetchRR, force: true });
  rrPlan.exFail = false;
  rrLog.splice(0);
  const st5 = await one(`SELECT error, tried_at > now() - interval '1 minute' AS tried, complete_at IS NOT NULL AS complete, lease_owner FROM rr_sync_state WHERE feed = 'exclusions' AND client_tag = ''`);
  check("S5. a failed copy: the error kept, the lease given back, the copy so far still in use (complete stays)",
    s5.status === "error" && /-> 500: made-up failure/.test(st5.error ?? "") && st5.tried && st5.complete && st5.lease_owner === null, JSON.stringify(st5));
  const s5b = await syncExclusions(pool, cfg, { owner, fetchFn: fetchRR });
  check("S5. ... and it is not tried again within a minute", s5b.status === "not_due" && rrLog.splice(0).length === 0);

  // A client's service-area list.
  const t = (m) => iso(m * 60_000);
  rrPlan.serviceArea[A] = {
    rows: [
      { email: `xq6-sa1@${HOST}`, created_at: t(50), lifted_at: null, change_id: 1 },
      { email: `xq6-sa2@${HOST}`, created_at: t(50), lifted_at: null, change_id: 1 },
      { email: `xq6-sa3@${HOST}`, created_at: t(50), lifted_at: null, change_id: 1 },
      { email: `xq6-sa4@${HOST}`, created_at: t(50), lifted_at: t(40), change_id: 1 },
      { email: `xq6-sa5@${HOST}`, created_at: t(45), lifted_at: null, change_id: 2 },
    ],
    places: [
      { type: "zip", label: "75201", state: "TX", city: null, zip: "75201", removal_date: dayOffset(-1), change_id: 2 },
      { type: "city", label: "Wheaton, IL", state: "IL", city: "Wheaton", zip: null, removal_date: dayOffset(-2), change_id: 2 },
      { type: "state", label: "Texas", state: "TX", city: null, zip: null, removal_date: dayOffset(-3), change_id: 3 },
      { type: "city", label: "Somewhere", state: null, city: "Somewhere", zip: null, removal_date: dayOffset(-1), change_id: 3 },
    ],
  };
  const f1 = await syncServiceArea(pool, cfg, A.toLowerCase(), { owner, fetchFn: fetchRR });
  const reqF = rrLog.splice(0);
  check("S6. a client's first copy is a full read, page by page (5 rows, pages of 2 = 3 calls), tag upper-cased, its own key",
    f1.status === "ok" && f1.full === true && reqF.length === 3 && reqF.every((r) => r.tag === A && r.since === null && r.auth === `Bearer ${SAK}`), JSON.stringify({ f1, n: reqF.length }));
  const blocksA = await all(`SELECT email, blocked FROM rr_service_area_blocks WHERE client_tag = $1 ORDER BY email`, [A]);
  check("S6. ... the current contacts only (a lifted one is not in a full read)", same(blocksA.map((r) => r.email), [1, 2, 3, 5].map((k) => `xq6-sa${k}@${HOST}`)) && blocksA.every((r) => r.blocked));
  const placesA = await all(`SELECT place_type, state, state_name, city_key, zip, removal_date::text AS d FROM rr_service_area_places WHERE client_tag = $1 ORDER BY place_type, label`, [A]);
  check("S6. ... the removed places stored (a city place with no state left out), a state's name from geo_admin1",
    placesA.length === 3 && f1.droppedPlaces === 1 && placesA.some((p) => p.place_type === "state" && p.state === "TX" && p.state_name === "texas") &&
      placesA.some((p) => p.place_type === "city" && p.city_key === "wheaton" && p.state === "IL" && p.state_name === "illinois") &&
      placesA.some((p) => p.place_type === "zip" && p.zip === "75201" && p.d === dayOffset(-1)), JSON.stringify(placesA));
  const stA = await one(`SELECT cursor_since, full_at IS NOT NULL AS full, ok_at IS NOT NULL AS ok FROM rr_sync_state WHERE feed = 'service_area' AND client_tag = $1`, [A]);
  check("S6. ... the next copy's since is ReplyRouter's next_since from the first page", stA.full && stA.ok && Date.parse(stA.cursor_since) > Date.now() - 3 * 60_000, JSON.stringify(stA));

  rrPlan.serviceArea[A].rows.push({ email: `xq6-sa6@${HOST}`, created_at: iso(1_000), lifted_at: null, change_id: 4 });
  rrPlan.serviceArea[A].rows[0] = { ...rrPlan.serviceArea[A].rows[0], lifted_at: iso(1_000) };
  rrPlan.serviceArea[A].places = rrPlan.serviceArea[A].places.filter((p) => p.type !== "state"); // a change cancelled
  await pool.query(`UPDATE rr_sync_state SET cursor_since = $2 WHERE feed = 'service_area' AND client_tag = $1`, [A, iso(30_000)]);
  const f2 = await syncServiceArea(pool, cfg, A, { owner, fetchFn: fetchRR, force: true });
  const reqI = rrLog.splice(0);
  check("S7. the next copy reads the changes since: every call carries since (2 changes fill a page of 2, so it asks once more)",
    f2.status === "ok" && f2.full === false && reqI.length === 2 && reqI.every((r) => r.since !== null) && reqI[1].after === `xq6-sa6@${HOST}`, JSON.stringify({ f2, reqI }));
  const blocksA2 = Object.fromEntries((await all(`SELECT email, blocked FROM rr_service_area_blocks WHERE client_tag = $1`, [A])).map((r) => [r.email, r.blocked]));
  check("S7. ... a contact let back in is no longer blocked; a new one is", blocksA2[`xq6-sa1@${HOST}`] === false && blocksA2[`xq6-sa6@${HOST}`] === true && blocksA2[`xq6-sa2@${HOST}`] === true);
  const placesA2 = await all(`SELECT place_type FROM rr_service_area_places WHERE client_tag = $1`, [A]);
  check("S7. ... the removed places replaced by the full list (the cancelled state place dropped out)", placesA2.length === 2 && !placesA2.some((p) => p.place_type === "state"));

  rrPlan.serviceArea[B] = { rows: [], places: [], fail: true };
  const f3 = await syncServiceArea(pool, cfg, B, { owner, fetchFn: fetchRR });
  rrLog.splice(0);
  check("S8. a client whose list fails: the error kept", f3.status === "error" && /-> 500/.test(f3.error ?? ""));
  const ready = await rrReadiness(pool, [A, B, "xq6-nobody"]);
  check("S9. readiness: the exclusion list complete; a client copied is ready; a client that failed or was never copied is not",
    ready.exclusions === true && ready.tags.get(A) === true && ready.tags.get(B) === false && ready.tags.get("XQ6-NOBODY") === false);
  check("S9. ... the client whose read failed is unreadable, with the error; a client copied or never tried is not",
    /-> 500/.test(ready.unreadable.get(B) ?? "") && !ready.unreadable.has(A) && !ready.unreadable.has("XQ6-NOBODY"),
    JSON.stringify([...ready.unreadable]));
  const gone = await rrReadiness({ query: async () => { throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); } }, [A]);
  check("S9. ... without migration 144 nothing is ready",
    gone.exclusions === false && gone.missing === true && gone.tags.get(A) === false && gone.unreadable.size === 0);

  rrPlan.serviceArea[B] = { rows: [], places: [] };
  await pool.query(`UPDATE rr_sync_state SET tried_at = now() - interval '2 minutes' WHERE feed = 'service_area' AND client_tag = $1`, [B]);
  const openOthers = await one(`SELECT count(*)::int AS n FROM push_batches WHERE status IN ('pending','gathering','processing','scoring')`);
  if (openOthers.n > 0) {
    check("S10. (skipped: other push batches are open locally, so a pass would copy their clients too)", true);
  } else {
    const bOpen = await batch(B, [], 991); // an open push for B only
    const aOpen = await batch(A, [], 992); // and for A, copied a moment ago
    const pass = await syncPass(pool, cfg, { owner, fetchFn: fetchRR });
    const reqP = rrLog.splice(0);
    const st = (tag) => pass.find((r) => r.tag === tag)?.status;
    check("S10. a pass: the exclusion list not due; B (a push open, its retry due) copied; A (copied a moment ago) not due; C (no push open) not asked",
      pass[0].feed === "exclusions" && pass[0].status === "not_due" && st(B) === "ok" && st(A) === "not_due" && st(C) === undefined &&
        reqP.length === 1 && reqP[0].tag === B, JSON.stringify({ pass, reqP }));
    await pool.query(`DELETE FROM push_batches WHERE id = ANY($1::uuid[])`, [[bOpen, aOpen]]);
  }
}

// ── G. The check's statement ────────────────────────────────────────────────

async function partG() {
  section("G. the check's statement (RR_GATE_SQL) on crafted leads");
  await pool.query(`DELETE FROM rr_exclusions WHERE email LIKE $1`, [`%@${HOST}`]);
  await pool.query(`DELETE FROM rr_service_area_blocks WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM rr_service_area_places WHERE client_tag = ANY($1::text[])`, [TAGS]);
  const L = {
    exAll: await lead("g-exall"), exOthers: await lead("g-exothers"), exLifted: await lead("g-exlifted"), exMixed: await lead("g-EXMIXED"),
    saContact: await lead("g-sacontact"),
    zip: await lead("g-zip", { postal_code: "75201", city: "Dallas", state: "Texas", state_code: "TX" }),
    zip4: await lead("g-zip4", { postal_code: "75201-1234", city: "Dallas", state_code: "AZ", state: "Arizona" }),
    zipFuture: await lead("g-zipfuture", { postal_code: "75202" }),
    zipNonUs: await lead("g-zipnonus", { postal_code: "75201", country_code: "CA", state_code: "ON", state: "Ontario", city: "Toronto" }),
    zipNoCountry: await lead("g-zipnocountry", { postal_code: "75201", country_code: null }),
    city: await lead("g-city", { city: "  wheaton ", state_code: "IL", state: "Illinois", postal_code: "60187" }),
    cityByName: await lead("g-citybyname", { city: "Wheaton", state_code: null, state: "illinois", postal_code: null }),
    cityOtherState: await lead("g-cityother", { city: "Wheaton", state_code: "MD", state: "Maryland", postal_code: "20902" }),
    cityPartial: await lead("g-citypartial", { city: "West Wheaton", state_code: "IL", state: "Illinois", postal_code: "60000" }),
    citySpaces: await lead("g-cityspaces", { city: "St.   Charles", state_code: "MO", state: "Missouri", postal_code: "63301" }),
    stateCode: await lead("g-statecode", { city: "Houston", state_code: "NM", state: "New Mexico", postal_code: "87001" }),
    stateText: await lead("g-statetext", { city: "Santa Fe", state_code: null, state: "NM", postal_code: null }),
    stateName: await lead("g-statename", { city: "Taos", state_code: null, state: "new mexico", postal_code: null }),
    stateToday: await lead("g-statetoday", { city: "Boise", state_code: "ID", state: "Idaho", postal_code: "83701" }),
    wyoming: await lead("g-wyoming", { city: "Casper", state_code: "WY", state: "Wyoming", postal_code: "82601" }),
    clean: await lead("g-clean"),
  };
  await pool.query(
    `INSERT INTO rr_exclusions (email, blocked, category, scope, own_tags, changed_at) VALUES
       ($1, true, 'Wrong Person', 'all', '{}', now()),
       ($2, true, 'Interested elsewhere', 'others', $5::text[], now()),
       ($3, false, 'Wrong Person', 'all', '{}', now()),
       ($4, true, NULL, 'all', '{}', now())`,
    [L.exAll.email, L.exOthers.email, L.exLifted.email, L.exMixed.email.toLowerCase(), [A]]
  );
  await pool.query(`INSERT INTO rr_service_area_blocks (client_tag, email, blocked) VALUES ($1, $2, true), ($1, $3, false)`, [A, L.saContact.email, L.clean.email]);
  await pool.query(
    `INSERT INTO rr_service_area_places (client_tag, place_type, label, state, state_name, city_key, zip, removal_date) VALUES
       ($1, 'zip', '75201', 'TX', 'texas', NULL, '75201', $3::date),
       ($1, 'zip', '75202', 'TX', 'texas', NULL, '75202', $4::date),
       ($1, 'city', 'Wheaton, IL', 'IL', 'illinois', 'wheaton', NULL, $3::date),
       ($1, 'city', 'St. Charles, MO', 'MO', 'missouri', 'st. charles', NULL, $3::date),
       ($1, 'state', 'New Mexico', 'NM', 'new mexico', NULL, NULL, $3::date),
       ($1, 'state', 'Idaho', 'ID', 'idaho', NULL, NULL, $5::date),
       ($2, 'state', 'Wyoming', 'WY', 'wyoming', NULL, NULL, $3::date)`,
    [A, B, dayOffset(-1), dayOffset(1), today]
  );
  const ids = Object.values(L).map((l) => l.id);
  const gate = async (tag) => Object.fromEntries((await all(RR_GATE_SQL, [ids, tag])).map((r) => [r.id, rrSkipReason(r)]));
  const gA = await gate(A), gB = await gate(B), g0 = await gate(null);
  const k = (g, x) => g[L[x].id];
  check("G1. scope 'all': excluded for every client and for an untagged batch", [gA, gB, g0].every((g) => k(g, "exAll") === "ReplyRouter exclusion: Wrong Person"));
  check("G2. scope 'others': kept for its own client, excluded for the others and for an untagged batch",
    k(gA, "exOthers") === null && k(gB, "exOthers") === "ReplyRouter exclusion: Interested elsewhere" && k(g0, "exOthers") === "ReplyRouter exclusion: Interested elsewhere");
  check("G3. a lifted exclusion lets the contact through", [gA, gB, g0].every((g) => k(g, "exLifted") === null));
  check("G4. a lead whose address has capitals still matches; no category reads 'excluded'", k(gB, "exMixed") === "ReplyRouter exclusion: excluded");
  check("G5. a contact this client took out: skipped for it only; one let back in goes through",
    k(gA, "saContact") === "ReplyRouter service-area removal: contact taken out for this client" && k(gB, "saContact") === null && k(g0, "saContact") === null &&
      k(gA, "clean") === null);
  check("G6. a ZIP place matches the lead's ZIP (ZIP+4 too), from its removal date",
    k(gA, "zip") === "ReplyRouter service-area removal: 75201" && k(gA, "zip4") === "ReplyRouter service-area removal: 75201" && k(gA, "zipFuture") === null);
  check("G7. US leads only (a lead with no country counts as US)", k(gA, "zipNonUs") === null && k(gA, "zipNoCountry") === "ReplyRouter service-area removal: 75201");
  check("G8. a city place: city and state together (spaces and case aside; a state written as its name too)",
    k(gA, "city") === "ReplyRouter service-area removal: Wheaton, IL" && k(gA, "cityByName") === "ReplyRouter service-area removal: Wheaton, IL" &&
      k(gA, "citySpaces") === "ReplyRouter service-area removal: St. Charles, MO");
  check("G9. ... never the same city in another state, nor a longer name", k(gA, "cityOtherState") === null && k(gA, "cityPartial") === null);
  check("G10. a state place: the state code, a code in the state column, or the state's name",
    ["stateCode", "stateText", "stateName"].every((x) => k(gA, x) === "ReplyRouter service-area removal: New Mexico"));
  check("G11. a place whose removal date is today applies today", k(gA, "stateToday") === "ReplyRouter service-area removal: Idaho");
  check("G12. another client's places never apply (B removed Wyoming; for A a Wyoming lead goes through)",
    k(gA, "wyoming") === null && k(gB, "wyoming") === "ReplyRouter service-area removal: Wyoming" && k(g0, "wyoming") === null && k(gB, "clean") === null);
  check("G13. an untagged batch gets no service-area check", k(g0, "zip") === null && k(g0, "city") === null);
  await pool.query(`DELETE FROM leads WHERE email ILIKE $1`, [`xq6-g-%@${HOST}`]);
}

// ── W. The push worker end to end ───────────────────────────────────────────

async function partW() {
  section("W. scripts/push-worker.mjs against a made-up ReplyRouter and Bison");
  const others = await one(
    `SELECT count(*)::int AS n FROM push_batches WHERE NOT (coalesce(client_tag, '') = ANY($1::text[]) OR (client_tag IS NULL AND campaigns->0->>'instance_url' = $2))
        AND status IN ('pending', 'gathering', 'processing', 'scoring', 'cancelled')`, [TAGS, I1]);
  if (others.n > 0) {
    check("no other push batch is active in the local database (the worker's housekeeping touches every batch)", false, `${others.n} active batch(es)`);
    return;
  }
  // A fresh start for the copies: the worker makes them itself.
  await pool.query(`DELETE FROM rr_exclusions WHERE email LIKE $1`, [`%@${HOST}`]);
  await pool.query(`DELETE FROM rr_service_area_blocks WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM rr_service_area_places WHERE client_tag = ANY($1::text[])`, [TAGS]);
  await pool.query(`DELETE FROM rr_sync_state WHERE (feed = 'exclusions' AND client_tag = '') OR client_tag = ANY($1::text[])`, [TAGS]);

  const L = {
    o_ex: await lead("w0-ex"), o_sa: await lead("w0-sa"), o_zip: await lead("w0-zip", { postal_code: "75201" }),
    a_ex: await lead("w1-a-ex"), a_others: await lead("w1-a-others"), a_sa: await lead("w1-a-sa"), a_zip: await lead("w1-a-zip", { postal_code: "75201" }),
    a_clean: await lead("w1-a-clean"),
    b_others: await lead("w1-b-others"), b_sa: await lead("w1-b-sa"), b_clean: await lead("w1-b-clean"),
    c1: await lead("w2-c1"), c2: await lead("w2-c2"), c_ex: await lead("w2-c-ex"), c_sa: await lead("w2-c-sa"),
    c3: await lead("w2-c3"), c_sa2: await lead("w2-c-sa2"),
    d1: await lead("w3-d1"), d2: await lead("w3-d2"),
    u_ex: await lead("w4-u-ex"), u_others: await lead("w4-u-others"), u_zip: await lead("w4-u-zip", { postal_code: "75201" }),
  };
  const ids = Object.values(L).map((l) => l.id);
  for (const tag of TAGS) {
    await pool.query(`INSERT INTO client_tags (tag, b2b_instance, status, client_type, name) VALUES ($1, $2, 'Active', 'Cleaning', $3)`,
      [tag, I1, `Made-up xq6 client ${tag.toLowerCase()}`]);
  }
  const conds = (await one(`SELECT fn_client_eligibility_conditions($1) AS c`, [A])).c ?? [];
  const eligible = (await all(`SELECT l.id FROM leads l WHERE l.id = ANY($1::uuid[])${conds.length ? ` AND ${conds.join(" AND ")}` : ""}`, [ids])).length;
  check("(the made-up leads pass the made-up clients' push-time conditions)", eligible === ids.length, `${eligible} of ${ids.length}`);

  const wPlan = {
    rrHost: RRH, bisonHost: I1,
    rr: {
      keys: { exclusions: EXK, serviceArea: SAK }, exPage: 4, saPage: 3, exFail: false, delayMs: 0,
      exclusions: [
        { email: L.o_ex.email, updated_at: iso(9e5), category: "Wrong Person", scope: "all", own_tags: [], lifted: false },
        { email: L.a_ex.email.toUpperCase(), updated_at: iso(8e5), category: "Wrong Person", scope: "all", own_tags: [], lifted: false },
        { email: L.a_others.email, updated_at: iso(8e5), category: "Interested elsewhere", scope: "others", own_tags: [A], lifted: false },
        { email: L.b_others.email, updated_at: iso(7e5), category: "Interested elsewhere", scope: "others", own_tags: [A], lifted: false },
        { email: L.u_ex.email, updated_at: iso(6e5), category: "Do Not Contact", scope: "all", own_tags: [], lifted: false },
        { email: L.u_others.email, updated_at: iso(6e5), category: "Interested elsewhere", scope: "others", own_tags: [A], lifted: false },
        { email: L.c_ex.email, updated_at: iso(6e5), category: "Do Not Contact", scope: "all", own_tags: [], lifted: false },
      ],
      serviceArea: {
        [A]: {
          rows: [L.o_sa, L.a_sa, L.b_sa].map((l) => ({ email: l.email, created_at: iso(5e5), lifted_at: null, change_id: 1 })),
          places: [{ type: "zip", label: "75201", state: "TX", city: null, zip: "75201", removal_date: dayOffset(-1), change_id: 1 }],
        },
        [B]: { rows: [], places: [] },
        // C's list cannot be read until W2c (ReplyRouter answers 500).
        [C]: { rows: [L.c_sa, L.c_sa2].map((l) => ({ email: l.email, created_at: iso(5e5), lifted_at: null, change_id: 2 })), places: [], fail: true },
      },
    },
  };
  writeFileSync(PLAN_FILE, JSON.stringify(wPlan));
  const byStep = (s) => readLog().filter((e) => e.step === s);
  const bisonNames = (log, l) => log.some((e) => e.kind === "bison" && JSON.stringify(e).toLowerCase().includes(l.email.toLowerCase().split("@")[0]));

  // ── W0: switch off ──
  await setSwitch(null);
  const B0 = await batch(A, [L.o_ex.id, L.o_sa.id, L.o_zip.id], 961);
  const r0 = runWorker("w0");
  const i0 = await itemsByLead(B0);
  check("the worker ran with the check off and exited cleanly", r0.status === 0, r0.out.slice(-600));
  check("W0. off: every lead sent, the listed ones too (exactly as before)", [L.o_ex, L.o_sa, L.o_zip].every((l) => i0[l.id]?.status === "sent"), JSON.stringify(i0));
  const st0 = await one(`SELECT (SELECT complete_at IS NOT NULL FROM rr_sync_state WHERE feed = 'exclusions' AND client_tag = '') AS ex,
                                 (SELECT ok_at IS NOT NULL FROM rr_sync_state WHERE feed = 'service_area' AND client_tag = $1) AS a`, [A]);
  check("W0. ... the copy still ran (so the lists are ready before the check is switched on)", st0.ex === true && st0.a === true, JSON.stringify(st0));
  check("W0. the worker says the copy is on and the check off", /replyrouter lists sync on/.test(r0.out) && /replyrouter lists off/.test(r0.out));

  // ── W1: on ──
  await setSwitch({ enabled: true });
  const B1a = await batch(A, [L.a_ex.id, L.a_others.id, L.a_sa.id, L.a_zip.id, L.a_clean.id], 962);
  const B1b = await batch(B, [L.b_others.id, L.b_sa.id, L.b_clean.id], 963);
  const r1 = runWorker("w1");
  const log1 = byStep("w1");
  const ia = await itemsByLead(B1a), ib = await itemsByLead(B1b);
  check("the worker ran with the check on and exited cleanly", r1.status === 0 && /replyrouter lists on/.test(r1.out), r1.out.slice(-600));
  check("W1. client A: excluded (capitals in ReplyRouter's copy too), taken out, in a removed ZIP: skipped with the reason",
    ia[L.a_ex.id]?.status === "skipped" && ia[L.a_ex.id].error === "ReplyRouter exclusion: Wrong Person" &&
      ia[L.a_sa.id]?.status === "skipped" && ia[L.a_sa.id].error === "ReplyRouter service-area removal: contact taken out for this client" &&
      ia[L.a_zip.id]?.status === "skipped" && ia[L.a_zip.id].error === "ReplyRouter service-area removal: 75201", JSON.stringify(ia));
  check("W1. client A: its own 'others' exclusion and a clean lead are sent", ia[L.a_others.id]?.status === "sent" && ia[L.a_clean.id]?.status === "sent");
  check("W1. client B: A's 'others' exclusion is skipped for B; A's service-area contact and a clean lead are sent for B",
    ib[L.b_others.id]?.status === "skipped" && ib[L.b_others.id].error === "ReplyRouter exclusion: Interested elsewhere" &&
      ib[L.b_sa.id]?.status === "sent" && ib[L.b_clean.id]?.status === "sent", JSON.stringify(ib));
  check("W1. Bison is never asked about a skipped lead", ![L.a_ex, L.a_sa, L.a_zip, L.b_others].some((l) => bisonNames(log1, l)));
  check("W1. the worker logs what it skipped", /replyrouter lists: skipped \d+ lead\(s\) on ReplyRouter's lists/.test(r1.out));

  // ── W2: a client whose service-area list was never read ──
  // W2a: never tried (this worker has no ReplyRouter variables, so it copies nothing): the leads wait.
  const C_LEADS = [L.c1, L.c2, L.c_ex, L.c_sa];
  const B2 = await batch(C, C_LEADS.map((l) => l.id), 964);
  const r2 = runWorker("w2", { rr: false });
  const i2 = await itemsByLead(B2);
  const st2 = await one(`SELECT count(*)::int AS n FROM rr_sync_state WHERE feed = 'service_area' AND client_tag = $1`, [C]);
  check("W2. a client whose list was never tried: its leads go back to the queue untouched (pending, no attempt, no Bison call)",
    r2.status === 0 && st2.n === 0 && /replyrouter lists sync off/.test(r2.out) &&
      C_LEADS.every((l) => i2[l.id]?.status === "pending" && i2[l.id].attempts === 0 && i2[l.id].claimed_at === null) &&
      !C_LEADS.some((l) => bisonNames(byStep("w2"), l)), JSON.stringify({ i2, st2 }));
  check("W2. ... and the worker says why", /went back to the queue: no copy yet of the service-area list of XQ6C/.test(r2.out), r2.out.slice(-400));

  // W2b: the read FAILS (ReplyRouter answers 500): no more waiting. The exclusion list still applies;
  // the service-area list it could not read does not (2026-12-07: a refused key held every push).
  const r2b = runWorker("w2b");
  const i2b = await itemsByLead(B2);
  const st2b = await one(`SELECT ok_at IS NULL AS never_read, error FROM rr_sync_state WHERE feed = 'service_area' AND client_tag = $1`, [C]);
  check("W2. a client whose read failed: its leads go ahead; an excluded one is still skipped with the reason",
    r2b.status === 0 && st2b?.never_read === true && /-> 500/.test(st2b?.error ?? "") &&
      [L.c1, L.c2].every((l) => i2b[l.id]?.status === "sent") &&
      i2b[L.c_ex.id]?.status === "skipped" && i2b[L.c_ex.id].error === "ReplyRouter exclusion: Do Not Contact", JSON.stringify({ i2b, st2b }));
  check("W2. ... a contact on the list it could not read goes too", i2b[L.c_sa.id]?.status === "sent", JSON.stringify(i2b[L.c_sa.id]));
  check("W2. ... Bison is never asked about the excluded lead", !bisonNames(byStep("w2b"), L.c_ex));
  check("W2. ... and the worker says why, once",
    /no service-area list yet for XQ6C \(last read: [^)]*-> 500[^\n]*their leads go ahead with the exclusion list only/.test(r2b.out) &&
      (r2b.out.match(/no service-area list yet for/g) ?? []).length === 1, r2b.out.slice(-600));

  // W2c: once a read works, the client's removals apply.
  wPlan.rr.serviceArea[C].fail = false;
  writeFileSync(PLAN_FILE, JSON.stringify(wPlan));
  await pool.query(`UPDATE rr_sync_state SET tried_at = now() - interval '2 minutes' WHERE feed = 'service_area' AND client_tag = $1`, [C]);
  const B2c = await batch(C, [L.c3.id, L.c_sa2.id], 967);
  const r2c = runWorker("w2c");
  const i2c = await itemsByLead(B2c);
  const st2c = await one(`SELECT ok_at IS NOT NULL AS read_ok, error FROM rr_sync_state WHERE feed = 'service_area' AND client_tag = $1`, [C]);
  check("W2. ... once a read works: the error cleared, a contact on the list skipped with the reason, a clean lead sent",
    r2c.status === 0 && st2c?.read_ok === true && st2c.error === null &&
      i2c[L.c_sa2.id]?.status === "skipped" && i2c[L.c_sa2.id].error === "ReplyRouter service-area removal: contact taken out for this client" &&
      i2c[L.c3.id]?.status === "sent", JSON.stringify({ i2c, st2c }));
  check("W2. ... and no warning about it any more", !/no service-area list yet for/.test(r2c.out), r2c.out.slice(-400));

  // ── W3: no exclusion copy = nothing claimed ──
  await pool.query(`UPDATE rr_sync_state SET complete_at = NULL WHERE feed = 'exclusions' AND client_tag = ''`);
  wPlan.rr.exFail = true;
  writeFileSync(PLAN_FILE, JSON.stringify(wPlan));
  const B3 = await batch(A, [L.d1.id, L.d2.id], 965);
  const r3 = runWorker("w3");
  const i3 = await itemsByLead(B3);
  check("W3. with the exclusion list never read to the end, no push runs: nothing claimed, no Bison call",
    r3.status === 0 && [L.d1, L.d2].every((l) => i3[l.id]?.status === "pending" && i3[l.id].attempts === 0) &&
      !byStep("w3").some((e) => e.kind === "bison"), JSON.stringify(i3));
  check("W3. ... and the worker says so", /exclusion list has not been copied yet: no push runs/.test(r3.out), r3.out.slice(-400));
  wPlan.rr.exFail = false;
  writeFileSync(PLAN_FILE, JSON.stringify(wPlan));
  await pool.query(`UPDATE rr_sync_state SET tried_at = now() - interval '2 minutes', ok_at = NULL, cursor_since = NULL, cursor_after = NULL WHERE feed = 'exclusions' AND client_tag = ''`);
  const r3b = runWorker("w3b");
  const i3b = await itemsByLead(B3);
  check("W3. ... once it is copied, they go", r3b.status === 0 && [L.d1, L.d2].every((l) => i3b[l.id]?.status === "sent"), JSON.stringify(i3b));

  // ── W4: an untagged batch ──
  const B4 = await batch(null, [L.u_ex.id, L.u_others.id, L.u_zip.id], 966);
  const r4 = runWorker("w4");
  const i4 = await itemsByLead(B4);
  check("W4. an untagged batch: exclusions apply (an 'others' one too), the service-area check does not",
    r4.status === 0 && i4[L.u_ex.id]?.error === "ReplyRouter exclusion: Do Not Contact" && i4[L.u_others.id]?.error === "ReplyRouter exclusion: Interested elsewhere" &&
      i4[L.u_zip.id]?.status === "sent", JSON.stringify(i4));

  const log = readLog();
  check("W. every ReplyRouter call carried the right key (exclusions / service area)",
    log.filter((e) => e.kind === "rr").every((e) => (e.path === "/api/exclusions/blocked" ? e.auth === `Bearer ${EXK}` : e.auth === `Bearer ${SAK}`)) &&
      log.some((e) => e.kind === "rr"));
  check("W. every Bison call carried the install's key", log.filter((e) => e.kind === "bison" && e.status !== "refused").every((e) => e.auth === `Bearer ${KEYS[I1]}`));
  const refused = log.filter((e) => e.status === "refused");
  check("W. the worker reached nothing but the made-up ReplyRouter and Bison", refused.length === 0, JSON.stringify(refused.slice(0, 3)));
}

// ── R. The synchronous route ────────────────────────────────────────────────

async function partR() {
  section("R. POST /api/bison/push closes while the check is on");
  await setSwitch(null);
  const off = await rrEnabled(pool);
  await setSwitch({ enabled: true });
  const on = await rrEnabled(pool);
  check("rrEnabled: no row is off; enabled true is on", off === false && on === true && same(await readRrSettings(pool), { enabled: true }));
  let threw = null;
  try { await readRrSettings({ query: async () => { throw Object.assign(new Error("made-up connection failure"), { code: "08006" }); } }); } catch (e) { threw = e; }
  check("readRrSettings: a failure other than a missing table throws (never read as off)", threw?.code === "08006");
  const src = readFileSync(new URL("../src/app/api/bison/push/route.ts", import.meta.url), "utf8");
  const at = (s) => src.indexOf(s);
  check("the route reads the switch after the role check and before any Bison work, and answers 410 while it is on",
    at("rrEnabled(getPool())") > at("Only owners, admins, and managers") && at("rrEnabled(getPool())") < at("bisonAuthFor(undefined)") &&
      /closed while ReplyRouter's exclusion and service-area check is on[\s\S]{0,200}status: 410/.test(src));
}

// ── Run ─────────────────────────────────────────────────────────────────────

async function main() {
  const reg = await one(`SELECT to_regclass('public.rr_exclusions') AS e, to_regclass('public.rr_sync_state') AS s, to_regclass('public.enrich_settings') AS es`);
  if (!reg?.e || !reg.s || !reg.es) {
    console.error("Refusing to run: migration 144 (rr_* tables) or enrich_settings is not in the local database.");
    process.exit(1);
  }
  const foreign = await one(
    `SELECT (SELECT count(*) FROM rr_exclusions WHERE email NOT LIKE $1)::int
          + (SELECT count(*) FROM rr_service_area_blocks WHERE NOT client_tag = ANY($2::text[]))::int
          + (SELECT count(*) FROM rr_service_area_places WHERE NOT client_tag = ANY($2::text[]))::int
          + (SELECT count(*) FROM rr_sync_state WHERE client_tag <> '' AND NOT client_tag = ANY($2::text[]))::int AS n`,
    [`%@${HOST}`, TAGS]
  );
  if (foreign.n > 0) {
    console.error(`Refusing to run: the local rr_* tables hold ${foreign.n} row(s) that are not this test's.`);
    process.exit(1);
  }
  const clash = await all(`SELECT tag FROM client_tags WHERE tag = ANY($1::text[]) AND (name IS NULL OR name NOT LIKE 'Made-up xq6%')`, [TAGS]);
  if (clash.length) {
    console.error(`Refusing to run: client tag(s) ${clash.map((c) => c.tag).join(", ")} exist and are not this test's.`);
    process.exit(1);
  }
  settingBefore = (await one(RR_SETTINGS_SQL))?.value ?? null;
  let cleaned = false;
  try {
    await cleanup();
    await partP();
    await partS();
    await partG();
    await partW();
    await partR();
  } catch (e) {
    check("the run finished without an exception", false, e?.stack ?? String(e));
  } finally {
    try {
      await cleanup();
      await setSwitch(settingBefore);
      const left = await one(
        `SELECT (SELECT count(*) FROM client_tags WHERE tag = ANY($1::text[]))::int AS tags,
                (SELECT count(*) FROM leads WHERE email ILIKE $2)::int AS leads,
                (SELECT count(*) FROM push_batches WHERE client_tag = ANY($1::text[]))::int AS batches,
                (SELECT count(*) FROM rr_exclusions WHERE email LIKE $3)::int AS ex,
                (SELECT count(*) FROM rr_sync_state WHERE (feed = 'exclusions' AND client_tag = '') OR client_tag = ANY($1::text[]))::int AS st,
                (${RR_SETTINGS_SQL}) AS setting`,
        [TAGS, `xq6-%@${HOST}`, `%@${HOST}`]
      );
      cleaned = left.tags === 0 && left.leads === 0 && left.batches === 0 && left.ex === 0 && left.st === 0 && same(left.setting ?? null, settingBefore);
      section("N. Nothing reached the network, everything removed");
      check("the test process made no network call of its own", parentRefused === 0, String(parentRefused));
      check("everything this test made is removed and the switch is as it was", cleaned, JSON.stringify(left));
    } catch (e) {
      console.error("cleanup failed:", e?.message ?? e);
    }
    for (const f of [PLAN_FILE, LOG_FILE, RR_FAKE_FILE]) rmSync(f, { force: true });
    await pool.end().catch(() => {});
  }
  console.log(`\ncleaned up: ${cleaned ? "yes" : "NO"}`);
  console.log(`${counts.passed} passed, ${counts.failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  process.exit(counts.failed === 0 && cleaned ? 0 : 1);
}

await main();
