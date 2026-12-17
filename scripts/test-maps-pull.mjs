#!/usr/bin/env node
// Checks for the Maps pull (C5, the contract v1 of 2026-12-15): this database
// asks the scraper app (gmaps-ui) to scrape one client in full, reads the run,
// cancels it, and counts the places that come back with its run id
// (src/lib/pull/maps.ts, the routes /api/pull/maps and /api/pull/maps/cancel,
// the intake's extra.run_id in src/lib/enrich/gmaps.ts). LOCAL DATABASE ONLY:
// it makes made-up clients (tags starting MPTEST_), their scraper card
// records, an inbound URL and the made-up Clay originals as one client's own
// variant, Maps pulls and deliveries, and removes all of it at the end (the
// scraper_cards setting is put back as it was).
//
//   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres node scripts/test-maps-pull.mjs
//
// Migration 161 (maps_runs) must be in the local database. Nothing here
// reaches a network: the scraper app is a stand-in on this machine
// (127.0.0.1, a port of its own) that follows the contract (its key check,
// its four paths, every status and every answer code) and can be told to
// answer anything else (a redirect, a deploy's page, a dropped connection, an
// answer that is not a run); fetch refuses every other address. The key is
// made up for the run, never a real one, and the checks look for it in
// everything printed, answered, stored and audited.
//
// What it checks:
//   M1. not connected: with GMAPS_UI_URL or MAPS_RUN_KEY missing, a short key,
//       a key with a space, an address that is not https (or this machine) or
//       has a path: "Not connected yet" naming the variables only, and nothing
//       asked of the scraper app
//   M2. this database's checks before a start: not a client, churned, its
//       churn date near, held by the scraper cards job, its card's state
//       (never checked, would_change, applying, held, no_card, no_url,
//       skipped, error); ok and changed pass; off the company pulls' list is
//       a note
//   M3. the preview (dry run): the searches, the towns, the card's URLs, the
//       newest run from the scraper app's list, nothing made; the URLs not
//       exactly one, or the sending paused: no start
//   M4. the start: the request (the key, the request_id written before it is
//       sent, the source, who asked), 201 with the run, the audit line; a
//       second click follows the run (409 run_open) and starts nothing
//   M5. the poll: at most one read every 30 s; preparing, scraping,
//       delivering (the sending paused, no active URL), done, each failed
//       code; a status never moves back; a read that does not get through
//       keeps the numbers before
//   M6. cancel: preparing (run_preparing), scraping (cancelled, who
//       cancelled), cancelled again, done (run_closed), refused, still
//       starting, unknown; the scraper app saying run_closed (read again)
//   M7. every refusal the scraper app can answer to a start, and to a dry run
//       (nothing written for a dry run's)
//   M8. no answer: a 500, a 503, a redirect, a deploy's page, a 2xx that is
//       not a run, a dropped connection, request_in_progress: the row stays
//       starting, the same request_id is sent again by the poll only (a click
//       inside the 15 minutes sends nothing: 409), never while the first send
//       may still wait for its own answer, never a second run, even when the
//       first start was made and its answer lost. 15 minutes on it is never
//       sent again: in the last send's minute nothing is read, then the
//       scraper app's list of the client's runs settles it (its run followed;
//       none: the row closed as refused, not_made; the list unreadable: still
//       starting, and a click starts nothing, 503), and a click is a new
//       request after the checks and the dry run (the review's case: three
//       days on, the client now held: settled, then refused by the checks,
//       nothing sent). A refusal of a send after a lost answer keeps the row
//       starting (only the first answer's refusal is refused); a refused row
//       whose run turns up with its own request_id is followed, and cancelled
//   M9. a run the scraper app holds open that this database did not start:
//       followed under its own request_id
//   M10. the run id on deliveries: the intake keeps extra.run_id in the
//       delivery's meta (a bad one is left out, never a refusal), and each run
//       counts the places that came with its id
//   M11. who may call the routes
//   M12. the key never printed, answered, stored or audited; the scraper
//       app's own words kept without an address or the key
//   M13. the Maps pull on the Clay tab's one section (C2 stage 9b), on these
//       answers: the button in every state (not connected, blocked, ready, a
//       start still waiting, preparing, scraping, delivering, and the newest
//       that ended: done, failed, cancelled, refused) with its words and its
//       pace, drawn (a start still waiting: the button off); Cancel drawn
//       only while it can be; the confirm from the
//       dry run; each start's answer as its toast says it; never the key or
//       the address in anything it shows

import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { dropPaidKeys, localDatabaseUrl, ROUTE_STUBS, routeLoader, seedFixtureVariant } from "./fixtures/test-support.mjs";

const url = localDatabaseUrl();
dropPaidKeys();

// Everything printed while this runs, to look for the key at the end.
const printed = [];
for (const m of ["log", "error", "warn", "info"]) {
  const orig = console[m].bind(console);
  console[m] = (...args) => {
    printed.push(args.map((a) => (typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" "));
    orig(...args);
  };
}

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${!ok && detail ? ` : ${String(detail).slice(0, 700)}` : ""}`);
}
const section = (s) => console.log(`\n${s}`);
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

const pool = new pg.Pool({ connectionString: url, max: 4 });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;

const PREFIX = "MPTEST_";
const tag = (s) => `${PREFIX}${s}`;
const A = tag("A"); // the main client: preview, start, poll, cancel, the run id on deliveries
const B = tag("B"); // its scraper card's states
const C = tag("C"); // churned
const D = tag("D"); // its churn date near
const E = tag("E"); // the scraper app's refusals of a start
const F = tag("F"); // no answer: the same request sent again
const G = tag("G"); // a run the scraper app holds open that this database did not start
const H = tag("H"); // held by the scraper cards job
const I = tag("I"); // a start with no answer for 15 minutes, settled from the scraper app's list; refusals of a later send
const TAGS = [A, B, C, D, E, F, G, H, I];
/** The key for this run only: made up, 64 characters, never a real one. */
const KEY = randomBytes(32).toString("hex");
const COUNTS = Object.freeze({ categories: 2, keywords: 10, keywords_excluded: 1, locations: 5, locations_skipped: 1, locations_merged: 0, searches: 50 });

// ── The stand-in scraper app (gmaps-ui), on this machine ────────────────────

/**
 * The contract's four paths with its key check, the runs it holds, and `plan`: answers to give first (each once, the
 * first whose match fits): { match?, status, body } JSON, { raw, status, headers } anything else, { destroy } a dropped
 * connection, { make: true, destroy: true } the start made and its answer lost.
 */
function standIn() {
  const st = { key: KEY, requests: [], plan: [], clients: new Map(), runs: new Map(), byRequest: new Map(), server: null, base: null };
  const now = () => new Date().toISOString();
  const makeRun = (body, client) => {
    const run = {
      run_id: randomUUID(), request_id: body.request_id, client_tag: body.client_tag, source: body.source, requested_by: body.requested_by, status: "preparing", error: null,
      counts: client.counts, towns_from_onboarding: client.towns, terms_version: "a1b2c3d4e5f60718",
      searches: { total: client.counts.searches, waiting: client.counts.searches, sent: 0, failed: 0 },
      delivery: { chunks_buffered: 0, active_urls: client.active_urls, sending_paused: false },
      created_at: now(), queued_at: null, scraped_at: null, finished_at: null, cancelled_by: null, checked_at: now(),
    };
    st.runs.set(run.run_id, run);
    st.byRequest.set(run.request_id, run.run_id);
    return run;
  };
  st.server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const ch of req) raw += ch;
    const u = new URL(req.url, "http://stand-in.local");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const rec = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization ?? null, body };
    st.requests.push(rec);
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(JSON.stringify(obj));
    };
    const i = st.plan.findIndex((p) => !p.match || p.match(rec));
    if (i >= 0) {
      const p = st.plan.splice(i, 1)[0];
      if (p.make) {
        const client = st.clients.get(String(body?.client_tag ?? "").toLowerCase());
        if (client && !st.byRequest.has(body.request_id)) makeRun(body, client);
      }
      if (p.destroy) return req.socket.destroy();
      if (p.raw !== undefined) {
        res.writeHead(p.status, p.headers ?? { "content-type": "text/html" });
        return res.end(p.raw);
      }
      return send(p.status, p.body, p.headers ?? {});
    }
    // The key (contract section 3): unset or short answers 503 before anything; else Bearer and one token, compared.
    if (!st.key || st.key.length < 32) return send(503, { code: "not_set_up", message: "MAPS_RUN_KEY is not set up on the scraper app." });
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(String(req.headers.authorization ?? "").trim());
    if (!m || m[1] !== st.key) return send(401, { code: "unauthorized", message: "Unauthorized." }, { "www-authenticate": "Bearer" });
    if (req.method === "POST" && u.pathname === "/api/database/runs") {
      const t = String(body?.client_tag ?? "").trim();
      if (!t || !["aiark_tab", "lead_run"].includes(body?.source) || !body?.requested_by || String(body.requested_by).includes("@") || (!body.dry_run && !body.request_id)) {
        return send(400, { code: "bad_request", message: "A field is missing or invalid." });
      }
      if (!body.dry_run && st.byRequest.has(body.request_id)) {
        const run = st.runs.get(st.byRequest.get(body.request_id));
        return run.client_tag === t ? send(200, run) : send(409, { code: "request_id_reused", message: "That request_id belongs to another client." });
      }
      const client = st.clients.get(t.toLowerCase());
      if (!client) return send(404, { code: "unknown_client", message: "No such client." });
      const open = [...st.runs.values()].find((r) => r.client_tag.toLowerCase() === t.toLowerCase() && ["preparing", "scraping", "delivering"].includes(r.status));
      if (open) return send(409, { code: "run_open", message: "The client has an open run.", run_id: open.run_id });
      if (body.dry_run) {
        return send(200, {
          dry_run: true, client_tag: t, counts: client.counts, towns_from_onboarding: client.towns, terms_version: "a1b2c3d4e5f60718",
          active_urls: client.active_urls, sending_paused: client.sending_paused,
        });
      }
      return send(202, makeRun(body, client));
    }
    if (req.method === "GET" && u.pathname === "/api/database/runs") {
      const t = u.searchParams.get("client_tag");
      if (!t) return send(400, { code: "bad_request", message: "client_tag is required." });
      const limit = Math.max(1, Math.min(20, Number(u.searchParams.get("limit") ?? 5) || 5));
      const runs = [...st.runs.values()].filter((r) => r.client_tag.toLowerCase() === t.toLowerCase()).reverse().slice(0, limit);
      return send(200, { runs });
    }
    const oneRun = /^\/api\/database\/runs\/([^/]+)$/.exec(u.pathname);
    if (req.method === "GET" && oneRun) {
      const run = st.runs.get(decodeURIComponent(oneRun[1]));
      return run ? send(200, { ...run, checked_at: now() }) : send(404, { code: "unknown_run", message: "No such run." });
    }
    const cancel = /^\/api\/database\/runs\/([^/]+)\/cancel$/.exec(u.pathname);
    if (req.method === "POST" && cancel) {
      const run = st.runs.get(decodeURIComponent(cancel[1]));
      if (!run) return send(404, { code: "unknown_run", message: "No such run." });
      if (run.status === "preparing") return send(409, { code: "run_preparing", message: "Still saving its searches." });
      if (run.status === "cancelled") return send(200, run);
      if (run.status === "done" || run.status === "failed") return send(409, { code: "run_closed", message: "The run has ended." });
      Object.assign(run, { status: "cancelled", finished_at: now(), cancelled_by: body?.requested_by ?? null });
      return send(200, run);
    }
    return send(404, { code: "not_found", message: "No such path." });
  });
  return st;
}

const gm = standIn();
await new Promise((resolve) => gm.server.listen(0, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${gm.server.address().port}`;
const clientConfig = (over = {}) => ({ counts: { ...COUNTS }, active_urls: 1, sending_paused: false, towns: true, ...over });
for (const t of TAGS) gm.clients.set(t.toLowerCase(), clientConfig());
const gmRun = (tg) => [...gm.runs.values()].filter((r) => r.client_tag === tg);
const sentTo = (path, method = null) => gm.requests.filter((r) => r.path.startsWith(path) && (!method || r.method === method));

// No network but the stand-in: fetch answers only this machine's stand-in.
const realFetch = globalThis.fetch;
let refused = 0;
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (u.origin === BASE) return realFetch(input, init);
  refused++;
  throw Object.assign(new TypeError("fetch failed: test-maps-pull allows no network"), { cause: { code: "ECONNREFUSED" } });
};

const connect = (over = {}) => {
  process.env.GMAPS_UI_URL = BASE;
  process.env.MAPS_RUN_KEY = KEY;
  Object.assign(process.env, over);
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete process.env[k];
};
const disconnect = () => {
  delete process.env.GMAPS_UI_URL;
  delete process.env.MAPS_RUN_KEY;
};

// ── The routes ──────────────────────────────────────────────────────────────

// The one section's parts are drawn once (M13): next/link as a plain link, React from this checkout.
const require = createRequire(import.meta.url);
ROUTE_STUBS["next/link"] = `import { createElement } from "${pathToFileURL(require.resolve("react")).href}";
export default function Link({ href, children, prefetch, replace, scroll, ...rest }) { void prefetch; void replace; void scroll; return createElement("a", { href: String(href), ...rest }, children); }`;
const LOADER = routeLoader(randomUUID());
const T = LOADER.T;
const answers = [];
const call = async (handler, opts) => {
  const r = await LOADER.call(handler, opts);
  answers.push(r);
  return r;
};
let R;
const state = (t) => call(R.maps.GET, { query: { tag: t } });
const start = (t) => call(R.maps.POST, { body: { tag: t } });
const preview = (t) => call(R.maps.POST, { body: { tag: t, dry_run: true } });
const cancelReq = (requestId) => call(R.cancel.POST, { body: { request_id: requestId } });
const rowsOf = (t) => all(`SELECT * FROM maps_runs WHERE client_tag = $1 ORDER BY created_at`, [t]);
const rowOf = (requestId) => one(`SELECT * FROM maps_runs WHERE request_id = $1`, [requestId]);
/** The row's last answer as if it came `s` seconds ago (and, for a start, made `createdMin` minutes ago). */
async function age(requestId, s, createdMin = null) {
  await pool.query(`UPDATE maps_runs SET last_answer = jsonb_set(coalesce(last_answer, '{}'::jsonb), '{at}', to_jsonb($2::text)) WHERE request_id = $1`, [
    requestId,
    new Date(Date.now() - s * 1000).toISOString(),
  ]);
  if (createdMin !== null) await pool.query(`UPDATE maps_runs SET created_at = now() - make_interval(mins => $2) WHERE request_id = $1`, [requestId, createdMin]);
}

/** The row made `s` seconds ago (its created_at only). */
const createdAgo = (requestId, s) => pool.query(`UPDATE maps_runs SET created_at = now() - make_interval(secs => $2) WHERE request_id = $1`, [requestId, s]);

async function addClient(t, { status = "Active", churnDays = null, card = "ok" } = {}) {
  await pool.query(
    `INSERT INTO client_tags (tag, name, client_type, status, group_no, on_groups_tab, churn_cell_state, churn_date, churn_cell, groups_tab_read_at)
     VALUES ($1, $2, 'Cleaning', $3, 1, true, $4, $5, $6, now())`,
    [t, `Maps pull test ${t.slice(PREFIX.length)}`, status, churnDays === null ? "empty" : "date", churnDays === null ? null : new Date(Date.now() + churnDays * 86_400_000).toISOString().slice(0, 10),
      churnDays === null ? null : "1/1/2027"]
  );
  if (card) await pool.query(`INSERT INTO enrich_scraper_cards (client_tag, state, note) VALUES ($1, $2, 'made up')`, [t, card]);
}

let cardsSettingBefore;
async function cleanup() {
  await pool.query(`DELETE FROM maps_runs WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM enrich_scraper_cards WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM enrich_inbound_urls WHERE starts_with(client_tag, $1)`, [PREFIX]);
  const tables = (await all(`SELECT id FROM enrich_tables WHERE starts_with(client_tag, $1)`, [PREFIX])).map((r) => r.id);
  await pool.query(`DELETE FROM enrich_memory WHERE starts_with(client_tag, $1) OR table_id = ANY($2::uuid[])`, [PREFIX, tables]);
  await pool.query(`DELETE FROM enrich_tables WHERE id = ANY($1::uuid[])`, [tables]);
  await pool.query(`DELETE FROM enrich_counters WHERE table_id = ANY($1::uuid[])`, [tables]).catch(() => {});
  await pool.query(`DELETE FROM client_targeting WHERE starts_with(client_tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM client_tags WHERE starts_with(tag, $1)`, [PREFIX]);
  await pool.query(`DELETE FROM enrich_originals WHERE starts_with(variant, 'mptest')`);
  if (cardsSettingBefore !== undefined) {
    if (cardsSettingBefore === null) await pool.query(`DELETE FROM enrich_settings WHERE key = 'scraper_cards'`);
    else await pool.query(`UPDATE enrich_settings SET value = $1 WHERE key = 'scraper_cards'`, [JSON.stringify(cardsSettingBefore)]);
  }
}

async function main() {
  R = { maps: await LOADER.route("pull/maps"), cancel: await LOADER.route("pull/maps/cancel"), intake: await LOADER.route("enrich/intake/[token]") };
  const maps = await LOADER.srcModule("lib/pull/maps.ts");
  const gmaps = await LOADER.srcModule("lib/enrich/gmaps.ts");
  T.role = "manager";
  for (const t of TAGS) {
    if (t === B) await addClient(t, { card: null });
    else if (t === C) await addClient(t, { status: "Churned" });
    else if (t === D) await addClient(t, { churnDays: 5 });
    else await addClient(t);
  }
  await pool.query(
    `INSERT INTO enrich_settings (key, value) VALUES ('scraper_cards', '{"enabled": false, "mode": "dry_run", "every_minutes": 15, "tags": [], "hold_tags": []}'::jsonb)
     ON CONFLICT (key) DO NOTHING`
  );
  await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{hold_tags}', coalesce(value -> 'hold_tags', '[]'::jsonb) || $1::jsonb) WHERE key = 'scraper_cards'`, [
    JSON.stringify([H]),
  ]);

  section("M1. Not connected: nothing is asked of the scraper app, and the words name the variables, never their values");
  disconnect();
  const s0 = (await state(A)).body;
  check("neither set: Not connected yet, naming GMAPS_UI_URL and MAPS_RUN_KEY",
    s0.ready === true && s0.connected === false && s0.state === "not_connected" && s0.label === "Not connected yet" &&
      s0.why === "Not connected yet: GMAPS_UI_URL and MAPS_RUN_KEY are not set on this web service, so nothing is asked of the scraper app." && s0.pollSeconds === 60,
    JSON.stringify(s0));
  const variants = {
    noKey: { GMAPS_UI_URL: BASE, MAPS_RUN_KEY: undefined },
    noUrl: { GMAPS_UI_URL: undefined, MAPS_RUN_KEY: KEY },
    shortKey: { GMAPS_UI_URL: BASE, MAPS_RUN_KEY: "made-up-but-short" },
    spacedKey: { GMAPS_UI_URL: BASE, MAPS_RUN_KEY: `${KEY.slice(0, 20)} ${KEY.slice(20)}` },
    httpElsewhere: { GMAPS_UI_URL: "http://scraper.mptest.example", MAPS_RUN_KEY: KEY },
    withPath: { GMAPS_UI_URL: `${BASE}/api`, MAPS_RUN_KEY: KEY },
    notUrl: { GMAPS_UI_URL: "scraper app", MAPS_RUN_KEY: KEY },
  };
  const why = {};
  for (const [k, env] of Object.entries(variants)) why[k] = maps.mapsConnection(env);
  check("each half-set or wrong value is not connected, saying which variable and never a value",
    !why.noKey.ok && /^Not connected yet: MAPS_RUN_KEY is not set/.test(why.noKey.why) && !why.noUrl.ok && /^Not connected yet: GMAPS_UI_URL is not set/.test(why.noUrl.why) &&
      !why.shortKey.ok && /MAPS_RUN_KEY on this web service must be at least 32 characters/.test(why.shortKey.why) && !why.spacedKey.ok &&
      !why.httpElsewhere.ok && /GMAPS_UI_URL on this web service must be the scraper app's https address alone/.test(why.httpElsewhere.why) && !why.withPath.ok && !why.notUrl.ok &&
      Object.values(why).every((w) => !w.why.includes(KEY.slice(0, 12)) && !w.why.includes("127.0.0.1") && !w.why.includes("mptest.example")) &&
      maps.mapsConnection({ GMAPS_UI_URL: "https://scraper.mptest.example/", MAPS_RUN_KEY: KEY }).ok === true && maps.mapsConnection({ GMAPS_UI_URL: BASE, MAPS_RUN_KEY: ` ${KEY} ` }).ok === true,
    JSON.stringify(Object.fromEntries(Object.entries(why).map(([k, v]) => [k, v.ok ? "ok" : v.why]))));
  const nc = [await start(A), await preview(A)];
  const ncRow = await one(
    `INSERT INTO maps_runs (client_tag, run_id, status, source, requested_by) VALUES ($1, 'mptest-scraping-run', 'scraping', 'aiark_tab', $2) RETURNING request_id::text AS id`,
    [A, T.userId]
  );
  const ncCancel = await cancelReq(ncRow.id);
  await pool.query(`DELETE FROM maps_runs WHERE request_id = $1`, [ncRow.id]);
  check("the start, the preview and a cancel each answer 409 not_connected, and the scraper app heard nothing",
    nc.every((r) => r.status === 409 && r.body.code === "not_connected") && ncCancel.status === 409 && ncCancel.body.code === "not_connected" &&
      gm.requests.length === 0 && (await rowsOf(A)).length === 0, JSON.stringify([...nc, ncCancel].map((r) => r.body)));
  connect();

  section("M2. This database's checks before a start (contract section 12): each refusal in words, nothing asked of the scraper app");
  const blockedOf = async (t) => {
    const before = gm.requests.length;
    const s = (await state(t)).body;
    const st = await start(t);
    return { s, st, asked: gm.requests.length - before };
  };
  const notClient = await blockedOf(tag("NOPE"));
  const churned = await blockedOf(C);
  const churning = await blockedOf(D);
  const held = await blockedOf(H);
  check("not a client, churned, its churn date within 15 days, held by the scraper cards job: blocked, each saying why, nothing asked",
    notClient.s.state === "blocked" && notClient.st.body.code === "not_client" && churned.st.body.code === "churned" &&
      churned.st.body.error === `${C} has churned (its status is Churned): a Maps pull would pay for searches for a client that takes no leads.` &&
      churning.st.body.code === "churning" && /^MPTEST_D's churn date \d{4}-\d\d-\d\d is past or within 15 days: a Maps pull would pay/.test(churning.st.body.error) &&
      held.st.body.code === "held" && held.st.body.error.startsWith(`${H} is on the scraper cards job's Held clients`) &&
      [notClient, churned, churning, held].every((x) => x.st.status === 409 && x.asked === 0 && x.s.why === x.st.body.error),
    JSON.stringify([notClient, churned, churning, held].map((x) => [x.st.status, x.st.body.code, x.st.body.error, x.asked])));
  const cardCodes = {};
  const cardBefore = gm.requests.length;
  cardCodes.none = (await start(B)).body.code;
  for (const st of ["would_change", "applying", "held", "no_card", "no_url", "skipped", "error"]) {
    await pool.query(`INSERT INTO enrich_scraper_cards (client_tag, state, note, last_error) VALUES ($1, $2, 'made up', $3)
                      ON CONFLICT (client_tag) DO UPDATE SET state = EXCLUDED.state, last_error = EXCLUDED.last_error`, [B, st, st === "error" ? "made-up failure" : null]);
    cardCodes[st] = (await start(B)).body;
  }
  check("its scraper card never checked, or in any state but ok and changed: refused with the card's words, nothing asked",
    cardCodes.none === "card_unchecked" && ["would_change", "applying", "held", "no_card", "no_url", "skipped", "error"].every((s) => cardCodes[s].code === `card_${s}`) &&
      cardCodes.would_change.error === `${B}'s scraper card is not set to this database yet (the scraper cards job's dry run would change it), so its places would go elsewhere.` &&
      cardCodes.error.error === `${B}'s scraper card's last change did not go through (made-up failure), so where its places would go is not known.` && gm.requests.length === cardBefore,
    JSON.stringify(cardCodes));
  await pool.query(`UPDATE enrich_scraper_cards SET state = 'changed' WHERE client_tag = $1`, [B]);
  const bOk = (await state(B)).body;
  const aOk = (await state(A)).body;
  check("a card ok or changed passes; a client off the company pulls' list is a note, not a refusal (its places are kept, held)",
    bOk.state === "ready" && aOk.state === "ready" && same(aOk.blockers, []) && aOk.label === "Maps pull" && aOk.why === null &&
      aOk.notes.includes(`${A} is not on the company pulls' client list: its places are kept, held, until it is.`), JSON.stringify([bOk.state, aOk]));

  section("M3. The preview (dry run): what the confirm shows, nothing made");
  const before3 = gm.requests.length;
  const pv = await preview(A);
  const dry = gm.requests.slice(before3);
  check("200: the dry run's counts, its towns from onboarding, one active URL, no run yet (the scraper app's list), a start may follow",
    pv.status === 200 && same(pv.body.preview.counts, COUNTS) && pv.body.preview.townsFromOnboarding === true && pv.body.preview.activeUrls === 1 &&
      pv.body.preview.sendingPaused === false && pv.body.newest === null && pv.body.canStart === true && pv.body.why === null, JSON.stringify(pv.body));
  check("what was asked: a dry run with the key, a fresh request_id, the source, who asked; then the client's newest run from the list; nothing written",
    dry.length === 2 && dry[0].method === "POST" && dry[0].path === "/api/database/runs" && dry[0].auth === `Bearer ${KEY}` && dry[0].body.dry_run === true &&
      dry[0].body.client_tag === A && /^[0-9a-f-]{36}$/.test(dry[0].body.request_id) && dry[0].body.source === "aiark_tab" && dry[0].body.requested_by === T.userId &&
      dry[1].method === "GET" && dry[1].path === "/api/database/runs" && same(dry[1].query, { client_tag: A, limit: "1" }) && dry[1].auth === `Bearer ${KEY}` &&
      (await rowsOf(A)).length === 0 && gm.runs.size === 0, JSON.stringify(dry.map((r) => [r.method, r.path, r.query, r.body])));
  gm.clients.set(A.toLowerCase(), clientConfig({ active_urls: 0 }));
  const pv0 = (await preview(A)).body;
  const st0 = await start(A);
  gm.clients.set(A.toLowerCase(), clientConfig({ active_urls: 2 }));
  const st2 = await start(A);
  gm.clients.set(A.toLowerCase(), clientConfig({ sending_paused: true }));
  const pvp = (await preview(A)).body;
  gm.clients.set(A.toLowerCase(), clientConfig());
  check("not exactly one active URL on the card: the preview says no start, and a start is refused before it is sent, nothing written",
    pv0.canStart === false && pv0.why === `${A}'s scraper card has no active URL, so its places would wait in the scraper app.` &&
      st0.status === 409 && st0.body.code === "active_urls" && st0.body.error === `${A}'s scraper card has no active URL, so its places would wait in the scraper app; nothing was started.` &&
      st2.body.code === "active_urls" && st2.body.error === `${A}'s scraper card has 2 active URLs, so its places would be shared with another address; nothing was started.` &&
      pvp.canStart === false && /sending is paused in the scraper app/.test(pvp.why) && (await rowsOf(A)).length === 0 && gm.runs.size === 0,
    JSON.stringify([pv0, st0.body, st2.body, pvp]));

  section("M4. The start: the row written first, the request, 201 with the run, the audit line; a second click follows it");
  T.audits.length = 0;
  const before4 = gm.requests.length;
  const s1 = await start(A);
  const sent4 = gm.requests.slice(before4);
  const [row1] = await rowsOf(A);
  const r1 = s1.body.run;
  check("201: the scraper app made the run (202); the row holds its run_id, status preparing, its counts, who asked, the source",
    s1.status === 201 && s1.body.created === true && r1.status === "preparing" && r1.statusLabel === "Preparing" && r1.open === true && r1.runId === gmRun(A)[0]?.run_id &&
      row1.run_id === r1.runId && row1.status === "preparing" && same(row1.counts, COUNTS) && row1.requested_by === T.userId && row1.source === "aiark_tab" &&
      r1.requestId === row1.request_id && same(r1.counts, COUNTS) && r1.canCancel === false && r1.cancelNote === "It can be cancelled once it is scraping, in a few minutes.",
    JSON.stringify({ body: s1.body, row: row1 }));
  check("what was asked: a dry run first, then the start with the row's own request_id (written before it was sent), the key, the source, who asked, dry_run false",
    sent4.length === 2 && sent4[0].body.dry_run === true && sent4[1].body.dry_run === false && sent4[1].body.request_id === row1.request_id && sent4[1].auth === `Bearer ${KEY}` &&
      sent4[1].body.client_tag === A && sent4[1].body.source === "aiark_tab" && sent4[1].body.requested_by === T.userId && sent4[0].body.request_id !== row1.request_id,
    JSON.stringify(sent4.map((r) => r.body)));
  check("the audit line names the request, the run and its searches",
    T.audits.length === 1 && T.audits[0].action === "maps_pull" && T.audits[0].performedBy === T.userId &&
      T.audits[0].details === `${A}: Maps pull started by the scraper app (request ${row1.request_id}, run ${r1.runId}, preparing, 50 searches)`, JSON.stringify(T.audits));
  const before4b = gm.requests.length;
  const again = await start(A);
  const sent4b = gm.requests.slice(before4b);
  check("a second click: 409 run_open with the run, nothing new asked (one read of the run at most), one row, one run",
    again.status === 409 && again.body.code === "run_open" && again.body.run.requestId === row1.request_id && again.body.error === `${A} already has a Maps pull preparing, so no new one was started: one at a time.` &&
      sent4b.every((r) => r.method === "GET") && sent4b.length <= 1 && (await rowsOf(A)).length === 1 && gmRun(A).length === 1, JSON.stringify({ body: again.body, sent: sent4b }));
  const sOpen = (await state(A)).body;
  check("the button while it is open: Maps pull: preparing, its words, the run as open, the newest that ended none yet",
    sOpen.state === "open" && sOpen.label === "Maps pull: preparing" && sOpen.open?.requestId === row1.request_id && sOpen.last === null && sOpen.runs.length === 1 &&
      sOpen.why.startsWith("The scraper app is saving the searches") && sOpen.why.includes("50 searches: 10 keywords in 5 towns."), JSON.stringify(sOpen));

  section("M5. The poll: at most one read every 30 s; every status of the run; never back; a read that does not get through");
  const reads = () => gm.requests.filter((r) => r.method === "GET" && r.path === `/api/database/runs/${r1.runId}`).length;
  const n0 = reads();
  await state(A);
  await state(A);
  const n1 = reads();
  await age(row1.request_id, 31);
  await state(A);
  check("two polls within 30 s of the last answer read nothing; 31 s on, one read", n1 === n0 && reads() === n0 + 1, JSON.stringify({ n0, n1, n2: reads() }));
  const run = gm.runs.get(r1.runId);
  Object.assign(run, { status: "scraping", queued_at: new Date().toISOString(), searches: { total: 50, waiting: 20, sent: 28, failed: 2 } });
  await age(row1.request_id, 31);
  const sScr = (await state(A)).body;
  check("scraping: the status, the searches sent, failed and waiting; Cancel offered",
    sScr.open.status === "scraping" && sScr.label === "Maps pull: scraping" && same(sScr.open.searches, { total: 50, waiting: 20, sent: 28, failed: 2 }) &&
      sScr.open.words.includes("28 of 50 searches sent, 2 failed, 20 waiting.") && sScr.open.canCancel === true && (await rowOf(row1.request_id)).status === "scraping",
    JSON.stringify(sScr.open));
  Object.assign(run, { status: "preparing" });
  await age(row1.request_id, 31);
  const sBack = (await state(A)).body;
  check("a read saying preparing after scraping (a slow answer): the status never moves back", sBack.open.status === "scraping" && (await rowOf(row1.request_id)).status === "scraping",
    sBack.open.status);
  Object.assign(run, { status: "delivering", scraped_at: new Date().toISOString(), searches: { total: 50, waiting: 0, sent: 48, failed: 2 }, delivery: { chunks_buffered: 9, active_urls: 0, sending_paused: true } });
  await age(row1.request_id, 31);
  const sDel = (await state(A)).body;
  check("delivering, with the sending paused and no active URL: each said, the run still open",
    sDel.open.status === "delivering" && sDel.open.words.includes(`${A}'s sending is paused in the scraper app: its places wait there until it is resumed.`) &&
      sDel.open.words.includes(`${A}'s scraper card has 0 active URLs: its places wait in the scraper app.`) && same(sDel.open.delivery, { chunks_buffered: 9, active_urls: 0, sending_paused: true }),
    sDel.open.words);
  gm.plan.push({ match: (q) => q.method === "GET" && q.path === `/api/database/runs/${r1.runId}`, status: 502, raw: "<html>Bad gateway</html>" });
  await age(row1.request_id, 31);
  const sLost = (await state(A)).body;
  check("a read that does not get through (a deploy's page): the numbers from the read before kept, and said",
    sLost.open.status === "delivering" && same(sLost.open.searches, { total: 50, waiting: 0, sent: 48, failed: 2 }) &&
      sLost.open.words.includes("The last read of the scraper app did not get through (not_live): these numbers are from the read before."), sLost.open.words);
  Object.assign(run, { status: "done", finished_at: new Date().toISOString(), delivery: { chunks_buffered: 0, active_urls: 1, sending_paused: false } });
  await age(row1.request_id, 31);
  const sDone = (await state(A)).body;
  check("done: closed, the button ready again with the run as the newest that ended, no Cancel",
    sDone.state === "ready" && sDone.open === null && sDone.last?.requestId === row1.request_id && sDone.last.status === "done" && sDone.last.canCancel === false &&
      sDone.last.words.startsWith(MAPS_WORDS.done), JSON.stringify(sDone.last));
  const nDone = reads();
  await age(row1.request_id, 120);
  await state(A);
  check("a run that has ended is read no more", reads() === nDone);
  // Each failed code, read into a run of its own.
  const failedWords = {};
  for (const code of ["save_failed", "interrupted", "searches_failed", "client_removed"]) {
    const s = await start(A);
    const r = gm.runs.get(s.body.run.runId);
    Object.assign(r, { status: "failed", error: { code, message: `made up: ${code}, key ${KEY} at https://scraper.mptest.example/x` }, finished_at: new Date().toISOString() });
    await age(s.body.run.requestId, 31);
    const v = (await state(A)).body.last;
    failedWords[code] = [v.status, v.error?.code, v.words];
  }
  check("failed, each with its code in words: saving failed, interrupted, every search refused, the client removed",
    Object.values(failedWords).every((x) => x[0] === "failed") && failedWords.save_failed[2].startsWith("Saving the searches failed in the scraper app.") &&
      failedWords.interrupted[2].startsWith("The scraper app restarted while the run was preparing.") && failedWords.searches_failed[1] === "searches_failed" &&
      failedWords.client_removed[2].startsWith("The client was removed from the scraper app while the run was open."), JSON.stringify(failedWords));
  const keptError = (await rowsOf(A)).filter((x) => x.status === "failed").map((x) => x.last_answer?.run?.error?.message);
  check("a failed run's own message (one that carried the key and an address) kept with neither",
    keptError.length === 4 && keptError.every((m) => /^made up: [a-z_]+, key \[key\] at \[address\]$/.test(m)), JSON.stringify(keptError));

  section("M6. Cancel");
  T.audits.length = 0;
  const c1 = await start(A);
  const rid = c1.body.run.requestId;
  const cPrep = await cancelReq(rid);
  check("preparing: 409 run_preparing, cancel again once it is scraping; nothing changed",
    cPrep.status === 409 && cPrep.body.code === "run_preparing" && cPrep.body.error === "The run is still preparing (saving its searches), so it can't be cancelled yet. Cancel again once it is scraping, in a few minutes." &&
      (await rowOf(rid)).status === "preparing" && gm.runs.get(c1.body.run.runId).status === "preparing", JSON.stringify(cPrep.body));
  gm.runs.get(c1.body.run.runId).status = "scraping";
  const cOk = await cancelReq(rid);
  const sentCancel = gm.requests.filter((r) => r.path === `/api/database/runs/${c1.body.run.runId}/cancel`).at(-1);
  check("scraping: 200 cancelled, who cancelled sent as the scraper app's cancelled_by, the row cancelled, the audit line",
    cOk.status === 200 && cOk.body.cancelled === true && cOk.body.run.status === "cancelled" && (await rowOf(rid)).status === "cancelled" &&
      sentCancel?.body?.requested_by === T.userId && sentCancel.auth === `Bearer ${KEY}` && T.audits.at(-1)?.details === `${A}: Maps pull ${c1.body.run.runId} cancelled (request ${rid})` &&
      T.audits.at(-1).action === "maps_pull_cancel", JSON.stringify(cOk.body));
  const cAgain = await cancelReq(rid);
  check("cancelled again: 200 with the run, nothing asked", cAgain.status === 200 && cAgain.body.run.status === "cancelled", JSON.stringify(cAgain.body));
  const cDone = await cancelReq(row1.request_id);
  check("done: 409 run_closed, nothing asked", cDone.status === 409 && cDone.body.code === "run_closed" && cDone.body.error === "The run has already ended, so there is nothing to cancel.");
  const c2 = await start(A);
  const run2 = gm.runs.get(c2.body.run.runId);
  run2.status = "done";
  const cStale = await cancelReq(c2.body.run.requestId);
  check("the row says preparing but the scraper app has it done: 409 run_closed, the run read again and recorded done",
    cStale.status === 409 && cStale.body.code === "run_closed" && cStale.body.run.status === "done" && (await rowOf(c2.body.run.requestId)).status === "done", JSON.stringify(cStale.body));
  const fakeStarting = await one(`INSERT INTO maps_runs (client_tag, status, source, requested_by) VALUES ($1, 'starting', 'aiark_tab', $2) RETURNING request_id::text AS id`, [E, T.userId]);
  const fakeRefused = await one(`INSERT INTO maps_runs (client_tag, status, source, requested_by) VALUES ($1, 'refused', 'aiark_tab', $2) RETURNING request_id::text AS id`, [E, T.userId]);
  const cStarting = await cancelReq(fakeStarting.id);
  const cRefused = await cancelReq(fakeRefused.id);
  const cNone = await cancelReq(randomUUID());
  const cBad = await cancelReq("not-a-uuid");
  await pool.query(`DELETE FROM maps_runs WHERE request_id = ANY($1::uuid[])`, [[fakeStarting.id, fakeRefused.id]]);
  check("still starting: 409 (nothing to cancel yet); refused: 409 (nothing was made); unknown: 404; not a request id: 400",
    cStarting.status === 409 && cStarting.body.code === "starting" && cRefused.status === 409 && cRefused.body.code === "run_closed" && cNone.status === 404 && cBad.status === 400,
    JSON.stringify([cStarting.body, cRefused.body, cNone.body, cBad.body]));

  section("M7. Every refusal the scraper app can answer to a start: the row refused with its code, its words, nothing made; to a dry run: nothing written");
  const refusals = [
    [400, { code: "bad_request", message: "A field is missing." }, 409],
    [401, { code: "unauthorized", message: "Unauthorized." }, 409],
    [404, { code: "unknown_client", message: "No such client." }, 404],
    [409, { code: "too_many_runs", message: "Too many.", running: 3, max: 3 }, 409],
    [409, { code: "sending_paused", message: "Paused." }, 409],
    [409, { code: "sync_running", message: "Syncing." }, 409],
    [409, { code: "client_busy", message: "Busy.", searches_waiting: 1234 }, 409],
    [409, { code: "request_id_reused", message: "Another client's." }, 409],
    [409, { code: "exclusions_not_ready", message: "Can't read the list." }, 409],
    [422, { code: "nothing_to_scrape", message: "Nothing left.", counts: { ...COUNTS, keywords: 0, searches: 0 } }, 422],
    [422, { code: "too_many_searches", message: "Too many.", counts: { ...COUNTS, searches: 300000 } }, 422],
  ];
  const got7 = [];
  T.audits.length = 0;
  for (const [status, body, ours] of refusals) {
    gm.plan.push({ match: (q) => q.method === "POST" && q.path === "/api/database/runs" && q.body?.dry_run === false, status, body });
    const r = await start(E);
    const row = (await rowsOf(E)).at(-1);
    got7.push({ code: body.code, status: r.status, ours, row: row?.status, rowCode: row?.last_answer?.code, error: r.body.error, requestId: row?.request_id });
  }
  check("each: our status (404, 409 or 422), the scraper app's code, a refused row with it, nothing made in the scraper app",
    got7.every((x) => x.status === x.ours && x.row === "refused" && x.rowCode === x.code) && gmRun(E).length === 0 && (await rowsOf(E)).length === refusals.length &&
      T.audits.length === refusals.length && T.audits.every((a, i) => a.details.endsWith(`: ${refusals[i][1].code}`)), JSON.stringify(got7.map((x) => [x.code, x.status, x.row, x.rowCode])));
  const w7 = Object.fromEntries(got7.map((x) => [x.code, x.error]));
  check("... in plain words, each with what to do and its own numbers",
    w7.unauthorized === "The scraper app refused the key, so nothing was made: MAPS_RUN_KEY must be the same on the scraper app and on this web service." &&
      w7.unknown_client.startsWith(`The scraper app has no client ${E} yet, so nothing was made.`) && w7.too_many_runs.includes("(3 of at most 3)") &&
      w7.client_busy.includes("(1,234 waiting)") && w7.nothing_to_scrape.includes("(0 keywords, 5 towns)") && w7.too_many_searches.includes("300,000 searches") &&
      w7.exclusions_not_ready.startsWith(`The scraper app can't read ${E}'s exclusion list from this database yet`) && w7.sending_paused === `${E}'s sending is paused in the scraper app, so nothing was made. Ask whoever paused it.`,
    JSON.stringify(w7));
  const before7 = (await rowsOf(E)).length;
  gm.plan.push({ match: (q) => q.body?.dry_run === true, status: 409, body: { code: "exclusions_not_ready", message: "Not yet." } });
  const dryRef = await start(E);
  check("refused at the dry run: the same words, nothing written here, nothing made there",
    dryRef.status === 409 && dryRef.body.code === "exclusions_not_ready" && (await rowsOf(E)).length === before7 && gmRun(E).length === 0, JSON.stringify(dryRef.body));
  const after7 = await start(E);
  check("a refused row is not open: the next click makes a new request and a run", after7.status === 201 && after7.body.run.requestId !== got7.at(-1).requestId && gmRun(E).length === 1,
    JSON.stringify(after7.body));

  section("M8. No answer: the row stays starting, the same request is sent again, never a second run");
  const noAnswer = [
    ["internal", { status: 500, body: { code: "internal", message: "Something failed." } }],
    ["not_set_up", { status: 503, body: { code: "not_set_up", message: "Not set up." } }],
    ["not_live", { status: 302, raw: "", headers: { location: "/login" } }],
    ["not_live", { status: 502, raw: "<html>Bad gateway</html>" }],
    ["not_live", { status: 200, raw: "<html>Loading</html>" }],
    ["not_a_run", { status: 202, body: { accepted: true } }],
    ["network", { destroy: true }],
    ["request_in_progress", { status: 409, body: { code: "request_in_progress", message: "Still taking it." } }],
  ];
  const got8 = [];
  for (const [code, answer] of noAnswer) {
    gm.plan.push({ match: (q) => q.method === "POST" && q.body?.dry_run === false, ...answer });
    const r = await start(F);
    const row = (await rowsOf(F)).at(-1);
    const startsBefore = sentTo("/api/database/runs", "POST").filter((q) => q.body?.request_id === row.request_id).length;
    // The next poll, 31 s on: the same request again; the scraper app now makes the run.
    await age(row.request_id, 31);
    const polled = (await state(F)).body;
    const resent = sentTo("/api/database/runs", "POST").filter((q) => q.body?.request_id === row.request_id && q.body?.dry_run === false);
    got8.push({
      code, status: r.status, retrying: r.body.retrying, rowWas: r.body.run?.status, words: r.body.error, startsBefore, resent: resent.length,
      after: (await rowOf(row.request_id)).status, runs: gmRun(F).filter((x) => x.request_id === row.request_id).length, open: polled.open?.status,
    });
    // Ended, so the next one can start.
    const made = gmRun(F).find((x) => x.request_id === row.request_id);
    if (made) {
      made.status = "done";
      await age(row.request_id, 31);
      await state(F);
    }
  }
  check("each: 202 retrying with the code in words, the row starting; the poll sends the same request_id again and the run is then followed, one run only",
    got8.every((x) => x.status === 202 && x.retrying === true && x.rowWas === "starting" && x.startsBefore === 1 && x.resent === 2 && x.after === "preparing" && x.runs === 1 && x.open === "preparing"),
    JSON.stringify(got8));
  check("... in words: a 503 says the scraper app is not set up, a redirect or a deploy's page that it is not answering, a dropped connection that it could not be reached",
    got8[1].words.startsWith("The scraper app is not set up for Maps pulls yet") && got8[2].words.startsWith("The scraper app is not answering right now") &&
      got8[6].words.startsWith("The scraper app could not be reached.") && got8[7].words.startsWith("The scraper app is still taking this start."), JSON.stringify(got8.map((x) => x.words)));
  // Each start of a request, each dry run, each read of a client's list (20 runs: a settle), as the stand-in heard them.
  const sentOf = (rid) => sentTo("/api/database/runs", "POST").filter((q) => q.body?.request_id === rid && q.body?.dry_run === false).length;
  const dryRuns = () => sentTo("/api/database/runs", "POST").filter((q) => q.body?.dry_run === true).length;
  const allStarts = () => sentTo("/api/database/runs", "POST").filter((q) => q.body?.dry_run === false).length;
  const listReads = (t) => sentTo("/api/database/runs", "GET").filter((q) => q.query.client_tag === t && q.query.limit === "20").length;
  const endRun = async (rid, t = F) => {
    const r = gmRun(t).find((x) => x.request_id === rid);
    if (r) r.status = "done";
    await age(rid, 31);
    await state(t);
  };
  const pageM = await LOADER.srcModule("lib/pull/page.ts");

  // The start made in the scraper app, its answer lost: a click inside the 15 minutes sends nothing (a new click is a
  // new request, and this one is the poll's to send again); the poll's send gets that run (200), never a second.
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.dry_run === false, make: true, destroy: true });
  const lost = await start(F);
  const lostRow = (await rowsOf(F)).at(-1);
  const madeLost = gmRun(F).filter((x) => x.request_id === lostRow.request_id);
  const rowsF = (await rowsOf(F)).length;
  const [l0, d0] = [sentOf(lostRow.request_id), dryRuns()];
  const sYoung = (await state(F)).body;
  const clickAgain = await start(F);
  check("the run made, its answer lost: 202 retrying; a click inside the 15 minutes sends nothing (409 run_open: the poll sends the same request), no dry run, no new row",
    lost.status === 202 && madeLost.length === 1 && sYoung.open?.status === "starting" && clickAgain.status === 409 && clickAgain.body.code === "run_open" &&
      clickAgain.body.error === `${F}'s Maps pull is still waiting for the scraper app's answer, so nothing new was sent: the same request is sent again by itself for 15 minutes after the click (it can never start a second run).` &&
      sentOf(lostRow.request_id) === l0 && dryRuns() === d0 && (await rowsOf(F)).length === rowsF, JSON.stringify(clickAgain.body));
  await age(lostRow.request_id, 31);
  const sFound = (await state(F)).body;
  check("... the poll sends the same request again and gets that run (200, not made again): followed on its row",
    sentOf(lostRow.request_id) === l0 + 1 && (await rowOf(lostRow.request_id)).status === "preparing" && (await rowOf(lostRow.request_id)).run_id === madeLost[0].run_id &&
      gmRun(F).filter((x) => x.request_id === lostRow.request_id).length === 1 && sFound.open?.requestId === lostRow.request_id, JSON.stringify(sFound.open));
  await endRun(lostRow.request_id);

  // A start with no answer yet is never sent again while its first send may still be waiting for its own (a minute).
  const fresh = await one(`INSERT INTO maps_runs (client_tag, status, source, requested_by) VALUES ($1, 'starting', 'aiark_tab', $2) RETURNING request_id::text AS id`, [F, T.userId]);
  await state(F);
  const f0 = sentOf(fresh.id);
  await createdAgo(fresh.id, 61);
  await state(F);
  check("a start with no answer yet: not sent again while its first send may still wait for its answer (60 s); then the poll sends the same request",
    f0 === 0 && sentOf(fresh.id) === 1 && (await rowOf(fresh.id)).status === "preparing", JSON.stringify({ f0, f1: sentOf(fresh.id) }));
  await endRun(fresh.id);

  // 15 minutes on with no answer: never sent again. In the last send's own minute nothing is read; after it, the scraper
  // app's list of the client's runs settles the start.
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.dry_run === false, status: 500, body: { code: "internal", message: "Failed." } });
  await start(I);
  const late = (await rowsOf(I)).at(-1);
  const k0 = sentOf(late.request_id);
  const g0 = listReads(I);
  await createdAgo(late.request_id, 15.5 * 60);
  await age(late.request_id, 31);
  const sGap = (await state(I)).body;
  check("15 minutes on, in its last send's minute: the poll neither sends it again nor reads the list, and says so; the button stays off",
    k0 === 1 && sentOf(late.request_id) === 1 && listReads(I) === g0 && sGap.open?.status === "starting" &&
      sGap.open.words.startsWith("No answer came back within 15 minutes, so this start is not sent again") && pageM.mapsButtonView(sGap).disabled === true,
    JSON.stringify({ sent: sentOf(late.request_id), reads: listReads(I) - g0, words: sGap.open?.words }));
  await createdAgo(late.request_id, 17 * 60);
  await age(late.request_id, 31);
  const listDown = { match: (q) => q.method === "GET" && q.path === "/api/database/runs" && q.query.limit === "20", status: 502, raw: "<html>Bad gateway</html>" };
  gm.plan.push({ ...listDown });
  const sUnread = (await state(I)).body;
  check("16 minutes on, the scraper app's list unreadable (a deploy's page): still starting, never sent again, its words saying the list is read again at the next poll",
    sentOf(late.request_id) === 1 && listReads(I) === g0 + 1 && sUnread.open?.status === "starting" && (await rowOf(late.request_id)).last_answer?.call === "list" &&
      sUnread.open.words.startsWith(`No answer came back within 15 minutes, so this start is never sent again. Whether it made a run is read from the scraper app's list of ${I}'s runs, which could not be read yet (not_live): at the next poll, every 30 seconds while this panel is open.`) &&
      pageM.mapsButtonView(sUnread).disabled === true && pageM.mapsPollMs(sUnread) === 30000, JSON.stringify(sUnread.open));
  gm.plan.push({ ...listDown });
  const [dryU, startsU, rowsU] = [dryRuns(), allStarts(), (await rowsOf(I)).length];
  const clickUnread = await start(I);
  check("... a click then starts nothing: the list read again (still down), 503, no dry run, no start, no new row (a new request now might be a second run)",
    clickUnread.status === 503 && clickUnread.body.code === "not_live" && clickUnread.body.error.includes("could not be read to see whether it made one") &&
      listReads(I) === g0 + 2 && dryRuns() === dryU && allStarts() === startsU && (await rowsOf(I)).length === rowsU, JSON.stringify(clickUnread.body));
  await age(late.request_id, 31);
  const sSettled = (await state(I)).body;
  const lateRow = await rowOf(late.request_id);
  check("the list read: no run there has its request_id, so nothing was made: the row closed as refused (not_made) with what it last heard, never sent again; the button free",
    lateRow.status === "refused" && lateRow.last_answer?.code === "not_made" && lateRow.last_answer?.heard?.code === "not_live" && sentOf(late.request_id) === 1 &&
      sSettled.state === "ready" && sSettled.open === null && sSettled.last?.requestId === late.request_id && sSettled.last.status === "refused" &&
      sSettled.last.words.startsWith("No run was made: the scraper app did not answer this start within 15 minutes"), JSON.stringify({ row: lateRow, last: sSettled.last }));
  const [dryL, startsL] = [dryRuns(), allStarts()];
  const clickLate = await start(I);
  check("a click then: a new request (the checks and the dry run first, then a new request_id, never the old one): 201 with a new run",
    clickLate.status === 201 && clickLate.body.run.requestId !== late.request_id && dryRuns() === dryL + 1 && allStarts() === startsL + 1 && sentOf(late.request_id) === 1 &&
      gmRun(I).some((x) => x.request_id === clickLate.body.run.requestId), JSON.stringify(clickLate.body));
  await endRun(clickLate.body.run.requestId, I);

  // Made, its answer lost, and nobody polled for its 15 minutes: the list has its run, which is followed on its own row.
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.dry_run === false, make: true, destroy: true });
  await start(I);
  const lost2 = (await rowsOf(I)).at(-1);
  await createdAgo(lost2.request_id, 20 * 60);
  await age(lost2.request_id, 31);
  const s2 = sentOf(lost2.request_id);
  const sListed = (await state(I)).body;
  const lost2Run = gmRun(I).find((x) => x.request_id === lost2.request_id);
  check("made with its answer lost, settled after its 15 minutes from the scraper app's list: that run followed on the row (preparing), never sent again",
    (await rowOf(lost2.request_id)).status === "preparing" && (await rowOf(lost2.request_id)).run_id === lost2Run?.run_id && sentOf(lost2.request_id) === s2 &&
      sListed.open?.requestId === lost2.request_id, JSON.stringify(sListed.open));
  await endRun(lost2.request_id, I);

  // The review's case: the scraper app down at the click (nothing made), the tab closed, nobody polled; three days on
  // the client is held by the scraper cards job. A click settles the old start (nothing made), then this database's
  // checks refuse: nothing is started, no dry run, the old request never sent again.
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.dry_run === false, status: 503, body: { code: "not_set_up", message: "Not set up." } });
  await start(I);
  const old = (await rowsOf(I)).at(-1);
  await createdAgo(old.request_id, 3 * 86_400);
  await age(old.request_id, 3 * 86_400);
  await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{hold_tags}', (value -> 'hold_tags') || $1::jsonb) WHERE key = 'scraper_cards'`, [JSON.stringify([I])]);
  const [dryO, startsO] = [dryRuns(), allStarts()];
  const clickOld = await start(I);
  const oldRow = await rowOf(old.request_id);
  check("three days on, the client now held: a click settles the old start from the list (nothing made: closed), then the checks refuse it (held); nothing sent, no dry run",
    clickOld.status === 409 && clickOld.body.code === "held" && oldRow.status === "refused" && oldRow.last_answer?.code === "not_made" && sentOf(old.request_id) === 1 &&
      dryRuns() === dryO && allStarts() === startsO, JSON.stringify({ body: clickOld.body, row: oldRow.status }));
  await pool.query(`UPDATE enrich_settings SET value = jsonb_set(value, '{hold_tags}', (value -> 'hold_tags') - $1) WHERE key = 'scraper_cards'`, [I]);

  // A send after a lost answer refused (401: a key changed on one side first): no proof nothing was made, so the row
  // stays starting; the next send gets the run the first one made.
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.dry_run === false, make: true, destroy: true });
  await start(I);
  const keyed = (await rowsOf(I)).at(-1);
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.request_id === keyed.request_id, status: 401, body: { code: "unauthorized", message: "Unauthorized." } });
  await age(keyed.request_id, 31);
  const sKey = (await state(I)).body;
  const keyedRow = await rowOf(keyed.request_id);
  check("a send after a lost answer refused (401: a key changed on one side first): the row stays starting (that first send made the run), the refusal kept and said",
    sentOf(keyed.request_id) === 2 && keyedRow.status === "starting" && keyedRow.last_answer?.code === "unauthorized" && sKey.open?.status === "starting" &&
      sKey.open.words.startsWith("The scraper app refused this start when it was sent again (unauthorized): MAPS_RUN_KEY must be the same on the scraper app and on this web service."),
    JSON.stringify({ row: keyedRow.status, words: sKey.open?.words }));
  await age(keyed.request_id, 31);
  await state(I);
  check("... the next send gets that run (200, not made again), and it is followed",
    sentOf(keyed.request_id) === 3 && (await rowOf(keyed.request_id)).status === "preparing" && gmRun(I).filter((x) => x.request_id === keyed.request_id).length === 1);
  await endRun(keyed.request_id, I);
  const firstRefused = await one(`INSERT INTO maps_runs (client_tag, status, source, requested_by) VALUES ($1, 'starting', 'aiark_tab', $2) RETURNING request_id::text AS id`, [I, T.userId]);
  await createdAgo(firstRefused.id, 61);
  gm.plan.push({ match: (q) => q.method === "POST" && q.body?.request_id === firstRefused.id, status: 409, body: { code: "sync_running", message: "Syncing." } });
  await state(I);
  check("... the first answer to a start, refused: refused (nothing was made)", (await rowOf(firstRefused.id)).status === "refused" && (await rowOf(firstRefused.id)).last_answer?.code === "sync_running");

  // 'refused' is this database's inference: a row refused while the scraper app holds a run with its own request_id is
  // moved to that run's status when an answer carries it (a click's dry run meets it: run_open), so it is followed and
  // can be cancelled from here.
  const wrong = await one(
    `INSERT INTO maps_runs (client_tag, status, source, requested_by, last_answer)
     VALUES ($1, 'refused', 'aiark_tab', $2, jsonb_build_object('at', now()::text, 'call', 'start', 'kind', 'refused', 'http', 401, 'code', 'unauthorized')) RETURNING request_id::text AS id`,
    [I, T.userId]
  );
  const theirRun = {
    run_id: randomUUID(), request_id: wrong.id, client_tag: I, source: "aiark_tab", requested_by: T.userId, status: "scraping", error: null, counts: { ...COUNTS }, towns_from_onboarding: true,
    terms_version: "a1b2c3d4e5f60718", searches: { total: 50, waiting: 30, sent: 20, failed: 0 }, delivery: { chunks_buffered: 2, active_urls: 1, sending_paused: false },
    created_at: new Date().toISOString(), queued_at: new Date().toISOString(), scraped_at: null, finished_at: null, cancelled_by: null, checked_at: new Date().toISOString(),
  };
  gm.runs.set(theirRun.run_id, theirRun);
  gm.byRequest.set(wrong.id, theirRun.run_id);
  const sWrong = (await state(I)).body;
  const clickWrong = await start(I);
  const wrongRow = await rowOf(wrong.id);
  const sWrongAfter = (await state(I)).body;
  check("a refused row whose run turns up in the scraper app (its own request_id): a click's dry run meets it (409 run_open), and the row follows it (scraping), open here again",
    sWrong.state === "ready" && clickWrong.status === 409 && clickWrong.body.code === "run_open" && clickWrong.body.run?.requestId === wrong.id && wrongRow.status === "scraping" &&
      wrongRow.run_id === theirRun.run_id && sWrongAfter.open?.requestId === wrong.id && sWrongAfter.open.canCancel === true, JSON.stringify({ body: clickWrong.body, row: wrongRow.status }));
  const cWrong = await cancelReq(wrong.id);
  check("... and cancelled from here", cWrong.status === 200 && cWrong.body.cancelled === true && (await rowOf(wrong.id)).status === "cancelled" && theirRun.status === "cancelled",
    JSON.stringify(cWrong.body));

  section("M9. A run the scraper app holds open that this database did not start: followed under its own request_id");
  const otherRequest = randomUUID();
  const otherBy = randomUUID();
  const theirs = Object.assign(
    { run_id: randomUUID(), request_id: otherRequest, client_tag: G, source: "lead_run", requested_by: otherBy, status: "scraping", error: null, counts: { ...COUNTS }, towns_from_onboarding: false },
    { searches: { total: 50, waiting: 10, sent: 40, failed: 0 }, delivery: { chunks_buffered: 3, active_urls: 1, sending_paused: false }, created_at: new Date().toISOString(),
      queued_at: null, scraped_at: null, finished_at: null, cancelled_by: null, checked_at: new Date().toISOString() }
  );
  gm.runs.set(theirs.run_id, theirs);
  gm.byRequest.set(otherRequest, theirs.run_id);
  const g1 = await start(G);
  const gRows = await rowsOf(G);
  const gState = (await state(G)).body;
  check("the dry run answers run_open: 409 with that run, kept here under its request_id (lead_run), the button following it",
    g1.status === 409 && g1.body.code === "run_open" && g1.body.run?.runId === theirs.run_id && gRows.length === 1 && gRows[0].request_id === otherRequest &&
      gRows[0].source === "lead_run" && gRows[0].requested_by === otherBy && gRows[0].status === "scraping" && gState.state === "open" && gState.open.runId === theirs.run_id &&
      gState.open.townsFromOnboarding === false, JSON.stringify({ body: g1.body, rows: gRows }));

  section("M10. The run id on deliveries: kept by the intake, and each run counts the places that came with it");
  const chunk = (extra, items) => ({
    taskId: `mptest-task-${randomUUID()}-1`, originalTaskId: `mptest-task-${randomUUID()}`, chunkIndex: 1, totalChunks: 1, totalItems: items.length, extra,
    postbackData: { tasks: [{ id: "mptest-provider", status_code: 20000, result: [{ items }] }] },
  });
  const place = (n) => ({
    type: "maps_search", title: `Maps Pull Test Cleaners ${n}`, place_id: `ChIJmptest${n}${"x".repeat(10)}`, cid: String(9_000_000 + n), url: `https://www.cleaners${n}.mptest.example/`,
    domain: `cleaners${n}.mptest.example`, category: "Cleaning service", address: `${n} Main Street, Springfield, IL 62701`,
    address_info: { address: `${n} Main Street`, city: "Springfield", zip: "62701", region: "Illinois", country_code: "US" },
  });
  const okId = gm.runs.get(clickLate.body.run.runId)?.run_id ?? clickLate.body.run.runId;
  const m1 = gmaps.mapsDelivery(chunk({ client: A, keyword: "cleaners", run_id: okId }, [place(1)]), A, "exact");
  const m2 = gmaps.mapsDelivery(chunk({ client: A, keyword: "cleaners", run_id: "not an id!" }, [place(1)]), A, "exact");
  const m3 = gmaps.mapsDelivery(chunk({ client: A, keyword: "cleaners", run_id: "x".repeat(65) }, [place(1)]), A, "exact");
  const m4 = gmaps.mapsDelivery(chunk({ client: A, keyword: "cleaners" }, [place(1)]), A, "exact");
  check("a chunk's extra.run_id kept in the delivery's meta; one that is not an id (or too long) left out; none, no key",
    m1.meta.run_id === okId && !("run_id" in m2.meta) && !("run_id" in m3.meta) && !("run_id" in m4.meta) && gmaps.chunkRunId("abc_DEF-123") === "abc_DEF-123" &&
      gmaps.chunkRunId(42) === null, JSON.stringify([m1.meta, m2.meta]));
  // Through the intake: A's inbound URL, its Companies table made from the made-up originals.
  await seedFixtureVariant(pool, A);
  const token = randomBytes(32).toString("base64url").slice(0, 43);
  await pool.query(`INSERT INTO enrich_inbound_urls (client_tag, token) VALUES ($1, $2)`, [A, token]);
  const aRun = (await rowsOf(A)).find((r) => r.status === "done" && r.run_id === r1.runId);
  const d1 = await call(R.intake.POST, { params: { token }, body: chunk({ client: A, keyword: "cleaners", city: "Springfield", state: "IL", category: "Cleaning", run_id: r1.runId }, [place(1), place(2), place(3)]) });
  const d2 = await call(R.intake.POST, { params: { token }, body: chunk({ client: A, keyword: "cleaners", city: "Springfield", state: "IL", category: "Cleaning", run_id: r1.runId }, [place(3), place(4)]) });
  const d3 = await call(R.intake.POST, { params: { token }, body: chunk({ client: A, keyword: "cleaners", city: "Springfield", state: "IL", category: "Cleaning", run_id: "an id with spaces" }, [place(5)]) });
  const d4 = await call(R.intake.POST, { params: { token }, body: chunk({ client: A, keyword: "cleaners", city: "Springfield", state: "IL", category: "Cleaning" }, [place(6)]) });
  const metas = await all(
    `SELECT s.meta ->> 'run_id' AS run_id, s.received, s.created FROM enrich_sources s JOIN enrich_tables t ON t.id = s.table_id WHERE t.client_tag = $1 AND s.kind = 'maps' ORDER BY s.created_at`,
    [A]
  );
  check("the intake takes each chunk as before (200), the run's id in the delivery's meta, a bad one left out (never a refusal)",
    [d1, d2, d3, d4].every((d) => d.status === 200 && d.body.ok === true) && same(metas.map((m) => m.run_id), [r1.runId, r1.runId, null, null]) && Boolean(aRun),
    JSON.stringify({ answers: [d1, d2, d3, d4].map((d) => [d.status, d.body]), metas }));
  const sPlaces = (await state(A)).body;
  const counted = sPlaces.runs.find((v) => v.requestId === aRun?.request_id);
  check("the run counts the places that came with its id (5 places in 2 deliveries, 4 new), the others none",
    same(counted?.places, { deliveries: 2, places: 5, newRows: 4 }) && counted.words.includes("5 places received here in 2 deliveries, 4 new.") &&
      sPlaces.runs.filter((v) => v.requestId !== aRun?.request_id).every((v) => v.places.deliveries === 0), JSON.stringify(counted));

  section("M11. Who may call the Maps pull's routes");
  const roles = [];
  for (const role of [null, "viewer"]) {
    T.role = role;
    roles.push((await state(A)).status, (await start(A)).status, (await preview(A)).status, (await cancelReq(randomUUID())).status);
  }
  T.role = "manager";
  check("401 without a session, 403 for a viewer, for each", same(roles, [401, 401, 401, 401, 403, 403, 403, 403]), JSON.stringify(roles));
  const badBody = [await call(R.maps.POST, { body: { tag: "not a tag!" } }), await call(R.maps.POST, { body: { tag: A, dry_run: "yes" } }), await call(R.maps.GET, { query: { tag: "" } })];
  check("a bad tag or dry_run: 400 each", badBody.every((x) => x.status === 400), JSON.stringify(badBody.map((x) => x.body)));

  section("M12. The key never printed, answered, stored or audited; the scraper app's words kept without an address or the key");
  const lastE = (await rowsOf(E)).at(-1);
  gm.runs.get(lastE.run_id).status = "done";
  await age(lastE.request_id, 31);
  await state(E);
  gm.plan.push({
    match: (q) => q.method === "POST" && q.body?.dry_run === false, status: 409,
    body: { code: "sync_running", message: `A sync is running; key ${KEY} at https://scraper.mptest.example/admin?token=abc` },
  });
  await start(E);
  const kept = (await rowsOf(E)).at(-1).last_answer;
  check("a message carrying the key and an address (a scraper app that misbehaves) is kept with neither",
    kept.code === "sync_running" && kept.message === "A sync is running; key [key] at [address]", JSON.stringify(kept));
  const stored = JSON.stringify(await all(`SELECT * FROM maps_runs WHERE starts_with(client_tag, $1)`, [PREFIX]));
  const everything = [printed.join("\n"), JSON.stringify(answers), stored, JSON.stringify(T.audits)];
  check("the key, and the scraper app's address, appear in nothing printed, answered, stored or audited",
    everything.every((x) => !x.includes(KEY) && !x.includes(BASE)) && gm.requests.filter((q) => q.auth !== null).every((q) => q.auth === `Bearer ${KEY}`),
    everything.map((x) => [x.includes(KEY), x.includes(BASE)]).join(";"));
  check("nothing tried to reach a network but the stand-in", refused === 0, `${refused} refused`);

  section("M13. The Maps pull on the Clay tab's one section, on these answers: the button in every state and status, its pace, its confirm from the dry run, a start's answer, drawn; never the key or the address");
  const page = await LOADER.srcModule("lib/pull/page.ts");
  const pparts = await LOADER.srcModule("components/pull/pull-parts.tsx");
  const React = await import(pathToFileURL(require.resolve("react")).href);
  const { renderToStaticMarkup } = await import(pathToFileURL(require.resolve("react-dom/server")).href);
  /** Every text the section would show, to look for the key and the address at the end. */
  const shown = [];
  const keep = (x) => {
    shown.push(typeof x === "string" ? x : JSON.stringify(x));
    return x;
  };
  const html = (C, props) => keep(renderToStaticMarkup(React.createElement(C, props)));
  const esc = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
  const view = (st) => keep(page.mapsButtonView(st));
  const noop = () => {};

  const vNc = view(s0);
  const ncHtml = html(pparts.MapsDetails, { state: s0, onCancel: noop });
  check("not connected: the button disabled as Not connected yet with the route's words (the variables named, never a value), nothing polled; drawn so",
    vNc.disabled === true && vNc.label === "Not connected yet" && vNc.action === null && vNc.why === s0.why && page.mapsPollMs(s0) === null && ncHtml.includes(esc(s0.why)) &&
      ncHtml.includes('data-maps-state="not_connected"'), JSON.stringify(vNc));
  const blockedStates = [notClient.s, churned.s, held.s];
  check("blocked (not a client, churned, held by the scraper cards job): disabled with the first check's words, drawn; nothing polled",
    blockedStates.every((st) => {
      const x = view(st);
      return x.disabled && x.action === null && x.label === "Maps pull" && x.why === st.blockers[0].words && page.mapsPollMs(st) === null &&
        html(pparts.MapsDetails, { state: st }).includes(esc(st.blockers[0].words));
    }), JSON.stringify(blockedStates.map((st) => [st.state, st.why])));
  check("ready: a click reads the dry run first; a note (off the company pulls' list) drawn beside it; nothing polled",
    same(view(aOk), { disabled: false, label: "Maps pull", action: "preview", why: null }) && page.mapsPollMs(aOk) === null &&
      html(pparts.MapsDetails, { state: aOk }).includes(esc(aOk.notes[0])), JSON.stringify(aOk.notes));
  const openStates = [[sOpen, "preparing"], [sScr, "scraping"], [sDel, "delivering"], [sLost, "delivering"], [gState, "scraping"]];
  check("open (preparing, scraping, delivering, and a run followed from the scraper app): disabled, labelled with its status and its words, read every 60 s; Cancel drawn only while scraping or delivering, the note while preparing",
    openStates.every(([st, status]) => {
      const x = view(st);
      const h = html(pparts.MapsDetails, { state: st, onCancel: noop });
      return x.disabled && x.label === `Maps pull: ${status}` && x.why === st.open.words && page.mapsPollMs(st) === 60000 && h.includes(esc(st.open.words)) &&
        h.includes(`data-maps-status="${status}"`) && h.includes("Cancel the Maps pull") === (status !== "preparing");
    }) && html(pparts.MapsDetails, { state: sOpen, onCancel: noop }).includes(esc(sOpen.open.cancelNote)),
    JSON.stringify(openStates.map(([st]) => [st.state, st.label, st.open?.status])));
  const waiting = [sYoung, sGap, sUnread, sKey];
  check("a start still waiting for its answer (inside its 15 minutes, in its last send's minute, past it with the list unreadable, a later send refused): the button off, its words drawn (the poll sends it again or settles it; a click never sends it), read every 30 s",
    waiting.every((st) => st.open?.status === "starting" && same(view(st), { disabled: true, label: "Maps pull: starting", action: null, why: st.open.words }) &&
      page.mapsPollMs(st) === 30000 && html(pparts.MapsDetails, { state: st, onCancel: noop }).includes(esc(st.open.words))),
    JSON.stringify(waiting.map((st) => [st.state, st.open?.status, st.open?.words])));
  const endA = (await state(A)).body;
  const endE = (await state(E)).body;
  const ended = [...endA.runs, ...endE.runs].filter((r) => !r.open);
  const endedStatuses = [...new Set(ended.map((r) => r.status))].sort();
  check("ended: done, failed (each code), cancelled, refused: each drawn as the newest that ended, with its chip and its line; the button free again; nothing polled",
    same(endedStatuses, ["cancelled", "done", "failed", "refused"]) &&
      ended.every((r) => {
        const st = { ...endA, state: "ready", open: null, last: r };
        const h = html(pparts.MapsDetails, { state: st });
        return !view(st).disabled && page.mapsPollMs(st) === null && h.includes(`data-maps-status="${r.status}"`) && h.includes(esc(r.statusLabel)) &&
          h.includes(esc(page.mapsRunLine(r))) && Boolean(page.MAPS_TONE[r.status]);
      }), JSON.stringify(endedStatuses));
  const ask = keep(page.mapsConfirmText(A, pv.body));
  check("the Maps confirm from the dry run the route answered: its searches, what the exclusion list and the towns leave out, towns from onboarding, the inbound URL, no run there yet; none when the card has no active URL (its why shown instead)",
    ask.includes("50 searches: 10 keywords in 5 towns") && ask.includes(`2 categories; 10 keywords (1 more left out by ${A}'s exclusion list); 5 towns (1 with no Google location, skipped).`) &&
      ask.includes(`Its towns come from ${A}'s onboarding places.`) && ask.includes("It has no run in the scraper app yet.") && page.mapsConfirmText(A, pv0) === null &&
      pv0.why === `${A}'s scraper card has no active URL, so its places would wait in the scraper app.`, ask);
  check("a start's answer as its toast says it: made (201), followed (409 run_open, a start still in its window included), each refusal and each no answer in the route's own words, a start not settled yet (503), the same request answered again (200)",
    same(keep(page.mapsStartOutcome(s1.status, s1.body)), { tone: "success", message: "Maps pull started: the scraper app is preparing its searches (50 searches: 10 keywords in 5 towns)." }) &&
      same(keep(page.mapsStartOutcome(again.status, again.body)), { tone: "info", message: again.body.error }) &&
      got7.every((x) => same(keep(page.mapsStartOutcome(x.status, { error: x.error, code: x.code })), { tone: "error", message: x.error })) &&
      got8.every((x) => same(keep(page.mapsStartOutcome(x.status, { retrying: x.retrying, error: x.words })), { tone: "warning", message: x.words })) &&
      same(keep(page.mapsStartOutcome(clickAgain.status, clickAgain.body)), { tone: "info", message: clickAgain.body.error }) &&
      same(keep(page.mapsStartOutcome(clickUnread.status, clickUnread.body)), { tone: "error", message: clickUnread.body.error }) &&
      same(keep(page.mapsStartOutcome(clickWrong.status, clickWrong.body)), { tone: "info", message: clickWrong.body.error }) &&
      same(keep(page.mapsStartOutcome(200, { run: s1.body.run, created: false })), { tone: "info", message: "The scraper app had this start already: its run is followed here." }),
    JSON.stringify([s1.status, again.status, clickAgain.status, clickUnread.status, clickWrong.status]));
  const allShown = shown.join("\n");
  check("the key and the scraper app's address appear in nothing the section would show", shown.length > 30 && !allShown.includes(KEY) && !allShown.includes(BASE) && !allShown.includes("127.0.0.1"),
    `${shown.length} texts`);
}

const MAPS_WORDS = { done: "Every place it found has been delivered." };

const ready = await one(`SELECT to_regclass('public.maps_runs') IS NOT NULL AND to_regclass('public.enrich_scraper_cards') IS NOT NULL AS ok`);
if (!ready.ok) {
  console.error("Refusing to run: migrations 143 and 161 are not in this database.");
  await pool.end();
  process.exit(1);
}
const t0 = Date.now();
try {
  await cleanup();
  cardsSettingBefore = (await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`))?.value ?? null;
  await main();
} catch (e) {
  failed++;
  console.error("\nUNEXPECTED:", e);
} finally {
  disconnect();
  await cleanup().catch((e) => console.error("cleanup failed:", e.message));
  const left = await one(
    `SELECT (SELECT count(*)::int FROM maps_runs WHERE starts_with(client_tag, $1)) AS maps_runs,
            (SELECT count(*)::int FROM client_tags WHERE starts_with(tag, $1)) AS clients,
            (SELECT count(*)::int FROM enrich_tables WHERE starts_with(client_tag, $1)) AS tables,
            (SELECT count(*)::int FROM enrich_scraper_cards WHERE starts_with(client_tag, $1)) AS cards,
            (SELECT count(*)::int FROM enrich_inbound_urls WHERE starts_with(client_tag, $1)) AS urls`,
    [PREFIX]
  );
  const settingBack = same((await one(`SELECT value FROM enrich_settings WHERE key = 'scraper_cards'`))?.value ?? null, cardsSettingBefore ?? null);
  const clean = Object.values(left).every((n) => n === 0) && settingBack;
  console.log(`\ncleaned up: ${clean ? "yes" : `NO ${JSON.stringify({ ...left, settingBack })}`}`);
  console.log(`${passed} passed, ${failed} failed (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  gm.server.close();
  await pool.end();
  process.exit(failed || !clean ? 1 : 0);
}
